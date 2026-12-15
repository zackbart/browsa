# Browsa

Browsa runs dedicated browsers for agents over MCP, directly or through Connecta. Count verified unattended tasks separately from partial, blocked and assisted runs.

**Development only.** Track decisions and proof here. Local checks only. Skip CI, releases and tags.

## Progress

- [x] One Linux x86-64 container. Sandboxed, headed [Helium](https://github.com/imputnet/helium-linux) on a virtual display with [OpenCode Browse](https://github.com/anomalyco/browse), persistent profiles and loopback relay. Up to nine active profiles. Playwright Chromium runs the playground and local fixtures.
- [x] Reconnect without reloading, Connecta fixture, per-call grants, revocation, concurrent Helium profiles and Cloudflare Access deployment.
- [x] Verified paths per grant, cookie reuse after restart, expiry detection and no automatic write retries.
- [x] Optional Deadbolt sign-in. Both flows passed in isolated Helium with a simulated vault, one submission and a verified relaunch.
- [ ] **Next proof** — verify a real account after restart and test revocation with a real Access OAuth client.

## Use it

The Effect UI dashboard lists profiles. Use **+** to add an HTTPS site and supporting origins. Expand a row for **Access** and browser controls. **Open browser** starts in human control. After **Hand back**, any granted identity can claim a human-started tab. Takeover preserves the agent owner.

| MCP tool | Behavior |
| --- | --- |
| `profiles` | List profiles granted to your identity. |
| `open` | Pick a profile and optional `path`, `mode`, `find`, `expect`. `resume` without `path` attaches to your live tab or relaunches at your last verified primary path without a query, defaulting to home. |
| `run` | Observe, navigate same-origin paths or back, or batch up to eight actions with the latest revision. Use `waitFor` and `expect` (exact `path`, `text`, `absent`, `signedIn`). Sign-in requires a sign-out control. |
| `close` | End the session and keep profile data. |

After an uncertain action, inspect with no steps. Pause on verification challenges. Recover blocked tabs with `navigate: "/"` and the latest revision. Use `find` to locate controls. [Aside](https://docs.aside.com/help/developers) inspired persistent handles and selective replies.

Views omit URL queries and fragments. Alerts and dialogs come first. `outcome` checks the full snapshot before filtering or paging. Upstream truncation blocks proof of sign-in or absence. Changes mode preserves unchanged refs. Other views replace refs. Pass `nextOffset` as `offset`. Limits are 300 characters per label and 3,200 per page.

## Optional sign-in

On the Docker host, run `node scripts/deadbolt.ts /private/rules.json` while Browsa runs. Restart it after container replacement. The private JSON array binds `identity`, `profile`, exact HTTPS `url` without query or fragment, `item` (agents vault short ID), `landing` (a different same-origin path) and `flow` per login. Use `form` for same-page URL-encoded POST or `dialog` for JS login with username and current-password autocomplete in a separate tab.

Open the login form. Call `run` with only session, revision and `signIn: true` once per session. The host runs Deadbolt without UI and pipes credentials into the container. No vault mount or password arguments. Trust the host, container and site. All grants on the profile share cookies. Removing a rule stops future fills only. Never put secrets in MCP.

## Run

Local checks need Linux, Node 24.12+, pinned pnpm, Xvfb, xauth and Chromium dependencies. Run `pnpm install --frozen-lockfile`, `pnpm exec playwright-core install --no-shell chromium` and `pnpm run check` as a non-root user. No Cloudflare account needed.

For Docker, create separate Cloudflare Access apps for the operator and MCP ([managed OAuth](https://developers.cloudflare.com/cloudflare-one/access-controls/applications/http-apps/managed-oauth/)). Set `BROWSA_ACCESS` JSON with `team` (*.cloudflareaccess.com), `owner` (email) and `dashboard`/`mcp` (host and audience). Run `docker compose up -d --build`. Route dashboard to 7318 and MCP to 7317 preserving Host. Clients connect at `/mcp`. Ports default to loopback. Set `BROWSA_BIND` only for a private tunnel.

Run the optional public-site test with `docker compose run --rm --no-deps -v "$PWD/test:/app/test:ro" browsa xvfb-run -a node --test test/helium.ts`. It uses disposable profiles in /tmp.

Browsa verifies [Access assertions](https://developers.cloudflare.com/cloudflare-one/access-controls/applications/http-apps/authorization-cookie/application-token/) on both ports. Grant an email or service token client ID. Each needs an Access policy. SQLite remembers verified paths per grant. Sessions expire after 10 minutes idle, 30 under human control. Helium starts fresh alongside existing Chromium data.

Use trusted sites only. Grants cover every origin in a profile. A proxy restricts HTTPS tunnels to approved hosts with public IPv4 addresses. Profiles share a container, OS user and display. Only the bound tab is available to agents and the viewer. Native dialogs, popup workflows and file transfers are unsupported. Uses [Playwright's seccomp profile](https://github.com/microsoft/playwright/blob/v1.65.2/utils/docker/seccomp_profile.json).

## Compatibility and performance

Helium read Regal theater listings and showtime controls. One authorized login attempt returned an uncertain outcome. Membership showed no account-only proof. No standing rule was enabled. TodoMVC add and reopen and Selenium dropdown selection passed. Cold Helium starts took about 13–15 seconds including navigation on one Linux server. Keep sessions warm.

In a Playwright fixture run of `pnpm run bench`, reconnect and observe took 54 ms p95. On 200 rows, `find` took one call (291 bytes) versus six paging calls (21,411 bytes). These figures exclude external sites and model latency.
