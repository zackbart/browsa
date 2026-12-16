export const MAX_SCREENSHOT_BYTES = 1024 * 1024;

export type FrameScan = {
  document: number;
  sensitive: boolean;
  text: string | undefined;
  frames: number;
};

export class Picture {
  readonly data: string;
  readonly mimeType = "image/jpeg";
  constructor(data: string) {
    this.data = data;
  }
}

export class ScreenshotRefused extends Error {}

export function scanFrame(): FrameScan {
  const maxText = 80_000;
  const secretName = /\b(?:pass(?:word|code|phrase|wd)?|pwd|otp|totp|2fa|mfa|one time|two step|two factor|multi factor|(?:verification|security|login|sign in|access|backup|recovery|authenticator|auth) codes?|api key|secret|token)\b/i;
  const weakName = /\b(?:code|pin)\b/i;
  const ordinaryName = /\b(?:zip|postal|postcode|area|country|dial|sort|coupon|promo|voucher|discount|referral|gift|order|tracking|sku|product|currency|language|source)\b/i;
  const roots: (Document | ShadowRoot)[] = [document];
  const words: string[] = [];
  let length = 0;
  let frames = 0;
  let singles = 0;
  let sensitive = Boolean(document.querySelector("frameset"));
  const add = (value: string) => {
    length += value.length + 1;
    if (length <= maxText) words.push(value);
  };
  for (const root of roots) {
    for (const element of root.querySelectorAll("*")) {
      if (element.shadowRoot) roots.push(element.shadowRoot);
      if (element instanceof HTMLIFrameElement) frames++;
      if (!(element instanceof HTMLInputElement || element instanceof HTMLTextAreaElement)) continue;
      if (!element.value || !element.checkVisibility() || !element.getClientRects().length) continue;
      const type = element.type.toLowerCase();
      if (["button", "checkbox", "color", "file", "image", "radio", "range", "reset", "submit"].includes(type)) continue;
      add(element.value);
      if (element.maxLength === 1) singles++;
      const tokens = element.autocomplete.toLowerCase().split(/\s+/);
      const names = [
        element.name, element.id, element.placeholder, element.getAttribute("aria-label"), element.title,
        ...(element.getAttribute("aria-labelledby") ?? "").split(/\s+/).map(id => id && document.getElementById(id)?.textContent),
        ...Array.from(element.labels ?? [], label => label.textContent),
      ].filter(Boolean).join(" ").replace(/([a-z])([A-Z])/g, "$1 $2").replace(/[^a-zA-Z0-9]+/g, " ");
      if (
        type === "password" ||
        ["current-password", "new-password", "one-time-code"].some(token => tokens.includes(token)) ||
        secretName.test(names) || (weakName.test(names) && !ordinaryName.test(names))
      ) sensitive = true;
    }
    const nodes = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    const range = document.createRange();
    while (nodes.nextNode()) {
      const value = nodes.currentNode.nodeValue?.trim();
      if (!value || !nodes.currentNode.parentElement?.checkVisibility()) continue;
      range.selectNodeContents(nodes.currentNode);
      const box = range.getBoundingClientRect();
      if (box.bottom < 0 || box.right < 0 || box.top > innerHeight || box.left > innerWidth) continue;
      add(value);
    }
  }
  return {
    document: performance.timeOrigin,
    sensitive: sensitive || singles >= 4,
    text: length <= maxText ? words.join(" ") : undefined,
    frames,
  };
}

const disclosedCredential = /\b(?:pass(?:word|code|phrase|wd)|pwd|otp|totp|one[- ]time (?:code|password|passcode)|(?:verification|security|login|sign[- ]in|access|backup|recovery|authenticator) codes?|(?:api|access|secret|private) (?:key|token))\b(?:\s*(?:\bis\b|\bare\b|[:=])\s*(?=\S*\d)\S{4,}|\s+\d{4,10}\b|\s+\d{3}[ -]\d{3}\b)/i;

export function refuseSensitive(scans: readonly FrameScan[], revealsRecent: (text: string) => boolean) {
  if (scans.some(scan => scan.text === undefined)) {
    throw new ScreenshotRefused("Screenshot refused. This page has too much visible text to check for secrets.");
  }
  const text = scans.map(scan => scan.text).join(" ");
  if (scans.some(scan => scan.sensitive) || disclosedCredential.test(text) || revealsRecent(text)) {
    throw new ScreenshotRefused("Screenshot refused. A password, code or recent secret may be visible. Use the text view.");
  }
}
