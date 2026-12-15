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

async function dialogForm(_: unknown, input: { url: string; username?: string; password?: string }) {
  if (window !== top || location.href !== input.url || !isSecureContext) return false;
  const form = document.querySelector('input[autocomplete="current-password"]')?.closest("form");
  if (!form || form.action !== input.url || document.querySelectorAll('input[type="password"]').length !== 1) return false;
  const user = form.querySelector('input[type="email"][autocomplete="username"]');
  const password = form.querySelector('input[type="password"][autocomplete="current-password"]');
  const buttons = Array.from(form.querySelectorAll('button[type="submit"]')).filter(b => /^(?:log|sign)\s?in$/i.test(b.textContent.trim()));
  const button = buttons[0];
  if (!(user instanceof HTMLInputElement) || !(password instanceof HTMLInputElement) || !(button instanceof HTMLButtonElement) ||
      buttons.length !== 1 || form.querySelector('[autocomplete="one-time-code"]') ||
      document.querySelector('iframe[src*="captcha"],iframe[src*="challenges"]')) return false;
  if ([user, password, button].some(el => !el.checkVisibility() || !el.getClientRects().length)) return false;
  if ([user, password].some(el => el.form !== form || el.disabled || el.readOnly || el.value)) return false;
  if (!input.username || !input.password) return true;
  user.focus();
  if (!user.isConnected || user.form !== form || location.href !== input.url) return false;
  user.value = input.username;
  user.dispatchEvent(new Event("input", { bubbles: true }));
  user.dispatchEvent(new Event("change", { bubbles: true }));
  user.blur();
  if (password.type !== "password" || !password.isConnected || !form.contains(password) || location.href !== input.url) return false;
  password.focus();
  if (!password.isConnected || password.type !== "password" || password.form !== form || location.href !== input.url) return false;
  password.value = input.password;
  password.dispatchEvent(new Event("input", { bubbles: true }));
  password.dispatchEvent(new Event("change", { bubbles: true }));
  password.blur();
  for (let n = 0; n < 12; n++) {
    await new Promise(done => setTimeout(done, 250));
    if (!button.matches(":disabled")) break;
  }
  if (button.matches(":disabled") || !form.isConnected || button.form !== form || form.action !== input.url ||
      user.form !== form || password.form !== form || password.type !== "password" || !form.contains(button) || location.href !== input.url ||
      !form.checkValidity() || document.querySelector('iframe[src*="captcha"],iframe[src*="challenges"]')) return false;
  return !form.dispatchEvent(new SubmitEvent("submit", { bubbles: true, cancelable: true, submitter: button }));
}

function openDialog() {
  const buttons = Array.from(document.querySelectorAll("button")).filter(b =>
    b.checkVisibility() && /^(?:log\s?in|sign in)$/i.test(b.textContent.trim()));
  if (buttons.length !== 1 || buttons[0]!.form) return false;
  buttons[0]!.click();
  return true;
}

async function codeForm(_: unknown, input: { url: string; code?: string }) {
  if (window !== top || location.href !== input.url || !isSecureContext ||
      document.querySelector('iframe[src*="captcha"],iframe[src*="challenges"]')) return false;
  const fields = document.querySelectorAll('input[autocomplete="one-time-code"]');
  const field = fields[0];
  if (fields.length !== 1 || !(field instanceof HTMLInputElement) || !field.checkVisibility() ||
      !field.getClientRects().length || field.matches(":disabled") || field.readOnly || field.value) return false;
  const form = field.form;
  if (!form || form.action !== input.url || form.querySelector('input[type="password"]')) return false;
  const buttons = form.querySelectorAll('button[type="submit"]');
  const button = buttons[0];
  if (buttons.length !== 1 || !(button instanceof HTMLButtonElement) || !button.checkVisibility() ||
      !/^(verify|verify code|confirm|continue|sign in|log in)$/i.test(button.textContent.trim())) return false;
  if (!input.code) return true;
  field.value = input.code;
  field.dispatchEvent(new Event("input", { bubbles: true }));
  await new Promise(done => setTimeout(done, 150));
  if (!form.isConnected || field.form !== form || button.form !== form || button.disabled ||
      location.href !== input.url || form.action !== input.url || !form.checkValidity()) return false;
  return !form.dispatchEvent(new SubmitEvent("submit", { bubbles: true, cancelable: true, submitter: button }));
}

function failureCategory() {
  const text = document.body.innerText;
  if (document.querySelector('iframe[src*="captcha"],iframe[src*="challenges"]') ||
      /captcha|verify you are human|security check|verification required/i.test(text)) return "challenge";
  if (document.querySelector('input[autocomplete="one-time-code"]')) return "otp_required";
  if (/too many attempts|temporarily locked|try again later/i.test(text)) return "rate_limited";
  if (/incorrect|invalid (?:login|password|email|credentials)|does not match|couldn.t log you in/i.test(text)) return "rejected";
  if (document.querySelector('form :invalid,[aria-invalid="true"]')) return "validation";
  if (Array.from(document.querySelectorAll('[role="alert"]')).some(el => el.textContent.trim())) return "alert";
  if (document.querySelector('form button[type="submit"]:disabled')) return "disabled";
  return "unconfirmed";
}

