import { execFileSync, spawn, spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { createInterface } from "node:readline";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { parse as parseDomain } from "tldts";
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
type VaultHealth = "unlocked" | "locked" | "unknown";

const rulesSchema = z.array(z.union([itemRuleSchema, vaultRuleSchema]));

const MULTI_TENANT_SITES = new Set([
  "auth0.com", "force.com", "okta.com", "salesforce.com",
  "sharepoint.com", "shopify.com", "squarespace.com", "substack.com", "zendesk.com",
]);

const SITE_ALIASES: readonly (readonly string[])[] = [
  ["microsoft.com", "microsoftonline.com", "live.com"],
  ["ovhcloud.com", "ovh.com"],
];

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
  const info = parseDomain(host, { allowPrivateDomains: true });
  if (!info.domain || info.isIp) return undefined;
  if (MULTI_TENANT_SITES.has(info.domain)) return undefined;
  return info.domain;
}

function equivalentSites(a: string, b: string): boolean {
  if (a === b) return true;
  return SITE_ALIASES.some(group => group.includes(a) && group.includes(b));
}

function originMatchesCandidates(origin: string, candidates: readonly string[]): boolean {
  const originHost = new URL(origin).hostname.toLowerCase().replace(/\.$/, "");
  const originSite = registrableSite(originHost);
  for (const raw of candidates) {
    const candidateHost = parseHostname(raw);
    if (!candidateHost) continue;
    if (originHost === candidateHost) return true;
    const candidateSite = registrableSite(candidateHost);
    if (originSite && candidateSite && equivalentSites(originSite, candidateSite)) {
      return true;
    }
  }
  return false;
}

function lookupVaultLogin(
  item: string,
  tags: readonly string[] | undefined,
  env: NodeJS.ProcessEnv,
): { status: "found"; id: string; label: string } | { status: "not_found" } | { status: "vault_locked" } | { status: "vault_failed" } {
  const queries = tags?.length ? tags.map(tag => ["-v", "agents", "ls", "--type", "login", "-t", tag]) : [["-v", "agents", "ls", "--type", "login"]];
  for (const args of queries) {
    const result = spawnSync("deadbolt", args, {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      timeout: 2500,
      env,
    });
    if (result.status === 3) return { status: "vault_locked" };
    if (result.status !== 0) return { status: "vault_failed" };
    for (const line of result.stdout.split(/\r?\n/)) {
      if (!line) continue;
      const [id, label = ""] = line.split("\t");
      if (id?.trim() === item) {
        return { status: "found", id: item, label: label.trim() };
      }
    }
  }
  return { status: "not_found" };
}

function loginCandidates(
  id: string,
  label: string,
  env: NodeJS.ProcessEnv,
): { status: "ok"; candidates: string[] } | { status: "vault_locked" } | { status: "vault_failed" } {
  const urlResult = spawnSync("deadbolt", ["-v", "agents", "get", id, "-f", "url"], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "ignore"],
    timeout: 2500,
    env,
  });
  if (urlResult.status === 3) return { status: "vault_locked" };
  if (urlResult.error || urlResult.signal || urlResult.status === 4) {
    return { status: "vault_failed" };
  }
  if (urlResult.status === 0 && urlResult.stdout.trim()) {
    const fromUrl = urlResult.stdout.trim().split(/[\s,]+/).filter(Boolean);
    if (fromUrl.length) return { status: "ok", candidates: fromUrl };
  }
  const firstToken = label.trim().split(/\s+/)[0];
  return { status: "ok", candidates: firstToken ? [firstToken] : [] };
}

function probeVault(env: NodeJS.ProcessEnv): VaultHealth {
  const jsonStatus = spawnSync("deadbolt", ["status", "--json"], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "ignore"],
    timeout: 2500,
    env,
  });
  if (jsonStatus.status === 3) return "locked";
  if (jsonStatus.status === 0 && jsonStatus.stdout.trim()) {
    try {
      const parsed = JSON.parse(jsonStatus.stdout) as { status?: { unlocked?: unknown } };
      if (typeof parsed.status?.unlocked === "boolean") {
        return parsed.status.unlocked ? "unlocked" : "locked";
      }
    } catch {}
  }
  const fallback = spawnSync("deadbolt", ["-v", "agents", "ls", "--type", "login"], {
    stdio: "ignore",
    timeout: 2500,
    env,
  });
  if (fallback.status === 0) return "unlocked";
  if (fallback.status === 3) return "locked";
  return "unknown";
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

function sendBridge(container: string | undefined, payload: object) {
  const [command, args] = connector(container);
  return spawnSync(command, args, {
    input: JSON.stringify(payload) + "\n",
    stdio: ["pipe", "ignore", "ignore"],
    timeout: 3000,
    env: { HOME: process.env.HOME, PATH: process.env.PATH, BROWSA_SECRET_SOCKET: sharedSocket },
  });
}

function reportStatus(container: string | undefined, vault: VaultHealth) {
  sendBridge(container, { type: "status", vault });
}

