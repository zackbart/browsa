import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { fixture, ref } from "./fixture.ts";

test("reconnect, batch once, release and isolate persisted site data", async t => {
  const f = await fixture(t);
  const first = await f.client();
  const { session, view, revision } = await first.call("open");
  assert.ok(session && view);
  await first.close();
  const second = await f.client();
  const other = await f.client(f.b);
  await other.call("run", { session }, true);
  await other.call("close", { session }, true);
  await second.call("open", {}, true);
  const steps = [
    { action: "fill", ref: ref(view, "textbox Item"), value: "oats" },
    { action: "click", ref: ref(view, "button Save") },
  ];
  const saved = await second.call("run", { session, revision, steps });
  assert.equal(saved.completed, 2);
  assert.match(saved.view ?? "", /oats saved 1/);
  await second.call("run", { session, revision, steps }, true);
  assert.match((await second.call("run", { session })).view ?? "", /oats saved 1/);
  const recovered = await second.call("open", { resume: true });
  assert.equal(recovered.session, session);
  assert.match(recovered.view ?? "", /oats saved 1/);
  assert.ok((await second.call("close", { session })).closed);
  await second.call("run", { session }, true);
  assert.match((await other.call("open")).view ?? "", /empty/);
  const reopened = await second.call("open");
  assert.notEqual(reopened.session, session);
  assert.match(reopened.view ?? "", /oats/);
});

test("reject foreign sites, browser origins and unknown credentials", async t => {
  const f = await fixture(t);
  assert.equal((await fetch(f.url, { method: "POST" })).status, 401);
  assert.equal((await fetch(f.url, { method: "POST", headers: { Authorization: "Bearer invalid" } })).status, 401);
  assert.equal((await fetch(f.url, { headers: { Authorization: `Bearer ${f.a}`, Origin: "https://example.invalid" } })).status, 403);
  const client = await f.client();
  await client.call("open", { path: `//${f.url.host}/mcp` }, true);
  await client.call("open", { path: "/redirect" }, true);
  assert.equal(f.hits(), 0);
  await client.call("run", { session: randomUUID() }, true);
});

test("paginated observations stay bounded and expire old references", async t => {
  const client = await (await fixture(t)).client();
  const { session, view, nextOffset, revision } = await client.call("open", { path: "/large" });
  assert.ok(view && nextOffset);
  assert.ok(view.length <= 3200);
  const more = await client.call("run", { session, offset: nextOffset });
  assert.match(more.view ?? "", new RegExp(`button Item ${nextOffset}\\b`));
  const failed = await client.call("run", { session, revision, steps: [{ action: "click", ref: ref(view, "Item 0") }] }, true);
  assert.equal(failed.completed, 0);
});

test("stop a batch at navigation instead of using references on a different page", async t => {
  const client = await (await fixture(t)).client();
  const { session, view, revision } = await client.call("open");
  assert.ok(view);
  const stopped = await client.call("run", { session, revision, steps: [
    { action: "click", ref: ref(view, "link Next") },
    { action: "click", ref: ref(view, "button Save") },
  ] }, true);
  assert.equal(stopped.completed, 1);
  assert.match(stopped.view ?? "", /Arrived/);
});

test("a replaced element stops the batch before a later write", async t => {
  const client = await (await fixture(t)).client();
  const { session, view, revision } = await client.call("open");
  assert.ok(view);
  const stopped = await client.call("run", { session, revision, steps: [
    { action: "click", ref: ref(view, "button Replace") },
    { action: "click", ref: ref(view, "button Save") },
    { action: "fill", ref: ref(view, "textbox Item"), value: "not reached" },
  ] }, true);
  assert.equal(stopped.completed, 1);
  assert.match(stopped.view ?? "", /Replacement/);
});

test("a second client cannot steal an active lease, and an abandoned lease expires", async t => {
  const f = await fixture(t, 300);
  const first = await f.client();
  const second = await f.client();
  const opening = first.call("open");
  await new Promise(resolve => setTimeout(resolve, 80));
  await second.call("open", {}, true);
  const { session } = await opening;
  await first.close();
  await new Promise(resolve => setTimeout(resolve, 900));
  const next = await second.call("open");
  assert.ok(next.session);
  assert.notEqual(next.session, session);
  await second.call("run", { session }, true);
});

test("show changes or only controls without repeating the whole page", async t => {
  const client = await (await fixture(t)).client();
  const { session, view, revision } = await client.call("open");
  assert.ok(view);
  const changed = await client.call("run", {
    session, revision, mode: "changes", steps: [
      { action: "fill", ref: ref(view, "textbox Item"), value: "bread" },
      { action: "click", ref: ref(view, "button Save") },
    ],
  });
  assert.equal(changed.mode, "changes");
  assert.match(changed.view ?? "", /bread saved 1/);
  assert.doesNotMatch(changed.view ?? "", /button Save/);
  assert.equal((await client.call("run", { session, mode: "changes" })).view, "");
  const again = await client.call("run", { session });
  assert.ok(again.view);
  const delta = await client.call("run", { session, mode: "changes", revision: again.revision, steps: [
    { action: "click", ref: ref(again.view, "button Save") },
  ] });
  const next = await client.call("run", { session, mode: "changes", revision: delta.revision, steps: [
    { action: "click", ref: ref(again.view, "button Save") },
  ] });
  assert.match(next.view ?? "", /bread saved 3/);
  const controls = await client.call("run", { session, mode: "controls" });
  assert.match(controls.view ?? "", /button Save/);
  assert.doesNotMatch(controls.view ?? "", /bread saved/);
  assert.equal((await client.call("run", { session, mode: "changes" })).mode, "full");
});
