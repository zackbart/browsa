import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer, IncomingMessage } from "node:http";
import { Socket } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { promisify } from "node:util";
import { Registry, operation } from "../src/registry.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import { generateKeyPair, SignJWT } from "jose";
import { cloudflare } from "../src/access.ts";
import { publicAddress, siteProxy } from "../src/network.ts";
import { openInput } from "../src/server.ts";
import { expectSpec } from "../src/state.ts";
import { runInput } from "../src/tab.ts";

const execFileAsync = promisify(execFile);

test("Access requires an app JWT for this host, audience and identity", async () => {
  const owner = "operator@example.test";
  const dashboard = { host: "browser.example.test", audience: "dashboard" };
  const mcp = { host: "agent.example.test", audience: "agent-api" };
  const team = "test.cloudflareaccess.com";
  const keys = await generateKeyPair("RS256");
  const gate = cloudflare({ owner, team, dashboard, mcp }, async () => keys.publicKey);
  const user = { type: "app", sub: "operator", email: owner };
  const service = { type: "app", sub: "", common_name: "agentclientid.access" };
  async function check(scope: "dashboard" | "mcp", claims: object, headers = {}) {
    const app = scope === "mcp" ? mcp : dashboard;
    const token = await new SignJWT({ iss: "https://" + team, aud: [app.audience], exp: Math.floor(Date.now()/1000) + 60, ...claims })
      .setProtectedHeader({ alg: "RS256" }).setIssuedAt().sign(keys.privateKey);
    const request = new IncomingMessage(new Socket());
    request.headers = { host: app.host, "cf-access-jwt-assertion": token, ...headers };
    return gate(request, scope);
  }
  assert.equal(await check("dashboard", user), owner);
  assert.equal(await check("mcp", user), owner);
  assert.equal(await check("mcp", service), service.common_name);
  assert.equal(await check("dashboard", service), undefined);
  assert.equal(await check("dashboard", { ...user, email: "other@example.test" }), undefined);
  assert.equal(await check("dashboard", { ...user, aud: mcp.audience }), undefined);
  assert.equal(await check("mcp", { ...user, aud: dashboard.audience }), undefined);
  assert.equal(await check("mcp", user, { host: dashboard.host }), undefined);
  assert.equal(await check("dashboard", user, { origin: "https://" + mcp.host }), undefined);
  assert.equal(await check("dashboard", user, { "cf-access-jwt-assertion": "fake" }), undefined);
  assert.equal(await check("dashboard", { ...user, exp: 1 }), undefined);
  assert.equal(await check("mcp", { ...user, iss: "https://wrong.cloudflareaccess.com" }), undefined);
});

test("proxy refuses private addresses and sites outside the allowlist", async t => {
  for (const ip of ["127.0.0.1", "169.254.169.254", "192.168.0.1", "100.64.0.1", "::ffff:10.0.0.1", "::1"]) {
    assert.equal(publicAddress(ip), false);
  }
  assert.equal(publicAddress("1.1.1.1"), true);
  const proxy = await siteProxy(new Set(["https://127.0.0.1"]));
  t.after(() => proxy.close());
  for (const host of ["127.0.0.1", "example.invalid"]) {
    const socket = new Socket();
    socket.setTimeout(1500, () => socket.destroy(new Error("Proxy did not reject connection")));
    socket.connect(Number(new URL(proxy.url).port), "127.0.0.1");
    socket.write("CONNECT " + host + ":443 HTTP/1.1\r\nHost: " + host + "\r\n\r\n");
    let response = "";
    for await (const data of socket) response += data;
    assert.match(response, /^HTTP\/1.1 403 Forbidden/);
    assert.ok(!response.includes(host));
  }
  assert.deepEqual(proxy.diagnostics(), { denied: 1, private: 1, dns: 0, connect: 0 });
  const openProxy = await siteProxy();
  t.after(() => openProxy.close());
  for (const target of [
    "127.0.0.1:443", "169.254.169.254:443", "[::1]:443", "100.64.0.1:443",
    "example.invalid:443", "service.local:443", "example.com:80",
  ]) {
    const socket = new Socket();
    socket.setTimeout(1500, () => socket.destroy(new Error("Proxy did not reject connection")));
    socket.connect(Number(new URL(openProxy.url).port), "127.0.0.1");
    socket.write("CONNECT " + target + " HTTP/1.1\r\nHost: " + target + "\r\n\r\n");
    let response = "";
    for await (const data of socket) response += data;
    assert.match(response, /^HTTP\/1.1 403 Forbidden/);
  }
  assert.deepEqual(openProxy.diagnostics(), { denied: 3, private: 4, dns: 0, connect: 0 });
});