function deliver(container: string | undefined, id: string, origin?: string, reason?: string) {
  const value = origin ? process.env.BROWSA_SECRET : undefined;
  const effectiveReason = reason ?? (origin && !value ? "vault_failed" : undefined);
  if (effectiveReason) process.stderr.write("Secret fill refused (" + effectiveReason + ").\n");
  const secret = origin && value ? { origin, value } : undefined;
  const result = sendBridge(container, { id, secret, reason: effectiveReason });
  if (result.status !== 0) process.exitCode = 1;
}

function evaluate(
  request: Omit<z.infer<typeof jobSchema>, "id">,
  file: string,
  env: NodeJS.ProcessEnv,
): { ok: true; item: string } | { ok: false; reason: string } {
  const { identity, profile, origin, item, field } = request;
  let parsed;
  try {
    parsed = rulesSchema.parse(JSON.parse(readFileSync(file, "utf8")));
  } catch {
    return { ok: false, reason: "invalid_rules" };
  }
  const itemRules = parsed.filter((rule): rule is ItemRule =>
    isItemRule(rule) && rule.identity === identity && rule.profile === profile && rule.item === item,
  );
  const vaultRules = parsed.filter((rule): rule is VaultRule =>
    !isItemRule(rule) && rule.identity === identity && rule.profile === profile,
  );

  let denial: string | undefined;
  if (itemRules.length) {
    const byOrigin = itemRules.filter(rule => rule.origins.includes(origin));
    if (!byOrigin.length) {
      denial = "origin_denied";
    } else if (!byOrigin.some(rule => rule.fields.includes(field))) {
      denial = "field_denied";
    } else {
      return { ok: true, item };
    }
  }

  if (vaultRules.length) {
    let sawOriginDenied = false;
    let sawFieldDenied = false;
    for (const rule of vaultRules) {
      const lookup = lookupVaultLogin(item, rule.tags, env);
      if (lookup.status === "vault_locked" || lookup.status === "vault_failed") {
        return { ok: false, reason: lookup.status };
      }
      if (lookup.status === "not_found") continue;
      const candidates = loginCandidates(lookup.id, lookup.label, env);
      if (candidates.status === "vault_locked" || candidates.status === "vault_failed") {
        return { ok: false, reason: candidates.status };
      }
      if (!originMatchesCandidates(origin, candidates.candidates)) {
        sawOriginDenied = true;
        continue;
      }
      if (!rule.fields.includes(field)) {
        sawFieldDenied = true;
        continue;
      }
      return { ok: true, item: lookup.id };
    }
    denial = sawFieldDenied ? "field_denied" : sawOriginDenied ? "origin_denied" : denial ?? "rule_denied";
  }

  return { ok: false, reason: denial ?? "rule_denied" };
}

function authorize(container: string | undefined, line: string, file: string) {
  const { id, ...request } = jobSchema.parse(JSON.parse(line));
  const env = deadboltEnv(container);
  const decision = evaluate(request, file, env);
  if (!decision.ok) {
    if (decision.reason === "vault_locked") reportStatus(container, "locked");
    return deliver(container, id, undefined, decision.reason);
  }
  const ref = "deadbolt://agents/" + decision.item + "/" + request.field;
  const child = spawnSync("deadbolt", [
    "run", "--env", "BROWSA_SECRET=" + ref, "--",
    process.execPath, import.meta.filename, "deliver", id, request.origin,
  ], {
    stdio: "ignore",
    timeout: 6000,
    env,
  });
  if (child.status === 3) {
    reportStatus(container, "locked");
    deliver(container, id, undefined, "vault_locked");
  } else if (child.status !== 0) {
    deliver(container, id, undefined, "vault_failed");
  }
}

if (process.argv[2] === "deliver") {
  const container = containerId();
  deliver(container, z.uuid().parse(process.argv[3]), httpsOrigin.parse(process.argv[4]));
} else if (process.argv[2] === "check") {
  const [, , , file, identity, profile, item, origin, field = "password"] = process.argv;
  if (!file || !identity || !profile || !item || !origin) {
    throw new Error("Usage: deadbolt.ts check <rules> <identity> <profile> <item> <origin> [field]");
  }
  const decision = evaluate({
    identity,
    profile,
    item: secretItem.parse(item),
    origin: httpsOrigin.parse(origin),
    field: secretField.parse(field),
  }, file, deadboltEnv(undefined));
  if (decision.ok) {
    console.log("allow " + decision.item);
  } else {
    console.log("deny " + decision.reason);
    process.exitCode = 1;
  }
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
    const env = deadboltEnv(container);
    const publish = () => {
      if (!lifecycle.signal.aborted && !watch.killed) reportStatus(container, probeVault(env));
    };
    const initial = setTimeout(publish, 150);
    initial.unref();
    const heartbeat = setInterval(publish, 30000);
    heartbeat.unref();
    disconnect = () => {
      clearTimeout(initial);
      clearInterval(heartbeat);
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
    clearTimeout(initial);
    clearInterval(heartbeat);
    if (!persistent || lifecycle.signal.aborted) break;
    await delay(2000, undefined, { signal: lifecycle.signal }).catch(() => {});
  } while (!lifecycle.signal.aborted);
}
