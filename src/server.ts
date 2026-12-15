import { once } from "node:events";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { readFile } from "node:fs/promises";
import { toNodeHandler } from "@modelcontextprotocol/node";
import { createMcpHandler, McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { type Gate } from "./access.ts";
import { inputEvent } from "./profile.ts";
import { type Registry, operation, profileName } from "./registry.ts";
import { expectSpec } from "./state.ts";
import { findQuery, runInput, viewMode } from "./tab.ts";

async function reply(operation: Promise<unknown>) {
  const result = await operation.catch(() => ({ error: "Browser unavailable. Check the display, profile and site." }));
  return {
    isError: !!(result && typeof result === "object" && "error" in result && result.error),
    content: [{ type: "text" as const, text: JSON.stringify(result) }],
  };
}

function tools(registry: Registry, caller: string) {
  const server = new McpServer({ name: "browsa", version: "dev" });
  const owned = (session: string) => registry.allowed(caller).map(name => registry.profiles.get(name))
    .find(p => p?.session === session && p.owner === caller);
  const missing = () => Promise.resolve({ error: "Unknown session." });
  server.registerTool("profiles", {
    description: "List browser profiles granted to this identity.",
    inputSchema: z.strictObject({}),
    annotations: { readOnlyHint: true },
  }, () => reply(Promise.resolve(registry.allowed(caller))));
  server.registerTool("open", {
    description: "Start or recover a session on a granted profile. Use resume without a path to attach to your live tab or relaunch an idle profile at your last verified primary path or home. Only with resume and without expect, renew:true can submit one host-approved login on a signed-out form. Set expect.path to verify an exact reusable path. Use expect.signedIn to require a sign-out control.",
    inputSchema: z.strictObject({
      profile: profileName.optional(),
      path: z.string().max(2048).startsWith("/").optional(),
      resume: z.boolean().optional(),
      renew: z.literal(true).optional(),
      mode: viewMode.optional(),
      find: findQuery.optional(),
      expect: expectSpec.optional(),
    }).refine(input => !(input.resume && input.path) && (!input.renew || (input.resume && !input.expect))),
  }, ({ path, resume, renew, profile, mode, find, expect }) => {
    const names = registry.allowed(caller);
    const name = profile ?? (names.length === 1 ? names[0] : undefined);
    const target = name && names.includes(name) && registry.profiles.get(name);
    if (!target) return reply(Promise.resolve({ error: "Choose a granted profile using profiles." }));
    const view = { mode, find, expect };
    return reply(resume ? target.resume(caller, view, renew ? registry.resolveLogin : undefined) : target.open(caller, path ?? "/", view));
  });
  server.registerTool("run", {
    description: "Observe or use the latest revision for each action. Navigate a path or back. Batch fill, click, press, select, upload (name + base64 data). Helium tab accepts list, numeric id, {open: path} or close. Download a same-origin path. Files ≤32 KiB. Use find to filter and changes to retain unchanged refs. waitFor matches exact text by default. expect checks signedIn, path, text or absent before filtering. On an approved form use signIn:true alone once. Never supply credentials. Inspect uncertain writes without replay. diagnose:true returns proxy counts.",
    inputSchema: runInput,
  }, input => reply(owned(input.session)?.run(caller, input, registry.resolveLogin) ?? missing()));
  server.registerTool("close", {
    description: "Release the browser. Site data stays in the profile.",
    inputSchema: z.strictObject({ session: z.uuid() }),
  }, ({ session }) => reply(owned(session)?.close(caller, session) ?? missing()));
  return server;
}

const assets = new Map([
  ["/", ["index.html", "text/html; charset=utf-8"]],
  ["/app.js", ["app.js", "text/javascript"]],
  ["/style.css", ["style.css", "text/css"]],
  ["/font.woff2", ["font.woff2", "font/woff2"]],
]);

async function body(req: IncomingMessage) {
  if (req.headers["content-type"] !== "application/json" || req.headers["x-browsa"] !== "operator") throw new Error("Bad request");
  let text = "";
  for await (const chunk of req.setEncoding("utf8")) {
    text += chunk;
    if (text.length > 8192) throw new Error("Too large");
  }
  return JSON.parse(text) as unknown;
}

const input = z.strictObject({ name: profileName, control: z.uuid(), event: inputEvent });

async function dashboard(registry: Registry, owner: string, req: IncomingMessage, res: ServerResponse) {
  const url = new URL(req.url ?? "/", "http://localhost");
  if (req.method === "GET") {
    const asset = assets.get(url.pathname);
    if (asset) {
      const file = await readFile(new URL("../dist/" + asset[0], import.meta.url));
      res.setHeader("Content-Type", asset[1]!);
      return res.end(file);
    }
    if (url.pathname === "/api/frame") {
      const profile = registry.profiles.get(url.searchParams.get("name") ?? "");
      if (!profile) return res.writeHead(404).end();
      const frame = await profile.frame(url.searchParams.get("session") ?? "");
      res.setHeader("Content-Type", "image/jpeg");
      return res.end(frame);
    }
    if (url.pathname !== "/api/state") return res.writeHead(404).end();
  } else if (req.method === "POST" && url.pathname === "/api/input") {
    const { name, control, event } = input.parse(await body(req));
    const profile = registry.profiles.get(name);
    if (!profile) return res.writeHead(404).end();
    await profile.input(control, event);
    return res.writeHead(204).end();
  } else if (req.method === "POST" && url.pathname === "/api/change") {
    await registry.change(operation.parse(await body(req)));
  } else return res.writeHead(404).end();
  res.setHeader("Content-Type", "application/json");
  return res.end(JSON.stringify({ owner, profiles: registry.list(), demo: registry.demo }));
}

export async function serve(registry: Registry, gate: Gate, ports = { mcp: 0, dashboard: 0 }, bind = "127.0.0.1") {
  async function route(scope: "dashboard" | "mcp", req: IncomingMessage, res: ServerResponse) {
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("Cross-Origin-Resource-Policy", "same-origin");
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Referrer-Policy", "no-referrer");
    res.setHeader("Content-Security-Policy", "default-src 'self'; img-src 'self' blob:; object-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'");
    if (scope === "mcp" && req.headers.origin !== undefined) return res.writeHead(403).end();
    const caller = await gate(req, scope);
    if (!caller) return res.writeHead(401).end();
    if (scope === "dashboard") return dashboard(registry, caller, req, res);
    if (!req.method || req.url !== "/mcp") return res.writeHead(404).end();
    if (!registry.allowed(caller).length) return res.writeHead(403).end();
    const handler = createMcpHandler(() => tools(registry, caller));
    const handle = toNodeHandler(handler, { maxRequestBodySize: 65536 });
    try {
      await handle(req as typeof req & { method: string; url: string }, res);
    } finally {
      await handler.close();
    }
  }

  const servers = new Set<ReturnType<typeof createServer>>();
  async function listen(scope: "dashboard" | "mcp") {
    const server = createServer((req, res) => {
      void route(scope, req, res).catch(error => {
        if (res.headersSent) return res.destroy();
        res.writeHead(error instanceof z.ZodError ? 400 : 409).end();
      });
    });
    servers.add(server);
    server.listen(ports[scope], bind);
    await once(server, "listening");
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Missing TCP address.");
    return new URL(`http://127.0.0.1:${address.port}/${scope === "mcp" ? "mcp" : ""}`);
  }
  async function stop() {
    for (const server of servers) {
      server.close();
      server.closeAllConnections();
    }
    await registry.stop();
  }
  try {
    return { url: await listen("mcp"), dashboard: await listen("dashboard"), stop };
  } catch (error) {
    await stop();
    throw error;
  }
}
