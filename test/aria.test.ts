import assert from "node:assert/strict";
import { test } from "node:test";
import { ariaTree } from "../src/aria.ts";
import { View } from "../src/view.ts";

test("Browse keeps action refs with table matches and excludes field values and link targets", () => {
  const tree = ariaTree(`- main [ref=a1]:
  - row [ref=a2]:
    - cell "Blue" [ref=a3]
    - button "Details" [ref=a4] [cursor=pointer]
  - textbox "Password" [ref=a5]: never-visible
  - link "Account" [ref=a6]:
    - /url: https://example.com/?key=never-visible
  - text: [ref=a7] page text
  - checkbox "Remember" [checked] [ref=f1a8]
  - button "Use [ref=a123]" [disabled] [ref=a9]`);
  const view = new View();
  const meta = { title: "", url: "https://example.com/" };
  const shown = view.render(tree, 1, "full", 0, undefined, meta);
  assert.match(shown.view, /checkbox Remember checked=true/);
  assert.match(shown.view, /button Use \[ref=a123\] disabled/);
  assert.doesNotMatch(shown.view, /never-visible/);
  assert.deepEqual([...view.refs.values()], ["a3", "a4", "a5", "a6", "f1a8", "a9"]);
  const filtered = view.render(tree, 2, "full", 0, "blue details", meta);
  assert.match(filtered.view, /cell Blue\n2.2 button Details/);
  assert.equal(view.refs.get("2.2"), "a4");
  assert.equal(view.render(tree, 3, "full", 0, "never-visible", meta).total, 0);
});

test("login dialogs appear before long background pages", () => {
  const rows = Array.from({ length: 200 }, (_, i) => `  - link "Background item ${i}" [ref=a${i + 10}]`);
  const tree = ariaTree(["- main:", ...rows, '  - dialog "Log in" [ref=a2]:', '    - textbox "Email" [ref=a3]'].join("\n"));
  const result = new View().render(tree, 1, "controls", 0, undefined, { title: "", url: "https://example.com/" });
  assert.match(result.view, /^1.1 textbox Email/);
  assert.ok(result.nextOffset);
});
