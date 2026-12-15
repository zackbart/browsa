import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Registry, operation } from "../src/registry.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import { generateKeyPair, SignJWT } from "jose";
import { IncomingMessage } from "node:http";
import { Socket } from "node:net";
import { cloudflare } from "../src/access.ts";
import { publicAddress, siteProxy } from "../src/network.ts";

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
});

test("trusted HTTPS origins and profile grants round-trip independently", async t => {
  const root = await mkdtemp(join(tmpdir(), "browsa-sites-"));
  t.after(() => rm(root, { force: true, recursive: true }));
  const registry = new Registry(root, 600000);
  const create = { action: "create", name: "docs", origin: "https://example.test" };
  for (const site of ["http://assets.example.test", "https://example.test/path", "https://example.test:8080"]) {
    assert.equal(operation.safeParse({ ...create, trusted: [site] }).success, false);
  }
  const trusted = ["https://assets.example.test"];
  await registry.change(operation.parse({ ...create, trusted }));
  await registry.change({ action: "grant", name: "docs", identity: "docs@example.test" });
  await registry.stop();
  const restored = new Registry(root, 600000);
  assert.deepEqual(restored.allowed("docs@example.test"), ["docs"]);
  assert.deepEqual(restored.list().find(row => row.name === "docs")?.trusted, trusted);
  assert.deepEqual(restored.list().find(row => row.name === "playground")?.trusted, []);
  await restored.stop();
});
