import { ariaTree } from "./aria.ts";
import type { ResolveSecret, SecretField } from "./credentials.ts";
import { listDownloads, readDownloadChunk, resolveStagedUpload, snapshotDownloads, waitForNewDownload } from "./files.ts";
import { allowedUrl, resolveTargetUrl } from "./network.ts";
import type { Input } from "./profile.ts";
import type { Relay } from "./relay.ts";
import { hasVisibleSecretInput, inspectSecretField, performSecretFill, type SecretCheck, type SecretInput } from "./secret.ts";
import type { Step, TabCommand, Wait } from "./tab.ts";

export class PreInputError extends Error {}

function safeTabTitle(raw: string | undefined) {
  if (!raw) return;
  let clean = raw.replace(/\s+/g, " ").trim();
  if (!clean) return;
  if (/^https?:\/\//i.test(clean) && URL.canParse(clean)) {
    const parsed = new URL(clean);
    clean = `${parsed.origin}${parsed.pathname}`;
  }
  return clean.length > 120 ? clean.slice(0, 119) + "…" : clean;
}

export class BrowsePage {
  #relay: Relay;
  #tab: number;
  #url: string;
  #sites: ReadonlySet<string> | undefined;
  #knownTabs: Set<number>;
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

  private constructor(relay: Relay, tab: number, url: string, sites?: ReadonlySet<string>) {
    this.#relay = relay;
    this.#tab = tab;
    this.#url = url;
    this.#sites = sites;
    this.#knownTabs = new Set([tab]);
  }

  static async open(relay: Relay, url: string, sites?: ReadonlySet<string>, signal?: AbortSignal) {
    if (!allowedUrl(url, sites)) throw new Error("Outside profile");
    const { structuredContent: result } = await relay.call("navigate", {
      url, group: "browsa", ...(sites ? { allowedOrigins: [...sites] } : {}),
      waitUntil: "domcontentloaded", timeout: 20000, keepOpen: true,
    }, 24000, signal);
    if (!result?.tab || !result.url || !allowedUrl(result.url, sites)) throw new Error("Navigation failed");
    const page = new BrowsePage(relay, result.tab, result.url, sites);
    page.#outcome(result);
    await relay.call("emulate", { tab: result.tab, viewport: { width: 1280, height: 720 } }, 10000, signal);
    return page;
  }

