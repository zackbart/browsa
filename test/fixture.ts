import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type TestContext } from "node:test";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { z } from "zod";
import { Registry } from "../src/registry.ts";
import { serve } from "../src/server.ts";

const page = `<!doctype html>
<label>Item <input id="item"></label>
<button onclick="save()">Save</button>
<button onclick="document.querySelector('button').outerHTML = '<button>Replacement</button>'">Replace</button>
<a href="/next">Next</a>
<output></output>
<script>
const output = document.querySelector("output");
output.textContent = localStorage.item || "empty";
let writes = 0;
function save() {
  localStorage.item = document.querySelector("input").value;
  const message = localStorage.item + " saved " + ++writes;
  if (localStorage.item === "slow") setTimeout(() => output.textContent = message, 300);
  else output.textContent = message;
}
</script>`;

const result = z.object({
  notice: z.string().optional(),
  session: z.uuid().optional(),
  view: z.string().optional(),
  mode: z.string().optional(),
  removed: z.number().optional(),
  revision: z.number().optional(),
  completed: z.number().optional(),
  nextOffset: z.number().optional(),
  closed: z.boolean().optional(),
  error: z.string().optional(),
});

export function ref(view: string, label: string) {
  const match = view.split("\n").find(line => line.endsWith(label))?.match(/^\d+\.\d+/);
  assert.ok(match, `Missing ${label} in ${view}`);
  return match[0];
}

async function connect(url: URL, token: string) {
  const client = new Client({ name: "browsa-test", version: "dev" });
  await client.connect(new StreamableHTTPClientTransport(url, {
    requestInit: { headers: { Authorization: `Bearer ${token}` } },
  }));
  return {
    close: () => client.close(),
    async call(name: string, args: Record<string, unknown> = {}, error = false) {
      const response = await client.callTool({ name, arguments: args });
      const content = response.content[0];
      assert.ok(content?.type === "text");
      assert.equal(Boolean(response.isError), error, content.text);
      return result.parse(JSON.parse(content.text));
    },
  };
}

export async function fixture(t: TestContext, idleMs?: number) {
  let hits = 0;
  const destination = createServer((_, response) => {
    hits++;
    response.end("Foreign page");
  });
  destination.listen(0, "127.0.0.1");
  await once(destination, "listening");
  const target = destination.address();
  assert.ok(target && typeof target === "object");
  const site = createServer((request, response) => {
    response.setHeader("Content-Type", "text/html");
    if (request.url === "/redirect") {
      return response.writeHead(302, { location: `http://127.0.0.1:${target.port}/` }).end();
    }
    if (request.url === "/links") {
      return response.end(`<a href="http://127.0.0.1:${target.port}/">Outside</a><a href="/next" target="_blank">Popup</a>`);
    }
    if (request.url === "/large") {
      response.end(Array.from({ length: 1000 }, (_, i) => `<button>Item ${i}</button>`).join(""));
    } else response.end(request.url === "/next" ? "<h1>Arrived</h1>" : page);
  });
  site.listen(0, "127.0.0.1");
  await once(site, "listening");
  const address = site.address();
  assert.ok(address && typeof address === "object");
  const origin = `http://127.0.0.1:${address.port}`;
  const a = randomBytes(32).toString("hex");
  const b = randomBytes(32).toString("hex");
  const root = await mkdtemp(join(tmpdir(), "browsa-test-"));
  const registry = new Registry(root, idleMs ?? 600000);
  registry.attach("alpha", origin, true);
  registry.attach("beta", origin, true);
  for (const name of ["alpha", "beta"]) {
    registry.db.prepare("INSERT INTO profiles VALUES (?, ?)").run(name, origin);
    await registry.change({ name, action: "grant", identity: name + "@example.test" });
  }
  const server = await serve(registry, async req => {
    if (req.headers.authorization === "Bearer " + a) return "alpha@example.test";
    if (req.headers.authorization === "Bearer " + b) return "beta@example.test";
    return;
  });
  const clients = new Set<Awaited<ReturnType<typeof connect>>>();
  t.after(async () => {
    await Promise.all([...clients].map(client => client.close()));
    await server.stop();
    site.close();
    destination.close();
    await rm(root, { force: true, recursive: true, maxRetries: 3 });
  });
  return {
    ...server, a, b, registry, hits: () => hits,
    async client(token = a) {
      const client = await connect(server.url, token);
      clients.add(client);
      return client;
    },
  };
}
