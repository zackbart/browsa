import assert from "node:assert/strict";
import { once } from "node:events";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { randomUUID } from "node:crypto";
import { chromium } from "playwright-core";
import { credentialBridge, type ResolveLogin } from "../src/credentials.ts";
import { submitLogin } from "../src/signin.ts";
import { runInput } from "../src/tab.ts";
import type { Relay } from "../src/relay.ts";

const owner = { profile: "example", identity: "test@example.test" };
const url = "https://example.test/login";
const account = { username: "user@example.test", password: "synthetic", landing: "/account", flow: "form" as const };

test("sign-in requires a separate action and never accepts target fields, credentials or an item", () => {
  const input = { session: randomUUID(), revision: 1, signIn: true };
  assert.ok(runInput.safeParse(input).success);
  for (const extra of [{ steps: [] }, { navigate: "/" }, { item: "other" }, { ref: "1.2" }, { password: "x" }, { expect: { path: "/" } }]) {
    assert.equal(runInput.safeParse({ ...input, ...extra }).success, false);
  }
});

test("host requests contain metadata only and cancelled requests cannot deliver to another job", async t => {
  const path = join(tmpdir(), randomUUID());
  const bridge = await credentialBridge(path);
  t.after(() => bridge.close());
  const login = { ...owner, url, flow: "form" as const };
  const controller = new AbortController();
  assert.equal(await bridge.resolve(login, controller.signal), undefined);
  const worker = connect(path);
  t.after(() => { worker.destroy(); });
  worker.write("watch\n");
  const send = async (data: object) => {
    const socket = connect(path);
    socket.end(JSON.stringify(data) + "\n");
    await once(socket, "close");
  };
  await send({ id: randomUUID() });
  const request = async () => {
    const received = once(worker, "data");
    const response = bridge.resolve(login, controller.signal);
    const { id, ...meta } = JSON.parse(String((await received)[0]));
    assert.deepEqual(meta, login);
    return { id, response };
  };
  const first = await request();
  controller.abort();
  assert.equal(await first.response, undefined);
  const signal = new AbortController().signal;
  const next = once(worker, "data");
  const result = bridge.resolve(login, signal);
  const { id } = JSON.parse(String((await next)[0]));
  await send({ id: first.id, account });
  await send({ id, account: { ...account, username: "next" } });
  assert.equal((await result)?.username, "next");
});

test("only an approved same-page POST receives a login and its fields stay blank", async t => {
  const browser = await chromium.launch({ headless: false, chromiumSandbox: true });
  t.after(() => browser.close());
  const page = await browser.newPage();
  let submissions = 0;
  await page.route("**/*", async route => {
    const req = route.request();
    if (req.method() === "POST") {
      submissions++;
      assert.equal(req.url(), url);
      assert.deepEqual(Object.fromEntries(new URLSearchParams(req.postData()!)), {
        user: account.username, pass: account.password, csrf: "nonce",
      });
      return route.fulfill({ status: 200 });
    }
    await route.fulfill({ contentType: "text/html", body: '<form method="post"><input name="user" type="email"><input name="pass" type="password"><input type="hidden" name="csrf" value="nonce"></form>' });
  });
  await page.goto(url);
  const relay: Pick<Relay, "call"> = { async call(name, args) {
    assert.equal(name, "eval");
    const value = await page.evaluate("(" + args!.expression + ")(null," + JSON.stringify(args!.arg) + ")");
    return { structuredContent: { value }, content: [] };
  } };
  const login = (resolve: ResolveLogin, target = url) => submitLogin(relay, 1, target, resolve, owner, new AbortController().signal);
  const never = () => { throw new Error("Unexpected lookup"); };
  assert.equal(await login(never, url + "?next=other"), undefined);
  await page.evaluate(() => { document.forms[0]!.action = "https://other.test/"; });
  assert.equal(await login(never), undefined);
  await page.evaluate(() => { document.forms[0]!.action = location.href; });
  assert.equal(await login(async () => undefined), undefined);
  await assert.rejects(login(async () => {
    await page.evaluate(() => { document.forms[0]!.method = "get"; });
    return account;
  }));
  assert.equal(submissions, 0);
  await page.evaluate(() => { document.forms[0]!.method = "post"; });
  const verified = await login(async job => {
    assert.deepEqual(job, { ...owner, url, flow: "form" as const });
    return account;
  });
  assert.equal(verified?.pathname, "/account");
  assert.equal(submissions, 1);
  assert.deepEqual(await page.locator("input:not([type=hidden])").evaluateAll(fields => fields.map(field => (field as HTMLInputElement).value)), ["", ""]);
});

test("a dialog uses a separate tab, submits once and closes the tab even on a timeout", async t => {
  const browser = await chromium.launch({ headless: false, chromiumSandbox: true });
  t.after(() => browser.close());
  const original = await browser.newPage();
  const hidden = await browser.newPage();
  let attempts = 0;
  let closed = false;
  for (const page of [original, hidden]) {
    await page.route("**/*", route => route.fulfill({ contentType: "text/html", body: `
      <button onclick="document.forms[0].hidden=false">Login</button>
      <form hidden onsubmit="event.preventDefault();this.dataset.sent='yes'">
        <input type="email" autocomplete="username">
        <input type="password" autocomplete="current-password">
        <button type="submit">Log In</button>
      </form>` }));
    await page.goto(url);
  }
  await original.getByText("Login", { exact: true }).click();
  const relay: Pick<Relay, "call"> = { async call(name, args) {
    if (name === "navigate") {
      assert.deepEqual(args?.allowedOrigins, ["https://example.test"]);
      return { structuredContent: { tab: 2, url }, content: [] };
    }
    if (name === "wait_for") throw new Error("Timeout");
    if (name === "tabs") {
      assert.deepEqual(args, { action: "close", tab: 2 });
      assert.equal(await hidden.locator("form").getAttribute("data-sent"), "yes");
      await hidden.close();
      closed = true;
      return { content: [] };
    }
    assert.equal(name, "eval");
    if (JSON.stringify(args?.arg)?.includes(account.password)) {
      assert.equal(args?.tab, 2);
      attempts++;
    }
    const target = args?.tab === 1 ? original : hidden;
    const value = await target.evaluate("(" + args!.expression + ")(null," + JSON.stringify(args!.arg) + ")");
    return { structuredContent: { value }, content: [] };
  } };
  await assert.rejects(submitLogin(relay, 1, url, async () => ({ ...account, flow: "dialog" }), owner,
    new AbortController().signal), /Timeout/);
  assert.equal(attempts, 1);
  assert.equal(closed, true);
  assert.equal(await original.locator("input[type=password]").inputValue(), "");
});
