import { execFile, spawn, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { setTimeout as delay } from "node:timers/promises";
import { siteProxy } from "./network.ts";

const ports = new Set([19988, 19990, 19991, 19992, 19993, 19994, 19995, 19996, 19997]);
const run = promisify(execFile);
const binary = "/opt/browse/bin/browse";

async function stop(child: ChildProcess) {
  const pid = child.pid;
  if (!pid || child.exitCode !== null || child.signalCode !== null) return;
  const closed = once(child, "exit");
  child.kill();
  const timer = setTimeout(() => {
    try {
      process.kill(-pid, "SIGKILL");
    } catch {
      child.kill("SIGKILL");
    }
  }, 8000);
  try {
    await closed;
  } finally {
    clearTimeout(timer);
  }
}

async function configureDownloads(profileDir: string, downloadsDir: string) {
  const defaultDir = join(profileDir, "Default");
  await mkdir(defaultDir, { recursive: true, mode: 0o700 });
  const prefsPath = join(defaultDir, "Preferences");
  let prefs: Record<string, unknown> = {};
  try {
    const parsed = JSON.parse(await readFile(prefsPath, "utf8")) as unknown;
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) prefs = parsed as Record<string, unknown>;
  } catch {
    prefs = {};
  }
  const existingDownload = prefs.download && typeof prefs.download === "object" && !Array.isArray(prefs.download)
    ? prefs.download as Record<string, unknown> : {};
  const existingSavefile = prefs.savefile && typeof prefs.savefile === "object" && !Array.isArray(prefs.savefile)
    ? prefs.savefile as Record<string, unknown> : {};
  prefs.download = { ...existingDownload, default_directory: downloadsDir, prompt_for_download: false };
  prefs.savefile = { ...existingSavefile, default_directory: downloadsDir };
  await writeFile(prefsPath, JSON.stringify(prefs), { mode: 0o600 });
}

type Tool = "status" | "tabs" | "navigate" | "emulate" | "snapshot" | "screenshot" |
  "eval" | "dialog" | "upload" | "click" | "fill" | "press" | "select" | "type" | "scroll" | "wait_for";

export type NativeDialog = { type: string; message: string; url?: string };

export type RelayTab = { tab: number; url: string; title: string; opener?: number };

type Reply = {
  structuredContent?: {
    value?: unknown;
    connected?: boolean;
    relay?: { pid: number };
    tab?: number;
    tabs?: RelayTab[];
    newTabs?: { tab: number }[];
    url?: string;
    pending?: string;
    navigated?: boolean;
    dialog?: NativeDialog | null;
    status?: number;
    challenge?: { status: string; recommendation: string };
  };
  content: { type: string; text?: string; data?: string; mimeType?: string }[];
  isError?: boolean;
};

