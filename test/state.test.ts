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

const outcomeOf = (path: string, title: string, tree: (Node | string)[], signals?: Parameters<View["render"]>[6]) =>
  new View().render(tree, 1, "full", 0, undefined, { url: "https://example.test" + path, title }, signals).outcome;

test("auth-like routes, links and copy never imply a signed-out page", () => {
  const cases: [string, string, (Node | string)[], string?][] = [
    ["/auth/audience", "Audience – Auth Platform", [
      { role: "heading", name: "Audience" },
      { role: "paragraph", text: "Test users must sign in again after 7 days. Authentication required for all users." },
      { role: "button", name: "Add users" },
    ], "/apis/credentials/consent"],
    ["/project/1/boards", "Sign In Funnel - Analytics", [
      { role: "navigation", children: [
        { role: "link", name: "Sign In" },
        { role: "link", name: "Sign In Funnel" },
        { role: "link", name: "Sign Out Funnel" },
        { role: "button", name: "Log in" },
      ] },
      { role: "heading", name: "Sign In Funnel" },
      { role: "link", name: "Login conversion" },
      { role: "textbox", name: "Search boards" },
    ]],
    ["/auth/users", "Users", [
      { role: "heading", name: "Create user" },
      { role: "textbox", name: "Email" },
      { role: "textbox", name: "Password" },
      { role: "button", name: "Create user" },
    ]],
    ["/settings", "Settings", [
      { role: "textbox", name: "Current password" },
      { role: "textbox", name: "New password" },
      { role: "switch", name: "Login required" },
      { role: "text", text: "Session expired errors" },
    ]],
    ["/login", "Loading", []],
  ];
  for (const [path, title, tree, requestedPath] of cases) {
    const outcome = outcomeOf(path, title, tree, { requestedPath });
    assert.equal(outcome?.state, "uncertain", path + JSON.stringify(outcome));
    assert.equal(outcome?.redirectedFrom, undefined);
    assert.equal(outcomeOf(path, title, tree, { expect: { signedIn: true } })?.verified, false);
    assert.equal(outcomeOf(path, title, tree, { expect: { signedIn: false } })?.verified, false);
    const signedIn = outcomeOf(path, title, [...tree, { role: "button", name: "Sign out" }], { requestedPath });
    assert.equal(signedIn?.state, "signed_in", path);
  }
  assert.equal(reusablePath("/auth/audience"), false);
  assert.equal(outcomeOf("/", "", [], { expect: { absent: "error" } })?.verified, false);
});

test("login forms, login redirects, expiry and challenges keep their verdicts", () => {
  const email: Node = { role: "textbox", name: "Email or phone" };
  const password: Node = { role: "textbox", name: "Password" };
  const next: Node = { role: "button", name: "Next" };
  const forms: [string, string, (Node | string)[]][] = [
    ["/", "Acme", [password, { role: "button", name: "Sign in" }]],
    ["/", "Acme", [{ role: "table", children: [{ role: "row", children: [password, { role: "button", name: "Login" }] }] }]],
    ["/login", "Acme", [{ role: "heading", name: "Welcome back" }, password, next]],
    ["/v3/signin/identifier", "Sign in - Accounts", [email, next]],
    ["/auth/start", "Acme", [{ role: "heading", name: "Log in to Acme" }, { role: "link", name: "Continue with Google" }]],
    ["/", "Acme", [{ role: "dialog", name: "Log in", children: [{ role: "textbox", name: "Email" }] }]],
  ];
  for (const [path, title, tree] of forms) {
    assert.equal(outcomeOf(path, title, tree)?.state, "signed_out", path + title);
    assert.equal(outcomeOf(path, title, tree, { expect: { signedIn: false } })?.verified, true);
  }
  const redirected = outcomeOf("/auth/start", "Sign in to Acme", [next], { requestedPath: "/boards" });
  assert.equal(redirected?.state, "expired");
  assert.equal(redirected?.redirectedFrom, "/boards");

  const signOut: Node = { role: "button", name: "Sign out" };
  for (const message of ["Your session has expired due to inactivity.", "You’ve been signed out.", "For your security, your session timed out."]) {
    assert.equal(outcomeOf("/app", "App", [{ role: "paragraph", text: message }])?.state, "expired", message);
    assert.equal(outcomeOf("/app", "App", [signOut, { role: "paragraph", text: message }])?.state, "uncertain", message);
    assert.equal(outcomeOf("/app", "App", [signOut, { role: "alert", text: message }])?.state, "expired", message);
  }
  assert.equal(outcomeOf("/app", "App", [{ role: "alert", text: "Please sign in to continue" }])?.state, "expired");
  assert.equal(outcomeOf("/auth/audience", "Audience", [signOut], { httpStatus: 401 })?.state, "expired");
  assert.equal(outcomeOf("/login", "Sign in", [{ role: "textbox", name: "Verification code" }])?.state, "challenge");
});

