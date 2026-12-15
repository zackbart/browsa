# Browsa

Browsa gives agents dedicated server browsers over MCP, directly or via Connecta. The goal is unattended completion. Measure verified outcomes per task, counting partial, blocked and human-assisted runs separately. The Effect UI dashboard is for setup and rare recovery.

**Development only.** Keep decisions, proof and next steps here. Local checks only. Skip CI, releases and tags.

## Progress

- [x] One Linux x86-64 container. Real sites use headed [Helium](https://github.com/imputnet/helium-linux) on a virtual display with the [OpenCode Browse extension and relay](https://github.com/anomalyco/browse): sandboxed browser, persistent data dir, temporary pairing, loopback relay, up to nine active profiles. Playground and fixtures use Playwright Chromium.
- [x] Reconnect without reloading (including Connecta on a fixture), per-request grant checks, revoked session termination, dashboard takeover, live frames and handback.
- [x] Concurrent Helium profiles, isolation, saved task after relaunch, stale revision rejection, dashboard control and native select via `test/helium.ts`.
- [x] Standalone deployment with dashboard redirect, MCP OAuth challenge and discovery.
- [x] Full-tree `outcome` evidence (`signed_in`, `signed_out`, `expired`, `challenge`, `uncertain`), `expect` verification and idle `resume` at the last verified path. Helium reused a synthetic login after restart and detected expiry with one submission. Local tests cover challenges and uncertain writes.
- [ ] **Next proof** — reuse an authorized real-site signed-in profile after restart and confirm an account-only result unattended, then verify revocation via a real Access OAuth client.
- [ ] Evaluate Deadbolt for pre-authorized fills scoped to a profile, exact site and field. Keep credentials out of agent input, logs, frames and observations. No vault is mounted.

## Use it

Start with the reading list. Add a profile with an exact HTTPS origin and any supporting origins, then grant agent access. **Open browser** starts in human control (click to type, Esc leaves). **Hand back** lets the first granted identity resume a human-started tab. Takeover preserves the owner and requires a fresh observation after handback.

| MCP tool | Behavior |
| --- | --- |
| `profiles` | List profiles granted to your identity. |
| `open` | Pick a profile and optional `path`, `mode`, `find`, `expect`. `resume` without `path` attaches to your live tab or relaunches at your last verified primary path without a query, defaulting to home. |
| `run` | Observe, navigate same-origin paths or back, or batch up to eight actions with the latest revision. Use `waitFor` and `expect` (exact `path`, `text`, `absent`, `signedIn`). Sign-in requires a sign-out control. |
| `close` | End the session and keep profile data. |

After an uncertain action, call `run` with `expect` and no steps. On verification challenges, pause that step, finish independent work and escalate only if essential. For an out-of-scope page, recover the session with `navigate: "/"` and the returned revision. Use `find` for matching rows and controls. Paste no passwords into MCP.

Views omit query strings and fragments. Alerts and dialogs appear first. Replies include bounded full-tree `outcome` evidence even outside paged or filtered views. Full and controls replace refs. Changes mode keeps unchanged refs. Page through partial views with `nextOffset` as `offset`. Labels cap at 300 characters, pages at 3,200. Upstream truncation prevents confirming sign-in or absence. [Aside](https://docs.aside.com/help/developers) inspired persistent handles and selective replies.

## Run

Local checks need Linux, Node 24.12+, pinned pnpm, Xvfb, xauth and Chromium dependencies. Run `pnpm install --frozen-lockfile`, `pnpm exec playwright-core install --no-shell chromium` and `pnpm run check` as a non-root user. No Cloudflare account needed.

For Docker, create separate Cloudflare Access apps for the operator and MCP ([managed OAuth](https://developers.cloudflare.com/cloudflare-one/access-controls/applications/http-apps/managed-oauth/)). Set `BROWSA_ACCESS` JSON with `team` (*.cloudflareaccess.com), `owner` (email) and `dashboard`/`mcp` (host and audience). Run `docker compose up -d --build`. Route dashboard to 7318 and MCP to 7317 preserving Host. Clients connect at `/mcp`. Ports default to loopback. Set `BROWSA_BIND` only for a private tunnel.

Run the optional public-site test with `docker compose run --rm --no-deps -v "$PWD/test:/app/test:ro" browsa xvfb-run -a node --test test/helium.ts`. It uses disposable profiles in /tmp.

Browsa verifies [Access assertions](https://developers.cloudflare.com/cloudflare-one/access-controls/applications/http-apps/authorization-cookie/application-token/) on both ports. Grant an email or service token client ID. Each needs an Access policy. SQLite remembers verified paths per grant. Sessions expire after 10 minutes idle, 30 under human control. Helium starts fresh alongside existing Chromium data.

Use trusted sites only. Grants cover every origin in a profile. A proxy restricts HTTPS tunnels to approved hosts with public IPv4 addresses. Profiles share a container, OS user and display. Only the bound tab is available to agents and the viewer. Native dialogs, popup workflows and file transfers are unsupported. Uses [Playwright's seccomp profile](https://github.com/microsoft/playwright/blob/v1.65.2/utils/docker/seccomp_profile.json).

## Compatibility and performance

Helium read Regal theater listings and showtime controls. Account access remains unverified. TodoMVC add and reopen and Selenium dropdown selection passed. Cold Helium starts took about 13–15 seconds including navigation on one Linux server. Keep sessions warm.

In a Playwright fixture run of `pnpm run bench`, reconnect and observe took 54 ms p95. On 200 rows, `find` took one call (291 bytes) versus six paging calls (21,411 bytes). These figures exclude external sites and model latency.
