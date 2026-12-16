import assert from "node:assert/strict";
import childProcess, { execFile, execFileSync } from "node:child_process";
import { createHash, randomBytes, X509Certificate } from "node:crypto";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:https";
import { syncBuiltinESMExports } from "node:module";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { test } from "node:test";
import { promisify } from "node:util";
import { credentialBridge } from "../src/credentials.ts";
import { DOWNLOAD_CHUNK_BYTES, MAX_FILE_BYTES } from "../src/files.ts";
import { Registry } from "../src/registry.ts";
import { serve } from "../src/server.ts";

const execFileAsync = promisify(execFile);

type Result = {
  session?: string;
  revision?: number;
  url?: string;
  view?: string;
  notice?: string;
  completed?: number;
  recovered?: string;
  resumeDropped?: string;
  refused?: boolean;
  error?: string;
  outcome?: { state: string; verified?: boolean };
  file?: { name: string; size: number; offset?: number; nextOffset?: number; data?: string };
  downloads?: { name: string; size: number }[];
};

const loginOrigin = "https://login.test";
const otherOrigin = "https://other.test";
const identity = "agent@example.test";
const fakeUsername = "synthetic.member@example.test";
const fakePassword = "SyntheticPass#2026";
const fakeOtp = "482913";

async function ensureCert(dir: string) {
  const crt = join(dir, "cert.pem");
  const pem = join(dir, "key.pem");
  if (!existsSync(crt) || !existsSync(pem)) {
    execFileSync("openssl", [
      "req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", pem, "-out", crt, "-days", "1",
      "-subj", "/CN=login.test", "-addext", "subjectAltName=DNS:login.test,DNS:other.test",
    ], { stdio: "ignore" });
  }
  const cert = await readFile(crt);
  const key = await readFile(pem);
  const spki = new X509Certificate(cert).publicKey.export({ type: "spki", format: "der" });
  const pin = createHash("sha256").update(spki).digest("base64");
  return { cert, key, pin };
}

