import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { Registry } from "../src/registry.ts";
import { serve } from "../src/server.ts";

type Result = { tabs?: { current: boolean; id: number; url: string }[]; file?: { data: string }; recovered?: string; outcome?: { verified?: boolean }; session: string; revision: number; view: string; completed: number; error?: string };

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

  const act = (page: Result, command: object, error = false) => call("run", {
    session: form.session, revision: page.revision, ...command,
  }, error);
  const upload = /^(\d+\.\d+) .*?(?:file input|choose file)/im.exec(selected.view)?.[1];
  assert.ok(upload, selected.view);
  const attached = await act(selected, { steps: [{ action: "upload", name: "sample.txt", data: "aGVsbG8=", ref: upload }] });
  assert.equal(attached.completed, 1);
  const target = "/selenium/web/web-form.html";
  const read = await act(attached, { download: target });
  assert.match(Buffer.from(read.file!.data, "base64").toString(), /<form/i);
  const denied = await act(read, { download: "//example.invalid/file" }, true);
  assert.equal(denied.file, undefined);
  const extra = await act(denied, { tab: { open: target + "?private=yes" } });
  assert.equal(extra.tabs?.length, 2);
  assert.ok(extra.tabs.every(t => !t.url.includes("?")));
  const original = extra.tabs.find(t => !t.current)!;
  const staleRef = await act(extra, { steps: [{ action: "click", ref: dropdown }] }, true);
  assert.equal(staleRef.completed, 0);
  const switched = await act(extra, { tab: original.id });
  assert.match(switched.view, /option Two selected/);
  const closed = await act(switched, { tab: "close" });
  assert.equal(closed.tabs?.length, 1);
  assert.equal(closed.tabs[0]?.current, true);

  const links = await act(closed, { navigate: "/selenium/web/xhtmlTest.html", find: "Open new window" });
  const popup = /^(\d+\.\d+) link Open new window/m.exec(links.view)?.[1];
  assert.ok(popup, links.view);
  const clicked = await act(links, { steps: [{ action: "click", ref: popup }] });
  let listed = await act(clicked, { tab: "list" });
  for (let i = 0; i < 8 && listed.tabs?.length !== 2; i++) {
    await new Promise(done => setTimeout(done, 250));
    listed = await act(listed, { tab: "list" });
  }
  const child = listed.tabs?.find(item => item.url.endsWith("/resultPage.html"));
  assert.ok(child, JSON.stringify(listed.tabs));
  const chosen = await act(listed, { tab: child.id });
  assert.ok(chosen.tabs?.find(item => item.current && item.id === child.id));
});
