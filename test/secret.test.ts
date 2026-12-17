import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { credentialBridge, type ResolveSecret } from "../src/credentials.ts";
import { DOWNLOAD_CHUNK_BYTES, listDownloads, MAX_FILE_BYTES, readDownloadChunk } from "../src/files.ts";
import { performSecretFill, redactValue, SecretRedactor, type SecretCheck } from "../src/secret.ts";
import { runInput } from "../src/tab.ts";

const owner = { profile: "work", identity: "agent@example.test" };
const origin = "https://example.test";

test("secret fill requires a separate action and never accepts raw credential values", () => {
  const input = { session: randomUUID(), revision: 1, secret: { ref: "1.2", item: "demo_item", field: "password" } };
  assert.ok(runInput.safeParse(input).success);
  for (const extra of [{ steps: [] }, { navigate: "/" }, { tab: "list" }, { download: "list" }]) {
    assert.equal(runInput.safeParse({ ...input, ...extra }).success, false);
  }
  for (const bad of [
    { ref: "1.2", item: "demo_item", field: "notes" },
    { ref: "1.2", item: "../bad", field: "password" },
    { ref: "1.2", item: "demo_item", field: "password", value: "raw" },
  ]) {
    assert.equal(runInput.safeParse({ session: randomUUID(), revision: 1, secret: bad }).success, false);
  }
});

test("credential bridge sends metadata only, enforces origin and OTP format, and isolates cancellations", async t => {
  const path = join(tmpdir(), randomUUID());
  const bridge = await credentialBridge(path);
  t.after(() => bridge.close());
  const job = { ...owner, origin, item: "acct1", field: "password" as const };
  const controller = new AbortController();
  let reason: string | undefined;
  assert.equal(await bridge.resolve(job, controller.signal, r => { reason = r; }), undefined);
  assert.equal(reason, "no_worker");

  const worker = connect(path);
  t.after(() => { worker.destroy(); });
  worker.write("watch\n");
  const send = async (data: object) => {
    const socket = connect(path);
    socket.end(JSON.stringify(data) + "\n");
    await once(socket, "close");
  };
  await send({ id: randomUUID() });

  const firstReceived = once(worker, "data");
  const firstPromise = bridge.resolve(job, controller.signal);
  const firstParsed = JSON.parse(String((await firstReceived)[0]));
  assert.deepEqual({ ...firstParsed, id: undefined }, { ...job, id: undefined });
  controller.abort();
  assert.equal(await firstPromise, undefined);

  const signal = new AbortController().signal;
  const secondReceived = once(worker, "data");
  const secondPromise = bridge.resolve(job, signal);
  const secondJob = JSON.parse(String((await secondReceived)[0]));
  await send({ id: firstParsed.id, secret: { origin, value: "stale-secret" } });
  await send({ id: secondJob.id, secret: { origin, value: "fresh-secret" } });
  assert.deepEqual(await secondPromise, { origin, value: "fresh-secret" });

  const mismatchReceived = once(worker, "data");
  let mismatchReason: string | undefined;
  const mismatchPromise = bridge.resolve(job, signal, r => { mismatchReason = r; });
  const mismatchJob = JSON.parse(String((await mismatchReceived)[0]));
  await send({ id: mismatchJob.id, secret: { origin: "https://other.test", value: "wrong-origin" } });
  assert.equal(await mismatchPromise, undefined);
  assert.equal(mismatchReason, "origin_denied");

  const otpReceived = once(worker, "data");
  let otpReason: string | undefined;
  const otpPromise = bridge.resolve({ ...job, field: "otp" }, signal, r => { otpReason = r; });
  const otpJob = JSON.parse(String((await otpReceived)[0]));
  await send({ id: otpJob.id, secret: { origin, value: "not-digits" } });
  assert.equal(await otpPromise, undefined);
  assert.equal(otpReason, "vault_failed");
});

