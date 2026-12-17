import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as delay } from "node:timers/promises";
import { z } from "zod";
import { httpsOrigin, secretField } from "../src/credentials.ts";

const config = z.object({
  BW_SERVER: httpsOrigin,
  BW_ORGANIZATION_ID: z.uuid(),
  BW_COLLECTION_ID: z.uuid(),
  BROWSA_SECRET_SOCKET: z.string().min(1),
}).parse(process.env);
const principal = z.object({ identity: z.string().min(1), profile: z.string().min(1) });
const grant = principal.extend({
  fields: z.array(secretField).min(1),
  wwwAliases: z.array(z.strictObject({ item: z.uuid(), origin: httpsOrigin })).optional(),
}).strict();
const job = principal.extend({ id: z.uuid(), origin: httpsOrigin });
const request = z.union([
  job.extend({ list: z.literal(true) }).strict(),
  job.extend({ item: z.uuid(), field: secretField }).strict(),
]);
const login = z.object({
  id: z.uuid(),
  type: z.literal(1),
  organizationId: z.literal(config.BW_ORGANIZATION_ID),
  collectionIds: z.array(z.uuid()).refine(ids => ids.includes(config.BW_COLLECTION_ID)),
  name: z.string(),
  deletedDate: z.null().optional(),
  archivedDate: z.null().optional(),
  reprompt: z.literal(0).nullish(),
  login: z.object({
    uris: z.array(z.object({ uri: z.string(), match: z.number().nullish() })).nullish(),
    username: z.string().nullish(),
    password: z.string().nullish(),
    totp: z.string().nullish(),
  }),
});

const [file, root] = z.tuple([z.string().min(1), z.string().min(1)]).parse(process.argv.slice(2));
const socket = config.BROWSA_SECRET_SOCKET;
const syncInterval = 5 * 60_000;
const maxAge = 30 * 60_000;
process.umask(0o077);
let cache = "";
let session = "";
let lastSync = -Infinity;

function ready() {
  return Boolean(session) && performance.now() - lastSync < maxAge;
}

class Offline extends Error {}

function bw(args: string[], env: NodeJS.ProcessEnv = {}) {
  const result = spawnSync("bw", args, {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    timeout: args[0] === "sync" ? 6000 : 5000,
    killSignal: "SIGKILL",
    maxBuffer: 8 * 1024 * 1024,
    env: {
      PATH: process.env.PATH, HOME: cache, BITWARDENCLI_APPDATA_DIR: cache,
      BW_NOINTERACTION: "true", BW_SESSION: session, ...env,
    },
  });
  if (result.status !== 0) {
    if (result.error && "code" in result.error && result.error.code === "ETIMEDOUT") throw new Offline();
    if (/\b(ECONNREFUSED|ECONNRESET|ETIMEDOUT|ENOTFOUND|EAI_AGAIN)\b/.test(result.stderr ?? "")) throw new Offline();
    throw new Error("Bitwarden command failed");
  }
  return result.stdout.trim();
}

function clear() {
  session = "";
  lastSync = -Infinity;
  if (cache) rmSync(cache, { force: true, recursive: true });
  cache = "";
}

function send(payload: object) {
  const client = connect(socket);
  client.on("error", () => client.destroy());
  client.setTimeout(2000, () => client.destroy());
  client.end(JSON.stringify(payload) + "\n");
}

function status() {
  send({ type: "status", vault: ready() ? "unlocked" : "locked", discovery: true });
}

