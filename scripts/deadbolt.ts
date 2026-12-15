import { execFileSync, spawn, spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { createInterface } from "node:readline";
import { setTimeout as delay } from "node:timers/promises";
import { z } from "zod";

const target = process.env.BROWSA_CONTAINER_NAME ?? "browsa-browsa-1";
const container = execFileSync("docker", ["container", "inspect", "--format", "{{.Id}}", target], { encoding: "utf8", env: { HOME: process.env.HOME, PATH: process.env.PATH } }).trim();
if (!/^[a-f0-9]{64}$/.test(container)) throw new Error("Missing Browsa container");
const command = ["exec", "-i", container, "node", "src/connector.ts"];
const path = z.string().max(500).regex(/^\/(?!\/)[^?#\\]*$/);
const job = z.strictObject({ id: z.uuid(), renew: z.literal(true).optional(), otpPath: path.optional(), identity: z.string(), profile: z.string(), url: z.string(), flow: z.enum(["form", "dialog"]) });
const rules = z.array(job.omit({ id: true }).extend({
  flow: z.enum(["form", "dialog"]).default("form"),
  item: z.string().regex(/^[a-zA-Z0-9_-]{4,64}$/),
  landing: path,
  url: z.url({ protocol: /^https$/ }).refine(raw => {
    const url = new URL(raw);
    return raw === url.origin + url.pathname && !url.port;
  }),
}));

function deliver(id: string, landing?: string, flow?: string, otpPath?: string, reason?: string) {
  if (reason) process.stderr.write("Sign-in refused (" + reason + ").\n");
  const code = flow === "otp" ? process.env.LOGIN_OTP : undefined;
  const account = landing && flow !== "otp" ? { otpPath, username: process.env.LOGIN_USER, password: process.env.LOGIN_PASSWORD, landing, flow } : undefined;
  const result = spawnSync("docker", command, {
    input: JSON.stringify({ id, account, code, reason }) + "\n", stdio: ["pipe", "ignore", "ignore"], timeout: 3000,
    env: { HOME: process.env.HOME, PATH: process.env.PATH },
  });
  if (result.status !== 0) process.exitCode = 1;
}

function authorize(line: string, file: string) {
  const { id, profile, identity, url, flow, otpPath, renew } = job.parse(JSON.parse(line));
  const deny = (reason: string) => deliver(id, undefined, undefined, undefined, reason);
  let allowed;
  try {
    allowed = rules.parse(JSON.parse(readFileSync(file, "utf8"))).filter(rule =>
      profile === rule.profile && identity === rule.identity && url === rule.url && flow === rule.flow);
  } catch {
    return deny("invalid_rules");
  }
  const rule = allowed[0];
  if (!rule || allowed.length !== 1 || new URL(url).pathname === rule.landing ||
      (renew && !rule.renew) || (otpPath && (flow !== "dialog" || otpPath !== rule.otpPath))) return deny("rule_denied");
  const ref = "deadbolt://agents/" + rule.item;
  const fields = otpPath ? ["--env", "LOGIN_OTP=" + ref + "/otp"] :
    ["--env", "LOGIN_USER=" + ref + "/username", "--env", "LOGIN_PASSWORD=" + ref + "/password"];
  const child = spawnSync("deadbolt", ["run", ...fields, "--", process.execPath, import.meta.filename, "deliver",
    id, rule.landing, otpPath ? "otp" : rule.flow, ...(rule.otpPath ? [rule.otpPath] : [])], {
    stdio: "ignore", timeout: 8000,
    env: { PATH: process.env.PATH, HOME: process.env.HOME, XDG_RUNTIME_DIR: process.env.XDG_RUNTIME_DIR,
      BROWSA_CONTAINER_NAME: container, DEADBOLT_NO_UI: "1" },
  });
  if (child.status !== 0) deny("vault_failed");
}

if (process.argv[2] === "deliver") {
  deliver(z.uuid().parse(process.argv[3]), process.argv[4], process.argv[5], process.argv[6]);
} else {
  const file = process.argv[2];
  if (!file) throw new Error("Pass a private JSON file of login rules.");
  const persistent = process.argv[3] === "--watch";
  let stopping = false;
  let disconnect = () => {};
  function stop() {
    stopping = true;
    disconnect();
  }
  process.once("SIGTERM", stop);
  process.once("SIGINT", stop);
  do {
    const watch = spawn("docker", [...command, "watch"], { stdio: ["pipe", "pipe", "inherit"] });
    disconnect = () => { watch.stdin.end(); };
    for await (const line of createInterface({ input: watch.stdout })) {
      if (stopping) break;
      try {
        authorize(line, file);
      } catch {
        process.stderr.write("Sign-in refused. Check the local rules file.\n");
      }
    }
    if (!persistent || stopping) break;
    await delay(2000);
  } while (!stopping);
}