test("trusted HTTPS origins, unrestricted profiles and profile grants round-trip independently", async t => {
  const root = await mkdtemp(join(tmpdir(), "browsa-sites-"));
  t.after(() => rm(root, { force: true, recursive: true }));
  const registry = new Registry(root, 600000);
  const create = { action: "create", name: "docs", origin: "https://example.test" };
  for (const site of ["http://assets.example.test", "https://example.test/path", "https://example.test:8080"]) {
    assert.equal(operation.safeParse({ ...create, trusted: [site] }).success, false);
  }
  assert.equal(operation.safeParse({ action: "create", name: "bad", trusted: ["https://a.example.test"] }).success, false);
  const trusted = ["https://assets.example.test"];
  await registry.change(operation.parse({ ...create, trusted }));
  await registry.change(operation.parse({ action: "create", name: "work" }));
  await registry.change({ action: "grant", name: "docs", identity: "docs@example.test" });
  await registry.change({ action: "grant", name: "work", identity: "docs@example.test" });
  await registry.stop();
  const restored = new Registry(root, 600000);
  assert.deepEqual(restored.allowed("docs@example.test"), ["docs", "work"]);
  assert.deepEqual(restored.list().find(row => row.name === "docs")?.trusted, trusted);
  assert.equal(restored.list().find(row => row.name === "work")?.origin, "");
  assert.equal(restored.profiles.get("work")?.sites, undefined);
  assert.deepEqual(restored.list().find(row => row.name === "playground")?.trusted, []);
  const described = restored.describe("docs@example.test");
  assert.deepEqual(described, [
    { name: "docs", sites: ["https://example.test", "https://assets.example.test"], state: "idle", resumable: true },
    {
      name: "work", sites: "any_https", state: "idle", resumable: false,
      guidance: "Idle unrestricted profile. Pass an https:// url to open.",
    },
  ]);
  assert.ok(operation.safeParse({ action: "start", name: "work", url: "https://example.com/start" }).success);
  assert.equal(operation.safeParse({ action: "start", name: "work", url: "http://example.com" }).success, false);
  await restored.stop();
});

test("schema validation produces explicit error messages for incompatible options", () => {
  const session = randomUUID();
  const cases: [ReturnType<typeof openInput.safeParse>, RegExp][] = [
    [openInput.safeParse({ path: "/a", url: "https://example.com" }), /either path or url/i],
    [openInput.safeParse({ resume: true, path: "/a" }), /combine resume/i],
    [openInput.safeParse({ session }), /session requires resume/i],
    [openInput.safeParse({ path: "/a", mode: "changes" }), /changes.*requires resume/i],
    [runInput.safeParse({ session, navigate: "/", tab: "list" }), /at most one/i],
    [runInput.safeParse({ session, mode: "changes", offset: 10 }), /changes.*non-zero offset/i],
    [runInput.safeParse({ session, steps: [{ action: "scroll" }] }), /scroll requires/i],
    [runInput.safeParse({ session, steps: [{ action: "scroll", to: "bottom", deltaY: 100 }] }), /combine to with deltaY/i],
    [expectSpec.safeParse({}), /expect requires/i],
  ];
  for (const [parsed, pattern] of cases) {
    assert.equal(parsed.success, false);
    const messages = parsed.error.issues.map(issue => issue.message).join("; ");
    assert.match(messages, pattern);
  }
});

