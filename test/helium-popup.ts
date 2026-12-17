import assert from "node:assert/strict";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { heliumSite, identity } from "./helium-site.ts";

const hosts = ["app.test", "idp.test", "outside.test"];

const sidebar = `<div style="width:240px;flex:none;height:100vh;overflow:auto">${"<div><a href='#'>Regional warehouse shortcut</a></div>".repeat(40)}</div>`;

const pages: Record<string, string> = {
  "app.test/parcels": `<title>Parcels</title><div style="display:flex">${sidebar}${sidebar}<div style="flex:1"><div>Parcels</div><div id="rows">No parcels in transit yet</div></div></div>
    <script>setTimeout(()=>{rows.innerHTML=[1,2,3,4,5].map(n=>'<div>Parcel '+n+'</div>').join('')},3300)</script>`,
  ...Object.fromEntries(["return-1", "refresh", "spin"].map(next => [`app.test/desk-${next}`, `<title>Desk</title><h1>Desk</h1><p>Signed out</p>
    <button onclick="window.open('https://idp.test/${next}','_blank','width=420,height=520')">Continue with SSO</button>
    <script>addEventListener('message',()=>setTimeout(()=>location.replace('/${next}'),${next === "refresh" ? 400 : 0}))</script>`])),
  ...Object.fromEntries(["return-1", "refresh", "spin"].map(next => [`idp.test/${next}`, `<title>Choose</title><h1>Choose</h1>
    <button onclick="fetch('/approve-${next}',{method:'POST',keepalive:true});opener.postMessage('done','*');setTimeout(()=>window.close(),50)">Approve</button>`])),
  ...Object.fromEntries([1, 2, 3, 4, 5].map(n => [`app.test/return-${n}`, `<title>Returning</title><p>Returning</p>
    <script>setTimeout(()=>location.replace('/${n === 5 ? "refresh" : `return-${n + 1}`}'),60)</script>`])),
  "app.test/refresh": "<title>Desk</title><h1>Welcome to the desk</h1><button>Log out</button>",
  "app.test/spin": "<title>Returning</title><p>Returning</p><script>setTimeout(()=>location.replace('/spin'),40)</script>",
  "app.test/": `<title>App</title><main><h1>App</h1><p id="state">Signed out</p>
    <button onclick="fetch('/write',{method:'POST'});document.getElementById('state').textContent='Written'">Write</button>
    <a href="/report-a" target="_blank">Open report</a>
    <button onclick="window.open('https://outside.test/')">Open outside</button>
    <iframe title="Sign in" src="https://idp.test/button"></iframe></main>
    <script>addEventListener('message',event=>{if(event.origin==='https://idp.test')setTimeout(()=>{document.getElementById('state').textContent='Signed in as '+event.data},300)})</script>`,
  "app.test/unrelated": `<title>Unrelated</title><main><h1>Unrelated</h1><button onclick="fetch('/unrelated-write',{method:'POST'})">Write</button></main>`,
  "app.test/report-a": "<title>A</title><h1>Report A</h1>",
  "app.test/rows": `<title>Orders</title><main><h1>Orders</h1><button onclick="load(900)">Reload</button>
    <table><thead><tr><th>Order</th></tr></thead><tbody></tbody></table></main>
    <script>const body=document.querySelector('tbody');function load(ms){body.innerHTML='';setTimeout(()=>{body.innerHTML=[1,2,3,4,5].map(n=>'<tr><td>Order '+n+'</td></tr>').join('')},ms)}load(1200)</script>`,
  "app.test/root": `<title>Shell</title><div id="root"></div><script>setTimeout(()=>{root.innerHTML='<h1>Hydrated</h1>'},1000)</script>`,
  "app.test/stuck": `<title>Stuck</title><main><h1>Orders</h1><p>Loading orders…</p><button onclick="this.textContent='Clicked'">Click</button></main>`,
  "app.test/checks": `<title>Health</title><main><h1>Health</h1><p id="status">Checking…</p></main><script>setTimeout(()=>{document.querySelector("#status").textContent="All systems ready"},900)</script>`,
  "app.test/slow-check": `<title>Health</title><main><h1>Health</h1><p id="status">Retrieving the latest report...</p></main><script>setTimeout(()=>{document.querySelector("#status").textContent="Report ready"},4000)</script>`,
  "app.test/teammates": `<title>Team</title><nav><a href="/">Home</a></nav><main id="m"><h2>You haven’t invited any teammates yet</h2><button>Invite</button></main>
    <script>setTimeout(()=>{m.innerHTML='<h2>Team</h2><table><tr><th>Name</th></tr><tr><td>Ada</td></tr></table>'},3200)</script>`,
  "app.test/empty": `<title>Projects</title><main><h2>No projects yet</h2><button onclick="this.textContent='Started'">Create one</button></main>`,
  "app.test/audience": `<title>Audience</title><main><h1>Audience</h1><p>Users outside this audience cannot sign in. Two-step verification is managed per user.</p></main>`,
  "app.test/prompt": `<title>Acme</title><main><h1>Two-step verification</h1><p>Check your phone. Tap Yes on the prompt.</p></main>`,
  "app.test/long": `<title>Long</title><main><h1>Long</h1><ul>${Array.from({ length: 200 }, (_, i) => `<li>Entry ${i} with some words</li>`).join("")}</ul></main>`,
  "idp.test/button": `<button onclick="setTimeout(()=>window.open('https://idp.test/choose','_blank','width=420,height=520'),700)">Continue with Google</button>
    <button onclick="setTimeout(()=>window.open('https://idp.test/choose','_blank','width=420,height=520'),3500)">Continue slowly</button>`,
  "idp.test/choose": `<title>Choose an account</title><h1>Choose an account</h1>
    <button onclick="opener.top.postMessage('Alice','*');setTimeout(()=>window.close(),500)">Alice</button>
    <button onclick="setTimeout(()=>window.close(),3000)">Close later</button>`,
  "outside.test/": "<title>Outside</title><h1>Outside</h1>",
};

