import type { Node } from "./view.ts";

type Loading = { reason: string; placeholder: boolean; text?: string };

export type Readiness = Loading | { challenge: "Turnstile" | "reCAPTCHA" | "hCaptcha" } | undefined;

export function pageReadiness(afterInput: boolean): Readiness {
  const visible = (element: Element | null) => Boolean(element?.checkVisibility({ opacityProperty: true, visibilityProperty: true }));
  const widget = (element: Element) => {
    if (!visible(element) || element.closest('.grecaptcha-badge, [aria-hidden="true"]')) return false;
    const rect = element.getBoundingClientRect();
    return rect.width >= 32 && rect.height >= 32 && rect.right > 0 && rect.bottom > 0 && rect.left < innerWidth;
  };
  for (const frame of document.querySelectorAll("iframe")) {
    if (!widget(frame)) continue;
    if (frame.matches('[id^="cf-chl-widget-"], [id^="cf-turnstile-"]')) return { challenge: "Turnstile" };
    const url = URL.parse(frame.src);
    if (!url) continue;
    const { hostname, pathname, searchParams } = url;
    if (hostname === "challenges.cloudflare.com" && pathname.startsWith("/cdn-cgi/challenge-platform/") &&
      pathname.split("/").includes("turnstile")) return { challenge: "Turnstile" };
    if (["www.google.com", "www.recaptcha.net", "recaptcha.net"].includes(hostname) &&
      /^\/recaptcha\/(?:api2|enterprise)\/(?:anchor|bframe)$/.test(pathname) &&
      !(pathname.endsWith("/anchor") && searchParams.get("size") === "invisible")) return { challenge: "reCAPTCHA" };
    if ((hostname === "hcaptcha.com" || hostname.endsWith(".hcaptcha.com")) && pathname.includes("/hcaptcha.html") &&
      (url.hash.includes("frame=challenge") || !url.hash.includes("size=invisible"))) return { challenge: "hCaptcha" };
  }
  const turnstile = '#turnstile_widget, .cf-turnstile, input[name="cf-turnstile-response"], iframe[id^="cf-chl-widget-"], iframe[id^="cf-turnstile-"]';
  for (const host of document.querySelectorAll(turnstile)) {
    const container = host instanceof HTMLInputElement ? host.parentElement : host;
    if (!container) continue;
    if (container.querySelector('input[name="cf-turnstile-response"][value]:not([value=""])')) continue;
    const standalone = container === host || container.matches("div") && container.childElementCount === 1;
    if (standalone && !container.querySelector("iframe") && widget(container)) {
      return { challenge: "Turnstile" };
    }
    if (!afterInput) continue;
    const form = host.closest("form") ?? document;
    if ([...form.querySelectorAll('input[type="password"]')].some(visible) &&
      [...form.querySelectorAll('button:disabled, button[aria-disabled=true], input[type=submit]:disabled')].some(button =>
        visible(button) && (button.matches('[type=submit], [aria-busy=true]') || /^(log|sign)\s*in$/i.test(button.textContent?.trim() ?? "")))) {
      return { challenge: "Turnstile" };
    }
  }
  const media = "img, svg, canvas, video, iframe, input, select, textarea, button, a";
  const blank = (element: Element) => !(element as HTMLElement).innerText.trim() && !element.querySelector(media);

  if ([...document.querySelectorAll('[aria-busy="true"]')].some(visible)) {
    return { reason: "busy region", placeholder: false };
  }
  if ([...document.querySelectorAll('progress:not([value]), [role="progressbar"]:not([aria-valuenow]):not(progress)')].some(visible)) {
    return { reason: "progress indicator", placeholder: false };
  }
  if (!document.body) return;
  const text = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
  const loadingText = /^(?:loading|please wait)(?:\s[^.…]{1,40})?\s*(?:\.{3}|…)$|^(?:loading|please wait)[.!]?$/i;
  const statusText = /^(?:still )?(?:checking|connecting|fetching|gathering|getting|initiali[sz]ing|looking up|one moment|preparing|processing|refreshing|retrieving|searching|setting up|starting|synchroni[sz]ing|syncing|updating|verifying|working on it)(?:\s[^.…]{1,40})?\s*(?:\.{3}|…)$/i;
  const emptyText = /^(?:(?:there(?:['’]s| is| are) |you(?:['’]ve| have) )?(?:currently )?(?:no|nothing)\b.*(?:yet|found|available|here|data|activity|history|to (?:show|display|see)|s)|you (?:do not|don['’]t|have not|haven['’]t)\b.*\b(?:any|yet)\b.*|.{1,40} (?:is|are) empty)$/i;
  const outside = "nav, header, footer, aside, [role=navigation], [role=banner], [role=contentinfo], [role=complementary]";
  const records = "td, li, article, [role=cell], [role=gridcell], [role=listitem], [role=article]";
  const sideColumns = (element: Element, region: Element) => {
    const columns: HTMLElement[] = [];
    for (let pane = element; pane !== region && pane.parentElement; pane = pane.parentElement) {
      const main = pane.getBoundingClientRect();
      for (const item of pane.parentElement.children) {
        const side = item.getBoundingClientRect();
        if (item instanceof HTMLElement && (side.right <= main.left + 1 || side.left >= main.right - 1) &&
          side.height >= innerHeight / 2 && side.width > 0 && side.width * 2 <= main.width) columns.push(item);
      }
    }
    return columns;
  };
  const sparse = (element: Element) => {
    const region = element.closest<HTMLElement>("main, [role=main], [role=dialog], dialog") ?? document.body;
    const aside = new Set([...region.querySelectorAll<HTMLElement>(outside), ...sideColumns(element, region)]);
    const skipped = [...aside].filter(item => ![...aside].some(outer => outer !== item && outer.contains(item)));
    return region.innerText.length - skipped.reduce((sum, item) => sum + item.innerText.length, 0) < 600 &&
      [...region.querySelectorAll(records)].every(item => item.contains(element) || skipped.some(outer => outer.contains(item)) || blank(item));
  };
  let provisional: Loading | undefined;
  while (text.nextNode()) {
    const value = (text.currentNode.nodeValue ?? "").trim();
    const parent = text.currentNode.parentElement;
    if (!value || value.length > 120 || !parent) continue;
    if (value.length < 80 && loadingText.test(value) && visible(parent)) return { reason: "loading text", placeholder: false };
    if (statusText.test(value) && !parent.closest("a, h1, h2, h3, h4, h5, h6, [role=heading]") && visible(parent)) {
      if (!parent.closest(records)) return { reason: "status text", placeholder: false };
      provisional ??= { reason: "status text", placeholder: true };
    } else if (!provisional && emptyText.test(value.split(/[.!]/)[0]!) &&
      !parent.closest("a, button, label, option, [role=button], " + outside) && visible(parent) && sparse(parent)) {
      provisional = { reason: "empty state may be provisional", placeholder: true, text: value };
    }
  }
  for (const table of document.querySelectorAll("table, [role=table], [role=grid]")) {
    if (!visible(table) || !table.querySelector("th, [role=columnheader]")) continue;
    const rows = [...table.querySelectorAll("tr, [role=row]")]
      .filter(row => row.querySelector("td, th[scope=row], [role=cell], [role=gridcell], [role=rowheader]"));
    if (rows.every(blank)) return { reason: "table without rows", placeholder: true };
  }
  for (const main of document.querySelectorAll("main, [role=main]")) {
    if (visible(main) && blank(main) && ![...main.querySelectorAll("*")].some(item => item.tagName.includes("-"))) {
      return { reason: "empty main region", placeholder: true };
    }
  }
  return provisional;
}

const structural = new Set(["generic", "main", "iframe", "document"]);

export function blankTree(nodes: readonly (Node | string)[]): boolean {
  return nodes.every(node => typeof node === "string"
    ? !node.trim()
    : structural.has(node.role) && !node.name?.trim() && !node.text?.trim() && blankTree(node.children ?? []));
}
