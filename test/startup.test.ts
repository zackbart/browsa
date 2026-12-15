import assert from "node:assert/strict";
import { test } from "node:test";
import { Tab } from "../src/tab.ts";
import { fixture } from "./fixture.ts";

test("retry a changing first view in place without repeating navigation", async t => {
  const f = await fixture(t);
  const client = await f.client();
  const observe = Tab.prototype.observe;
  let attempts = 0;
  t.mock.method(Tab.prototype, "observe", async function (this: Tab) {
    attempts++;
    if (attempts === 1 && "getByRole" in this.page) await this.page.getByRole("button", { name: "Replace" }).click();
    if (attempts < 3) throw new Error("Page changed during observation.");
    return observe.call(this);
  });
  const result = await client.call("open");
  assert.equal(attempts, 3);
  assert.match(result.view ?? "", /button Replacement/);
});

test("a persistently unreadable page releases the profile after bounded retries", async t => {
  const f = await fixture(t);
  const client = await f.client();
  const fail = t.mock.method(Tab.prototype, "observe", async () => { throw new Error("Snapshot timed out"); });
  await client.call("open", {}, true);
  assert.equal(fail.mock.callCount(), 3);
  fail.mock.restore();
  assert.ok((await client.call("open")).session);
});
