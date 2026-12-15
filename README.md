# Browsa

Browsa gives agents dedicated server browsers over MCP, directly or via Connecta. The goal is to finish nearly every task unattended. Measure verified outcomes per task, counting partial, blocked and human-assisted runs separately. The Effect UI dashboard is for setup and exceptional recovery.

**Development only.** Keep decisions, proof and next steps here. Local checks only. Skip CI, releases and tags.

## Progress

- [x] One Linux x86-64 container. Real sites use headed [Helium](https://github.com/imputnet/helium-linux) on a virtual display with the [OpenCode Browse extension and relay](https://github.com/anomalyco/browse). Each open profile gets a sandboxed browser, persistent data directory, temporary pairing and dedicated loopback relay. Up to nine active Helium profiles. The playground and fixtures use Playwright Chromium.
- [x] Reconnect without reloading, including through Connecta on a fixture. Verify grants per request and end revoked sessions. Support dashboard takeover, keyboard, pointer, live frames and handback.
- [x] Verified two concurrent Helium profiles on the same public site, isolation, saved task after relaunch, stale revision rejection, dashboard control and native select through the Docker test below.
- [x] Standalone deployment with dashboard redirect, MCP OAuth challenge and discovery.
- [ ] **Next proof** — reuse an authorized signed-in profile after restart and verify an account-only result without intervention. Then verify revocation through a real Access OAuth client.
- [ ] Evaluate Deadbolt for pre-authorized fills scoped to a profile, exact site and field. Keep credentials out of agent input, logs, frames and observations. No vault is mounted.

## Use it

Start with the reading list. Add a profile with an exact HTTPS origin and any necessary supporting origins. Grant the agent access. **Open browser** starts in human control. Click inside to type. Esc leaves the viewer. **Hand back** lets the first granted identity resume a human-started tab. Taking over an agent's tab preserves its owner and requires a fresh observation after handback.

| MCP tool | Behavior |
| --- | --- |
| `profiles` | List profiles granted to your identity. |
| `open` | Pick a profile and optional `path`, `mode`, `find`. Use `resume` without `path` to recover the live tab and session ID. |
| `run` | Observe, navigate a same-origin path or back, or batch up to eight fill, click, press and select actions. Writes and navigation require the latest revision. Use `waitFor` for visible or hidden text, with `exact: false` for substrings. |
| `close` | End the session and keep the profile data. |

Inspect before repeating an interrupted action. If a site requires verification, pause that step and finish independent work. Ask only for the required confirmation when the goal depends on it. For an out-of-scope page, use `navigate: "/"` with the returned revision to recover the same session. For dynamic sites, wait for the destination text before acting again. Use `find` to get matching rows and nearby controls. Paste no passwords into MCP.

Views omit query strings and fragments. Full and controls replace refs. Changes keep unchanged refs, count removals and omit unchanged metadata. Partial views fall back to full. Continue with `nextOffset` as `offset`. Limits are 300 characters per label and 3,200 per page. Large accessibility trees may be truncated upstream. [Aside](https://docs.aside.com/help/developers) inspired persistent handles and selective replies.

## Run

Local checks need Linux, Node 24.12+, pinned pnpm, Xvfb, xauth and Chromium dependencies. Run `pnpm install --frozen-lockfile`, `pnpm exec playwright-core install --no-shell chromium` and `pnpm run check` as a non-root user. No Cloudflare account needed.

For Docker, create separate Cloudflare Access apps for the operator and MCP ([managed OAuth](https://developers.cloudflare.com/cloudflare-one/access-controls/applications/http-apps/managed-oauth/)). Set `BROWSA_ACCESS` JSON with `team` (*.cloudflareaccess.com), `owner` (email) and `dashboard`/`mcp` (host and audience). Run `docker compose up -d --build`. Route dashboard to 7318 and MCP to 7317 preserving Host. Clients connect at `/mcp`. Ports default to loopback. Set `BROWSA_BIND` only for a private tunnel.

Run the optional public-site test with `docker compose run --rm --no-deps -v "$PWD/test:/app/test:ro" browsa xvfb-run -a node --test test/helium.ts`. It uses disposable profiles in /tmp.

Browsa verifies [Access assertions](https://developers.cloudflare.com/cloudflare-one/access-controls/applications/http-apps/authorization-cookie/application-token/) on both ports. Grant an email or service token client ID. Each needs an Access policy. SQLite stores profiles and grants. Sessions expire after 10 minutes idle, 30 under human control. Helium starts fresh alongside any existing Chromium data.

Use trusted sites only. Grants cover every origin in a profile. A proxy restricts HTTPS tunnels to approved hosts with public IPv4 addresses. Profiles share a container, OS user and display. Only the bound tab is available to agents and the viewer. Native dialogs, popup workflows and file transfers are unsupported. Uses [Playwright's seccomp profile](https://github.com/microsoft/playwright/blob/v1.65.2/utils/docker/seccomp_profile.json).

## Compatibility and performance

Helium read Regal theater listings and showtime controls. Account access remains unverified. TodoMVC add and reopen and Selenium dropdown selection passed. Cold Helium starts took about 13–15 seconds including navigation on one Linux server. Keep sessions warm.

In a separate Playwright fixture run of `pnpm run bench`, reconnect and observe took 54 ms p95. On 200 rows, `find` took one call (259 bytes) versus six paging calls (21,219 bytes). These figures exclude external sites and model latency.
