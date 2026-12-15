import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, readlinkSync, statSync } from "node:fs";
import { parseSync } from "oxc-parser";

function fail(file: string, message: string) {
  console.error(`${file}: ${message}`);
  process.exitCode = 1;
}

if (readlinkSync("CLAUDE.md") !== "AGENTS.md") fail("CLAUDE.md", "Link to AGENTS.md.");
const paths = execFileSync("git", ["ls-files", "-z", "--cached", "--others", "--exclude-standard"], {
  encoding: "utf8",
}).split("\0");
let instructions = 0;
for (const path of new Set(paths)) {
  if (!path || path === "CLAUDE.md" || !existsSync(path)) continue;
  if (/\.(mdx?|mdc|markdown)$|(^|\/)\.cursorrules$/i.test(path)) {
    const size = statSync(path).size;
    const cap = path === "README.md" ? 6000 : 3000;
    if (size > cap) fail(path, `${size} bytes exceeds ${cap}. Keep each decision in one place.`);
    if (/(^|\/)(agents(\.override)?|claude(\.local)?|gemini|skill|copilot-instructions)\.md$|(^|\/)\.(agents?|claude|codex|cursor|cursorrules|github)\b/i.test(path)) {
      instructions += size;
    }
  }
  if (!/\.[cm]?[jt]sx?$/.test(path)) continue;
  const source = readFileSync(path, "utf8");
  for (const comment of parseSync(path, source).comments) {
    const text = comment.value.trim();
    if (/^Upstream: https:\/\/\S+ \S/.test(text)) continue;
    if (comment.start === 0 && /^(@license|SPDX-License-Identifier:) /.test(text)) continue;
    const line = source.slice(0, comment.start).split("\n").length;
    fail(`${path}:${line}`, "Express this in a name, type or check. Cite external constraints with // Upstream: https://… reason.");
  }
}
if (instructions > 700) fail("Agent instructions", `${instructions} bytes exceeds the combined 700-byte budget.`);
