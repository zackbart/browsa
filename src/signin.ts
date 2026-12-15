import { setTimeout as delay } from "node:timers/promises";
import type { Relay } from "./relay.ts";
import type { ResolveLogin } from "./credentials.ts";

function submitForm(_: unknown, input: { url: string; username?: string; password?: string }) {
  if (top !== window || location.href !== input.url || !isSecureContext) return false;
  const passwords = document.querySelectorAll('input[type="password"]');
  const password = passwords[0];
  if (passwords.length !== 1 || !(password instanceof HTMLInputElement) || !password.form) return false;
  const form = password.form;
  if (form.method !== "post" || form.action !== input.url || form.enctype !== "application/x-www-form-urlencoded") return false;
  const fields = Array.from(form.elements).filter((el): el is HTMLInputElement =>
    el instanceof HTMLInputElement && ["text", "email"].includes(el.type));
  const user = fields[0];
  if (fields.length !== 1 || !user || !user.name || !password.name || user.name === password.name) return false;
  if ([user, password].some(el => !el.checkVisibility() || !el.getClientRects().length || el.readOnly || el.matches(":disabled"))) return false;
  if (password.autocomplete === "new-password" || form.querySelector('[autocomplete="one-time-code"]') ||
      document.querySelector('iframe[src*="captcha"],iframe[src*="challenges"]')) return false;
  if (!input.username || !input.password) return true;
  const body = new URLSearchParams();
  for (const [key, value] of new FormData(form)) {
    if (typeof value !== "string") return false;
    body.append(key, value);
  }
  body.set(user.name, input.username);
  body.set(password.name, input.password);
  return fetch(input.url, {
    method: "POST", body, mode: "same-origin", credentials: "same-origin", redirect: "manual",
    cache: "no-store", signal: AbortSignal.timeout(20000),
  }).then(response => response.ok || response.type === "opaqueredirect");
}

function dialogForm(_: unknown, input: { url: string; username?: string; password?: string }) {
  if (window !== top || location.href !== input.url || !isSecureContext) return false;
  const form = document.querySelector('input[autocomplete="current-password"]')?.closest("form");
  if (!form || form.action !== input.url || document.querySelectorAll('input[type="password"]').length !== 1) return false;
  const user = form.querySelector('input[type="email"][autocomplete="username"]');
  const password = form.querySelector('input[type="password"][autocomplete="current-password"]');
  const buttons = Array.from(form.querySelectorAll('button[type="submit"]')).filter(b => /^log in$|^sign in$/i.test(b.textContent.trim()));
  const button = buttons[0];
  if (!(user instanceof HTMLInputElement) || !(password instanceof HTMLInputElement) || !(button instanceof HTMLButtonElement) ||
      buttons.length !== 1 || form.querySelector('[autocomplete="one-time-code"]') ||
      document.querySelector('iframe[src*="captcha"],iframe[src*="challenges"]')) return false;
  if ([user, password, button].some(el => !el.checkVisibility() || !el.getClientRects().length)) return false;
  if ([user, password].some(el => el.form !== form || el.disabled || el.readOnly || el.value)) return false;
  if (!input.username || !input.password) return true;
  user.value = input.username;
  user.dispatchEvent(new Event("input", { bubbles: true }));
  if (password.type !== "password" || !password.isConnected || !form.contains(password) || location.href !== input.url) return false;
  password.value = input.password;
  password.dispatchEvent(new Event("input", { bubbles: true }));
  if (!form.isConnected || !form.contains(button) || location.href !== input.url || !form.checkValidity()) return false;
  return !form.dispatchEvent(new SubmitEvent("submit", { bubbles: true, cancelable: true, submitter: button }));
}

function openDialog() {
  const buttons = Array.from(document.querySelectorAll("button")).filter(b =>
    b.checkVisibility() && /^(?:log\s?in|sign in)$/i.test(b.textContent.trim()));
  if (buttons.length !== 1 || buttons[0]!.form) return false;
  buttons[0]!.click();
  return true;
}

export async function submitLogin(relay: Pick<Relay, "call">, tab: number, url: string, resolve: ResolveLogin,
  owner: { profile: string; identity: string }, signal: AbortSignal) {
  const location = new URL(url);
  if (location.protocol !== "https:" || url !== location.origin + location.pathname) return;
  const evaluate = async (target: number, expression: string, arg?: object) => {
    signal.throwIfAborted();
    const result = await relay.call("eval", { tab: target, expression, arg, timeout: 22000 }, 24000);
    return result.structuredContent?.value === true;
  };
  const form = submitForm.toString();
  const dialog = dialogForm.toString();
  const flow = await evaluate(tab, form, { url }) ? "form" : await evaluate(tab, dialog, { url }) ? "dialog" : undefined;
  if (!flow) return;
  const account = await resolve({ ...owner, url, flow }, signal);
  if (!account || account.flow !== flow) return;
  const next = new URL(account.landing, url);
  if (next.origin !== location.origin || next.href === url || next.href !== location.origin + account.landing) return;
  const input = { url, username: account.username, password: account.password };
  if (flow === "form") {
    if (!await evaluate(tab, form, input)) throw new Error("Unconfirmed login");
    return next;
  }
  signal.throwIfAborted();
  const { structuredContent: page } = await relay.call("navigate", {
    url, allowedOrigins: [location.origin], waitUntil: "domcontentloaded", timeout: 20000,
  }, 24000);
  const privateTab = page?.tab;
  if (!privateTab || privateTab === tab) return;
  try {
    if (page.url !== url || page.challenge?.status === "blocked" || (page.status && page.status >= 400)) return;
    let opened = false;
    for (const ms of [500, 1000, 2000, 3000]) {
      await delay(ms, undefined, { signal });
      if (await evaluate(privateTab, openDialog.toString())) {
        opened = true;
        break;
      }
    }
    if (!opened) return;
    await delay(700, undefined, { signal });
    if (!await evaluate(privateTab, dialog, { url })) return;
    if (!await evaluate(privateTab, dialog, input)) throw new Error("Unconfirmed login");
    await relay.call("wait_for", {
      tab: privateTab, selector: 'input[type="password"]', state: "hidden", timeout: 18000,
    }, 21000);
    return next;
  } finally {
    await relay.call("tabs", { action: "close", tab: privateTab });
  }
}
