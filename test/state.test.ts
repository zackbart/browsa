import assert from "node:assert/strict";
import { test } from "node:test";
import { ariaTree } from "../src/aria.ts";
import { reusablePath, sanitizeResumeTarget } from "../src/state.ts";
import { View, type Node } from "../src/view.ts";

function longRows(count: number): Node[] {
  return Array.from({ length: count }, (_, i) => ({ role: "listitem", name: `Catalog item ${i} with extra padding text` }));
}

test("full-tree outcome detects signed-in, signed-out, expired and challenge beyond paged views", () => {
  const signedInTree: Node[] = [
    {
      role: "main",
      children: [
        ...longRows(120),
        { role: "text", text: "Member #4821" },
        { role: "button", name: "Sign out", ref: "e999" },
      ],
    },
  ];
  const signedIn = new View().render(signedInTree, 1, "full", 0, undefined, {
    url: "https://example.test/account",
    title: "Account",
  }, { expect: { signedIn: true, path: "/account", text: "Member #4821" } });
  assert.ok(signedIn.nextOffset);
  assert.doesNotMatch(signedIn.view, /Member #4821|Sign out/);
  assert.equal(signedIn.outcome?.state, "signed_in");
  assert.equal(signedIn.outcome?.verified, true);
  assert.ok(signedIn.outcome?.evidence?.some(item => item.includes("Sign out")));

  const filtered = new View().render(signedInTree, 1, "full", 0, "Catalog item 5", {
    url: "https://example.test/account",
    title: "Account",
  }, { expect: { signedIn: true, text: "Member #4821" } });
  assert.doesNotMatch(filtered.view, /Member #4821|Sign out/);
  assert.equal(filtered.outcome?.state, "signed_in");
  assert.equal(filtered.outcome?.verified, true);

  const regalLikeTree: Node[] = [
    {
      role: "main",
      children: [
        { role: "heading", name: "My Rewards & Account" },
        ...longRows(120),
        { role: "button", name: "Log in", ref: "e500" },
      ],
    },
  ];
  const regalLike = new View().render(regalLikeTree, 1, "full", 0, undefined, {
    url: "https://example.test/account",
    title: "Rewards",
  }, { expect: { signedIn: true } });
  assert.ok(regalLike.nextOffset);
  assert.equal(regalLike.outcome?.state, "signed_out");
  assert.equal(regalLike.outcome?.verified, false);
  assert.ok(regalLike.outcome?.evidence?.some(item => item.includes("Log in")));

  const expiredTree: Node[] = [
    {
      role: "main",
      children: [
        ...longRows(120),
        { role: "text", text: "Session expired. Please sign in again." },
        { role: "link", name: "Sign in", ref: "e501" },
      ],
    },
  ];
  const expired = new View().render(expiredTree, 1, "full", 0, undefined, {
    url: "https://example.test/account",
    title: "Account",
  }, { expect: { signedIn: true } });
  assert.equal(expired.outcome?.state, "expired");
  assert.equal(expired.outcome?.verified, false);

  const redirected = new View().render([{ role: "button", name: "Log in", ref: "e1" }], 1, "full", 0, undefined, {
    url: "https://example.test/login",
    title: "Log in",
  }, { requestedPath: "/account", expect: { signedIn: true, path: "/account" } });
  assert.equal(redirected.outcome?.state, "expired");
  assert.equal(redirected.outcome?.verified, false);
  assert.equal(redirected.outcome?.redirectedFrom, "/account");

  const challengeTree: Node[] = [
    {
      role: "main",
      children: [
        ...longRows(120),
        { role: "dialog", name: "Security check", children: ["Verify you are human to continue."] },
      ],
    },
  ];
  const challenge = new View().render(challengeTree, 1, "full", 0, undefined, {
    url: "https://example.test/account",
    title: "Account",
  }, { expect: { signedIn: true } });
  assert.match(challenge.view, /^dialog Security check/);
  assert.equal(challenge.outcome?.state, "challenge");
  assert.equal(challenge.outcome?.verified, false);

  const relayBlocked = new View().render([{ role: "button", name: "Sign out", ref: "e1" }], 1, "full", 0, undefined, {
    url: "https://example.test/account",
    title: "Account",
  }, { challenge: { status: "blocked", recommendation: "handoff" }, expect: { signedIn: true } });
  assert.equal(relayBlocked.outcome?.state, "challenge");
  assert.equal(relayBlocked.outcome?.verified, false);
});

test("contradictory, uncertain, HTTP error and privacy boundaries stay bounded", () => {
  const contradictory = new View().render([
    { role: "button", name: "Log in", ref: "e1" },
    { role: "button", name: "Sign out", ref: "e2" },
  ], 1, "full", 0, undefined, { url: "https://example.test/", title: "Home" }, { expect: { signedIn: true } });
  assert.equal(contradictory.outcome?.state, "uncertain");
  assert.equal(contradictory.outcome?.verified, false);
  assert.ok(contradictory.outcome?.evidence?.some(item => item.includes("Log in")));
  assert.ok(contradictory.outcome?.evidence?.some(item => item.includes("Sign out")));

  const plainAccountPath = new View().render([
    { role: "heading", name: "Welcome" },
  ], 1, "full", 0, undefined, { url: "https://example.test/account", title: "Account" }, {
    expect: { signedIn: true, path: "/account" },
  });
  assert.equal(plainAccountPath.outcome?.state, "uncertain");
  assert.equal(plainAccountPath.outcome?.verified, false);

  const accountTextOnly = new View().render([
    { role: "heading", name: "Member #4821" },
  ], 1, "full", 0, undefined, { url: "https://example.test/account", title: "Account" }, {
    expect: { signedIn: true, path: "/account", text: "Member #4821" },
  });
  assert.equal(accountTextOnly.outcome?.state, "uncertain");
  assert.equal(accountTextOnly.outcome?.verified, false);

  const unauthorized = new View().render([
    { role: "button", name: "Sign out", ref: "e1" },
  ], 1, "full", 0, undefined, { url: "https://example.test/account", title: "Account" }, {
    httpStatus: 401,
    expect: { signedIn: true },
  });
  assert.equal(unauthorized.outcome?.state, "expired");
  assert.equal(unauthorized.outcome?.httpStatus, 401);
  assert.equal(unauthorized.outcome?.verified, false);

  const failedWrite = new View().render([
    { role: "button", name: "Sign out", ref: "e1" },
  ], 1, "full", 0, undefined, { url: "https://example.test/account", title: "Account" }, {
    actionError: "Outcome unknown. Expected text did not appear. Inspect before retrying.",
  });
  assert.equal(failedWrite.outcome?.state, "uncertain");

  const secretTree = ariaTree(`- main:
  - textbox "Password" [ref=a1]: super-secret-pass
  - alert: ${"Alert detail ".repeat(20)}
  - alert: Second alert
  - alert: Third alert
  - alert: Fourth alert
  - alert: Fifth alert
  - alert: Sixth alert
  - alert: Seventh alert`);
  const checked = new View().render(secretTree, 1, "full", 0, undefined, {
    url: "https://example.test/login",
    title: "Sign in",
  }, { expect: { text: "super-secret-pass" } });
  assert.equal(checked.outcome?.verified, false);
  assert.ok((checked.outcome?.evidence?.length ?? 0) <= 6);
  for (const item of checked.outcome?.evidence ?? []) {
    assert.ok(item.length <= 120);
  }
  assert.doesNotMatch(JSON.stringify(checked), /super-secret-pass/);

  const view = new View();
  const meta = { url: "https://example.test/account", title: "Account" };
  const first = view.render([{ role: "button", name: "Sign out", ref: "e1" }], 1, "full", 0, undefined, meta);
  assert.equal(first.outcome?.state, "signed_in");
  const unchanged = view.render([{ role: "button", name: "Sign out", ref: "e1" }], 2, "changes", 0, undefined, meta);
  assert.equal(unchanged.outcome, undefined);
  const changed = view.render([{ role: "text", text: "Session expired" }], 3, "changes", 0, undefined, meta);
  assert.equal(changed.outcome?.state, "expired");
});

test("verification rejects incomplete, unrelated and contradictory evidence", () => {
  const meta = { url: "https://example.test/account", title: "Account" };
  const signOut = [{ role: "button", name: "Sign out" }];
  const check = (tree: (Node | string)[], signals: Parameters<View["render"]>[6]) =>
    new View().render(tree, 1, "full", 0, undefined, meta, signals).outcome;
  assert.equal(check([], { expect: { text: "Account", signedIn: true } })?.verified, false);
  assert.equal(check(signOut, { expect: { path: "/" } })?.verified, false);
  assert.equal(check(signOut, { expect: { text: "button" } })?.verified, false);
  assert.equal(check(signOut, { expect: { absent: "error" }, truncated: true })?.verified, false);
  assert.equal(check(signOut, { expect: { signedIn: true }, truncated: true })?.verified, false);
  assert.equal(check(signOut, { expect: { path: "/account" }, httpStatus: 503 })?.verified, false);
  assert.equal(check(signOut, { expect: { absent: "login" }, challenge: { status: "blocked", recommendation: "stop" } })?.verified, false);
  assert.equal(check(["Session expired"], { expect: { path: "/account" } })?.verified, false);
  assert.equal(check(["Session expired"], { expect: { signedIn: false } })?.verified, true);
  for (const path of ["/auth/start", "/en/log-out", "/oauth2/callback", "/reset-password/token"]) {
    assert.equal(reusablePath(path), false);
  }
  const hidden = [{ role: "paragraph", text: "x".repeat(400) + " failed" }];
  assert.equal(check(hidden, { expect: { absent: "failed" } })?.verified, false);
  assert.equal(check(hidden, { expect: { text: "failed" } })?.verified, true);
});

test("incidental 2FA headings and inbox mentions do not fail text/path checks while real OTP/CAPTCHA still fail", () => {
  const settingsTree: Node[] = [
    { role: "navigation", children: [{ role: "link", name: "Security & 2FA", ref: "a1" }] },
    {
      role: "main",
      children: [
        { role: "heading", name: "Security & 2FA" },
        { role: "text", text: "Manage two-factor authentication and MFA recovery keys." },
        { role: "button", name: "Sign out", ref: "a2" },
      ],
    },
  ];
  const settings = new View().render(settingsTree, 1, "full", 0, undefined, {
    url: "https://example.test/settings",
    title: "Security & 2FA",
  }, { expect: { path: "/settings", text: "Security & 2FA" } });
  assert.equal(settings.outcome?.state, "signed_in");
  assert.equal(settings.outcome?.verified, true);

  const inboxTree: Node[] = [
    {
      role: "main",
      children: [
        { role: "heading", name: "Inbox" },
        {
          role: "table",
          children: [
            {
              role: "row",
              children: [
                { role: "cell", name: "Your verification code is 482913" },
                { role: "cell", name: "You were signed out on iPhone" },
              ],
            },
          ],
        },
        {
          role: "article",
          children: [
            { role: "heading", name: "Security notice" },
            { role: "text", text: "Session expired on an old browser. Use your verification code." },
          ],
        },
      ],
    },
  ];
  const inboxText = new View().render(inboxTree, 1, "full", 0, undefined, {
    url: "https://example.test/inbox",
    title: "Inbox",
  }, { expect: { path: "/inbox", text: "verification code" } });
  assert.equal(inboxText.outcome?.state, "uncertain");
  assert.equal(inboxText.outcome?.verified, true);

  const inboxSignedIn = new View().render(inboxTree, 1, "full", 0, undefined, {
    url: "https://example.test/inbox",
    title: "Inbox",
  }, { expect: { signedIn: true, path: "/inbox" } });
  assert.equal(inboxSignedIn.outcome?.state, "uncertain");
  assert.equal(inboxSignedIn.outcome?.verified, false);

  const realOtp = new View().render([
    { role: "heading", name: "Enter verification code" },
    { role: "textbox", name: "Verification code", ref: "a1" },
  ], 1, "full", 0, undefined, {
    url: "https://example.test/verify",
    title: "Verify",
  }, { expect: { path: "/verify", text: "Verification code" } });
  assert.equal(realOtp.outcome?.state, "challenge");
  assert.equal(realOtp.outcome?.verified, false);

  const realCaptcha = new View().render([
    { role: "checkbox", name: "I'm not a robot", ref: "a1" },
  ], 1, "full", 0, undefined, {
    url: "https://example.test/account",
    title: "Account",
  }, { expect: { path: "/account" } });
  assert.equal(realCaptcha.outcome?.state, "challenge");
  assert.equal(realCaptcha.outcome?.verified, false);
});

test("sanitizeResumeTarget keeps safe origin/path, flags dropped query/hash, and rejects tokens/transient paths", () => {
  const restrictedSites = new Set(["https://app.example.test"]);
  assert.deepEqual(
    sanitizeResumeTarget("https://app.example.test/account?tab=billing&token=abc#top", "https://app.example.test", restrictedSites),
    { ok: true, target: "/account", dropped: true },
  );
  assert.deepEqual(
    sanitizeResumeTarget("https://app.example.test/account", "https://app.example.test", restrictedSites),
    { ok: true, target: "/account", dropped: false },
  );
  assert.deepEqual(
    sanitizeResumeTarget("https://app.example.test/dashboard?view=compact", "", undefined),
    { ok: true, target: "https://app.example.test/dashboard", dropped: true },
  );
  assert.deepEqual(
    sanitizeResumeTarget("https://user:pass@app.example.test/account", "", undefined),
    { ok: false, reason: "userinfo" },
  );
  for (const unsafe of [
    "/oauth/callback",
    "/verify/step2",
    "/magic-link/accept",
    "/items/eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0",
    "/r/9f8e7d6c5b4a32109f8e7d6c5b4a",
    "/share/AbCdEf1234567890GhIjKlMnOpQrStUvWx",
    "/token/abc",
  ]) {
    assert.equal(reusablePath(unsafe), false, unsafe);
    assert.deepEqual(
      sanitizeResumeTarget("https://app.example.test" + unsafe, "", undefined),
      { ok: false, reason: "path" },
    );
  }
  assert.equal(reusablePath("/workspaces/550e8400-e29b-41d4-a716-446655440000"), true);
});

test("long-page changes produce compact deltas with stable refs, truncation honesty, and group-matched controls+find", () => {
  const makeTable = (changedIndex?: number): Node[] => [
    {
      role: "main",
      children: [
        {
          role: "table",
          children: Array.from({ length: 220 }, (_, i) => {
            const id = 1001 + i;
            const status = i === changedIndex ? "Approved" : i % 10 === 6 ? "Overdue" : "Open";
            return {
              role: "row",
              children: [
                { role: "cell", name: `#${id}`, ref: `c${id}a` },
                { role: "cell", name: `Customer ${i + 1} details padding`, ref: `c${id}b` },
                { role: "cell", name: status, ref: `c${id}c` },
                { role: "button", name: "Approve", ref: `b${id}` },
                { role: "link", name: "Details", ref: `l${id}` },
              ],
            };
          }),
        },
      ],
    },
  ];
  const meta = { url: "https://example.test/orders", title: "Orders" };
  const view = new View();
  const initial = view.render(makeTable(), 1, "full", 0, undefined, meta);
  assert.ok(initial.nextOffset && initial.total && initial.total > 1000);
  const firstApproveRef = initial.view.split("\n").find(line => line.includes("button Approve"))?.match(/^\d+\.\d+/)?.[0];
  assert.ok(firstApproveRef);

  const delta = view.render(makeTable(186), 2, "changes", 0, undefined, meta);
  assert.equal(delta.mode, "changes");
  assert.equal(delta.nextOffset, undefined);
  assert.match(delta.view, /cell Approved/);
  assert.ok(delta.view.length < 120);
  assert.equal(view.refs.get(firstApproveRef), "b1001");

  const truncatedDelta = view.render(makeTable(186), 3, "changes", 0, undefined, meta, { truncated: true });
  assert.equal(truncatedDelta.mode, "changes");
  assert.equal(truncatedDelta.outcome?.state, "uncertain");
  assert.ok(truncatedDelta.outcome?.evidence?.includes("snapshot truncated"));

  const controlsFound = new View().render(makeTable(), 4, "controls", 0, "#1187", meta);
  assert.equal(controlsFound.mode, "controls");
  assert.match(controlsFound.view, /button Approve/);
  assert.match(controlsFound.view, /link Details/);
  assert.doesNotMatch(controlsFound.view, /cell #1187/);
  assert.equal(controlsFound.total, 2);
});