function sync() {
  try {
    if (!ready()) {
      clear();
      cache = mkdtempSync(join(tmpdir(), "browsa-bw-"));
      bw(["config", "server", config.BW_SERVER]);
      if (JSON.parse(bw(["status"])).serverUrl !== config.BW_SERVER) throw new Error("Wrong server");
      const client = readFileSync(join(root, "client-id"), "utf8").trim();
      bw(["login", "--apikey"], {
        BW_CLIENTID: client,
        BW_CLIENTSECRET: readFileSync(join(root, "client-secret"), "utf8").trim(),
      });
      session = bw(["unlock", "--passwordfile", join(root, "master-password"), "--raw"]);
      const status = JSON.parse(bw(["status"]));
      if (!session || status.status !== "unlocked" || status.serverUrl !== config.BW_SERVER || client !== "user." + status.userId) {
        throw new Error("Unlock failed");
      }
    }
    bw(["sync"]);
    lastSync = performance.now();
  } catch (error) {
    if (!(error instanceof Offline) || !ready()) clear();
    process.stderr.write(ready() ? "Sync offline. Using recent cache.\n" : "Vault unavailable. Fills disabled.\n");
  }
  status();
}

function matches(item: z.infer<typeof login>, origin: string, grants: z.infer<typeof grant>[]) {
  return (item.login.uris ?? []).some(({ uri, match }) => {
    if (match != null && match !== 0 && match !== 1) return false;
    const url = URL.parse(uri);
    if (url?.protocol !== "https:" || url.username || url.password) return false;
    if (url.origin === origin) return true;
    if (url.origin === "https://google.com" && origin === "https://accounts.google.com" && match !== 1) return true;
    if (origin !== "https://www." + url.host) return false;
    return grants.some(rule => rule.wwwAliases?.some(alias => alias.item === item.id && alias.origin === url.origin));
  });
}

function answer(query: z.infer<typeof request>) {
  const { id, origin } = query;
  const grants = z.array(grant).safeParse(JSON.parse(readFileSync(file, "utf8")));
  if (!grants.success) return { id, reason: "invalid_rules" };
  const allowed = grants.data.filter(rule => rule.identity === query.identity && rule.profile === query.profile);
  if (!allowed.length) return { id, reason: "rule_denied" };
  if (!ready()) return { id, reason: "vault_locked" };
  if ("list" in query) {
    const items = z.array(z.unknown()).parse(JSON.parse(bw(["list", "items", "--collectionid", config.BW_COLLECTION_ID])));
    const logins = items.flatMap(raw => {
      const item = login.safeParse(raw);
      if (!item.success) return [];
      return [{ item: item.data.id, name: item.data.name.slice(0, 160), matchesSite: matches(item.data, origin, allowed) }];
    }).sort((a, b) => Number(b.matchesSite) - Number(a.matchesSite));
    return ready() ? { id, logins } : { id, reason: "vault_locked" };
  }
  const permitted = allowed.filter(rule => rule.fields.includes(query.field));
  if (!permitted.length) return { id, reason: "field_denied" };
  const item = login.safeParse(JSON.parse(bw(["get", "item", query.item])));
  if (!item.success || item.data.id !== query.item) return { id, reason: "rule_denied" };
  if (!matches(item.data, origin, permitted)) return { id, reason: "origin_denied" };
  const data = item.data.login;
  const value = query.field === "otp"
    ? data.totp && bw(["get", "totp", query.item])
    : data[query.field];
  if (!value || value.length > 4096 || (query.field === "otp" && !/^\d{6,8}$/.test(value))) {
    return { id, reason: "vault_failed" };
  }
  return ready() ? { id, secret: { origin, value } } : { id, reason: "vault_locked" };
}

function receive(line: string) {
  let id;
  try {
    const raw = JSON.parse(line);
    id = z.uuid().parse(raw.id);
    const query = request.safeParse(raw);
    send(query.success ? answer(query.data) : { id, reason: "rule_denied" });
  } catch {
    if (id) send({ id, reason: "vault_failed" });
  }
}

process.once("exit", clear);
process.once("SIGTERM", () => process.exit(0));
process.once("SIGINT", () => process.exit(0));
sync();
setInterval(sync, syncInterval);
setInterval(status, 30_000);
for (;;) {
  const watch = connect(socket);
  watch.on("error", () => watch.destroy());
  watch.on("connect", () => {
    watch.write("watch\n");
    status();
  });
  const lines = createInterface({ input: watch });
  lines.on("error", () => watch.destroy());
  lines.on("line", receive);
  await new Promise<void>(resolve => watch.once("close", () => resolve()));
  await delay(2000);
}
