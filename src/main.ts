import { credentialBridge } from "./credentials.ts";
import { homedir } from "node:os";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { cloudflare } from "./access.ts";
import { Registry } from "./registry.ts";
import { serve } from "./server.ts";

process.umask(0o077);
const root = process.env.BROWSA_DATA ?? join(homedir(), ".local/share/browsa");
const access = cloudflare(JSON.parse(process.env.BROWSA_ACCESS ?? "null"));
await mkdir(root, { recursive: true, mode: 0o700 });
const registry = new Registry(root, 600000);
if (process.env.BROWSA_VNC_URL) registry.vnc = new URL(process.env.BROWSA_VNC_URL).href;
const credentials = process.env.BROWSA_CONTAINER === "1" ? await credentialBridge(process.env.BROWSA_SECRET_SOCKET || undefined) : undefined;
if (credentials) {
  registry.resolveSecret = credentials.resolve;
  registry.vaultStatus = credentials.vaultStatus;
}
const server = await serve(registry, access, { mcp: 7317, dashboard: 7318 },
  process.env.BROWSA_CONTAINER === "1" ? "0.0.0.0" : "127.0.0.1");
console.log("Browsa is ready");

function shutdown() {
  credentials?.close();
  setTimeout(() => process.exit(1), 20000).unref();
  void server.stop().then(() => process.exit(0), () => process.exit(1));
}
process.once("SIGINT", shutdown);
process.once("SIGTERM", shutdown);
