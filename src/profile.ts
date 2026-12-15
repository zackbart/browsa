import { randomUUID } from "node:crypto";
import { mkdir } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { chromium, type BrowserContext } from "playwright-core";
import { Tab, type runInput } from "./tab.ts";
import { siteProxy } from "./network.ts";
import { z } from "zod";

const playground = fileURLToPath(new URL("./playground.html", import.meta.url));
export const demoOrigin = "https://workspace.browsa.invalid";
const point = { x: z.int().min(0).max(1279), y: z.int().min(0).max(719) };
export const inputEvent = z.discriminatedUnion("type", [
  z.strictObject({ type: z.literal("click"), ...point }),
  z.strictObject({ type: z.literal("scroll"), ...point, dy: z.number().min(-2000).max(2000) }),
  z.strictObject({ type: z.literal("text"), value: z.string().min(1).max(2048) }),
  z.strictObject({ type: z.literal("key"), value: z.enum(["Backspace","Delete","Tab","Shift+Tab","Enter","Escape","ArrowLeft","ArrowRight","ArrowDown","ArrowUp","Home","End","Control+a"]) }),
]);

export class Profile {
  readonly directory: string;
  readonly origin: string;
  readonly idleMs: number;
  readonly fixture: boolean;
  readonly sites: ReadonlySet<string>;
  #active: { context: BrowserContext; tab: Tab } | undefined;
  #pending: Promise<unknown> | undefined;
  #expiry: NodeJS.Timeout | undefined;
  #controller = new AbortController();
  #control: string | undefined;
  #ending: Promise<void> | undefined;
  #owner: string | undefined;

  constructor(directory: string, origin: string, idleMs: number, fixture = false, trusted: string[] = []) {
    this.directory = directory;
    this.origin = origin;
    this.idleMs = idleMs;
    this.fixture = fixture;
    this.sites = new Set([origin, ...trusted]);
  }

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

  async #launch(path: string) {
    const url = new URL(path, this.origin);
    if (url.origin !== this.origin || url.username || url.password) throw new Error("Outside profile origin");
    await mkdir(this.directory, { recursive: true, mode: 0o700 });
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
        if (this.#active?.context === context) {
          this.#controller = new AbortController();
          this.#active = undefined;
          this.#control = undefined;
          this.#owner = undefined;
          clearTimeout(this.#expiry);
        }
      });
      context.setDefaultTimeout(2500);
      context.setDefaultNavigationTimeout(12000);
      const page = context.pages()[0] ?? await context.newPage();
      const tab = new Tab(page, this.sites);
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
          if (response.status() >= 300 && response.status() < 400) await route.abort();
          else await route.fulfill({ response });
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
      const result = await tab.observe();
      this.#active = { context, tab };
      return result;
    } catch (error) {
      proxy?.close();
      await context?.close();
      throw error;
    }
  }

  open(caller: string, path: string) {
    return this.#exclusive(caller, undefined, () => this.#launch(path));
  }

  resume(caller: string) {
    const session = this.session;
    if (!session) return Promise.resolve({ error: "No live session." });
    return this.run(caller, { session });
  }

  run(caller: string, input: z.infer<typeof runInput>) {
    return this.#exclusive(caller, input.session, async () => this.#active?.tab.run(input, this.#controller.signal));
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
    this.#control = undefined;
    this.#controller = new AbortController();
    this.#schedule();
  }

  async home(control: string) {
    const tab = this.#active?.tab;
    if (!tab || !control || control !== this.#control || this.#pending || this.#ending) throw new Error("Control unavailable");
    tab.invalidate();
    try {
      this.#pending = tab.page.goto(this.origin, { waitUntil: "domcontentloaded" });
      await this.#pending;
    } finally {
      this.#pending = undefined;
      this.#schedule();
    }
  }

  async frame(session: string) {
    const page = this.#active?.tab.page;
    if (!page || this.session !== session || !this.sites.has(new URL(page.url()).origin)) throw new Error("No page");
    return page.screenshot({ type: "jpeg", quality: 72, timeout: 2500 });
  }

  async input(control: string, event: z.infer<typeof inputEvent>) {
    const page = this.#active?.tab.page;
    if (!page || !control || this.#control !== control || this.#pending || this.#ending ||
      !this.sites.has(new URL(page.url()).origin)) throw new Error("Control unavailable");
    const send = async () => {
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
