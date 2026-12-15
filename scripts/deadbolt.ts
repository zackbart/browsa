import { execFileSync, spawn, spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { createInterface } from "node:readline";
import { z } from "zod";

const target = process.env.BROWSA_CONTAINER_NAME ?? "browsa-browsa-1";
const container = execFileSync("docker", ["container", "inspect", "--format", "{{.Id}}", target], { encoding: "utf8", env: { HOME: process.env.HOME, PATH: process.env.PATH } }).trim();
if (!/^[a-f0-9]{64}$/.test(container)) throw new Error("Missing Browsa container");
const command = ["exec", "-i", container, "node", "src/connector.ts"];
const job = z.strictObject({ id: z.uuid(), identity: z.string(), profile: z.string(), url: z.string(), flow: z.enum(["form", "dialog"]) });
const rules = z.array(job.omit({ id: true }).extend({
  flow: z.enum(["form", "dialog"]).default("form"),
  item: z.string().regex(/^[a-zA-Z0-9_-]{4,64}$/),
  landing: z.string().max(500).regex(/^\/(?!\/)[^?#\\]*$/),
  url: z.url({ protocol: /^https$/ }).refine(raw => {
    const url = new URL(raw);
    return raw === url.origin + url.pathname && !url.port;
  }),
}));

function deliver(id: string, landing?: string, flow?: string) {
  const account = landing ? { username: process.env.LOGIN_USER, password: process.env.LOGIN_PASSWORD, landing, flow } : undefined;
  const result = spawnSync("docker", command, {
    input: JSON.stringify({ id, account }) + "\n", stdio: ["pipe", "ignore", "ignore"], timeout: 3000,
    env: { HOME: process.env.HOME, PATH: process.env.PATH },
  });
  if (result.status !== 0) process.exitCode = 1;
}

function authorize(line: string, file: string) {
  const { id, profile, identity, url, flow } = job.parse(JSON.parse(line));
  const allowed = rules.parse(JSON.parse(readFileSync(file, "utf8"))).filter(rule =>
    profile === rule.profile && identity === rule.identity && url === rule.url && flow === rule.flow);
  const rule = allowed[0];
  if (!rule || allowed.length !== 1 || new URL(url).pathname === rule.landing) return deliver(id);
  const ref = "deadbolt://agents/" + rule.item;
  const child = spawnSync("deadbolt", ["run", "--env", "LOGIN_USER=" + ref + "/username",
    "--env", "LOGIN_PASSWORD=" + ref + "/password", "--", process.execPath, import.meta.filename, "deliver", id, rule.landing, rule.flow], {
    stdio: "ignore", timeout: 8000,
    env: { PATH: process.env.PATH, HOME: process.env.HOME, XDG_RUNTIME_DIR: process.env.XDG_RUNTIME_DIR,
      BROWSA_CONTAINER_NAME: container, DEADBOLT_NO_UI: "1" },
  });
  if (child.status !== 0) deliver(id);
}

if (process.argv[2] === "deliver") {
  deliver(z.uuid().parse(process.argv[3]), process.argv[4], process.argv[5]);
} else {
  const file = process.argv[2];
  if (!file) throw new Error("Pass a private JSON file of login rules.");
  const watch = spawn("docker", [...command, "watch"], { stdio: ["pipe", "pipe", "inherit"] });
  process.once("SIGTERM", () => watch.stdin.end());
  process.once("SIGINT", () => watch.stdin.end());
  for await (const line of createInterface({ input: watch.stdout })) {
    try {
      authorize(line, file);
    } catch {
      process.stderr.write("Sign-in refused. Check the local rules file.\n");
    }
  }
}
