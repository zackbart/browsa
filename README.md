# Browsa

Dedicated persistent browsers for agents over MCP: Aside's ordinary agent workflow on a server. Source of truth for development. Local checks only. Skip CI, releases and tags.

## Drive the browser

**The browser is the source of truth.** Run one persistent headed [Helium](https://github.com/imputnet/helium-linux) profile per account/workspace through [OpenCode Browse](https://github.com/anomalyco/browse), with optional origin limits. Agents own tabs across calls, read compact snapshots with refs, drive real inputs (`click`, `fill`, `type`, `select`, `press`, `scroll`, `upload`), observe outcomes, and close/resume profiles.

Use page JavaScript for observation only — never DOM value assignment, scripted clicks, synthetic events, or direct POSTs/APIs. Pause for human verification via dashboard takeover. After an uncertain write, observe before acting; never replay automatically.

## Progress

- [x] Persistent headed Helium via Browse/MCP: unrestricted HTTPS & restricted profiles, agent tabs, real inputs (`select` by label/value), stale-ref guards, takeover/revocation aborts, and grant revocation across MCP and `/files/*`.
- [x] Scoped Deadbolt `secret` fill on top-level refs: host resolves `agents` items only, checks grant/origin/fields/effective form actions (`<base href>`, `formaction`)/top-level frames, redacts recent secrets, pauses secret frames, and reconnects `--watch` across restarts.
- [x] Durability verified on fresh sandboxed image: restarts keep cookies/sanitized paths; SIGKILL recovers cleanly without stale locks or replay; 12 open/close cycles leak no processes/slots/`/tmp`; v1/v2 SQLite upgrades cleanly.
- [x] Exclusive leases across shared identities (`open(resume:true, session)` live reattach), safe `profiles` metadata, unrestricted dashboard start URL, and 30m challenge/handback hold without polling.
- [x] Disk file transfer (`scripts/file.ts` over `/files/{upload,download}`, staged `file` UUID uploads, metadata-only `download:{ref}`) keeping 1 MiB <1 KB/call, cross-profile isolation, plus no-snapshot `tab:"list"` and `download` list/read.
- [x] Compact `changes` deltas (>10k-char pages, stable refs/truncation honesty), group-matched `controls`+`find`, explicit validation errors, `refused` vs `uncertain` writes, and safe tab titles/popup notices.
- [x] Live compose deploy: volume migrated, persistent unrestricted profiles/owner grants, systemd user `--watch` worker (restart/reconnect verified), and CF Access dashboard/MCP gating + OAuth discovery.
- [ ] **Next proof** — verify live CF Access OAuth revocation with an isolated disposable OAuth client (distinct from app grants).

## Limitations

- Single Linux x86-64 container hosts ≤9 concurrent Helium relays sharing one OS user and Xvfb display.
- Synthetic tests mock `deadbolt`; isolated live vault fill/restart passed; live CF Access OAuth revocation (distinct from app grants) awaits a disposable OAuth client.
- Unflushed in-memory cookies/`localStorage` at `SIGKILL` may not survive (normal restarts keep them; SIGKILL recovers cleanly).
- `scripts/file.ts` needs the owner's Access identity: Service Token MCP uses `CF_ACCESS_CLIENT_ID`/`SECRET`; user OAuth needs `CF_ACCESS_JWT` (`cloudflared access token`) or MCP base64 (≤2 MiB).
- Ephemeral secret redaction is bounded (current page or 60s); frame pauses inspect visible populated secret inputs.
- Native `alert`/`confirm`/`prompt` dialogs and transfers >2 MiB are unsupported. Shared grants share site storage.

## Use it

Use **+** in the dashboard to create a profile (blank origin for any public HTTPS site, or HTTPS origins to restrict), start profiles (explicit HTTPS URL if unrestricted), manage grants, and take over or hand back tabs.

| MCP tool | Behavior |
| --- | --- |
| `profiles` | Granted profiles with `sites`, `state`, `resumable`, and busy `guidance` (no sessions, users, or live URLs). |
| `open` | Start with `url`/`path`, `resume: true` alone (relaunch idle at last verified sanitized path or claim handback), or `resume: true` + `session` (reattach active lease). |
| `run` | Observe or use latest `revision` to navigate (`path`, `https://`, `back`), manage Helium `tab`s, transfer files, run `secret` fill, or batch ≤8 actions (`click`, `fill`, `type`, `select`, `press`, `scroll`, `upload`). |
| `close` | Release the browser while keeping profile data and session cookies. |

`select` matches label or value. `tab`: `"list"` (no snapshot), ID, `{ open }`, or `"close"`. `download`: `"list"`, `{ ref }` (metadata only), or `{ name, offset? }` (256 KiB base64 chunk, no snapshot). Disk transfers: `BROWSA_MCP_URL=... node scripts/file.ts upload <session> <file>` then `upload: { ref, file }`, or `download <session> <name> <dest>` after `download: { ref }`. `find` group-matches rows including in `controls` mode; `changes` diffs full pages; `waitFor`/`expect` check full snapshots. `refused`/`uncertain` separate pre-input refusal from uncertain writes; `diagnose: true` returns proxy failure counts.

## Secret fill

Run `node scripts/deadbolt.ts /private/rules.json --watch` on the host. Private JSON rules bind `identity`, `profile`, `item` (`agents` short ID), `origins`, and optional `fields` (`username`, `password`, `otp`). Call `run` with `session`, `revision`, and `secret: { ref, item, field }` one field at a time.

## Run

Linux, Node 24.12+, pinned pnpm, Xvfb, xauth, Chromium deps. Run `pnpm install --frozen-lockfile`, `pnpm exec playwright-core install --no-shell chromium`, and `pnpm run check`. Sandboxed Helium checks: `docker compose run --rm --no-deps -v "$PWD/test:/app/test:ro" -v "$PWD/scripts:/app/scripts:ro" browsa xvfb-run -a node --test --test-concurrency=1 test/helium.ts test/helium-workflow.ts`.

Configure Cloudflare Access apps for dashboard (7318) and MCP (7317) via `BROWSA_ACCESS` JSON (`team`, `owner`, `dashboard`, `mcp`). Clients use `/mcp` and `/files/{upload,download}`. Idle limits: 10m agent, 30m human/challenge/handback.
