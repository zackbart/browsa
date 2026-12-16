import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { credentialBridge, type SecretRequest } from "../src/credentials.ts";

test("shared-socket worker fills, denies and reconnects without Docker", { timeout: 60000 }, async t => {
  const root = await mkdtemp(join(tmpdir(), "browsa-shared-"));
  const bin = join(root, "bin");
  const socket = join(root, "secret.sock");
  const rules = join(root, "rules.json");
  const vaultLog = join(root, "vault.log");
  const dockerLog = join(root, "docker.log");
  const password = "SyntheticSharedPass#7";
  const origin = "https://example.test";
  const job: SecretRequest = { identity: "agent@example.test", profile: "work", origin, item: "acct_ok", field: "password" };
  const grant = { identity: job.identity, profile: job.profile, origins: [origin], fields: ["password"] };
  await mkdir(bin);
  await writeFile(join(bin, "docker"), `#!/bin/sh\necho called >> '${dockerLog}'\nexit 1\n`, { mode: 0o700 });
  await writeFile(join(bin, "deadbolt"), `#!/bin/sh
if [ "$1" = "status" ] && [ "$2" = "--json" ]; then
  printf '{"status":{"unlocked":true}}\n'
  exit 0
fi
echo "$DEADBOLT_NO_UI $1 $2 $3 $4" >> '${vaultLog}'
case "$3" in
  BROWSA_SECRET=deadbolt://agents/acct_ok/password) ;;
  *) exit 3 ;;
esac
shift 4
BROWSA_SECRET='${password}' exec "$@"
`, { mode: 0o700 });
  await writeFile(rules, JSON.stringify([{ ...grant, item: "acct_ok" }, { ...grant, item: "acct_locked" }]), { mode: 0o600 });

  const worker = spawn(process.execPath, [resolve("scripts/deadbolt.ts"), rules, "--watch"], {
    cwd: root,
    stdio: ["ignore", "pipe", "pipe"],
    env: { HOME: root, PATH: `${bin}:${process.env.PATH}`, BROWSA_SECRET_SOCKET: socket },
  });
  let output = "";
  worker.stdout.on("data", chunk => { output += chunk; });
  worker.stderr.on("data", chunk => { output += chunk; });
  let bridge: Awaited<ReturnType<typeof credentialBridge>> | undefined;
  t.after(async () => {
    worker.kill("SIGKILL");
    bridge?.close();
    await rm(root, { recursive: true, force: true });
  });

  const fill = async (change: Partial<SecretRequest> = {}) => {
    for (let attempt = 0; attempt < 100; attempt++) {
      let reason: string | undefined;
      const result = await bridge?.resolve({ ...job, ...change }, AbortSignal.timeout(14000), r => { reason = r; });
      if (reason !== "no_worker") return result?.value ?? reason;
      await delay(100);
    }
    return "no_worker";
  };

  await delay(500);
  assert.equal(worker.exitCode, null);
  bridge = await credentialBridge(socket);
  assert.equal(await fill(), password);

  for (const [change, reason] of [
    [{ identity: "other@example.test" }, "rule_denied"],
    [{ profile: "other" }, "rule_denied"],
    [{ item: "acct_unlisted" }, "rule_denied"],
    [{ origin: "https://other.test" }, "origin_denied"],
    [{ field: "otp" }, "field_denied"],
  ] as const) assert.equal(await fill(change), reason);
  assert.equal(await readFile(vaultLog, "utf8"), "1 run --env BROWSA_SECRET=deadbolt://agents/acct_ok/password --\n");
  assert.equal(await fill({ item: "acct_locked" }), "vault_locked");

  bridge.close();
  while (existsSync(socket)) await delay(20);
  await delay(100);
  bridge = await credentialBridge(socket);
  assert.equal(await fill(), password);

  await writeFile(rules, "{not-json");
  assert.equal(await fill(), "invalid_rules");

  const exited = once(worker, "exit");
  worker.kill("SIGTERM");
  assert.deepEqual(await exited, [0, null]);
  assert.equal(existsSync(dockerLog), false);
  assert.doesNotMatch(output, new RegExp(password));
});

