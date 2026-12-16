import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import type { Page } from "playwright-core";
import { z } from "zod";
import { BrowsePage, PreInputError } from "./browse.ts";
import type { ResolveSecret } from "./credentials.ts";
import {
  listDownloads, MAX_FILE_BYTES, MAX_UPLOAD_BASE64, readDownloadChunk,
  resolveStagedUpload, snapshotDownloads, waitForNewDownload,
  type DownloadChunk, type DownloadEntry,
} from "./files.ts";
import { allowedUrl, resolveTargetUrl } from "./network.ts";
import { hasVisibleSecretInput, inspectSecretField, performSecretFill, secretInput, SecretRedactor, type SecretCheck } from "./secret.ts";
import { type Expect, expectSpec, sanitizeResumeTarget, verificationError } from "./state.ts";
import { type SignalContext, View, type ViewMode } from "./view.ts";

export const viewMode = z.enum(["full", "controls", "changes"]);
export const findQuery = z.string().trim().min(1).max(200);
const ref = z.string().regex(/^\d+\.\d+$/);
const key = z.enum([
  "Enter", "Escape", "Tab", "Shift+Tab",
  "ArrowDown", "ArrowUp", "ArrowLeft", "ArrowRight",
  "Backspace", "Delete", "Home", "End", "PageDown", "PageUp", "Space",
]);
const scrollStep = z.strictObject({
  action: z.literal("scroll"),
  ref: ref.optional(),
  deltaY: z.number().min(-4000).max(4000).optional(),
  deltaX: z.number().min(-4000).max(4000).optional(),
  to: z.enum(["top", "bottom"]).optional(),
}).superRefine((value, ctx) => {
  if (value.ref === undefined && value.deltaY === undefined && value.deltaX === undefined && value.to === undefined) {
    ctx.addIssue({ code: "custom", message: "scroll requires at least one of ref, deltaX, deltaY, or to." });
  }
  if (value.to !== undefined && value.deltaY !== undefined) {
    ctx.addIssue({ code: "custom", message: "scroll cannot combine to with deltaY." });
  }
});

const step = z.union([
  z.strictObject({
    action: z.literal("upload"),
    ref,
    file: z.uuid(),
  }),
  z.strictObject({
    action: z.literal("upload"),
    ref,
    name: z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,119}$/),
    data: z.base64().max(MAX_UPLOAD_BASE64).refine(value => Buffer.byteLength(value, "base64") <= MAX_FILE_BYTES, "File exceeds 2 MiB limit."),
  }),
  z.strictObject({ action: z.literal("fill"), ref, value: z.string().max(2048) }),
  z.strictObject({ action: z.literal("type"), ref, value: z.string().min(1).max(2048) }),
  z.strictObject({ action: z.literal("click"), ref }),
  z.strictObject({ action: z.literal("press"), ref, key }),
  z.strictObject({ action: z.literal("select"), ref, value: z.string().max(2048) }),
  scrollStep,
]);

const urlOrPath = z.string().max(2048).refine(value => value.startsWith("/") || value.startsWith("https://"), "Expected a path starting with / or an https:// URL.");
const navigateTarget = z.union([z.literal("back"), urlOrPath]);
const downloadCommand = z.union([
  z.literal("list"),
  z.strictObject({ ref }),
  z.strictObject({ name: z.string().min(1).max(200), offset: z.int().nonnegative().optional() }),
]);

