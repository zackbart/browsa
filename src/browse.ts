import { setTimeout as delay } from "node:timers/promises";
import { ariaTree } from "./aria.ts";
import type { ResolveSecret, SecretField } from "./credentials.ts";
import { listDownloads, readDownloadChunk, resolveStagedUpload, snapshotDownloads, waitForNewDownload } from "./files.ts";
import { allowedUrl, resolveTargetUrl } from "./network.ts";
import type { Input } from "./profile.ts";
import { type NativeDialog, type Relay, type RelayTab, VIEWPORT } from "./relay.ts";
import { type Readiness, pageReadiness } from "./ready.ts";
import { hasVisibleSecretInput, inspectSecretField, performSecretFill, type SecretCheck, type SecretInput } from "./secret.ts";
import { type FrameScan, Picture, scanFrame, ScreenshotRefused } from "./screenshot.ts";
import type { Step, TabCommand, Wait } from "./tab.ts";

export class PreInputError extends Error {}
export class TabClosedError extends Error {}
export class DialogOpenError extends Error {}

function readSelectedText() {
  let active: Element | null = document.activeElement;
  while (active?.shadowRoot?.activeElement) active = active.shadowRoot.activeElement;
  if (active instanceof HTMLInputElement || active instanceof HTMLTextAreaElement) {
    if (active instanceof HTMLInputElement && active.type.toLowerCase() === "password") return "";
    const start = active.selectionStart;
    const end = active.selectionEnd;
    if (start !== null && end !== null && end > start) return active.value.slice(start, end);
  }
  return window.getSelection()?.toString() ?? "";
}

type CdpKey = {
  key: string;
  code: string;
  keyCode: number;
  modifiers?: number;
  text?: string;
  commands?: string[];
};

const cdpKeys: Record<string, CdpKey> = {
  Backspace: { key: "Backspace", code: "Backspace", keyCode: 8 },
  Delete: { key: "Delete", code: "Delete", keyCode: 46 },
  Tab: { key: "Tab", code: "Tab", keyCode: 9 },
  "Shift+Tab": { key: "Tab", code: "Tab", keyCode: 9, modifiers: 8 },
  Enter: { key: "Enter", code: "Enter", keyCode: 13, text: "\r" },
  Escape: { key: "Escape", code: "Escape", keyCode: 27 },
  ArrowLeft: { key: "ArrowLeft", code: "ArrowLeft", keyCode: 37 },
  ArrowUp: { key: "ArrowUp", code: "ArrowUp", keyCode: 38 },
  ArrowRight: { key: "ArrowRight", code: "ArrowRight", keyCode: 39 },
  ArrowDown: { key: "ArrowDown", code: "ArrowDown", keyCode: 40 },
  Home: { key: "Home", code: "Home", keyCode: 36 },
  End: { key: "End", code: "End", keyCode: 35 },
  PageUp: { key: "PageUp", code: "PageUp", keyCode: 33 },
  PageDown: { key: "PageDown", code: "PageDown", keyCode: 34 },
  "Control+a": { key: "a", code: "KeyA", keyCode: 65, modifiers: 2, commands: ["selectAll"] },
  "Control+c": { key: "c", code: "KeyC", keyCode: 67, modifiers: 2, commands: ["copy"] },
  "Control+x": { key: "x", code: "KeyX", keyCode: 88, modifiers: 2, commands: ["cut"] },
  "Control+z": { key: "z", code: "KeyZ", keyCode: 90, modifiers: 2, commands: ["undo"] },
  "Control+Shift+z": { key: "Z", code: "KeyZ", keyCode: 90, modifiers: 10, commands: ["redo"] },
};

function mouseButtons(button: "left" | "middle" | "right" | undefined) {
  return button === "right" ? 2 : button === "middle" ? 4 : 1;
}

