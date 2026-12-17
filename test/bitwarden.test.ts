import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { credentialBridge } from "../src/credentials.ts";

test("Bitwarden worker limits discovery and fills to active grants, origins and a recent sync", { timeout: 30000 }, async t => {
  const root = await mkdtemp(join(tmpdir(), "bw-"));
  const socket = join(root, "bridge");
  const put = (path: string, data: string) => writeFile(join(root, path), data, { mode: 0o700 });
  const bridge = await credentialBridge(socket);
  const origin = "https://app.test";
  const principal = { identity: "agent@example.test", profile: "pilot" };
  const query = { ...principal, origin };
  const org = randomUUID();
  const collection = randomUUID();
  const user = randomUUID();
  const item = {
    id: randomUUID(), type: 1, organizationId: org, collectionIds: [collection], name: "A",
    login: { uris: [{ uri: origin + "/login" }], username: "dummy", password: "test-only-secret", totp: "seed" },
  };
  const others = [
    { organizationId: null }, { organizationId: randomUUID() }, { collectionIds: [] }, { deletedDate: "today" },
    { archivedDate: "today" }, { reprompt: 1 }, { type: 2 },
    ...[2, 3, 4, 5].map(match => ({ login: { ...item.login, uris: [{ uri: origin, match }] } })),
  ].map(change => ({ ...item, ...change, id: randomUUID() }));
  await put("items", JSON.stringify([item, ...others]));
  for (const entry of [item, ...others]) await put(entry.id, JSON.stringify(entry));
  await put("rules", JSON.stringify([{ ...principal, fields: ["password", "otp"] }]));
  await put("client-id", "user." + user);
  await put("client-secret", "private-token");
  await put("master-password", "master-canary");
  await put("clock.mjs", `
import { readFileSync } from "node:fs";
const interval = globalThis.setInterval;
let now = 0;
performance.now = () => now;
globalThis.setInterval = (fn, ms) => interval(() => {
  const time = Number(readFileSync("time", "utf8"));
  if (ms === 300000 && time > now) { now = time; fn(); }
}, 25);
`);
  await put("time", "0");
  await put("bw", `#!/bin/sh
set -eu
echo "$@" >> calls
case "$1" in
  config) test "$3" = "${origin}" ;;
  status) echo '{"serverUrl":"${origin}","userId":"${user}","status":"unlocked"}' ;;
  login)
    test "$BW_CLIENTSECRET" = private-token
    if test -e cold; then echo ENOTFOUND >&2; exit 1; fi ;;
  unlock) test "$(cat "$3")" = master-canary && echo session-canary ;;
  sync)
    test "$BW_SESSION" = session-canary
    test -z "\${BW_CLIENTSECRET:-}"
    if test -e failure; then cat failure >&2; exit 1; fi ;;
  list) test "$4" = "${collection}" && cat items ;;
  get) if test "$2" = totp; then echo 123456; else cat "$3"; fi ;;
  *) exit 1 ;;
esac
`);
  await put("cold", "");
  const worker = spawn(process.execPath, ["--import", "./clock.mjs", resolve("scripts/bitwarden.ts"), "rules", root], {
    cwd: root,
    env: { PATH: root + ":" + process.env.PATH, TMPDIR: root, BROWSA_SECRET_SOCKET: socket,
      BW_SERVER: origin, BW_ORGANIZATION_ID: org, BW_COLLECTION_ID: collection },
  });
  let logs = "";
  worker.stderr.on("data", data => { logs += data; });
  worker.stdout.on("data", data => { logs += data; });
  t.after(async () => {
    if (worker.kill()) await once(worker, "exit");
    bridge.close();
    await rm(root, { recursive: true, force: true });
  });
  const wait = async (ready: () => boolean) => {
    for (let i = 0; i < 200 && !ready(); i++) await delay(25);
    assert.ok(ready(), logs);
  };
  await wait(() => bridge.vaultStatus() === "locked");
  const signal = AbortSignal.timeout(20000);
  const job = { ...query, item: item.id, field: "password" as const };
  assert.equal(await bridge.resolve(job, signal), undefined);
  await rm(join(root, "cold"));
  await put("time", "300000");
  await wait(() => bridge.vaultStatus() === "unlocked");
  const listed = { item: item.id, name: "A", matchesSite: true };
  const restricted = others.slice(-4).map(entry => ({ item: entry.id, name: "A", matchesSite: false }));
  assert.deepEqual(await bridge.resolve.list!(query, signal), [listed, ...restricted]);
  assert.equal(await bridge.resolve.list!({ ...query, identity: "unknown" }, signal), undefined);
  const otherSite = "https://other.test";
  assert.deepEqual(await bridge.resolve.list!({ ...query, origin: otherSite }, signal), [
    { ...listed, matchesSite: false }, ...restricted,
  ]);
  assert.equal(await bridge.resolve({ ...job, origin: otherSite }, signal), undefined);
  const google = "https://accounts.google.com";
  const saved = { ...item, login: { ...item.login, uris: [{ uri: "https://google.com/" }] } };
  const rest = Array.from({ length: 250 }, () => ({
    ...item, id: randomUUID(), name: "b".repeat(160), login: { uris: null },
  }));
  await put("items", JSON.stringify([...rest, saved]));
  await put(item.id, JSON.stringify(saved));
  assert.deepEqual(await bridge.resolve.list!({ ...query, origin: google }, signal), [
    listed, ...rest.map(({ id, name }) => ({ item: id, name, matchesSite: false })),
  ]);
  assert.equal((await bridge.resolve({ ...job, origin: google }, signal))?.origin, google);
  for (const site of ["https://docs.google.com", "https://accounts.google.com.invalid"]) {
    assert.equal(await bridge.resolve({ ...job, origin: site }, signal), undefined);
  }
  for (const match of [1, 2, 3, 4, 5]) {
    await put(item.id, JSON.stringify({ ...item, login: { ...item.login, uris: [{ uri: "https://google.com/", match }] } }));
    assert.equal(await bridge.resolve({ ...job, origin: google }, signal), undefined);
  }
  await put(item.id, JSON.stringify(item));
  for (const other of others) assert.equal(await bridge.resolve({ ...job, item: other.id }, signal), undefined);
  for (const change of [{ profile: "other" }, { origin: "https://id.app.test" }, { field: "username" as const }]) {
    assert.equal(await bridge.resolve({ ...job, ...change }, signal), undefined);
  }
  const www = "https://www.app.test";
  const onWww = { ...job, origin: www };
  assert.equal(await bridge.resolve(onWww, signal), undefined);
  const aliases = [{ item: item.id, origin }];
  const rules = [
    { ...principal, fields: ["password"], wwwAliases: aliases },
    { ...principal, fields: ["otp"] },
    { ...principal, profile: "second", fields: ["password"] },
  ];
  await put("rules", JSON.stringify(rules));
  const hostOnly = { ...item, login: { ...item.login, uris: [{ uri: origin, match: 1 }] } };
  const different = { ...item, id: randomUUID() };
  await put("items", JSON.stringify([different, item, ...others]));
  await put(different.id, JSON.stringify(different));
  assert.deepEqual(await bridge.resolve.list!({ ...query, origin: www }, signal), [
    listed, { ...listed, item: different.id, matchesSite: false }, ...restricted,
  ]);
  assert.equal((await bridge.resolve(onWww, signal))?.origin, www);
  for (const change of [{ origin: "https://www.app.test.invalid" }, { profile: "second" },
    { item: different.id }, { field: "otp" as const }]) {
    assert.equal(await bridge.resolve({ ...onWww, ...change }, signal), undefined);
  }
  await put(item.id, JSON.stringify(hostOnly));
  assert.equal((await bridge.resolve(onWww, signal))?.origin, www);
  assert.equal(await bridge.resolve({ ...onWww, origin: "https://other.app.test" }, signal), undefined);
  for (const uri of [{ uri: origin, match: 5 }, { uri: "https://another.test" }]) {
    await put(item.id, JSON.stringify({ ...item, login: { ...item.login, uris: [uri] } }));
    assert.equal(await bridge.resolve(onWww, signal), undefined);
  }
  await put(item.id, JSON.stringify(item));
  const [password, code] = await Promise.all([bridge.resolve(job, signal), bridge.resolve({ ...job, field: "otp" }, signal)]);
  assert.equal(password?.value, item.login.password);
  assert.equal(code?.value, "123456");
  await put("failure", "ECONNRESET private-token");
  await put("time", "600000");
  await wait(() => logs.includes("recent cache"));
  assert.equal((await bridge.resolve(job, signal))?.value, item.login.password);
  await put("time", "2100000");
  await wait(() => bridge.vaultStatus() === "locked");
  assert.equal(await bridge.resolve(job, signal), undefined);
  await rm(join(root, "failure"));
  await put("time", "2400000");
  await wait(() => bridge.vaultStatus() === "unlocked");
  await put("failure", "401 unauthorized");
  await put("time", "2700000");
  await wait(() => bridge.vaultStatus() === "locked");
  assert.equal(await bridge.resolve(job, signal), undefined);
  assert.doesNotMatch(logs + await readFile(join(root, "calls"), "utf8"), /canary|private-token|test-only-secret|123456/);
});
