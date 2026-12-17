import assert from "node:assert/strict";
import childProcess, { execFileSync } from "node:child_process";
import { createHash, X509Certificate } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import type { RequestListener } from "node:http";
import { createServer } from "node:https";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestContext } from "node:test";
import { Registry } from "../src/registry.ts";
import { serve } from "../src/server.ts";

export type Result = {
  session: string;
  revision: number;
  url?: string;
  view?: string;
  notice?: string;
  loading?: string;
  nextOffset?: number;
  completed?: number;
  refused?: boolean;
  uncertain?: boolean;
  error?: string;
  dialog?: { type: string; message: string };
  screenshot?: { mimeType: string; bytes: number; area: string };
  outcome?: { state?: string; verified?: boolean; httpStatus?: number; evidence?: string[] };
  tabs?: { id: number; url: string; current: boolean; opener?: number }[];
};

export type SitePage = string | { status: number; html: string; cookies?: string[] };
type Block = { type: string; text?: string; data?: string; mimeType?: string };

export const identity = "agent@example.test";

export async function heliumHost(t: TestContext, hosts: string[], handler: RequestListener) {
  const root = await mkdtemp(join(tmpdir(), "browsa-site-"));
  const keyPath = join(root, "key.pem");
  const certPath = join(root, "cert.pem");
  execFileSync("openssl", [
    "req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", keyPath, "-out", certPath, "-days", "1",
    "-subj", "/CN=" + hosts[0], "-addext", `subjectAltName=${hosts.map(host => `DNS:${host}`).join(",")}`,
  ], { stdio: "ignore" });
  const cert = await readFile(certPath);
  const pin = createHash("sha256")
    .update(new X509Certificate(cert).publicKey.export({ type: "spki", format: "der" })).digest("base64");
  const site = createServer({ cert, key: await readFile(keyPath) }, handler);
  site.listen(0, "127.0.0.1");
  await once(site, "listening");
  const address = site.address();
  assert.ok(address && typeof address === "object");
  let browser: childProcess.ChildProcess;
  const spawn = childProcess.spawn;
  t.mock.method(childProcess, "spawn", (file: string, args: string[], options: childProcess.SpawnOptions) => {
    if (file === "/opt/helium/helium") {
      const bypass = args.findIndex(item => item.startsWith("--proxy-bypass-list="));
      args[bypass] += ";" + hosts.join(";");
      args.unshift(
        "--ignore-certificate-errors-spki-list=" + pin,
        `--host-resolver-rules=${hosts.map(host => `MAP ${host} 127.0.0.1:${address.port}`).join(",")}`,
      );
    }
    const child = spawn(file, args, options);
    if (file === "/opt/helium/helium") browser = child;
    return child;
  });
  syncBuiltinESMExports();
  const stop = async () => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
    site.close();
    site.closeAllConnections();
    await rm(root, { recursive: true, force: true, maxRetries: 3 });
  };
  return { root, stop, crash: () => browser.kill("SIGKILL") };
}

export async function heliumSite(t: TestContext, hosts: string[], pages: Record<string, SitePage>) {
  const posts: string[] = [];
  const cookieNames = new Map<string, string[]>();
  const { root, stop, crash } = await heliumHost(t, hosts, (req, res) => {
    if (req.method === "POST") posts.push(req.url ?? "");
    cookieNames.set(req.url ?? "", (req.headers.cookie ?? "").split("; ").map(pair => pair.split("=")[0]!).sort());
    const found = pages[(req.headers.host ?? "") + (req.url ?? "")];
    const page = typeof found === "string" ? { status: 200, html: found } : found;
    if (page?.cookies) res.setHeader("Set-Cookie", page.cookies);
    res.writeHead(page?.status ?? 204, { "Content-Type": "text/html; charset=utf-8" }).end(page && `<!doctype html>${page.html}`);
  });
  const registry = new Registry(root, 90000);
  registry.create("work");
  await registry.change({ action: "grant", name: "work", identity });
  const server = await serve(registry, async () => identity);
  t.after(async () => {
    await server.stop();
    await stop();
  });

  let id = 0;
  async function blocks(name: string, args: object) {
    const response = await fetch(server.url, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
      body: JSON.stringify({ jsonrpc: "2.0", id: ++id, method: "tools/call", params: { name, arguments: args } }),
    });
    const body = await response.text();
    return JSON.parse(/^data: (.+)$/m.exec(body)?.[1] ?? body).result.content as Block[];
  }
  async function call(name: string, args: object, error: boolean | "any" = false) {
    const result = JSON.parse((await blocks(name, args))[0]!.text!) as Result;
    if (error !== "any") assert.equal(Boolean(result.error), error, JSON.stringify(result));
    return result;
  }
  const refOf = (page: Result, label: string) => {
    const line = page.view?.split("\n").find(item => item.endsWith(label));
    assert.ok(line, `Missing ${label} in ${JSON.stringify(page)}`);
    return line.split(" ")[0]!;
  };
  const click = (page: Result, label: string) => ({ action: "click", ref: refOf(page, label) });
  const run = (page: Result, command: object, error = false) =>
    call("run", { session: page.session, revision: page.revision, ...command }, error);
  return { registry, cookieNames, crash, posts, blocks, call, refOf, click, run };
}