const POPUP_TRIGGER_MS = 30_000;
const POPUP_OPENING_MS = 2500;
const MAX_FRAMES = 40;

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
  #openers = new Map<number, number>();
  #trigger: { tab: number; at: number } | undefined;
  #popups: number[] = [];
  #openingAnnounced = new Set<number>();
  #tabNews: string[] = [];
  #moved = false;
  #paused = false;
  #buttons = 0;
  returned = false;
  #listing = 0;
  #listed = 0;
  onNavigation = () => {};
  notice = "";
  httpStatus: number | undefined;
  challenge: { status: string; recommendation: string } | undefined;

  #outcome(result: { status?: number; challenge?: { status: string; recommendation: string }; dialog?: NativeDialog | null }) {
    if (result.dialog) this.#paused = true;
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
    if (!page.#paused) await page.#size(signal);
    return page;
  }

  async #size(signal?: AbortSignal) {
    await this.#relay.call("emulate", { tab: this.#tab, viewport: VIEWPORT }, 10000, signal);
  }

  get paused() { return this.#paused; }

  async dialog(signal?: AbortSignal): Promise<NativeDialog | undefined> {
    const reply = await this.#relay.call("dialog", { tab: this.#tab, action: "status" }, 3000, signal);
    const dialog = reply.structuredContent?.dialog ?? undefined;
    this.#paused = dialog !== undefined;
    return dialog;
  }

  async answerDialog(observed: NativeDialog, action: "accept" | "dismiss", signal?: AbortSignal) {
    const tab = await this.#unchanged(signal);
    const open = await this.dialog(signal);
    if (!open || open.type !== observed.type || open.message !== observed.message || open.url !== observed.url) {
      throw new PreInputError("The observed dialog is no longer open. Observe again.");
    }
    if (open.type === "prompt" && action === "accept") {
      throw new PreInputError("Text prompts can only be dismissed.");
    }
    signal?.throwIfAborted();
    this.#trigger = { tab, at: Date.now() };
    const { structuredContent: result } = await this.#relay.call("dialog", { tab, action }, 10000, signal);
    this.#paused = false;
    if (!result) return;
    this.#update(result.url ?? this.#url, result.navigated);
    this.#outcome(result);
    if (!this.#paused) await this.#size(signal).catch(() => {});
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

  #switch(tab: number, url: string) {
    this.#tab = tab;
    this.#trigger = undefined;
    this.#popups = [];
    this.#moved = true;
    this.#paused = false;
    this.returned = false;
    this.#update(url, true);
  }

  #track(tabs: RelayTab[]) {
    const open = new Set(tabs.map(item => item.tab));
    for (const tab of this.#popups.filter(item => !open.has(item))) {
      this.#tabNews.push(`Popup ${tab} opened and closed.`);
    }
    this.#popups = this.#popups.filter(tab => open.has(tab));
    const trigger = this.#trigger;
    const recent = trigger?.tab === this.#tab && Date.now() - trigger.at < POPUP_TRIGGER_MS;
    for (const item of tabs) {
      if (item.opener !== undefined) this.#openers.set(item.tab, item.opener);
      if (item.tab === this.#tab || this.#knownTabs.has(item.tab)) continue;
      if (recent && item.opener === this.#tab) this.#popups.push(item.tab);
      else if (allowedUrl(item.url, this.#sites)) this.#tabNews.push(`New tab ${item.tab} opened. Use tab: ${item.tab} to switch.`);
      else continue;
      this.#knownTabs.add(item.tab);
    }
  }

  #openOpener(tabs: RelayTab[]) {
    let tab = this.#openers.get(this.#tab);
    while (tab !== undefined) {
      const opener = tabs.find(item => item.tab === tab);
      if (opener) return opener;
      tab = this.#openers.get(tab);
    }
    return;
  }

  async #refresh(signal?: AbortSignal): Promise<{ tabs: RelayTab[]; current: RelayTab }> {
    const turn = ++this.#listing;
    const tab = this.#tab;
    const reply = await this.#relay.call("tabs", { action: "list" }, 10000, signal);
    if (turn < this.#listed || tab !== this.#tab) return this.#refresh(signal);
    this.#listed = turn;
    const tabs = reply.structuredContent?.tabs ?? [];
    this.#track(tabs);
    const current = tabs.find(item => item.tab === this.#tab);
    if (current) return { tabs, current };
    const opener = this.#openOpener(tabs);
    if (!opener) throw new TabClosedError('The current tab closed and has no open opener. Use tab: "list" to choose another.');
    this.#tabNews.push(`Popup ${this.#tab} closed. Returned to its opener, tab ${opener.tab}, which may still be updating.`);
    this.#switch(opener.tab, opener.url);
    this.returned = true;
    return { tabs, current: opener };
  }

  async #current(signal?: AbortSignal) {
    const { current } = await this.#refresh(signal);
    this.#update(current.url);
    return current;
  }

  async #unchanged(signal?: AbortSignal) {
    const tab = this.#tab;
    const url = this.#url;
    await this.#current(signal).catch(error => {
      if (signal?.aborted) throw error;
      throw new PreInputError("The current tab is unavailable. List tabs before continuing.");
    });
    if (this.#tab !== tab) throw new PreInputError("The popup closed before input. Observe its opener again.");
    if (this.#url !== url) throw new PreInputError("Page changed before input. Observe again.");
    return tab;
  }

  async #beforeInput(signal?: AbortSignal) {
    const tab = await this.#unchanged(signal);
    if (this.#popups.some(item => !this.#openingAnnounced.has(item))) {
      throw new PreInputError("A popup opened before input. Observe again.");
    }
    await this.#refuseWhilePaused(signal);
    return tab;
  }

  async #refuseWhilePaused(signal?: AbortSignal) {
    const open = await this.dialog(signal).catch(error => {
      if (signal?.aborted) throw error;
      throw new PreInputError("The current tab is unavailable. Observe again.");
    });
    if (open) throw new PreInputError("A dialog is open. Nothing was sent. Answer it with the returned revision.");
  }

  get interrupted() {
    return Boolean(this.notice || this.#moved || this.#paused || this.#popups.some(item => !this.#openingAnnounced.has(item)));
  }

  get news() {
    return this.#tabNews.join(" ");
  }

  clearNews() {
    this.#tabNews = [];
    this.#moved = false;
  }

  async follow(signal?: AbortSignal) {
    const deadline = Date.now() + POPUP_OPENING_MS;
    while (true) {
      const { tabs } = await this.#refresh(signal);
      const popups = tabs.filter(item => this.#popups.includes(item.tab));
      const ready = popups.filter(item => allowedUrl(item.url, this.#sites));
      const opening = popups.filter(item => !ready.includes(item) && !this.#openingAnnounced.has(item.tab));
      if (opening.length && Date.now() < deadline) {
        await delay(100, undefined, signal ? { signal } : {});
        continue;
      }
      for (const { tab } of opening) {
        this.#openingAnnounced.add(tab);
        this.#tabNews.push(`Popup ${tab} is still blank or outside trusted sites. Observe again to follow it once it loads.`);
      }
      const [popup] = ready;
      if (!popup) return;
      if (ready.length > 1) {
        this.#tabNews.push(`${ready.length} popups opened (${ready.map(item => item.tab).join(", ")}). Choose one with tab: <id>.`);
        this.#popups = this.#popups.filter(tab => !ready.some(item => item.tab === tab));
        return;
      }
      this.#tabNews.push(`Popup opened. Now on tab ${popup.tab}, opened from tab ${this.#tab}.`);
      this.#switch(popup.tab, popup.url);
      return;
    }
  }

  async readiness(afterInput: boolean, signal?: AbortSignal): Promise<Readiness> {
    const reply = await this.#relay.call("eval", {
      tab: this.#tab,
      expression: `({ readiness: (${pageReadiness.toString()})(${afterInput}), status: performance.getEntriesByType("navigation")[0]?.responseStatus })`,
      timeout: 2000,
    }, 3000, signal);
    const value = reply.structuredContent?.value as { readiness?: Readiness; status?: number } | undefined;
    if (value?.status && value.status !== this.httpStatus) {
      if (this.httpStatus && this.httpStatus >= 400 && !this.challenge) this.notice = "";
      this.#outcome({ status: value.status, ...(this.challenge ? { challenge: this.challenge } : {}) });
    }
    return value?.readiness;
  }

  async #tabs(signal?: AbortSignal) {
    const result = await this.#relay.call("tabs", { action: "list", group: "browsa" }, 10000, signal);
    return (result.structuredContent?.tabs ?? []).filter(item => Boolean(allowedUrl(item.url, this.#sites)));
  }

  async tabs(command: TabCommand, origin: string, signal?: AbortSignal) {
    const previous = this.#tab;
    const lost = await this.#refresh(signal).then(() => false, error => {
      if (signal?.aborted) throw error;
      return true;
    });
    let tabs = await this.#tabs(signal);
    if (command !== "list") {
      if (typeof command === "object") {
        const base = origin || (URL.canParse(this.#url) ? new URL(this.#url).origin : undefined);
        const url = resolveTargetUrl(command.open, base, this.#sites);
        if (!url || tabs.length >= 12) throw new PreInputError("Tab refused");
        const page = await BrowsePage.open(this.#relay, url.href, this.#sites, signal);
        this.#knownTabs.add(page.#tab);
        this.#switch(page.#tab, page.url());
        this.httpStatus = page.httpStatus;
        this.challenge = page.challenge;
        this.notice = page.notice;
      } else {
        if (command === "close" && (lost || this.#tab !== previous)) {
          throw new PreInputError("The current tab already closed.");
        }
        const selected = command === "close"
          ? this.#openOpener(tabs) ?? tabs.find(t => t.tab !== this.#tab)
          : tabs.find(t => t.tab === command);
        if (!selected) throw new PreInputError("No matching tab");
        if (command === "close") {
          this.#knownTabs.delete(this.#tab);
          await this.#relay.call("tabs", { action: "close", tab: this.#tab }, 10000, signal);
        }
        this.#switch(selected.tab, selected.url);
      }
      tabs = await this.#tabs(signal);
    }
    return tabs.map(t => {
      const url = new URL(t.url);
      const title = safeTabTitle(t.title);
      return {
        id: t.tab,
        url: (url.origin + url.pathname).slice(0, 500),
        ...(title ? { title } : {}),
        ...(t.opener === undefined ? {} : { opener: t.opener }),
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
    const tab = await this.#beforeInput(signal);
    const before = await snapshotDownloads(this.#relay.downloads);
    const { structuredContent: result } = await this.#relay.call("click", { tab, ref, timeout: 3000 }, 10000, signal);
    if (result?.dialog) {
      this.#paused = true;
      return;
    }
    return waitForNewDownload(this.#relay.downloads, before, signal);
  }

  async capture(signal?: AbortSignal) {
    const before = await this.#current(signal);
    const result = await this.#relay.call("snapshot", { tab: this.#tab, mode: "aria", depth: 16, timeout: 5000 }, 10000, signal);
    const { tab, url, title } = await this.#current(signal);
    if (before.tab !== tab || before.url !== url) throw new Error("Page changed");
    const text = result.content.find(part => part.type === "text")?.text;
    if (text === undefined) throw new Error("Snapshot failed");
    return { tree: ariaTree(text), title, truncated: text.includes("- ... truncated:") };
  }

  async navigate(url: string, signal?: AbortSignal) {
    if (url !== "back" && !allowedUrl(url, this.#sites)) throw new Error("Outside profile");
    const tab = this.#tab;
    const lost = await this.#refresh(signal).then(() => false, error => {
      if (signal?.aborted) throw error;
      return true;
    });
    if (lost || this.#tab !== tab) throw new PreInputError("The current tab closed before navigation. Observe again.");
    await this.#refuseWhilePaused(signal);
    const target = url === "back" ? { action: "back" } : { url };
    const reply = await this.#relay.call("navigate", {
      tab, ...target, waitUntil: "domcontentloaded", timeout: 15000,
    }, 19000, signal);
    this.#trigger = undefined;
    if (reply.structuredContent?.url) this.#update(reply.structuredContent.url);
    else await this.#current(signal);
    this.notice = "";
    this.httpStatus = undefined;
    this.challenge = undefined;
    if (reply.structuredContent) this.#outcome(reply.structuredContent);
  }

  diagnostics() { return this.#relay.diagnostics(); }

  async listLogins(owner: { identity: string; profile: string }, resolve: ResolveSecret, signal: AbortSignal) {
    if (!resolve.list) return;
    const tab = await this.#beforeInput(signal);
    const url = allowedUrl(this.#url, this.#sites);
    if (url?.protocol !== "https:") return;
    const logins = await resolve.list({ ...owner, origin: url.origin }, signal);
    signal.throwIfAborted();
    if (tab === await this.#beforeInput(signal) && new URL(this.#url).origin === url.origin) return logins;
  }

  async fillSecret(
    targetRef: string,
    input: SecretInput,
    owner: { identity: string; profile: string },
    resolve: ResolveSecret,
    signal: AbortSignal,
    onBeforeFill?: (secret: string, url: string) => void,
  ) {
    const tab = await this.#beforeInput(signal).catch(error => {
      if (error instanceof PreInputError) return;
      throw error;
    });
    if (tab === undefined) return { ok: false as const, reason: "page_changed" };
    return performSecretFill({
      sites: this.#sites,
      currentUrl: async () => {
        const current = await this.#current(signal);
        if (current.tab !== tab) throw new Error("Tab closed");
        return current.url;
      },
      inspect: async (ref, expectedOrigin, field: SecretField) => {
        const reply = await this.#relay.call("eval", {
          tab,
          ref,
          expression: inspectSecretField.toString(),
          arg: { expectedOrigin, field },
          timeout: 4000,
        }, 6000, signal);
        const value = reply.structuredContent?.value;
        if (value && typeof value === "object" && "ok" in value) return value as SecretCheck;
        return { ok: false, reason: "wrong_field_type" };
      },
      fill: async (ref, value) => {
        const { structuredContent: result } = await this.#relay.call("fill", {
          tab, ref, value, timeout: 3000,
        }, 10000, signal);
        if (result) this.#update(result.url ?? this.#url, result.navigated);
        if (result) this.#outcome(result);
      },
    }, targetRef, input, owner, resolve, signal, onBeforeFill);
  }

  async hasVisibleSecret() {
    await this.#current();
    const reply = await this.#relay.call("eval", {
      tab: this.#tab,
      expression: `(${hasVisibleSecretInput.toString()})()`,
      timeout: 3000,
    }, 4000);
    return reply.structuredContent?.value !== false;
  }

  async act(step: Step, ref?: string, signal?: AbortSignal) {
    const tab = await this.#beforeInput(signal);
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
    if (step.action !== "scroll") this.#trigger = { tab, at: Date.now() };
    const { structuredContent: result } = await this.#relay.call(step.action, {
      tab, ...(ref ? { ref } : {}), timeout: 5000, ...input,
    }, 16000, signal);
    if (result?.pending) {
      await this.#relay.call("wait_for", { tab, load: "domcontentloaded", timeout: 8000 }, 10000, signal).catch(() => {});
      await this.#current(signal);
    } else if (result) {
      this.#update(result.url ?? this.#url, result.navigated);
    }
    if (result) this.#outcome(result);
    if (result?.newTabs?.length) await this.#current(signal);
  }

  async wait({ text, exact = true, state, timeoutMs = 5000 }: Wait, signal?: AbortSignal) {
    const condition = state === "hidden" ? { textGone: text } : { text };
    const deadline = Date.now() + timeoutMs;
    while (true) {
      await this.follow(signal);
      const timeout = Math.min(1000, Math.max(100, deadline - Date.now()));
      try {
        await this.#relay.call("wait_for", { tab: this.#tab, ...condition, exact, timeout }, timeout + 2500, signal);
        return;
      } catch (error) {
        if (signal?.aborted || Date.now() >= deadline || await this.dialog(signal).catch(() => undefined)) throw error;
        await delay(100, undefined, signal ? { signal } : {});
      }
    }
  }

  async #scan(prefix: string, budget: { left: number }, signal?: AbortSignal): Promise<FrameScan[]> {
    if (--budget.left < 0) throw new ScreenshotRefused("Screenshot refused. This page has too many frames to check for secrets.");
    const reply = await this.#relay.call("eval", {
      tab: this.#tab, selector: `${prefix}:root`, expression: scanFrame.toString(), timeout: 3000,
    }, 4000, signal);
    const scan = reply.structuredContent?.value as FrameScan | undefined;
    if (!scan) throw new Error("Page could not be checked");
    const children = await Promise.all(Array.from({ length: scan.frames }, async (_, index) => {
      const frame = `${prefix}iframe >> nth=${index}`;
      try {
        return await this.#scan(`${frame} >> frame >> `, budget, signal);
      } catch (error) {
        if (signal?.aborted || error instanceof ScreenshotRefused) throw error;
        const shown = await this.#relay.call("eval", {
          tab: this.#tab, selector: frame, timeout: 2000,
          expression: "element => element.checkVisibility() && element.offsetWidth > 1 && element.offsetHeight > 1",
        }, 3000, signal);
        if (shown.structuredContent?.value !== false) throw new ScreenshotRefused("Screenshot refused. A frame could not be checked for secrets.");
        return [];
      }
    }));
    return [scan, ...children.flat()];
  }

  async scan(signal?: AbortSignal) {
    await this.#current(signal);
    if (await this.dialog(signal)) throw new ScreenshotRefused("Screenshot refused. A dialog is open. Observe and answer it first.");
    const scans = await this.#scan("", { left: MAX_FRAMES }, signal).catch(async error => {
      await this.#current(signal);
      throw error;
    });
    await this.#current(signal);
    return scans;
  }

  async screenshot(signal?: AbortSignal) {
    const result = await this.#relay.call("screenshot", { tab: this.#tab, format: "jpeg", quality: 72 }, 10000, signal);
    const image = result.content.find(part => part.type === "image" && part.mimeType === "image/jpeg");
    if (!image?.data) throw new Error("Screenshot failed");
    return new Picture(image.data);
  }

  resetButtons() {
    this.#buttons = 0;
  }

  get tabId() {
    return this.#tab;
  }

  async syncCurrent() {
    await this.#current();
    return this.#tab;
  }

  async bringToFront() {
    await this.#relay.cdp(this.#tab, "Page.bringToFront", {}, 3000).catch(() => {});
  }

  async startScreencast(onFrame: (frame: Buffer) => void) {
    const tab = this.#tab;
    await this.#relay.cdp(tab, "Page.bringToFront", {}, 3000).catch(() => {});
    const stop = await this.#relay.startScreencast(tab, onFrame);
    return { tab, stop };
  }

  async #captureJpeg() {
    const result = await this.#relay.call("screenshot", { tab: this.#tab, format: "jpeg", quality: 72 });
    const picture = result.content.find(c => c.type === "image" && c.mimeType === "image/jpeg");
    if (!picture?.data) throw new Error("Frame unavailable");
    return Buffer.from(picture.data, "base64");
  }

  async frame(fast = false) {
    if (fast) {
      if (this.#paused) throw new DialogOpenError("Dialog open");
      return this.#captureJpeg();
    }
    await this.#current();
    if (await this.dialog()) throw new DialogOpenError("Dialog open");
    const frame = await this.#captureJpeg();
    await this.#current();
    return frame;
  }

  async #readSelection(tab: number) {
    const reply = await this.#relay.cdp(tab, "Runtime.evaluate", {
      expression: `(${readSelectedText.toString()})()`,
      returnByValue: true,
    }, 2000).catch(() => undefined) as { result?: { value?: unknown } } | undefined;
    const value = reply?.result?.value;
    return typeof value === "string" && value ? value : undefined;
  }

  async #dispatchKey(tab: number, value: string) {
    const spec = cdpKeys[value];
    if (!spec) {
      await this.#relay.call("press", { tab, key: value });
      return;
    }
    const base = {
      key: spec.key,
      code: spec.code,
      windowsVirtualKeyCode: spec.keyCode,
      nativeVirtualKeyCode: spec.keyCode,
      modifiers: spec.modifiers ?? 0,
    };
    await this.#relay.cdp(tab, "Input.dispatchKeyEvent", {
      ...base,
      type: spec.text ? "keyDown" : "rawKeyDown",
      ...(spec.text ? { text: spec.text, unmodifiedText: spec.text } : {}),
      ...(spec.commands ? { commands: spec.commands } : {}),
    });
    await this.#relay.cdp(tab, "Input.dispatchKeyEvent", { ...base, type: "keyUp" });
  }

  async input(event: Input): Promise<{ clipboard?: string } | undefined> {
    const tab = this.#tab;
    let clipboard: string | undefined;
    if (event.type === "key" && (event.value === "Control+c" || event.value === "Control+x")) {
      clipboard = await this.#readSelection(tab);
    }
    switch (event.type) {
      case "move":
        await this.#relay.cdp(tab, "Input.dispatchMouseEvent", {
          type: "mouseMoved", x: event.x, y: event.y, buttons: this.#buttons,
        });
        break;
      case "down": {
        const button = event.button ?? "left";
        const prevButtons = this.#buttons;
        this.#buttons |= mouseButtons(button);
        await this.#relay.cdp(tab, "Input.dispatchMouseEvent", {
          type: "mouseMoved", x: event.x, y: event.y, buttons: prevButtons,
        });
        await this.#relay.cdp(tab, "Input.dispatchMouseEvent", {
          type: "mousePressed", x: event.x, y: event.y, button, clickCount: event.clickCount ?? 1, buttons: this.#buttons,
        });
        break;
      }
      case "up": {
        const button = event.button ?? "left";
        this.#buttons &= ~mouseButtons(button);
        await this.#relay.cdp(tab, "Input.dispatchMouseEvent", {
          type: "mouseReleased", x: event.x, y: event.y, button, clickCount: event.clickCount ?? 1, buttons: this.#buttons,
        });
        break;
      }
      case "click": {
        const button = event.button ?? "left";
        const clickCount = event.clickCount ?? 1;
        await this.#relay.cdp(tab, "Input.dispatchMouseEvent", { type: "mouseMoved", x: event.x, y: event.y });
        await this.#relay.cdp(tab, "Input.dispatchMouseEvent", {
          type: "mousePressed", x: event.x, y: event.y, button, clickCount, buttons: mouseButtons(button),
        });
        await this.#relay.cdp(tab, "Input.dispatchMouseEvent", {
          type: "mouseReleased", x: event.x, y: event.y, button, clickCount, buttons: 0,
        });
        break;
      }
      case "scroll":
        await this.#relay.cdp(tab, "Input.dispatchMouseEvent", {
          type: "mouseWheel", x: event.x, y: event.y, deltaX: event.dx ?? 0, deltaY: event.dy,
        });
        break;
      case "key":
        await this.#dispatchKey(tab, event.value);
        break;
      case "text":
        await this.#relay.cdp(tab, "Input.insertText", { text: event.value });
        break;
    }
    return clipboard ? { clipboard } : undefined;
  }
}
