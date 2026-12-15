# Browsa

Browsa keeps a browser on your server. Let an agent work through MCP, watch its tab from the dashboard, then take control when a page needs you. Clients can connect directly or through Connecta. You don't need a T3 fork.

**Development only.** This page tracks decisions, proof and next steps. Update it with each change. Run checks locally. Skip CI, releases and tags.

## Progress

- [x] One sandboxed, headed Chromium process per active profile in one Docker container. Verified PID and network namespaces and seccomp in Chromium. Clean stop exits successfully. A replacement container reopened a profile after a forced kill. Recent site writes can be lost before Chromium flushes them.
- [x] Reconnect from another client without reloading. Confirmed Connecta's remote MCP connector resumed a direct session on a local fixture. Verify grants on every request and end a revoked owner's session.
- [x] Batch actions, wait for a delayed save, reject stale references and report uncertain outcomes without replaying writes.
- [x] Effect UI dashboard with persistent grants, live tab, human input and handback. Tested takeover during a pending call and rejection of old input.
- [x] Standalone development deployment. Verified unauthenticated dashboard redirect, MCP OAuth challenge and discovery. Grant only the synthetic playground initially.
- [ ] **Next proof** — sign in through Access, open the playground from a real OAuth client, add a book, take control, hand back and resume. Verify revocation through the public endpoint. Test a disposable multi-origin site before attaching accounts.
- [ ] Evaluate Deadbolt for pre-authorized, site-scoped fills from an agents vault. Require a supported unattended flow that keeps credentials out of model input, frames, logs and observations. No vault is mounted.

## Use it

Start with the local reading list. In the dashboard, **Open browser** starts in human control. Click inside the tab to type. Esc leaves the viewer. **Hand back** makes a human-started tab available to the first granted identity that resumes it. Taking over an agent's tab preserves its owner and interrupts work. The agent needs a fresh observation after handback.

| MCP tool | Behavior |
| --- | --- |
| `profiles` | List profiles granted to your identity. |
| `open` | Choose a profile and optional path. Use `resume` without a path to recover the live tab and session ID. |
| `run` | Observe or send up to eight ordered fills and clicks with the latest revision. Use `waitFor` for exact visible text. Choose `full`, `controls` or `changes`. |
| `close` | End the session and retain the profile on disk. |

Inspect before repeating an interrupted action. The write might have completed. Full and controls views replace references. Changes keep unchanged references and report removed rows. Partial results fall back to full rows. Continue with `nextOffset` as `offset`. Labels cap at 300 characters and pages at 3,200. [Aside](https://docs.aside.com/help/developers) inspired persistent handles and selective replies.

## Run

For disposable checks on Linux, use Node 24.12+, the pinned pnpm, Xvfb, xauth and Chromium system dependencies. Run `pnpm install --frozen-lockfile`, `pnpm exec playwright-core install --no-shell chromium`, then `pnpm run check` as a non-root user. Tests need no Cloudflare account.

For Docker, create separate Cloudflare Access applications for the dashboard and MCP. Enable [managed OAuth](https://developers.cloudflare.com/cloudflare-one/access-controls/applications/http-apps/managed-oauth/) on MCP. Allow the operator email on the dashboard. Set `BROWSA_ACCESS` to a JSON object with `team` (the cloudflareaccess.com hostname), `owner` (email), and `dashboard` and `mcp` objects each containing `host` and `audience`. Run `docker compose up -d --build`. Route the dashboard host to port 7318 and the MCP host to 7317, preserving Host. Connect clients at `/mcp`. Ports default to loopback. Set `BROWSA_BIND` only for a private tunnel connection.

Browsa checks the [signed Access assertion](https://developers.cloudflare.com/cloudflare-one/access-controls/applications/http-apps/authorization-cookie/application-token/) on both ports. Grant MCP identities by email or service token client ID. Each also needs an Access policy. Clients sharing one identity share its permissions. SQLite stores profiles and grants in the data volume alongside sensitive Chromium data. Sessions live in memory until shutdown or inactivity (10 minutes for agents, 30 for humans).

Use trusted sites only. Each profile allows explicit HTTPS origins, including any supporting sites you add. Grants cover all of them. Playwright and a local proxy restrict requests to public destinations. Profiles share a container and display. Treat page content as untrusted. Blocked navigation keeps the current tab where possible. If it leaves the trusted sites, take control and choose **Return home**. The viewer shows the tab only. Native dialogs, popups, WebSockets, service workers and downloads are unsupported. The container uses [Playwright's seccomp profile](https://github.com/microsoft/playwright/blob/v1.65.2/utils/docker/seccomp_profile.json).

## Measurements

One Linux run of `pnpm run bench` on a small local form took 680 ms to open. Over 30 trials, reconnect and observe took 42 ms at p95 against a 100 ms goal. Fill, click and observe took 112 ms at p95. Change replies peaked at 132 bytes. This excludes model, public network and external site latency. A separate container sample with four idle reading lists used 907 MiB including cache and 11% of one CPU over three seconds. Measure larger tasks before setting capacity or token budgets.
