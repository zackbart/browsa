import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { Registry } from "../src/registry.ts";
import { serve } from "../src/server.ts";

type Result = {
  tabs?: { current: boolean; id: number; url: string; title?: string }[];
  file?: { name: string; size: number; offset?: number; nextOffset?: number; data?: string };
  downloads?: { name: string; size: number }[];
  recovered?: string;
  refused?: boolean;
  notice?: string;
  outcome?: { verified?: boolean };
  session: string;
  revision: number;
  url?: string;
  view?: string;
  completed: number;
  error?: string;
};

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
  registry.create("first", "https://demo.playwright.dev");
  registry.create("second", "https://demo.playwright.dev");
  registry.create("open");
  for (const name of ["first", "second", "open"]) {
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
    assert.equal(!!result.error, error, result.error ?? JSON.stringify(result));
    return result;
  }

  const [first, second] = await Promise.all([
    call("open", { profile: "first", path: "/todomvc/" }),
    call("open", { profile: "second", path: "/todomvc/" }),
  ]);
  const { session, revision } = first;
  const ref = /^(\d+\.\d+) textbox What needs/m.exec(first.view ?? "")?.[1];
  assert.ok(ref);
  const value = "Read a book";
  const result = await call("run", {
    session, revision,
    steps: [
      { action: "type", ref, value },
      { action: "press", ref, key: "Enter" },
      { action: "scroll", deltaY: 120 },
    ],
    waitFor: { text: value },
    expect: { path: "/todomvc/", text: value },
  });
  assert.equal(result.completed, 3);
  assert.equal(result.outcome?.verified, true);
  assert.ok((result.view ?? "").includes(value));

  const blockedCrossSite = await call("run", {
    session, revision: result.revision, navigate: "https://www.selenium.dev/selenium/web/web-form.html",
  }, true);
  assert.equal(blockedCrossSite.completed, 0);

  const stale = await call("run", { session, revision, steps: [{ action: "press", ref, key: "Enter" }] }, true);
  assert.equal(stale.completed, 0);
  assert.ok(!((await call("run", { session: second.session })).view ?? "").includes(value));

  const profile = registry.profiles.get("first")!;
  await profile.take();
  assert.match((await call("run", { session }, true)).error!, /human/i);
  assert.equal((await profile.frame(session)).readUInt16BE(), 0xffd8);
  await profile.input(profile.status().control, { type: "key", value: "Escape" });
  profile.handBack();
  assert.equal((await call("open", { profile: "first", resume: true }, true)).refused, true);
  assert.ok(((await call("open", { profile: "first", resume: true, session })).view ?? "").includes(value));
  await call("close", { session });
  await call("close", { session: second.session });

  const [resumed, unrestricted] = await Promise.all([
    call("open", { profile: "first", resume: true, expect: { path: "/todomvc/", text: value } }),
    call("open", { profile: "open", url: "https://demo.playwright.dev/todomvc/" }),
  ]);
  assert.equal(resumed.recovered, "relaunch");
  assert.equal(resumed.outcome?.verified, true);
  assert.ok((resumed.view ?? "").includes(value));

  const act = (page: Result, command: object, error = false) => call("run", {
    session: unrestricted.session, revision: page.revision, ...command,
  }, error);
  const form = await act(unrestricted, {
    navigate: "https://www.selenium.dev/selenium/web/web-form.html",
    find: "select",
  });
  assert.match(form.url ?? "", /^https:\/\/www\.selenium\.dev\//);
  const dropdown = /^(\d+\.\d+) combobox Dropdown \(select\)/m.exec(form.view ?? "")?.[1];
  assert.ok(dropdown);
  const selectedByValue = await act(form, { steps: [{ action: "select", ref: dropdown, value: "2" }] });
  assert.match(selectedByValue.view ?? "", /option Two selected/);
  const dropdownAgain = /^(\d+\.\d+) combobox Dropdown \(select\)/m.exec(selectedByValue.view ?? "")?.[1];
  assert.ok(dropdownAgain);
  const selected = await act(selectedByValue, { steps: [{ action: "select", ref: dropdownAgain, value: "Three" }] });
  assert.match(selected.view ?? "", /option Three selected/);

  const upload = /^(\d+\.\d+) .*?(?:file input|choose file)/im.exec(selected.view ?? "")?.[1];
  assert.ok(upload, selected.view);
  const mediumUpload = randomBytes(96 * 1024).toString("base64");
  const attached = await act(selected, {
    steps: [{ action: "upload", name: "large-sample.bin", data: mediumUpload, ref: upload }],
  });
  assert.equal(attached.completed, 1);

  const extra = await act(attached, { tab: { open: "https://demo.playwright.dev/todomvc/?private=yes" } });
  assert.equal(extra.tabs?.length, 2);
  assert.ok(extra.tabs.every(item => !item.url.includes("?")));
  assert.ok(extra.tabs.some(item => Boolean(item.title)));
  const original = extra.tabs.find(item => !item.current)!;
  const staleRef = await act(extra, { steps: [{ action: "click", ref: dropdown }] }, true);
  assert.equal(staleRef.completed, 0);
  const switched = await act(extra, { tab: original.id });
  assert.match(switched.view ?? "", /option Three selected/);
  const closed = await act(switched, { tab: "close" });
  assert.equal(closed.tabs?.length, 1);
  assert.equal(closed.tabs[0]?.current, true);

  const links = await act(closed, { navigate: "https://www.selenium.dev/selenium/web/xhtmlTest.html", find: "Open new window" });
  const popup = /^(\d+\.\d+) link Open new window/m.exec(links.view ?? "")?.[1];
  assert.ok(popup, links.view);
  const clicked = await act(links, { steps: [{ action: "click", ref: popup }] });
  let listed = await act(clicked, { tab: "list" });
  assert.equal(listed.revision, clicked.revision);
  assert.equal(listed.view, undefined);
  for (let i = 0; i < 8 && listed.tabs?.length !== 2; i++) {
    await new Promise(done => setTimeout(done, 250));
    listed = await act(listed, { tab: "list" });
  }
  const child = listed.tabs?.find(item => item.url.endsWith("/resultPage.html"));
  assert.ok(child, JSON.stringify(listed.tabs));
  const chosen = await act(listed, { tab: child.id });
  assert.ok(chosen.tabs?.find(item => item.current && item.id === child.id));

  const example = await act(chosen, { navigate: "https://example.com/" });
  const moreInfo = /^(\d+\.\d+) link .*?(?:more information|learn more)/im.exec(example.view ?? "")?.[1];
  assert.ok(moreInfo, example.view);
  const crossClicked = await act(example, { steps: [{ action: "click", ref: moreInfo }] });
  assert.match(crossClicked.url ?? "", /^https:\/\/www\.iana\.org\//);
});
