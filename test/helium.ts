import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { Registry } from "../src/registry.ts";
import { serve } from "../src/server.ts";

type Result = { recovered?: string; outcome?: { verified?: boolean }; session: string; revision: number; view: string; completed: number; error?: string };

test("public sites through Helium, OpenCode Browse and Browsa MCP", async t => {
  assert.equal(process.env.BROWSA_ENGINE, "helium");
  const root = await mkdtemp(join(tmpdir(), "public-"));
  const registry = new Registry(root, 90000);
  const identity = "test@example.test";
  const server = await serve(registry, async () => identity);
  t.after(async () => {
    await server.stop();
    await rm(root, { recursive: true, force: true });
  });
  for (const name of ["first", "second", "form"]) {
    registry.create(name, name === "form" ? "https://www.selenium.dev" : "https://demo.playwright.dev");
    await registry.change({ action: "grant", name, identity });
  }
  let id = 0;
  async function call(name: string, args: object, error = false) {
    const response = await fetch(server.url, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
      body: JSON.stringify({ jsonrpc: "2.0", id: ++id, method: "tools/call", params: { name, arguments: args } }),
    });
    const body = await response.text();
    const message = JSON.parse(/^data: (.+)$/m.exec(body)?.[1] ?? body);
    const result = JSON.parse(message.result.content[0].text) as Result;
    assert.equal(!!result.error, error, result.error);
    return result;
  }
  const open = (profile: string) => call("open", { profile, path: "/todomvc/" });
  const [first, second] = await Promise.all([open("first"), open("second")]);
  const { session, revision } = first;
  const ref = /^(\d+\.\d+) textbox What needs/m.exec(first.view)?.[1];
  assert.ok(ref);
  const value = "Read a book";
  const result = await call("run", { session, revision, steps: [
    { action: "fill", ref, value }, { action: "press", ref, key: "Enter" },
  ], waitFor: { text: value }, expect: { path: "/todomvc/", text: value } });
  assert.equal(result.completed, 2);
  assert.equal(result.outcome?.verified, true);
  assert.ok(result.view.includes(value));
  const stale = await call("run", { session, revision, steps: [{ action: "press", ref, key: "Enter" }] }, true);
  assert.equal(stale.completed, 0);
  assert.ok(!(await call("run", { session: second.session })).view.includes(value));
  const profile = registry.profiles.get("first")!;
  await profile.take();
  assert.match((await call("run", { session }, true)).error!, /human/i);
  assert.equal((await profile.frame(session)).readUInt16BE(), 0xffd8);
  await profile.input(profile.status().control, { type: "key", value: "Escape" });
  profile.handBack();
  assert.ok((await call("open", { profile: "first", resume: true })).view.includes(value));
  await call("close", { session });
  await call("close", { session: second.session });
  const [resumed, form] = await Promise.all([
    call("open", { profile: "first", resume: true, expect: { path: "/todomvc/", text: value } }),
    call("open", { profile: "form", path: "/selenium/web/web-form.html", find: "select" }),
  ]);
  assert.equal(resumed.recovered, "relaunch");
  assert.equal(resumed.outcome?.verified, true);
  assert.ok(resumed.view.includes(value));
  const dropdown = /^(\d+\.\d+) combobox Dropdown \(select\)/m.exec(form.view)?.[1];
  assert.ok(dropdown);
  const selected = await call("run", {
    session: form.session, revision: form.revision, steps: [{ action: "select", ref: dropdown, value: "2" }],
  });
  assert.match(selected.view, /option Two selected/);
});
