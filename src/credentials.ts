import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer, type Socket } from "node:net";
import { z } from "zod";

export const bridge = "/tmp/browsa-sign-in.sock";
const delivery = z.strictObject({
  id: z.uuid(),
  account: z.strictObject({
    flow: z.enum(["form", "dialog"]),
    username: z.string().min(1).max(1024),
    password: z.string().min(1).max(4096),
    landing: z.string().regex(/^\/(?!\/)[^?#\\]*$/).max(500),
  }).optional(),
});

type Account = z.infer<typeof delivery>["account"];
type Login = { profile: string; identity: string; url: string; flow: "form" | "dialog" };
export type ResolveLogin = (login: Login, signal: AbortSignal) => Promise<Account>;

export async function credentialBridge(path = bridge) {
  let worker: Socket | undefined;
  const pending = new Map<string, (account: Account) => void>();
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
        const { id, account } = delivery.parse(JSON.parse(line));
        pending.get(id)?.(account);
      } catch {
        socket.destroy();
      }
      socket.end();
    });
  });
  server.listen(path);
  await once(server, "listening");
  const resolve: ResolveLogin = (login, signal) => new Promise(done => {
    if (!worker || worker.destroyed || signal.aborted) return done(undefined);
    const id = randomUUID();
    const cancel = () => finish(undefined);
    const timer = setTimeout(cancel, 10000);
    function finish(account: Account) {
      clearTimeout(timer);
      signal.removeEventListener("abort", cancel);
      pending.delete(id);
      done(account);
    }
    pending.set(id, finish);
    signal.addEventListener("abort", cancel, { once: true });
    worker.write(JSON.stringify({ ...login, id }) + "\n");
  });
  return { resolve, close() { worker?.destroy(); server.close(); } };
}
