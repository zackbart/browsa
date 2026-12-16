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

const itemRuleSchema = z.strictObject({
  identity: z.string().min(1),
  profile: z.string().min(1),
  item: secretItem,
  origins: z.array(httpsOrigin).min(1).max(8),
  fields: z.array(secretField).min(1).max(3).default(["username", "password", "otp"]),
});

const vaultRuleSchema = z.strictObject({
  identity: z.string().min(1),
  profile: z.string().min(1),
  vault: z.literal("agents"),
  tags: z.array(z.string().min(1)).min(1).optional(),
  fields: z.array(secretField).min(1).max(3).default(["username", "password", "otp"]),
});

type ItemRule = z.infer<typeof itemRuleSchema>;
type VaultRule = z.infer<typeof vaultRuleSchema>;

const rulesSchema = z.array(z.union([itemRuleSchema, vaultRuleSchema]));

const TWO_PART_SUFFIXES = new Set([
  "ac.uk", "co.in", "co.jp", "co.kr", "co.nz", "co.uk", "co.za",
  "com.au", "com.br", "com.hk", "com.mx", "com.sg", "gov.uk",
  "ne.jp", "net.au", "or.jp", "org.au", "org.uk",
]);

const SHARED_HOST_SUFFIXES = new Set([
  "amazonaws.com", "appspot.com", "azurewebsites.net", "firebaseapp.com",
  "fly.dev", "github.io", "herokuapp.com", "netlify.app", "onrender.com",
  "pages.dev", "railway.app", "supabase.co", "vercel.app", "web.app", "workers.dev",
]);

const sharedSocket = process.env.BROWSA_SECRET_SOCKET || undefined;
const localConnector = fileURLToPath(new URL("../src/connector.ts", import.meta.url));

function deadboltEnv(container: string | undefined) {
  return {
    PATH: process.env.PATH,
    HOME: process.env.HOME,
    XDG_RUNTIME_DIR: process.env.XDG_RUNTIME_DIR,
    BROWSA_CONTAINER_NAME: container,
    BROWSA_SECRET_SOCKET: sharedSocket,
    DEADBOLT_NO_UI: "1",
  };
}

function parseHostname(raw: string): string | undefined {
  const token = raw.trim().replace(/^[([{"'`]+|[)\]}"'`,;]+$/g, "");
  if (!token || token.includes("@")) return undefined;
  const candidate = /^[a-z][a-z0-9+.-]*:\/\//i.test(token) ? token : "https://" + token;
  if (!URL.canParse(candidate)) return undefined;
  const parsed = new URL(candidate);
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return undefined;
  const host = parsed.hostname.toLowerCase().replace(/\.$/, "");
  if (!host || !host.includes(".") || host.includes("..")) return undefined;
  return host;
}

function registrableSite(host: string): string | undefined {
  if (/^\d+(?:\.\d+)*$/.test(host) || host.includes(":")) return undefined;
  const labels = host.split(".");
  if (labels.length < 2 || labels.some(part => !part)) return undefined;
  const lastTwo = labels.slice(-2).join(".");
  if (SHARED_HOST_SUFFIXES.has(lastTwo)) return undefined;
  if (TWO_PART_SUFFIXES.has(lastTwo)) {
    return labels.length >= 3 ? labels.slice(-3).join(".") : undefined;
  }
  return lastTwo;
}

function originMatchesCandidates(origin: string, candidates: readonly string[]): boolean {
  const originHost = new URL(origin).hostname.toLowerCase().replace(/\.$/, "");
  const originSite = registrableSite(originHost);
  for (const raw of candidates) {
    const candidateHost = parseHostname(raw);
    if (!candidateHost) continue;
    if (originHost === candidateHost) return true;
    const candidateSite = registrableSite(candidateHost);
    if (originSite && candidateSite && originSite === candidateSite) return true;
  }
  return false;
}

function lookupVaultLogin(
  item: string,
  tags: readonly string[] | undefined,
  env: NodeJS.ProcessEnv,
): { status: "found"; id: string; label: string } | { status: "not_found" } | { status: "vault_failed" } {
  const queries = tags?.length ? tags.map(tag => ["-v", "agents", "ls", "--type", "login", "-t", tag]) : [["-v", "agents", "ls", "--type", "login"]];
  for (const args of queries) {
    const result = spawnSync("deadbolt", args, {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      timeout: 5000,
      env,
    });
    if (result.status !== 0) return { status: "vault_failed" };
    for (const line of result.stdout.split(/\r?\n/)) {
      if (!line) continue;
      const [id, label = ""] = line.split("\t");
      if (id?.trim() === item || label.trim() === item) {
        return { status: "found", id: id?.trim() || item, label: label.trim() };
      }
    }
  }
  return { status: "not_found" };
}

function loginCandidates(id: string, label: string, env: NodeJS.ProcessEnv): string[] {
  const candidates: string[] = [];
  const urlResult = spawnSync("deadbolt", ["-v", "agents", "get", id, "url"], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "ignore"],
    timeout: 5000,
    env,
  });
  if (urlResult.status === 0 && urlResult.stdout.trim()) {
    candidates.push(...urlResult.stdout.trim().split(/[\s,]+/));
  }
  const firstToken = label.trim().split(/\s+/)[0];
  if (firstToken) candidates.push(firstToken);
  return candidates;
}

function isItemRule(rule: ItemRule | VaultRule): rule is ItemRule {
  return "item" in rule;
}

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
  const env = deadboltEnv(container);
  const itemRules = parsed.filter((rule): rule is ItemRule =>
    isItemRule(rule) && rule.identity === identity && rule.profile === profile && rule.item === item,
  );
  const vaultRules = parsed.filter((rule): rule is VaultRule =>
    !isItemRule(rule) && rule.identity === identity && rule.profile === profile,
  );

  let approvedItem: string | undefined;
  let denial: string | undefined;

  if (itemRules.length) {
    const byOrigin = itemRules.filter(rule => rule.origins.includes(origin));
    if (!byOrigin.length) {
      denial = "origin_denied";
    } else if (!byOrigin.some(rule => rule.fields.includes(field))) {
      denial = "field_denied";
    } else {
      approvedItem = item;
    }
  }

  if (!approvedItem && vaultRules.length) {
    let sawOriginDenied = false;
    let sawFieldDenied = false;
    for (const rule of vaultRules) {
      const lookup = lookupVaultLogin(item, rule.tags, env);
      if (lookup.status === "vault_failed") return deny("vault_failed");
      if (lookup.status === "not_found") continue;
      if (!originMatchesCandidates(origin, loginCandidates(lookup.id, lookup.label, env))) {
        sawOriginDenied = true;
        continue;
      }
      if (!rule.fields.includes(field)) {
        sawFieldDenied = true;
        continue;
      }
      approvedItem = lookup.id;
      break;
    }
    if (!approvedItem) {
      denial = sawFieldDenied ? "field_denied" : sawOriginDenied ? "origin_denied" : denial ?? "rule_denied";
    }
  }

  if (!approvedItem) return deny(denial ?? "rule_denied");

  const ref = "deadbolt://agents/" + approvedItem + "/" + field;
  const child = spawnSync("deadbolt", [
    "run", "--env", "BROWSA_SECRET=" + ref, "--",
    process.execPath, import.meta.filename, "deliver", id, origin,
  ], {
    stdio: "ignore",
    timeout: 8000,
    env,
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