test("popups follow their opener and unfinished pages stay uncertain through Helium MCP", async t => {
  const { posts, call, click, run } = await heliumSite(t, hosts, pages);
  async function timed<T>(label: string, work: () => Promise<T>) {
    const start = performance.now();
    const result = await work();
    const ms = performance.now() - start;
    t.diagnostic(`${label}: ${ms.toFixed(0)} ms`);
    return { result, ms };
  }

  const first = await call("open", { profile: "work", url: "https://app.test/" });
  const unrelated = await run(first, { tab: { open: "https://app.test/unrelated" } });
  const appId = unrelated.tabs!.find(item => !item.current)!.id;
  const unrelatedId = unrelated.tabs!.find(item => item.current)!.id;
  let app = await run(unrelated, { tab: appId });

  await t.test("a delayed iframe popup stops the batch, opens as current and returns to its opener", async () => {
    const opened = (await timed("iframe popup click", () => run(app, {
      steps: [click(app, "button Continue with Google")],
    }))).result;
    assert.equal(opened.url, "https://idp.test/choose");
    assert.match(opened.notice ?? "", /Popup opened/);
    await run(app, { steps: [click(app, "button Write")] }, true);
    const listed = await run(opened, { tab: "list" });
    assert.equal(listed.tabs?.length, 3);
    assert.equal(listed.tabs.find(item => item.current)?.opener, appId);
    const current = await call("run", { session: opened.session });
    const done = (await timed("self-closing popup click", () => run(current, {
      steps: [click(current, "button Alice")], expect: { text: "Signed in as Alice" }, waitFor: { text: "Signed in as Alice" },
    }))).result;
    assert.equal(done.url, "https://app.test/");
    assert.match(done.notice ?? "", /closed\. Returned to its opener/);
    assert.equal((await run(done, { tab: "list" })).tabs?.find(item => item.current)?.id, appId);
    const stale = await call("run", {
      session: current.session, revision: current.revision, steps: [click(current, "button Alice")],
    }, true);
    assert.equal(stale.refused, true);
    assert.deepEqual(posts, []);
    app = await call("run", { session: done.session });
    assert.equal(app.notice, undefined);
  });

  await t.test("self-close without waitFor and while idle never sends input to the opener", async () => {
    const opened = await run(app, { steps: [click(app, "button Continue with Google")] });
    const closed = (await timed("self-close without waitFor", () => run(opened, { steps: [click(opened, "button Alice")] }))).result;
    assert.equal(closed.url, "https://app.test/");

    const again = await run(closed, { steps: [click(closed, "button Continue with Google")] });
    const pending = await run(again, { steps: [click(again, "button Close later")] });
    assert.equal(pending.url, "https://idp.test/choose");
    await delay(4000);
    const refused = await run(pending, { steps: [click(pending, "button Alice")] }, true);
    assert.equal(refused.refused, true);
    assert.equal(refused.completed, 0);
    assert.equal(refused.url, "https://app.test/");
    assert.deepEqual(posts, []);
    app = await call("run", { session: refused.session });
  });

  await t.test("a late popup blocks the next write and is followed", async () => {
    const waiting = await run(app, { steps: [click(app, "button Continue slowly")] });
    assert.equal(waiting.url, "https://app.test/");
    let listed = await run(waiting, { tab: "list" });
    for (let i = 0; i < 40 && listed.tabs?.length !== 3; i++) {
      await delay(200);
      listed = await run(waiting, { tab: "list" });
    }
    assert.equal(listed.revision, waiting.revision);
    const refused = await run(waiting, { steps: [click(waiting, "button Write")] }, true);
    assert.equal(refused.refused, true);
    assert.equal(refused.url, "https://idp.test/choose");
    assert.deepEqual(posts, []);
    const closed = await run(refused, { tab: "close" });
    assert.equal(closed.tabs?.find(item => item.current)?.id, appId);
    app = closed;
  });

  await t.test("a popup opened by the first step stops later steps", async () => {
    const stopped = await run(app, {
      steps: [click(app, "link Open report"), click(app, "button Write")],
    }, true);
    assert.equal(stopped.completed, 1);
    assert.equal(stopped.url, "https://app.test/report-a");
    assert.deepEqual(posts, []);
    const elsewhere = await run(stopped, { tab: unrelatedId });
    const report = elsewhere.tabs!.find(item => item.url.endsWith("/report-a"))!;
    const back = await run(await run(elsewhere, { tab: report.id }), { tab: "close" });
    assert.equal(back.tabs?.find(item => item.current)?.id, appId);
    app = back;
  });

  await t.test("delayed content is awaited and unfinished content cannot prove absence", async () => {
    const hydrated = (await timed("blank SPA shell", () => run(app, { navigate: "https://app.test/root" }))).result;
    assert.match(hydrated.view ?? "", /Hydrated/);
    const rows = (await timed("delayed five-row table", () => run(hydrated, { navigate: "https://app.test/rows" }))).result;
    assert.match(rows.view ?? "", /Order 5/);
    assert.equal(rows.loading, undefined);
    const reloaded = (await timed("table reload click", () => run(rows, { steps: [click(rows, "button Reload")] }))).result;
    assert.match(reloaded.view ?? "", /Order 5/);
    const warm: number[] = [];
    for (let i = 0; i < 10; i++) {
      const start = performance.now();
      await call("run", { session: rows.session });
      warm.push(performance.now() - start);
    }
    warm.sort((a, b) => a - b);
    t.diagnostic(`warm observation median ${warm[5]!.toFixed(0)} ms, max ${warm[9]!.toFixed(0)} ms`);
    assert.ok(warm[5]! < 400);

    const latest = await call("run", { session: rows.session });
    const stuck = (await timed("page that keeps loading", () => run(latest, {
      navigate: "https://app.test/stuck", expect: { absent: "Order 5" },
    }, true))).result;
    assert.equal(stuck.loading, "loading text");
    assert.equal(stuck.outcome?.verified, false);
    assert.match(stuck.notice ?? "", /still loading/);
    const clicked = (await timed("click on that page", () => run(stuck, { steps: [click(stuck, "button Click")] }))).result;
    assert.match(clicked.view ?? "", /Clicked/);

    const long = await run(clicked, { navigate: "https://app.test/long" });
    assert.ok(long.nextOffset && long.view!.length <= 3200);
    const whole = await run(long, { maxChars: 24000 });
    assert.equal(whole.nextOffset, undefined);
    assert.match(whole.view ?? "", /Entry 199/);
  });

  await t.test("provisional status and empty states settle before they count as evidence", async () => {
    const at = (page: typeof app, path: string, expect: object, error = false) =>
      timed(path, () => run(page, { navigate: "https://app.test" + path, expect }, error));
    let page = (await at(await call("run", { session: app.session }), "/checks", { text: "All systems ready", absent: "Checking" })).result;
    assert.equal(page.outcome?.verified, true);
    assert.equal(page.loading, undefined);

    page = (await at(page, "/slow-check", { absent: "Outage" }, true)).result;
    assert.equal(page.loading, "status text");
    page = await run(page, { waitFor: { text: "Report ready" }, expect: { absent: "Outage" } });
    assert.equal(page.outcome?.verified, true);

    const early = await at(page, "/teammates", { absent: "Ada" }, true);
    page = early.result;
    assert.ok(early.ms < 3200, "early observation stays bounded");
    assert.equal(page.loading, "empty state may be provisional");
    assert.match(page.notice ?? "", /Observe again/);
    assert.match(page.error ?? "", /cannot verify absence while the page is loading/);
    await delay(1200);
    page = await run(page, { expect: { text: "Ada" } });
    assert.equal(page.loading, undefined);

    page = (await at(page, "/empty", { absent: "Project 7" }, true)).result;
    assert.equal(page.loading, "empty state may be provisional");
    await delay(2700);
    const settled = await timed("settled empty state", () => run(page, { expect: { text: "No projects yet", absent: "Project 7" } }));
    page = settled.result;
    assert.equal(page.outcome?.verified, true);
    assert.equal(page.loading, undefined);
    assert.ok(settled.ms < 400);
    const acted = await timed("click on settled empty state", () => run(page, { steps: [click(page, "button Create one")], expect: { absent: "Project 7" } }));
    assert.equal(acted.result.loading, undefined);
    assert.ok(acted.ms < 1500);

    page = (await at(acted.result, "/audience", { text: "Two-step verification" })).result;
    assert.equal(page.outcome?.verified, true);
    page = (await at(page, "/prompt", { text: "Two-step verification" }, true)).result;
    assert.equal(page.outcome?.state, "challenge");
    app = await run(page, { navigate: "https://app.test/" });
  });

  await t.test("an empty pane beside dense sidebars cannot prove absence before its rows arrive", async () => {
    const early = await run(app, { navigate: "https://app.test/parcels", expect: { absent: "Parcel 3" } }, true);
    assert.equal(early.loading, "empty state may be provisional");
    assert.match(early.error ?? "", /cannot verify absence while the page is loading/);
    const rows = await run(early, { waitFor: { text: "Parcel 5" }, expect: { text: "Parcel 3" } });
    assert.equal(rows.loading, undefined);
    app = rows;
  });

  await t.test("a self-closed popup recovers while its opener redirects, without repeating the action", async () => {
    for (const next of ["return-1", "refresh"]) {
      const desk = await run(app, { navigate: `https://app.test/desk-${next}` });
      const popup = await run(desk, { steps: [click(desk, "button Continue with SSO")] });
      app = (await timed(`redirecting opener ${next}`, () => run(popup, { steps: [click(popup, "button Approve")] }))).result;
      assert.match(app.view ?? "", /Welcome to the desk/);
      assert.match(app.notice ?? "", /Returned to its opener/);
      assert.deepEqual(posts.splice(0), [`/approve-${next}`]);
    }
    const desk = await run(app, { navigate: "https://app.test/desk-spin" });
    const popup = await run(desk, { steps: [click(desk, "button Continue with SSO")] });
    const start = performance.now();
    const spun = await call("run", { session: popup.session, revision: popup.revision, steps: [click(popup, "button Approve")] }, "any");
    t.diagnostic(`endlessly redirecting opener: ${(performance.now() - start).toFixed(0)} ms, ${spun.error ?? "observed"}`);
    assert.ok(performance.now() - start < 12_000);
    assert.equal(spun.completed, 1);
    assert.deepEqual(posts.splice(0), ["/approve-spin"]);
    app = await run(await call("run", { session: spun.session }, "any"), { tab: { open: "https://app.test/" } });
  });
});

test("a popup outside a restricted profile is announced and never followed", async t => {
  const { registry, posts, call, click, run } = await heliumSite(t, hosts, pages);
  registry.create("limited", "https://app.test", ["https://idp.test"]);
  await registry.change({ action: "grant", name: "limited", identity });
  const limited = await call("open", { profile: "limited" });
  const outside = await run(limited, { steps: [click(limited, "button Open outside")] });
  assert.equal(outside.url, "https://app.test/");
  assert.match(outside.notice ?? "", /[Pp]opup/);
  const written = await run(outside, { steps: [click(outside, "button Write")] });
  assert.match(written.view ?? "", /Written/);
  for (let i = 0; i < 60 && !posts.length; i++) await delay(250);
  assert.deepEqual(posts, ["/write"]);

  let framed = written;
  for (let i = 0; i < 60 && !framed.view?.includes("Continue with Google"); i++) {
    await delay(250);
    framed = await run(framed, {});
  }
  const clicking = run(framed, { steps: [click(framed, "button Continue with Google")] }, true);
  await delay(300);
  await registry.change({ action: "revoke", name: "limited", identity });
  assert.match((await clicking).error ?? "", /Control changed|Unknown session/);
});
