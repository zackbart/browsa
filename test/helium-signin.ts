import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";
import { fixture, ref } from "./fixture.ts";

const execFileAsync = promisify(execFile);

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
    waitFor: { text: `Uploaded payload-1mib.bin ${1024 * 1024} ${uploadSha}`, timeoutMs: 15000 },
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

  await client.call("close", { session: opened.session });
  const afterClose = await fetch(new URL("/files/download", f.url), {
    headers: { Authorization: `Bearer ${f.a}`, "X-Browsa-Session": opened.session, "X-Browsa-Filename": "big-1mib.bin" },
  });
  assert.equal(afterClose.status, 404);
});
