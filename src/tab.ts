import { LoginStatus } from "./signin.ts";
import type { ResolveLogin } from "./credentials.ts";
import { randomUUID } from "node:crypto";
import type { Page } from "playwright-core";
import { BrowsePage } from "./browse.ts";
import { z } from "zod";
import { type Expect, expectSpec, reusablePath, verificationError } from "./state.ts";
import { type SignalContext, View, type ViewMode } from "./view.ts";

export const viewMode = z.enum(["full", "controls", "changes"]);
export const findQuery = z.string().trim().min(1).max(200);
const ref = z.string().regex(/^\d+\.\d+$/);
const key = z.enum([
  "Enter", "Escape", "Tab", "Shift+Tab",
  "ArrowDown", "ArrowUp", "ArrowLeft", "ArrowRight",
  "Backspace", "Delete", "Home", "End", "PageDown", "PageUp", "Space",
]);
const step = z.discriminatedUnion("action", [
  z.strictObject({ action: z.literal("upload"), ref, name: z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,119}$/),
    data: z.base64().max(43692).refine(value => Buffer.byteLength(value, "base64") <= 32768) }),
  z.strictObject({ action: z.literal("fill"), ref, value: z.string().max(2048) }),
  z.strictObject({ action: z.literal("click"), ref }),
  z.strictObject({ action: z.literal("press"), ref, key }),
  z.strictObject({ action: z.literal("select"), ref, value: z.string().max(2048) }),
]);
const navigateTarget = z.union([
  z.literal("back"),
  z.string().max(2048).startsWith("/"),
]);
export const runInput = z.strictObject({
  session: z.uuid(),
  revision: z.int().positive().optional(),
  steps: z.array(step).max(8).optional(),
  navigate: navigateTarget.optional(),
  tab: z.union([z.enum(["list", "close"]), z.int().positive(), z.strictObject({ open: z.string().max(2048).startsWith("/") })]).optional(),
  download: z.string().max(2048).startsWith("/").optional(),
  signIn: z.literal(true).optional(),
  diagnose: z.literal(true).optional(),
  mode: viewMode.optional(),
  find: findQuery.optional(),
  waitFor: z.strictObject({
    text: z.string().trim().min(1).max(250),
    exact: z.boolean().optional(),
    state: z.enum(["visible", "hidden"]).optional(),
    timeoutMs: z.int().min(100).max(15000).optional(),
  }).optional(),
  expect: expectSpec.optional(),
  offset: z.int().nonnegative().optional(),
}).refine(input => [input.navigate, input.tab, input.download, input.signIn, input.steps].filter(Boolean).length <= 1 &&
  !(input.signIn && (input.navigate || input.steps || input.waitFor || input.expect)));

type Run = z.infer<typeof runInput>;
export type TabCommand = NonNullable<Run["tab"]>;
export type Step = z.infer<typeof step>;
export type Wait = NonNullable<Run["waitFor"]>;
export type ObserveCheck = {
  requestedPath?: string | undefined;
  actionError?: string | undefined;
  completed?: number | undefined;
  expect?: Expect | undefined;
};

function pageUrl(raw: string) {
  const parsed = new URL(raw);
  const clean = `${parsed.origin}${parsed.pathname}`;
  return clean.length > 500 ? clean.slice(0, 499) + "…" : clean;
}

function pageTitle(raw: string) {
  const clean = raw.replace(/\s+/g, " ").trim();
  return clean.length > 120 ? clean.slice(0, 119) + "…" : clean;
}

export class Tab {
  readonly session = randomUUID();
  readonly page: Page | BrowsePage;
  #generation = 0;
  #origin: string;
  #sites: ReadonlySet<string>;
  #view = new View();
  #notice = "";
  #loginEligible = false;
  #loginAttempted = false;
  #onPath: ((path: string) => void) | undefined;
  #lastResponse: { url: string; status: number } | undefined;

  get notice() {
    return this.page instanceof BrowsePage ? this.page.notice : this.#notice;
  }

  set notice(value: string) {
    if (this.page instanceof BrowsePage) this.page.notice = value;
    else this.#notice = value;
  }

  get trusted() {
    return this.#sites.has(new URL(this.page.url()).origin);
  }