test("vault rules match agents logins by tag, PSL, aliases, heartbeat and check CLI", { timeout: 60000 }, async t => {
  const root = await mkdtemp(join(tmpdir(), "browsa-vault-rules-"));
  const bin = join(root, "bin");
  const socket = join(root, "secret.sock");
  const rules = join(root, "rules.json");
  const password = "SyntheticVaultPass#9";
  const runLog = join(root, "run.log");
  await mkdir(bin);
  await writeFile(join(bin, "deadbolt"), `#!/bin/sh
if [ "$1" = "status" ] && [ "$2" = "--json" ]; then
  if [ -f '${root}/locked' ]; then
    printf '{"status":{"unlocked":false}}\n'
  else
    printf '{"status":{"unlocked":true}}\n'
  fi
  exit 0
fi
if [ "$1" = "-v" ] && [ "$2" = "agents" ] && [ "$3" = "ls" ]; then
  if [ -f '${root}/locked' ]; then exit 3; fi
  case "$6:$7" in
    -t:personal)
      printf '54db\tregmovies.com\tzack@example.test\n'
      printf '8e8e\tgoogle.com (zack@example.test)\tzack@example.test\n'
      printf 'a1b2\tShared App\tuser\n'
      printf 'f450\tlogin.squarespace.com (media)\tmedia@example.test\n'
      printf 'c101\tIsrael Portal\tuser\n'
      printf '80b9\tlogin.microsoft.com (work)\twork@example.test\n'
      printf '5dc8\tOVH Cloud\twork@example.test\n'
      ;;
    -t:bepresent)
      printf 'fad7\trevenuecat.com (work@example.test)\twork@example.test\n'
      ;;
  esac
  exit 0
fi
if [ "$1" = "-v" ] && [ "$2" = "agents" ] && [ "$3" = "get" ]; then
  if [ "$5" != "-f" ] || [ "$6" != "url" ]; then exit 1; fi
  if [ -f '${root}/get-locked' ]; then exit 3; fi
  case "$4" in
    54db) printf 'https://regmovies.com/\n' ;;
    8e8e) printf 'https://admin.google.com/\n' ;;
    a1b2) printf 'https://good.vercel.app/login\n' ;;
    f450) printf 'https://login.squarespace.com/\n' ;;
    c101) printf 'https://portal.foo.co.il/\n' ;;
    80b9) printf 'https://login.microsoft.com/\n' ;;
    5dc8) printf 'https://ovhcloud.com/\n' ;;
    fad7) printf 'https://app.revenuecat.com\n' ;;
    *) exit 1 ;;
  esac
  exit 0
fi
if [ "$1" = "run" ]; then
  echo "$3" >> '${runLog}'
  shift 4
  BROWSA_SECRET='${password}' exec "$@"
fi
exit 1
`, { mode: 0o700 });
  await writeFile(rules, JSON.stringify([
    { identity: "agent@example.test", profile: "personal", vault: "agents", tags: ["personal"], fields: ["username", "password"] },
  ]), { mode: 0o600 });

  const env = { HOME: root, PATH: `${bin}:${process.env.PATH}`, BROWSA_SECRET_SOCKET: socket };
  const checkRun = (item: string, origin: string) => {
    const out = spawnSync(process.execPath, [resolve("scripts/deadbolt.ts"), "check", rules, "agent@example.test", "personal", item, origin], {
      cwd: root,
      encoding: "utf8",
      env,
    });
    return { status: out.status, stdout: out.stdout.trim() };
  };
  assert.deepEqual(checkRun("80b9", "https://login.microsoftonline.com"), { status: 0, stdout: "allow 80b9" });
  assert.deepEqual(checkRun("80b9", "https://evil-microsoftonline.com"), { status: 1, stdout: "deny origin_denied" });
  assert.deepEqual(checkRun("c101", "https://evil.co.il"), { status: 1, stdout: "deny origin_denied" });
  assert.equal(existsSync(runLog), false);

  const worker = spawn(process.execPath, [resolve("scripts/deadbolt.ts"), rules, "--watch"], {
    cwd: root,
    stdio: ["ignore", "pipe", "pipe"],
    env,
  });
  let output = "";
  worker.stdout.on("data", chunk => { output += chunk; });
  worker.stderr.on("data", chunk => { output += chunk; });
  let bridge: Awaited<ReturnType<typeof credentialBridge>> | undefined;
  t.after(async () => {
    worker.kill("SIGKILL");
    bridge?.close();
    await rm(root, { recursive: true, force: true });
  });

  bridge = await credentialBridge(socket);
  assert.equal(bridge.vaultStatus(), "offline");
  const fill = async (req: SecretRequest) => {
    for (let attempt = 0; attempt < 100; attempt++) {
      let reason: string | undefined;
      const result = await bridge?.resolve(req, AbortSignal.timeout(14000), r => { reason = r; });
      if (reason !== "no_worker") return result?.value ?? reason;
      await delay(100);
    }
    return "no_worker";
  };

  assert.equal(await fill({ identity: "agent@example.test", profile: "personal", origin: "https://www.regmovies.com", item: "54db", field: "password" }), password);
  for (let i = 0; i < 30 && bridge.vaultStatus() !== "unlocked"; i++) await delay(50);
  assert.equal(bridge.vaultStatus(), "unlocked");

  assert.equal(await fill({ identity: "agent@example.test", profile: "personal", origin: "https://accounts.google.com", item: "8e8e", field: "password" }), password);
  assert.equal(await fill({ identity: "agent@example.test", profile: "personal", origin: "https://login.microsoftonline.com", item: "80b9", field: "password" }), password);
  assert.equal(await fill({ identity: "agent@example.test", profile: "personal", origin: "https://evil-microsoftonline.com", item: "80b9", field: "password" }), "origin_denied");
  assert.equal(await fill({ identity: "agent@example.test", profile: "personal", origin: "https://auth.eu.ovh.com", item: "5dc8", field: "password" }), password);
  assert.equal(await fill({ identity: "agent@example.test", profile: "personal", origin: "https://app.foo.co.il", item: "c101", field: "password" }), password);
  assert.equal(await fill({ identity: "agent@example.test", profile: "personal", origin: "https://evil.co.il", item: "c101", field: "password" }), "origin_denied");
  assert.equal(await fill({ identity: "agent@example.test", profile: "personal", origin: "https://good.vercel.app", item: "a1b2", field: "password" }), password);
  assert.equal(await fill({ identity: "agent@example.test", profile: "personal", origin: "https://evil.vercel.app", item: "a1b2", field: "password" }), "origin_denied");
  assert.equal(await fill({ identity: "agent@example.test", profile: "personal", origin: "https://login.squarespace.com", item: "f450", field: "password" }), password);
  assert.equal(await fill({ identity: "agent@example.test", profile: "personal", origin: "https://attacker.squarespace.com", item: "f450", field: "password" }), "origin_denied");
  assert.equal(await fill({ identity: "agent@example.test", profile: "personal", origin: "https://evil-regmovies.com", item: "54db", field: "password" }), "origin_denied");
  assert.equal(await fill({ identity: "agent@example.test", profile: "personal", origin: "https://app.revenuecat.com", item: "fad7", field: "password" }), "rule_denied");
  assert.equal(await fill({ identity: "agent@example.test", profile: "personal", origin: "https://www.regmovies.com", item: "54db", field: "otp" }), "field_denied");

  await writeFile(join(root, "get-locked"), "1");
  assert.equal(await fill({ identity: "agent@example.test", profile: "personal", origin: "https://www.regmovies.com", item: "54db", field: "password" }), "vault_locked");
  assert.equal(bridge.vaultStatus(), "locked");
  await rm(join(root, "get-locked"));

  await writeFile(join(root, "locked"), "1");
  assert.equal(await fill({ identity: "agent@example.test", profile: "personal", origin: "https://www.regmovies.com", item: "54db", field: "password" }), "vault_locked");
  assert.equal(bridge.vaultStatus(), "locked");

  const exited = once(worker, "exit");
  worker.kill("SIGTERM");
  assert.deepEqual(await exited, [0, null]);
  assert.doesNotMatch(output, new RegExp(password));
});
