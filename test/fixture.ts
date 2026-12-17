import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type TestContext } from "node:test";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { z } from "zod";
import { type Gate } from "../src/access.ts";
import { Registry } from "../src/registry.ts";
import { serve } from "../src/server.ts";

const page = `<!doctype html>
<title>Home</title>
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

const searchPage = `<!doctype html>
<title>Catalog search</title>
<main>
  <h1>Catalog search</h1>
  <form action="/results" method="get">
    <label for="q">Query</label>
    <input id="q" name="q" type="search">
    <label for="status">Status</label>
    <select id="status" name="status">
      <option value="all">All</option>
      <option value="open">Open only</option>
      <option value="closed">Closed only</option>
    </select>
  </form>
  <button id="load">Run async check</button>
  <button id="open-dialog">Open help</button>
  <div id="dialog" hidden tabindex="-1" role="dialog" aria-label="Help">
    <p>Press Escape to dismiss</p>
    <button id="close-dialog">Close help</button>
  </div>
  <label>Token <input type="password" value="s3cr3t-value"></label>
  <output id="async-out"></output>
</main>
<script>
document.getElementById("load").onclick = () => {
  const out = document.getElementById("async-out");
  out.textContent = "Loading results...";
  setTimeout(() => { out.textContent = "Showing 3 matches for widgets"; }, 200);
};
const dialog = document.getElementById("dialog");
document.getElementById("open-dialog").onclick = () => {
  dialog.hidden = false;
  document.getElementById("close-dialog").focus();
};
dialog.addEventListener("keydown", event => {
  if (event.key === "Escape") dialog.hidden = true;
});
</script>`;

const ordersPage = `<!doctype html>
<title>Orders</title>
<main>
  <h1>Orders</h1>
  <table>
    <thead><tr><th>Order</th><th>Customer</th><th>Status</th><th>Action</th></tr></thead>
    <tbody>
      ${Array.from({ length: 200 }, (_, i) => {
        const id = 1001 + i;
        const status = i % 10 === 6 ? "Overdue" : "Open";
        return `<tr><td>#${id}</td><td>Customer ${i + 1}</td><td id="s-${id}">${status}</td><td><button onclick="document.getElementById('s-${id}').textContent='Approved'">Approve</button><a href="/next">Details</a></td></tr>`;
      }).join("")}
    </tbody>
  </table>
