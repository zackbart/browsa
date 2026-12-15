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
  offset: z.int().nonnegative().optional(),
});

type Run = z.infer<typeof runInput>;

export class Tab {
  readonly session = randomUUID();
  readonly page: Page;
  #generation = 0;
  #origin: string;
  #view = new View();

  constructor(page: Page, origin: string) {
    this.page = page;
    this.#origin = origin;
    page.on("framenavigated", () => {
      this.#generation++;
      this.#view.reset();
    });
  }

  async observe(mode: Run["mode"] = "full", offset = 0) {
    this.#view.refs.clear();
    const generation = ++this.#generation;
    const tree = await this.page.ariaSnapshotJSON({ mode: "ai" });
    if (generation !== this.#generation || new URL(this.page.url()).origin !== this.#origin) {
      throw new Error("Page changed during observation.");
    }
    return { session: this.session, revision: generation, ...this.#view.render(tree, generation, mode, offset) };
  }

  async run({ steps = [], revision, mode, offset }: Run) {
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
        const target = this.#view.refs.get(step.ref);
        if (!target) {
          error = "Page changed. Remaining actions skipped.";
          break;
        }
        const locator = this.page.getByRef(target);
        if (step.action === "fill") await locator.fill(step.value);
        else await locator.click();
        completed++;
      }
    } catch {
      error = "Action failed. Inspect the page before retrying.";
    }
    try {
      return { ...await this.observe(error ? "full" : mode, error ? 0 : offset), completed, error };
    } catch {
      return { error: "Observation failed. Inspect before retrying any actions.", completed };
    }
  }
}
