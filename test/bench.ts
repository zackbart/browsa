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
