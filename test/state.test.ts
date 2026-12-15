import assert from "node:assert/strict";
import { test } from "node:test";
import { ariaTree } from "../src/aria.ts";
import { reusablePath } from "../src/state.ts";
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
