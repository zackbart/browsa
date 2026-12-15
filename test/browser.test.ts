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

test("wait for a delayed result once, never replay an uncertain write", async t => {
  const f = await fixture(t);
  const client = await f.client();
  const { session, view, revision } = await client.call("open");
  assert.ok(view);
  const saved = await client.call("run", { session, revision, steps: [
    { action: "fill", ref: ref(view, "textbox Item"), value: "slow" },
    { action: "click", ref: ref(view, "button Save") },
  ], waitFor: { text: "slow saved 1" } });
  assert.match(saved.view ?? "", /slow saved 1/);
  const timeout = await client.call("run", { session, revision: saved.revision, steps: [
    { action: "click", ref: ref(saved.view!, "button Save") },
  ], waitFor: { text: "never", timeoutMs: 100 } }, true);
  assert.match(timeout.error ?? "", /Outcome unknown/);
  assert.equal(timeout.completed, 1);
  assert.match((await client.call("run", { session, waitFor: { text: "slow saved 2" } })).view ?? "", /slow saved 2/);
});

test("takeover interrupts a pending call, expires input and requires a fresh observation", async t => {
  const f = await fixture(t);
  const client = await f.client();
  const { session, view, revision } = await client.call("open");
  assert.ok(session && view);
  const profile = f.registry.profiles.get("alpha")!;
  const inflight = profile.run("alpha@example.test", { session, waitFor: { text: "never" } });
  await profile.take();
  assert.match(JSON.stringify(await inflight), /Outcome unknown/);
  const { control } = profile.status();
  assert.ok(control);
  await client.call("run", { session }, true);
  await profile.input(control, { type: "click", x: 90, y: 19 });
  await profile.input(control, { type: "text", value: "human" });
  assert.ok((await profile.frame(session)).length > 2000);
  profile.handBack();
  await assert.rejects(profile.input(control, { type: "key", value: "Tab" }));
  await client.call("run", { session, revision, steps: [{ action: "click", ref: ref(view, "button Save") }] }, true);
  const fresh = await client.call("open", { resume: true });
  const saved = await client.call("run", { session, revision: fresh.revision, steps: [{ action: "click", ref: ref(fresh.view!, "button Save") }] });
  assert.match(saved.view ?? "", /human saved/);
});

test("sharing a grant never transfers ownership and revocation closes the lease", async t => {
  const f = await fixture(t);
  const client = await f.client();
  const { session } = await client.call("open");
  await f.registry.change({ name: "alpha", action: "grant", identity: "beta@example.test" });
  const other = await f.client(f.b);
  await other.call("open", { profile: "alpha", resume: true }, true);
  await other.call("run", { session }, true);
  await f.registry.change({ name: "alpha", action: "revoke", identity: "alpha@example.test" });
  assert.equal(f.registry.profiles.get("alpha")!.session, undefined);
  await assert.rejects(client.call("run", { session }), /Error POSTing/);
  assert.equal((await fetch(f.url, { method: "POST", headers: { Authorization: "Bearer " + f.a } })).status, 403);
  assert.ok((await other.call("open", { profile: "alpha" })).session);
});

test("human-started tab can be claimed once and expires without input", async t => {
  const f = await fixture(t, 250);
  const profile = f.registry.profiles.get("alpha")!;
  await profile.startHuman();
  const { session } = profile.status();
  const first = await f.client();
  await first.call("open", { resume: true }, true);
  profile.handBack();
  assert.match((await first.call("open", {}, true)).error ?? "", /resume/);
  assert.equal((await first.call("open", { resume: true })).session, session);
  await profile.take();
  await new Promise(resolve => setTimeout(resolve, 450));
  assert.equal(profile.status().state, "human");
  for (let retries = 0; retries < 40 && profile.status().state !== "idle"; retries++) {
    await new Promise(resolve => setTimeout(resolve, 60));
  }
  assert.equal(profile.status().state, "idle");
});

test("blocked navigation keeps the trusted page usable and popups report a notice", async t => {
  const f = await fixture(t);
  const client = await f.client();
  const { session, view, revision } = await client.call("open", { path: "/links" });
  assert.ok(session && view);
  const blocked = await client.call("run", { session, revision, steps: [{ action: "click", ref: ref(view, "link Outside") }] });
  assert.equal(f.hits(), 0);
  assert.match(blocked.notice ?? "", /Navigation blocked/);
  await client.call("run", { session, revision: blocked.revision, steps: [{ action: "click", ref: ref(blocked.view!, "link Popup") }] });
  const profile = f.registry.profiles.get("alpha")!;
  for (let count = 0; count < 20 && !profile.status().notice.includes("Popup"); count++) {
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  assert.match(profile.status().notice, /Popup closed/);
  await profile.take();
  await assert.rejects(profile.home(randomUUID()));
  await profile.home(profile.status().control);
  profile.handBack();
  assert.match((await client.call("run", { session })).view ?? "", /textbox Item/);
});
