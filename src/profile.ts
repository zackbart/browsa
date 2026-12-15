import { basename } from "node:path";
import type { ResolveLogin } from "./credentials.ts";
import { setTimeout as delay } from "node:timers/promises";
import { randomUUID } from "node:crypto";
import { mkdir } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { chromium, type BrowserContext } from "playwright-core";
import { Tab, type runInput } from "./tab.ts";
import { launchRelay } from "./relay.ts";
import { BrowsePage } from "./browse.ts";
import { siteProxy } from "./network.ts";
import { type Expect } from "./state.ts";
import { type ViewMode } from "./view.ts";
import { z } from "zod";

type Recovery = {
  load(caller: string): string;
  save(caller: string, path: string): void;
};

type ViewOptions = {
  mode?: ViewMode | undefined;
  find?: string | undefined;
  expect?: Expect | undefined;
};

const playground = fileURLToPath(new URL("./playground.html", import.meta.url));
export const demoOrigin = "https://workspace.browsa.invalid";
const point = { x: z.int().min(0).max(1279), y: z.int().min(0).max(719) };
export const inputEvent = z.discriminatedUnion("type", [
  z.strictObject({ type: z.literal("click"), ...point }),
  z.strictObject({ type: z.literal("scroll"), ...point, dy: z.number().min(-2000).max(2000) }),
  z.strictObject({ type: z.literal("text"), value: z.string().min(1).max(2048) }),
  z.strictObject({ type: z.literal("key"), value: z.enum(["Backspace","Delete","Tab","Shift+Tab","Enter","Escape","ArrowLeft","ArrowRight","ArrowDown","ArrowUp","Home","End","Control+a"]) }),
]);

export type Input = z.infer<typeof inputEvent>;

