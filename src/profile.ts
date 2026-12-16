import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rename, rm, stat, unlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { chromium, type BrowserContext } from "playwright-core";
import { z } from "zod";
import { BrowsePage, DialogOpenError, readSelectedText } from "./browse.ts";
import type { ResolveSecret } from "./credentials.ts";
import { MAX_FILE_BYTES, pruneDownloads, readDownloadBytes, safeDownloadName, stageUpload } from "./files.ts";
import { allowedUrl, resolveTargetUrl, siteProxy } from "./network.ts";
import { launchRelay, VIEWPORT } from "./relay.ts";
import { type Expect, reusablePath } from "./state.ts";
import { Tab, type runInput } from "./tab.ts";
import { type ViewMode } from "./view.ts";

type SavedRecovery = {
  path: string;
  dropped: boolean;
};

type Recovery = {
  load(caller: string): SavedRecovery;
  save(caller: string, target: string, dropped: boolean): void;
};

type ViewOptions = {
  mode?: ViewMode | undefined;
  find?: string | undefined;
  expect?: Expect | undefined;
  maxChars?: number | undefined;
};

const playground = fileURLToPath(new URL("./playground.html", import.meta.url));
export const demoOrigin = "https://workspace.browsa.invalid";
export class SecretFrameError extends Error {}

export type StreamStatus = {
  type: "status";
  state: "hidden" | "dialog" | "blocked" | "ended";
  reason?: string;
};

export type StreamListener = {
  onFrame: (frame: Buffer) => void;
  onStatus: (status: StreamStatus) => void;
};

const point = { x: z.int().min(0).max(VIEWPORT.width - 1), y: z.int().min(0).max(VIEWPORT.height - 1) };
const mouseButton = z.enum(["left", "middle", "right"]);
export const inputEvent = z.discriminatedUnion("type", [
  z.strictObject({ type: z.literal("click"), ...point, button: mouseButton.optional(), clickCount: z.int().min(1).max(3).optional() }),
  z.strictObject({ type: z.literal("move"), ...point }),
  z.strictObject({ type: z.literal("down"), ...point, button: mouseButton.optional(), clickCount: z.int().min(1).max(3).optional() }),
  z.strictObject({ type: z.literal("up"), ...point, button: mouseButton.optional(), clickCount: z.int().min(1).max(3).optional() }),
  z.strictObject({ type: z.literal("scroll"), ...point, dx: z.number().min(-2000).max(2000).optional(), dy: z.number().min(-2000).max(2000) }),
  z.strictObject({ type: z.literal("text"), value: z.string().min(1).max(65536) }),
  z.strictObject({
    type: z.literal("key"),
    value: z.enum([
      "Backspace", "Delete", "Tab", "Shift+Tab", "Enter", "Escape",
      "ArrowLeft", "ArrowRight", "ArrowDown", "ArrowUp",
      "Home", "End", "PageUp", "PageDown",
      "Control+a", "Control+c", "Control+x", "Control+z", "Control+Shift+z",
    ]),
  }),
]);

export type Input = z.infer<typeof inputEvent>;

async function initialView(tab: Tab, signal: AbortSignal, view?: ViewOptions, requestedPath?: string) {
  const check = { requestedPath, expect: view?.expect, maxChars: view?.maxChars };
  for (const ms of [150, 500]) {
    signal.throwIfAborted();
    try {
      const result = await tab.observe(view?.mode, 0, view?.find, signal, check);
      if ("dialog" in result || result.outcome?.verified !== false || result.outcome.state !== "uncertain") return result;
    } catch (error) {
      if (!tab.trusted || tab.page.isClosed()) throw error;
    }
    await delay(ms, undefined, { signal });
  }
  return tab.observe(view?.mode, 0, view?.find, signal, check);
}

