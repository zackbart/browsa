import assert from "node:assert/strict";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { VIEWPORT } from "../src/relay.ts";
import { heliumSite, identity } from "./helium-site.ts";

const hosts = ["app.test", "idp.test"];
const password = "Zebra-Quartz-9174";

const pages = {
  "app.test/": `<title>App</title><h1>App</h1><a href="/denied" target="_blank">Denied tab</a>`,
  "app.test/denied": { status: 403, html: "<title>Nope</title><h1>Orders unavailable</h1>" },
  "app.test/refresh": "<title>Refresh</title><h1>Fine</h1><script>setTimeout(()=>location.replace('/denied'),1600)</script>",
  "app.test/chart": `<title>Chart</title><h1>Account</h1><button>Sign out</button><canvas id="c" width="600" height="300" style="display:block"></canvas>
    <iframe src="https://idp.test/plain"></iframe><iframe src="https://idp.test/tracker" style="display:none"></iframe>
    <script>const g=c.getContext("2d");g.fillStyle="#e00";g.fillRect(40,20,120,260);g.fillStyle="#00e";g.fillRect(300,180,120,100)</script>`,
  "idp.test/plain": "<p>Nothing private</p>",
  "idp.test/tracker": "<p>Hidden</p>",
  "app.test/framed": `<title>Framed</title><h1>Framed</h1><iframe src="https://idp.test/secret"></iframe>`,
  "idp.test/secret": `<input type="password" aria-hidden="true" value="framed-value">`,
  "app.test/revealed": `<title>Revealed</title><label>Password <input type="text" value="plainly-visible"></label>`,
  "app.test/boxes": `<title>Boxes</title>${[4, 8, 2, 9].map(n => `<input maxlength="1" value="${n}">`).join("")}`,
  "app.test/mail": `<title>Mail</title><p>Your verification code is <b>482913</b></p>`,
  "app.test/shadow": `<title>Shadow</title><div id="host"></div><script>host.attachShadow({mode:"open"}).innerHTML='<input type="password" value="inside">'</script>`,
  "app.test/login": `<title>Login</title><h1>Sign in</h1><label>Password <input type="password" id="p"></label>
    <button onclick="sessionStorage.seen=p.value;location='/account'">Continue</button>`,
  "app.test/account": `<title>Account</title><h1>Account</h1><button>Sign out</button><button onclick="out.textContent=sessionStorage.seen.split('-').join(' ')">Show</button>
    <button onclick="out.textContent=''">Hide</button><p id="out"></p>`,
  "app.test/moving": `<title>Moving</title><h1>Moving</h1><script>setTimeout(()=>location.replace('/chart'),4000)</script>`,
  "app.test/delete": `<title>Delete</title><h1>Orders</h1><p id="state">Order 7</p>
    <button onclick="if(confirm('Delete\\n  order 7?')){fetch('/deleted',{method:'POST'});state.textContent='Deleted'}else state.textContent='Kept'">Delete</button>
    <button onclick="state.textContent=[confirm('Same?'),confirm('Same?')].join()">Twice</button>
    <button onclick="setTimeout(()=>confirm('Later?'),2500)">Later</button>
    <button onclick="state.textContent='Name '+prompt('Name?')">Prompt</button>
    <button onclick="fetch('/other',{method:'POST'})">Other</button>`,
  "app.test/spin": `<title>Spin</title><h1>Spin</h1><style>@keyframes turn{to{transform:rotate(1turn)}}</style>
    <div style="width:40px;height:40px;background:#e00;animation:turn 1s linear infinite"></div>`,
  "app.test/automation": `<title>Automation</title><h1 id="flag"></h1><script>flag.textContent="webdriver "+navigator.webdriver</script>`,
  "app.test/greeting": `<title>Greeting</title><script>alert('Welcome')</script><h1>Greeted</h1>`,
};

function jpegSize(frame: Buffer) {
  let offset = 2;
  while (offset + 9 < frame.length) {
    const marker = frame[offset + 1]!;
    if (marker >= 0xc0 && marker <= 0xc3) return { width: frame.readUInt16BE(offset + 7), height: frame.readUInt16BE(offset + 5) };
    offset += 2 + frame.readUInt16BE(offset + 2);
  }
  return { width: 0, height: 0 };
}

