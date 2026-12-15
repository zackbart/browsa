import { submitLogin, type LoginStatus } from "./signin.ts";
import type { ResolveLogin } from "./credentials.ts";
import { ariaTree } from "./aria.ts";
import type { Relay } from "./relay.ts";
import type { Input } from "./profile.ts";
import type { Step, Wait, TabCommand } from "./tab.ts";

export class BrowsePage {
  #relay: Relay;
  #tab: number;
  #url: string;
  #sites: ReadonlySet<string>;
  onNavigation = () => {};
  notice = "";
  httpStatus: number | undefined;
  challenge: { status: string; recommendation: string } | undefined;

  #outcome(result: { status?: number; challenge?: { status: string; recommendation: string } }) {
    if (result.status !== undefined) this.httpStatus = result.status;
    if (result.challenge) this.challenge = result.challenge;
    if (result.challenge?.status === "blocked") {
      this.notice = result.challenge.recommendation === "handoff"
        ? "Site verification required. Pause this step. Continue independent work and request verification only if essential."
        : "The site refused access. Stop here.";
    } else if (result.status && result.status >= 400) {
      this.notice = "The site returned HTTP " + result.status + ". Check the page before continuing.";
    }
  }

  private constructor(relay: Relay, tab: number, url: string, sites: ReadonlySet<string>) {
    this.#relay = relay;
    this.#tab = tab;
    this.#url = url;
    this.#sites = sites;
  }

  static async open(relay: Relay, url: string, sites: ReadonlySet<string>) {
    if (!sites.has(new URL(url).origin)) throw new Error("Outside profile");
    const { structuredContent: result } = await relay.call("navigate", {
      url, group: "browsa", allowedOrigins: [...sites], waitUntil: "domcontentloaded", timeout: 20000, keepOpen: true,
    }, 24000);
    if (!result?.tab || !result.url || !sites.has(new URL(result.url).origin)) throw new Error("Navigation failed");
    const page = new BrowsePage(relay, result.tab, result.url, sites);
    page.#outcome(result);
    await relay.call("emulate", { tab: result.tab, viewport: { width: 1280, height: 720 } });
    return page;
  }

  url() { return this.#url; }
  isClosed() { return this.#relay.isClosed(); }

  #update(url: string, navigated = false) {
    if (navigated || url !== this.#url) {
      this.#url = url;
      this.notice = "";
      this.httpStatus = undefined;
      this.challenge = undefined;
      this.onNavigation();
    }
    if (!this.#sites.has(new URL(url).origin)) throw new Error("Blocked page");
  }

  async #current() {
    const reply = await this.#relay.call("tabs", { action: "list" });
    const current = reply.structuredContent?.tabs?.find(t => t.tab === this.#tab);
    if (!current) throw new Error("Missing browser tab");
    this.#update(current.url);
    return current;
  }

  async #tabs() {
    const result = await this.#relay.call("tabs", { action: "list", group: "browsa" });
    return (result.structuredContent?.tabs ?? []).filter(item => {
      if (!URL.canParse(item.url)) return false;
      const url = new URL(item.url);
      return url.protocol === "https:" && this.#sites.has(url.origin) && !url.username && !url.password;
    });
  }

  async tabs(command: TabCommand, origin: string) {
    let tabs = await this.#tabs();
    if (command !== "list") {
      if (typeof command === "object") {
        const url = new URL(command.open, origin);
        if (url.origin !== origin || url.username || url.password || tabs.length >= 12) throw new Error("Tab refused");
        const page = await BrowsePage.open(this.#relay, url.href, this.#sites);
        this.#tab = page.#tab;
        this.#update(page.url(), true);
        this.httpStatus = page.httpStatus;
        this.challenge = page.challenge;
        this.notice = page.notice;
      } else {
        const selected = tabs.find(t => command === "close" ? t.tab !== this.#tab : t.tab === command);
        if (!selected) throw new Error("No matching tab");
        if (command === "close") await this.#relay.call("tabs", { action: "close", tab: this.#tab });
        this.#tab = selected.tab;
        this.#update(selected.url, true);
      }
      tabs = await this.#tabs();
    }
    return tabs.map(t => {
      const url = new URL(t.url);
      return { id: t.tab, url: (url.origin + url.pathname).slice(0, 500), current: t.tab === this.#tab };
    });
  }

  async download(url: string) {
    const current = await this.#current();
    if (new URL(current.url).origin !== new URL(url).origin) throw new Error("Outside profile");
    const reply = await this.#relay.call("eval", {
      tab: this.#tab, expression: fetchFile.toString(), arg: { url }, timeout: 10000,
    }, 12000);
    const data = reply.structuredContent?.value;
    if (typeof data !== "string" || Buffer.from(data, "base64").toString("base64") !== data ||
        Buffer.byteLength(data, "base64") > 32768) throw new Error("Download failed");
    return data;
  }

  async capture() {
    const before = await this.#current();
    const result = await this.#relay.call("snapshot", { tab: this.#tab, mode: "aria", depth: 16, timeout: 5000 });
    const { url, title } = await this.#current();
    if (before.url !== url) throw new Error("Page changed");
    const text = result.content.find(part => part.type === "text")?.text;
    if (text === undefined) throw new Error("Snapshot failed");
    return { tree: ariaTree(text), title, truncated: text.includes("- ... truncated:") };
  }

  async navigate(url: string) {
    if (url !== "back" && !this.#sites.has(new URL(url).origin)) throw new Error("Outside profile");
    const target = url === "back" ? { action: "back" } : { url };
    const reply = await this.#relay.call("navigate", {
      tab: this.#tab, ...target, waitUntil: "domcontentloaded", timeout: 15000,
    }, 19000);
    if (reply.structuredContent?.url) this.#update(reply.structuredContent.url);
    else await this.#current();
    this.notice = "";
    this.httpStatus = undefined;
    this.challenge = undefined;
    if (reply.structuredContent) this.#outcome(reply.structuredContent);
  }

  diagnostics() { return this.#relay.diagnostics(); }

  async signIn(status: LoginStatus, resolve: ResolveLogin, owner: { profile: string; identity: string }, signal: AbortSignal) {
    const url = this.#url;
    if ((await this.#current()).url !== url || this.challenge?.status === "blocked") return;
    const next = await submitLogin(this.#relay, this.#tab, url, resolve, owner, signal, status);
    if (!next) return;
    signal.throwIfAborted();
    await this.navigate(next.href);
    return next.pathname;
  }

  async act(step: Step, ref: string) {
    const previous = this.#url;
    await this.#current();
    if (this.#url !== previous) throw new Error("Page changed");
    const input = step.action === "upload" ? { files: [{ name: step.name, data: step.data }] }
      : step.action === "select" ? { values: step.value, by: "value" }
      : step.action === "press" ? { key: step.key }
      : step.action === "fill" ? { value: step.value } : {};
    const { structuredContent: result } = await this.#relay.call(step.action, { tab: this.#tab, ref, timeout: 3000, ...input });
    if (result) this.#update(result.url ?? this.#url, result.navigated);
    if (result) this.#outcome(result);
  }

  async wait({ text, exact = true, state, timeoutMs = 5000 }: Wait) {
    const condition = state === "hidden" ? { textGone: text } : { text };
    await this.#relay.call("wait_for", { tab: this.#tab, ...condition, exact, timeout: timeoutMs }, timeoutMs + 2500);
  }

  async frame() {
    await this.#current();
    const result = await this.#relay.call("screenshot", { tab: this.#tab, format: "jpeg", quality: 72 });
    const picture = result.content.find(c => c.type === "image" && c.mimeType === "image/jpeg");
    if (!picture?.data) throw new Error("Frame unavailable");
    await this.#current();
    return Buffer.from(picture.data, "base64");
  }

  async input(event: Input) {
    await this.#current();
    const tab = this.#tab;
    switch (event.type) {
      case "click": await this.#relay.call("click", { tab, x: event.x, y: event.y }); break;
      case "scroll": await this.#relay.call("scroll", { tab, deltaY: event.dy }); break;
      case "key": await this.#relay.call("press", { tab, key: event.value }); break;
      case "text": await this.#relay.call("type", { tab, text: event.value }); break;
    }
    await this.#current();
  }
}

async function fetchFile(_: unknown, { url }: { url: string }) {
  if (location.origin !== new URL(url).origin || window !== top) return;
  const response = await fetch(url, { mode: "same-origin", redirect: "error", signal: AbortSignal.timeout(8000) });
  const reader = response.body?.getReader();
  if (!response.ok || !reader) return;
  let result = "";
  for (;;) {
    const { value, done } = await reader.read();
    if (done) return btoa(result);
    if (result.length + value.length > 32768) {
      await reader.cancel();
      return;
    }
    result += String.fromCharCode(...value);
  }
}
