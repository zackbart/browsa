import { randomUUID } from "node:crypto";
import type { Page } from "playwright-core";
import { BrowsePage } from "./browse.ts";
import { z } from "zod";
import { View, type ViewMode } from "./view.ts";

export const viewMode = z.enum(["full", "controls", "changes"]);
export const findQuery = z.string().trim().min(1).max(200);
const ref = z.string().regex(/^\d+\.\d+$/);
const key = z.enum([
  "Enter", "Escape", "Tab", "Shift+Tab",
  "ArrowDown", "ArrowUp", "ArrowLeft", "ArrowRight",
  "Backspace", "Delete", "Home", "End", "PageDown", "PageUp", "Space",
]);
const step = z.discriminatedUnion("action", [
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
  mode: viewMode.optional(),
  find: findQuery.optional(),
  waitFor: z.strictObject({
    text: z.string().trim().min(1).max(250),
    exact: z.boolean().optional(),
    state: z.enum(["visible", "hidden"]).optional(),
    timeoutMs: z.int().min(100).max(15000).optional(),
  }).optional(),
  offset: z.int().nonnegative().optional(),
}).refine(input => !(input.navigate && input.steps?.length));

type Run = z.infer<typeof runInput>;
export type Step = z.infer<typeof step>;
export type Wait = NonNullable<Run["waitFor"]>;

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

  constructor(page: Page | BrowsePage, origin: string, sites: ReadonlySet<string>) {
    this.page = page;
    this.#origin = origin;
    this.#sites = sites;
    if (page instanceof BrowsePage) {
      page.onNavigation = () => this.invalidate();
      return;
    }
    page.on("framenavigated", frame => {
      if (frame === page.mainFrame() && this.trusted) this.notice = "";
      this.invalidate();
    });
  }

  invalidate() {
    this.#generation++;
    this.#view.reset();
  }

  async observe(mode: ViewMode = "full", offset = 0, find?: string, signal?: AbortSignal) {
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
    return {
      session: this.session,
      revision: generation,
      notice: this.notice || (truncated ? "Large page. Browser snapshot truncated." : undefined),
      ...this.#view.render(tree, generation, mode, offset, find, meta),
    };
  }

  async #observeAfterRun(mode: ViewMode = "full", offset = 0, find?: string, signal?: AbortSignal) {
    try {
      return await this.observe(mode, offset, find, signal);
    } catch (error) {
      if (signal?.aborted || !this.trusted) throw error;
      if (!(this.page instanceof BrowsePage)) await this.page.waitForLoadState("domcontentloaded", { timeout: 2500 }).catch(() => {});
      if (signal?.aborted || !this.trusted) throw error;
      return this.observe(mode, offset, find, signal);
    }
  }

  #blocked(completed: number) {
    return {
      session: this.session, revision: this.#generation, completed,
      error: 'Outside trusted sites. Use navigate: "/" with this revision to return home. Check earlier writes before retrying.',
    };
  }

  async run({ steps = [], navigate, revision, mode, find, offset, waitFor }: Run, signal: AbortSignal) {
    if (!this.trusted && navigate !== "/") return this.#blocked(0);
    if ((steps.length || navigate) && revision !== this.#generation) {
      return { error: "Actions require the latest revision. Observe again.", completed: 0 };
    }
    if (steps.some(({ ref }) => !this.#view.refs.has(ref))) {
      return { error: "Stale reference. Observe again.", completed: 0 };
    }
    let completed = 0;
    let error: string | undefined;
    if (navigate) {
      const url = navigate === "back" ? undefined : new URL(navigate, this.#origin);
      if (url && (url.origin !== this.#origin || url.username || url.password)) {
        return { error: "Path must stay on the profile origin.", completed: 0 };
      }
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
            if (this.notice) break;
            continue;
          }
          const locator = this.page.getByRef(target);
          switch (step.action) {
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
        error = "Action failed. Inspect the page before retrying.";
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
    if (signal.aborted) return { error: "Control changed. Outcome unknown.", completed };
    try {
      return { ...await this.#observeAfterRun(error ? "full" : mode, error ? 0 : offset, error ? undefined : find, signal), completed, error };
    } catch {
      if (!this.trusted) return this.#blocked(completed);
      return { error: "Observation failed. Inspect before retrying any actions.", completed };
    }
  }
}
