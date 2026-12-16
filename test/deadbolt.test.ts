import assert from "node:assert/strict";
import { spawn } from "node:child_process";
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
  assert.equal(await fill({ item: "acct_locked" }), "vault_failed");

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
