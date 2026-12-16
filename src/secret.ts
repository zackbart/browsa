import { z } from "zod";
import { secretField, secretItem, type ResolveSecret, type SecretField, type SecretRefusal } from "./credentials.ts";
import { allowedUrl } from "./network.ts";

export const secretInput = z.strictObject({
  ref: z.string().regex(/^\d+\.\d+$/),
  item: secretItem,
  field: secretField,
});

export type SecretInput = z.infer<typeof secretInput>;

export type SecretCheck = {
  ok: boolean;
  reason?: string;
};

export type SecretTarget = {
  currentUrl(): Promise<string>;
  inspect(ref: string, expectedOrigin: string, field: SecretField, allowLoopback: boolean): Promise<SecretCheck>;
  fill(ref: string, value: string): Promise<void>;
  allowLoopback: boolean;
  sites?: ReadonlySet<string> | undefined;
};

export function inspectSecretField(element: unknown, input: { expectedOrigin: string; field: SecretField; allowLoopback: boolean }): SecretCheck {
  if (window !== top) return { ok: false, reason: "frame_denied" };
  if (!element || !(element instanceof HTMLInputElement)) return { ok: false, reason: "wrong_field_type" };
  if (element.ownerDocument !== document) return { ok: false, reason: "frame_denied" };
  if (location.origin !== input.expectedOrigin) return { ok: false, reason: "origin_mismatch" };
  if (!isSecureContext && !(input.allowLoopback && location.hostname === "127.0.0.1")) {
    return { ok: false, reason: "insecure_context" };
  }
  if (!element.isConnected || element.disabled || element.readOnly || !element.checkVisibility() || !element.getClientRects().length) {
    return { ok: false, reason: "not_editable" };
  }
  if (element.closest('[role="search"]')) return { ok: false, reason: "wrong_field_type" };
  const form = element.form;
  if (form) {
    const sameOriginAction = (raw: string | null) => {
      const action = raw?.trim();
      if (!action) return true;
      try {
        return new URL(action, document.baseURI).origin === location.origin;
      } catch {
        return false;
      }
    };
    if (!sameOriginAction(form.getAttribute("action"))) return { ok: false, reason: "cross_origin_form" };
    for (const candidate of document.querySelectorAll("button[formaction], input[formaction]")) {
      const submitter =
        (candidate instanceof HTMLButtonElement && candidate.type === "submit") ||
        (candidate instanceof HTMLInputElement && (candidate.type === "submit" || candidate.type === "image"));
      if (!submitter || candidate.form !== form) continue;
      if (!sameOriginAction(candidate.getAttribute("formaction"))) return { ok: false, reason: "cross_origin_form" };
    }
  }
  const type = (element.type || "text").toLowerCase();
  const autocomplete = (element.autocomplete || "").toLowerCase().trim().split(/\s+/).filter(Boolean);
  if (input.field === "password") {
    if (type !== "password") return { ok: false, reason: "wrong_field_type" };
  } else if (input.field === "username") {
    if (!["text", "email", "tel"].includes(type)) return { ok: false, reason: "wrong_field_type" };
  } else if (input.field === "otp") {
    const allowed = ["text", "tel", "number", "password"].includes(type);
    const nonOtpAutocomplete = autocomplete.some(token =>
      token === "postal-code" || token === "transaction-amount" || token === "street-address" ||
      token === "username" || token === "email" || token.startsWith("cc-") || token.startsWith("bday") || token.startsWith("tel"),
    );
    const labels = Array.from(element.labels ?? [], label => label.textContent ?? "");
    const rawMeta = [element.name, element.id, element.placeholder, element.getAttribute("aria-label"), ...labels]
      .filter(Boolean).join(" ");
    const meta = rawMeta.replace(/([a-z])([A-Z])/g, "$1 $2").replace(/[^a-zA-Z0-9]+/g, " ").trim();
    const nonOtpMeta = /\b(?:zip|postal|postcode|amount|price|qty|quantity|total|subtotal|balance|salary|income|cost|fee|tax|tip|donation|coupon|promo|voucher|discount|referral|gift|card|cvv|cvc|csc|iban|routing|swift|bic|sort code|area code|country code|dial code|phone|mobile|search|query|order|invoice|tracking|sku|isbn|ssn|ein|tin)\b/i.test(meta);
    const otpHint = autocomplete.includes("one-time-code") || (
      !nonOtpAutocomplete && !nonOtpMeta &&
      /\b(?:otp|totp|2fa|mfa|passcode|one time|two step|two factor|multi factor|code|pin|token)\b/i.test(meta)
    );
    if (!allowed || !otpHint) return { ok: false, reason: "wrong_field_type" };
  } else {
    return { ok: false, reason: "wrong_field_type" };
  }
  return { ok: true };
}

