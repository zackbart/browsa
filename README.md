# Browsa

Browsa gives an agent a browser that stays on your server when the agent disconnects. The goal is to let you watch or take over the same tab when a site needs you, without opening windows on your desktop.

**Status — local prototype for trusted test sites.** Development only. Run checks locally. Skip CI, release numbers and tags. This page tracks decisions, evidence and outstanding work. Update it as part of each change that moves a milestone or alters the design.

## Progress

- [x] Open a tab over HTTP MCP, disconnect, then finish the task from a new client. Recover a lost session ID without reloading.
- [x] Keep site data across clean browser restarts. Reject conflicting sessions, cross-profile requests, stale actions and redirects. Free abandoned sessions.
- [x] Batch actions and verify full, controls-only and change-only observations on synthetic pages.
- [ ] **Next** — wait for a specified page outcome in the same call as an action. Prove a delayed save completes once and a timeout reports uncertainty without repeating the write.
- [ ] Ship one Docker container. Prove sandboxing, network isolation, clean shutdown and recovery from an interrupted profile write. Measure CPU and memory with several profiles.
- [ ] Add revocable agent grants and test direct and Connecta access to the same profile. Verify revocation blocks an existing session.
- [ ] Add a private profile dashboard and live takeover. Pause agent input before human control and require explicit handback.
- [ ] Evaluate Deadbolt for pre-authorized, site-scoped fills. Require a supported unattended flow that keeps credentials out of model input, logs and snapshots. Keep human takeover available.

## How an agent uses it

An agent opens a test form, sees a field and a Save button, then fills and clicks in one call. The reply can contain just the resulting confirmation. No extra model runs inside Browsa.

| Tool | Behavior |
| --- | --- |
| `open` | Opens a path on the configured origin. Pass `resume` alone to recover the current session and view. |
| `run` | Reads the page or performs up to eight ordered fill and click actions. Choose `full`, `controls` or `changes`. Follow `nextOffset` with `offset` for more rows. |
| `close` | Ends the session and closes Chromium. The profile stays on disk. |

Send the latest revision with actions. Full and controls-only views replace all references. A changed document or failed action stops the batch. Earlier writes may have succeeded. Inspect before retrying. Changes show new and updated rows plus a removal count. Unchanged controls keep their references across change replies. Partial pages fall back to a full page of rows. Views cap labels at 300 characters and pages at 3,200 characters.

## Decisions

- One Node process owns the browsers. Streamable HTTP connections are disposable. Each bearer selects one profile with one live tab. Its session expires after ten idle minutes or a server restart.
- Playwright drives sandboxed, headed Chromium on a virtual display. Browsa owns the agent interface. [Aside's REPL](https://docs.aside.com/help/developers) inspired persistent work and selective replies. The current API accepts structured actions only.
- Chromium owns persistent site data. Live leases stay in memory. Add SQLite when the dashboard needs durable grants or audit records.
- Connecta can be an optional MCP client. The prototype runs independently. No T3 fork is needed.

## Run locally

Use Linux, Node 24.12 or newer, the pinned pnpm version, Xvfb, xauth and a host that supports Chromium's sandbox. Run `pnpm install --frozen-lockfile`, then `pnpm exec playwright-core install --no-shell chromium` with the browser's system dependencies installed.

**Try it without credentials** with `pnpm run check`. This runs static checks and real MCP clients against local fixtures with disposable profiles. Run `pnpm run bench` for timings.

For a private test server, supply `BROWSA_PROFILES` at launch as a JSON array. Each entry needs a unique lowercase `name`, a trusted HTTP(S) `origin` with no trailing slash, and a unique random `token` of 32–128 URL-safe characters. Use `xvfb-run -a pnpm start` as an unprivileged user. Connect a local MCP client to `http://127.0.0.1:7317/mcp` using that bearer token. Protect the profile directory at `~/.local/share/browsa`.

Keep this on loopback with synthetic data. Profiles share a host and display. Request filtering is incomplete network isolation. Redirects, service workers, WebSockets, downloads and popups are disabled or unsupported. Page content is untrusted and can contain sensitive data. Do not attach real accounts.

## Performance baseline

One same-host run on Linux with a small local form, 30 fresh MCP clients and one live tab. Opening took 750 ms once. Reconnecting and reading the form took 47 ms at p95 against a 100 ms target. Filling, clicking and returning changes took 99 ms at p95. The largest change reply had 132 bytes of tool text. These figures exclude model time and external site latency. Measure token cost on larger tasks before setting a token budget.
