import { execFile, spawn, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { Writable, Readable, type Duplex } from "node:stream";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { setTimeout as delay } from "node:timers/promises";
import { siteProxy } from "./network.ts";
import { acceptRawWebSocket, connectWebSocket, type WebSocketPeer } from "./ws.ts";

const ports = new Set([19988, 19990, 19991, 19992, 19993, 19994, 19995, 19996, 19997]);
const run = promisify(execFile);
const binary = "/opt/browse/bin/browse";
const MUX_ID_BASE = 1_000_000_000;

async function stop(child: ChildProcess) {
  const pid = child.pid;
  if (!pid || child.exitCode !== null || child.signalCode !== null) return;
  const closed = once(child, "exit");
  const pipe = child.stdio[3];
  let fallback: NodeJS.Timeout | undefined;
  if (pipe instanceof Writable && pipe.writable) {
    pipe.write(JSON.stringify({ id: 1, method: "Browser.close" }) + "\0");
    fallback = setTimeout(() => child.kill(), 4000);
  } else {
    child.kill();
  }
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
    clearTimeout(fallback);
    clearTimeout(timer);
  }
}

export const VIEWPORT = { width: 1280, height: 720 };

type PipeReply = { id?: number; result?: Record<string, unknown>; error?: { message?: string } };

function browserPipe(child: ChildProcess) {
  const input = child.stdio[3];
  const output = child.stdio[4];
  const waiting = new Map<number, (reply: PipeReply) => void>();
  let nextId = 2;
  let buffered = "";
  if (output instanceof Readable) {
    output.setEncoding("utf8");
    output.on("data", (chunk: string) => {
      const messages = (buffered + chunk).split("\0");
      buffered = messages.pop() ?? "";
      for (const text of messages) {
        const reply = JSON.parse(text) as PipeReply;
        if (reply.id === undefined) continue;
        waiting.get(reply.id)?.(reply);
        waiting.delete(reply.id);
      }
    });
  }
  return (method: string, params: Record<string, unknown> = {}) => new Promise<Record<string, unknown>>((resolve, reject) => {
    if (!(input instanceof Writable) || !input.writable) return reject(new Error("Browser pipe closed"));
    const id = nextId++;
    const timer = setTimeout(() => {
      waiting.delete(id);
      reject(new Error(method + " timed out"));
    }, 3000);
    waiting.set(id, reply => {
      clearTimeout(timer);
      if (reply.result) resolve(reply.result);
      else reject(new Error(method + ": " + (reply.error?.message ?? "failed")));
    });
    input.write(JSON.stringify({ id, method, params }) + "\0");
  });
}