export function hasVisibleSecretInput(): boolean {
  if (window !== top) return true;
  for (const element of document.querySelectorAll("input")) {
    if (!(element instanceof HTMLInputElement)) continue;
    if (!element.isConnected || !element.checkVisibility() || !element.getClientRects().length) continue;
    if (!element.value) continue;
    const type = (element.type || "text").toLowerCase();
    if (type === "password") return true;
    const autocomplete = (element.autocomplete || "").toLowerCase().trim().split(/\s+/).filter(Boolean);
    if (autocomplete.includes("current-password") || autocomplete.includes("new-password") || autocomplete.includes("one-time-code")) {
      return true;
    }
    const labels = Array.from(element.labels ?? [], label => label.textContent ?? "");
    const rawMeta = [element.name, element.id, element.placeholder, element.getAttribute("aria-label"), ...labels]
      .filter(Boolean).join(" ");
    const meta = rawMeta.replace(/([a-z])([A-Z])/g, "$1 $2").replace(/[^a-zA-Z0-9]+/g, " ").trim();
    const nonSecret = /\b(?:zip|postal|postcode|amount|price|qty|quantity|total|subtotal|balance|salary|income|cost|fee|tax|tip|donation|coupon|promo|voucher|discount|referral|gift|card|cvv|cvc|csc|iban|routing|swift|bic|sort code|area code|country code|dial code|phone|mobile|search|query|order|invoice|tracking|sku|isbn|ssn|ein|tin)\b/i.test(meta);
    if (nonSecret) continue;
    if (/\b(?:password|passcode|passwd|pwd|pass|otp|totp|2fa|mfa|one time|two step|two factor|multi factor|code|pin|token)\b/i.test(meta)) {
      return true;
    }
  }
  return false;
}

export async function performSecretFill(
  target: SecretTarget,
  targetRef: string,
  input: SecretInput,
  owner: { identity: string; profile: string },
  resolve: ResolveSecret,
  signal: AbortSignal,
  onBeforeFill?: (secret: string, url: string) => void,
): Promise<{ ok: true; redact?: string } | { ok: false; reason: string }> {
  if (/^f\d+a\d+$/.test(targetRef)) return { ok: false, reason: "frame_denied" };
  const rawUrl = await target.currentUrl();
  const url = allowedUrl(rawUrl, target.sites);
  if (!url) return { ok: false, reason: "origin_denied" };
  if (url.protocol !== "https:" && !(target.allowLoopback && url.hostname === "127.0.0.1")) {
    return { ok: false, reason: "insecure_context" };
  }
  const pre = await target.inspect(targetRef, url.origin, input.field, target.allowLoopback);
  if (!pre.ok) return { ok: false, reason: pre.reason ?? "wrong_field_type" };
  signal.throwIfAborted();
  let refusal: SecretRefusal | undefined;
  const resolved = await resolve({
    identity: owner.identity,
    profile: owner.profile,
    origin: url.origin,
    item: input.item,
    field: input.field,
  }, signal, reason => { refusal = reason; });
  if (!resolved) return { ok: false, reason: refusal ?? "rule_denied" };
  if (resolved.origin !== url.origin) return { ok: false, reason: "origin_denied" };
  if (input.field === "otp" && !/^\d{6,8}$/.test(resolved.value)) return { ok: false, reason: "vault_failed" };
  signal.throwIfAborted();
  const latestUrl = await target.currentUrl();
  if (!URL.canParse(latestUrl) || new URL(latestUrl).origin !== resolved.origin) {
    return { ok: false, reason: "origin_mismatch" };
  }
  const post = await target.inspect(targetRef, resolved.origin, input.field, target.allowLoopback);
  if (!post.ok) return { ok: false, reason: post.reason ?? "not_editable" };
  signal.throwIfAborted();
  if (input.field !== "username") onBeforeFill?.(resolved.value, latestUrl);
  await target.fill(targetRef, resolved.value);
  return input.field === "username" ? { ok: true } : { ok: true, redact: resolved.value };
}