test("Helium MCP secret fill, cross-site refusal, genuine >32 KiB files, container restart cookie persistence and revocation", async t => {
  assert.equal(process.env.BROWSA_ENGINE, "helium");
  const phase = (process.env.BROWSA_QA_PHASE ?? "all") as "all" | "login" | "restart";
  const sharedDir = process.env.BROWSA_QA_DIR;
  const workDir = sharedDir ?? await mkdtemp(join(tmpdir(), "browsa-qa-"));
  const dataDir = join(workDir, "data");
  await mkdir(dataDir, { recursive: true, mode: 0o700 });
  const { cert, key, pin } = await ensureCert(workDir);

  const reportBytes = Buffer.alloc(1024 * 1024, 0x5a);
  const reportSha = createHash("sha256").update(reportBytes).digest("hex");
  const uploadBytes = randomBytes(1024 * 1024);
  const uploadSha = createHash("sha256").update(uploadBytes).digest("hex");

  let loginPosts = 0;
  let otpPosts = 0;
  let oldTabHits = 0;
  let uploadedSize = 0;
  let uploadedHash = "";

  const appServer = createServer({ cert, key }, async (req, res) => {
    const host = (req.headers.host ?? "").split(":")[0];
    const url = req.url ?? "/";
    res.setHeader("Cache-Control", "no-store");

    if (host === "other.test") {
      res.setHeader("Content-Type", "text/html");
      return res.end(`<!doctype html><title>Other Site</title><main><h1>Other site login</h1>
        <form method="post" action="/login">
          <label>Email <input type="email" name="user"></label>
          <label>Password <input type="password" name="pass"></label>
          <button type="submit">Continue</button>
        </form></main>`);
    }

    if (url === "/frame-child") {
      res.setHeader("Content-Type", "text/html");
      return res.end(`<!doctype html><label>Frame password <input type="password" name="fp"></label>`);
    }

    if (url === "/login" && req.method === "POST") {
      loginPosts++;
      let body = "";
      for await (const chunk of req) body += chunk;
      const params = new URLSearchParams(body);
      if (params.get("user") !== fakeUsername || params.get("pass") !== fakePassword) {
        return res.writeHead(400).end("Invalid credentials");
      }
      return res.writeHead(303, {
        location: "/verify",
        "Set-Cookie": "pending_mfa=step2; HttpOnly; Secure; Path=/",
      }).end();
    }

    if (url === "/verify" && req.method === "POST") {
      otpPosts++;
      let body = "";
      for await (const chunk of req) body += chunk;
      const params = new URLSearchParams(body);
      if (!req.headers.cookie?.includes("pending_mfa=step2") || params.get("code") !== fakeOtp) {
        return res.writeHead(400).end("Bad code");
      }
      return res.writeHead(303, {
        location: "/account",
        "Set-Cookie": "session=valid-synthetic; HttpOnly; Secure; Path=/",
      }).end();
    }

    if (url === "/upload" && req.method === "POST") {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      const raw = Buffer.concat(chunks);
      uploadedSize = raw.length;
      uploadedHash = createHash("sha256").update(raw).digest("hex");
      res.setHeader("Content-Type", "application/json");
      return res.end(JSON.stringify({ size: uploadedSize, sha256: uploadedHash }));
    }

    if (url === "/report.bin" && req.headers.cookie?.includes("session=valid-synthetic")) {
      return res.writeHead(200, {
        "Content-Type": "application/octet-stream",
        "Content-Disposition": 'attachment; filename="statement-large.bin"',
      }).end(reportBytes);
    }

    if (url === "/huge.bin" && req.headers.cookie?.includes("session=valid-synthetic")) {
      return res.writeHead(200, {
        "Content-Type": "application/octet-stream",
        "Content-Disposition": 'attachment; filename="huge.bin"',
      }).end(Buffer.alloc(MAX_FILE_BYTES + 65536, 0x33));
    }

    if (url === "/old-tab") {
      oldTabHits++;
      res.setHeader("Content-Type", "text/html");
      return res.end("<!doctype html><title>Old Tab</title><main><h1>Old tab</h1></main>");
    }

    if (url === "/verify") {
      res.setHeader("Content-Type", "text/html");
      return res.end(`<!doctype html><title>Verify code</title><main><h1>Two-step verification</h1>
        <form method="post" action="/verify">
          <label>Verification code <input id="otp-input" type="text" autocomplete="one-time-code" name="code" required></label>
          <label>ZIP code <input type="text" inputmode="numeric" name="zip"></label>
          <button type="submit">Verify</button>
        </form>
        <output id="otp-echo">Waiting</output>
        <script>
          document.getElementById("otp-input").addEventListener("input", event => {
            document.getElementById("otp-echo").textContent = "Entered " + event.target.value;
          });
        </script></main>`);
    }

    const parsed = new URL(url, loginOrigin);
    if (parsed.pathname === "/account") {
      res.setHeader("Content-Type", "text/html");
      if (!req.headers.cookie?.includes("session=valid-synthetic")) {
        return res.writeHead(302, { location: "/login" }).end();
      }
      return res.end(`<!doctype html><title>Member Account</title><main>
        <h1>Members only</h1>
        <p>Account #9042 Balance $128.50</p>
        <p id="acct-query">Query: ${parsed.search || "none"}</p>
        <label for="tier">Plan tier</label>
        <select id="tier" name="tier">
          <option value="std">Standard Plan</option>
          <option value="pro">Pro Plan</option>
          <option value="ent">Enterprise Plan</option>
        </select>
        <a href="/report.bin" download>Download statement</a>
        <a href="/huge.bin" download>Download huge</a>
        <label>Attach receipt <input id="receipt" type="file"></label>
        <output id="upload-status">No file</output>
        <button>Sign out</button>
      </main>
      <script>
        document.getElementById("receipt").addEventListener("change", async event => {
          const file = event.target.files[0];
          if (!file) return;
          const resp = await fetch("/upload", { method: "POST", body: await file.arrayBuffer() });
          const data = await resp.json();
          document.getElementById("upload-status").textContent = "Uploaded " + data.size + " bytes";
        });
      </script>`);
    }

    res.setHeader("Content-Type", "text/html");
    return res.end(`<!doctype html><title>Synthetic Login</title><main>
      <h1>Member login</h1>
      <form method="post" action="/login" onsubmit="if(!event.isTrusted || !this.dataset.ready)event.preventDefault()">
        <label>Email <input type="email" name="user" autocomplete="username" required></label>
        <label>Password <input type="password" name="pass" autocomplete="current-password" required
          oninput="if(event.isTrusted)this.form.dataset.ready='yes'"></label>
        <label>Public note <input type="text" name="note"></label>
        <button type="submit">Sign in</button>
      </form>
      <a href="${otherOrigin}/login">Visit other site</a>
      <iframe title="Embedded" src="/frame-child"></iframe>
    </main>`);
  });

  appServer.listen(0, "127.0.0.1");
  await once(appServer, "listening");
  const address = appServer.address();
  assert.ok(address && typeof address === "object");

  const origSpawn = childProcess.spawn;
  t.mock.method(childProcess, "spawn", (file: string, args: string[], options: childProcess.SpawnOptions) => {
    if (file === "/opt/helium/helium") {
      const idx = args.findIndex(item => item.startsWith("--proxy-bypass-list="));
      if (idx >= 0) args[idx] += ";login.test;other.test";
      args.unshift(
        "--ignore-certificate-errors-spki-list=" + pin,
        `--host-resolver-rules=MAP login.test 127.0.0.1:${address.port},MAP other.test 127.0.0.1:${address.port}`,
      );
    }
    return origSpawn(file, args, options);
  });
  syncBuiltinESMExports();

  const sockPath = join(tmpdir(), `browsa-qa-secret-${process.pid}-${Date.now()}.sock`);
  const bridge = await credentialBridge(sockPath);
  const worker = connect(sockPath);
  worker.write("watch\n");
  const workerLines = createInterface({ input: worker });
  workerLines.on("line", line => {
    const req = JSON.parse(line) as { id: string; identity: string; profile: string; origin: string; item: string; field: string };
    let payload: object;
    if (req.identity !== identity || req.profile !== "work" || req.item !== "synth_acct") {
      payload = { id: req.id, reason: "rule_denied" };
    } else if (req.origin !== loginOrigin) {
      payload = { id: req.id, reason: "origin_denied" };
    } else {
      const value = req.field === "username" ? fakeUsername : req.field === "password" ? fakePassword : fakeOtp;
      payload = { id: req.id, secret: { origin: loginOrigin, value } };
    }
    const reply = connect(sockPath);
    reply.end(JSON.stringify(payload) + "\n");
  });

  let registry = new Registry(dataDir, 90000);
  registry.resolveSecret = bridge.resolve;
  if (!registry.profiles.has("work")) {
    registry.create("work");
    await registry.change({ action: "grant", name: "work", identity });
  }
  let server = await serve(registry, async () => identity);

  t.after(async () => {
    worker.destroy();
    bridge.close();
    await server.stop();
    t.mock.restoreAll();
    syncBuiltinESMExports();
    appServer.close();
    appServer.closeAllConnections();
    if (!sharedDir) await rm(workDir, { recursive: true, force: true });
  });

  let rpcId = 0;
  async function call(name: string, args: object, expectError = false) {
    const response = await fetch(server.url, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
      body: JSON.stringify({ jsonrpc: "2.0", id: ++rpcId, method: "tools/call", params: { name, arguments: args } }),
    });
    if (response.status !== 200) return { httpStatus: response.status };
    const body = await response.text();
    const message = JSON.parse(/^data: (.+)$/m.exec(body)?.[1] ?? body);
    const parsed = JSON.parse(message.result.content[0].text) as Result;
    assert.equal(Boolean(parsed.error), expectError, parsed.error ?? JSON.stringify(parsed));
    return { httpStatus: 200, result: parsed };
  }

  function findRef(view: string, pattern: RegExp) {
    const match = pattern.exec(view);
    assert.ok(match?.[1], `Missing ${pattern} in:\n${view}`);
    return match[1];
  }

  if (phase === "all" || phase === "login") {
    const opened = (await call("open", { profile: "work", url: loginOrigin + "/login" })).result!;
    assert.ok(opened.session && opened.revision && opened.view);
    const session = opened.session;

    const noteRef = findRef(opened.view, /^(\d+\.\d+) textbox Public note/m);
    const wrongField = (await call("run", {
      session, revision: opened.revision,
      secret: { ref: noteRef, item: "synth_acct", field: "password" },
    }, true)).result!;
    assert.match(wrongField.error ?? "", /wrong_field_type/);
    assert.doesNotMatch(JSON.stringify(wrongField), new RegExp(fakePassword));

    const framePassRef = /^(\d+\.\d+) textbox Frame password/m.exec(wrongField.view ?? "")?.[1];
    let current = wrongField;
    if (framePassRef) {
      const frameRefused = (await call("run", {
        session, revision: current.revision,
        secret: { ref: framePassRef, item: "synth_acct", field: "password" },
      }, true)).result!;
      assert.match(frameRefused.error ?? "", /frame_denied/);
      current = frameRefused;
    }

    const otherLinkRef = findRef(current.view!, /^(\d+\.\d+) link Visit other site/m);
    const onOther = (await call("run", {
      session, revision: current.revision,
      steps: [{ action: "click", ref: otherLinkRef }],
    })).result!;
    assert.equal(onOther.url, otherOrigin + "/login");
    const otherPassRef = findRef(onOther.view!, /^(\d+\.\d+) textbox Password/m);
    const wrongOrigin = (await call("run", {
      session, revision: onOther.revision,
      secret: { ref: otherPassRef, item: "synth_acct", field: "password" },
    }, true)).result!;
    assert.match(wrongOrigin.error ?? "", /origin_denied/);
    assert.doesNotMatch(JSON.stringify(wrongOrigin), new RegExp(fakePassword));

    const backToLogin = (await call("run", {
      session, revision: wrongOrigin.revision, navigate: loginOrigin + "/login",
    })).result!;
    const emailRef = findRef(backToLogin.view!, /^(\d+\.\d+) textbox Email/m);
    const filledUser = (await call("run", {
      session, revision: backToLogin.revision,
      secret: { ref: emailRef, item: "synth_acct", field: "username" },
    })).result!;
    assert.equal(filledUser.completed, 1);

    const passRef = findRef(filledUser.view!, /^(\d+\.\d+) textbox Password/m);
    const filledPass = (await call("run", {
      session, revision: filledUser.revision,
      secret: { ref: passRef, item: "synth_acct", field: "password" },
    })).result!;
    assert.equal(filledPass.completed, 1);
    assert.doesNotMatch(JSON.stringify(filledPass), new RegExp(fakePassword));
    const workProfile = registry.profiles.get("work")!;
    await assert.rejects(workProfile.frame(session));

    const submitRef = findRef(filledPass.view!, /^(\d+\.\d+) button Sign in/m);
    const onVerify = (await call("run", {
      session, revision: filledPass.revision,
      steps: [{ action: "click", ref: submitRef }],
    })).result!;
    assert.equal(onVerify.url, loginOrigin + "/verify");
    assert.equal(onVerify.outcome?.state, "challenge");
    assert.equal(loginPosts, 1);

    const zipRef = findRef(onVerify.view!, /^(\d+\.\d+) textbox ZIP code/m);
    const zipRefused = (await call("run", {
      session, revision: onVerify.revision,
      secret: { ref: zipRef, item: "synth_acct", field: "otp" },
    }, true)).result!;
    assert.match(zipRefused.error ?? "", /wrong_field_type/);

    const otpRef = findRef(zipRefused.view!, /^(\d+\.\d+) textbox Verification code/m);
    const filledOtp = (await call("run", {
      session, revision: zipRefused.revision,
      secret: { ref: otpRef, item: "synth_acct", field: "otp" },
    })).result!;
    assert.equal(filledOtp.completed, 1);
    assert.doesNotMatch(JSON.stringify(filledOtp), new RegExp(fakeOtp));
    assert.match(filledOtp.view ?? "", /\[redacted\]/);
    await assert.rejects(workProfile.frame(session));

    const laterVerify = (await call("run", { session })).result!;
    assert.doesNotMatch(JSON.stringify(laterVerify), new RegExp(fakeOtp));
    assert.match(laterVerify.view ?? "", /\[redacted\]/);
    await assert.rejects(workProfile.frame(session));

    await workProfile.take();
    assert.equal((await workProfile.frame(session)).readUInt16BE(), 0xffd8);
    const streamFrames: Buffer[] = [];
    const unsubscribe = workProfile.stream(session, {
      onFrame: frame => streamFrames.push(frame),
      onStatus: () => {},
    });
    for (let i = 0; i < 40 && !streamFrames.length; i++) await new Promise(r => setTimeout(r, 50));
    unsubscribe();
    assert.ok(streamFrames.length > 0);
    assert.equal(streamFrames[0]!.readUInt16BE(), 0xffd8);
    const takeControl = workProfile.status().control;
    const pasteCheck = await workProfile.input(takeControl, { type: "move", x: 100, y: 100 });
    assert.equal(pasteCheck, undefined);
    workProfile.handBack();
    await assert.rejects(workProfile.frame(session));
    const resumedVerify = (await call("open", { profile: "work", resume: true, session })).result!;
    assert.equal(resumedVerify.recovered, "live");

    const verifyBtn = findRef(resumedVerify.view!, /^(\d+\.\d+) button Verify/m);
    const account = (await call("run", {
      session, revision: resumedVerify.revision,
      steps: [{ action: "click", ref: verifyBtn }],
      expect: { signedIn: true, path: "/account", text: "Account #9042 Balance $128.50" },
    })).result!;
    assert.equal(account.outcome?.verified, true);
    assert.equal(otpPosts, 1);
    assert.equal((await workProfile.frame(session)).readUInt16BE(), 0xffd8);
    await workProfile.take();
    assert.equal((await workProfile.frame(session)).readUInt16BE(), 0xffd8);
    workProfile.handBack();
    const plainSteal = (await call("open", { profile: "work", resume: true }, true)).result!;
    assert.equal(plainSteal.refused, true);
    const afterTakeover = (await call("open", { profile: "work", resume: true, session })).result!;
    assert.equal(afterTakeover.recovered, "live");

    const tierRef = findRef(afterTakeover.view!, /^(\d+\.\d+) combobox Plan tier/m);
    const byLabel = (await call("run", {
      session, revision: afterTakeover.revision,
      steps: [{ action: "select", ref: tierRef, value: "Pro Plan" }],
    })).result!;
    assert.match(byLabel.view ?? "", /option Pro Plan selected/);
    const tierRef2 = findRef(byLabel.view!, /^(\d+\.\d+) combobox Plan tier/m);
    const byValue = (await call("run", {
      session, revision: byLabel.revision,
      steps: [{ action: "select", ref: tierRef2, value: "ent" }],
    })).result!;
    assert.match(byValue.view ?? "", /option Enterprise Plan selected/);

    const dlRef = findRef(byValue.view!, /^(\d+\.\d+) link Download statement/m);
    const downloaded = (await call("run", {
      session, revision: byValue.revision,
      download: { ref: dlRef },
    })).result!;
    assert.equal(downloaded.completed, 1);
    assert.equal(downloaded.file?.name, "statement-large.bin");
    assert.equal(downloaded.file?.size, reportBytes.length);
    assert.equal(downloaded.file?.data, undefined);
    assert.ok(Buffer.byteLength(JSON.stringify(downloaded)) < 1024);

    const listed = (await call("run", { session, download: "list" })).result!;
    assert.equal(listed.revision, downloaded.revision);
    assert.equal(listed.view, undefined);
    assert.deepEqual(listed.downloads, [{ name: "statement-large.bin", size: reportBytes.length }]);

    const chunk0 = (await call("run", {
      session, download: { name: "statement-large.bin", offset: 0 },
    })).result!;
    assert.equal(chunk0.revision, downloaded.revision);
    assert.equal(chunk0.view, undefined);
    assert.equal(chunk0.file?.nextOffset, DOWNLOAD_CHUNK_BYTES);

    const helper = resolve("scripts/file.ts");
    const cliEnv = { ...process.env, BROWSA_MCP_URL: server.url.href };
    const downDest = join(workDir, "downloaded-1mib.bin");
    const { stdout: downOut } = await execFileAsync(process.execPath, [helper, "download", session, "statement-large.bin", downDest], { env: cliEnv });
    assert.ok(Buffer.byteLength(downOut) < 1024);
    const downMeta = JSON.parse(downOut) as { size: number; sha256: string };
    assert.equal(downMeta.size, reportBytes.length);
    assert.equal(downMeta.sha256, reportSha);

    const hugeRef = findRef(downloaded.view!, /^(\d+\.\d+) link Download huge/m);
    await call("run", { session, revision: downloaded.revision, download: { ref: hugeRef } }, true);

    const freshAfterHuge = (await call("run", { session })).result!;
    const receiptRef = findRef(freshAfterHuge.view!, /^(\d+\.\d+) .*?Attach receipt/im);
    const upSrc = join(workDir, "receipt-1mib.bin");
    await writeFile(upSrc, uploadBytes);
    const { stdout: upOut } = await execFileAsync(process.execPath, [helper, "upload", session, upSrc], { env: cliEnv });
    assert.ok(Buffer.byteLength(upOut) < 1024);
    const staged = JSON.parse(upOut) as { file: string; name: string; size: number };
    assert.equal(staged.size, uploadBytes.length);
    const uploadReq = {
      session, revision: freshAfterHuge.revision,
      steps: [{ action: "upload", ref: receiptRef, file: staged.file }],
      waitFor: { text: `Uploaded ${uploadBytes.length} bytes` },
    };
    assert.ok(Buffer.byteLength(JSON.stringify(uploadReq)) < 1024);
    const uploaded = (await call("run", uploadReq)).result!;
    assert.ok(Buffer.byteLength(JSON.stringify(uploaded)) < 1024);
    assert.equal(uploaded.completed, 1);
    assert.equal(uploadedSize, uploadBytes.length);
    assert.equal(uploadedHash, uploadSha);

    const queryLanding = (await call("run", {
      session, revision: uploaded.revision,
      navigate: loginOrigin + "/account?tab=billing&token=secret123",
      expect: { signedIn: true, path: "/account", text: "Query: ?tab=billing&token=secret123" },
    })).result!;
    assert.equal(queryLanding.outcome?.verified, true);
    assert.equal(queryLanding.resumeDropped, "query");

    const oldTab = (await call("run", {
      session, revision: queryLanding.revision, navigate: loginOrigin + "/old-tab",
    })).result!;
    assert.equal(oldTab.url, loginOrigin + "/old-tab");
    assert.equal(oldTabHits, 1);

    await call("close", { session });
    const prefs = JSON.parse(await readFile(join(dataDir, "profiles", "work", "helium", "Default", "Preferences"), "utf8")) as {
      session?: { restore_on_startup?: number };
    };
    assert.equal(prefs.session?.restore_on_startup, 1);
    if (phase === "login") {
      await writeFile(join(workDir, "phase1-done.json"), JSON.stringify({ loginPosts, otpPosts, oldTabHits }));
      return;
    }

    await server.stop();
    registry = new Registry(dataDir, 90000);
    registry.resolveSecret = bridge.resolve;
    server = await serve(registry, async () => identity);
  }

  const loginBeforeRestart = loginPosts;
  const oldTabBeforeRestart = oldTabHits;
  const resumed = (await call("open", {
    profile: "work",
    resume: true,
    expect: { signedIn: true, path: "/account", text: "Query: none" },
  })).result!;
  assert.equal(resumed.recovered, "relaunch");
  assert.equal(resumed.resumeDropped, "query");
  assert.equal(resumed.outcome?.verified, true);
  assert.equal(loginPosts, loginBeforeRestart);
  assert.equal(oldTabHits, oldTabBeforeRestart);

  const refreshed = (await call("run", { session: resumed.session! })).result!;
  assert.ok((refreshed.revision ?? 0) > (resumed.revision ?? 0));
  const staleRevision = (await call("run", {
    session: resumed.session!,
    revision: resumed.revision,
    steps: [{ action: "scroll", deltaY: 100 }],
  }, true)).result!;
  assert.equal(staleRevision.completed, 0);
  assert.equal(staleRevision.refused, true);
  const staleRef = (await call("run", {
    session: resumed.session!,
    revision: refreshed.revision,
    steps: [{ action: "click", ref: `${resumed.revision}.8` }],
  }, true)).result!;
  assert.equal(staleRef.completed, 0);
  assert.equal(staleRef.refused, true);

  await call("close", { session: resumed.session! });
  await registry.change({ action: "start", name: "work", url: loginOrigin + "/account" });
  const humanProfile = registry.profiles.get("work")!;
  assert.equal(humanProfile.status().state, "human");
  humanProfile.handBack();
  const claimed = (await call("open", { profile: "work", resume: true })).result!;
  assert.equal(claimed.recovered, "live");
  assert.ok(claimed.session);

  await registry.change({ action: "revoke", name: "work", identity });
  assert.equal(registry.profiles.get("work")?.session, undefined);
  const afterRevoke = await call("run", { session: claimed.session! });
  assert.equal(afterRevoke.httpStatus, 403);
});
