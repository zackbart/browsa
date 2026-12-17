import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { fixture, ref } from "./fixture.ts";

test("reconnect, batch once, release and isolate persisted site data", async t => {
  const f = await fixture(t);
  const first = await f.client();
  const { session, view, revision } = await first.call("open");
  assert.ok(session && view);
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
  const plainRefused = await second.call("open", { resume: true }, true);
  assert.equal(plainRefused.refused, true);
  assert.equal(plainRefused.session, undefined);
  assert.equal(plainRefused.view, undefined);
  const recovered = await second.call("open", { resume: true, session });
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
  await client.call("open", { resume: true }, true);
  const fresh = await client.call("open", { resume: true, session });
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

test("blocked navigation keeps the trusted page usable and only the controlling human returns home", async t => {
  const f = await fixture(t);
  const client = await f.client();
  const { session, view, revision } = await client.call("open", { path: "/links" });
  assert.ok(session && view);
  const blocked = await client.call("run", { session, revision, steps: [{ action: "click", ref: ref(view, "link Outside") }] });
  assert.equal(f.hits(), 0);
  assert.match(blocked.url ?? "", /\/links$/);
  assert.match(blocked.view ?? "", /link Outside/);
  const profile = f.registry.profiles.get("alpha")!;
  await profile.take();
  await assert.rejects(profile.home(randomUUID()));
  await profile.home(profile.status().control);
  profile.handBack();
  assert.match((await client.call("open", { resume: true, session })).view ?? "", /textbox Item/);
});

test("submit search forms with select and Enter, dismiss dialogs and wait flexibly", async t => {
  const f = await fixture(t);
  const client = await f.client();
  const opened = await client.call("open", { path: "/search" });
  assert.ok(opened.session && opened.view);
  assert.equal(opened.title, "Catalog search");
  assert.match(opened.url ?? "", /\/search$/);
  assert.doesNotMatch(opened.view, /s3cr3t/);
  const secretProbe = await client.call("run", { session: opened.session, find: "s3cr3t" });
  assert.equal(secretProbe.view, "");
  assert.equal(secretProbe.total, 0);

  const full = await client.call("run", { session: opened.session });
  assert.ok(full.view);
  const dialogOpen = await client.call("run", {
    session: opened.session,
    revision: full.revision,
    steps: [{ action: "click", ref: ref(full.view, "button Open help") }],
  });
  assert.match(dialogOpen.view ?? "", /Press Escape to dismiss/);
  const dismissed = await client.call("run", {
    session: opened.session,
    revision: dialogOpen.revision,
    steps: [{ action: "press", ref: ref(dialogOpen.view!, "button Close help"), key: "Escape" }],
  });
  assert.doesNotMatch(dismissed.view ?? "", /Press Escape to dismiss/);

  const asyncDone = await client.call("run", {
    session: opened.session,
    revision: dismissed.revision,
    steps: [{ action: "click", ref: ref(dismissed.view!, "button Run async check") }],
    waitFor: { text: "Loading results...", state: "hidden" },
  });
  assert.match(asyncDone.view ?? "", /Showing 3 matches for widgets/);
  await client.call("run", {
    session: opened.session,
    waitFor: { text: "showing 3", timeoutMs: 120 },
  }, true);
  const partialWait = await client.call("run", {
    session: opened.session,
    waitFor: { text: "showing 3", exact: false },
  });
  assert.match(partialWait.view ?? "", /Showing 3 matches for widgets/);

  await client.call("run", {
    session: opened.session,
    revision: partialWait.revision,
    steps: [{ action: "press", ref: ref(partialWait.view!, "searchbox Query"), key: "Control+l" }],
  }, true);

  const submitted = await client.call("run", {
    session: opened.session,
    revision: partialWait.revision,
    steps: [
      { action: "select", ref: ref(partialWait.view!, "combobox Status"), value: "Open only" },
      { action: "fill", ref: ref(partialWait.view!, "searchbox Query"), value: "widgets" },
      { action: "press", ref: ref(partialWait.view!, "searchbox Query"), key: "Enter" },
    ],
  });
  assert.equal(submitted.completed, 3);
  assert.equal(submitted.title, "Search results");
  assert.match(submitted.url ?? "", /\/results$/);
  assert.match(submitted.view ?? "", /heading Results for widgets \(open\)/);

  const backToSearch = await client.call("run", { session: opened.session, revision: submitted.revision, navigate: "/search" });
  const stopped = await client.call("run", {
    session: opened.session,
    revision: backToSearch.revision,
    steps: [
      { action: "fill", ref: ref(backToSearch.view!, "searchbox Query"), value: "tea" },
      { action: "press", ref: ref(backToSearch.view!, "searchbox Query"), key: "Enter" },
      { action: "click", ref: ref(backToSearch.view!, "button Open help") },
    ],
  }, true);
  assert.equal(stopped.completed, 2);
  assert.match(stopped.view ?? "", /Results for tea/);
});

test("find locates table rows and controls on long pages without paging", async t => {
  const f = await fixture(t);
  const client = await f.client();
  const opened = await client.call("open", { path: "/orders" });
  assert.ok(opened.session && opened.view && opened.nextOffset && opened.total);
  assert.equal(opened.title, "Orders");
  assert.doesNotMatch(opened.view, /\browgroup\b/);
  assert.doesNotMatch(opened.view, /^\d+\.\d+ row$/m);

  const found = await client.call("run", {
    session: opened.session,
    find: "Customer 187 Overdue",
  });
  assert.equal(found.mode, "full");
  assert.equal(found.total, 5);
  assert.match(found.view ?? "", /cell #1187/);
  assert.match(found.view ?? "", /button Approve/);

  await client.call("run", {
    session: opened.session,
    revision: opened.revision,
    steps: [{ action: "click", ref: ref(opened.view, "button Approve") }],
  }, true);

  const same = await client.call("run", { session: opened.session, find: "Customer 187 Overdue", mode: "changes" });
  assert.equal(same.view, "");
  assert.equal(same.mode, "changes");
  const approved = await client.call("run", {
    session: opened.session,
    revision: same.revision,
    steps: [{ action: "click", ref: ref(found.view!, "button Approve") }],
    find: "#1187",
  });
  assert.equal(approved.completed, 1);
  assert.match(approved.view ?? "", /cell Approved/);

  const other = await f.client(f.b);
  const direct = await other.call("open", { path: "/large", mode: "controls", find: "Item 850" });
  assert.equal(direct.mode, "controls");
  assert.equal(direct.total, 1);
  assert.match(direct.view ?? "", /button Item 850$/);
  assert.equal(direct.nextOffset, undefined);
});

test("navigate same-origin paths and back in-session while enforcing origin boundaries", async t => {
  const f = await fixture(t);
  const client = await f.client();
  const opened = await client.call("open");
  assert.ok(opened.session && opened.view);
  assert.equal(opened.title, "Home");
  assert.match(opened.url ?? "", /\/$/);

  const sameChanges = await client.call("run", { session: opened.session, mode: "changes" });
  assert.equal(sameChanges.mode, "changes");
  assert.equal(sameChanges.url, undefined);
  assert.equal(sameChanges.title, undefined);

  await client.call("run", { session: opened.session, revision: opened.revision, navigate: "/next" }, true);
  const next = await client.call("run", { session: opened.session, revision: sameChanges.revision, navigate: "/next" });
  assert.equal(next.session, opened.session);
  assert.equal(next.title, "Next page");
  assert.match(next.url ?? "", /\/next$/);
  assert.match(next.view ?? "", /heading Arrived/);

  await client.call("run", {
    session: opened.session,
    revision: opened.revision,
    steps: [{ action: "click", ref: ref(opened.view, "button Save") }],
  }, true);

  const back = await client.call("run", { session: opened.session, revision: next.revision, navigate: "back" });
  assert.equal(back.session, opened.session);
  assert.equal(back.title, "Home");
  assert.match(back.view ?? "", /button Save/);

  await client.call("run", { session: opened.session, revision: back.revision, navigate: `//${f.url.host}/mcp` }, true);
  await client.call("run", { session: opened.session, revision: back.revision, navigate: "/redirect" }, true);
  assert.equal(f.hits(), 0);

  await client.call("run", {
    session: opened.session,
    revision: back.revision,
    navigate: "/next",
    steps: [{ action: "click", ref: ref(back.view!, "button Save") }],
  }, true);
});

test("the agent can recover a stranded tab only at its trusted home with the latest revision", async t => {
  const f = await fixture(t);
  const client = await f.client();
  const { session, view, revision } = await client.call("open", { path: "/links" });
  assert.ok(session && view);
  const blocked = await client.call("run", {
    session, revision, steps: [{ action: "click", ref: ref(view, "link Blank") }],
  }, true);
  assert.equal(blocked.session, session);
  assert.equal(blocked.view, undefined);
  assert.match(blocked.error ?? "", /return home/);
  assert.ok(blocked.revision && blocked.revision !== revision);
  await client.call("run", { session, revision, navigate: "/" }, true);
  await client.call("run", { session, revision: blocked.revision, navigate: "/next" }, true);
  await client.call("run", { session, revision: blocked.revision, navigate: "back" }, true);
  const home = await client.call("run", { session, revision: blocked.revision, navigate: "/" });
  assert.equal(home.session, session);
  assert.match(home.view ?? "", /textbox Item/);
  assert.equal(f.hits(), 0);
});