  #httpStatus(currentUrl: string) {
    if (this.page instanceof BrowsePage) return this.page.httpStatus;
    return this.#lastResponse?.url === currentUrl ? this.#lastResponse.status : undefined;
  }

  constructor(page: Page | BrowsePage, origin: string, sites: ReadonlySet<string>, onPath?: (path: string) => void) {
    this.page = page;
    this.#origin = origin;
    this.#sites = sites;
    this.#onPath = onPath;
    if (page instanceof BrowsePage) {
      page.onNavigation = () => this.invalidate();
      return;
    }
    page.on("response", response => {
      if (response.request().isNavigationRequest() && response.frame() === page.mainFrame()) {
        this.#lastResponse = { url: pageUrl(response.url()), status: response.status() };
      }
    });
    page.on("framenavigated", frame => {
      if (frame === page.mainFrame() && this.trusted) this.notice = "";
      this.invalidate();
    });
  }

  invalidate() {
    this.#generation++;
    this.#view.reset();
    this.#loginEligible = false;
  }

  async observe(mode: ViewMode = "full", offset = 0, find?: string, signal?: AbortSignal, check?: ObserveCheck) {
    this.#view.refs.clear();
    const generation = ++this.#generation;
    if (!this.trusted) throw new Error("Outside trusted sites");
    const options = signal ? { mode: "ai" as const, signal } : { mode: "ai" as const };
    const { tree, title, truncated } = this.page instanceof BrowsePage
      ? await this.page.capture()
      : await Promise.all([this.page.ariaSnapshotJSON(options), this.page.title()])
        .then(([tree, title]) => ({ tree, title, truncated: false }));
    signal?.throwIfAborted();
    if (generation !== this.#generation || !this.trusted) {
      throw new Error("Page changed during observation.");
    }
    const meta = { url: pageUrl(this.page.url()), title: pageTitle(title) };
    const current = new URL(this.page.url());
    const signals: SignalContext = {
      requestedPath: check?.requestedPath,
      httpStatus: this.#httpStatus(meta.url),
      challenge: this.page instanceof BrowsePage ? this.page.challenge : undefined,
      truncated,
      actionError: check?.actionError,
      pathname: current.pathname,
      fullTitle: title,
      expect: check?.expect,
    };
    const rendered = this.#view.render(tree, generation, mode, offset, find, meta, signals);
    this.#loginEligible = !!rendered.outcome && !truncated && !check?.actionError &&
      (rendered.outcome.state === "signed_out" || rendered.outcome.state === "expired") &&
      (!rendered.outcome.httpStatus || rendered.outcome.httpStatus === 401);
    if (rendered.outcome?.verified && rendered.outcome.state !== "expired" && check?.expect?.path === current.pathname &&
        current.origin === this.#origin && !current.search && reusablePath(current.pathname)) {
      this.#onPath?.(current.pathname);
    }
    const error = !check?.actionError && rendered.outcome?.verified === false
      ? verificationError(rendered.outcome, check?.completed ?? 0)
      : undefined;
    return {
      session: this.session,
      revision: generation,
      notice: this.notice || (truncated ? "Large page. Browser snapshot truncated." : undefined),
      ...rendered,
      ...(error ? { error } : {}),
    };
  }

  async #observeAfterRun(mode: ViewMode = "full", offset = 0, find?: string, signal?: AbortSignal, check?: ObserveCheck) {
    try {
      return await this.observe(mode, offset, find, signal, check);
    } catch (error) {
      if (signal?.aborted || !this.trusted) throw error;
      if (!(this.page instanceof BrowsePage)) await this.page.waitForLoadState("domcontentloaded", { timeout: 2500 }).catch(() => {});
      if (signal?.aborted || !this.trusted) throw error;
      return this.observe(mode, offset, find, signal, check);
    }
  }

  #blocked(completed: number) {
    return {
      session: this.session, revision: this.#generation, completed,
      outcome: { state: "uncertain" as const, evidence: ["outside trusted sites"] },
      error: 'Outside trusted sites. Use navigate: "/" with this revision to return home. Check earlier writes before retrying.',
    };
  }

  async run({ steps = [], navigate, signIn, diagnose, tab, download, revision, mode, find, offset, waitFor, expect }: Run, signal: AbortSignal,
    login?: { resolve: ResolveLogin; owner: { profile: string; identity: string } }) {
    if (!this.trusted && navigate !== "/" && !tab) return this.#blocked(0);
    if ((steps.length || navigate || signIn || download || (tab && tab !== "list")) && revision !== this.#generation) {
      return { error: "Actions require the latest revision. Observe again.", completed: 0 };
    }
    if (steps.some(({ ref }) => !this.#view.refs.has(ref))) {
      return { error: "Stale reference. Observe again.", completed: 0 };
    }
    let completed = 0;
    let error: string | undefined;
    let tabs: Awaited<ReturnType<BrowsePage["tabs"]>> | undefined;
    let file: { data: string } | undefined;
    const status = signIn ? new LoginStatus() : undefined;
    const diagnostics = () => ({
      ...(status ? { login: status } : {}),
      ...((status || diagnose) && this.page instanceof BrowsePage ? { network: this.page.diagnostics() } : {}),
    });
    if (status) {
      if (!this.#loginEligible || !login || !(this.page instanceof BrowsePage) || this.#loginAttempted) {
        status.stage = this.#loginAttempted ? "already_attempted" : !this.#loginEligible ? "not_eligible" : "no_bridge";
        return { session: this.session, revision: this.#generation, error: "Sign-in unavailable. Check login status.", completed, ...diagnostics() };
      }
      this.invalidate();
      try {
        const path = await this.page.signIn(status, login.resolve, login.owner, signal);
        if (path) {
          completed = 1;
          expect = { signedIn: true, path };
        } else error = status.attempted ? "Sign-in unconfirmed. Do not resubmit." : "Sign-in stopped before filling. Check login status.";
      } catch {
        error = status.attempted ? "Sign-in outcome unknown. Inspect the account page without resubmitting." : "Sign-in stopped before filling.";
      } finally {
        this.#loginAttempted = status.attempted;
      }
    } else if (tab || download) {
      if (!(this.page instanceof BrowsePage)) return { error: "Requires Helium.", completed };
      try {
        if (tab) {
          if (tab !== "list") this.invalidate();
          tabs = await this.page.tabs(tab, this.#origin);
        } else if (download) {
          const url = new URL(download, this.#origin);
          if (url.origin !== this.#origin || url.username || url.password) throw new Error("Outside profile");
          file = { data: await this.page.download(url.href) };
        }
        completed = tab === "list" ? 0 : 1;
      } catch {
        error = tab ? "Tab unavailable. List trusted tabs before continuing." : "Download failed. Use a same-origin path up to 32 KiB without redirects.";
      }
    } else if (navigate) {
      const url = navigate === "back" ? undefined : new URL(navigate, this.#origin);
      if (url && (url.origin !== this.#origin || url.username || url.password)) {
        return { error: "Path must stay on the profile origin.", completed: 0 };
      }
      this.#lastResponse = undefined;
      this.invalidate();
      try {
        if (this.page instanceof BrowsePage) await this.page.navigate(url?.href ?? "back");
        else if (url) await this.page.goto(url.href, { waitUntil: "domcontentloaded", signal });
        else await this.page.goBack({ waitUntil: "domcontentloaded", signal });
      } catch {
        error = "Navigation failed. Inspect the page before retrying.";
      }
    } else {
      try {
        for (const step of steps) {
          signal.throwIfAborted();
          const target = this.#view.refs.get(step.ref);
          if (!target) {
            error = "Page changed. Remaining actions skipped.";
            break;
          }
          if (this.page instanceof BrowsePage) {
            await this.page.act(step, target);
            completed++;
            if (this.notice) {
              if (completed < steps.length) error = "Batch interrupted. Inspect the page before continuing.";
              break;
            }
            continue;
          }
          const locator = this.page.getByRef(target);
          switch (step.action) {
            case "upload":
              await locator.setInputFiles({ name: step.name, mimeType: "application/octet-stream", buffer: Buffer.from(step.data, "base64") }, { signal });
              break;
            case "fill":
              await locator.fill(step.value, { signal });
              break;
            case "click":
              await locator.click({ signal });
              break;
            case "press":
              await locator.press(step.key, { signal });
              break;
            case "select":
              await locator.selectOption(step.value, { signal });
              break;
          }
          completed++;
        }
      } catch {
        error = "Outcome unknown. The action may have succeeded. Call run with the same session and no steps to check before retrying.";
      }
    }
    if (waitFor && !error && !signal.aborted && this.trusted) {
      const state = waitFor.state ?? "visible";
      try {
        if (this.page instanceof BrowsePage) await this.page.wait(waitFor);
        else await this.page.getByText(waitFor.text, { exact: waitFor.exact ?? true }).first().waitFor({
          state, timeout: waitFor.timeoutMs ?? 5000, signal,
        });
      } catch {
        error = state === "hidden"
          ? "Outcome unknown. Text remained visible. Inspect before retrying."
          : "Outcome unknown. Expected text did not appear. Inspect before retrying.";
      }
    }
    if (signal.aborted) {
      return {
        error: "Control changed. Outcome unknown.",
        completed,
        outcome: { state: "uncertain" as const, evidence: ["control changed"] },
      };
    }
    const check: ObserveCheck = {
      requestedPath: navigate && navigate !== "back" ? navigate : undefined,
      actionError: error,
      completed,
      expect,
    };
    try {
      const observed = await this.#observeAfterRun(error ? "full" : mode, error ? 0 : offset, error ? undefined : find, signal, check);
      const finalError = error ?? observed.error;
      return { ...observed, completed, tabs, file, ...diagnostics(), ...(finalError ? { error: finalError } : {}) };
    } catch {
      if (!this.trusted) return { ...this.#blocked(completed), tabs, ...diagnostics() };
      return {
        ...diagnostics(), tabs, session: this.session, revision: this.#generation,
        error: "Observation failed. Call run with the same session and no steps before retrying any actions.",
        completed,
        outcome: { state: "uncertain" as const, evidence: ["observation failed"] },
      };
    }
  }
}
