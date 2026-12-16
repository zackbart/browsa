import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { SecretFrameError } from "../src/profile.ts";
import { connectWebSocket } from "../src/ws.ts";
import { fixture, ref } from "./fixture.ts";

async function openStream(dashboardUrl: URL, name: string, session: string, token?: string) {
  const port = Number(dashboardUrl.port);
  const path = `/api/stream?${new URLSearchParams({ name, session })}`;
  const headers: Record<string, string> = token ? { Authorization: "Bearer " + token } : {};
  const peer = await connectWebSocket(port, path, headers);
  const frames: Buffer[] = [];
  const messages: Record<string, unknown>[] = [];
  const waiters: (() => void)[] = [];
  const wake = () => {
    while (waiters.length) waiters.shift()?.();
  };
  let closed = false;
  peer.onMessage((opcode, data) => {
    if (opcode === 0x2) frames.push(data);
    else if (opcode === 0x1) messages.push(JSON.parse(data.toString("utf8")) as Record<string, unknown>);
    wake();
  });
  peer.onClose(() => {
    closed = true;
    wake();
  });
  async function waitUntil(predicate: () => boolean, timeoutMs = 5000) {
    const deadline = Date.now() + timeoutMs;
    while (!predicate()) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) throw new Error("Timed out waiting for stream event");
      await new Promise<void>(resolve => {
        const timer = setTimeout(resolve, Math.min(100, remaining));
        waiters.push(() => {
          clearTimeout(timer);
          resolve();
        });
      });
    }
  }
  return {
    frames,
    messages,
    waitUntil,
    get closed() { return closed; },
    send(payload: object) {
      peer.sendText(JSON.stringify(payload));
    },
    close() {
      peer.close();
    },
  };
}

test("human takeover streams frames over filled secret fields while agent mode stays blocked", async t => {
  const f = await fixture(t);
  const profile = f.registry.profiles.get("alpha")!;
  const siteOrigin = profile.origin;
  const synthPass = "SyntheticStreamPass#91";
  const auth = { Authorization: "Bearer " + f.a };
  f.registry.resolveSecret = async req => {
    if (req.origin !== siteOrigin || req.item !== "stream_acct" || req.field !== "password") return;
    return { origin: siteOrigin, value: synthPass };
  };

  const client = await f.client();
  const opened = await client.call("open", { path: "/otp-echo" });
  assert.ok(opened.session && opened.view);
  const session = opened.session;

  const filled = await client.call("run", {
    session,
    revision: opened.revision,
    secret: { ref: ref(opened.view, "textbox Password"), item: "stream_acct", field: "password" },
  });
  assert.equal(filled.completed, 1);

  await assert.rejects(profile.frame(session), SecretFrameError);
  const frameUrl = new URL("/api/frame", f.dashboard);
  frameUrl.searchParams.set("name", "alpha");
  frameUrl.searchParams.set("session", session);
  const agentResp = await fetch(frameUrl, { headers: auth });
  assert.equal(agentResp.status, 423);
  assert.equal(agentResp.headers.get("x-browsa-frame"), "secret");

  const stream = await openStream(f.dashboard, "alpha", session, f.a);
  t.after(() => stream.close());
  await stream.waitUntil(() => stream.messages.some(m => m.type === "status" && m.state === "hidden" && m.reason === "secret"));
  assert.equal(stream.frames.length, 0);

  const agentShot = await client.call("run", { session, revision: filled.revision, screenshot: true }, true);
  assert.equal(agentShot.refused, true);

  await profile.take();
  const humanFrame = await profile.frame(session);
  assert.equal(humanFrame.readUInt16BE(), 0xffd8);
  const humanResp = await fetch(frameUrl, { headers: auth });
  assert.equal(humanResp.status, 200);
  assert.equal(humanResp.headers.get("content-type"), "image/jpeg");

  await stream.waitUntil(() => stream.frames.length > 0);
  assert.equal(stream.frames[0]!.readUInt16BE(), 0xffd8);

  const beforeHandbackCount = stream.messages.length;
  profile.handBack();
  await assert.rejects(profile.frame(session), SecretFrameError);
  await stream.waitUntil(() =>
    stream.messages.slice(beforeHandbackCount).some(m => m.type === "status" && m.state === "hidden" && m.reason === "secret"),
  );

  const resumed = await client.call("open", { resume: true, session });
  const afterShot = await client.call("run", { session, revision: resumed.revision, screenshot: true }, true);
  assert.equal(afterShot.refused, true);

  stream.close();
  await stream.waitUntil(() => stream.closed);
});

