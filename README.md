# Browsa

Persistent browsers for agents over MCP. Local checks only. No CI, releases, tags or automatic rollout.

## Drive the browser

**The browser is the source of truth.** Run one persistent headed [Helium](https://github.com/imputnet/helium-linux) profile per account/workspace through [OpenCode Browse](https://github.com/anomalyco/browse). Agents own tabs, read snapshots with refs, drive real inputs, observe outcomes.

Page JavaScript only observes. Never set DOM values, script clicks, synthesize events or call POSTs/APIs directly. Pause for human verification in the dashboard. After an uncertain write, observe first. Never auto-replay.

## Progress

- [x] Helium via Browse/MCP: open and restricted profiles, agent tabs, real inputs, stale-ref guards, takeover/revocation aborts, grants across MCP and `/files/*`.
- [x] Scoped Deadbolt `secret` fill on top-level refs: `agents` rules, origin/field/form checks, recent-secret redaction, `--watch` reconnects.
- [x] Durability: restarts keep cookies and sanitized paths; SIGKILL recovers without replay.
- [x] Exclusive leases, live reattach, safe `profiles` metadata, 30m challenge/handback hold. Disk transfers (staged UUID uploads, metadata-only `download:{ref}`), cross-profile isolation.
- [x] Slim image (3.2 → 1.3 GB) deployed. Separate build, code and inputs match `61c72d5`. Profiles and grants kept. Old host stopped for rollback. On the new host, 21 offline and 1 public Helium checks passed. CF Access gates and OAuth discovery verified.
- [x] Popups: one your action opens becomes current. Its opener returns on close. Only observation retries (5s) during redirects. Popups stop the batch. Several or untrusted are announced.
- [x] Readiness: bounded waits for blank shells, busy regions, loading/status text, empty tables and sparse empty states (provisional 5s; sidebars ignored). `loading` never proves absence. `maxChars` 1000–24000.
- [x] Sign-in verdicts: weak or conflicting evidence is `uncertain`.
- [x] `screenshot`, `dialog` and document status: re-read after tab switches and late navigation. HTTP ≥400 never verifies `expect`.
- [x] Blind trials (earlier candidate): 12/12 twice, no duplicate writes.
- [x] Live read-only on `2391bb3`: 3/3 SaaS checks, one login each. SSO popups needed a re-read and one page was falsely empty. Fixed, offline proof only. Live Google: earlier candidate.
- [x] Offline T3 agent on `2391bb3` via stdio: popup login, board lookup, chart, no retries.
- [ ] **Next proof**: the popup-return and false-empty fixes on real sites.
- [ ] Live OAuth sign-in and revocation (untested), disposable client.

## Limitations

- Readiness and sign-in verdicts are heuristics. Empty states can be wrong after 5s. Late data without a loading signal is undetectable. Slow openers can be stale.
- One Linux x86-64 container; ≤9 relays share one OS user and Xvfb display.
- First in-tab navigation after launch: ~11s.
- Cookies/`localStorage` unflushed at SIGKILL may be lost.
- `scripts/file.ts` needs the owner's Access identity: `CF_ACCESS_CLIENT_ID`/`SECRET` or `CF_ACCESS_JWT`. Transfers ≤2 MiB.
- Redaction covers the current page or 60s. Screenshots check known secrets for 10m, except in images, canvas and closed shadow roots.
- Dialogs: `prompt()` can only be dismissed. Browse accepts `beforeunload`. The dashboard cannot answer, so hand back.

## Use it

In the dashboard, **+** creates a profile (blank for any public HTTPS site, or list HTTPS origins). Start, grant, take over and hand back there.

| MCP tool | Behavior |
| --- | --- |
| `profiles` | Granted profiles with `sites`, `state`, `resumable` and busy `guidance`. |
| `open` | `url`/`path`, `resume: true` alone (relaunch idle or claim handback), or with `session` (reattach). |
| `run` | Observe, or one of `navigate`, `tab`, `download`, `secret`, `dialog`, `screenshot`, or ≤8 `steps` (`click`, `fill`, `type`, `select`, `press`, `scroll`, `upload`). Actions need the latest `revision`. |
| `close` | Release the browser, keep profile data. |

`tab`: `"list"`, ID, `{ open }`, `"close"`. `download`: `"list"`, `{ ref }`, `{ name, offset? }`. On disk: `BROWSA_MCP_URL=... node scripts/file.ts upload <session> <file>` then `upload: { ref, file }`, or `download <session> <name> <dest>`. `find` filters rows, `changes` diffs pages, `waitFor`/`expect` check full snapshots. `refused` means nothing was sent; `uncertain` means inspect first.

`screenshot: true` returns the viewport as a JPEG MCP image (≤1 MiB, never stored) and keeps refs. Refused, before or after capture, if any frame shows a filled password/code field, disclosed code or recent secret, or if the page, tab or control changed.

A native dialog pauses the page and returns `dialog: { type, message }`. Answer once with `dialog: "accept"` or `"dismiss"` and that `revision`. Never repeat the triggering action. Answer later ones separately.

## Secret fill

Overlay `compose.deadbolt.yaml` on `compose.yaml`, with `BROWSA_STATE` as an absolute private directory. It runs a separate `agents`-only worker over a private Unix socket. Unlock it after each worker restart. Or run on the host: `node scripts/deadbolt.ts /private/rules.json --watch`.

Private rules bind `identity`, `profile`, `item`, `origins` and optional `fields` (`username`, `password`, `otp`). Then `run` with `secret: { ref, item, field }`, one field at a time.

## Run

Linux, Node 24.12+, pinned pnpm, Xvfb, xauth, Chromium deps. `pnpm install --frozen-lockfile`, `pnpm exec playwright-core install --no-shell chromium`, `pnpm run check`, `pnpm run bench`. Sandboxed Helium uses the image, `compose.yaml` security options, read-only `test` and `scripts`, no data volume: `xvfb-run -a node --test --test-concurrency=1 test/helium-{page,popup,workflow}.ts`. `helium.ts` needs internet.

Configure Cloudflare Access apps for dashboard (7318) and MCP (7317) via `BROWSA_ACCESS` JSON (`team`, `owner`, `dashboard`, `mcp`). Idle limits: 10m agent, 30m human/challenge/handback.
