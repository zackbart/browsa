import assert from "node:assert/strict";
import { test } from "node:test";
import { fixture, ref } from "./fixture.ts";

function summarize(samples: number[]) {
  const sorted = samples.toSorted((a, b) => a - b);
  const at = (percentile: number) => sorted[Math.ceil(sorted.length * percentile) - 1]?.toFixed(1);
  return `median ${at(0.5)} ms, p95 ${at(0.95)} ms`;
}

test("same-host HTTP MCP with one persistent browser", async t => {
  const f = await fixture(t);
  const initial = await f.client();
  const start = performance.now();
  const { session, view } = await initial.call("open");
  assert.ok(session && view);
  t.diagnostic(`First open ${(performance.now() - start).toFixed(1)} ms`);
  await initial.close();

  const resume: number[] = [];
  const batch: number[] = [];
  const bytes: number[] = [];
  for (let i = 1; i <= 30; i++) {
    const before = performance.now();
    const client = await f.client();
    const current = await client.call("run", { session });
    resume.push(performance.now() - before);
    assert.ok(current.view);
    const steps = [
      { action: "fill", ref: ref(current.view, "textbox Item"), value: `item${i}` },
      { action: "click", ref: ref(current.view, "button Save") },
    ];
    const ready = performance.now();
    const result = await client.call("run", { session, revision: current.revision, steps, mode: "changes" });
    batch.push(performance.now() - ready);
    assert.equal(result.mode, "changes");
    assert.ok(result.view?.includes(`item${i} saved ${i}`));
    bytes.push(Buffer.byteLength(JSON.stringify(result)));
    await client.close();
  }
  t.diagnostic(`New client and live view (n=30) ${summarize(resume)}`);
  t.diagnostic(`Fill, click and observe (n=30) ${summarize(batch)}`);
  t.diagnostic(`Largest batch result ${Math.max(...bytes)} bytes of tool text`);
});

test("multi-step search, long-page find and in-session navigation efficiency", async t => {
  const f = await fixture(t);
  const client = await f.client();

  const opened = await client.call("open", { path: "/orders" });
  assert.ok(opened.session && opened.view);

  let pagingCalls = 1;
  let pagingBytes = Buffer.byteLength(JSON.stringify(opened));
  let offset = opened.nextOffset;
  let pageView = opened.view;
  const pagingStart = performance.now();
  while (!pageView.includes("#1187") && offset !== undefined) {
    const page = await client.call("run", { session: opened.session, offset });
    pagingCalls++;
    pagingBytes += Buffer.byteLength(JSON.stringify(page));
    pageView = page.view ?? "";
    offset = page.nextOffset;
  }
  const pagingMs = performance.now() - pagingStart;
  assert.match(pageView, /#1187/);

  const findStart = performance.now();
  const found = await client.call("run", { session: opened.session, find: "#1187" });
  const findMs = performance.now() - findStart;
  const findBytes = Buffer.byteLength(JSON.stringify(found));
  assert.match(found.view ?? "", /button Approve/);

  const ctrlFound = await client.call("run", { session: opened.session, mode: "controls", find: "#1187" });
  assert.match(ctrlFound.view ?? "", /button Approve/);
  const ctrlFindBytes = Buffer.byteLength(JSON.stringify(ctrlFound));

  const ordersFull = await client.call("run", { session: opened.session });
  const firstApprove = ref(ordersFull.view!, "button Approve");
  const longDeltaStart = performance.now();
  const longDelta = await client.call("run", {
    session: opened.session,
    revision: ordersFull.revision,
    mode: "changes",
    steps: [{ action: "click", ref: firstApprove }],
  });
  const longDeltaMs = performance.now() - longDeltaStart;
  const longDeltaBytes = Buffer.byteLength(JSON.stringify(longDelta));
  assert.equal(longDelta.mode, "changes");
  assert.match(longDelta.view ?? "", /cell Approved/);

  await client.call("run", { session: opened.session, mode: "changes", find: "#1187" });
  const deltaRepeat = await client.call("run", { session: opened.session, mode: "changes", find: "#1187" });
  assert.equal(deltaRepeat.view, "");
  t.diagnostic("Unchanged targeted polling: " + Buffer.byteLength(JSON.stringify(deltaRepeat)) + " bytes");
  t.diagnostic(`Orders long-page 1-row delta: 1 call, ${longDeltaBytes} bytes, ${longDeltaMs.toFixed(1)} ms`);
  t.diagnostic(`Orders #1187 controls+find: 1 call, ${ctrlFindBytes} bytes`);
  const navStart = performance.now();
  const search = await client.call("run", { session: opened.session, revision: deltaRepeat.revision, navigate: "/search" });
  const navMs = performance.now() - navStart;
  assert.ok(search.view);

  const submitStart = performance.now();
  const results = await client.call("run", {
    session: opened.session,
    revision: search.revision,
    steps: [
      { action: "select", ref: ref(search.view, "combobox Status"), value: "Open only" },
      { action: "fill", ref: ref(search.view, "searchbox Query"), value: "widgets" },
      { action: "press", ref: ref(search.view, "searchbox Query"), key: "Enter" },
    ],
  });
  const submitMs = performance.now() - submitStart;
  assert.match(results.view ?? "", /Results for widgets \(open\)/);

  const reopenStart = performance.now();
  await client.call("close", { session: opened.session });
  const reopened = await client.call("open", { path: "/search" });
  const reopenMs = performance.now() - reopenStart;
  assert.ok(reopened.session);

  t.diagnostic(`Orders #1187 sequential paging: ${pagingCalls} calls, ${pagingBytes} bytes, ${pagingMs.toFixed(1)} ms`);
  t.diagnostic(`Orders #1187 targeted find: 1 call, ${findBytes} bytes, ${findMs.toFixed(1)} ms`);
  t.diagnostic(`In-session navigate: 1 call, ${navMs.toFixed(1)} ms vs close+open: 2 calls, ${reopenMs.toFixed(1)} ms`);
  t.diagnostic(`Search select+fill+Enter: 1 call, ${submitMs.toFixed(1)} ms, ${Buffer.byteLength(JSON.stringify(results))} bytes`);
});