export const runInput = z.strictObject({
  session: z.uuid(),
  revision: z.int().positive().optional(),
  steps: z.array(step).max(8).optional(),
  navigate: navigateTarget.optional(),
  tab: z.union([z.enum(["list", "close"]), z.int().positive(), z.strictObject({ open: urlOrPath })]).optional(),
  download: downloadCommand.optional(),
  secret: secretInput.optional(),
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
}).superRefine((input, ctx) => {
  const actions = [input.navigate, input.tab, input.download, input.secret, input.steps].filter(item => item !== undefined);
  if (actions.length > 1) {
    ctx.addIssue({ code: "custom", message: "Choose at most one of steps, navigate, tab, download, or secret." });
  }
  if (input.mode === "changes" && input.offset !== undefined && input.offset > 0) {
    ctx.addIssue({ code: "custom", message: 'Cannot combine mode: "changes" with non-zero offset.' });
  }
});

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
  #sites: ReadonlySet<string> | undefined;
  #fixture: boolean;
  #downloadsDir: string | undefined;
  #uploadsDir: string | undefined;
  #view = new View();
  #notice = "";
  #onPath: ((target: string, dropped: boolean) => void) | undefined;
  #lastResponse: { url: string; status: number } | undefined;
  #redactor = new SecretRedactor();
  #secretArmed = false;
  #inChallenge = false;

  #onSecretFill = (secret: string, url: string) => {
    this.#secretArmed = true;
    this.#redactor.add(secret, url);
  };

  clearSecrets() {
    this.#redactor.clear();
    this.#secretArmed = false;
  }

  get inChallenge() {
    return this.#inChallenge;
  }

  get downloadsDir() {
    return this.page instanceof BrowsePage ? this.page.downloadsDir() : this.#downloadsDir;
  }

  get uploadsDir() {
    return this.page instanceof BrowsePage ? this.page.uploadsDir() : this.#uploadsDir;
  }

  async hasVisibleSecret() {
    if (!this.#secretArmed) return false;
    if (!this.trusted) return true;
    try {
      if (this.page instanceof BrowsePage) return await this.page.hasVisibleSecret();
      if (this.page.isClosed()) return false;
      return await this.page.evaluate(hasVisibleSecretInput);
    } catch {
      return true;
    }
  }

  get notice() {
    return this.page instanceof BrowsePage ? this.page.notice : this.#notice;
  }

  set notice(value: string) {
    if (this.page instanceof BrowsePage) this.page.notice = value;
    else this.#notice = value;
  }

  get trusted() {
    return Boolean(allowedUrl(this.page.url(), this.#sites));
  }

  #httpStatus(currentUrl: string) {
    if (this.page instanceof BrowsePage) return this.page.httpStatus;
    return this.#lastResponse?.url === currentUrl ? this.#lastResponse.status : undefined;
  }

  constructor(
    page: Page | BrowsePage,
    origin: string,
    sites: ReadonlySet<string> | undefined,
    onPath?: (target: string, dropped: boolean) => void,
    options?: { fixture?: boolean; downloadsDir?: string; uploadsDir?: string },
  ) {
    this.page = page;
    this.#origin = origin;
    this.#sites = sites;
    this.#onPath = onPath;
    this.#fixture = Boolean(options?.fixture);
    this.#downloadsDir = options?.downloadsDir;
    this.#uploadsDir = options?.uploadsDir;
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
    this.#inChallenge = false;
  }

  async observe(mode: ViewMode = "full", offset = 0, find?: string, signal?: AbortSignal, check?: ObserveCheck) {
    this.#view.refs.clear();
    const generation = ++this.#generation;
    if (!this.trusted) throw new Error("Outside trusted sites");
    const options = signal ? { mode: "ai" as const, signal } : { mode: "ai" as const };
    const raw = this.page instanceof BrowsePage
      ? await this.page.capture(signal)
      : await Promise.all([this.page.ariaSnapshotJSON(options), this.page.title()])
        .then(([tree, title]) => ({ tree, title, truncated: false }));
    const tree = this.#redactor.active ? this.#redactor.redact(raw.tree) : raw.tree;
    const title = this.#redactor.active ? this.#redactor.redact(raw.title) : raw.title;
    const truncated = raw.truncated;
    signal?.throwIfAborted();
    if (generation !== this.#generation || !this.trusted) {
      throw new Error("Page changed during observation.");
    }
    const rawUrl = this.page.url();
    const cleanUrl = pageUrl(rawUrl);
    const meta = {
      url: this.#redactor.active ? this.#redactor.redact(cleanUrl) : cleanUrl,
      title: pageTitle(title),
    };
    const current = new URL(rawUrl);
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
    this.#inChallenge = rendered.outcome?.state === "challenge";
    let resumeDropped: "query" | "path" | undefined;
    let resumeNotice: string | undefined;
    if (rendered.outcome?.verified && rendered.outcome.state !== "expired" && rendered.outcome.state !== "signed_out") {
      const sanitized = sanitizeResumeTarget(rawUrl, this.#origin, this.#sites);
      if (sanitized.ok) {
        this.#onPath?.(sanitized.target, sanitized.dropped);
        if (sanitized.dropped) {
          resumeDropped = "query";
          resumeNotice = "Saved sanitized resume path; query/fragment omitted.";
        }
      } else if (sanitized.reason === "path") {
        resumeDropped = "path";
        resumeNotice = "Resume path not saved (transient or token-bearing path).";
      }
    }
    const challengeNotice = this.#inChallenge && !this.notice
      ? "Verification challenge detected. Session stays open 30 minutes for human takeover in the dashboard without polling."
      : undefined;
    const error = !check?.actionError && rendered.outcome?.verified === false
      ? verificationError(rendered.outcome, check?.completed ?? 0)
      : undefined;
    return {
      session: this.session,
      revision: generation,
      notice: this.notice || (truncated ? "Large page. Browser snapshot truncated." : undefined) || challengeNotice || resumeNotice,
      ...(resumeDropped ? { resumeDropped } : {}),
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
    const recovery = this.#origin
      ? 'Use navigate: "/" with this revision to return home.'
      : "Use navigate with an https:// URL and this revision to recover.";
    return {
      session: this.session, revision: this.#generation, completed,
      uncertain: true as const,
      outcome: { state: "uncertain" as const, evidence: ["outside trusted sites"] },
      error: `Outside trusted sites. ${recovery} Check earlier writes before retrying.`,
    };
  }

  #canRecoverWith(navigate: Run["navigate"]) {
    if (!navigate || navigate === "back") return false;
    if (this.#origin) return navigate === "/";
    return Boolean(allowedUrl(navigate, this.#sites));
  }

  async #playwrightFillSecret(
    page: Page,
    targetRef: string,
    input: NonNullable<Run["secret"]>,
    owner: { identity: string; profile: string },
    resolve: ResolveSecret,
    signal: AbortSignal,
  ) {
    return performSecretFill({
      allowLoopback: this.#fixture,
      sites: this.#sites,
      currentUrl: async () => page.url(),
      inspect: async (refId, expectedOrigin, field, allowLoopback) => {
        const result = await page.getByRef(refId).evaluate(inspectSecretField, { expectedOrigin, field, allowLoopback });
        return result as SecretCheck;
      },
      fill: async (refId, value) => {
        await page.getByRef(refId).fill(value, { signal });
      },
    }, targetRef, input, owner, resolve, signal, this.#onSecretFill);
  }

  async run(
    { steps = [], navigate, secret, diagnose, tab, download, revision, mode, find, offset, waitFor, expect }: Run,
    signal: AbortSignal,
    secrets?: { resolve: ResolveSecret; owner: { profile: string; identity: string } },
  ) {
    if (!this.trusted && !this.#canRecoverWith(navigate) && !tab) return this.#blocked(0);
    const downloadNeedsRevision = Boolean(download && typeof download === "object" && "ref" in download);
    if ((steps.length || navigate || secret || downloadNeedsRevision || (tab && tab !== "list")) && revision !== this.#generation) {
      return {
        session: this.session, revision: this.#generation,
        error: "Actions require the latest revision. Observe again.", refused: true as const, completed: 0,
      };
    }
    if (steps.some(item => item.ref !== undefined && !this.#view.refs.has(item.ref))) {
      return {
        session: this.session, revision: this.#generation,
        error: "Stale reference. Observe again.", refused: true as const, completed: 0,
      };
    }
    if (secret && !this.#view.refs.has(secret.ref)) {
      return {
        session: this.session, revision: this.#generation,
        error: "Stale reference. Observe again.", refused: true as const, completed: 0,
      };
    }
    if (download && typeof download === "object" && "ref" in download && !this.#view.refs.has(download.ref)) {
      return {
        session: this.session, revision: this.#generation,
        error: "Stale reference. Observe again.", refused: true as const, completed: 0,
      };
    }
    const stagedUploads = new Map<string, { path: string; name: string; size: number }>();
    for (const item of steps) {
      if (item.action === "upload" && "file" in item) {
        const dir = this.uploadsDir;
        const staged = dir ? await resolveStagedUpload(dir, item.file) : undefined;
        if (!staged) {
          return {
            session: this.session, revision: this.#generation,
            error: "Unknown staged file. Upload it to this session first.", refused: true as const, completed: 0,
          };
        }
        stagedUploads.set(item.file, staged);
      }
    }
    let completed = 0;
    let error: string | undefined;
    let refused = false;
    let uncertain = false;
    let tabs: Awaited<ReturnType<BrowsePage["tabs"]>> | undefined;
    let file: DownloadChunk | DownloadEntry | undefined;
    let downloads: DownloadEntry[] | undefined;
    const diagnostics = () => (diagnose && this.page instanceof BrowsePage ? { network: this.page.diagnostics() } : {});
    if (secret) {
      if (!secrets) {
        return {
          session: this.session, revision: this.#generation,
          error: "Secret fill unavailable (no_bridge).", refused: true as const, completed, ...diagnostics(),
        };
      }
      const targetRef = this.#view.refs.get(secret.ref)!;
      try {
        const result = this.page instanceof BrowsePage
          ? await this.page.fillSecret(targetRef, secret, secrets.owner, secrets.resolve, signal, this.#onSecretFill)
          : await this.#playwrightFillSecret(this.page, targetRef, secret, secrets.owner, secrets.resolve, signal);
        if (result.ok) {
          completed = 1;
        } else {
          refused = true;
          error = `Secret fill refused (${result.reason}).`;
        }
      } catch {
        uncertain = true;
        error = "Secret fill failed. Inspect the page before retrying.";
      }
    } else if (tab) {
      if (!(this.page instanceof BrowsePage)) {
        return {
          session: this.session, revision: this.#generation,
          error: "Requires Helium.", refused: true as const, completed,
        };
      }
      try {
        if (tab !== "list") {
          this.#redactor.clear();
          this.invalidate();
        }
        tabs = await this.page.tabs(tab, this.#origin, signal);
        completed = tab === "list" ? 0 : 1;
      } catch (err) {
        if (err instanceof PreInputError) refused = true;
        else uncertain = true;
        error = "Tab unavailable. List trusted tabs before continuing.";
      }
    } else if (download) {
      try {
        if (this.page instanceof BrowsePage) {
          if (download === "list") {
            downloads = await this.page.listDownloads();
          } else if ("ref" in download) {
            const targetRef = this.#view.refs.get(download.ref)!;
            file = await this.page.clickDownload(targetRef, signal);
            completed = 1;
          } else {
            file = await this.page.readDownload(download.name, download.offset ?? 0);
          }
        } else {
          if (!this.#downloadsDir) throw new PreInputError("Downloads unavailable");
          if (download === "list") {
            downloads = await listDownloads(this.#downloadsDir);
          } else if ("ref" in download) {
            const targetRef = this.#view.refs.get(download.ref)!;
            const before = await snapshotDownloads(this.#downloadsDir);
            await this.page.getByRef(targetRef).click({ signal });
            file = await waitForNewDownload(this.#downloadsDir, before, signal);
            completed = 1;
          } else {
            file = await readDownloadChunk(this.#downloadsDir, download.name, download.offset ?? 0);
          }
        }
      } catch (err) {
        if (download === "list" || (typeof download === "object" && "name" in download) || err instanceof PreInputError) {
          refused = true;
          error = err instanceof PreInputError
            ? err.message
            : "Download unavailable. List downloads or check the file name and offset.";
        } else {
          uncertain = true;
          error = "Download unavailable. Click a download control or list downloads. Files must be ≤2 MiB.";
        }
      }
    } else if (navigate) {
      const base = this.#origin || (URL.canParse(this.page.url()) ? new URL(this.page.url()).origin : undefined);
      const url = navigate === "back" ? undefined : resolveTargetUrl(navigate, base, this.#sites);
      if (navigate !== "back" && !url) {
        return {
          session: this.session, revision: this.#generation, refused: true as const,
          error: this.#origin ? "Target must stay on the profile's trusted origins." : "Target must be a public https:// URL.",
          completed: 0,
        };
      }
      this.#lastResponse = undefined;
      this.invalidate();
      try {
        if (this.page instanceof BrowsePage) await this.page.navigate(url?.href ?? "back", signal);
        else if (url) await this.page.goto(url.href, { waitUntil: "domcontentloaded", signal });
        else await this.page.goBack({ waitUntil: "domcontentloaded", signal });
      } catch {
        uncertain = true;
        error = "Navigation failed. Inspect the page before retrying.";
      }
    } else {
      try {
        for (const item of steps) {
          signal.throwIfAborted();
          const target = item.ref !== undefined ? this.#view.refs.get(item.ref) : undefined;
          if (item.ref !== undefined && !target) {
            if (completed === 0) refused = true;
            else uncertain = true;
            error = "Page changed. Remaining actions skipped.";
            break;
          }
          if (this.page instanceof BrowsePage) {
            await this.page.act(item, target, signal);
            completed++;
            if (this.notice) {
              if (completed < steps.length) {
                uncertain = true;
                error = "Batch interrupted. Inspect the page before continuing.";
              }
              break;
            }
            continue;
          }
          if (item.action === "scroll") {
            if (target && item.deltaX === undefined && item.deltaY === undefined && item.to === undefined) {
              await this.page.getByRef(target).scrollIntoViewIfNeeded({ signal });
            } else {
              if (target) {
                const box = await this.page.getByRef(target).boundingBox();
                if (box) await this.page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
              } else {
                await this.page.mouse.move(640, 360);
              }
              const deltaY = item.deltaY ?? (item.to === "top" ? -4000 : item.to === "bottom" ? 4000 : 0);
              await this.page.mouse.wheel(item.deltaX ?? 0, deltaY);
            }
            completed++;
            continue;
          }
          const locator = this.page.getByRef(target!);
          switch (item.action) {
            case "upload":
              if ("file" in item) {
                const staged = stagedUploads.get(item.file)!;
                const buffer = await readFile(staged.path);
                await locator.setInputFiles({ name: staged.name, mimeType: "application/octet-stream", buffer }, { signal });
              } else {
                await locator.setInputFiles({ name: item.name, mimeType: "application/octet-stream", buffer: Buffer.from(item.data, "base64") }, { signal });
              }
              break;
            case "fill":
              await locator.fill(item.value, { signal });
              break;
            case "type":
              await locator.click({ signal });
              await locator.pressSequentially(item.value, { signal });
              break;
            case "click":
              await locator.click({ signal });
              break;
            case "press":
              await locator.press(item.key, { signal });
              break;
            case "select":
              await locator.selectOption(item.value, { signal });
              break;
          }
          completed++;
        }
      } catch (err) {
        if (completed === 0 && err instanceof PreInputError) {
          refused = true;
          error = err.message;
        } else {
          uncertain = true;
          error = "Outcome unknown. The action may have succeeded. Call run with the same session and no steps to check before retrying.";
        }
      }
    }
    if (waitFor && !error && !signal.aborted && this.trusted) {
      const state = waitFor.state ?? "visible";
      try {
        if (this.page instanceof BrowsePage) await this.page.wait(waitFor, signal);
        else await this.page.getByText(waitFor.text, { exact: waitFor.exact ?? true }).first().waitFor({
          state, timeout: waitFor.timeoutMs ?? 5000, signal,
        });
      } catch {
        uncertain = true;
        error = state === "hidden"
          ? "Outcome unknown. Text remained visible. Inspect before retrying."
          : "Outcome unknown. Expected text did not appear. Inspect before retrying.";
      }
    }
    if (signal.aborted) {
      return {
        error: "Control changed. Outcome unknown.",
        uncertain: true as const,
        completed,
        outcome: { state: "uncertain" as const, evidence: ["control changed"] },
      };
    }
    const finalize = (payload: Record<string, unknown>) =>
      this.#redactor.active ? this.#redactor.redact(payload) : payload;
    const wantsObserve = mode !== undefined || find !== undefined || offset !== undefined || waitFor !== undefined || expect !== undefined;
    const isMetadataQuery = tab === "list" || download === "list" || Boolean(download && typeof download === "object" && "name" in download);
    if (isMetadataQuery && !wantsObserve) {
      return finalize({
        session: this.session,
        revision: this.#generation,
        completed,
        ...(tabs ? { tabs } : {}),
        ...(file ? { file } : {}),
        ...(downloads ? { downloads } : {}),
        ...diagnostics(),
        ...(refused ? { refused: true } : {}),
        ...(uncertain ? { uncertain: true } : {}),
        ...(error ? { error } : {}),
      });
    }
    const requestedPath = navigate && navigate !== "back"
      ? (navigate.startsWith("/") ? navigate : URL.canParse(navigate) ? new URL(navigate).pathname : undefined)
      : undefined;
    const check: ObserveCheck = {
      requestedPath,
      actionError: uncertain ? error : undefined,
      completed,
      expect,
    };
    try {
      const observed = await this.#observeAfterRun(error ? "full" : mode, error ? 0 : offset, error ? undefined : find, signal, check);
      const finalError = error ?? observed.error;
      return finalize({
        ...observed, completed, tabs, file, downloads, ...diagnostics(),
        ...(refused && !uncertain ? { refused: true } : {}),
        ...(uncertain ? { uncertain: true } : {}),
        ...(finalError ? { error: finalError } : {}),
      });
    } catch {
      if (!this.trusted) return finalize({ ...this.#blocked(completed), tabs, ...diagnostics() });
      return finalize({
        ...diagnostics(), tabs, session: this.session, revision: this.#generation,
        error: "Observation failed. Call run with the same session and no steps before retrying any actions.",
        uncertain: true,
        completed,
        outcome: { state: "uncertain" as const, evidence: ["observation failed"] },
      });
    } finally {
      if (this.trusted) this.#redactor.pruneForUrl(this.page.url());
      else this.#redactor.clear();
    }
  }
}
