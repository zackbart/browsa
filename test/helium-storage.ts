import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { heliumSite } from "./helium-site.ts";

test("Helium flushes fresh cookies and localStorage on close and restores them after clean and crashed exits", async t => {
  const { registry, call, cookieNames, crash } = await heliumSite(t, ["auth.test"], {
    "auth.test/set": {
      status: 200,
      cookies: ["auth=a; Secure; HttpOnly", "flag=b; Secure", "remember=c; Secure; HttpOnly; Max-Age=3600"],
      html: "<script>localStorage.setItem('account','saved')</script><h1>Signed in</h1>",
    },
    "auth.test/check": "<h1>Account</h1><script>document.querySelector('h1').append(' '+localStorage.getItem('account'))</script>",
  });
  const profile = registry.profiles.get("work")!;
  const dir = join(profile.directory, "helium", "Default");
  const exitType = async () => JSON.parse(await readFile(join(dir, "Preferences"), "utf8")).profile.exit_type;
  const open = (path: string) => call("open", { profile: "work", url: "https://auth.test/" + path });
  const page = await open("set");
  await call("close", { session: page.session });
  const db = new DatabaseSync(join(dir, "Cookies"), { readOnly: true });
  const rows = db.prepare("SELECT name, is_persistent, is_httponly FROM cookies WHERE host_key = 'auth.test' ORDER BY name").all();
  db.close();
  assert.equal(await exitType(), "Normal");
  assert.deepEqual(rows.map(row => Object.values(row)), [["auth", 0, 1], ["flag", 0, 0], ["remember", 1, 1]]);
  const check = async () => {
    cookieNames.delete("/check");
    const reopened = await open("check");
    assert.deepEqual(cookieNames.get("/check"), ["auth", "flag", "remember"]);
    assert.match(reopened.view ?? "", /Account saved/);
    return reopened;
  };
  await check();
  for (let i = 0; i < 100 && await exitType() !== "Crashed"; i++) await delay(100);
  assert.equal(await exitType(), "Crashed");
  assert.ok(crash());
  for (let i = 0; profile.session && i < 100; i++) await delay(100);
  assert.equal(await exitType(), "Crashed");
  const recovered = await check();
  await call("close", { session: recovered.session });
  assert.equal(await exitType(), "Normal");
});