async function fitContents(send: ReturnType<typeof browserPipe>) {
  const { targetInfos } = await send("Target.getTargets") as { targetInfos?: { targetId: string; type: string }[] };
  const page = targetInfos?.find(target => target.type === "page");
  if (!page) throw new Error("No page target");
  const { windowId } = await send("Browser.getWindowForTarget", { targetId: page.targetId });
  await send("Browser.setContentsSize", { windowId, ...VIEWPORT });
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
  const existingSession = prefs.session && typeof prefs.session === "object" && !Array.isArray(prefs.session)
    ? prefs.session as Record<string, unknown> : {};
  prefs.download = { ...existingDownload, default_directory: downloadsDir, prompt_for_download: false };
  prefs.savefile = { ...existingSavefile, default_directory: downloadsDir };
  prefs.session = { ...existingSession, restore_on_startup: 1 };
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

type MuxMessage = {
  id?: unknown;
  result?: unknown;
  error?: unknown;
  method?: unknown;
  params?: {
    tabId?: unknown;
    method?: unknown;
    params?: {
      data?: unknown;
      sessionId?: unknown;
    };
  };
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
  let extPeer: WebSocketPeer | undefined;
  let muxId = MUX_ID_BASE;
  let usedMux = false;
  const muxPending = new Map<number, {
    resolve: (value: unknown) => void;
    reject: (error: Error) => void;
    timer: NodeJS.Timeout;
  }>();
  const screencasts = new Map<number, (frame: Buffer) => void>();
  const draining = new Map<number, NodeJS.Timeout>();

  function failMuxPending(message: string) {
    for (const [id, entry] of muxPending) {
      clearTimeout(entry.timer);
      muxPending.delete(id);
      entry.reject(new Error(message));
    }
  }

  function sendMuxFireAndForget(tabId: number, method: string, params: Record<string, unknown>) {
    if (!extPeer || extPeer.closed) return;
    const id = muxId++;
    extPeer.sendText(JSON.stringify({ id, method: "debugger.sendCommand", params: { tabId, method, params } }));
  }

  function cdp(tabId: number, method: string, params: Record<string, unknown> = {}, timeout = 5000) {
    if (closing || !extPeer || extPeer.closed) return Promise.reject(new Error("Relay unavailable"));
    usedMux = true;
    const id = muxId++;
    return new Promise<unknown>((resolve, reject) => {
      const timer = setTimeout(() => {
        muxPending.delete(id);
        reject(new Error("CDP command timed out"));
      }, timeout);
      muxPending.set(id, { resolve, reject, timer });
      const sent = extPeer!.sendText(JSON.stringify({
        id,
        method: "debugger.sendCommand",
        params: { tabId, method, params },
      }));
      if (!sent) {
        clearTimeout(timer);
        muxPending.delete(id);
        reject(new Error("Relay unavailable"));
      }
    });
  }

  async function startScreencast(tabId: number, onFrame: (frame: Buffer) => void) {
    const existingDrain = draining.get(tabId);
    if (existingDrain) {
      clearTimeout(existingDrain);
      draining.delete(tabId);
    }
    screencasts.set(tabId, onFrame);
    try {
      await cdp(tabId, "Page.startScreencast", {
        format: "jpeg",
        quality: 55,
        maxWidth: VIEWPORT.width,
        maxHeight: VIEWPORT.height,
        everyNthFrame: 1,
      });
    } catch (error) {
      if (screencasts.get(tabId) === onFrame) screencasts.delete(tabId);
      throw error;
    }
    return async () => {
      if (screencasts.get(tabId) !== onFrame) return;
      screencasts.delete(tabId);
      const prev = draining.get(tabId);
      if (prev) clearTimeout(prev);
      const drainTimer = setTimeout(() => {
        draining.delete(tabId);
      }, 1500);
      drainTimer.unref();
      draining.set(tabId, drainTimer);
      await cdp(tabId, "Page.stopScreencast", {}, 2000).catch(() => {});
    };
  }

  const context = {
    call,
    cdp,
    startScreencast,
    close,
    get downloads() { return downloads; },
    get uploads() { return uploads; },
    diagnostics: () => proxy?.diagnostics(),
    isClosed: () => !!closing,
  };

  async function shutdown() {
    failMuxPending("Relay closed");
    screencasts.clear();
    for (const timer of draining.values()) clearTimeout(timer);
    draining.clear();
    extPeer?.close();
    extPeer = undefined;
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

  function handleExtensionTunnel(expectedOrigin: string, client: Duplex, head: Buffer) {
    client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
    let reqBuf: Buffer<ArrayBufferLike> = head.length ? Buffer.from(head) : Buffer.alloc(0);
    const timer = setTimeout(() => client.destroy(), 5000);
    const deny = () => {
      clearTimeout(timer);
      client.end("HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Length: 0\r\n\r\n");
    };
    const onReq = (chunk: Buffer) => {
      reqBuf = reqBuf.length ? Buffer.concat([reqBuf, chunk]) : chunk;
      if (reqBuf.length > 16384) return deny();
      const sep = reqBuf.indexOf("\r\n\r\n");
      if (sep === -1) return;
      client.off("data", onReq);
      clearTimeout(timer);
      const headerText = reqBuf.subarray(0, sep).toString("utf8");
      const rest = reqBuf.subarray(sep + 4);
      const lines = headerText.split("\r\n");
      const headers: Record<string, string> = {};
      for (const line of lines.slice(1)) {
        const idx = line.indexOf(":");
        if (idx > 0) headers[line.slice(0, idx).trim().toLowerCase()] = line.slice(idx + 1).trim();
      }
      if (!lines[0]?.startsWith("GET /extension ") || headers.origin !== expectedOrigin) return deny();
      void connectWebSocket(port, "/extension", { Origin: expectedOrigin }).then(upstream => {
        if (client.destroyed) {
          upstream.close();
          return;
        }
        const downstream = acceptRawWebSocket(headers, rest, client);
        if (!downstream) {
          upstream.close();
          deny();
          return;
        }
        extPeer = downstream;
        downstream.onMessage((opcode, data) => {
          if (opcode === 0x1 && usedMux) {
            const text = data.toString("utf8");
            try {
              const msg = JSON.parse(text) as MuxMessage;
              if (typeof msg.id === "number" && msg.id >= MUX_ID_BASE) {
                const entry = muxPending.get(msg.id);
                if (entry) {
                  clearTimeout(entry.timer);
                  muxPending.delete(msg.id);
                  if (msg.error !== undefined) entry.reject(new Error(String(msg.error)));
                  else entry.resolve(msg.result);
                }
                return;
              }
              if (msg.method === "debugger.event" && msg.params?.method === "Page.screencastFrame") {
                const tabId = msg.params.tabId;
                if (typeof tabId === "number" && (screencasts.has(tabId) || draining.has(tabId))) {
                  const frameSession = msg.params.params?.sessionId;
                  if (typeof frameSession === "number") {
                    sendMuxFireAndForget(tabId, "Page.screencastFrameAck", { sessionId: frameSession });
                  }
                  const listener = screencasts.get(tabId);
                  const encoded = msg.params.params?.data;
                  if (listener && typeof encoded === "string") {
                    listener(Buffer.from(encoded, "base64"));
                  }
                  return;
                }
              }
            } catch {
              upstream.sendRaw(opcode, data);
              return;
            }
          }
          upstream.sendRaw(opcode, data);
        });
        upstream.onMessage((opcode, data) => {
          downstream.sendRaw(opcode, data);
        });
        downstream.onClose(() => {
          if (extPeer === downstream) {
            extPeer = undefined;
            failMuxPending("Extension disconnected");
          }
          upstream.close();
        });
        upstream.onClose(() => downstream.close());
      }).catch(() => deny());
    };
    client.on("data", onReq);
    client.once("close", () => clearTimeout(timer));
    if (reqBuf.length) onReq(Buffer.alloc(0));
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
    const extOrigin = "chrome-extension://" + id;
    const base = { HOME: folder, PATH: process.env.PATH, DISPLAY: process.env.DISPLAY, XAUTHORITY: process.env.XAUTHORITY, TZ: process.env.TZ };
    const env = {
      ...base, OPENCODE_BROWSER_HOME: home, OPENCODE_BROWSER_PORT: String(port),
      OPENCODE_BROWSER_EXTENSION_ORIGINS: extOrigin,
      OPENCODE_BROWSER_AUTO_UPDATE: "off", OPENCODE_BROWSER_UPDATE_CHECK: "0",
      OPENCODE_BROWSER_FIREFOX_DISCOVERY: "0", OPENCODE_BROWSER_HUMAN_INPUT: "off",
      OPENCODE_BROWSER_IDLE_TAB_TTL_MS: "0", OPENCODE_BROWSER_TOOLS: "plain",
    };
    proxy = await siteProxy(sites, {
      target: "127.0.0.1:" + port,
      handle: (client, head) => handleExtensionTunnel(extOrigin, client, head),
    });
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
      "--hide-crash-restore-bubble", "--remote-debugging-pipe", "--restore-last-session", "--no-first-run", "--no-default-browser-check", "--disable-background-networking",
      "--disable-quic", "--force-webrtc-ip-handling-policy=disable_non_proxied_udp", "--disable-blink-features=AutomationControlled",
      "--proxy-server=" + proxy.url, "--proxy-bypass-list=<-loopback>",
      "--window-size=" + VIEWPORT.width + "," + VIEWPORT.height, "about:blank",
    ], { env: base, stdio: ["ignore", "ignore", "ignore", "pipe", "pipe"], detached: true });
    browser.stdio[3]?.on("error", () => {});
    browser.stdio[4]?.on("error", () => {});
    const send = browserPipe(browser);
    watch(browser);
    while (!(await call("status")).structuredContent?.connected) {
      await delay(80, undefined, { signal: startup });
    }
    await fitContents(send).catch(() => {});
    await rm(pairing);
    return context;
  } catch (error) {
    await close().catch(() => {});
    throw error;
  }
}

export type Relay = Awaited<ReturnType<typeof launchRelay>>;