test("maxChars reads a long sidebar and board in one bounded call without changing the compact default", () => {
  const meta = { url: "https://example.test/boards", title: "Boards" };
  const board = (count: number, status = "Ready"): Node[] => [
    { role: "navigation", children: Array.from({ length: count }, (_, i) => ({ role: "link", name: `Saved board ${i}`, ref: `n${i}` })) },
    { role: "main", children: [
      { role: "heading", name: "Weekly board", ref: "h" },
      { role: "text", text: status },
      { role: "button", name: "Edit board", ref: "edit" },
    ] },
  ];
  const refFor = (view: string, name: string) => view.split("\n").find(line => line.endsWith(name))?.split(" ")[0] ?? "";

  const compact = new View().render(board(180), 1, "full", 0, undefined, meta);
  assert.deepEqual(new View().render(board(180), 1, "full", 0, undefined, meta, undefined, 3200), compact);
  assert.deepEqual(new View().render(board(180), 1, "full", 0, undefined, meta, undefined, Number.NaN), compact);
  assert.ok(compact.view.length <= 3200 && compact.nextOffset);
  assert.doesNotMatch(compact.view, /Edit board/);

  const view = new View();
  const long = view.render(board(180), 1, "full", 0, undefined, meta, undefined, 12_000);
  assert.equal(long.nextOffset, undefined);
  assert.ok(long.view.split("\n").length > 180);
  const edit = refFor(long.view, "button Edit board");
  assert.equal(view.refs.get(edit), "edit");

  const delta = view.render(board(180, "Saved"), 2, "changes", 0, undefined, meta);
  assert.equal(delta.mode, "changes");
  assert.equal(delta.view, "text Saved");
  assert.equal(view.refs.get(edit), "edit");

  for (const [requested, limit] of [[1, 1000], [1500.9, 1500], [1e9, 24_000]] as const) {
    const paged = new View();
    const lines: string[] = [];
    let offset: number | undefined = 0;
    while (offset !== undefined) {
      const page = paged.render(board(1500), 1, "full", offset, undefined, meta, undefined, requested);
      assert.ok(page.view.length <= limit && page.view.length > limit - 100 || page.nextOffset === undefined);
      lines.push(...page.view.split("\n"));
      assert.ok(page.nextOffset === undefined || page.nextOffset > offset);
      offset = page.nextOffset;
    }
    assert.equal(lines.length, 1503);
    assert.equal(paged.refs.get(refFor(lines.join("\n"), "button Edit board")), "edit");
  }

  const rewrite = (prefix: string): Node[] =>
    Array.from({ length: 150 }, (_, i) => ({ role: "button", name: `${prefix} item ${i}`, ref: `b${i}` }));
  const small = new View();
  small.render(rewrite("Old"), 1, "full", 0, undefined, meta);
  const overflow = small.render(rewrite("New"), 2, "changes", 0, undefined, meta);
  assert.equal(overflow.mode, "full");
  assert.ok(overflow.nextOffset);
  const large = new View();
  large.render(rewrite("Old"), 1, "full", 0, undefined, meta, undefined, 8000);
  const rewritten = large.render(rewrite("New"), 2, "changes", 0, undefined, meta, undefined, 8000);
  assert.equal(rewritten.mode, "changes");
  assert.equal(large.refs.get(refFor(rewritten.view, "New item 149")), "b149");
});

test("multi-step sign-in wording needs a requirement or an instruction before it is a challenge", () => {
  const settings: [string, string, (Node | string)[]][] = [
    ["/auth/audience", "Audience", [
      { role: "paragraph", text: "Users outside this audience cannot sign in. Two-step verification is managed per user." },
      { role: "button", name: "Add users" },
    ]],
    ["/admin/security", "Two-step verification", [
      { role: "heading", name: "Two-step verification" },
      { role: "paragraph", text: "Two-factor authentication required for all members. Members enter a code when they sign in." },
    ]],
    ["/admin/policy", "Policy", [{ role: "text", text: "Multi-factor verification: off" }, { role: "switch", name: "Multi-factor authentication" }]],
  ];
  for (const [path, title, tree] of settings) {
    const outcome = outcomeOf(path, title, tree, { expect: { path } });
    assert.equal(outcome?.state, "uncertain", JSON.stringify(outcome));
    assert.equal(outcome?.verified, true);
    assert.equal(outcomeOf(path, title, [...tree, { role: "textbox", name: "One-time code" }])?.state, "challenge");
    assert.equal(outcomeOf(path, title, [...tree, { role: "dialog", name: "Verify you are human" }])?.state, "challenge");
    assert.equal(outcomeOf(path, title, [...tree, { role: "alert", text: "Your session has expired." }])?.state, "expired");
  }
  const prompts: [string, string, (Node | string)[]][] = [
    ["/session", "Acme", [{ role: "heading", name: "Two-step verification" }, { role: "paragraph", text: "Check your phone. Tap Yes on the prompt." }]],
    ["/session", "Two-factor verification", [{ role: "text", text: "We sent a code to your email." }]],
    ["/session", "Acme", [{ role: "heading", name: "Multi-factor authentication" }, { role: "text", text: "Enter the 6-digit code from your app." }]],
    ["/session", "Acme", [{ role: "dialog", name: "Two-factor authentication required to continue" }]],
    ["/login", "Acme", [{ role: "heading", name: "2-Step Verification" }, { role: "button", name: "Try another way" }]],
    ["/verify", "Acme", [{ role: "heading", name: "Two-step verification" }]],
  ];
  for (const [path, title, tree] of prompts) {
    assert.equal(outcomeOf(path, title, tree, { expect: { path } })?.state, "challenge", JSON.stringify(tree));
  }
});