test("secret fill refuses frame refs before lookup and registers the secret before a failing fill", async () => {
  const target = {
    sites: new Set([origin]),
    currentUrl: async () => origin + "/login",
    inspect: async (): Promise<SecretCheck> => ({ ok: true }),
    fill: async () => { throw new Error("fill exploded"); },
  };
  const resolve: ResolveSecret = async () => ({ origin, value: "654321" });
  const signal = new AbortController().signal;
  const input = { ref: "1.1", item: "acct1", field: "otp" } as const;
  assert.deepEqual(await performSecretFill(target, "f1a5", input, owner, resolve, signal), { ok: false, reason: "frame_denied" });
  let registered: string | undefined;
  await assert.rejects(performSecretFill(target, "a3", input, owner, resolve, signal, secret => { registered = secret; }), /fill exploded/);
  assert.equal(registered, "654321");
  assert.deepEqual(redactValue({ view: "leaked synthetic-pass-99 here" }, "synthetic-pass-99"), { view: "leaked [redacted] here" });
});

test("SecretRedactor stays ephemeral across TTL, navigation pruning, cap and clear", async () => {
  const redactor = new SecretRedactor(60);
  redactor.add("sec-one", "https://example.test/verify");
  assert.equal(redactor.active, true);
  assert.deepEqual(redactor.redact({ view: "code sec-one" }), { view: "code [redacted]" });
  redactor.pruneForUrl("https://example.test/verify?retry=1");
  assert.equal(redactor.active, true);
  redactor.pruneForUrl("https://example.test/account");
  assert.equal(redactor.active, false);
  assert.deepEqual(redactor.redact({ view: "code sec-one" }), { view: "code sec-one" });

  redactor.add("expiring-val", "https://example.test/verify");
  assert.equal(redactor.active, true);
  await delay(90);
  assert.equal(redactor.active, false);

  for (const value of ["s1", "s2", "s3", "s4", "s5"]) redactor.add(value, "https://example.test/verify");
  assert.equal(redactor.redact("s1 s5"), "s1 [redacted]");
  redactor.clear();
  assert.equal(redactor.active, false);
});

test("bounded file transfers support >32 KiB uploads and chunked downloads while rejecting unsafe or oversized files", async t => {
  const base = { session: randomUUID(), revision: 1 };
  const medium = randomBytes(96 * 1024).toString("base64");
  const upload = { action: "upload", name: "report.bin", data: medium, ref: "1.2" };
  assert.ok(runInput.safeParse({ ...base, steps: [upload] }).success);
  const oversized = randomBytes(MAX_FILE_BYTES + 64).toString("base64");
  for (const extra of [{ name: "../file" }, { name: "/tmp/key" }, { data: oversized }, { data: "bad!" }]) {
    assert.equal(runInput.safeParse({ ...base, steps: [{ ...upload, ...extra }] }).success, false);
  }
  for (const extra of [
    { download: { name: "ok.txt" }, steps: [] },
    { tab: 3, navigate: "/" },
    { download: "list", secret: { ref: "1.2", item: "acct1", field: "password" } },
  ]) {
    assert.equal(runInput.safeParse({ ...base, ...extra }).success, false);
  }

  const dir = await mkdtemp(join(tmpdir(), "browsa-files-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const payload = randomBytes(DOWNLOAD_CHUNK_BYTES + 4096);
  await writeFile(join(dir, "large-report.bin"), payload);
  await writeFile(join(dir, "too-big.bin"), Buffer.alloc(MAX_FILE_BYTES + 1));
  await writeFile(join(dir, "partial.bin.crdownload"), Buffer.from("in-flight"));
  await symlink("/etc/hosts", join(dir, "link.txt"));

  const listed = await listDownloads(dir);
  assert.deepEqual(listed, [{ name: "large-report.bin", size: payload.length }]);
  await assert.rejects(readDownloadChunk(dir, "../etc/hosts"));
  await assert.rejects(readDownloadChunk(dir, "link.txt"));
  await assert.rejects(readDownloadChunk(dir, "too-big.bin"));

  const first = await readDownloadChunk(dir, "large-report.bin", 0);
  assert.equal(first.offset, 0);
  assert.equal(first.nextOffset, DOWNLOAD_CHUNK_BYTES);
  const second = await readDownloadChunk(dir, "large-report.bin", first.nextOffset);
  assert.equal(second.nextOffset, undefined);
  const combined = Buffer.concat([Buffer.from(first.data, "base64"), Buffer.from(second.data, "base64")]);
  assert.ok(combined.equals(payload));
});