export function redactValue(value: unknown, secret: string): unknown {
  if (!secret) return value;
  if (typeof value === "string") return value.includes(secret) ? value.replaceAll(secret, "[redacted]") : value;
  if (Array.isArray(value)) return value.map(item => redactValue(item, secret));
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value)) out[key] = redactValue(entry, secret);
    return out;
  }
  return value;
}

const REDACT_TTL_MS = 60_000;
const MAX_REDACT_ENTRIES = 4;

type RedactEntry = {
  value: string;
  origin: string;
  pathname: string;
  expiresAt: number;
  timer: NodeJS.Timeout;
};

export class SecretRedactor {
  #entries: RedactEntry[] = [];
  #ttlMs: number;

  constructor(ttlMs = REDACT_TTL_MS) {
    this.#ttlMs = ttlMs;
  }

  add(value: string, url: string) {
    if (!value) return;
    let origin = "";
    let pathname = "";
    if (URL.canParse(url)) {
      const parsed = new URL(url);
      origin = parsed.origin;
      pathname = parsed.pathname;
    }
    this.#pruneExpired();
    const existing = this.#entries.findIndex(entry => entry.value === value);
    if (existing >= 0) {
      clearTimeout(this.#entries[existing]!.timer);
      this.#entries.splice(existing, 1);
    }
    while (this.#entries.length >= MAX_REDACT_ENTRIES) {
      const oldest = this.#entries.shift();
      if (oldest) clearTimeout(oldest.timer);
    }
    const entry: RedactEntry = {
      value,
      origin,
      pathname,
      expiresAt: Date.now() + this.#ttlMs,
      timer: setTimeout(() => {
        const index = this.#entries.indexOf(entry);
        if (index >= 0) this.#entries.splice(index, 1);
      }, this.#ttlMs).unref(),
    };
    this.#entries.push(entry);
  }

  #pruneExpired() {
    const now = Date.now();
    this.#entries = this.#entries.filter(entry => {
      if (entry.expiresAt > now) return true;
      clearTimeout(entry.timer);
      return false;
    });
  }

  pruneForUrl(url: string) {
    this.#pruneExpired();
    if (!URL.canParse(url)) {
      this.clear();
      return;
    }
    const { origin, pathname } = new URL(url);
    this.#entries = this.#entries.filter(entry => {
      if (entry.origin === origin && entry.pathname === pathname) return true;
      clearTimeout(entry.timer);
      return false;
    });
  }

  reveals(text: string) {
    this.#pruneExpired();
    const loose = (value: string) => value.toLowerCase().replace(/[^\p{L}\p{N}]/gu, "");
    const looseText = loose(text);
    return this.#entries.some(({ value }) =>
      text.includes(value) || (loose(value).length >= 4 && looseText.includes(loose(value))));
  }

  get active() {
    this.#pruneExpired();
    return this.#entries.length > 0;
  }

  redact<T>(value: T): T {
    this.#pruneExpired();
    let current: unknown = value;
    for (const entry of this.#entries) {
      current = redactValue(current, entry.value);
    }
    return current as T;
  }

  clear() {
    for (const entry of this.#entries) clearTimeout(entry.timer);
    this.#entries = [];
  }
}