export class Profile {
  readonly directory: string;
  readonly origin: string;
  readonly idleMs: number;
  readonly fixture: boolean;
  readonly sites: ReadonlySet<string> | undefined;
  #active: { context: Pick<BrowserContext, "close">; tab: Tab } | undefined;
  #fillingSecret = false;
  #pending: Promise<unknown> | undefined;
  #expiry: NodeJS.Timeout | undefined;
  #controller = new AbortController();
  #control: string | undefined;
  #ending: Promise<void> | undefined;
  #owner: string | undefined;
  #handoffHold = false;
  #recovery: Recovery;
  #viewers = new Set<StreamListener>();
  #streamGeneration = 0;
  #stopStream: (() => Promise<void>) | undefined;
  #latestFrame: Buffer | undefined;
  #lastStatus: StreamStatus | undefined;
  #inputTail: Promise<unknown> = Promise.resolve();
  #queuedMove: {
    control: string;
    event: Extract<Input, { type: "move" }>;
    resolve: () => void;
    reject: (error: Error) => void;
  } | undefined;
  #moveScheduled = false;
  #queuedScroll: {
    control: string;
    event: Extract<Input, { type: "scroll" }>;
    resolve: () => void;
    reject: (error: Error) => void;
  } | undefined;
  #scrollScheduled = false;

  constructor(
    directory: string,
    origin: string,
    idleMs: number,
    fixture: boolean,
    trusted: string[],
    recovery: Recovery,
  ) {
    this.directory = directory;
    this.origin = origin;
    this.idleMs = idleMs;
    this.fixture = fixture;
    this.sites = origin ? new Set([origin, ...trusted]) : undefined;
    this.#recovery = recovery;
  }

  #recordPath = (target: string, dropped: boolean) => {
    if (this.#owner) this.#recovery.save(this.#owner, target, dropped);
  };

  get owner() { return this.#owner; }
  get session() { return this.#active?.tab.session; }

  #loadValidRecovery(caller: string): SavedRecovery | undefined {
    const saved = this.#recovery.load(caller);
    if (!saved.path) return;
    if (/[?#]/.test(saved.path)) return this.origin ? { path: "/", dropped: false } : undefined;
    const resolved = resolveTargetUrl(saved.path, this.origin || undefined, this.sites);
    if (!resolved || resolved.username || resolved.password || resolved.search || resolved.hash || !reusablePath(resolved.pathname)) {
      return this.origin ? { path: "/", dropped: false } : undefined;
    }
    return saved;
  }

  status() {
    return {
      state: this.#ending ? "closing" : this.#control ? "human" : this.#active ? "agent" : this.#pending ? "starting" : "idle",
      notice: this.#active?.tab.notice ?? "", blocked: this.#active?.tab.trusted === false,
      owner: this.owner ?? "", control: this.#control ?? "", session: this.session ?? "",
    };
  }

  describe(caller: string) {
    const state = this.#ending ? "closing"
      : this.#control ? "human"
      : this.#active ? (this.#owner ? "busy" : "handback")
      : this.#pending ? "starting"
      : "idle";
    const resumable = state === "handback" || (state === "idle" && Boolean(this.#loadValidRecovery(caller)));
    const guidance = state === "busy"
      ? "Active session holds lease. Reattach with your session via run or open(resume:true, session), wait, or use another profile."
      : state === "human"
      ? "Human in control. Wait for handback, then reattach with your session."
      : state === "handback"
      ? "Tab ready after human handback. Call open with resume:true (no path/url) to claim."
      : state === "starting"
      ? "Profile is starting. Wait briefly or use another profile."
      : state === "closing"
      ? "Profile is closing. Wait briefly and retry."
      : !resumable
      ? "Idle unrestricted profile. Pass an https:// url to open."
      : undefined;
    return {
      sites: this.sites ? [...this.sites] : ("any_https" as const),
      state,
      resumable,
      ...(guidance ? { guidance } : {}),
    };
  }

  #schedule() {
    clearTimeout(this.#expiry);
    if (this.#active && !this.#ending) {
      const timeout = this.#control || this.#handoffHold ? this.idleMs * 3 : this.idleMs;
      this.#expiry = setTimeout(() => void this.end().catch(() => {}), timeout).unref();
    }
  }

  async #exclusive(caller: string, session: string | undefined, action: () => Promise<unknown>) {
    if (this.#ending || this.#pending) return { error: "Profile busy. Retry shortly or use another profile.", refused: true as const };
    if (this.#control) return { error: "Human in control. Wait for handback.", refused: true as const };
    if (!session && this.session && !this.#owner) {
      return { error: "Tab ready after handback. Use open with resume: true and no path or url.", refused: true as const };
    }
    if (session !== this.session || (this.#owner && this.#owner !== caller)) {
      return {
        error: session
          ? "Unknown session."
          : "Profile has an active session. Pass your existing session with resume: true (or call run with that session) to reattach; otherwise wait for it to close or use another profile.",
        refused: true as const,
      };
    }
    this.#owner = caller;
    clearTimeout(this.#expiry);
    const signal = this.#controller.signal;
    try {
      await this.#inputTail.catch(() => {});
      this.#pending = action();
      const result = await this.#pending;
      if (!signal.aborted && this.#active) {
        this.#handoffHold = this.#active.tab.inChallenge;
      }
      return signal.aborted ? { error: "Control changed. Outcome unknown. Do not repeat writes.", uncertain: true as const } : result;
    } finally {
      this.#pending = undefined;
      if (!this.#active) this.#owner = undefined;
      this.#schedule();
    }
  }

  #release(context: Pick<BrowserContext, "close">) {
    if (this.#active?.context !== context) return;
    this.#dropQueuedMove(new Error("Control unavailable"));
    this.#dropQueuedScroll(new Error("Control unavailable"));
    this.#stopActiveStream();
    this.#emitStatus({ type: "status", state: "ended" });
    this.#viewers.clear();
    this.#lastStatus = undefined;
    this.#latestFrame = undefined;
    this.#active.tab.clearSecrets();
    this.#controller = new AbortController();
    this.#active = undefined;
    this.#control = undefined;
    this.#owner = undefined;
    this.#handoffHold = false;
    clearTimeout(this.#expiry);
  }

  async #launch(target: string, view?: ViewOptions) {
    const url = resolveTargetUrl(target, this.origin || undefined, this.sites);
    if (!url) throw new Error(this.origin ? "Outside profile origin" : "Invalid HTTPS URL");
    this.#lastStatus = undefined;
    this.#latestFrame = undefined;
    await mkdir(this.directory, { recursive: true, mode: 0o700 });
    if (!this.fixture && this.origin !== demoOrigin && process.env.BROWSA_ENGINE === "helium") {
      const signal = this.#controller.signal;
      const context = await launchRelay(this.directory, this.sites, signal, closed => this.#release(closed));
      try {
        signal.throwIfAborted();
        const page = await BrowsePage.open(context, url.href, this.sites, signal);
        const tab = new Tab(page, this.origin, this.sites, this.#recordPath);
        const result = await initialView(tab, signal, view, url.pathname);
        if (context.isClosed()) throw new Error("Browser closed");
        this.#active = { context, tab };
        return result;
      } catch (error) {
        await context.close();
        throw error;
      }
    }
    const proxy = this.fixture ? undefined : await siteProxy(this.sites);
    const downloadsDir = await mkdtemp(join(tmpdir(), "browsa-dl-"));
    const uploadsDir = await mkdtemp(join(tmpdir(), "browsa-up-"));
    let context: BrowserContext | undefined;
    try {
      context = await chromium.launchPersistentContext(this.directory, {
        headless: false, chromiumSandbox: true,
        ...(process.env.BROWSA_ENGINE === "helium" ? { executablePath: "/opt/helium/helium" } : {}),
        handleSIGINT: false, handleSIGTERM: false,
        serviceWorkers: "block", acceptDownloads: true, viewport: VIEWPORT,
        ...(proxy ? { proxy: { server: proxy.url, bypass: "<-loopback>" } } : {}),
        args: ["--disable-quic", "--force-webrtc-ip-handling-policy=disable_non_proxied_udp"],
        env: { HOME: process.env.HOME, PATH: process.env.PATH, DISPLAY: process.env.DISPLAY, XAUTHORITY: process.env.XAUTHORITY },
      });
      context.on("close", () => {
        proxy?.close();
        void rm(downloadsDir, { recursive: true, force: true }).catch(() => {});
        void rm(uploadsDir, { recursive: true, force: true }).catch(() => {});
        if (context) this.#release(context);
      });
      context.setDefaultTimeout(2500);
      context.setDefaultNavigationTimeout(12000);
      const page = context.pages()[0] ?? await context.newPage();
      page.on("download", download => {
        void (async () => {
          const suggested = download.suggestedFilename();
          if (!safeDownloadName(suggested)) return download.cancel().catch(() => {});
          const tempPath = join(downloadsDir, suggested + ".tmp");
          const finalPath = join(downloadsDir, suggested);
          try {
            await download.saveAs(tempPath);
            const info = await stat(tempPath);
            if (info.size > MAX_FILE_BYTES) {
              await unlink(tempPath).catch(() => {});
              return;
            }
            await rename(tempPath, finalPath);
            await pruneDownloads(downloadsDir);
          } catch {
            await unlink(tempPath).catch(() => {});
          }
        })();
      });
      const tab = new Tab(page, this.origin, this.sites, this.#recordPath, { fixture: this.fixture, downloadsDir, uploadsDir });
      await context.route("**/*", async route => {
        const request = route.request();
        if (!allowedUrl(request.url(), this.sites)) {
          if (!request.isNavigationRequest()) return route.abort();
          tab.notice = "Navigation blocked. This site is outside the profile’s trusted sites.";
          return route.fulfill({ status: 204 });
        }
        if (this.origin === demoOrigin) return route.fulfill({ path: playground, contentType: "text/html" });
        if (!this.fixture) return route.continue();
        const response = await route.fetch({ maxRedirects: 0 });
        try {
          if (response.status() >= 300 && response.status() < 400) {
            const location = response.headers()["location"];
            const targetUrl = location ? new URL(location, request.url()) : undefined;
            if (!targetUrl || !allowedUrl(targetUrl.href, this.sites)) await route.abort();
            else await route.fulfill({ response });
          } else await route.fulfill({ response });
        } finally {
          await response.dispose();
        }
      });
      await context.routeWebSocket("**/*", socket => socket.close());
      context.on("page", popup => {
        tab.notice = "Popup closed. This profile supports one tab. Use a same-tab flow.";
        void popup.close().catch(() => {});
      });
      await page.goto(url.href, { waitUntil: "domcontentloaded" });
      const result = await initialView(tab, this.#controller.signal, view, url.pathname);
      this.#active = { context, tab };
      return result;
    } catch (error) {
      proxy?.close();
      await context?.close();
      await rm(downloadsDir, { recursive: true, force: true }).catch(() => {});
      await rm(uploadsDir, { recursive: true, force: true }).catch(() => {});
      throw error;
    }
  }

  open(caller: string, target: string | undefined, view?: ViewOptions) {
    const resolved = target ?? (this.origin ? "/" : "");
    if (!resolved) return Promise.resolve({ error: "Pass an https:// url to open an unrestricted profile.", refused: true as const });
    return this.#exclusive(caller, undefined, () => this.#launch(resolved, view));
  }

  resume(caller: string, providedSession: string | undefined, view?: ViewOptions) {
    if (this.#ending || this.#pending) {
      return Promise.resolve({ error: "Profile busy. Retry shortly or use another profile.", refused: true as const });
    }
    if (this.#control) {
      if (providedSession && (providedSession !== this.session || this.#owner !== caller)) {
        return Promise.resolve({ error: "Unknown session.", refused: true as const });
      }
      return Promise.resolve({ error: "Human in control. Wait for handback.", refused: true as const });
    }
    const activeSession = this.session;
    if (activeSession) {
      if (!this.#owner) {
        if (providedSession && providedSession !== activeSession) {
          return Promise.resolve({ error: "Unknown session.", refused: true as const });
        }
        return this.#exclusive(caller, activeSession, async () => {
          const signal = this.#controller.signal;
          const result = await this.#active!.tab.run({
            session: activeSession,
            ...(view?.mode ? { mode: view.mode } : {}),
            ...(view?.find ? { find: view.find } : {}),
            ...(view?.expect ? { expect: view.expect } : {}),
            ...(view?.maxChars ? { maxChars: view.maxChars } : {}),
          }, signal);
          return { ...result, recovered: "live" as const };
        });
      }
      if (!providedSession) {
        return Promise.resolve({
          error: "Profile has an active session. Pass your existing session with resume: true (or call run with that session) to reattach; otherwise wait for it to close or use another profile.",
          refused: true as const,
        });
      }
      if (providedSession !== activeSession || this.#owner !== caller) {
        return Promise.resolve({ error: "Unknown session.", refused: true as const });
      }
      return this.#exclusive(caller, providedSession, async () => {
        const signal = this.#controller.signal;
        const result = await this.#active!.tab.run({
          session: providedSession,
          ...(view?.mode ? { mode: view.mode } : {}),
          ...(view?.find ? { find: view.find } : {}),
          ...(view?.expect ? { expect: view.expect } : {}),
          ...(view?.maxChars ? { maxChars: view.maxChars } : {}),
        }, signal);
        return { ...result, recovered: "live" as const };
      });
    }
    if (providedSession) {
      return Promise.resolve({
        error: "Session is no longer active. Call open with resume: true and no session to relaunch at the last verified location, or open with a URL.",
        refused: true as const,
      });
    }
    return this.#exclusive(caller, undefined, async () => {
      const saved = this.#loadValidRecovery(caller);
      if (!saved) return { error: "No saved URL to resume. Pass an https:// url to open.", refused: true as const };
      const result = await this.#launch(saved.path, view);
      return {
        ...result,
        recovered: "relaunch" as const,
        ...(saved.dropped ? {
          resumeDropped: "query" as const,
          notice: result.notice || "Resumed sanitized path; original query/fragment was not persisted.",
        } : {}),
      };
    });
  }

  run(caller: string, input: z.infer<typeof runInput>, resolve?: ResolveSecret) {
    return this.#exclusive(caller, input.session, async () => {
      const owner = { profile: basename(this.directory), identity: caller };
      this.#fillingSecret = Boolean(input.secret);
      try {
        return await this.#active?.tab.run(input, this.#controller.signal, resolve ? { resolve, owner } : undefined);
      } finally {
        this.#fillingSecret = false;
      }
    });
  }

  async stageUpload(caller: string, session: string, name: string, bytes: Buffer) {
    const tab = this.#active?.tab;
    if (!tab || this.#ending || this.#control || this.#owner !== caller || this.session !== session) {
      throw new Error("Session unavailable");
    }
    const dir = tab.uploadsDir;
    if (!dir) throw new Error("Uploads unavailable");
    const staged = await stageUpload(dir, name, bytes);
    this.#schedule();
    return staged;
  }

  async readDownloadBytes(caller: string, session: string, name: string) {
    const tab = this.#active?.tab;
    if (!tab || this.#ending || this.#control || this.#owner !== caller || this.session !== session) {
      throw new Error("Session unavailable");
    }
    const dir = tab.downloadsDir;
    if (!dir) throw new Error("Downloads unavailable");
    const file = await readDownloadBytes(dir, name);
    this.#schedule();
    return file;
  }

  close(caller: string, session: string) {
    return this.#exclusive(caller, session, async () => {
      await this.#active?.context.close();
      return { closed: true };
    });
  }

  async startHuman(url?: string) {
    if (this.#active || this.#pending || this.#ending) throw new Error("Busy");
    const target = url ?? (this.origin ? "/" : "");
    if (!target || !resolveTargetUrl(target, this.origin || undefined, this.sites)) throw new Error("Invalid URL");
    this.#control = randomUUID();
    try {
      this.#pending = this.#launch(target);
      await this.#pending;
      await this.#bringToFront();
    } finally {
      this.#pending = undefined;
      if (!this.#active) this.#control = undefined;
      this.#schedule();
    }
  }

  #emitFrame(frame: Buffer) {
    if (this.#control) this.#latestFrame = frame;
    this.#lastStatus = undefined;
    for (const viewer of this.#viewers) viewer.onFrame(frame);
  }

  #emitStatus(status: StreamStatus) {
    this.#latestFrame = undefined;
    this.#lastStatus = status;
    for (const viewer of this.#viewers) viewer.onStatus(status);
  }

  #stopActiveStream() {
    this.#streamGeneration++;
    const stop = this.#stopStream;
    this.#stopStream = undefined;
    this.#latestFrame = undefined;
    this.#lastStatus = undefined;
    if (stop) void stop().catch(() => {});
  }

  #dropQueuedMove(error?: Error) {
    const queued = this.#queuedMove;
    this.#queuedMove = undefined;
    if (!queued) return;
    if (error) queued.reject(error);
    else queued.resolve();
  }

  async #bringToFront() {
    const page = this.#active?.tab.page;
    if (page instanceof BrowsePage) await page.bringToFront();
  }

  #dropQueuedScroll(error?: Error) {
    const queued = this.#queuedScroll;
    this.#queuedScroll = undefined;
    if (!queued) return;
    if (error) queued.reject(error);
    else queued.resolve();
  }

  #syncStream() {
    this.#stopActiveStream();
    if (!this.#viewers.size) return;
    const active = this.#active;
    const session = active?.tab.session;
    if (!active || !session || this.#ending) {
      this.#emitStatus({ type: "status", state: "ended" });
      return;
    }
    const generation = this.#streamGeneration;
    if (this.#control) {
      void this.#runHumanStream(active.tab, session, generation);
    } else {
      void this.#runAgentStream(active.tab, session, generation);
    }
  }

  async #runHumanStream(tab: Tab, session: string, generation: number) {
    const page = tab.page;
    let stopped = false;
    let receivedFrame = false;
    let stopCast: (() => Promise<void>) | undefined;
    let watchTimer: NodeJS.Timeout | undefined;
    let firstFrameTimer: NodeJS.Timeout | undefined;

    const cleanup = async () => {
      if (stopped) return;
      stopped = true;
      if (watchTimer) clearInterval(watchTimer);
      if (firstFrameTimer) clearTimeout(firstFrameTimer);
      const fn = stopCast;
      stopCast = undefined;
      if (fn) await fn().catch(() => {});
    };
    this.#stopStream = cleanup;

    const deliver = (frame: Buffer) => {
      if (stopped || this.#streamGeneration !== generation || !this.#control) return;
      receivedFrame = true;
      this.#emitFrame(frame);
    };

    if (!allowedUrl(page.url(), this.sites)) {
      this.#emitStatus({ type: "status", state: "blocked" });
      return;
    }

    try {
      if (page instanceof BrowsePage) {
        let currentTab = page.tabId;
        const attach = async () => {
          const started = await page.startScreencast(deliver);
          if (stopped || this.#streamGeneration !== generation) {
            await started.stop().catch(() => {});
            return;
          }
          currentTab = started.tab;
          stopCast = started.stop;
        };
        await attach();
        watchTimer = setInterval(() => {
          if (stopped || this.#streamGeneration !== generation || !this.#control) return;
          void page.syncCurrent().then(async nextTab => {
            if (stopped || this.#streamGeneration !== generation || !this.#control) return;
            if (!allowedUrl(page.url(), this.sites)) {
              await cleanup();
              this.#emitStatus({ type: "status", state: "blocked" });
              return;
            }
            if (nextTab !== currentTab) {
              const oldStop = stopCast;
              stopCast = undefined;
              if (oldStop) await oldStop().catch(() => {});
              await attach().catch(() => {});
            }
          }).catch(() => {});
        }, 1500);
        watchTimer.unref();
      } else {
        const cdp = await page.context().newCDPSession(page);
        if (stopped || this.#streamGeneration !== generation) {
          await cdp.detach().catch(() => {});
          return;
        }
        cdp.on("Page.screencastFrame", event => {
          void cdp.send("Page.screencastFrameAck", { sessionId: event.sessionId }).catch(() => {});
          deliver(Buffer.from(event.data, "base64"));
        });
        stopCast = async () => {
          await cdp.send("Page.stopScreencast").catch(() => {});
          await cdp.detach().catch(() => {});
        };
        await cdp.send("Page.startScreencast", {
          format: "jpeg",
          quality: 55,
          maxWidth: VIEWPORT.width,
          maxHeight: VIEWPORT.height,
          everyNthFrame: 1,
        });
      }
      firstFrameTimer = setTimeout(() => {
        if (stopped || receivedFrame || this.#streamGeneration !== generation || !this.#control) return;
        void this.frame(session).then(deliver).catch(() => {});
      }, 150);
      firstFrameTimer.unref();
    } catch {
      if (stopped || this.#streamGeneration !== generation || !this.#control) return;
      await cleanup();
      void this.#runHumanPollFallback(session, generation);
    }
  }

  async #runHumanPollFallback(session: string, generation: number) {
    let stopped = false;
    this.#stopStream = async () => { stopped = true; };
    while (!stopped && this.#streamGeneration === generation && this.#control && this.#viewers.size) {
      try {
        const frame = await this.frame(session);
        if (stopped || this.#streamGeneration !== generation || !this.#control) break;
        this.#emitFrame(frame);
      } catch (error) {
        if (stopped || this.#streamGeneration !== generation) break;
        if (error instanceof DialogOpenError) {
          this.#emitStatus({ type: "status", state: "dialog", reason: "dialog" });
        }
      }
      await delay(120).catch(() => {});
    }
  }

  async #runAgentStream(tab: Tab, session: string, generation: number) {
    let stopped = false;
    this.#stopStream = async () => { stopped = true; };
    while (!stopped && this.#streamGeneration === generation && !this.#control && this.#viewers.size) {
      try {
        const frame = await this.frame(session);
        if (stopped || this.#streamGeneration !== generation || this.#control) break;
        this.#emitFrame(frame);
      } catch (error) {
        if (stopped || this.#streamGeneration !== generation || this.#control) break;
        if (error instanceof SecretFrameError) {
          this.#emitStatus({ type: "status", state: "hidden", reason: "secret" });
        } else if (error instanceof DialogOpenError) {
          this.#emitStatus({ type: "status", state: "dialog", reason: "dialog" });
        } else if (!allowedUrl(tab.page.url(), this.sites)) {
          this.#emitStatus({ type: "status", state: "blocked" });
        }
      }
      await delay(650).catch(() => {});
    }
  }

  stream(session: string, listener: StreamListener) {
    if (!this.#active || this.session !== session || this.#ending) throw new Error("No page");
    this.#viewers.add(listener);
    if (this.#viewers.size === 1) {
      this.#syncStream();
    } else if (this.#control && this.#latestFrame) {
      listener.onFrame(this.#latestFrame);
    } else if (this.#lastStatus && this.#lastStatus.state !== "ended") {
      listener.onStatus(this.#lastStatus);
    }
    return () => {
      this.#viewers.delete(listener);
      if (!this.#viewers.size) this.#stopActiveStream();
    };
  }

  async take() {
    if (!this.#active || this.#control || this.#ending) throw new Error("Cannot take control");
    clearTimeout(this.#expiry);
    this.#control = randomUUID();
    this.#controller.abort();
    await this.#pending?.catch(() => {});
    this.#active?.tab.invalidate();
    await this.#bringToFront();
    this.#schedule();
    this.#syncStream();
  }

  handBack() {
    if (!this.#control || !this.#active || this.#pending || this.#ending) throw new Error("Busy");
    this.#dropQueuedMove(new Error("Control unavailable"));
    this.#dropQueuedScroll(new Error("Control unavailable"));
    if (this.#active.tab.page instanceof BrowsePage) this.#active.tab.page.resetButtons();
    this.#active.tab.invalidate();
    this.#active.tab.notice = "";
    this.#control = undefined;
    this.#handoffHold = true;
    this.#controller = new AbortController();
    this.#schedule();
    this.#syncStream();
  }

  async home(control: string) {
    const tab = this.#active?.tab;
    if (!tab || !this.origin || !control || control !== this.#control || this.#pending || this.#ending) throw new Error("Control unavailable");
    tab.invalidate();
    try {
      await this.#inputTail.catch(() => {});
      this.#pending = tab.page instanceof BrowsePage ? tab.page.navigate(this.origin)
        : tab.page.goto(this.origin, { waitUntil: "domcontentloaded" });
      await this.#pending;
    } finally {
      this.#pending = undefined;
      this.#schedule();
      this.#syncStream();
    }
  }

  async frame(session: string) {
    const tab = this.#active?.tab;
    const page = tab?.page;
    if (!tab || !page || this.session !== session || !allowedUrl(page.url(), this.sites)) {
      throw new Error("No page");
    }
    if (this.#control) {
      return page instanceof BrowsePage
        ? await page.frame(true)
        : await page.screenshot({ type: "jpeg", quality: 72, timeout: 2500 });
    }
    if (this.#fillingSecret) throw new SecretFrameError("Frame unavailable");
    if (await tab.hasVisibleSecret()) throw new SecretFrameError("Frame unavailable");
    if (this.#fillingSecret || this.session !== session) throw new SecretFrameError("Frame unavailable");
    const frame = page instanceof BrowsePage
      ? await page.frame(false)
      : await page.screenshot({ type: "jpeg", quality: 72, timeout: 2500 });
    if (this.#fillingSecret || this.session !== session || await tab.hasVisibleSecret()) {
      throw new SecretFrameError("Frame unavailable");
    }
    return frame;
  }

  async #runInput(page: Tab["page"], control: string, event: z.infer<typeof inputEvent>): Promise<{ clipboard?: string } | undefined> {
    const current = this.#active?.tab.page;
    if (!current || current !== page || this.#control !== control || this.#pending || this.#ending ||
      !allowedUrl(current.url(), this.sites)) {
      throw new Error("Control unavailable");
    }
    try {
      if (current instanceof BrowsePage) return await current.input(event);
      let clipboard: string | undefined;
      if (event.type === "key" && (event.value === "Control+c" || event.value === "Control+x")) {
        const selected = await current.evaluate(readSelectedText).catch(() => "");
        if (selected) clipboard = selected;
      }
      switch (event.type) {
        case "move":
          await current.mouse.move(event.x, event.y);
          break;
        case "down":
          await current.mouse.move(event.x, event.y);
          await current.mouse.down({ button: event.button ?? "left", clickCount: event.clickCount ?? 1 });
          break;
        case "up":
          await current.mouse.move(event.x, event.y);
          await current.mouse.up({ button: event.button ?? "left", clickCount: event.clickCount ?? 1 });
          break;
        case "click":
          await current.mouse.click(event.x, event.y, { button: event.button ?? "left", clickCount: event.clickCount ?? 1 });
          break;
        case "scroll":
          await current.mouse.move(event.x, event.y);
          await current.mouse.wheel(event.dx ?? 0, event.dy);
          break;
        case "key":
          await current.keyboard.press(event.value);
          break;
        case "text":
          await current.keyboard.insertText(event.value);
          break;
      }
      return clipboard ? { clipboard } : undefined;
    } finally {
      this.#schedule();
    }
  }

  input(control: string, event: z.infer<typeof inputEvent>): Promise<{ clipboard?: string } | undefined> {
    const page = this.#active?.tab.page;
    if (!page || !control || this.#control !== control || this.#pending || this.#ending ||
      !allowedUrl(page.url(), this.sites)) {
      return Promise.reject(new Error("Control unavailable"));
    }
    if (event.type === "move") {
      return new Promise<undefined>((resolve, reject) => {
        this.#dropQueuedMove();
        this.#queuedMove = { control, event, resolve: () => resolve(undefined), reject };
        if (this.#moveScheduled) return;
        this.#moveScheduled = true;
        const drain = async () => {
          this.#moveScheduled = false;
          const queued = this.#queuedMove;
          this.#queuedMove = undefined;
          if (!queued) return;
          try {
            await this.#runInput(page, queued.control, queued.event);
            queued.resolve();
          } catch (error) {
            queued.reject(error instanceof Error ? error : new Error("Control unavailable"));
          }
        };
        this.#inputTail = this.#inputTail.catch(() => {}).then(drain);
      });
    }
    if (event.type === "scroll") {
      this.#dropQueuedMove();
      return new Promise<undefined>((resolve, reject) => {
        const existing = this.#queuedScroll;
        const merged: Extract<Input, { type: "scroll" }> = existing && existing.control === control ? {
          type: "scroll",
          x: event.x,
          y: event.y,
          dx: Math.max(-4000, Math.min(4000, (existing.event.dx ?? 0) + (event.dx ?? 0))),
          dy: Math.max(-4000, Math.min(4000, existing.event.dy + event.dy)),
        } : event;
        if (existing) existing.resolve();
        this.#queuedScroll = { control, event: merged, resolve: () => resolve(undefined), reject };
        if (this.#scrollScheduled) return;
        this.#scrollScheduled = true;
        const drain = async () => {
          this.#scrollScheduled = false;
          const queued = this.#queuedScroll;
          this.#queuedScroll = undefined;
          if (!queued) return;
          try {
            await this.#runInput(page, queued.control, queued.event);
            queued.resolve();
          } catch (error) {
            queued.reject(error instanceof Error ? error : new Error("Control unavailable"));
          }
        };
        this.#inputTail = this.#inputTail.catch(() => {}).then(drain);
      });
    }
    if (event.type === "down" || event.type === "up" || event.type === "click") {
      this.#dropQueuedMove();
    }
    const next = this.#inputTail.catch(() => {}).then(() => this.#runInput(page, control, event));
    this.#inputTail = next.catch(() => {});
    return next;
  }

  end() {
    return this.#ending ??= this.#shutdown();
  }

  async #shutdown() {
    this.#controller.abort();
    clearTimeout(this.#expiry);
    this.#dropQueuedMove(new Error("Control unavailable"));
    this.#dropQueuedScroll(new Error("Control unavailable"));
    this.#stopActiveStream();
    this.#emitStatus({ type: "status", state: "ended" });
    this.#viewers.clear();
    this.#lastStatus = undefined;
    this.#latestFrame = undefined;
    try {
      await this.#pending?.catch(() => {});
      await this.#inputTail.catch(() => {});
      this.#active?.tab.clearSecrets();
      await this.#active?.context.close();
    } finally {
      this.#active?.tab.clearSecrets();
      this.#controller = new AbortController();
      this.#ending = undefined;
    }
  }
}
