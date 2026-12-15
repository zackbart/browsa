import { mkdir } from "node:fs/promises";
import { chromium, type BrowserContext, type Route } from "playwright-core";
import { Tab, type runInput } from "./tab.ts";
import type { z } from "zod";

export class Profile {
  readonly directory: string;
  readonly origin: string;
  readonly idleMs: number;
  #active: { context: BrowserContext; tab: Tab } | undefined;
  #pending: Promise<unknown> | undefined;
  #expiry: NodeJS.Timeout | undefined;
  #stopping = false;

  constructor(directory: string, origin: string, idleMs: number) {
    this.directory = directory;
    this.origin = origin;
    this.idleMs = idleMs;
  }

  async #exclusive(session: string | undefined, action: () => Promise<unknown>) {
    if (this.#stopping) return { error: "Stopping." };
    if (this.#pending) return { error: "Profile busy." };
    if (session !== this.#active?.tab.session) {
      return { error: session ? "Unknown session." : "Profile already in use." };
    }
    clearTimeout(this.#expiry);
    try {
      this.#pending = action();
      return await this.#pending;
    } finally {
      this.#pending = undefined;
      const id = this.#active?.tab.session;
      if (id && !this.#stopping) {
        this.#expiry = setTimeout(() => void this.close(id).catch(() => {}), this.idleMs).unref();
      }
    }
  }

  async #route(route: Route) {
    if (new URL(route.request().url()).origin !== this.origin) return route.abort();
    const response = await route.fetch({ maxRedirects: 0, timeout: 10000 });
    try {
      if (response.status() >= 300 && response.status() < 400) await route.abort();
      else await route.fulfill({ response });
    } finally {
      await response.dispose();
    }
  }

  resume() {
    const session = this.#active?.tab.session;
    if (!session) return Promise.resolve({ error: "No live session." });
    return this.run({ session });
  }

  open(path: string) {
    return this.#exclusive(undefined, async () => {
      const url = new URL(path, this.origin);
      if (url.origin !== this.origin || url.username || url.password) return { error: "Outside profile origin." };
      await mkdir(this.directory, { recursive: true, mode: 0o700 });
      const context = await chromium.launchPersistentContext(this.directory, {
        headless: false,
        handleSIGINT: false,
        handleSIGTERM: false,
        chromiumSandbox: true,
        serviceWorkers: "block",
        acceptDownloads: false,
        env: { HOME: process.env.HOME, PATH: process.env.PATH, DISPLAY: process.env.DISPLAY, XAUTHORITY: process.env.XAUTHORITY },
      });
      try {
        context.setDefaultTimeout(2000);
        context.setDefaultNavigationTimeout(10000);
        await context.route("**/*", route => this.#route(route).catch(() => route.abort().catch(() => {})));
        await context.routeWebSocket("**/*", socket => socket.close());
        const page = context.pages()[0] ?? await context.newPage();
        context.on("page", popup => void popup.close().catch(() => {}));
        const tab = new Tab(page, this.origin);
        await page.goto(url.href, { waitUntil: "domcontentloaded" });
        const result = await tab.observe();
        this.#active = { context, tab };
        context.on("close", () => {
          if (this.#active?.context === context) this.#active = undefined;
        });
        return result;
      } catch (error) {
        await context.close();
        throw error;
      }
    });
  }

  run(input: z.infer<typeof runInput>) {
    return this.#exclusive(input.session, async () => this.#active?.tab.run(input));
  }

  close(session: string) {
    return this.#exclusive(session, async () => {
      await this.#active?.context.close();
      return { closed: true };
    });
  }

  async stop() {
    this.#stopping = true;
    clearTimeout(this.#expiry);
    await this.#pending?.catch(() => {});
    await this.#active?.context.close();
  }
}
