import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { rm } from "node:fs/promises";
import { createServer, type Socket } from "node:net";
import { z } from "zod";

export const bridge = "/tmp/browsa-secret.sock";
export const secretField = z.enum(["username", "password", "otp"]);
export const secretItem = z.string().regex(/^[a-zA-Z0-9_-]{4,64}$/);
export const httpsOrigin = z.url({ protocol: /^https$/ }).refine(raw => {
  const url = new URL(raw);
  return raw === url.origin && !url.port && url.hostname.includes(".");
});

const vaultHeartbeat = z.enum(["unlocked", "locked", "unknown"]);
export type VaultState = z.infer<typeof vaultHeartbeat> | "offline";

const statusMessage = z.strictObject({
  type: z.literal("status"),
  vault: vaultHeartbeat,
  discovery: z.literal(true).optional(),
});

const delivery = z.strictObject({
  id: z.uuid(),
  logins: z.array(z.strictObject({ item: z.uuid(), name: z.string().max(160), matchesSite: z.boolean() })).optional(),
  reason: z.enum(["rule_denied", "origin_denied", "field_denied", "vault_locked", "vault_failed", "invalid_rules"]).optional(),
  secret: z.strictObject({
    origin: httpsOrigin,
    value: z.string().min(1).max(4096),
  }).optional(),
});

const bridgeMessage = z.union([delivery, statusMessage]);

type Delivery = z.infer<typeof delivery>;
export type SecretField = z.infer<typeof secretField>;
export type SecretRefusal = NonNullable<Delivery["reason"]> | "no_worker" | "worker_unavailable";
export type SecretRequest = {
  identity: string;
  profile: string;
  origin: string;
  item: string;
  field: SecretField;
};
type ResolvedSecret = {
  origin: string;
  value: string;
};
type LoginQuery = Omit<SecretRequest, "item" | "field">;
export type ResolveSecret = ((
  request: SecretRequest,
  signal: AbortSignal,
  refused?: (reason: SecretRefusal) => void,
) => Promise<ResolvedSecret | undefined>) & {
  list?: (query: LoginQuery, signal: AbortSignal) => Promise<Delivery["logins"]>;
};

export async function credentialBridge(path = bridge) {
  await rm(path, { force: true }).catch(() => {});
  let worker: Socket | undefined;
  let reportedVault: z.infer<typeof vaultHeartbeat> | undefined;
  let discovery = false;
  const pending = new Map<string, (result?: Delivery) => void>();
  const server = createServer(socket => {
    socket.on("error", () => socket.destroy());
    socket.setTimeout(5000, () => socket.destroy());
    socket.setEncoding("utf8");
    let line = "";
    socket.on("data", chunk => {
      if (socket === worker || (line += chunk).length > 1024 * 1024) return socket.destroy();
      if (!line.endsWith("\n")) return;
      if (line === "watch\n" && !worker) {
        worker = socket;
        socket.setTimeout(0);
        socket.once("close", () => {
          worker = undefined;
          reportedVault = undefined;
          discovery = false;
          for (const finish of pending.values()) finish(undefined);
        });
        return;
      }
      try {
        const parsed = bridgeMessage.parse(JSON.parse(line));
        if ("type" in parsed) {
          reportedVault = parsed.vault;
          discovery = Boolean(parsed.discovery);
        } else {
          if (parsed.reason === "vault_locked") reportedVault = "locked";
          else if (parsed.secret) reportedVault = "unlocked";
          pending.get(parsed.id)?.(parsed);
        }
      } catch {
        socket.destroy();
      }
      socket.end();
    });
  });
  server.listen(path);
  await once(server, "listening");
  const request = (job: SecretRequest | (LoginQuery & { list: true }), signal: AbortSignal) => new Promise<Delivery | undefined>(done => {
    if (!worker || worker.destroyed || signal.aborted) return done(undefined);
    const id = randomUUID();
    const cancel = () => finish(undefined);
    const timer = setTimeout(cancel, 14000);
    function finish(result?: Delivery) {
      clearTimeout(timer);
      signal.removeEventListener("abort", cancel);
      pending.delete(id);
      done(result);
    }
    pending.set(id, finish);
    signal.addEventListener("abort", cancel, { once: true });
    worker.write(JSON.stringify({ ...job, id }) + "\n");
  });
  const resolve: ResolveSecret = async (job, signal, refused) => {
    if (!worker || worker.destroyed) {
      refused?.("no_worker");
      return;
    }
    const result = await request(job, signal);
    if (!result?.secret) {
      refused?.(result?.reason ?? "worker_unavailable");
      return;
    }
    if (result.secret.origin !== job.origin) {
      refused?.("origin_denied");
      return;
    }
    if (job.field === "otp" && !/^\d{6,8}$/.test(result.secret.value)) {
      refused?.("vault_failed");
      return;
    }
    return result.secret;
  };
  resolve.list = async (query, signal) => {
    if (!discovery) return;
    const result = await request({ ...query, list: true }, signal);
    return result?.logins;
  };
  return {
    resolve,
    vaultStatus(): VaultState {
      if (!worker || worker.destroyed) return "offline";
      return reportedVault ?? "unknown";
    },
    close() {
      worker?.destroy();
      server.close();
      void rm(path, { force: true }).catch(() => {});
    },
  };
}