export class LoginStatus {
  stage = "page";
  attempted = false;
  reason?: string;
}

export async function submitLogin(relay: Pick<Relay, "call">, tab: number, url: string, resolve: ResolveLogin,
  owner: { profile: string; identity: string }, signal: AbortSignal, status = new LoginStatus()) {
  const location = new URL(url);
  if (location.protocol !== "https:" || url !== location.origin + location.pathname) return;
  const evaluate = async (target: number, expression: string, arg?: object) => {
    signal.throwIfAborted();
    const result = await relay.call("eval", { tab: target, expression, arg, timeout: 22000 }, 24000);
    return result.structuredContent?.value === true;
  };
  status.stage = "unsupported_form";
  const form = submitForm.toString();
  const dialog = dialogForm.toString();
  const flow = await evaluate(tab, form, { url }) ? "form" : await evaluate(tab, dialog, { url }) ? "dialog" : undefined;
  if (!flow) return;
  status.stage = "authorization";
  const account = await resolve({ ...owner, url, flow }, signal, reason => { status.stage = reason; });
  if (!account || account.flow !== flow) return;
  status.stage = "invalid_landing";
  const next = new URL(account.landing, url);
  if (next.origin !== location.origin || next.href === url || next.href !== location.origin + account.landing) return;
  const input = { url, username: account.username, password: account.password };
  signal.throwIfAborted();
  if (flow === "form") {
    status.stage = "post";
    status.attempted = true;
    if (!await evaluate(tab, form, input)) throw new Error("Unconfirmed login");
    status.stage = "check_account";
    return next;
  }
  status.stage = "private_tab";
  const { structuredContent: page } = await relay.call("navigate", {
    url, allowedOrigins: [location.origin], waitUntil: "domcontentloaded", timeout: 20000,
  }, 24000);
  const privateTab = page?.tab;
  if (!privateTab || privateTab === tab) return;
  try {
    if (page.challenge?.status === "blocked") {
      status.stage = "challenge";
      return;
    }
    if (page.url !== url || (page.status && page.status >= 400)) return;
    status.stage = "open_dialog";
    let opened = false;
    for (const ms of [500, 1000, 2000, 3000, 4000, 5000]) {
      await delay(ms, undefined, { signal });
      if (await evaluate(privateTab, openDialog.toString())) {
        opened = true;
        break;
      }
    }
    if (!opened) return;
    status.stage = "dialog_not_ready";
    let ready = false;
    for (const ms of [700, 1500, 3000]) {
      await delay(ms, undefined, { signal });
      if (await evaluate(privateTab, dialog, { url })) {
        ready = true;
        break;
      }
    }
    if (!ready) return;
    status.stage = "fill";
    status.attempted = true;
    if (!await evaluate(privateTab, dialog, input)) throw new Error("Unconfirmed login");
    status.stage = "submitted";
    await relay.call("wait_for", {
      tab: privateTab, selector: 'input[type="password"]', state: "hidden", timeout: 18000,
    }, 21000);
    await delay(500, undefined, { signal });
    const otpUrl = location.origin + account.otpPath;
    const prompt = await relay.call("eval", { tab: privateTab, expression: failureCategory.toString(), arg: {} });
    const category = prompt.structuredContent?.value;
    if (category === "challenge" || category === "rate_limited" || category === "rejected") {
      status.reason = category;
      return;
    }
    if (category === "otp_required") {
      status.stage = "otp_required";
      if (!account.otpPath || !account.getCode || !await evaluate(privateTab, codeForm.toString(), { url: otpUrl })) return;
      const code = await account.getCode();
      if (!code || !/^\d{6,8}$/.test(code)) return;
      status.stage = "otp_attempted";
      if (!await evaluate(privateTab, codeForm.toString(), { url: otpUrl, code })) return;
      await relay.call("wait_for", {
        tab: privateTab, selector: 'input[autocomplete="one-time-code"]', state: "hidden", timeout: 10000,
      }, 13000);
    }
    status.stage = "check_account";
    return next;
  } catch (error) {
    const details = await relay.call("eval", { tab: privateTab, expression: failureCategory.toString(), arg: {} }).catch(() => undefined);
    const category = details?.structuredContent?.value;
    if (typeof category === "string" && ["challenge", "otp_required", "rate_limited", "rejected", "validation", "alert", "disabled"].includes(category)) {
      status.reason = category;
    }
    throw error;
  } finally {
    await relay.call("tabs", { action: "close", tab: privateTab });
  }
}
