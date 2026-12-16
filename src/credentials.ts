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

const delivery = z.strictObject({
  id: z.uuid(),
  reason: z.enum(["rule_denied", "origin_denied", "field_denied", "vault_failed", "invalid_rules"]).optional(),
  secret: z.strictObject({
    origin: httpsOrigin,
    value: z.string().min(1).max(4096),
  }).optional(),
});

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
export type ResolveSecret = (
  request: SecretRequest,
  signal: AbortSignal,
  refused?: (reason: SecretRefusal) => void,
) => Promise<ResolvedSecret | undefined>;

export async function credentialBridge(path = bridge) {
  await rm(path, { force: true }).catch(() => {});
  let worker: Socket | undefined;
  const pending = new Map<string, (result?: Delivery) => void>();
  const server = createServer(socket => {
    socket.on("error", () => socket.destroy());
    socket.setTimeout(5000, () => socket.destroy());
    socket.setEncoding("utf8");
    let line = "";
    socket.on("data", chunk => {
      if (socket === worker || (line += chunk).length > 32768) return socket.destroy();
      if (!line.endsWith("\n")) return;
      if (line === "watch\n" && !worker) {
        worker = socket;
        socket.setTimeout(0);
        socket.once("close", () => {
          worker = undefined;
          for (const finish of pending.values()) finish(undefined);
        });
        return;
      }
      try {
        const result = delivery.parse(JSON.parse(line));
        pending.get(result.id)?.(result);
      } catch {
        socket.destroy();
      }
      socket.end();
    });
  });
  server.listen(path);
  await once(server, "listening");
  const request = (job: SecretRequest, signal: AbortSignal) => new Promise<Delivery | undefined>(done => {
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
  return {
    resolve,
    close() {
      worker?.destroy();
      server.close();
      void rm(path, { force: true }).catch(() => {});
    },
  };
}