</main>`;

const result = z.object({
  url: z.string().optional(),
  title: z.string().optional(),
  notice: z.string().optional(),
  recovered: z.enum(["live", "relaunch"]).optional(),
  resumeDropped: z.enum(["query", "path"]).optional(),
  refused: z.boolean().optional(),
  uncertain: z.boolean().optional(),
  outcome: z.object({
    state: z.enum(["signed_in", "signed_out", "expired", "challenge", "uncertain"]),
    verified: z.boolean().optional(),
    httpStatus: z.number().optional(),
    redirectedFrom: z.string().optional(),
    evidence: z.array(z.string()).optional(),
  }).optional(),
  session: z.uuid().optional(),
  view: z.string().optional(),
  mode: z.string().optional(),
  removed: z.number().optional(),
  revision: z.number().optional(),
  completed: z.number().optional(),
  nextOffset: z.number().optional(),
  total: z.number().optional(),
  closed: z.boolean().optional(),
  loading: z.string().optional(),
  error: z.string().optional(),
  downloads: z.array(z.object({ name: z.string(), size: z.number() })).optional(),
  file: z.object({
    name: z.string(),
    size: z.number(),
    offset: z.number().optional(),
    nextOffset: z.number().optional(),
    data: z.string().optional(),
  }).optional(),
});

const profileSummary = z.array(z.strictObject({
  name: z.string(),
  sites: z.union([z.literal("any_https"), z.array(z.string())]),
  state: z.enum(["idle", "starting", "busy", "handback", "human", "closing"]),
  resumable: z.boolean(),
  guidance: z.string().optional(),
}));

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
    async profiles() {
      const response = await client.callTool({ name: "profiles", arguments: {} });
      const content = response.content[0];
      assert.ok(content?.type === "text");
      assert.equal(Boolean(response.isError), false, content.text);
      return profileSummary.parse(JSON.parse(content.text));
    },
    async call(name: string, args: Record<string, unknown> = {}, error = false) {
      const response = await client.callTool({ name, arguments: args });
      const content = response.content[0];
      assert.ok(content?.type === "text");
      assert.equal(Boolean(response.isError), error, content.text);
      if (error && !content.text.startsWith("{")) return { error: content.text };
      return result.parse(JSON.parse(content.text));
    },
  };
}

export async function fixture(t: TestContext, idleMs?: number) {
  let hits = 0;
  let reservations = 0;
  const validTokens = new Set<string>();
  const hasValidCookie = (header: string | undefined) => {
    const token = /(?:^|;\s*)browsa_auth=([^;]+)/.exec(header ?? "")?.[1];
    return Boolean(token && validTokens.has(token));
  };
  const filler = (prefix: string) => Array.from({ length: 150 }, (_, i) => `<li>${prefix} ${i + 1} with catalog details</li>`).join("");
  const destination = createServer((_, response) => {
    hits++;
    response.end("Foreign page");
  });
  destination.listen(0, "127.0.0.1");
  await once(destination, "listening");
  const target = destination.address();
  assert.ok(target && typeof target === "object");
  const site = createServer((request, response) => {
    const parsed = new URL(request.url ?? "/", "http://localhost");
    if (request.method === "POST" && parsed.pathname === "/login") {
      request.resume();
      request.once("end", () => {
        const token = randomBytes(12).toString("hex");
        validTokens.add(token);
        response.writeHead(303, {
          location: "/account",
          "set-cookie": `browsa_auth=${token}; Path=/; Max-Age=3600; HttpOnly; SameSite=Lax`,
        }).end();
      });
      return;
    }
    if (request.method === "POST" && parsed.pathname === "/account/reserve") {
      request.resume();
      request.once("end", () => {
        if (!hasValidCookie(request.headers.cookie)) {
          return response.writeHead(401, { "Content-Type": "application/json" }).end(JSON.stringify({ error: "expired" }));
        }
        reservations++;
        response.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({ count: reservations }));
      });
      return;
    }
    response.setHeader("Content-Type", "text/html");
    if (parsed.pathname === "/login") {
      const expired = parsed.searchParams.get("expired") === "1";
      return response.end(`<!doctype html><title>Sign in</title><main><h1>Member sign in</h1>${
        expired ? '<div role="alert">Session expired. Please sign in again.</div>' : ""
      }<form method="post" action="/login"><label>Email <input name="email"></label><label>Password <input name="password" type="password"></label><button type="submit">Log in</button></form></main>`);
    }
    if (parsed.pathname === "/account") {
      if (parsed.searchParams.get("soft") === "1") {
        return response.end(`<!doctype html><title>Account</title><main><h1>Account preview</h1><ul>${filler("Preview item")}</ul><p>Session expired. Please sign in again.</p><a href="/login">Log in</a></main>`);
      }
      if (!hasValidCookie(request.headers.cookie)) {
        return response.writeHead(302, { location: "/login?expired=1" }).end();
      }
      return response.end(`<!doctype html><title>Account</title><main><h1>Account overview</h1><p id="live-query">Query: ${parsed.search || "none"}</p><button id="reserve">Reserve pass</button><output id="reserve-out">Reservations: ${reservations}</output><a href="/report.bin" download>Download report</a><ul>${filler("Member benefit")}</ul><p>Member #4821</p><form method="post" action="/logout"><button type="submit">Sign out</button></form></main><script>document.getElementById("reserve").onclick=async()=>{const r=await fetch("/account/reserve",{method:"POST"});const d=await r.json();setTimeout(()=>{document.getElementById("reserve-out").textContent="Reservations: "+d.count;},300);};</script>`);
    }
    if (request.method === "POST" && parsed.pathname === "/upload-echo") {
      const chunks: Buffer[] = [];
      request.on("data", chunk => chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)));
      request.once("end", () => {
        const raw = Buffer.concat(chunks);
        const sha256 = createHash("sha256").update(raw).digest("hex");
        response.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({ size: raw.length, sha256 }));
      });
      return;
    }
    if (parsed.pathname === "/big.bin") {
      return response.writeHead(200, {
        "Content-Type": "application/octet-stream",
        "Content-Disposition": 'attachment; filename="big-1mib.bin"',
      }).end(Buffer.alloc(1024 * 1024, 0x6b));
    }
    if (parsed.pathname === "/files-demo") {
      return response.end(`<!doctype html><title>Files</title><main>
        <h1>Files</h1>
        <a href="/big.bin" download>Download 1 MiB</a>
        <label>Attach file <input id="file-in" type="file"></label>
        <output id="file-out">No upload</output>
      </main>
      <script>
        document.getElementById("file-in").addEventListener("change", async event => {
          const file = event.target.files[0];
          if (!file) return;
          const resp = await fetch("/upload-echo", { method: "POST", body: await file.arrayBuffer() });
          const data = await resp.json();
          document.getElementById("file-out").textContent = "Uploaded " + file.name + " " + data.size + " " + data.sha256;
        });
      </script>`);
    }
    if (parsed.pathname === "/settings") {
      return response.end(`<!doctype html><title>Security &amp; 2FA</title><main><nav><a href="/settings">Security &amp; 2FA</a></nav><h1>Security &amp; 2FA</h1><p>Manage two-factor authentication and MFA devices.</p><button>Sign out</button></main>`);
    }
    if (parsed.pathname === "/inbox") {
      return response.end(`<!doctype html><title>Inbox</title><main><h1>Inbox</h1><table><tbody><tr><td>Your verification code is 482913</td><td>You were signed out on iPhone</td></tr></tbody></table></main>`);
    }
    if (parsed.pathname === "/report.bin") {
      if (!hasValidCookie(request.headers.cookie)) return response.writeHead(401).end();
      return response.writeHead(200, {
        "Content-Type": "application/octet-stream",
        "Content-Disposition": 'attachment; filename="report.bin"',
      }).end(Buffer.alloc(96 * 1024, 0x42));
    }
    if (parsed.pathname === "/regal-like") {
      return response.end(`<!doctype html><title>Rewards</title><main><h1>My Rewards</h1><ul>${filler("Public showtime")}</ul><button>Log in</button></main>`);
    }
    if (parsed.pathname === "/embedded-login") {
      return response.end(`<!doctype html><title>Login</title><form onsubmit="return false">
        <label>Password<input type="password"></label><div id="turnstile_widget" hidden></div>
        <button type="submit" onclick="this.disabled=true; this.setAttribute('aria-busy','true')${parsed.searchParams.has("passes") ? "; setTimeout(() => { this.disabled=false; this.removeAttribute('aria-busy') }, 1500)" : ""}">Log In</button></form>`);
    }
    if (parsed.pathname === "/challenge") {
      return response.end(`<!doctype html><title>Security check</title><main><h1>Checking access</h1><ul>${filler("Background listing")}</ul><div role="alert">Verify you are human before continuing.</div></main>`);
    }
    if (request.url === "/redirect") {
      return response.writeHead(302, { location: `http://127.0.0.1:${target.port}/` }).end();
    }
    if (request.url === "/links") {
      return response.end(`<a href="http://127.0.0.1:${target.port}/">Outside</a><a href="/next" target="_blank">Popup</a><a href="about:blank">Blank</a>`);
    }
    if (request.url === "/large") {
      return response.end(Array.from({ length: 1000 }, (_, i) => `<button>Item ${i}</button>`).join(""));
    }
    if (request.url === "/search") return response.end(searchPage);
    if (request.url?.startsWith("/results")) {
      const q = parsed.searchParams.get("q") ?? "";
      const status = parsed.searchParams.get("status") ?? "";
      return response.end(`<!doctype html><title>Search results</title><h1>Results for ${q} (${status})</h1><a href="/search">Back to search</a>`);
    }
    if (request.url === "/delayed-orders") {
      return response.end(`<!doctype html><title>Delayed orders</title><main><h1>Orders</h1><p id="status"></p>
        <button onclick="document.getElementById('status').textContent='Loading orders...'">Refresh</button>
        <table><thead><tr><th>Order</th></tr></thead><tbody></tbody></table></main>
        <script>setTimeout(()=>{document.querySelector("tbody").innerHTML=[1,2,3,4,5].map(n=>"<tr><td>Delayed order "+n+"</td></tr>").join("")},900)</script>`);
    }
    if (request.url === "/orders") return response.end(ordersPage);
    if (parsed.pathname === "/otp-echo") {
      return response.end(`<!doctype html><title>Verify</title><main>
        <h1>Verify account</h1>
        <form method="post" action="/otp-echo">
          <label>Password <input id="echo-pass" type="password" name="password"></label>
          <label>Verification code <input id="echo-otp" type="text" autocomplete="one-time-code" name="code"></label>
          <span id="fail-wrap"><label>Failing code <input id="fail-otp" type="text" autocomplete="one-time-code" name="fail_code"></label></span>
          <label>ZIP code <input id="zip" type="text" inputmode="numeric" name="zip"></label>
        </form>
        <output id="echo-out">Ready</output>
        <button id="arm-fail" type="button" onclick="const w=document.getElementById('fail-wrap');w.inert=true;document.getElementById('fail-otp').value='814';document.getElementById('echo-out').textContent='Failed fill echo 814209';">Prepare failing field</button>
        <button id="clear-btn" type="button" onclick="document.getElementById('fail-wrap').inert=false;for(const i of document.querySelectorAll('input'))i.value='';document.getElementById('echo-out').textContent='Cleared';document.title='Cleared';">Clear</button>
        <a href="/next">Continue</a>
      </main>
      <script>
        for (const id of ["echo-pass", "echo-otp"]) {
          document.getElementById(id).addEventListener("input", event => {
            const val = event.target.value;
            document.getElementById("echo-out").textContent = "Echoed " + val;
            document.title = "Echo " + val;
          });
        }
      </script>`);
    }
    response.end(request.url === "/next" ? "<!doctype html><title>Next page</title><h1>Arrived</h1>" : page);
  });
  site.listen(0, "127.0.0.1");
  await once(site, "listening");
  const address = site.address();
  assert.ok(address && typeof address === "object");
  const origin = `http://127.0.0.1:${address.port}`;
  const a = randomBytes(32).toString("hex");
  const b = randomBytes(32).toString("hex");
  const root = await mkdtemp(join(tmpdir(), "browsa-test-"));
  const gate: Gate = async req => {
    if (req.headers.authorization === "Bearer " + a) return "alpha@example.test";
    if (req.headers.authorization === "Bearer " + b) return "beta@example.test";
    return;
  };
  let registry = new Registry(root, idleMs ?? 600000);
  registry.attach("alpha", origin, true);
  registry.attach("beta", origin, true);
  for (const name of ["alpha", "beta"]) {
    registry.db.prepare("INSERT INTO profiles VALUES (?, ?)").run(name, origin);
    await registry.change({ name, action: "grant", identity: name + "@example.test" });
  }
  let server = await serve(registry, gate);
  const clients = new Set<Awaited<ReturnType<typeof connect>>>();
  t.after(async () => {
    await Promise.all([...clients].map(client => client.close()));
    await server.stop();
    site.close();
    destination.close();
    await rm(root, { force: true, recursive: true, maxRetries: 3 });
  });
  async function client(token = a) {
    const connected = await connect(server.url, token);
    clients.add(connected);
    return connected;
  }
  return {
    get url() { return server.url; },
    get dashboard() { return server.dashboard; },
    get registry() { return registry; },
    stop: () => server.stop(),
    a, b,
    hits: () => hits,
    reservations: () => reservations,
    expireSessions: () => validTokens.clear(),
    client,
    async restart() {
      await Promise.all([...clients].map(item => item.close()));
      clients.clear();
      await server.stop();
      registry = new Registry(root, idleMs ?? 600000);
      registry.attach("alpha", origin, true);
      registry.attach("beta", origin, true);
      server = await serve(registry, gate);
    },
  };
}