test("screenshots, native dialogs and document status through Helium MCP", async t => {
  const { registry, posts, blocks, call, click, run, refOf } = await heliumSite(t, hosts, pages);
  const app = "https://app.test";
  let page = await call("open", { profile: "work", url: app + "/" });
  const go = async (path: string) => page = await run(page, { navigate: app + path });
  const shoot = (error = false) => run(page, { screenshot: true }, error);

  await t.test("the debugging pipe does not mark the browser as automated", async () => {
    await go("/automation");
    assert.match(page.view ?? "", /webdriver false/);
  });

  await t.test("a visual-only chart arrives as an MCP image without changing refs", async () => {
    await go("/chart");
    assert.doesNotMatch(page.view ?? "", /red|bar|40/i);
    const content = await blocks("run", { session: page.session, screenshot: true });
    assert.deepEqual(content.map(item => item.type), ["text", "image"]);
    const [text, image] = content;
    assert.equal(image!.mimeType, "image/jpeg");
    const jpeg = Buffer.from(image!.data!, "base64");
    assert.equal(jpeg.readUInt16BE(), 0xffd8);
    assert.ok(text!.text!.length < 500 && !text!.text!.includes(image!.data!.slice(0, 40)));
    const details = JSON.parse(text!.text!) as typeof page;
    assert.equal(details.revision, page.revision);
    assert.equal(details.screenshot?.bytes, jpeg.length);
    t.diagnostic(`chart screenshot ${jpeg.length} bytes`);
    await run(page, { steps: [click(page, "button Sign out")] });
    page = await call("run", { session: page.session });
  });

  await t.test("credentials in any frame, form or text refuse the screenshot", async () => {
    for (const path of ["/framed", "/revealed", "/boxes", "/mail", "/shadow"]) {
      await go(path);
      const content = await blocks("run", { session: page.session, screenshot: true });
      assert.deepEqual(content.map(item => item.type), ["text"], path);
      assert.match(content[0]!.text!, /Screenshot refused\. A password/, path);
    }
  });

  await t.test("a filled secret stays protected after login while the account page stays inspectable", async () => {
    registry.resolveSecret = async job => ({ origin: job.origin, value: password });
    await go("/login");
    assert.ok((await shoot()).screenshot);
    page = await run(page, { secret: { ref: refOf(page, "textbox Password"), item: "synthetic", field: "password" } });
    assert.equal((await shoot(true)).refused, true);
    page = await run(page, { steps: [click(page, "button Continue")], waitFor: { text: "Account" } });
    assert.equal(page.url, app + "/account");
    assert.ok((await shoot()).screenshot);
    page = await run(page, { steps: [click(page, "button Show")] });
    assert.match((await shoot(true)).error ?? "", /recent secret/);
    page = await run(page, { steps: [click(page, "button Hide")] });
    assert.ok((await shoot()).screenshot);
  });

  await t.test("stale revisions, navigation and control changes never return an image", async () => {
    const stale = page;
    await go("/moving");
    assert.equal((await run(stale, { screenshot: true }, true)).refused, true);
    await delay(4500);
    assert.match((await shoot(true)).error ?? "", /Page changed/);
    page = await call("run", { session: page.session });
    const pending = blocks("run", { session: page.session, screenshot: true });
    await delay(100);
    await registry.profiles.get("work")!.take();
    assert.deepEqual((await pending).map(item => item.type), ["text"]);
    assert.match((await shoot(true)).error ?? "", /Human in control/);
    registry.profiles.get("work")!.handBack();
    page = await call("open", { profile: "work", resume: true, session: page.session });
  });

  await t.test("confirm reports its message and is dismissed or accepted exactly once", async () => {
    await go("/delete");
    const before = page;
    page = await run(page, { steps: [click(page, "button Delete"), click(page, "button Other")] }, true);
    assert.equal(page.completed, 1);
    assert.deepEqual(page.dialog, { type: "confirm", message: "Delete order 7?" });
    const listed = await call("run", { session: page.session, tab: "list" });
    assert.equal(listed.revision, page.revision);
    assert.match((await shoot(true)).error ?? "", /dialog is open/);
    page = await run(page, { steps: [] });
    assert.ok(page.dialog);
    assert.equal((await run(before, { dialog: "accept" }, true)).refused, true);
    const navigated = await run(page, { navigate: app + "/" }, true);
    assert.equal(navigated.refused, true);
    assert.ok(navigated.dialog);
    page = await run(navigated, { dialog: "dismiss", expect: { text: "Kept" } });
    assert.equal(page.outcome?.verified, true);
    assert.equal((await run(page, { dialog: "accept" }, true)).refused, true);
    assert.deepEqual(posts, []);

    page = await run(page, { steps: [click(page, "button Delete")], expect: { absent: "Order 7" } }, true);
    assert.equal(page.outcome?.verified, false);
    const asked = page;
    page = await run(page, { dialog: "accept", waitFor: { text: "Deleted" } });
    assert.equal((await run(asked, { dialog: "accept" }, true)).refused, true);
    await delay(500);
    assert.deepEqual(posts, ["/deleted"]);
    page = await run(await call("run", { session: page.session }), { navigate: app + "/delete" });
    assert.match(page.view ?? "", /Order 7/);
  });

  await t.test("every new dialog needs its own answer", async () => {
    page = await run(page, { steps: [click(page, "button Twice")] });
    const first = page;
    page = await run(page, { dialog: "accept" });
    assert.equal(page.dialog?.message, "Same?");
    assert.equal((await run(first, { dialog: "accept" }, true)).refused, true);
    page = await run(page, { dialog: "dismiss" });
    assert.match(page.view ?? "", /true,false/);

    page = await run(page, { steps: [click(page, "button Later")] });
    assert.equal(page.dialog, undefined);
    const other = click(page, "button Other");
    await delay(3000);
    page = await run(page, { steps: [other] }, true);
    assert.equal(page.refused, true);
    assert.equal(page.dialog?.message, "Later?");
    const answered = posts.length;

    const elsewhere = await run(page, { tab: { open: app + "/chart" } });
    assert.equal((await run(elsewhere, { dialog: "accept" }, true)).refused, true);
    const origin = elsewhere.tabs!.find(item => !item.current)!;
    page = await run(elsewhere, { tab: origin.id });
    assert.equal(page.dialog?.message, "Later?");
    page = await run(page, { dialog: "dismiss" });
    assert.equal(posts.length, answered);

    page = await run(page, { steps: [click(page, "button Prompt")] });
    page = await run(page, { dialog: "accept" }, true);
    assert.equal(page.refused, true);
    page = await run(page, { dialog: "dismiss" });
    assert.match(page.view ?? "", /Name null/);
  });

  await t.test("a dialog during page load can be answered from open", async () => {
    await call("close", { session: page.session });
    page = await call("open", { profile: "work", url: app + "/greeting" });
    assert.equal(page.dialog?.type, "alert");
    page = await run(page, { dialog: "accept" });
    assert.match(page.view ?? "", /Greeted/);
  });

  await t.test("a 403 document never verifies absence after a tab switch or delayed navigation", async () => {
    await go("/");
    const home = page;
    const opened = await run(home, { steps: [click(home, "link Denied tab")], expect: { absent: "Order 7" } }, true);
    assert.equal(opened.url, app + "/denied");
    assert.equal(opened.outcome?.httpStatus, 403);
    const tabs = (await run(opened, { tab: "list" })).tabs!;
    const back = await run(opened, { tab: tabs.find(item => !item.current)!.id, expect: { absent: "Order 7" } });
    assert.equal(back.outcome?.verified, true);
    page = await run(back, { tab: tabs.find(item => item.current)!.id, expect: { absent: "Order 7" } }, true);
    assert.equal(page.outcome?.verified, false);
    assert.equal(page.outcome?.httpStatus, 403);
    assert.match(page.notice ?? "", /HTTP 403/);
    await go("/refresh");
    await delay(2500);
    page = await call("run", { session: page.session, expect: { absent: "Order 7" } }, true);
    assert.equal(page.outcome?.httpStatus, 403);
  });

  await t.test("human takeover streams every frame at the exact viewport size", async () => {
    await go("/spin");
    const profile = registry.profiles.get("work")!;
    await profile.take();
    const sizes: { width: number; height: number }[] = [];
    const stop = profile.stream(page.session!, { onFrame: frame => sizes.push(jpegSize(frame)), onStatus: () => {} });
    await delay(1500);
    stop();
    assert.ok(sizes.length >= 3, `${sizes.length} frames`);
    assert.deepEqual(sizes.filter(size => size.width !== VIEWPORT.width || size.height !== VIEWPORT.height), []);
    profile.handBack();
    page = await call("open", { profile: "work", resume: true, session: page.session });
  });

  await t.test("revoking the grant during a screenshot returns no image", async () => {
    await go("/chart");
    const pending = blocks("run", { session: page.session, screenshot: true });
    await delay(100);
    await registry.change({ action: "revoke", name: "work", identity });
    assert.deepEqual((await pending).map(item => item.type), ["text"]);
  });
});

test("Helium MCP reports an embedded Turnstile challenge on a busy login", async t => {
  const { call, run, click } = await heliumSite(t, ["app.test"], {
    "app.test/login": `<title>Login</title><label>Password<input type="password"></label>
      <div hidden id="turnstile_widget" style="height:65px"></div>
      <button onclick="this.disabled=true;this.setAttribute('aria-busy','true');document.getElementById('turnstile_widget').hidden=false">Log In</button>`,
  });
  const login = await call("open", { profile: "work", url: "https://app.test/login" });
  assert.equal(login.outcome?.state, "signed_out");
  const blocked = await run(login, { steps: [click(login, "Log In")], waitFor: { text: "Account" }, expect: { signedIn: true } }, true);
  assert.match(blocked.error ?? "", /Skipped waitFor/);
  assert.equal(blocked.outcome?.state, "challenge");
  assert.equal(blocked.outcome?.verified, false);
  assert.match(blocked.notice ?? "", /browsa\.triiq\.xyz/);
  assert.ok(blocked.outcome?.evidence?.includes("Turnstile"));
});