test("Registry upgrades old v1 and v2 SQLite schemas without losing profiles, grants, or resume paths", async t => {
  const rootV1 = await mkdtemp(join(tmpdir(), "browsa-v1-"));
  const rootV2 = await mkdtemp(join(tmpdir(), "browsa-v2-"));
  t.after(async () => {
    await rm(rootV1, { recursive: true, force: true });
    await rm(rootV2, { recursive: true, force: true });
  });

  const db1 = new DatabaseSync(join(rootV1, "browsa.sqlite"));
  db1.exec(`
    CREATE TABLE profiles(name TEXT PRIMARY KEY, origin TEXT NOT NULL);
    CREATE TABLE trusted(name TEXT REFERENCES profiles(name), origin TEXT, PRIMARY KEY(name, origin));
    CREATE TABLE grants(name TEXT REFERENCES profiles(name), identity TEXT, PRIMARY KEY(name, identity));
  `);
  db1.prepare("INSERT INTO profiles VALUES (?, ?)").run("legacy", "https://example.test");
  db1.prepare("INSERT INTO trusted VALUES (?, ?)").run("legacy", "https://auth.example.test");
  db1.prepare("INSERT INTO grants VALUES (?, ?)").run("legacy", "user@example.test");
  db1.close();

  const reg1 = new Registry(rootV1, 600000);
  t.after(() => reg1.stop());
  assert.deepEqual(reg1.allowed("user@example.test"), ["legacy"]);
  assert.deepEqual(reg1.list().find(p => p.name === "legacy")?.trusted, ["https://auth.example.test"]);

  const db2 = new DatabaseSync(join(rootV2, "browsa.sqlite"));
  db2.exec(`
    CREATE TABLE profiles(name TEXT PRIMARY KEY, origin TEXT NOT NULL);
    CREATE TABLE trusted(name TEXT REFERENCES profiles(name), origin TEXT, PRIMARY KEY(name, origin));
    CREATE TABLE grants(name TEXT REFERENCES profiles(name), identity TEXT, PRIMARY KEY(name, identity));
    CREATE TABLE resume_paths(
      name TEXT, identity TEXT, path TEXT NOT NULL, PRIMARY KEY(name, identity),
      FOREIGN KEY(name, identity) REFERENCES grants(name, identity) ON DELETE CASCADE
    );
  `);
  db2.prepare("INSERT INTO profiles VALUES (?, ?)").run("legacy2", "https://example.test");
  db2.prepare("INSERT INTO grants VALUES (?, ?)").run("legacy2", "user@example.test");
  db2.prepare("INSERT INTO resume_paths VALUES (?, ?, ?)").run("legacy2", "user@example.test", "/orders");
  db2.close();

  const reg2 = new Registry(rootV2, 600000);
  t.after(() => reg2.stop());
  assert.deepEqual(reg2.allowed("user@example.test"), ["legacy2"]);
  const row = reg2.db.prepare("SELECT path, dropped FROM resume_paths WHERE name = ? AND identity = ?").get("legacy2", "user@example.test") as { path: string; dropped: number };
  assert.deepEqual({ path: row.path, dropped: row.dropped }, { path: "/orders", dropped: 0 });
});

test("scripts/file.ts sends cf-access-token and refuses Access login redirects instead of saving HTML", async t => {
  const work = await mkdtemp(join(tmpdir(), "browsa-file-auth-"));
  t.after(() => rm(work, { recursive: true, force: true }));
  const seenHeaders: Record<string, string | string[] | undefined>[] = [];
  const server = createServer((req, res) => {
    seenHeaders.push(req.headers);
    if (req.url === "/login") {
      res.writeHead(200, { "Content-Type": "text/html" }).end("<html>Access Login</html>");
      return;
    }
    res.writeHead(302, { Location: "/login" }).end();
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => { server.close(); server.closeAllConnections(); });
  const addr = server.address();
  assert.ok(addr && typeof addr === "object");

  const helper = resolve("scripts/file.ts");
  const srcPath = join(work, "up.bin");
  const dstPath = join(work, "down.bin");
  await writeFile(srcPath, Buffer.from("abc"));
  const env = {
    ...process.env,
    BROWSA_MCP_URL: `http://127.0.0.1:${addr.port}/mcp`,
    CF_ACCESS_JWT: "test-jwt-value",
  };
  await assert.rejects(
    execFileAsync(process.execPath, [helper, "download", randomUUID(), "report.bin", dstPath], { env }),
    /Authentication required/,
  );
  assert.equal(existsSync(dstPath), false);
  await assert.rejects(
    execFileAsync(process.execPath, [helper, "upload", randomUUID(), srcPath], { env }),
    /Authentication required/,
  );
  assert.equal(seenHeaders[0]?.["cf-access-token"], "test-jwt-value");
  assert.equal(seenHeaders[0]?.["cf-access-jwt-assertion"], "test-jwt-value");
});
