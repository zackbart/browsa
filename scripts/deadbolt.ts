import { execFileSync, spawn, spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { createInterface } from "node:readline";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { httpsOrigin, secretField, secretItem } from "../src/credentials.ts";

const jobSchema = z.strictObject({
  id: z.uuid(),
  identity: z.string().min(1),
  profile: z.string().min(1),
  origin: httpsOrigin,
  item: secretItem,
  field: secretField,
});

const ruleSchema = z.strictObject({
  identity: z.string().min(1),
  profile: z.string().min(1),
  item: secretItem,
  origins: z.array(httpsOrigin).min(1).max(8),
  fields: z.array(secretField).min(1).max(3).default(["username", "password", "otp"]),
});

const rulesSchema = z.array(ruleSchema);

const sharedSocket = process.env.BROWSA_SECRET_SOCKET || undefined;
const localConnector = fileURLToPath(new URL("../src/connector.ts", import.meta.url));

function containerId() {
  if (sharedSocket) return;
  const target = process.env.BROWSA_CONTAINER_NAME ?? "browsa-browsa-1";
  const container = execFileSync("docker", ["container", "inspect", "--format", "{{if .State.Running}}{{.Id}}{{end}}", target], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "ignore"],
    env: { HOME: process.env.HOME, PATH: process.env.PATH },
  }).trim();
  if (!/^[a-f0-9]{64}$/.test(container)) throw new Error("Missing Browsa container");
  return container;
}

function connector(container: string | undefined): [command: string, args: string[]] {
  return container
    ? ["docker", ["exec", "-i", container, "node", "src/connector.ts"]]
    : [process.execPath, [localConnector]];
}

function deliver(container: string | undefined, id: string, origin?: string, reason?: string) {
  const value = origin ? process.env.BROWSA_SECRET : undefined;
  const effectiveReason = reason ?? (origin && !value ? "vault_failed" : undefined);
  if (effectiveReason) process.stderr.write("Secret fill refused (" + effectiveReason + ").\n");
  const secret = origin && value ? { origin, value } : undefined;
  const [command, args] = connector(container);
  const result = spawnSync(command, args, {
    input: JSON.stringify({ id, secret, reason: effectiveReason }) + "\n",
    stdio: ["pipe", "ignore", "ignore"],
    timeout: 3000,
    env: { HOME: process.env.HOME, PATH: process.env.PATH, BROWSA_SECRET_SOCKET: sharedSocket },
  });
  if (result.status !== 0) process.exitCode = 1;
}

function authorize(container: string | undefined, line: string, file: string) {
  const { id, identity, profile, origin, item, field } = jobSchema.parse(JSON.parse(line));
  const deny = (reason: string) => deliver(container, id, undefined, reason);
  let parsed;
  try {
    parsed = rulesSchema.parse(JSON.parse(readFileSync(file, "utf8")));
  } catch {
    return deny("invalid_rules");
  }
  const byGrant = parsed.filter(rule => rule.identity === identity && rule.profile === profile && rule.item === item);
  if (!byGrant.length) return deny("rule_denied");
  const byOrigin = byGrant.filter(rule => rule.origins.includes(origin));
  if (!byOrigin.length) return deny("origin_denied");
  const rule = byOrigin.find(candidate => candidate.fields.includes(field));
  if (!rule) return deny("field_denied");
  const ref = "deadbolt://agents/" + rule.item + "/" + field;
  const child = spawnSync("deadbolt", [
    "run", "--env", "BROWSA_SECRET=" + ref, "--",
    process.execPath, import.meta.filename, "deliver", id, origin,
  ], {
    stdio: "ignore",
    timeout: 8000,
    env: {
      PATH: process.env.PATH,
      HOME: process.env.HOME,
      XDG_RUNTIME_DIR: process.env.XDG_RUNTIME_DIR,
      BROWSA_CONTAINER_NAME: container,
      BROWSA_SECRET_SOCKET: sharedSocket,
      DEADBOLT_NO_UI: "1",
    },
  });
  if (child.status !== 0) deny("vault_failed");
}

if (process.argv[2] === "deliver") {
  const container = containerId();
  deliver(container, z.uuid().parse(process.argv[3]), httpsOrigin.parse(process.argv[4]));
} else {
  const file = process.argv[2];
  if (!file) throw new Error("Pass a private JSON file of secret-fill rules.");
  const persistent = process.argv[3] === "--watch";
  const lifecycle = new AbortController();
  let disconnect = () => {};
  function stop() {
    lifecycle.abort();
    disconnect();
  }
  process.once("SIGTERM", stop);
  process.once("SIGINT", stop);
  do {
    let container: string | undefined;
    try {
      container = containerId();
    } catch (error) {
      if (!persistent || lifecycle.signal.aborted) throw error;
      await delay(2000, undefined, { signal: lifecycle.signal }).catch(() => {});
      continue;
    }
    const [command, args] = connector(container);
    const watch = spawn(command, [...args, "watch"], {
      stdio: ["pipe", "pipe", "inherit"],
    });
    disconnect = () => {
      watch.stdin.end();
      watch.kill();
    };
    for await (const line of createInterface({ input: watch.stdout })) {
      if (lifecycle.signal.aborted) break;
      try {
        authorize(container, line, file);
      } catch {
        process.stderr.write("Secret fill refused. Check the local rules file.\n");
      }
    }
    if (!persistent || lifecycle.signal.aborted) break;
    await delay(2000, undefined, { signal: lifecycle.signal }).catch(() => {});
  } while (!lifecycle.signal.aborted);
}
