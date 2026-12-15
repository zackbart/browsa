import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer, type Socket } from "node:net";
import { z } from "zod";

export const bridge = "/tmp/browsa-sign-in.sock";
const delivery = z.strictObject({
  id: z.uuid(),
  reason: z.enum(["rule_denied", "vault_failed", "invalid_rules"]).optional(),
  code: z.string().regex(/^\d{6,8}$/).optional(),
  account: z.strictObject({
    otpPath: z.string().regex(/^\/(?!\/)[^?#\\]*$/).max(500).optional(),
    flow: z.enum(["form", "dialog"]),
    username: z.string().min(1).max(1024),
    password: z.string().min(1).max(4096),
    landing: z.string().regex(/^\/(?!\/)[^?#\\]*$/).max(500),
  }).optional(),
});

type Delivery = z.infer<typeof delivery>;
type Account = NonNullable<Delivery["account"]> & { getCode?: () => Promise<string | undefined> };
type Refusal = NonNullable<Delivery["reason"]> | "no_worker" | "worker_unavailable";
type Login = { renew?: true; profile: string; identity: string; url: string; flow: "form" | "dialog" };
export type ResolveLogin = (login: Login, signal: AbortSignal, refused?: (reason: Refusal) => void) => Promise<Account | undefined>;

export async function credentialBridge(path = bridge) {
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
  const request = (login: Login & { otpPath?: string }, signal: AbortSignal) => new Promise<Delivery | undefined>(done => {
    if (!worker || worker.destroyed || signal.aborted) return done(undefined);
    const id = randomUUID();
    const cancel = () => finish(undefined);
    const timer = setTimeout(cancel, 14000);
    function finish(account?: Delivery) {
      clearTimeout(timer);
      signal.removeEventListener("abort", cancel);
      pending.delete(id);
      done(account);
    }
    pending.set(id, finish);
    signal.addEventListener("abort", cancel, { once: true });
    worker.write(JSON.stringify({ ...login, id }) + "\n");
  });
  const resolve: ResolveLogin = async (login, signal, refused) => {
    if (!worker || worker.destroyed) {
      refused?.("no_worker");
      return;
    }
    const result = await request(login, signal);
    if (!result?.account) {
      refused?.(result?.reason ?? "worker_unavailable");
      return;
    }
    const { otpPath } = result.account;
    if (!otpPath || login.flow !== "dialog") return result.account;
    let used = false;
    return { ...result.account, async getCode() {
      if (used) return;
      used = true;
      return (await request({ ...login, otpPath }, signal))?.code;
    } };
  };
  return { resolve, close() { worker?.destroy(); server.close(); } };
}
