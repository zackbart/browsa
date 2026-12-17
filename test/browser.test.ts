import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";
import { chromium } from "playwright-core";
import { fixture, ref } from "./fixture.ts";
import { pageReadiness } from "../src/ready.ts";

const execFileAsync = promisify(execFile);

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
    waitFor: { text: "Showing 3", timeoutMs: 120 },
  }, true);
  const partialWait = await client.call("run", {
    session: opened.session,
    waitFor: { text: "Showing 3", exact: false },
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

test("saved synthetic auth survives relaunch and server restart with off-page verification", async t => {
  const f = await fixture(t);
  const client = await f.client();
  const login = await client.call("open", { path: "/login" });
  assert.ok(login.session && login.view);
  assert.equal(login.outcome?.state, "signed_out");
  const signedIn = await client.call("run", {
    session: login.session,
    revision: login.revision,
    steps: [
      { action: "fill", ref: ref(login.view, "textbox Email"), value: "synthetic@example.test" },
      { action: "fill", ref: ref(login.view, "textbox Password"), value: "synthetic-fixture-value" },
      { action: "click", ref: ref(login.view, "button Log in") },
    ],
    expect: { signedIn: true, path: "/account", text: "Member #4821", absent: "Log in" },
  });
  assert.equal(signedIn.completed, 3);
  assert.match(signedIn.url ?? "", /\/account$/);
  assert.ok(signedIn.nextOffset);
  assert.doesNotMatch(signedIn.view ?? "", /Member #4821|Sign out/);
  assert.equal(signedIn.outcome?.state, "signed_in");
  assert.equal(signedIn.outcome?.verified, true);
  assert.ok(signedIn.outcome?.evidence?.some(item => item.includes("Sign out")));

  const live = await client.call("open", {
    resume: true,
    session: login.session,
    expect: { signedIn: true, path: "/account", text: "Member #4821" },
  });
  assert.equal(live.session, login.session);
  assert.equal(live.recovered, "live");
  assert.equal(live.outcome?.verified, true);

  await client.call("close", { session: login.session });
  await f.restart();

  const afterRestart = await f.client();
  const recovered = await afterRestart.call("open", {
    resume: true,
    expect: { signedIn: true, path: "/account", text: "Member #4821" },
  });
  assert.ok(recovered.session && recovered.session !== login.session);
  assert.equal(recovered.recovered, "relaunch");
  assert.match(recovered.url ?? "", /\/account$/);
  assert.ok(recovered.nextOffset);
  assert.doesNotMatch(recovered.view ?? "", /Member #4821|Sign out/);
  assert.equal(recovered.outcome?.state, "signed_in");
  assert.equal(recovered.outcome?.verified, true);

  const beta = await f.client(f.b);
  const isolated = await beta.call("open", {
    path: "/account",
    expect: { signedIn: true, path: "/account" },
  }, true);
  assert.equal(isolated.outcome?.state, "expired");
  assert.equal(isolated.outcome?.verified, false);
  assert.equal(isolated.outcome?.redirectedFrom, "/account");
});

test("expired sessions, public login controls and challenges are never mistaken for signed-in success", async t => {
  const f = await fixture(t);
  const client = await f.client();
  const login = await client.call("open", { path: "/login" });
  assert.ok(login.session && login.view);
  const signedIn = await client.call("run", {
    session: login.session,
    revision: login.revision,
    steps: [
      { action: "fill", ref: ref(login.view, "textbox Email"), value: "synthetic@example.test" },
      { action: "click", ref: ref(login.view, "button Log in") },
    ],
    expect: { signedIn: true, path: "/account" },
  });
  assert.equal(signedIn.outcome?.verified, true);

  const regalLike = await client.call("run", {
    session: login.session,
    revision: signedIn.revision,
    navigate: "/regal-like",
    expect: { signedIn: true },
  }, true);
  assert.ok(regalLike.nextOffset);
  assert.equal(regalLike.outcome?.state, "signed_out");
  assert.equal(regalLike.outcome?.verified, false);
  assert.ok(regalLike.outcome?.evidence?.some(item => item.includes("Log in")));

  const softExpired = await client.call("run", {
    session: login.session,
    revision: regalLike.revision,
    navigate: "/account?soft=1",
    expect: { signedIn: true },
  }, true);
  assert.ok(softExpired.nextOffset);
  assert.equal(softExpired.outcome?.state, "expired");
  assert.equal(softExpired.outcome?.verified, false);

  const challenge = await client.call("run", {
    session: login.session,
    revision: softExpired.revision,
    navigate: "/challenge",
    expect: { signedIn: true },
  }, true);
  assert.equal(challenge.outcome?.state, "challenge");
  assert.equal(challenge.outcome?.verified, false);
  assert.ok(challenge.outcome?.evidence?.some(item => /Verify you are human/i.test(item)));

  const backToAccount = await client.call("run", {
    session: login.session,
    revision: challenge.revision,
    navigate: "/account",
    expect: { signedIn: true, path: "/account" },
  });
  assert.equal(backToAccount.outcome?.verified, true);

  f.expireSessions();
  await client.call("close", { session: login.session });
  await f.restart();

  const nextClient = await f.client();
  const expiredAfterRestart = await nextClient.call("open", {
    resume: true,
    expect: { signedIn: true, path: "/account" },
  }, true);
  assert.equal(expiredAfterRestart.recovered, "relaunch");
  assert.equal(expiredAfterRestart.outcome?.state, "expired");
  assert.equal(expiredAfterRestart.outcome?.verified, false);
  assert.equal(expiredAfterRestart.outcome?.redirectedFrom, "/account");
  assert.match(expiredAfterRestart.url ?? "", /\/login$/);
  assert.ok(expiredAfterRestart.session && expiredAfterRestart.revision);
});

test("uncertain authenticated writes are never replayed and revoked grants block recovery after restart", async t => {
  const f = await fixture(t);
  const client = await f.client();
  const login = await client.call("open", { path: "/login" });
  assert.ok(login.session && login.view);
  const account = await client.call("run", {
    session: login.session,
    revision: login.revision,
    steps: [
      { action: "fill", ref: ref(login.view, "textbox Email"), value: "synthetic@example.test" },
      { action: "click", ref: ref(login.view, "button Log in") },
    ],
    expect: { signedIn: true, path: "/account" },
  });
  assert.ok(account.view);
  const reserveRef = ref(account.view, "button Reserve pass");

  const uncertain = await client.call("run", {
    session: login.session,
    revision: account.revision,
    steps: [{ action: "click", ref: reserveRef }],
    waitFor: { text: "Reservations: 1", timeoutMs: 100 },
    expect: { signedIn: true, text: "Reservations: 1" },
  }, true);
  assert.equal(uncertain.completed, 1);
  assert.match(uncertain.error ?? "", /Outcome unknown/);
  assert.equal(uncertain.outcome?.state, "uncertain");
  assert.equal(uncertain.outcome?.verified, false);
  assert.equal(f.reservations(), 1);

  const staleReplay = await client.call("run", {
    session: login.session,
    revision: account.revision,
    steps: [{ action: "click", ref: reserveRef }],
  }, true);
  assert.equal(staleReplay.completed, 0);
  assert.equal(f.reservations(), 1);

  const inspected = await client.call("run", {
    session: login.session,
    waitFor: { text: "Reservations: 1" },
    expect: { signedIn: true, text: "Reservations: 1" },
  });
  assert.equal(inspected.completed, 0);
  assert.equal(inspected.outcome?.state, "signed_in");
  assert.equal(inspected.outcome?.verified, true);
  assert.equal(f.reservations(), 1);

  await f.registry.change({ name: "alpha", action: "revoke", identity: "alpha@example.test" });
  await f.restart();
  assert.equal((await fetch(f.url, { method: "POST", headers: { Authorization: "Bearer " + f.a } })).status, 403);
});

test("only verified paths survive relaunch and recovery is scoped to the grant", async t => {
  const f = await fixture(t);
  const client = await f.client();
  const name = "alpha";
  const first = await client.call("open", { path: "/search", expect: { path: "/search" } });
  const next = await client.call("run", {
    session: first.session, revision: first.revision, navigate: "/next", expect: { path: "/wrong" },
  }, true);
  assert.equal(next.outcome?.verified, false);
  await client.call("close", { session: first.session });
  await f.registry.change({ action: "grant", name, identity: "beta@example.test" });
  const other = await f.client(f.b);
  const home = await other.call("open", { profile: name, resume: true });
  assert.equal(new URL(home.url!).pathname, "/");
  await other.call("close", { session: home.session });
  const own = await client.call("open", { resume: true });
  assert.equal(new URL(own.url!).pathname, "/search");
  await f.registry.change({ action: "revoke", name, identity: "alpha@example.test" });
  await f.registry.change({ action: "grant", name, identity: "alpha@example.test" });
  const fresh = await client.call("open", { resume: true });
  assert.equal(new URL(fresh.url!).pathname, "/");
});

test("type, scroll, secret fill and genuine >32 KiB downloads work through MCP", async t => {
  const f = await fixture(t);
  const siteOrigin = f.registry.profiles.get("alpha")!.origin;
  f.registry.resolveSecret = async req => {
    if (req.origin !== siteOrigin || req.item !== "member_acct") return;
    if (req.field === "username") return { origin: siteOrigin, value: "synthetic@example.test" };
    if (req.field === "password") return { origin: siteOrigin, value: "secret-fixture-pass" };
    return;
  };
  const client = await f.client();
  const home = await client.call("open");
  assert.ok(home.session && home.view);
  const typed = await client.call("run", {
    session: home.session,
    revision: home.revision,
    steps: [
      { action: "type", ref: ref(home.view, "textbox Item"), value: "typed-val" },
      { action: "scroll", deltaY: 200 },
      { action: "click", ref: ref(home.view, "button Save") },
    ],
  });
  assert.equal(typed.completed, 3);
  assert.match(typed.view ?? "", /typed-val saved 1/);

  const login = await client.call("run", { session: home.session, revision: typed.revision, navigate: "/login" });
  assert.ok(login.view);
  const refused = await client.call("run", {
    session: home.session,
    revision: login.revision,
    secret: { ref: ref(login.view, "textbox Email"), item: "member_acct", field: "password" },
  }, true);
  assert.match(refused.error ?? "", /wrong_field_type/);

  const filledUser = await client.call("run", {
    session: home.session,
    revision: refused.revision,
    secret: { ref: ref(refused.view!, "textbox Email"), item: "member_acct", field: "username" },
  });
  assert.equal(filledUser.completed, 1);
  const filledPass = await client.call("run", {
    session: home.session,
    revision: filledUser.revision,
    secret: { ref: ref(filledUser.view!, "textbox Password"), item: "member_acct", field: "password" },
  });
  assert.equal(filledPass.completed, 1);
  assert.doesNotMatch(JSON.stringify(filledPass), /secret-fixture-pass/);

  const signedIn = await client.call("run", {
    session: home.session,
    revision: filledPass.revision,
    steps: [{ action: "click", ref: ref(filledPass.view!, "button Log in") }],
    expect: { signedIn: true, path: "/account" },
  });
  assert.equal(signedIn.outcome?.verified, true);
  const downloaded = await client.call("run", {
    session: home.session,
    revision: signedIn.revision,
    download: { ref: ref(signedIn.view!, "link Download report") },
  });
  assert.equal(downloaded.completed, 1);
  assert.equal(downloaded.file?.name, "report.bin");
  assert.equal(downloaded.file?.size, 96 * 1024);
  assert.equal(downloaded.file?.data, undefined);
  const listed = await client.call("run", { session: home.session, download: "list" });
  assert.deepEqual(listed.downloads, [{ name: "report.bin", size: 96 * 1024 }]);
  assert.equal(listed.revision, downloaded.revision);
  assert.equal(listed.view, undefined);
  const chunk = await client.call("run", { session: home.session, download: { name: "report.bin", offset: 0 } });
  assert.equal(chunk.revision, downloaded.revision);
  assert.equal(chunk.view, undefined);
  assert.equal(Buffer.from(chunk.file!.data!, "base64").length, 96 * 1024);
});

test("secrets stay redacted across later observations, failed fills and frames while takeover keeps working", async t => {
  const f = await fixture(t);
  const siteOrigin = f.registry.profiles.get("alpha")!.origin;
  const profile = f.registry.profiles.get("alpha")!;
  const synthPass = "SyntheticEchoPass#77";
  const synthOtp = "814209";
  f.registry.resolveSecret = async req => {
    if (req.origin !== siteOrigin || req.item !== "echo_acct") return;
    if (req.field === "password") return { origin: siteOrigin, value: synthPass };
    if (req.field === "otp") return { origin: siteOrigin, value: synthOtp };
    return;
  };
  const client = await f.client();
  const opened = await client.call("open", { path: "/otp-echo" });
  assert.ok(opened.session && opened.view);
  assert.ok((await profile.frame(opened.session)).length > 2000);

  const zipRefused = await client.call("run", {
    session: opened.session,
    revision: opened.revision,
    secret: { ref: ref(opened.view, "textbox ZIP code"), item: "echo_acct", field: "otp" },
  }, true);
  assert.match(zipRefused.error ?? "", /wrong_field_type/);
  assert.ok((await profile.frame(opened.session)).length > 2000);

  const armed = await client.call("run", {
    session: opened.session,
    revision: zipRefused.revision,
    steps: [{ action: "click", ref: ref(zipRefused.view!, "button Prepare failing field") }],
  });
  const failedFill = await client.call("run", {
    session: opened.session,
    revision: armed.revision,
    secret: { ref: ref(armed.view!, "textbox Failing code"), item: "echo_acct", field: "otp" },
  }, true);
  assert.equal(failedFill.completed, 0);
  assert.match(failedFill.error ?? "", /Secret fill failed/);
  assert.doesNotMatch(JSON.stringify(failedFill), new RegExp(synthOtp));
  assert.match(failedFill.view ?? "", /\[redacted\]/);
  await assert.rejects(profile.frame(opened.session));

  const afterFail = await client.call("run", { session: opened.session });
  assert.doesNotMatch(JSON.stringify(afterFail), new RegExp(synthOtp));
  assert.match(afterFail.view ?? "", /\[redacted\]/);
  await assert.rejects(profile.frame(opened.session));

  const filledOtp = await client.call("run", {
    session: opened.session,
    revision: afterFail.revision,
    secret: { ref: ref(afterFail.view!, "textbox Verification code"), item: "echo_acct", field: "otp" },
  });
  assert.equal(filledOtp.completed, 1);
  assert.doesNotMatch(JSON.stringify(filledOtp), new RegExp(synthOtp));
  assert.match(filledOtp.view ?? "", /\[redacted\]/);
  await assert.rejects(profile.frame(opened.session));

  const laterObserve = await client.call("run", { session: opened.session });
  assert.doesNotMatch(JSON.stringify(laterObserve), new RegExp(synthOtp));
  assert.match(laterObserve.view ?? "", /\[redacted\]/);
  const probeFind = await client.call("run", { session: opened.session, find: synthOtp });
  assert.equal(probeFind.view, "");
  assert.equal(probeFind.total, 0);
  await assert.rejects(profile.frame(opened.session));

  const fullBeforePass = await client.call("run", { session: opened.session });
  const filledPass = await client.call("run", {
    session: opened.session,
    revision: fullBeforePass.revision,
    secret: { ref: ref(fullBeforePass.view!, "textbox Password"), item: "echo_acct", field: "password" },
  });
  assert.equal(filledPass.completed, 1);
  assert.doesNotMatch(JSON.stringify(filledPass), new RegExp(synthPass));
  await assert.rejects(profile.frame(opened.session));

  const cleared = await client.call("run", {
    session: opened.session,
    revision: filledPass.revision,
    steps: [{ action: "click", ref: ref(filledPass.view!, "button Clear") }],
  });
  assert.equal(cleared.completed, 1);
  assert.ok((await profile.frame(opened.session)).length > 2000);

  await profile.take();
  assert.ok((await profile.frame(opened.session)).length > 2000);
  profile.handBack();
  const resumed = await client.call("open", { resume: true, session: opened.session });
  const nextPage = await client.call("run", {
    session: opened.session,
    revision: resumed.revision,
    steps: [{ action: "click", ref: ref(resumed.view!, "link Continue") }],
  });
  assert.match(nextPage.url ?? "", /\/next$/);
  assert.ok((await profile.frame(opened.session)).length > 2000);
});

test("shared identity threads cannot commandeer active leases, and profiles returns compact safe metadata", async t => {
  const f = await fixture(t);
  const threadA = await f.client();
  const threadB = await f.client();
  const initialProfiles = await threadB.profiles();
  assert.equal(initialProfiles.length, 1);
  assert.equal(initialProfiles[0]?.name, "alpha");
  assert.equal(initialProfiles[0]?.state, "idle");
  assert.equal(initialProfiles[0]?.resumable, true);
  assert.ok(Array.isArray(initialProfiles[0]?.sites));

  const opened = await threadA.call("open", { path: "/search" });
  assert.ok(opened.session);

  const busyProfiles = await threadB.profiles();
  assert.equal(busyProfiles[0]?.state, "busy");
  assert.equal(busyProfiles[0]?.resumable, false);
  assert.match(busyProfiles[0]?.guidance ?? "", /existing session|another profile/i);
  const serialized = JSON.stringify(busyProfiles);
  assert.doesNotMatch(serialized, new RegExp(opened.session));
  assert.doesNotMatch(serialized, /alpha@example\.test/);
  assert.doesNotMatch(serialized, /\/search/);

  const stolen = await threadB.call("open", { resume: true }, true);
  assert.equal(stolen.refused, true);
  assert.equal(stolen.session, undefined);
  assert.equal(stolen.view, undefined);
  assert.doesNotMatch(JSON.stringify(stolen), new RegExp(opened.session));

  const wrongSession = await threadB.call("open", { resume: true, session: randomUUID() }, true);
  assert.equal(wrongSession.refused, true);

  const profile = f.registry.profiles.get("alpha")!;
  await profile.take();
  const duringHuman = await threadB.profiles();
  assert.equal(duringHuman[0]?.state, "human");
  assert.equal(duringHuman[0]?.resumable, false);
  profile.handBack();
  const stealAfterHandback = await threadB.call("open", { resume: true }, true);
  assert.equal(stealAfterHandback.refused, true);
  const rightful = await threadA.call("open", { resume: true, session: opened.session });
  assert.equal(rightful.recovered, "live");
  assert.equal(rightful.session, opened.session);

  await threadA.call("close", { session: opened.session });
  const staleLiveResume = await threadA.call("open", { resume: true, session: opened.session }, true);
  assert.equal(staleLiveResume.refused, true);
  assert.match(staleLiveResume.error ?? "", /no longer active/i);
  const relaunched = await threadB.call("open", { resume: true });
  assert.equal(relaunched.recovered, "relaunch");
  assert.ok(relaunched.session && relaunched.session !== opened.session);
});

test("query-bearing landing persists sanitized path with drop indicator while preserving live query, and incidental 2FA/inbox pass", async t => {
  const f = await fixture(t);
  const client = await f.client();
  const login = await client.call("open", { path: "/login" });
  const signedIn = await client.call("run", {
    session: login.session,
    revision: login.revision,
    steps: [
      { action: "fill", ref: ref(login.view!, "textbox Email"), value: "synthetic@example.test" },
      { action: "click", ref: ref(login.view!, "button Log in") },
    ],
    expect: { signedIn: true, path: "/account" },
  });
  assert.equal(signedIn.outcome?.verified, true);

  const queryLanding = await client.call("run", {
    session: login.session,
    revision: signedIn.revision,
    navigate: "/account?tab=billing&secret=dropme",
    expect: { signedIn: true, path: "/account", text: "Query: ?tab=billing&secret=dropme" },
  });
  assert.equal(queryLanding.outcome?.verified, true);
  assert.equal(queryLanding.resumeDropped, "query");
  assert.match(queryLanding.view ?? "", /Query: \?tab=billing&secret=dropme/);

  const liveCheck = await client.call("open", { resume: true, session: login.session });
  assert.equal(liveCheck.recovered, "live");
  assert.match(liveCheck.view ?? "", /Query: \?tab=billing&secret=dropme/);

  const settings = await client.call("run", {
    session: login.session,
    revision: liveCheck.revision,
    navigate: "/settings",
    expect: { path: "/settings", text: "Security & 2FA" },
  });
  assert.equal(settings.outcome?.state, "signed_in");
  assert.equal(settings.outcome?.verified, true);

  const inbox = await client.call("run", {
    session: login.session,
    revision: settings.revision,
    navigate: "/inbox",
    expect: { path: "/inbox", text: "verification code" },
  });
  assert.equal(inbox.outcome?.state, "uncertain");
  assert.equal(inbox.outcome?.verified, true);

  const inboxSignedIn = await client.call("run", {
    session: login.session,
    expect: { signedIn: true, path: "/inbox" },
  }, true);
  assert.equal(inboxSignedIn.outcome?.verified, false);

  const backToQuery = await client.call("run", {
    session: login.session,
    revision: inboxSignedIn.revision,
    navigate: "/account?tab=billing",
    expect: { signedIn: true, path: "/account" },
  });
  assert.equal(backToQuery.resumeDropped, "query");

  await client.call("close", { session: login.session });
  await f.restart();

  const next = await f.client();
  const restarted = await next.call("open", {
    resume: true,
    expect: { signedIn: true, path: "/account", text: "Query: none" },
  });
  assert.equal(restarted.recovered, "relaunch");
  assert.equal(restarted.resumeDropped, "query");
  assert.equal(restarted.outcome?.verified, true);
  assert.match(restarted.notice ?? "", /sanitized path|query/i);
});

test("challenge and handback hold the lease for 3x idleMs without polling while staying bounded", async t => {
  const f = await fixture(t, 200);
  const client = await f.client();
  const profile = f.registry.profiles.get("alpha")!;

  const challenged = await client.call("open", { path: "/challenge" });
  assert.equal(challenged.outcome?.state, "challenge");
  assert.ok(challenged.session);
  await new Promise(resolve => setTimeout(resolve, 350));
  assert.equal(profile.session, challenged.session);

  await profile.take();
  profile.handBack();
  await new Promise(resolve => setTimeout(resolve, 350));
  assert.equal(profile.session, challenged.session);

  const resumed = await client.call("open", { resume: true, session: challenged.session });
  assert.equal(resumed.recovered, "live");
  const moved = await client.call("run", { session: challenged.session, revision: resumed.revision, navigate: "/next" });
  assert.match(moved.view ?? "", /Arrived/);
  for (let i = 0; i < 20 && profile.session; i++) {
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  assert.equal(profile.session, undefined);
});

test("1 MiB file transfers via local CLI helper keep agent context <1 KB per call with session isolation", async t => {
  const f = await fixture(t);
  const client = await f.client();
  const other = await f.client(f.b);
  const opened = await client.call("open", { path: "/files-demo" });
  assert.ok(opened.session && opened.view && opened.revision);

  const work = await mkdtemp(join(tmpdir(), "browsa-cli-"));
  t.after(() => rm(work, { recursive: true, force: true }));
  const srcPath = join(work, "payload-1mib.bin");
  const dstPath = join(work, "downloaded-1mib.bin");
  const uploadPayload = randomBytes(1024 * 1024);
  const uploadSha = createHash("sha256").update(uploadPayload).digest("hex");
  await writeFile(srcPath, uploadPayload);

  const helper = resolve("scripts/file.ts");
  const env = { ...process.env, BROWSA_MCP_URL: f.url.href, BROWSA_TOKEN: f.a };

  const { stdout: upOut } = await execFileAsync(process.execPath, [helper, "upload", opened.session, srcPath], { env });
  assert.ok(Buffer.byteLength(upOut) < 1024);
  const staged = JSON.parse(upOut) as { file: string; name: string; size: number };
  assert.equal(staged.name, "payload-1mib.bin");
  assert.equal(staged.size, 1024 * 1024);

  const uploadArgs = {
    session: opened.session,
    revision: opened.revision,
    steps: [{ action: "upload", ref: ref(opened.view, "button Attach file"), file: staged.file }],
    waitFor: { text: `Uploaded payload-1mib.bin ${1024 * 1024} ${uploadSha}` },
  };
  assert.ok(Buffer.byteLength(JSON.stringify(uploadArgs)) < 1024);
  const uploaded = await client.call("run", uploadArgs);
  assert.ok(Buffer.byteLength(JSON.stringify(uploaded)) < 1024);
  assert.equal(uploaded.completed, 1);

  const downloadArgs = {
    session: opened.session,
    revision: uploaded.revision,
    download: { ref: ref(uploaded.view!, "link Download 1 MiB") },
  };
  const downloaded = await client.call("run", downloadArgs);
  assert.ok(Buffer.byteLength(JSON.stringify(downloaded)) < 1024);
  assert.equal(downloaded.file?.name, "big-1mib.bin");
  assert.equal(downloaded.file?.size, 1024 * 1024);
  assert.equal(downloaded.file?.data, undefined);

  const { stdout: downOut } = await execFileAsync(process.execPath, [helper, "download", opened.session, "big-1mib.bin", dstPath], { env });
  assert.ok(Buffer.byteLength(downOut) < 1024);
  const saved = JSON.parse(downOut) as { saved: string; name: string; size: number; sha256: string };
  assert.equal(saved.size, 1024 * 1024);
  const expectedDownSha = createHash("sha256").update(Buffer.alloc(1024 * 1024, 0x6b)).digest("hex");
  assert.equal(saved.sha256, expectedDownSha);
  assert.equal((await readFile(dstPath)).length, 1024 * 1024);

  const wrongUser = await fetch(new URL("/files/download", f.url), {
    headers: { Authorization: `Bearer ${f.b}`, "X-Browsa-Session": opened.session, "X-Browsa-Filename": "big-1mib.bin" },
  });
  assert.equal(wrongUser.status, 404);
  const traversal = await fetch(new URL("/files/download", f.url), {
    headers: { Authorization: `Bearer ${f.a}`, "X-Browsa-Session": opened.session, "X-Browsa-Filename": "../etc/passwd" },
  });
  assert.equal(traversal.status, 400);
  const missingFile = await client.call("run", {
    session: opened.session,
    revision: downloaded.revision,
    steps: [{ action: "upload", ref: ref(downloaded.view!, "button Attach file"), file: randomUUID() }],
  }, true);
  assert.equal(missingFile.refused, true);
  assert.equal(missingFile.completed, 0);

  await other.close();
  await client.call("close", { session: opened.session });
  const afterClose = await fetch(new URL("/files/download", f.url), {
    headers: { Authorization: `Bearer ${f.a}`, "X-Browsa-Session": opened.session, "X-Browsa-Filename": "big-1mib.bin" },
  });
  assert.equal(afterClose.status, 404);
});

test("long-page deltas, group-matched controls+find, select by label/value, and pre-input refusal vs uncertain write", async t => {
  const f = await fixture(t);
  const client = await f.client();
  const orders = await client.call("open", { path: "/orders" });
  assert.ok(orders.session && orders.view && orders.nextOffset && orders.total && orders.total > 1000);
  const firstApprove = ref(orders.view, "button Approve");

  const delta = await client.call("run", {
    session: orders.session,
    revision: orders.revision,
    mode: "changes",
    steps: [{ action: "click", ref: firstApprove }],
  });
  assert.equal(delta.mode, "changes");
  assert.match(delta.view ?? "", /cell Approved/);
  assert.ok((delta.view?.length ?? 0) < 200);

  const controlsFound = await client.call("run", {
    session: orders.session,
    mode: "controls",
    find: "#1187",
  });
  assert.equal(controlsFound.mode, "controls");
  assert.match(controlsFound.view ?? "", /button Approve/);
  assert.match(controlsFound.view ?? "", /link Details/);
  assert.doesNotMatch(controlsFound.view ?? "", /cell #1187/);

  const staleRefusal = await client.call("run", {
    session: orders.session,
    revision: orders.revision,
    steps: [{ action: "click", ref: firstApprove }],
  }, true);
  assert.equal(staleRefusal.refused, true);
  assert.equal(staleRefusal.uncertain, undefined);
  assert.equal(staleRefusal.completed, 0);

  const search = await client.call("run", {
    session: orders.session,
    revision: controlsFound.revision,
    navigate: "/search",
  });
  const byValue = await client.call("run", {
    session: orders.session,
    revision: search.revision,
    steps: [
      { action: "select", ref: ref(search.view!, "combobox Status"), value: "closed" },
      { action: "fill", ref: ref(search.view!, "searchbox Query"), value: "tea" },
      { action: "press", ref: ref(search.view!, "searchbox Query"), key: "Enter" },
    ],
  });
  assert.match(byValue.view ?? "", /Results for tea \(closed\)/);
});

test("delayed rows are awaited, visible loading blocks absence checks, and maxChars widens one read", async t => {
  const client = await (await fixture(t)).client();
  const opened = await client.call("open", { path: "/delayed-orders" });
  assert.match(opened.view ?? "", /Delayed order 5/);
  assert.equal(opened.loading, undefined);
  const { session } = opened;

  const refreshing = await client.call("run", {
    session, revision: opened.revision,
    steps: [{ action: "click", ref: ref(opened.view!, "button Refresh") }],
    expect: { absent: "Delayed order 9" },
  }, true);
  assert.equal(refreshing.loading, "loading text");
  assert.equal(refreshing.completed, 1);
  assert.equal(refreshing.outcome?.verified, false);
  assert.match(refreshing.error ?? "", /cannot verify absence while the page is loading/);

  const orders = await client.call("run", { session, revision: refreshing.revision, navigate: "/orders" });
  assert.ok(orders.nextOffset && orders.view!.length <= 3200);
  const wide = await client.call("run", { session, maxChars: 24000 });
  assert.equal(wide.nextOffset, undefined);
  assert.match(wide.view ?? "", /#1200/);
  await client.call("run", { session, maxChars: 24001 }, true);
  await client.call("run", { session, maxChars: 999 }, true);
});

test("provisional text is recognized by meaning while settled, dense and unrelated text is not", async t => {
  const browser = await chromium.launch({ headless: false, chromiumSandbox: true });
  t.after(() => browser.close());
  const page = await browser.newPage();
  const column = (items: string, style = "width:220px;height:100vh") => `<div style="flex:none;overflow:auto;${style}">${items}</div>`;
  const links = column("<ul>" + "<li><a href='#'>Regional warehouse shortcut</a></li>".repeat(40) + "</ul>");
  const beside = (pane: string, ...columns: string[]) => `<div style="display:flex">${columns.join("")}<div style="flex:1">${pane}</div></div>`;
  const cases: [string, string | undefined, boolean?][] = [
    [beside("<h2>Parcels</h2><div>No parcels in transit yet</div>", links, links), "empty state may be provisional", true],
    [`<main>${beside("<div>No parcels in transit yet</div>", links)}</main>`, "empty state may be provisional", true],
    [beside(`<div>No parcels in transit yet</div>${"<p>Depot capacity is normal today.</p>".repeat(30)}`, links), undefined],
    [beside("<div>No parcels delayed yet</div><ul><li>Parcel 1</li></ul>", links), undefined],
    [beside("<div>No parcels delayed yet</div>", column("<ul><li>Parcel 1</li></ul>", "width:220px;height:200px")), undefined],
    [beside("<div>Parcel 1</div><div style='display:none'>Loading parcels…</div><div hidden>No parcels yet</div>", links), undefined],
    ["<p>Checking…</p>", "status text", false],
    ["<main><h1>Invoices</h1><span>Fetching your invoices...</span></main>", "status text", false],
    ["<table><tr><td>mail.example.test</td><td>Verifying…</td></tr></table>", "status text", true],
    ["<nav><ul><li>Home</li></ul></nav><main><h2>No mailboxes yet</h2><button>Connect</button></main>", "empty state may be provisional", true],
    ["<main><h2>You haven’t added any teammates.</h2></main>", "empty state may be provisional", true],
    ["<table><tr><th>Order</th></tr><tr><td>No orders found</td></tr></table>", "empty state may be provisional", true],
    ["<h1>Ready</h1><a href='#'>Checking account…</a><p>Checking account</p>", undefined],
    ["<main><h1>No signups found</h1><ul><li>Ada</li></ul></main>", undefined],
    [`<main><h2>No alerts</h2><p>${"Busy dashboard text. ".repeat(40)}</p></main>`, undefined],
    ["<nav>No notifications</nav><main><h1>Orders</h1><button>No thanks</button><p>No file</p></main>", undefined],
    ["<main hidden><h2>No projects yet</h2></main><p>Ready</p>", undefined],
  ];
  for (const [html, reason, placeholder] of cases) {
    await page.setContent(html);
    const loading = await page.evaluate(pageReadiness, false);
    assert.ok(!loading || "reason" in loading);
    assert.equal(loading?.reason, reason, html);
    assert.equal(loading?.placeholder, placeholder, html);
  }
});

test("a blocked login gets a bounded handoff even with a collapsed Turnstile widget", async t => {
  const f = await fixture(t, 400);
  const client = await f.client();
  const login = await client.call("open", { path: "/embedded-login" });
  assert.ok(login.session && login.view);
  assert.equal(login.outcome?.state, "signed_out");
  const blocked = await client.call("run", {
    session: login.session, revision: login.revision,
    steps: [{ action: "click", ref: ref(login.view, "button Log In") }, { action: "scroll", deltaY: 200 }],
    expect: { signedIn: true },
  }, true);
  assert.equal(blocked.completed, 1);
  assert.equal(blocked.outcome?.state, "challenge");
  assert.equal(blocked.outcome?.verified, false);
  assert.ok(blocked.outcome?.evidence?.includes("Turnstile"));
  assert.match(blocked.notice ?? "", /https:\/\/browsa\.triiq\.xyz/);
  assert.equal(blocked.loading, undefined);
  await new Promise(resolve => setTimeout(resolve, 550));
  const resumed = await client.call("open", { resume: true, session: login.session });
  assert.equal(resumed.outcome?.state, "challenge");
  const next = await client.call("run", { session: login.session, revision: resumed.revision, navigate: "/next" });
  assert.notEqual(next.outcome?.state, "challenge");
  assert.doesNotMatch(next.notice ?? "", /verification/);
});

test("a Turnstile check that passes on its own is not handed off", async t => {
  const f = await fixture(t);
  const client = await f.client();
  const login = await client.call("open", { path: "/embedded-login?passes" });
  assert.ok(login.session && login.view);
  const passed = await client.call("run", {
    session: login.session, revision: login.revision, steps: [{ action: "click", ref: ref(login.view, "button Log In") }],
  });
  assert.equal(passed.outcome?.state, "signed_out");
  assert.doesNotMatch(passed.notice ?? "", /verification/);
});

test("visible verification widgets exclude badges, hidden frames and incidental text", async t => {
  const browser = await chromium.launch({ headless: false, chromiumSandbox: true });
  t.after(() => browser.close());
  const page = await browser.newPage();
  await page.route("**/*", route => route.fulfill({ body: "" }));
  const turnstile = "https://challenges.cloudflare.com/cdn-cgi/challenge-platform/h/g/turnstile/if/ov2";
  const anchor = "https://www.google.com/recaptcha/api2/anchor";
  const frame = (src: string, style = "") => '<iframe src="' + src + '" style="' + style + '"></iframe>';
  const cases: [string, string?][] = [
    [frame(turnstile), "Turnstile"],
    ['<iframe id="cf-chl-widget-widget"></iframe>', "Turnstile"],
    ['<form><input type="password"><input type="hidden" name="cf-turnstile-response"><button type="submit" disabled></button></form>', "Turnstile"],
    ['<form><input type="password"><input type="hidden" name="cf-turnstile-response" value="complete"><button type="submit" disabled></button></form>'],
    ['<div id="turnstile_widget" style="height:65px"></div>', "Turnstile"],
    ['<div class="cf-turnstile" style="height:65px"></div>', "Turnstile"],
    [frame(anchor), "reCAPTCHA"],
    [frame("https://www.recaptcha.net/recaptcha/enterprise/bframe"), "reCAPTCHA"],
    [frame("https://newassets.hcaptcha.com/captcha/v1/hash/static/hcaptcha.html#frame=challenge"), "hCaptcha"],
    [frame(anchor + "?size=invisible")],
    ['<div class="grecaptcha-badge">' + frame(anchor) + "</div>"],
    [frame(turnstile, "display:none")],
    [frame(turnstile, "width:0;height:0")],
    [frame(turnstile, "position:absolute;left:-10000px")],
    ['<div style="opacity:0">' + frame(anchor) + "</div>"],
    ['<div class="cf-turnstile" style="height:65px">' + frame(turnstile, "visibility:hidden") + "</div>"],
    [frame("https://example.test/recaptcha/api2/anchor")],
    [frame("https://challenges.cloudflare.com/help")],
    ['<div id="turnstile_widget"></div><p>Learn about human verification and CAPTCHA</p>'],
    ['<form><input type="password"><button disabled>Log In</button></form>'],
    ['<form><input type="password"><input type="hidden" name="cf-turnstile-response"><button>Log In</button></form>'],
  ];
  for (const [html, expected] of cases) {
    await page.setContent(html);
    const result = await page.evaluate(pageReadiness, true);
    assert.equal(result && "challenge" in result ? result.challenge : undefined, expected, html);
  }
});