test("stream WebSocket enforces access gate, supports copy/cut/paste/undo, and blocks password copy", async t => {
  const f = await fixture(t);
  const profile = f.registry.profiles.get("alpha")!;
  const auth = { Authorization: "Bearer " + f.a };

  await profile.startHuman("/");
  const session = profile.session!;
  const control = profile.status().control;

  await assert.rejects(openStream(f.dashboard, "alpha", session));
  await assert.rejects(openStream(f.dashboard, "alpha", randomUUID(), f.a));

  const stream = await openStream(f.dashboard, "alpha", session, f.a);
  t.after(() => stream.close());
  await stream.waitUntil(() => stream.frames.length > 0);

  stream.send({ control: randomUUID(), event: { type: "text", value: "ignored" } });
  await stream.waitUntil(() => stream.messages.some(m => m.type === "inputError"));

  const longText = "Pasted-".repeat(500) + "END";
  assert.ok(longText.length > 3000);
  stream.send({ control, event: { type: "down", x: 90, y: 19, button: "left", clickCount: 1 } });
  stream.send({ control, event: { type: "up", x: 90, y: 19, button: "left", clickCount: 1 } });
  stream.send({ control, event: { type: "text", value: longText } });
  stream.send({ control, event: { type: "key", value: "Control+a" } });
  stream.send({ control, event: { type: "key", value: "Control+c" } });
  await stream.waitUntil(() => stream.messages.some(m => m.type === "clipboard" && m.text === longText));

  const cutResp = await fetch(new URL("/api/input", f.dashboard), {
    method: "POST",
    headers: { ...auth, "Content-Type": "application/json", "X-Browsa": "operator" },
    body: JSON.stringify({ name: "alpha", control, event: { type: "key", value: "Control+x" } }),
  });
  assert.equal(cutResp.status, 200);
  const cutData = await cutResp.json() as { clipboard?: string };
  assert.equal(cutData.clipboard, longText);

  const afterCutCopy = await profile.input(control, { type: "key", value: "Control+c" });
  assert.equal(afterCutCopy?.clipboard, undefined);

  await profile.input(control, { type: "key", value: "Control+z" });
  await profile.input(control, { type: "key", value: "Control+a" });
  const restored = await profile.input(control, { type: "key", value: "Control+c" });
  assert.equal(restored?.clipboard, longText);

  await profile.input(control, { type: "move", x: 120, y: 120 });
  await profile.input(control, { type: "scroll", x: 120, y: 120, dx: 0, dy: 80 });

  profile.handBack();
  const client = await f.client();
  const claimed = await client.call("open", { resume: true });
  assert.ok(claimed.session && claimed.revision !== undefined);
  const onOtp = await client.call("run", { session: claimed.session, revision: claimed.revision, navigate: "/otp-echo" });
  assert.ok(onOtp.view);
  const siteOrigin = profile.origin;
  f.registry.resolveSecret = async req => req.origin === siteOrigin ? { origin: siteOrigin, value: "NoCopyPass!99" } : undefined;
  await client.call("run", {
    session: claimed.session,
    revision: onOtp.revision,
    secret: { ref: ref(onOtp.view, "textbox Password"), item: "acct", field: "password" },
  });
  await profile.take();
  const passControl = profile.status().control;
  await profile.input(passControl, { type: "key", value: "Control+a" });
  const passCopy = await profile.input(passControl, { type: "key", value: "Control+c" });
  assert.equal(passCopy?.clipboard, undefined);

  await profile.end();
  await stream.waitUntil(() => stream.closed);
});

test("reopening a profile after end streams frames cleanly and coalesces moves ahead of clicks", async t => {
  const f = await fixture(t);
  const profile = f.registry.profiles.get("alpha")!;

  await profile.startHuman("/");
  const firstSession = profile.session!;
  const firstStream = await openStream(f.dashboard, "alpha", firstSession, f.a);
  await firstStream.waitUntil(() => firstStream.frames.length > 0);
  await profile.end();
  await firstStream.waitUntil(() => firstStream.closed);
  assert.ok(firstStream.messages.some(m => m.type === "status" && m.state === "ended"));

  await profile.startHuman("/");
  const secondSession = profile.session!;
  const control = profile.status().control;
  const secondStream = await openStream(f.dashboard, "alpha", secondSession, f.a);
  t.after(() => secondStream.close());
  await secondStream.waitUntil(() => secondStream.frames.length > 0);
  assert.equal(secondStream.closed, false);
  assert.equal(secondStream.messages.some(m => m.type === "status" && m.state === "ended"), false);

  secondStream.send({ type: "ack" });
  const moves = Array.from({ length: 20 }, (_, i) => profile.input(control, { type: "move", x: 10 + i * 5, y: 10 }));
  const down = profile.input(control, { type: "down", x: 90, y: 19, button: "left", clickCount: 1 });
  const up = profile.input(control, { type: "up", x: 90, y: 19, button: "left", clickCount: 1 });
  await Promise.all([...moves, down, up]);
  await profile.input(control, { type: "text", value: "reopened-ok" });
  await profile.input(control, { type: "key", value: "Control+a" });
  const copied = await profile.input(control, { type: "key", value: "Control+c" });
  assert.equal(copied?.clipboard, "reopened-ok");
});
