import { z } from "zod";
import { allowedUrl } from "./network.ts";

export type Row = {
  role: string;
  label: string;
  description: string;
  ref: string | undefined;
  control: boolean;
  alert: boolean;
  content?: boolean | undefined;
  group: number | undefined;
};

type PageState = "signed_in" | "signed_out" | "expired" | "challenge" | "uncertain";

export const expectSpec = z.strictObject({
  signedIn: z.boolean().optional(),
  path: z.string().max(500).regex(/^\/(?!\/)[^?#\\]*$/).optional(),
  text: z.string().trim().min(1).max(250).optional(),
  absent: z.string().trim().min(1).max(250).optional(),
}).superRefine((value, ctx) => {
  if (value.signedIn === undefined && value.path === undefined && value.text === undefined && value.absent === undefined) {
    ctx.addIssue({ code: "custom", message: "expect requires at least one of signedIn, path, text, or absent." });
  }
});

export type Expect = z.infer<typeof expectSpec>;

export type Outcome = {
  state: PageState;
  verified?: boolean | undefined;
  httpStatus?: number | undefined;
  redirectedFrom?: string | undefined;
  evidence?: string[] | undefined;
};

export type SignalInput = {
  rows: readonly Row[];
  url: string;
  title: string;
  requestedPath?: string | undefined;
  httpStatus?: number | undefined;
  embedded?: string | undefined;
  challenge?: { status: string; recommendation: string } | undefined;
  truncated?: boolean | undefined;
  actionError?: string | undefined;
  pathname?: string | undefined;
  fullTitle?: string | undefined;
  expect?: Expect | undefined;
};

const authPathPattern = /(?:^|\/)(?:log[_-]?in|sign[_-]?in|auth(?:enticate|orize)?|sso|oauth2?|session\/new|consent)(?:\/|$)/i;
const verifyPathPattern = /(?:^|\/)(?:verify|mfa|2fa|two[-_]?(?:factor|step)|otp|challenge|captcha|checkpoint)(?:\/|$)/i;
const transientPathPattern = /(?:^|\/)(?:log[_-]?out|sign[_-]?out|callback|reset[_-]?password|forgot[_-]?password|magic[_-]?link|activate|confirm|redeem|invite|token|tokens|secret|code|ticket|nonce|redirect|return|finish|complete)(?:\/|$)/i;
const jwtSegmentPattern = /^eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/;
const paramSegmentPattern = /(?:^|[;&])(?:token|code|secret|key|auth|ticket|nonce|sig|signature|jwt)=/i;
const hexTokenSegmentPattern = /^[a-f0-9]{24,}$/i;
const opaqueTokenSegmentPattern = /^[A-Za-z0-9._~-]{32,}$/;
const safeSlugSegmentPattern = /^[a-z0-9]+(?:-[a-z0-9]+){2,}$/;

const botChallengePattern = /\b(?:verify you(?:'re| are) human|human verification|complete (?:the )?challenge|attention required|just a moment|checking your browser|cloudflare turnstile|are you a robot|i'?m not a robot|unusual traffic|solve (?:the )?(?:captcha|puzzle))\b/i;
const captchaOrCheckPattern = /\b(?:captcha|security check)\b/i;
const activeOtpPromptPattern = /\b(?:verification required|enter (?:the |your )?(?:verification |security |one[- ]?time |6[- ]?digit |8[- ]?digit )?code|approve (?:this )?sign[- ]?in|confirm your identity|verify (?:your )?(?:identity|code|login|sign[- ]?in))\b/i;
const multiFactorPattern = /\b(?:two|2|multi)[- ]?(?:step|factor) (?:verification|challenge|authentication)\b/i;
const multiFactorTitlePattern = /^(?:two|2|multi)[- ]?(?:step|factor) (?:verification|challenge|authentication)$/i;
const multiFactorRequiredPattern = /^(?:two|2|multi)[- ]?(?:step|factor) (?:verification|authentication) (?:is )?required(?: to (?:continue|proceed|(?:log|sign) in))?$/i;
const multiFactorInstructionPattern = /^(?:please )?(?:check your (?:phone|device|authenticator)|(?:enter|type|input) (?:the|your|a) .*\bcode\b|(?:use|open) your (?:authenticator|security key|passkey)\b.* to (?:continue|verify|finish|(?:log|sign) in)|approve (?:the|this) (?:notification|request|prompt))|\btap (?:yes|approve)\b|^(?:we|we['’]ve|we have) (?:just )?(?:sent|texted|emailed)\b.*\b(?:code|notification|prompt)\b|\bcode (?:was |has been )?sent to\b/i;
const otpInputPattern = /\b(?:one[- ]?time (?:code|passcode)|verification code|security code|authenticator code|two[- ]?(?:factor|step)|2fa|mfa|otp|totp|passcode)\b/i;
const nonOtpInputPattern = /\b(?:zip|postal|postcode|amount|price|qty|quantity|total|coupon|promo|voucher|discount|cvv|cvc|phone|mobile|search|query|order|invoice|tracking)\b/i;
const verifyPathHintPattern = /\b(?:verify|verification code|one[- ]?time|passcode|two[- ]?(?:factor|step)|2fa|mfa|otp|captcha|security check)\b/i;
const sessionEndedPattern = /^(?:(?:(?:your|the|this) )?(?:login )?session (?:has |is )?(?:expired|timed out|ended)|you(?:['’]ve| have| were| are)? (?:been )?(?:signed|logged) out|you(?:['’]re| are) (?:not|no longer) (?:signed|logged) in)(?: (?:due|because|after|of)\b.*)?$/i;
const loginRequiredPattern = /^(?:please (?:(?:log|sign) in|re-?authenticate)(?: again)?|(?:log|sign) in again|(?:authentication|log[\s-]?in|sign[\s-]?in) (?:is )?required|not signed in|(?:signed|logged) out)(?: to .+)?$/i;
const loginButtonPattern = /^(?:member )?(?:log|sign)\s*in(?:\s*(?:\/|or\b|again\b).*)?$/i;
const loginPromptPattern = /^(?:member )?(?:log|sign)[\s-]*in(?: (?:to|with|or|again|page)\b.*)?$/i;
const loginProviderPattern = /^(?:continue|(?:log|sign)\s*in) with \S/i;
const loginPathPattern = /(?:^|\/)(?:log|sign)[_-]?in(?:\/|$)/i;
const passwordInputPattern = /^(?:enter )?(?:your )?(?:account )?password\b/i;
const identifierInputPattern = /^(?:enter )?(?:your )?(?:e-?mail|user\s*(?:name|id)|phone|mobile)\b/i;
const signOutControlPattern = /^(?:sign|log)\s*(?:out|off)(?: (?:of\b|from\b|all\b|\().*)?$/i;
const headingOrDialogRoles = new Set(["dialog", "alertdialog", "heading"]);
const dialogRoles = new Set(["dialog", "alertdialog"]);
const promptRoles = new Set(["dialog", "alertdialog", "alert", "heading"]);
const nonPromptRoles = new Set(["link", "menuitem", "menuitemcheckbox", "menuitemradio", "tab", "row", "cell", "listitem", "article"]);

const MAX_EVIDENCE = 6;
const MAX_EVIDENCE_LENGTH = 120;

function cleanPathname(raw: string) {
  try {
    return new URL(raw, "https://browsa.invalid").pathname;
  } catch {
    return "/";
  }
}

function isAuthPath(pathname: string) {
  return authPathPattern.test(pathname);
}

function hasTokenSegment(pathname: string) {
  for (const raw of pathname.split("/")) {
    if (!raw) continue;
    let segment = raw;
    try {
      segment = decodeURIComponent(raw);
    } catch {
      return true;
    }
    if (jwtSegmentPattern.test(segment) || paramSegmentPattern.test(segment) || hexTokenSegmentPattern.test(segment)) {
      return true;
    }
    if (opaqueTokenSegmentPattern.test(segment) && !safeSlugSegmentPattern.test(segment)) {
      return true;
    }
  }
  return false;
}

export function reusablePath(pathname: string) {
  if (!pathname.startsWith("/") || pathname.startsWith("//") || /[?#\\]/.test(pathname)) return false;
  return !isAuthPath(pathname) && !verifyPathPattern.test(pathname) && !transientPathPattern.test(pathname) && !hasTokenSegment(pathname);
}

export function sanitizeResumeTarget(
  rawUrl: string,
  profileOrigin: string,
  sites?: ReadonlySet<string>,
): { ok: true; target: string; dropped: boolean } | { ok: false; reason: "path" | "origin" | "userinfo" } {
  if (!URL.canParse(rawUrl)) return { ok: false, reason: "origin" };
  const url = new URL(rawUrl);
  if (url.username || url.password) return { ok: false, reason: "userinfo" };
  const clean = `${url.origin}${url.pathname}`;
  if (!allowedUrl(clean, sites)) return { ok: false, reason: "origin" };
  if (profileOrigin && url.origin !== profileOrigin) return { ok: false, reason: "origin" };
  if (!reusablePath(url.pathname)) return { ok: false, reason: "path" };
  return {
    ok: true,
    target: profileOrigin ? url.pathname : clean,
    dropped: Boolean(url.search || url.hash),
  };
}

function clip(value: string) {
  const clean = value.replace(/\s+/g, " ").trim();
  return clean.length > MAX_EVIDENCE_LENGTH ? clean.slice(0, MAX_EVIDENCE_LENGTH - 1) + "…" : clean;
}

function addEvidence(list: string[], value: string | undefined) {
  if (!value || list.length >= MAX_EVIDENCE) return;
  const item = clip(value);
  if (item && !list.includes(item)) list.push(item);
}

function sentences(text: string) {
  return text.split(/[.!?,;](?:\s+|$)/).map(part => part.trim());
}

function titleSentences(title: string) {
  return title.split(/\s+[-|–—·•:]\s+/).flatMap(sentences);
}

function loginEvidence(rows: readonly Row[], title: string, pathname: string) {
  const prompt = titleSentences(title).some(part => loginPromptPattern.test(part)) ||
    rows.some(row => !row.content && headingOrDialogRoles.has(row.role) && sentences(row.label).some(part => loginPromptPattern.test(part)));
  const buttons = rows.filter(row => row.role === "button" && loginButtonPattern.test(row.label));
  const signedOut = rows.filter(row => {
    if (row.role === "textbox" && passwordInputPattern.test(row.label)) {
      return prompt || loginPathPattern.test(pathname) || buttons.some(button => Boolean(button.content) === Boolean(row.content));
    }
    if (row.content) return false;
    if (row.role === "textbox") return prompt && identifierInputPattern.test(row.label);
    return buttons.includes(row) || prompt && ["button", "link"].includes(row.role) && loginProviderPattern.test(row.label);
  }).map(row => row.description);
  return { prompt, signedOut };
}

export function assessPage(input: SignalInput): Outcome {
  const currentPath = input.pathname ?? cleanPathname(input.url);
  const title = input.fullTitle ?? input.title;
  const fromPath = input.requestedPath ? cleanPathname(input.requestedPath) : undefined;
  const redirected = Boolean(fromPath && fromPath !== currentPath);
  const isVerifyPath = verifyPathPattern.test(currentPath);

  const challengeEvidence: string[] = [];
  const expiryEvidence: string[] = [];
  const signedOutEvidence: string[] = [];
  const alertEvidence: string[] = [];
  const signedInEvidence = input.rows
    .filter(row => row.control && ["link", "button", "menuitem"].includes(row.role) && signOutControlPattern.test(row.label))
    .map(row => row.description);
  const ambientExpiryEvidence = signedInEvidence.length ? signedOutEvidence : expiryEvidence;

  if (input.embedded) addEvidence(challengeEvidence, input.embedded);
  if (input.challenge?.status === "blocked") {
    addEvidence(challengeEvidence, `challenge: ${input.challenge.recommendation}`);
  }
  if (input.httpStatus === 429) {
    addEvidence(challengeEvidence, "http 429");
  }
  const instructed = input.rows.some(row => (row.alert || !row.content && !nonPromptRoles.has(row.role)) &&
    sentences(row.label).some(part => multiFactorInstructionPattern.test(part)));
  const asksForFactor = (text: string) => multiFactorPattern.test(text) && (instructed || titleSentences(text).some(part =>
    multiFactorRequiredPattern.test(part) || loginPathPattern.test(currentPath) && multiFactorTitlePattern.test(part)));
  if (
    asksForFactor(title) ||
    botChallengePattern.test(title) ||
    captchaOrCheckPattern.test(title) ||
    activeOtpPromptPattern.test(title) ||
    (isVerifyPath && verifyPathHintPattern.test(title))
  ) {
    addEvidence(challengeEvidence, `title ${input.title}`);
  }

  if (input.httpStatus === 401) {
    addEvidence(expiryEvidence, "http 401");
  }
  if (titleSentences(title).some(part => sessionEndedPattern.test(part) || loginRequiredPattern.test(part))) {
    addEvidence(ambientExpiryEvidence, `title ${input.title}`);
  }

  for (const row of input.rows) {
    const inContent = Boolean(row.content) || nonPromptRoles.has(row.role);
    const isPrompt = row.alert || promptRoles.has(row.role);
    const isOtpInput = (row.role === "textbox" || row.role === "spinbutton") &&
      otpInputPattern.test(row.label) && !nonOtpInputPattern.test(row.label);
    if (isOtpInput) {
      addEvidence(challengeEvidence, row.description);
    } else if ((row.role === "checkbox" || row.role === "button") && (botChallengePattern.test(row.label) || /\bcaptcha\b/i.test(row.label))) {
      addEvidence(challengeEvidence, row.description);
    } else if (row.alert || !inContent) {
      if (botChallengePattern.test(row.label)) {
        addEvidence(challengeEvidence, row.description);
      } else if ((isPrompt || row.role === "text" || row.role === "paragraph") &&
        (captchaOrCheckPattern.test(row.label) || activeOtpPromptPattern.test(row.label) || asksForFactor(row.label))) {
        addEvidence(challengeEvidence, row.description);
      } else if (isVerifyPath && isPrompt && verifyPathHintPattern.test(row.label)) {
        addEvidence(challengeEvidence, row.description);
      }
    }
    if (!row.control) {
      const prompted = row.alert || dialogRoles.has(row.role);
      const parts = sentences(row.label);
      const sessionEnded = parts.some(part => sessionEndedPattern.test(part));
      if (prompted && (sessionEnded || parts.some(part => loginRequiredPattern.test(part)))) {
        addEvidence(expiryEvidence, row.description);
      } else if (!inContent && sessionEnded) {
        addEvidence(ambientExpiryEvidence, row.description);
      }
    }
    if (row.alert) addEvidence(alertEvidence, row.description);
  }

  const login = loginEvidence(input.rows, title, currentPath);
  for (const item of login.signedOut) addEvidence(signedOutEvidence, item);
  const redirectedToLogin = Boolean(
    redirected && fromPath && !isAuthPath(fromPath) && isAuthPath(currentPath) &&
    (login.prompt || login.signedOut.length) && !signedInEvidence.length,
  );
  if (redirectedToLogin) addEvidence(expiryEvidence, `redirected from ${fromPath} to ${currentPath}`);

  const hasChallenge = challengeEvidence.length > 0;
  const hasExpiry = expiryEvidence.length > 0;
  const hasSignedOut = signedOutEvidence.length > 0;
  const hasSignedIn = signedInEvidence.length > 0;
  const httpError = Boolean(input.httpStatus && input.httpStatus >= 400);

  let state: PageState;
  if (hasChallenge) state = "challenge";
  else if (hasExpiry) state = "expired";
  else if (input.actionError || input.truncated) state = "uncertain";
  else if (httpError) state = hasSignedOut ? "signed_out" : "uncertain";
  else if (hasSignedOut && hasSignedIn) state = "uncertain";
  else if (hasSignedOut) state = "signed_out";
  else if (hasSignedIn) state = "signed_in";
  else state = "uncertain";

  const evidence: string[] = [];
  const expectMatches: string[] = [];
  const expectFailures: string[] = [];
  let verified: boolean | undefined;

  if (input.expect) {
    const { signedIn, path, text, absent } = input.expect;
    if (path !== undefined && currentPath !== path) {
      expectFailures.push(`expected path ${path}, got ${currentPath}`);
    }
    if (text !== undefined) {
      const needle = text.toLowerCase();
      const matchedRow = input.rows.find(row => row.label.toLowerCase().includes(needle));
      if (matchedRow || title.toLowerCase().includes(needle)) {
        addEvidence(expectMatches, matchedRow ? matchedRow.description : `title ${input.title}`);
      } else {
        expectFailures.push("expected text not found");
      }
    }
    if (absent !== undefined) {
      const needle = absent.toLowerCase();
      if (input.truncated) expectFailures.push("cannot verify absence in a truncated snapshot");
      else if (!input.rows.length) expectFailures.push("cannot verify absence on an empty page");
      const unwantedRow = input.rows.find(row => row.label.toLowerCase().includes(needle));
      if (unwantedRow || title.toLowerCase().includes(needle)) {
        expectFailures.push(`unexpected text: ${unwantedRow ? unwantedRow.description : input.title}`);
      }
    }
    if (signedIn === true && state !== "signed_in") {
      expectFailures.push(`expected signed-in state, got ${state}`);
    } else if (signedIn === false && state !== "signed_out" && state !== "expired") {
      expectFailures.push(`expected signed-out state, got ${state}`);
    }
    verified = expectFailures.length === 0 && !input.actionError && !hasChallenge && !httpError && (!hasExpiry || signedIn === false);
  }

  for (const item of expectFailures) addEvidence(evidence, item);
  for (const item of challengeEvidence) addEvidence(evidence, item);
  for (const item of expiryEvidence) addEvidence(evidence, item);
  if (httpError && input.httpStatus) addEvidence(evidence, `http ${input.httpStatus}`);
  if (hasSignedOut && hasSignedIn) {
    addEvidence(evidence, signedOutEvidence[0]);
    addEvidence(evidence, signedInEvidence[0]);
  } else {
    for (const item of signedOutEvidence) addEvidence(evidence, item);
    for (const item of signedInEvidence) addEvidence(evidence, item);
  }
  for (const item of expectMatches) addEvidence(evidence, item);
  for (const item of alertEvidence) addEvidence(evidence, item);
  if (input.truncated) addEvidence(evidence, "snapshot truncated");
  if (input.actionError) addEvidence(evidence, input.actionError);

  const reportRedirect = Boolean(redirected && fromPath && (redirectedToLogin || hasChallenge || hasExpiry || expectFailures.length > 0));
  return {
    state,
    ...(verified !== undefined ? { verified } : {}),
    ...(httpError && input.httpStatus ? { httpStatus: input.httpStatus } : {}),
    ...(reportRedirect && fromPath ? { redirectedFrom: fromPath } : {}),
    ...(evidence.length ? { evidence } : {}),
  };
}

export function verificationError(outcome: Outcome, completed: number) {
  const detail = outcome.evidence?.[0];
  const base = detail
    ? `Verification failed (${outcome.state}): ${detail}.`
    : `Verification failed (${outcome.state}).`;
  if (completed > 0) {
    return `${base} ${completed} ${completed === 1 ? "action" : "actions"} ran. Inspect before retrying.`;
  }
  return base;
}
