# Browsa

Persistent browsers for agents over MCP. Local checks only. No CI, releases, tags or automatic rollout.

## Drive the browser

**The browser is the source of truth.** Run one persistent headed [Helium](https://github.com/imputnet/helium-linux) profile per account/workspace through [OpenCode Browse](https://github.com/anomalyco/browse). Agents own tabs, read snapshots with refs, drive real inputs, observe outcomes.

Page JavaScript only observes. Never set DOM values, script clicks, synthesize events or call POSTs/APIs directly. Pause for human verification in the dashboard. After an uncertain write, observe first. Never auto-replay.

## Progress

- [x] Helium via Browse/MCP: open and restricted profiles, agent tabs, real inputs, stale-ref guards, takeover/revocation aborts, grants across MCP and `/files/*`.
- [x] Scoped Deadbolt `secret` fill on top-level refs: `agents` rules, origin/field/form checks, recent-secret redaction, `--watch` reconnects.
- [x] CDP close flushes cookies and localStorage. Session cookies restore after clean and crashed exits.
- [x] Exclusive leases, live reattach, safe `profiles` metadata, 30m challenge/handback hold. Disk transfers (staged UUID uploads, metadata-only `download:{ref}`), cross-profile isolation.
- [x] Popups: one your action opens becomes current. Its opener returns on close. Only observation retries (5s) during redirects. Popups stop the batch. Several or untrusted are announced.
- [x] Readiness: bounded waits for blank shells, busy regions, loading/status text, empty tables and sparse empty states (provisional 5s; sidebars ignored). `loading` never proves absence. `maxChars` 1000–24000.
- [x] Sign-in: embedded CAPTCHAs trigger handoff; Turnstile gets 8s to pass alone. Weak evidence is `uncertain`. `navigator.webdriver` unset and `BROWSA_TZ` on the public IP's zone, or Turnstile fails. Regal test login 3/3, no click.
- [x] `screenshot`, `dialog` and document status: re-read after tab switches and late navigation. HTTP ≥400 never verifies `expect`.
- [x] Slim image deployed. Grants, Access, T3 OAuth, Eve token verified; blind trials 12/12.
- [x] Dashboard: WS CDP screencast & input (copy/cut/paste/undo, IME) on takeover including secret screens; agent mode hides secret previews. Contents pinned to 1280×720; clicks map 1:1.
- [ ] **Next proof**: real Regal sign-in, relaunch, popup return, false empties.
- [ ] One engine: `check` drives Playwright Chromium, not Helium.
- [ ] Test OAuth revocation with a disposable client.

## Limitations

- Readiness and sign-in verdicts are heuristics. Empty states can be wrong after 5s. Late data without a loading signal is undetectable. Slow openers can be stale.
- Up to 9 relays share a Linux x86-64 browser container, OS user and X display.
- CPU rendering, no WebGL: Regal blurs ~10 fps. Its Turnstile modal reads `signed_out`.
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

Rules bind `identity`+`profile` to `vault: "agents"` (+ `tags`, PSL/alias URL match) or `item`+`origins`. Dry-run: `deadbolt.ts check`. UI/MCP flag locked vaults.

## Run

Linux, Node 24.12+, pinned pnpm, Xvfb, xauth, Chromium deps. `pnpm install --frozen-lockfile`, `pnpm exec playwright-core install --no-shell chromium`, `pnpm run check`, `pnpm run bench`. Sandboxed Helium uses the image, `compose.yaml` security options, read-only `test` and `scripts`, no data volume: `xvfb-run -a node --test --test-concurrency=1 test/helium-{page,popup,storage,workflow}.ts`. `helium.ts` needs internet.

Configure Cloudflare Access apps for dashboard (7318) and MCP (7317) via `BROWSA_ACCESS` JSON (`team`, `owner`, `dashboard`, `mcp`). Set `BROWSA_TZ` (IANA). Idle limits: 10m agent, 30m human/challenge/handback.
