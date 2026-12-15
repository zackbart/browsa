# Browsa

Dedicated browsers for agents over MCP. Source of truth for development. Local checks only. Skip CI, releases and tags.

## Drive the browser

**The browser is the source of truth.** Agents should complete tasks unattended in a persistent profile. Use browser input to focus fields, type, select, press keys and click visible controls. Follow the site's validation, redirects, popups and downloads. This includes Deadbolt sign-in, renewal and one-time codes.

Use page JavaScript for observation only. Never substitute DOM value assignments, scripted clicks, synthetic events, direct form POSTs or API calls for browser actions. These can skip site behavior. If a control is missing, add browser support or report the blocker. Pause for required human verification.

Optimize observations, stable refs, batching, waits and session reuse. Verify the result in the browser. A dispatched event or disabled button alone cannot prove success. After an uncertain write, observe before acting again. Never replay it automatically.

## Progress

- [ ] **Next** — replace direct POST and scripted login in [signin.ts](src/signin.ts) and direct download fetch in [browse.ts](src/browse.ts). Keep credentials out of MCP. Existing synthetic tests cover the old paths.
- [ ] **Next proof** — verify account-only UI after an authorized browser login, then restart and verify it without another login. Test session-only cookies. Helium retained them with session restore enabled and dropped them by default in an isolated test.
- [x] One Linux x86-64 container runs up to nine sandboxed, headed [Helium](https://github.com/imputnet/helium-linux) profiles on a virtual display with [OpenCode Browse](https://github.com/anomalyco/browse). Playwright Chromium runs fixtures and the playground.
- [x] Cloudflare Access, per-call grants, reconnect, verified paths and takeover. Live OAuth revocation untested. Connecta passed locally and is on hold.
- [x] Public tests passed for TodoMVC add and reopen, Selenium forms, tabs, popups and small files. Track assisted, blocked and uncertain runs separately.

## Use it

Use **+** in the Effect UI dashboard to add an HTTPS site and supporting origins. Expand a row for access. After handback, any granted identity can claim a human-started tab. Takeover preserves the agent owner.

| MCP tool | Behavior |
| --- | --- |
| `profiles` | List granted profiles. |
| `open` | Choose a profile and optional path, mode, find and expect. Resume without a path to reattach or relaunch at the last verified primary path for this grant or home. |
| `run` | Observe or use the latest revision to navigate a primary-site path, go back, manage tabs, download or batch up to eight actions. Use waitFor and expect to verify results. |
| `close` | End the session and keep site data. |

Helium `tab` accepts `list`, an ID, `{open: path}` or `close`. Trusted popups appear in the list. Switching clears refs. Upload a basename and base64 data to a ref. Downloads require a primary-site path on that origin without redirects. Limit 32 KiB per file. No native dialogs.

Navigate home to recover blocked tabs. `diagnose` counts proxy failures without hostnames. Views omit queries and fragments. Outcomes use the snapshot before filtering or paging. Sign-in requires a sign-out control. Truncation blocks proof of sign-in or absence. Use `find` to target rows. Changes mode retains unchanged refs for the same complete filter. Other views replace refs. Page with nextOffset as offset. Limits are 300 characters per label and 3,200 per page.

## Current sign-in prototype

Host worker `node scripts/deadbolt.ts /private/rules.json --watch` survives container restarts. Restart it after replacement. Each private JSON array entry binds identity, profile, exact HTTPS url without query or fragment, item (agents vault ID), landing (another same-origin path) and flow. The legacy flows are `form` (same-page POST) and `dialog` (scripted in a separate tab).

On a signed-out form, call run with session, revision and signIn once. Check login.stage and login.reason. Renewal requires renew in both rule and resume request without expect. For one TOTP, set otpPath to the exact same-origin path of a second dialog form with one-time-code autocomplete.

The host pipes credentials without mounting the vault. Removing rules stops future fills only. Grants share cookies and cover all profile origins. Profiles share an OS user and display. HTTPS tunnels require approved public IPv4 hosts.

## Run

Use Linux, Node 24.12+, pinned pnpm, Xvfb, xauth and Chromium dependencies. Run `pnpm install --frozen-lockfile`, `pnpm exec playwright-core install --no-shell chromium` and `pnpm run check` as a non-root user. Public tests use disposable profiles with `docker compose run --rm --no-deps -v "$PWD/test:/app/test:ro" browsa xvfb-run -a node --test test/helium.ts`.

Create separate Access apps for dashboard and MCP ([managed OAuth](https://developers.cloudflare.com/cloudflare-one/access-controls/applications/http-apps/managed-oauth/)). Set BROWSA_ACCESS JSON with team (*.cloudflareaccess.com), owner (email) and dashboard/mcp (host and audience). Run `docker compose up -d --build`. Route dashboard to 7318 and MCP to 7317 preserving Host. Ports default to loopback. Clients use /mcp. Browsa verifies both assertions. Grant an email or service token client ID with an Access policy. Idle limits are 10 minutes for agents and 30 for humans.

## Compatibility and performance

Regal listings worked. A listener canceled the synthetic submit and the button became disabled. Over 22 seconds we saw Cloudflare traffic and no Regal login request among the observed fetch, XHR and document requests. Cause unknown. Account unverified. No standing rule.

Fixture benchmark (`pnpm run bench`) measured 51 ms p95 reconnect. Searching 200 rows took one call (291 bytes), paging six (21,411 bytes), unchanged polling 114 bytes.
