import { randomUUID } from "node:crypto";
import type { Page } from "playwright-core";
import { z } from "zod";
import { View } from "./view.ts";

const ref = z.string().regex(/^\d+\.\d+$/);
const step = z.discriminatedUnion("action", [
  z.strictObject({ action: z.literal("fill"), ref, value: z.string().max(2048) }),
  z.strictObject({ action: z.literal("click"), ref }),
]);
export const runInput = z.strictObject({
  session: z.uuid(),
  revision: z.int().positive().optional(),
  steps: z.array(step).max(8).optional(),
  mode: z.enum(["full", "controls", "changes"]).optional(),
  waitFor: z.strictObject({
    text: z.string().trim().min(1).max(250),
    timeoutMs: z.int().min(100).max(15000).optional(),
  }).optional(),
  offset: z.int().nonnegative().optional(),
});

type Run = z.infer<typeof runInput>;

export class Tab {
  readonly session = randomUUID();
  readonly page: Page;
  #generation = 0;
  #sites: ReadonlySet<string>;
  #view = new View();
  notice = "";

  get trusted() {
    return this.#sites.has(new URL(this.page.url()).origin);
  }

  constructor(page: Page, sites: ReadonlySet<string>) {
    this.page = page;
    this.#sites = sites;
    page.on("framenavigated", frame => {
      if (frame === page.mainFrame() && this.trusted) this.notice = "";
      this.invalidate();
    });
  }

  invalidate() {
    this.#generation++;
    this.#view.reset();
  }

  async observe(mode: Run["mode"] = "full", offset = 0) {
    this.#view.refs.clear();
    const generation = ++this.#generation;
    if (!this.trusted) throw new Error("Outside trusted sites");
    const tree = await this.page.ariaSnapshotJSON({ mode: "ai" });
    if (generation !== this.#generation || !this.trusted) {
      throw new Error("Page changed during observation.");
    }
    return { session: this.session, revision: generation, notice: this.notice || undefined, ...this.#view.render(tree, generation, mode, offset) };
  }

  async run({ steps = [], revision, mode, offset, waitFor }: Run, signal: AbortSignal) {
    if (!this.trusted) return { error: "Blocked page. Ask the operator to return home or close the session.", completed: 0 };
    if (steps.length && revision !== this.#generation) {
      return { error: "Actions require the latest revision. Observe again.", completed: 0 };
    }
    if (steps.some(({ ref }) => !this.#view.refs.has(ref))) {
      return { error: "Stale reference. Observe again.", completed: 0 };
    }
    let completed = 0;
    let error: string | undefined;
    try {
      for (const step of steps) {
        signal.throwIfAborted();
        const target = this.#view.refs.get(step.ref);
        if (!target) {
          error = "Page changed. Remaining actions skipped.";
          break;
        }
        const locator = this.page.getByRef(target);
        if (step.action === "fill") await locator.fill(step.value, { signal });
        else await locator.click({ signal });
        completed++;
      }
    } catch {
      error = "Action failed. Inspect the page before retrying.";
    }
    if (waitFor && !error) {
      try {
        await this.page.getByText(waitFor.text, { exact: true }).first().waitFor({
          state: "visible", timeout: waitFor.timeoutMs ?? 5000, signal,
        });
      } catch {
        error = "Outcome unknown. Expected text did not appear. Inspect before retrying.";
      }
    }
    if (signal.aborted) return { error: "Control changed. Outcome unknown.", completed };
    try {
      return { ...await this.observe(error ? "full" : mode, error ? 0 : offset), completed, error };
    } catch {
      return { error: this.trusted ? "Observation failed. Inspect before retrying any actions." : "Blocked page. Ask the operator to return home or close the session. Check earlier writes.", completed };
    }
  }
}