export async function launchRelay(
  directory: string,
  sites: ReadonlySet<string> | undefined,
  signal: AbortSignal,
  onClose: (context: { close: () => Promise<void> }) => void,
) {
  const available = ports.values().next().value;
  if (!available) throw new Error("All browser relays are in use");
  const port = available;
  ports.delete(port);
  const children: ChildProcess[] = [];
  let folder: string | undefined;
  let downloads = "";
  let uploads = "";
  let proxy: Awaited<ReturnType<typeof siteProxy>> | undefined;
  let closing: Promise<void> | undefined;
  let token: string | undefined;
  const context = {
    call,
    close,
    get downloads() { return downloads; },
    get uploads() { return uploads; },
    diagnostics: () => proxy?.diagnostics(),
    isClosed: () => !!closing,
  };
  async function shutdown() {
    try {
      await Promise.allSettled(children.map(stop));
      proxy?.close();
      if (folder) await rm(folder, { recursive: true, force: true });
    } finally {
      ports.add(port);
      onClose(context);
    }
  }
  function close() {
    return closing ??= shutdown();
  }
  function watch(child: ChildProcess) {
    children.push(child);
    const ended = () => void close().catch(() => {});
    child.once("error", ended);
    child.once("exit", ended);
  }
  async function call(name: Tool, args: Record<string, unknown> = {}, timeout = 10000, callSignal?: AbortSignal) {
    if (closing || !token) throw new Error("Relay unavailable");
    const requestSignal = callSignal
      ? AbortSignal.any([callSignal, AbortSignal.timeout(timeout)])
      : AbortSignal.timeout(timeout);
    const response = await fetch("http://127.0.0.1:" + port + "/tools/call", {
      method: "POST", headers: { authorization: "Bearer " + token, "content-type": "application/json" },
      body: JSON.stringify({ name, arguments: args }), signal: requestSignal,
    });
    const reply = await response.json() as Reply;
    if (!response.ok || reply.isError || !reply.content) throw new Error("Browser operation failed");
    return reply;
  }

  try {
    const startup = AbortSignal.any([signal, AbortSignal.timeout(25000)]);
    folder = await mkdtemp(join(tmpdir(), "browsa-"));
    downloads = join(folder, "Downloads");
    uploads = join(folder, "Uploads");
    await mkdir(downloads, { recursive: true, mode: 0o700 });
    await mkdir(uploads, { recursive: true, mode: 0o700 });
    const extension = join(folder, "extension");
    const home = join(folder, "relay");
    await cp("/opt/browse-extension", extension, { recursive: true });
    const id = createHash("sha256").update(extension).digest("hex").slice(0, 32)
      .replace(/./g, hex => String.fromCharCode(97 + parseInt(hex, 16)));
    const base = { HOME: folder, PATH: process.env.PATH, DISPLAY: process.env.DISPLAY, XAUTHORITY: process.env.XAUTHORITY };
    const env = {
      ...base, OPENCODE_BROWSER_HOME: home, OPENCODE_BROWSER_PORT: String(port),
      OPENCODE_BROWSER_EXTENSION_ORIGINS: "chrome-extension://" + id,
      OPENCODE_BROWSER_AUTO_UPDATE: "off", OPENCODE_BROWSER_UPDATE_CHECK: "0",
      OPENCODE_BROWSER_FIREFOX_DISCOVERY: "0", OPENCODE_BROWSER_HUMAN_INPUT: "off",
      OPENCODE_BROWSER_IDLE_TAB_TTL_MS: "0", OPENCODE_BROWSER_TOOLS: "plain",
    };
    proxy = await siteProxy(sites);
    const relay = spawn(binary, ["serve"], { env, stdio: "ignore", detached: true });
    watch(relay);
    while (true) {
      await delay(40, undefined, { signal: startup });
      if (closing) throw new Error("Relay stopped");
      token = (await readFile(join(home, "relay-token"), "utf8").catch(() => "")).trim();
      if (!token) continue;
      const status = await call("status", {}, 1000).catch(() => undefined);
      if (relay.pid && status?.structuredContent?.relay?.pid === relay.pid) break;
    }
    const output = await run(binary, ["pair", "--wait-seconds", "0"], { env, signal: startup })
      .catch((error: { code: number; stdout: string }) => {
        if (error.code === 1) return { stdout: error.stdout };
        throw new Error("Pairing failed");
      });
    const code = /^Pairing code: (.+)$/m.exec(output.stdout)?.[1]?.trim();
    if (!code || closing) throw new Error("Missing pairing code");
    const pairing = join(extension, "relay-pairing.json");
    await writeFile(pairing, JSON.stringify({ code, port }), { mode: 0o600 });
    startup.throwIfAborted();
    if (closing) throw new Error("Relay stopped");
    const heliumDir = join(directory, "helium");
    for (const dir of ["Sessions", "Sessions_Encrypted"]) {
      await rm(join(heliumDir, "Default", dir), { recursive: true, force: true });
    }
    for (const stale of ["SingletonLock", "SingletonCookie", "SingletonSocket"]) {
      await rm(join(heliumDir, stale), { force: true });
    }
    await configureDownloads(heliumDir, downloads);
    const browser = spawn("/opt/helium/helium", [
      "--user-data-dir=" + heliumDir, "--load-extension=" + extension,
      "--restore-last-session", "--no-first-run", "--no-default-browser-check", "--disable-background-networking",
      "--disable-quic", "--force-webrtc-ip-handling-policy=disable_non_proxied_udp",
      "--proxy-server=" + proxy.url, "--proxy-bypass-list=<-loopback>;ws://127.0.0.1:" + port,
      "--window-size=1280,720", "about:blank",
    ], { env: base, stdio: "ignore", detached: true });
    watch(browser);
    while (!(await call("status")).structuredContent?.connected) {
      await delay(80, undefined, { signal: startup });
    }
    await rm(pairing);
    return context;
  } catch (error) {
    await close().catch(() => {});
    throw error;
  }
}

export type Relay = Awaited<ReturnType<typeof launchRelay>>;