async function initialView(tab: Tab, signal: AbortSignal, view?: ViewOptions, requestedPath?: string) {
  const check = { requestedPath, expect: view?.expect };
  for (const ms of [150, 500]) {
    signal.throwIfAborted();
    try {
      const result = await tab.observe(view?.mode, 0, view?.find, signal, check);
      if (result.outcome?.verified !== false || result.outcome.state !== "uncertain") return result;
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
  readonly sites: ReadonlySet<string>;
  #active: { context: Pick<BrowserContext, "close">; tab: Tab } | undefined;
  #signingIn = false;
  #pending: Promise<unknown> | undefined;
  #expiry: NodeJS.Timeout | undefined;
  #controller = new AbortController();
  #control: string | undefined;
  #ending: Promise<void> | undefined;
  #owner: string | undefined;
  #recovery: Recovery;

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
    this.sites = new Set([origin, ...trusted]);
    this.#recovery = recovery;
  }

  #recordPath = (path: string) => {
    if (this.#owner) this.#recovery.save(this.#owner, path);
  };

  get owner() { return this.#owner; }
  get session() { return this.#active?.tab.session; }

  status() {
    return {
      state: this.#ending ? "closing" : this.#control ? "human" : this.#active ? "agent" : this.#pending ? "starting" : "idle",
      notice: this.#active?.tab.notice ?? "", blocked: this.#active?.tab.trusted === false,
      owner: this.owner ?? "", control: this.#control ?? "", session: this.session ?? "",
    };
  }

  #schedule() {
    clearTimeout(this.#expiry);
    if (this.#active && !this.#ending) {
      this.#expiry = setTimeout(() => void this.end().catch(() => {}), this.#control ? this.idleMs * 3 : this.idleMs).unref();
    }
  }

  async #exclusive(caller: string, session: string | undefined, action: () => Promise<unknown>) {
    if (this.#ending || this.#pending) return { error: "Profile busy." };
    if (this.#control) return { error: "Human in control. Wait for handback." };
    if (!session && this.session && !this.#owner) return { error: "Tab ready after handback. Use open with resume: true and no path." };
    if (session !== this.session || (this.#owner && this.#owner !== caller)) {
      return { error: session ? "Unknown session." : "Profile already in use." };
    }
    this.#owner = caller;
    clearTimeout(this.#expiry);
    const signal = this.#controller.signal;
    try {
      this.#pending = action();
      const result = await this.#pending;
      return signal.aborted ? { error: "Control changed. Outcome unknown. Do not repeat writes." } : result;
    } finally {
      this.#pending = undefined;
      if (!this.#active) this.#owner = undefined;
      this.#schedule();
    }
  }

  #release(context: Pick<BrowserContext, "close">) {
    if (this.#active?.context !== context) return;
    this.#controller = new AbortController();
    this.#active = undefined;
    this.#control = undefined;
    this.#owner = undefined;
    clearTimeout(this.#expiry);
  }

  async #launch(path: string, view?: ViewOptions) {
    const url = new URL(path, this.origin);
    if (url.origin !== this.origin || url.username || url.password) throw new Error("Outside profile origin");
    await mkdir(this.directory, { recursive: true, mode: 0o700 });
    if (!this.fixture && this.origin !== demoOrigin && process.env.BROWSA_ENGINE === "helium") {
      const signal = this.#controller.signal;
      const context = await launchRelay(this.directory, this.sites, signal, closed => this.#release(closed));
      try {
        signal.throwIfAborted();
        const page = await BrowsePage.open(context, url.href, this.sites);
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
    let context: BrowserContext | undefined;
    try {
      context = await chromium.launchPersistentContext(this.directory, {
        headless: false, chromiumSandbox: true,
        handleSIGINT: false, handleSIGTERM: false,
        serviceWorkers: "block", acceptDownloads: false, viewport: { width: 1280, height: 720 },
        ...(proxy ? { proxy: { server: proxy.url, bypass: "<-loopback>" } } : {}),
        args: ["--disable-quic", "--force-webrtc-ip-handling-policy=disable_non_proxied_udp"],
        env: { HOME: process.env.HOME, PATH: process.env.PATH, DISPLAY: process.env.DISPLAY, XAUTHORITY: process.env.XAUTHORITY },
      });
      context.on("close", () => {
        proxy?.close();
        if (context) this.#release(context);
      });
      context.setDefaultTimeout(2500);
      context.setDefaultNavigationTimeout(12000);
      const page = context.pages()[0] ?? await context.newPage();
      const tab = new Tab(page, this.origin, this.sites, this.#recordPath);
      await context.route("**/*", async route => {
        const request = route.request();
        if (!this.sites.has(new URL(request.url()).origin)) {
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
            const target = location ? new URL(location, request.url()) : undefined;
            if (!target || !this.sites.has(target.origin)) await route.abort();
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
      throw error;
    }
  }

  open(caller: string, path: string, view?: ViewOptions) {
    return this.#exclusive(caller, undefined, () => this.#launch(path, view));
  }

  resume(caller: string, view?: ViewOptions, renew?: ResolveLogin) {
    const session = this.session;
    return this.#exclusive(caller, session, async () => {
      const signal = this.#controller.signal;
      const result = session ? await this.#active!.tab.run({
        session,
        ...(view?.mode ? { mode: renew ? "full" as const : view.mode } : {}),
        ...(view?.find ? { find: view.find } : {}),
        ...(view?.expect ? { expect: view.expect } : {}),
      }, signal) : await this.#launch(this.#recovery.load(caller), view);
      const recovered = session ? "live" : "relaunch";
      if (!renew || !("revision" in result) || !result.outcome || !["signed_out", "expired"].includes(result.outcome.state)) {
        return { ...result, recovered };
      }
      const tab = this.#active!.tab;
      const owner = { profile: basename(this.directory), identity: caller };
      const resolve: ResolveLogin = (job, signal, refused) => renew({ ...job, renew: true }, signal, refused);
      this.#signingIn = true;
      try {
        const signed = await tab.run({ session: tab.session, revision: result.revision, signIn: true }, signal, { resolve, owner });
        return { ...signed, recovered };
      } finally {
        this.#signingIn = false;
      }
    });
  }

  run(caller: string, input: z.infer<typeof runInput>, resolve?: ResolveLogin) {
    return this.#exclusive(caller, input.session, async () => {
      const owner = { profile: basename(this.directory), identity: caller };
      this.#signingIn = !!input.signIn;
      try {
        return await this.#active?.tab.run(input, this.#controller.signal, resolve ? { resolve, owner } : undefined);
      } finally {
        this.#signingIn = false;
      }
    });
  }

  close(caller: string, session: string) {
    return this.#exclusive(caller, session, async () => {
      await this.#active?.context.close();
      return { closed: true };
    });
  }

  async startHuman() {
    if (this.#active || this.#pending || this.#ending) throw new Error("Busy");
    this.#control = randomUUID();
    try {
      this.#pending = this.#launch("/");
      await this.#pending;
    } finally {
      this.#pending = undefined;
      if (!this.#active) this.#control = undefined;
      this.#schedule();
    }
  }

  async take() {
    if (!this.#active || this.#control || this.#ending) throw new Error("Cannot take control");
    clearTimeout(this.#expiry);
    this.#control = randomUUID();
    this.#controller.abort();
    await this.#pending?.catch(() => {});
    this.#active?.tab.invalidate();
    this.#schedule();
  }

  handBack() {
    if (!this.#control || !this.#active || this.#pending || this.#ending) throw new Error("Busy");
    this.#active.tab.invalidate();
    this.#active.tab.notice = "";
    this.#control = undefined;
    this.#controller = new AbortController();
    this.#schedule();
  }

  async home(control: string) {
    const tab = this.#active?.tab;
    if (!tab || !control || control !== this.#control || this.#pending || this.#ending) throw new Error("Control unavailable");
    tab.invalidate();
    try {
      this.#pending = tab.page instanceof BrowsePage ? tab.page.navigate(this.origin)
        : tab.page.goto(this.origin, { waitUntil: "domcontentloaded" });
      await this.#pending;
    } finally {
      this.#pending = undefined;
      this.#schedule();
    }
  }

  async frame(session: string) {
    const page = this.#active?.tab.page;
    if (this.#signingIn || !page || this.session !== session || !this.sites.has(new URL(page.url()).origin)) throw new Error("No page");
    if (page instanceof BrowsePage) {
      const frame = await page.frame();
      if (this.#signingIn || this.session !== session) throw new Error("Frame unavailable");
      return frame;
    }
    return page.screenshot({ type: "jpeg", quality: 72, timeout: 2500 });
  }

  async input(control: string, event: z.infer<typeof inputEvent>) {
    const page = this.#active?.tab.page;
    if (!page || !control || this.#control !== control || this.#pending || this.#ending ||
      !this.sites.has(new URL(page.url()).origin)) throw new Error("Control unavailable");
    const send = async () => {
      if (page instanceof BrowsePage) return page.input(event);
      switch (event.type) {
        case "click": return page.mouse.click(event.x, event.y);
        case "scroll":
          await page.mouse.move(event.x, event.y);
          return page.mouse.wheel(0, event.dy);
        case "key": return page.keyboard.press(event.value);
        case "text": return page.keyboard.insertText(event.value);
      }
    };
    try {
      this.#pending = send();
      await this.#pending;
    } finally {
      this.#pending = undefined;
      this.#schedule();
    }
  }

  end() {
    return this.#ending ??= this.#shutdown();
  }

  async #shutdown() {
    this.#controller.abort();
    clearTimeout(this.#expiry);
    try {
      await this.#pending?.catch(() => {});
      await this.#active?.context.close();
    } finally {
      this.#controller = new AbortController();
      this.#ending = undefined;
    }
  }
}
