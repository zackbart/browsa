import { submitLogin } from "./signin.ts";
import type { ResolveLogin } from "./credentials.ts";
import { ariaTree } from "./aria.ts";
import type { Relay } from "./relay.ts";
import type { Input } from "./profile.ts";
import type { Step, Wait } from "./tab.ts";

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
      url, allowedOrigins: [...sites], waitUntil: "domcontentloaded", timeout: 20000, keepOpen: true,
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

  async signIn(resolve: ResolveLogin, owner: { profile: string; identity: string }, signal: AbortSignal) {
    const url = this.#url;
    if ((await this.#current()).url !== url || this.challenge?.status === "blocked") return;
    const next = await submitLogin(this.#relay, this.#tab, url, resolve, owner, signal);
    if (!next) return;
    signal.throwIfAborted();
    await this.navigate(next.href);
    return next.pathname;
  }

  async act(step: Step, ref: string) {
    const previous = this.#url;
    await this.#current();
    if (this.#url !== previous) throw new Error("Page changed");
    const input = step.action === "select" ? { values: step.value, by: "value" }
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