  url() { return this.#url; }
  isClosed() { return this.#relay.isClosed(); }
  downloadsDir() { return this.#relay.downloads; }
  uploadsDir() { return this.#relay.uploads; }

  #update(url: string, navigated = false) {
    if (navigated || url !== this.#url) {
      this.#url = url;
      this.notice = "";
      this.httpStatus = undefined;
      this.challenge = undefined;
      this.onNavigation();
    }
    if (!allowedUrl(url, this.#sites)) throw new Error("Blocked page");
  }

  async #current(signal?: AbortSignal) {
    const reply = await this.#relay.call("tabs", { action: "list" }, 10000, signal);
    const allTabs = reply.structuredContent?.tabs ?? [];
    const current = allTabs.find(t => t.tab === this.#tab);
    if (!current) throw new Error("Missing browser tab");
    this.#update(current.url);
    const opened: number[] = [];
    for (const item of allTabs) {
      if (item.tab === this.#tab || this.#knownTabs.has(item.tab)) continue;
      if (!allowedUrl(item.url, this.#sites)) continue;
      this.#knownTabs.add(item.tab);
      opened.push(item.tab);
    }
    if (opened.length && !this.notice) {
      this.notice = opened.length === 1
        ? `New tab opened (id ${opened[0]}). Use tab: "list" or tab: ${opened[0]} to switch.`
        : `${opened.length} new tabs opened. Use tab: "list" to inspect or switch.`;
    }
    return current;
  }

  async #tabs(signal?: AbortSignal) {
    const result = await this.#relay.call("tabs", { action: "list", group: "browsa" }, 10000, signal);
    return (result.structuredContent?.tabs ?? []).filter(item => Boolean(allowedUrl(item.url, this.#sites)));
  }

  async tabs(command: TabCommand, origin: string, signal?: AbortSignal) {
    let tabs = await this.#tabs(signal);
    if (command !== "list") {
      if (typeof command === "object") {
        const base = origin || (URL.canParse(this.#url) ? new URL(this.#url).origin : undefined);
        const url = resolveTargetUrl(command.open, base, this.#sites);
        if (!url || tabs.length >= 12) throw new PreInputError("Tab refused");
        const page = await BrowsePage.open(this.#relay, url.href, this.#sites, signal);
        this.#tab = page.#tab;
        this.#knownTabs.add(page.#tab);
        this.#update(page.url(), true);
        this.httpStatus = page.httpStatus;
        this.challenge = page.challenge;
        this.notice = page.notice;
      } else {
        const selected = tabs.find(t => command === "close" ? t.tab !== this.#tab : t.tab === command);
        if (!selected) throw new PreInputError("No matching tab");
        if (command === "close") {
          this.#knownTabs.delete(this.#tab);
          await this.#relay.call("tabs", { action: "close", tab: this.#tab }, 10000, signal);
        }
        this.#tab = selected.tab;
        this.#update(selected.url, true);
      }
      tabs = await this.#tabs(signal);
    }
    for (const t of tabs) this.#knownTabs.add(t.tab);
    return tabs.map(t => {
      const url = new URL(t.url);
      const title = safeTabTitle(t.title);
      return {
        id: t.tab,
        url: (url.origin + url.pathname).slice(0, 500),
        ...(title ? { title } : {}),
        current: t.tab === this.#tab,
      };
    });
  }

  listDownloads() {
    return listDownloads(this.#relay.downloads);
  }

  readDownload(name: string, offset = 0) {
    return readDownloadChunk(this.#relay.downloads, name, offset);
  }

  async clickDownload(ref: string, signal: AbortSignal) {
    const previous = this.#url;
    await this.#current(signal);
    if (this.#url !== previous) throw new PreInputError("Page changed before input. Observe again.");
    const before = await snapshotDownloads(this.#relay.downloads);
    await this.#relay.call("click", { tab: this.#tab, ref, timeout: 3000 }, 10000, signal);
    return waitForNewDownload(this.#relay.downloads, before, signal);
  }

  async capture(signal?: AbortSignal) {
    const before = await this.#current(signal);
    const result = await this.#relay.call("snapshot", { tab: this.#tab, mode: "aria", depth: 16, timeout: 5000 }, 10000, signal);
    const { url, title } = await this.#current(signal);
    if (before.url !== url) throw new Error("Page changed");
    const text = result.content.find(part => part.type === "text")?.text;
    if (text === undefined) throw new Error("Snapshot failed");
    return { tree: ariaTree(text), title, truncated: text.includes("- ... truncated:") };
  }

  async navigate(url: string, signal?: AbortSignal) {
    if (url !== "back" && !allowedUrl(url, this.#sites)) throw new Error("Outside profile");
    const target = url === "back" ? { action: "back" } : { url };
    const reply = await this.#relay.call("navigate", {
      tab: this.#tab, ...target, waitUntil: "domcontentloaded", timeout: 15000,
    }, 19000, signal);
    if (reply.structuredContent?.url) this.#update(reply.structuredContent.url);
    else await this.#current(signal);
    this.notice = "";
    this.httpStatus = undefined;
    this.challenge = undefined;
    if (reply.structuredContent) this.#outcome(reply.structuredContent);
  }

  diagnostics() { return this.#relay.diagnostics(); }

  async fillSecret(
    targetRef: string,
    input: SecretInput,
    owner: { identity: string; profile: string },
    resolve: ResolveSecret,
    signal: AbortSignal,
    onBeforeFill?: (secret: string, url: string) => void,
  ) {
    const previous = this.#url;
    await this.#current(signal);
    if (this.#url !== previous) return { ok: false as const, reason: "page_changed" };
    return performSecretFill({
      allowLoopback: false,
      sites: this.#sites,
      currentUrl: async () => (await this.#current(signal)).url,
      inspect: async (ref, expectedOrigin, field: SecretField, allowLoopback) => {
        const reply = await this.#relay.call("eval", {
          tab: this.#tab,
          ref,
          expression: inspectSecretField.toString(),
          arg: { expectedOrigin, field, allowLoopback },
          timeout: 4000,
        }, 6000, signal);
        const value = reply.structuredContent?.value;
        if (value && typeof value === "object" && "ok" in value) return value as SecretCheck;
        return { ok: false, reason: "wrong_field_type" };
      },
      fill: async (ref, value) => {
        const { structuredContent: result } = await this.#relay.call("fill", {
          tab: this.#tab, ref, value, timeout: 3000,
        }, 10000, signal);
        if (result) this.#update(result.url ?? this.#url, result.navigated);
        if (result) this.#outcome(result);
      },
    }, targetRef, input, owner, resolve, signal, onBeforeFill);
  }

  async hasVisibleSecret() {
    const reply = await this.#relay.call("eval", {
      tab: this.#tab,
      expression: `(${hasVisibleSecretInput.toString()})()`,
      timeout: 3000,
    }, 4000);
    return reply.structuredContent?.value !== false;
  }

  async act(step: Step, ref?: string, signal?: AbortSignal) {
    const previous = this.#url;
    await this.#current(signal);
    if (this.#url !== previous) throw new PreInputError("Page changed before input. Observe again.");
    let input: Record<string, unknown>;
    if (step.action === "upload") {
      if ("file" in step) {
        const staged = await resolveStagedUpload(this.#relay.uploads, step.file);
        if (!staged) throw new PreInputError("Unknown staged file. Upload it to this session first.");
        input = { files: [staged.path] };
      } else {
        input = { files: [{ name: step.name, data: step.data }] };
      }
    } else if (step.action === "select") {
      input = { values: step.value };
    } else if (step.action === "press") {
      input = { key: step.key };
    } else if (step.action === "fill") {
      input = { value: step.value };
    } else if (step.action === "type") {
      input = { text: step.value };
    } else if (step.action === "scroll") {
      input = {
        ...(step.deltaX !== undefined ? { deltaX: step.deltaX } : {}),
        ...(step.deltaY !== undefined ? { deltaY: step.deltaY } : {}),
        ...(step.to !== undefined ? { to: step.to } : {}),
      };
    } else {
      input = {};
    }
    const { structuredContent: result } = await this.#relay.call(step.action, {
      tab: this.#tab, ...(ref ? { ref } : {}), timeout: 5000, ...input,
    }, 16000, signal);
    if (result?.pending) {
      await this.#relay.call("wait_for", { tab: this.#tab, load: "domcontentloaded", timeout: 8000 }, 10000, signal).catch(() => {});
      await this.#current(signal);
    } else if (result) {
      this.#update(result.url ?? this.#url, result.navigated);
    }
    if (result) this.#outcome(result);
  }

  async wait({ text, exact = true, state, timeoutMs = 5000 }: Wait, signal?: AbortSignal) {
    const condition = state === "hidden" ? { textGone: text } : { text };
    await this.#relay.call("wait_for", { tab: this.#tab, ...condition, exact, timeout: timeoutMs }, timeoutMs + 2500, signal);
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
