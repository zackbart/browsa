# Browsa

Dedicated browsers for agents over MCP. Development only. Track decisions, status and proof here. Local checks only. Skip CI, releases and tags.

## Progress

- [x] One Linux x86-64 container runs sandboxed, headed [Helium](https://github.com/imputnet/helium-linux) on a virtual display with [OpenCode Browse](https://github.com/anomalyco/browse). Persistent profiles, up to nine active. Playwright Chromium runs the playground and fixtures.
- [x] Cloudflare Access deployment, per-call grants, reconnect, verified path recovery, concurrent profiles and human takeover.
- [x] Local Connecta remote MCP test with a synthetic identity. Grant, write and immediate revocation passed. Live Connecta access remains undecided.
- [x] Helium public tests passed for TodoMVC add and reopen, Selenium forms, switching tabs, a popup and file transfers.
- [x] Synthetic sign-in, cookie reuse after restart, opt-in renewal and one-time codes. Count assisted, blocked and uncertain runs separately.
- [ ] **Next proof** — verify a real account before and after restart. Test revocation with a real Access OAuth client.

## Use it

In the Effect UI dashboard use **+** to add an HTTPS site and supporting origins. Expand a row to manage access. **Open browser** starts in human control. After **Hand back**, any granted identity can claim a human-started tab. Takeover preserves the agent owner.

| MCP tool | Behavior |
| --- | --- |
| `profiles` | List granted profiles. |
| `open` | Choose a profile, optional path, mode, find and expect. With resume and no path, attach to the live tab or relaunch at the last verified primary path for this grant, defaulting to home. |
| `run` | Observe or use the latest revision to navigate a primary-site path, go back, manage tabs, download or batch up to eight actions. Use waitFor and expect to verify results. |
| `close` | End the session and keep site data. |

In Helium, use `tab` with `list`, a numeric ID, an object with an `open` path, or `close` for the current tab. Trusted popups appear in the list. Switching clears refs. Upload a basename and base64 data to a ref. Download a primary-site path from that origin without redirects. Both support up to 32 KiB per file. Native dialogs remain unsupported.

After uncertain writes observe without steps. Pause on verification challenges. Recover blocked tabs by navigating home. Use `diagnose` for cumulative proxy failure counts. No hostnames in these counters.

Views omit URL queries and fragments. Alerts and dialogs come first. Outcome checks the full snapshot before filtering and paging. Sign-in requires a sign-out control. Truncation blocks proof of sign-in or absence. Use `find` to target a row. Changes mode retains unchanged refs for the same complete filter. Other views replace refs. Pass nextOffset as offset. Limits are 300 characters per label and 3,200 per page.

## Optional sign-in

Run `node scripts/deadbolt.ts /private/rules.json --watch` on the Docker host. Watch reconnects to the same container after restart. Restart the worker after replacement. Each rule in the private JSON array binds identity, profile, exact HTTPS url without query or fragment, item (agents vault short ID), landing (a different same-origin path) and flow. Use form for same-page URL-encoded POST or dialog for JS login in a separate tab.

Open the login form and call run with session, revision and signIn. One fill attempt per session. Check login.stage and login.reason on failure. For unattended renewal set renew to true in both the rule and a resume request without expect. This requires an eligible signed-out form. To opt a dialog into one TOTP, set otpPath to the exact same-origin path of the second form with one-time-code autocomplete.

The host pipes credentials into the container without mounting the vault. Never put secrets in MCP. Trust the host, container and site. Removing rules stops future fills only. Grants share cookies and cover every origin in a profile. Profiles share an OS user and display. A proxy limits HTTPS tunnels to approved public IPv4 hosts.

## Run

Use Linux, Node 24.12+, pinned pnpm, Xvfb, xauth and Chromium dependencies. Run `pnpm install --frozen-lockfile`, `pnpm exec playwright-core install --no-shell chromium` and `pnpm run check` as a non-root user. Public tests use disposable profiles with `docker compose run --rm --no-deps -v "$PWD/test:/app/test:ro" browsa xvfb-run -a node --test test/helium.ts`.

Create separate Access apps for dashboard and MCP ([managed OAuth](https://developers.cloudflare.com/cloudflare-one/access-controls/applications/http-apps/managed-oauth/)). Set BROWSA_ACCESS JSON with team (*.cloudflareaccess.com), owner (email) and dashboard/mcp (host and audience). Run `docker compose up -d --build`. Route dashboard to 7318 and MCP to 7317 preserving Host. Ports default to loopback. Clients use /mcp. Browsa verifies both assertions. Grant an email or service token client ID with an Access policy. Idle limits are 10 minutes for agents and 30 for humans.

## Compatibility and performance

Regal listings worked. The login form accepted the submit event and then disabled the button. During the next 22 seconds the browser recorded Cloudflare verification traffic and no Regal login request. Membership stayed unverified. A public test adding the failed Cloudflare subdomain still failed DNS resolution. The cause remains open. No standing rule. Helium started in 1.5 s on one server. Site load varied by over 10 s.

In a Playwright fixture run of `pnpm run bench`, reconnect and observe took 51 ms p95. Searching 200 rows took one call (291 bytes), paging took six (21,411 bytes) and unchanged filtered polling took 114 bytes.
