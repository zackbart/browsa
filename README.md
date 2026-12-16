# Browsa

Persistent browsers for agents over MCP. Source of truth. Local checks only: no CI, releases or tags.

## Drive the browser

**The browser is the source of truth.** Run one persistent headed [Helium](https://github.com/imputnet/helium-linux) profile per account/workspace through [OpenCode Browse](https://github.com/anomalyco/browse), with optional origin limits. Agents own tabs, read compact snapshots with refs, drive real inputs, observe outcomes, close/resume profiles.

Use page JavaScript for observation only — never DOM value assignment, scripted clicks, synthetic events, or direct POSTs/APIs. Pause for human verification via dashboard takeover. After an uncertain write, observe before acting; never replay automatically.

## Progress

- [x] Helium via Browse/MCP: open and restricted profiles, agent tabs, real inputs, stale-ref guards, takeover/revocation aborts, grants across MCP and `/files/*`.
- [x] Scoped Deadbolt `secret` fill on top-level refs: host-side `agents` rules, origin/field/form checks, recent-secret redaction, `--watch` reconnects.
- [x] Durability: restarts keep cookies and sanitized paths; SIGKILL recovers without replay.
- [x] Exclusive leases, live reattach, safe `profiles` metadata, 30m challenge/handback hold. Disk file transfer (`scripts/file.ts`, staged UUID uploads, metadata-only `download:{ref}`), cross-profile isolation.
- [x] Live compose deploy with `--watch` worker, CF Access and OAuth discovery. **Live still runs `f1f8e4b`**, without `(local)` items.
- [x] Popups (local): one your action opens becomes current; its opener returns on close. Only observation retries (5s) while it redirects. Popups stop the batch; several or untrusted are announced.
- [x] Readiness (local): bounded waits for blank shells, busy regions, loading/status text, empty tables and sparse empty states (provisional 5s; sidebars ignored). `loading` never proves absence. `maxChars` 1000–24000.
- [x] Conservative sign-in verdicts (local): weak or conflicting evidence is `uncertain`.
- [x] `screenshot`, `dialog` and document status (local): re-read after tab switches and late navigation. HTTP ≥400 never verifies `expect`.
- [x] Blind trials (earlier candidate): 12/12 twice, no duplicate writes.
- [x] Live read-only on `2391bb3`: 3/3 SaaS checks, one login each. SSO popups needed a re-read; one page was falsely empty twice. Fixed (offline proof). Live Google: earlier candidate.
- [x] Native T3 agent on `2391bb3` via stdio bridge, offline: popup login, board lookup, chart; 10 tools, no retries.
- [x] Slim image (local): 3.2 → 1.3 GB; `playground` also runs Helium.
- [ ] **Next proof**: the two fixes on real sites.
- [ ] Live CF Access OAuth sign-in and revocation, disposable client.

No automatic rollout.

## Limitations

- Readiness and sign-in verdicts are heuristics. Empty states can be wrong even after 5s; late data without a loading signal is undetectable. Slow openers can be stale.
- One Linux x86-64 container; ≤9 relays share one OS user and Xvfb display.
- First in-tab navigation after launch: ~11s.
- Cookies/`localStorage` unflushed at SIGKILL may be lost.
- `scripts/file.ts` needs the owner's Access identity: `CF_ACCESS_CLIENT_ID`/`SECRET` or `CF_ACCESS_JWT`. Transfers ≤2 MiB.
- Redaction covers the current page or 60s. Screenshots check known secrets for 10m, not text in images, canvas or closed shadow roots.
- Dialogs: `prompt()` can only be dismissed. Browse accepts `beforeunload`. The dashboard cannot show or answer dialogs; hand back to the agent.

## Use it

In the dashboard, **+** creates a profile (blank origin for any public HTTPS site, or HTTPS origins to restrict). Start, grant, take over and hand back there.

| MCP tool | Behavior |
| --- | --- |
| `profiles` | Granted profiles with `sites`, `state`, `resumable` and busy `guidance`. |
| `open` | `url`/`path`, `resume: true` alone (relaunch idle or claim handback), or with `session` (reattach). |
| `run` | Observe, or one of `navigate`, `tab`, `download`, `secret`, `dialog`, `screenshot`, or ≤8 `steps` (`click`, `fill`, `type`, `select`, `press`, `scroll`, `upload`). Actions need the latest `revision`. |
| `close` | Release the browser, keep profile data. |

`tab`: `"list"`, ID, `{ open }`, `"close"`. `download`: `"list"`, `{ ref }`, `{ name, offset? }`. Disk transfers: `BROWSA_MCP_URL=... node scripts/file.ts upload <session> <file>` then `upload: { ref, file }`, or `download <session> <name> <dest>`. `find` filters rows, `changes` diffs pages, `waitFor`/`expect` check full snapshots. `refused` means nothing was sent; `uncertain` means inspect first.

`screenshot: true` returns the viewport as a JPEG MCP image (≤1 MiB, never stored) and keeps refs. Refused, before and after capture, if any frame shows a filled password/code field, a disclosed code or a recent secret, or if the page, tab or control changed.

A native dialog pauses the page and returns `dialog: { type, message }`. Answer once with `dialog: "accept"` or `"dismiss"` and that `revision`. Never repeat the triggering action. Answer later ones separately.

## Secret fill

On the host: `node scripts/deadbolt.ts /private/rules.json --watch`. Private rules bind `identity`, `profile`, `item`, `origins` and optional `fields` (`username`, `password`, `otp`). Then `run` with `secret: { ref, item, field }`, one field at a time.

## Run

Linux, Node 24.12+, pinned pnpm, Xvfb, xauth, Chromium deps. `pnpm install --frozen-lockfile`, `pnpm exec playwright-core install --no-shell chromium`, `pnpm run check`, `pnpm run bench`. Sandboxed Helium: run the image with `compose.yaml`'s security options, `test` and `scripts` mounted read-only, no data volume: `xvfb-run -a node --test --test-concurrency=1 test/helium-{page,popup,workflow}.ts`. `helium.ts` needs internet.

Configure Cloudflare Access apps for dashboard (7318) and MCP (7317) via `BROWSA_ACCESS` JSON (`team`, `owner`, `dashboard`, `mcp`). Idle limits: 10m agent, 30m human/challenge/handback.
