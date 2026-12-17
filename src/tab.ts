import { createHash, randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { z } from "zod";
import { type BrowsePage, PreInputError, TabClosedError } from "./browse.ts";
import type { ResolveSecret } from "./credentials.ts";
import { MAX_FILE_BYTES, MAX_UPLOAD_BASE64, resolveStagedUpload, type DownloadChunk, type DownloadEntry } from "./files.ts";
import { allowedUrl, resolveTargetUrl } from "./network.ts";
import { blankTree, type Readiness } from "./ready.ts";
import type { NativeDialog } from "./relay.ts";
import { MAX_SCREENSHOT_BYTES, refuseSensitive, ScreenshotRefused } from "./screenshot.ts";
import { secretInput, SecretRedactor } from "./secret.ts";
import { type Expect, expectSpec, type Outcome, sanitizeResumeTarget, verificationError } from "./state.ts";
import { type SignalContext, View, type ViewMode } from "./view.ts";

export const viewMode = z.enum(["full", "controls", "changes"]);
export const findQuery = z.string().trim().min(1).max(200);
export const maxChars = z.int().min(1000).max(24000)
  .describe("Characters of page text to return. Default 3200. Raise it to read a long page in one call.");
const LOADING_WAIT_MS = 2500;
const PLACEHOLDER_MS = 5000;
const CLICK_EFFECT_MS = 1200;
const TURNSTILE_GRACE_MS = 8000;
const OBSERVE_RETRY_MS = 5000;
const RECENT_SECRET_MS = 10 * 60_000;
const MAX_DIALOG_CHARS = 500;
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
  secret: z.union([secretInput, z.literal("list")]).optional(),
  dialog: z.enum(["accept", "dismiss"]).optional(),
  screenshot: z.literal(true).optional(),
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
  maxChars: maxChars.optional(),
}).superRefine((input, ctx) => {
  const actions = [input.navigate, input.tab, input.download, input.secret, input.dialog, input.screenshot, input.steps].filter(item => item !== undefined);
  if (actions.length > 1) {
    ctx.addIssue({ code: "custom", message: "Choose at most one of steps, navigate, tab, download, secret, dialog, or screenshot." });
  }
  if (input.screenshot && [input.mode, input.find, input.waitFor, input.expect, input.offset, input.maxChars].some(item => item !== undefined)) {
    ctx.addIssue({ code: "custom", message: "screenshot cannot be combined with observation options." });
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
  maxChars?: number | undefined;
  settled?: boolean | undefined;
};

function withLoading(outcome: Outcome, reason: string, expect: Expect | undefined): Outcome {
  const unproven = expect?.absent !== undefined && outcome.verified === true;
  return {
    ...outcome,
    ...(unproven ? { verified: false } : {}),
    evidence: [
      ...(unproven ? ["cannot verify absence while the page is loading"] : []),
      `still loading: ${reason}`,
      ...(outcome.evidence ?? []),
    ].slice(0, 6),
  };
}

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
  readonly page: BrowsePage;
  #generation = 0;
  #origin: string;
  #sites: ReadonlySet<string> | undefined;
  #view = new View();
  #onPath: ((target: string, dropped: boolean) => void) | undefined;
  #redactor = new SecretRedactor();
  #recentSecrets = new SecretRedactor(RECENT_SECRET_MS);
  #dialog: NativeDialog | undefined;
  #secretArmed = false;
  #inChallenge = false;
  #changedAt = Date.now();
  #clickedFrom: string | undefined;
  #lastShape = "";
  #waitedFor: string | undefined;
  #settledEmpty: string | undefined;
  #challengedAt: number | undefined;

  #onSecretFill = (secret: string, url: string) => {
    this.#secretArmed = true;
    this.#redactor.add(secret, url);
    this.#recentSecrets.add(secret, url);
  };

  clearSecrets() {
    this.#redactor.clear();
    this.#recentSecrets.clear();
    this.#secretArmed = false;
  }

  get inChallenge() {
    return this.#inChallenge;
  }

  get downloadsDir() {
    return this.page.downloadsDir();
  }

  get uploadsDir() {
    return this.page.uploadsDir();
  }

  async hasVisibleSecret() {
    if (!this.#secretArmed) return false;
    if (!this.trusted) return true;
    try {
      return await this.page.hasVisibleSecret();
    } catch {
      return true;
    }
  }

  get notice() {
    return this.page.notice;
  }

  set notice(value: string) {
    this.page.notice = value;
  }

  get trusted() {
    return Boolean(allowedUrl(this.page.url(), this.#sites));
  }

  constructor(
    page: BrowsePage,
    origin: string,
    sites: ReadonlySet<string> | undefined,
    onPath?: (target: string, dropped: boolean) => void,
  ) {
    this.page = page;
    this.#origin = origin;
    this.#sites = sites;
    this.#onPath = onPath;
    page.onNavigation = () => this.invalidate();
  }

  invalidate() {
    this.#generation++;
    this.#dialog = undefined;
    this.#view.reset();
    this.#inChallenge = false;
    this.#changedAt = Date.now();
    this.#clickedFrom = undefined;
    this.#waitedFor = undefined;
    this.#settledEmpty = undefined;
    this.#challengedAt = undefined;
  }

  async #readiness(signal?: AbortSignal, afterInput = this.#clickedFrom !== undefined || this.#inChallenge): Promise<Readiness> {
    if (!this.trusted || this.page.paused) return;
    try {
      while (true) {
        const readiness = await this.page.readiness(afterInput, signal);
        if (!readiness || !("challenge" in readiness) || readiness.challenge !== "Turnstile") {
          this.#challengedAt = undefined;
          return readiness;
        }
        this.#challengedAt ??= Date.now();
        if (Date.now() - this.#challengedAt >= TURNSTILE_GRACE_MS) return readiness;
        await delay(250, undefined, signal ? { signal } : {});
      }
    } catch {
      signal?.throwIfAborted();
      return;
    }
  }

  async #settle(signal: AbortSignal | undefined, settled: boolean) {
    while (true) {
      await this.page.follow(signal);
      if (!this.trusted) throw new Error("Outside trusted sites");
      const dialog = await this.page.dialog(signal);
      if (dialog) return { dialog };
      const generation = this.#generation;
      const loading = await this.#readiness(signal);
      const raw = await this.page.capture(signal);
      signal?.throwIfAborted();
      if (generation !== this.#generation || !this.trusted) throw new Error("Page changed during observation.");
      if (loading && "challenge" in loading) {
        this.#clickedFrom = undefined;
        return { ...raw, embedded: loading.challenge, loading: undefined };
      }
      const shape = createHash("sha256").update(JSON.stringify(raw.tree)).digest("base64");
      if (this.page.returned) {
        this.page.returned = false;
        this.#clickedFrom = shape;
      }
      const elapsed = Date.now() - this.#changedAt;
      if (loading?.text !== this.#settledEmpty) this.#settledEmpty = undefined;
      if (elapsed >= PLACEHOLDER_MS) this.#settledEmpty = loading?.text;
      const provisional = elapsed < PLACEHOLDER_MS && !this.#settledEmpty;
      const reason = blankTree(raw.tree) ? "no readable content yet"
        : loading && (!loading.placeholder || provisional) ? loading.reason
        : undefined;
      const waiting = reason && reason !== this.#waitedFor && elapsed < LOADING_WAIT_MS;
      const noEffectYet = shape === this.#clickedFrom && elapsed < CLICK_EFFECT_MS;
      if (settled || (!waiting && !noEffectYet)) {
        this.#waitedFor = reason;
        this.#clickedFrom = undefined;
        this.#lastShape = shape;
        return { ...raw, loading: reason, embedded: undefined };
      }
      await delay(100, undefined, signal ? { signal } : {});
    }
  }

  #redacted<T>(value: T): T {
    return this.#recentSecrets.redact(this.#redactor.redact(value));
  }

  #pausedBy(dialog: NativeDialog, check?: ObserveCheck) {
    this.#view.reset();
    this.#dialog = dialog;
    const revision = ++this.#generation;
    const message = this.#redacted(dialog.message).replace(/[\s\p{Cc}\p{Cf}]+/gu, " ").trim();
    const news = this.page.news;
    this.page.clearNews();
    const answers = dialog.type === "prompt" ? 'dialog: "dismiss"' : 'dialog: "accept" or "dismiss"';
    return {
      session: this.session,
      revision,
      url: this.#redacted(pageUrl(this.page.url())),
      dialog: {
        type: dialog.type,
        message: message.length > MAX_DIALOG_CHARS ? message.slice(0, MAX_DIALOG_CHARS - 1) + "…" : message,
      },
      notice: [news, `The page is paused by a native ${dialog.type} dialog. Answer with ${answers} and this revision. Do not repeat the action that opened it.`].filter(Boolean).join(" "),
      outcome: {
        state: "uncertain" as const,
        ...(check?.expect ? { verified: false } : {}),
        evidence: [`${dialog.type} dialog open`],
      },
      ...(check?.expect && !check.actionError ? { error: "Verification failed. A dialog is open." } : {}),
    };
  }

  async #screenshot(signal: AbortSignal) {
    const generation = this.#generation;
    const refuse = (error: string) => ({
      session: this.session, revision: this.#generation, error, refused: true as const, completed: 0,
    });
    const check = async () => {
      const scans = await this.page.scan(signal);
      signal.throwIfAborted();
      if (!this.trusted || generation !== this.#generation) {
        throw new ScreenshotRefused("Page changed. Observe again before the screenshot.");
      }
      refuseSensitive(scans, text => this.#recentSecrets.reveals(text));
      return scans[0]?.document;
    };
    try {
      const before = await check();
      const picture = await this.page.screenshot(signal);
      const bytes = Buffer.byteLength(picture.data, "base64");
      if (bytes > MAX_SCREENSHOT_BYTES) throw new ScreenshotRefused("Screenshot refused. The image exceeds 1 MiB.");
      if (await check() !== before) throw new ScreenshotRefused("Page changed. Observe again before the screenshot.");
      return {
        session: this.session, revision: generation, completed: 0, url: this.#redacted(pageUrl(this.page.url())),
        screenshot: { mimeType: picture.mimeType, bytes, area: "viewport" as const }, picture,
      };
    } catch (error) {
      if (signal.aborted) return refuse("Control changed.");
      if (generation !== this.#generation) return refuse("Page changed. Observe again before the screenshot.");
      return refuse(error instanceof ScreenshotRefused ? error.message : "Screenshot failed. Observe again.");
    }
  }

  async observe(mode: ViewMode = "full", offset = 0, find?: string, signal?: AbortSignal, check?: ObserveCheck) {
    this.#view.refs.clear();
    this.#dialog = undefined;
    const raw = await this.#settle(signal, check?.settled ?? false);
    if ("dialog" in raw) return this.#pausedBy(raw.dialog, check);
    const generation = ++this.#generation;
    const tree = this.#redactor.active ? this.#redactor.redact(raw.tree) : raw.tree;
    const title = this.#redactor.active ? this.#redactor.redact(raw.title) : raw.title;
    const truncated = raw.truncated;
    const rawUrl = this.page.url();
    const cleanUrl = pageUrl(rawUrl);
    const meta = {
      url: this.#redactor.active ? this.#redactor.redact(cleanUrl) : cleanUrl,
      title: pageTitle(title),
    };
    const current = new URL(rawUrl);
    const signals: SignalContext = {
      requestedPath: check?.requestedPath,
      httpStatus: this.page.httpStatus,
      challenge: this.page.challenge,
      embedded: raw.embedded,
      truncated,
      actionError: check?.actionError,
      pathname: current.pathname,
      fullTitle: title,
      expect: check?.expect,
    };
    const rendered = this.#view.render(tree, generation, mode, offset, find, meta, signals, check?.maxChars);
    if (raw.loading && rendered.outcome) rendered.outcome = withLoading(rendered.outcome, raw.loading, check?.expect);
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
    const challengeNotice = this.#inChallenge && (raw.embedded || !this.notice)
      ? "Leave this session open. Ask the user to complete verification at https://browsa.triiq.xyz and hand back. Held for 30 minutes without polling."
      : undefined;
    const news = this.page.news;
    this.page.clearNews();
    const loadingNotice = raw.loading
      ? `Page still loading (${raw.loading}). Content may be missing. Observe again or use waitFor.`
      : undefined;
    const notices = [news, this.notice, challengeNotice, challengeNotice ? undefined : loadingNotice].filter(Boolean).join(" ");
    const error = !check?.actionError && rendered.outcome?.verified === false
      ? verificationError(rendered.outcome, check?.completed ?? 0)
      : undefined;
    return {
      session: this.session,
      revision: generation,
      notice: notices || (truncated ? "Large page. Browser snapshot truncated." : undefined) || resumeNotice,
      ...(raw.loading ? { loading: raw.loading } : {}),
      ...(resumeDropped ? { resumeDropped } : {}),
      ...rendered,
      ...(error ? { error } : {}),
    };
  }

  async #observeAfterRun(mode: ViewMode = "full", offset = 0, find?: string, signal?: AbortSignal, check?: ObserveCheck) {
    const deadline = Date.now() + OBSERVE_RETRY_MS;
    for (let attempt = 1; ; attempt++) {
      try {
        return await this.observe(mode, offset, find, signal, check);
      } catch (error) {
        const stop = () => signal?.aborted || !this.trusted || this.page.isClosed();
        if (stop() || error instanceof TabClosedError || (attempt > 1 && Date.now() >= deadline)) throw error;
        await delay(100, undefined, signal ? { signal } : {});
        if (stop()) throw error;
      }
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

  async run(
    { steps = [], navigate, secret, dialog, screenshot, diagnose, tab, download, revision, mode, find, offset, waitFor, expect, maxChars }: Run,
    signal: AbortSignal,
    secrets?: { resolve: ResolveSecret; owner: { profile: string; identity: string } },
  ) {
    if (!this.trusted && !this.#canRecoverWith(navigate) && !tab) return this.#blocked(0);
    const downloadNeedsRevision = Boolean(download && typeof download === "object" && "ref" in download);
    if ((steps.length || navigate || secret || dialog || downloadNeedsRevision || (tab && tab !== "list") || (screenshot && revision !== undefined)) && revision !== this.#generation) {
      return {
        session: this.session, revision: this.#generation,
        error: "Actions require the latest revision. Observe again.", refused: true as const, completed: 0,
      };
    }
    if (screenshot) return this.#screenshot(signal);
    const observedDialog = this.#dialog;
    if (dialog && !observedDialog) {
      return {
        session: this.session, revision: this.#generation,
        error: "No observed dialog. Observe again.", refused: true as const, completed: 0,
      };
    }
    if (steps.some(item => item.ref !== undefined && !this.#view.refs.has(item.ref))) {
      return {
        session: this.session, revision: this.#generation,
        error: "Stale reference. Observe again.", refused: true as const, completed: 0,
      };
    }
    if (secret && secret !== "list" && !this.#view.refs.has(secret.ref)) {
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
    for (const item of steps) {
      if (item.action === "upload" && "file" in item && !await resolveStagedUpload(this.uploadsDir, item.file)) {
        return {
          session: this.session, revision: this.#generation,
          error: "Unknown staged file. Upload it to this session first.", refused: true as const, completed: 0,
        };
      }
    }
    let completed = 0;
    let error: string | undefined;
    let refused = false;
    let uncertain = false;
    const shapeBefore = this.#lastShape;
    let tabs: Awaited<ReturnType<BrowsePage["tabs"]>> | undefined;
    let file: DownloadChunk | DownloadEntry | undefined;
    let downloads: DownloadEntry[] | undefined;
    const diagnostics = () => (diagnose ? { network: this.page.diagnostics() } : {});
    if (secret) {
      if (!secrets) {
        return {
          session: this.session, revision: this.#generation,
          error: "Secret fill unavailable (no_bridge).", refused: true as const, completed, ...diagnostics(),
        };
      }
      if (secret === "list") {
        const result = { session: this.session, revision: this.#generation, completed };
        const logins = await this.page.listLogins(secrets.owner, secrets.resolve, signal).catch(() => undefined);
        if (!logins || revision !== this.#generation) {
          return { ...result, error: "Login list unavailable. Check the worker and observe again.", refused: true as const };
        }
        return { ...result, logins };
      }
      const targetRef = this.#view.refs.get(secret.ref)!;
      try {
        const result = await this.page.fillSecret(targetRef, secret, secrets.owner, secrets.resolve, signal, this.#onSecretFill);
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
    } else if (dialog && observedDialog) {
      this.#dialog = undefined;
      try {
        await this.page.answerDialog(observedDialog, dialog, signal);
        completed = 1;
      } catch (err) {
        if (err instanceof PreInputError) refused = true;
        else uncertain = true;
        error = err instanceof PreInputError ? err.message
          : "Outcome unknown. The dialog may have been answered. Observe before continuing.";
      }
    } else if (tab) {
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
        if (download === "list") {
          downloads = await this.page.listDownloads();
        } else if ("ref" in download) {
          const targetRef = this.#view.refs.get(download.ref)!;
          file = await this.page.clickDownload(targetRef, signal);
          completed = 1;
        } else {
          file = await this.page.readDownload(download.name, download.offset ?? 0);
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
      this.invalidate();
      try {
        await this.page.navigate(url?.href ?? "back", signal);
      } catch (err) {
        if (err instanceof PreInputError) refused = true;
        else uncertain = true;
        error = err instanceof PreInputError ? err.message : "Navigation failed. Inspect the page before retrying.";
      }
      this.#changedAt = Date.now();
    } else {
      try {
        for (const item of steps) {
          signal.throwIfAborted();
          const previous = steps[completed - 1];
          if (previous?.action === "click" || previous?.action === "press") {
            const readiness = await this.#readiness(signal, true);
            if (readiness && "challenge" in readiness) {
              uncertain = true;
              error = "Verification required. Remaining actions skipped.";
              break;
            }
          }
          const target = item.ref !== undefined ? this.#view.refs.get(item.ref) : undefined;
          if (item.ref !== undefined && !target) {
            if (completed === 0) refused = true;
            else uncertain = true;
            error = "Page changed. Remaining actions skipped.";
            break;
          }
          await this.page.act(item, target, signal);
          completed++;
          if (this.page.interrupted) {
            if (completed < steps.length) {
              uncertain = true;
              error = "Batch interrupted. Inspect the page before continuing.";
            }
            break;
          }
        }
      } catch (err) {
        if (err instanceof PreInputError) {
          if (completed === 0) refused = true;
          else uncertain = true;
          error = completed === 0 ? err.message : `${err.message} Remaining actions skipped.`;
        } else {
          uncertain = true;
          error = "Outcome unknown. The action may have succeeded. Call run with the same session and no steps to check before retrying.";
        }
      }
    }
    if (completed && (steps.length || secret || dialog)) {
      this.#changedAt = Date.now();
      this.#clickedFrom = dialog || steps[completed - 1]?.action === "click" || steps[completed - 1]?.action === "press" ? shapeBefore : undefined;
    }
    if (waitFor && !error && !signal.aborted && this.trusted) {
      const readiness = await this.#readiness(signal);
      const state = waitFor.state ?? "visible";
      try {
        if (readiness && "challenge" in readiness) {
          uncertain = true;
          error = "Verification required. Skipped waitFor.";
        } else {
          if (this.page.paused) throw new Error("Dialog open");
          await this.page.wait(waitFor, signal);
        }
      } catch {
        uncertain = true;
        error = this.page.paused
          ? "A dialog is open, so waitFor was not met. Answer the dialog first."
          : state === "hidden"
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
    const wantsObserve = mode !== undefined || find !== undefined || offset !== undefined || waitFor !== undefined || expect !== undefined || maxChars !== undefined;
    const isMetadataQuery = tab === "list" || download === "list" || Boolean(download && typeof download === "object" && "name" in download);
    if (isMetadataQuery && !wantsObserve) {
      return finalize({
        session: this.session,
        revision: this.#generation,
        completed,
        ...(tabs ? { tabs } : {}),
        ...(file ? { file } : {}),
        ...(downloads ? { downloads } : {}),
        ...(this.page.news ? { notice: this.page.news } : {}),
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
      maxChars,
      settled: waitFor !== undefined,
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
    } catch (err) {
      if (!this.trusted) return finalize({ ...this.#blocked(completed), tabs, ...diagnostics() });
      return finalize({
        ...diagnostics(), tabs, session: this.session, revision: this.#generation,
        error: err instanceof TabClosedError ? err.message
          : "Observation failed. Call run with the same session and no steps before retrying any actions.",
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
