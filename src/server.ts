import { createHash, timingSafeEqual } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import { join } from "node:path";
import { localhostHostValidation, toNodeHandler } from "@modelcontextprotocol/node";
import { createMcpHandler, McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { Profile } from "./profile.ts";
import { runInput } from "./tab.ts";

const profiles = z.array(z.strictObject({
  name: z.string().regex(/^[a-z][a-z0-9-]{0,47}$/),
  origin: z.url({ protocol: /^https?$/ }).refine(value => new URL(value).origin === value),
  token: z.string().regex(/^[a-zA-Z0-9_-]{32,128}$/),
})).min(1).refine(entries =>
  new Set(entries.map(p => p.name)).size === entries.length &&
  new Set(entries.map(p => p.token)).size === entries.length);

async function reply(operation: Promise<unknown>) {
  const result = await operation.catch(() => ({ error: "Browser unavailable. Check the display, profile and site." }));
  return {
    isError: !!(result && typeof result === "object" && "error" in result && result.error),
    content: [{ type: "text" as const, text: JSON.stringify(result) }],
  };
}

function tools(profile: Profile) {
  const server = new McpServer({ name: "browsa", version: "0.1.0" });
  server.registerTool("open", {
    description: "Open a path on the configured site. Use resume alone to recover a live session and view without navigating.",
    inputSchema: z.strictObject({
      path: z.string().max(2048).startsWith("/").optional(),
      resume: z.boolean().optional(),
    }).refine(input => !(input.resume && input.path)),
  }, ({ path, resume }) => reply(resume ? profile.resume() : profile.open(path ?? "/")));
  server.registerTool("run", {
    description: "Observe or batch actions with the latest revision. Stops on failure. Full and controls replace refs. Changes retains unchanged refs and shows updated rows. Use nextOffset as offset for more.",
    inputSchema: runInput,
  }, input => reply(profile.run(input)));
  server.registerTool("close", {
    description: "Release the browser. Site data stays in the profile.",
    inputSchema: z.strictObject({ session: z.uuid() }),
  }, ({ session }) => reply(profile.close(session)));
  return server;
}

function digest(value: string) {
  return createHash("sha256").update(value).digest();
}

export async function serve(config: unknown, root: string, port: number, idleMs = 600_000) {
  const parsed = profiles.safeParse(config);
  if (!parsed.success) throw new Error("Invalid BROWSA_PROFILES. Check names, origins and unique tokens.");
  const routes = parsed.data.map(({ name, token, origin }) => {
    const profile = new Profile(join(root, name), origin, idleMs);
    const handler = createMcpHandler(() => tools(profile));
    const handle = toNodeHandler(handler, { maxRequestBodySize: 65536 });
    return { key: digest(`Bearer ${token}`), profile, handler, handle };
  });
  const validHost = localhostHostValidation();
  const server = createServer((request, response) => {
    if (!validHost(request, response)) return;
    if (request.headers.origin !== undefined) return response.writeHead(403).end();
    if (!request.method || request.url !== "/mcp") return response.writeHead(404).end();
    const key = digest(request.headers.authorization ?? "");
    const route = routes.find(candidate => timingSafeEqual(candidate.key, key));
    if (!route) return response.writeHead(401, { "WWW-Authenticate": "Bearer" }).end();
    void route.handle(request as typeof request & { method: string; url: string }, response).catch(() => response.destroy());
  });
  server.listen(port, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Missing TCP address.");
  return {
    url: new URL(`http://127.0.0.1:${address.port}/mcp`),
    async stop() {
      server.close();
      server.closeAllConnections();
      await Promise.all(routes.flatMap(({ handler, profile }) => [handler.close(), profile.stop()]));
    },
  };
}
