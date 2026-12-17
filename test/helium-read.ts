import assert from "node:assert/strict";
import { test } from "node:test";
import { fixture, ref } from "./fixture.ts";

test("long-page deltas, group-matched controls+find, select by label/value, and pre-input refusal vs uncertain write", async t => {
  const f = await fixture(t);
  const client = await f.client();
  const orders = await client.call("open", { path: "/orders" });
  assert.ok(orders.session && orders.view && orders.nextOffset && orders.total && orders.total > 1000);
  const firstApprove = ref(orders.view, "button Approve");

  const delta = await client.call("run", {
    session: orders.session,
    revision: orders.revision,
    mode: "changes",
    steps: [{ action: "click", ref: firstApprove }],
  });
  assert.equal(delta.mode, "changes");
  assert.match(delta.view ?? "", /cell Approved/);
  assert.ok((delta.view?.length ?? 0) < 200);

  const controlsFound = await client.call("run", {
    session: orders.session,
    mode: "controls",
    find: "#1187",
  });
  assert.equal(controlsFound.mode, "controls");
  assert.match(controlsFound.view ?? "", /button Approve/);
  assert.match(controlsFound.view ?? "", /link Details/);
  assert.doesNotMatch(controlsFound.view ?? "", /cell #1187/);

  const staleRefusal = await client.call("run", {
    session: orders.session,
    revision: orders.revision,
    steps: [{ action: "click", ref: firstApprove }],
  }, true);
  assert.equal(staleRefusal.refused, true);
  assert.equal(staleRefusal.uncertain, undefined);
  assert.equal(staleRefusal.completed, 0);

  const search = await client.call("run", {
    session: orders.session,
    revision: controlsFound.revision,
    navigate: "/search",
  });
  const byValue = await client.call("run", {
    session: orders.session,
    revision: search.revision,
    steps: [
      { action: "select", ref: ref(search.view!, "combobox Status"), value: "closed" },
      { action: "fill", ref: ref(search.view!, "searchbox Query"), value: "tea" },
      { action: "press", ref: ref(search.view!, "searchbox Query"), key: "Enter" },
    ],
  });
  assert.match(byValue.view ?? "", /Results for tea \(closed\)/);
});

test("delayed rows are awaited, visible loading blocks absence checks, and maxChars widens one read", async t => {
  const client = await (await fixture(t)).client();
  const opened = await client.call("open", { path: "/delayed-orders" });
  assert.match(opened.view ?? "", /Delayed order 5/);
  assert.equal(opened.loading, undefined);
  const { session } = opened;

  const refreshing = await client.call("run", {
    session, revision: opened.revision,
    steps: [{ action: "click", ref: ref(opened.view!, "button Refresh") }],
    expect: { absent: "Delayed order 9" },
  }, true);
  assert.equal(refreshing.loading, "loading text");
  assert.equal(refreshing.completed, 1);
  assert.equal(refreshing.outcome?.verified, false);
  assert.match(refreshing.error ?? "", /cannot verify absence while the page is loading/);

  const orders = await client.call("run", { session, revision: refreshing.revision, navigate: "/orders" });
  assert.ok(orders.nextOffset && orders.view!.length <= 3200);
  const wide = await client.call("run", { session, maxChars: 24000 });
  assert.equal(wide.nextOffset, undefined);
  assert.match(wide.view ?? "", /#1200/);
  await client.call("run", { session, maxChars: 24001 }, true);
  await client.call("run", { session, maxChars: 999 }, true);
});

test("provisional text is recognized by meaning while settled, dense and unrelated text is not", async t => {
  const f = await fixture(t);
  await (await f.client()).call("open", { path: "/scratch" });
  const column = (items: string, style = "width:220px;height:100vh") => `<div style="flex:none;overflow:auto;${style}">${items}</div>`;
  const links = column("<ul>" + "<li><a href='#'>Regional warehouse shortcut</a></li>".repeat(40) + "</ul>");
  const beside = (pane: string, ...columns: string[]) => `<div style="display:flex">${columns.join("")}<div style="flex:1">${pane}</div></div>`;
  const cases: [string, string | undefined, boolean?][] = [
    [beside("<h2>Parcels</h2><div>No parcels in transit yet</div>", links, links), "empty state may be provisional", true],
    [`<main>${beside("<div>No parcels in transit yet</div>", links)}</main>`, "empty state may be provisional", true],
    [beside(`<div>No parcels in transit yet</div>${"<p>Depot capacity is normal today.</p>".repeat(30)}`, links), undefined],
    [beside("<div>No parcels delayed yet</div><ul><li>Parcel 1</li></ul>", links), undefined],
    [beside("<div>No parcels delayed yet</div>", column("<ul><li>Parcel 1</li></ul>", "width:220px;height:200px")), undefined],
    [beside("<div>Parcel 1</div><div style='display:none'>Loading parcels…</div><div hidden>No parcels yet</div>", links), undefined],
    ["<p>Checking…</p>", "status text", false],
    ["<main><h1>Invoices</h1><span>Fetching your invoices...</span></main>", "status text", false],
    ["<table><tr><td>mail.example.test</td><td>Verifying…</td></tr></table>", "status text", true],
    ["<nav><ul><li>Home</li></ul></nav><main><h2>No mailboxes yet</h2><button>Connect</button></main>", "empty state may be provisional", true],
    ["<main><h2>You haven’t added any teammates.</h2></main>", "empty state may be provisional", true],
    ["<table><tr><th>Order</th></tr><tr><td>No orders found</td></tr></table>", "empty state may be provisional", true],
    ["<h1>Ready</h1><a href='#'>Checking account…</a><p>Checking account</p>", undefined],
    ["<main><h1>No signups found</h1><ul><li>Ada</li></ul></main>", undefined],
    [`<main><h2>No alerts</h2><p>${"Busy dashboard text. ".repeat(40)}</p></main>`, undefined],
    ["<nav>No notifications</nav><main><h1>Orders</h1><button>No thanks</button><p>No file</p></main>", undefined],
    ["<main hidden><h2>No projects yet</h2></main><p>Ready</p>", undefined],
  ];
  for (const [html, reason, placeholder] of cases) {
    const loading = await (await f.show(html)).readiness(false);
    assert.ok(!loading || "reason" in loading);
    assert.equal(loading?.reason, reason, html);
    assert.equal(loading?.placeholder, placeholder, html);
  }
});

test("a blocked login gets a bounded handoff even with a collapsed Turnstile widget", async t => {
  const f = await fixture(t, 400);
  const client = await f.client();
  const login = await client.call("open", { path: "/embedded-login" });
  assert.ok(login.session && login.view);
  assert.equal(login.outcome?.state, "signed_out");
  const blocked = await client.call("run", {
    session: login.session, revision: login.revision,
    steps: [{ action: "click", ref: ref(login.view, "button Log In") }, { action: "scroll", deltaY: 200 }],
    expect: { signedIn: true },
  }, true);
  assert.equal(blocked.completed, 1);
  assert.equal(blocked.outcome?.state, "challenge");
  assert.equal(blocked.outcome?.verified, false);
  assert.ok(blocked.outcome?.evidence?.includes("Turnstile"));
  assert.match(blocked.notice ?? "", /https:\/\/browsa\.triiq\.xyz/);
  assert.equal(blocked.loading, undefined);
  await new Promise(resolve => setTimeout(resolve, 550));
  const resumed = await client.call("open", { resume: true, session: login.session });
  assert.equal(resumed.outcome?.state, "challenge");
  const next = await client.call("run", { session: login.session, revision: resumed.revision, navigate: "/next" });
  assert.notEqual(next.outcome?.state, "challenge");
  assert.doesNotMatch(next.notice ?? "", /verification/);
});

test("a Turnstile check that passes on its own is not handed off", async t => {
  const f = await fixture(t);
  const client = await f.client();
  const login = await client.call("open", { path: "/embedded-login?passes" });
  assert.ok(login.session && login.view);
  const passed = await client.call("run", {
    session: login.session, revision: login.revision, steps: [{ action: "click", ref: ref(login.view, "button Log In") }],
  });
  assert.equal(passed.outcome?.state, "signed_out");
  assert.doesNotMatch(passed.notice ?? "", /verification/);
});

test("visible verification widgets exclude badges, hidden frames and incidental text", async t => {
  const f = await fixture(t);
  await (await f.client()).call("open", { path: "/scratch" });
  const turnstile = "https://challenges.cloudflare.com/cdn-cgi/challenge-platform/h/g/turnstile/if/ov2";
  const anchor = "https://www.google.com/recaptcha/api2/anchor";
  const frame = (src: string, style = "") => '<iframe src="' + src + '" style="' + style + '"></iframe>';
  const cases: [string, string?][] = [
    [frame(turnstile), "Turnstile"],
    ['<iframe id="cf-chl-widget-widget"></iframe>', "Turnstile"],
    ['<form><input type="password"><input type="hidden" name="cf-turnstile-response"><button type="submit" disabled></button></form>', "Turnstile"],
    ['<form><input type="password"><input type="hidden" name="cf-turnstile-response" value="complete"><button type="submit" disabled></button></form>'],
    ['<div id="turnstile_widget" style="height:65px"></div>', "Turnstile"],
    ['<div class="cf-turnstile" style="height:65px"></div>', "Turnstile"],
    [frame(anchor), "reCAPTCHA"],
    [frame("https://www.recaptcha.net/recaptcha/enterprise/bframe"), "reCAPTCHA"],
    [frame("https://newassets.hcaptcha.com/captcha/v1/hash/static/hcaptcha.html#frame=challenge"), "hCaptcha"],
    [frame(anchor + "?size=invisible")],
    ['<div class="grecaptcha-badge">' + frame(anchor) + "</div>"],
    [frame(turnstile, "display:none")],
    [frame(turnstile, "width:0;height:0")],
    [frame(turnstile, "position:absolute;left:-10000px")],
    ['<div style="opacity:0">' + frame(anchor) + "</div>"],
    ['<div class="cf-turnstile" style="height:65px">' + frame(turnstile, "visibility:hidden") + "</div>"],
    [frame("https://example.test/recaptcha/api2/anchor")],
    [frame("https://challenges.cloudflare.com/help")],
    ['<div id="turnstile_widget"></div><p>Learn about human verification and CAPTCHA</p>'],
    ['<form><input type="password"><button disabled>Log In</button></form>'],
    ['<form><input type="password"><input type="hidden" name="cf-turnstile-response"><button>Log In</button></form>'],
  ];
  for (const [html, expected] of cases) {
    const result = await (await f.show(html)).readiness(true);
    assert.equal(result && "challenge" in result ? result.challenge : undefined, expected, html);
  }
});
