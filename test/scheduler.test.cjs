"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { Scheduler, normalizeRule, nextRun } = require("../src/shared/scheduler.cjs");

function fixture() {
  let time = Date.parse("2026-10-21T00:00:00Z"), state = null, calls = 0, count = 0, allowed = true, signature = "v1", status = "running", failSave = false;
  const storage = { read: async () => state, write: async value => { if (failSave) throw Error("disk full"); state = JSON.parse(JSON.stringify(value)); } };
  const executor = { validate: async () => { if (!allowed) throw Error("permission revoked"); return signature; }, start: async () => ({ n: ++calls }), status: async () => ({ status }), cancel: async () => { status = "cancelled"; } };
  const options = { storage, executor, now: () => time, id: () => (++count).toString(16).padStart(32, "0") };
  return { options, create: () => new Scheduler(options).init(), advance: ms => { time += ms; }, get now() { return time; }, get calls() { return calls; }, get state() { return state; }, set status(v) { status = v; }, set allowed(v) { allowed = v; }, set signature(v) { signature = v; }, set failSave(v) { failSave = v; } };
}
const input = (at, rule = { kind: "once", at: new Date(at).toISOString() }) => ({ title: "定时整理", rule, target: { type: "room", roomId: "a", actionId: "summarize", input: {} } });

test("calendar rules honor time zones, weekly selection and DST gaps/repeated hours without minute scanning", () => {
  const daily = normalizeRule({ kind: "daily", time: "09:00", timezone: "Asia/Shanghai" });
  assert.equal(new Date(nextRun(daily, Date.parse("2026-10-21T00:00Z"))).toISOString(), "2026-10-21T01:00:00.000Z");
  const weekly = normalizeRule({ kind: "weekly", days: [1, 5], time: "09:00", timezone: "Asia/Shanghai" });
  assert.equal(new Date(nextRun(weekly, Date.parse("2026-10-21T00:00Z"))).toISOString(), "2026-10-23T01:00:00.000Z");
  const gap = normalizeRule({ kind: "daily", time: "02:30", timezone: "America/New_York" });
  assert.equal(new Date(nextRun(gap, Date.parse("2026-03-08T05:00Z"))).toISOString(), "2026-03-09T06:30:00.000Z");
  const repeat = normalizeRule({ kind: "daily", time: "01:30", timezone: "America/New_York" });
  assert.equal(new Date(nextRun(repeat, Date.parse("2026-11-01T05:30Z"))).toISOString(), "2026-11-02T06:30:00.000Z");
  for (const rule of [{ kind: "interval", minutes: 0 }, { kind: "weekly", days: [1, 1], time: "09:00", timezone: "UTC" }, { kind: "once", at: "2026-01-01T00:00" }, { kind: "daily", time: "24:01", timezone: "UTC" }]) assert.throws(() => normalizeRule(rule));
});
test("one-shot claims are persistent, execute once and retain outcomes", async () => {
  const f = fixture(), s = await f.create(), job = await s.create("workbench", input(f.now + 1000));
  await s.tick(); assert.equal(f.calls, 0); f.advance(2000); await s.tick(); await s.tick(); assert.equal(f.calls, 1);
  assert.equal(f.state.jobs[0].active, job.history[0]?.id || f.state.jobs[0].history[0].id);
  f.status = "completed"; await s.tick(); f.advance(86400000); await s.tick();
  const [result] = await s.list(); assert.equal(result.enabled, false); assert.equal(result.history[0].status, "completed"); assert.equal(result.active, null); assert.equal(f.calls, 1);
});
test("offline catch-up coalesces intervals and running jobs never overlap", async () => {
  const f = fixture(), s = await f.create(); await s.create("workbench", input(0, { kind: "interval", minutes: 1 }));
  f.advance(30 * 60000); await s.tick(); assert.equal(f.calls, 1); f.advance(10 * 60000); await s.tick(); assert.equal(f.calls, 1);
  f.status = "completed"; await s.tick(); assert.equal(f.calls, 2); await s.tick(); assert.equal(f.calls, 2);
});
test("restart never replays an uncertain invocation, but safely catches up an unclaimed due task", async () => {
  const f = fixture(); let s = await f.create(); await s.create("workbench", input(f.now)); await s.tick(); assert.equal(f.calls, 1);
  await s.dispose(); s = await f.create(); await s.tick(); assert.equal(f.calls, 1); const [job] = await s.list(); assert.equal(job.enabled, false); assert.equal(job.history[0].status, "uncertain");
  await s.create("workbench", input(f.now + 1000)); await s.dispose(); f.advance(10000); s = await f.create(); await s.tick(); assert.equal(f.calls, 2);
});
test("rooms see only their own jobs, cannot schedule assistant/other rooms or change ownership", async () => {
  const f = fixture(), s = await f.create(); const a = await s.create("room:a", input(f.now));
  assert.equal((await s.list("room:b")).length, 0);
  await assert.rejects(s.create("room:b", input(f.now)), /自己的/);
  await assert.rejects(s.create("room:a", { ...input(f.now), target: { type: "assistant", prompt: "hello" } }), /不能/);
  await assert.rejects(s.update("room:b", a.id, { enabled: false }), /不属于/);
  await assert.rejects(s.remove("room:b", a.id), /不属于/);
  await assert.rejects(s.update("workbench", a.id, { target: { type: "room", roomId: "b", actionId: "read", input: {} } }), /自己的/);
});
test("permissions and action contracts are rechecked at dispatch; failures pause repeated jobs", async () => {
  for (const change of [f => { f.allowed = false; }, f => { f.signature = "v2"; }]) {
    const f = fixture(), s = await f.create(); await s.create("workbench", input(0, { kind: "interval", minutes: 1 })); change(f); f.advance(60001); await s.tick();
    const [job] = await s.list(); assert.equal(job.enabled, false); assert.equal(job.history[0].status, "failed"); assert.equal(f.calls, 0);
  }
});
test("storage failures cannot dispatch unsaved work; dedup keys prevent retry duplicates", async () => {
  const f = fixture(), s = await f.create(); const job = await s.create("workbench", input(f.now), "same-call");
  assert.equal((await s.create("workbench", input(f.now), "same-call")).id, job.id);
  f.failSave = true; await assert.rejects(s.tick(), /disk full/); assert.equal(f.calls, 0);
  f.failSave = false; await s.tick(); assert.equal(f.calls, 1);
  await assert.rejects(s.remove("workbench", job.id), /先停止/); await s.cancel("workbench", job.id); await s.remove("workbench", job.id); assert.equal((await s.list()).length, 0);
});
test("run-now consumes a one-shot and pause survives restarts", async () => {
  const f = fixture(), s = await f.create(), job = await s.create("workbench", input(f.now + 1000));
  await s.runNow("workbench", job.id); f.status = "completed"; f.advance(10000); await s.tick(); assert.equal(f.calls, 1);
  const repeat = await s.create("workbench", input(0, { kind: "interval", minutes: 1 })); await s.update("workbench", repeat.id, { enabled: false });
  await s.dispose(); f.advance(600000); const restored = await f.create(); await restored.tick(); assert.equal(f.calls, 1);
});

test("failed pause persistence does not silently change a running task or cancel its executor", async () => {
  const f = fixture(), s = await f.create();
  const job = await s.create("workbench", input(0, { kind: "interval", minutes: 1 }));
  f.advance(60001); await s.tick();
  const before = (await s.list())[0];
  assert.equal(before.enabled, true); assert.ok(before.active);
  f.failSave = true;
  await assert.rejects(s.cancel("workbench", job.id), /disk full/);
  assert.deepEqual((await s.list())[0], before);
  f.failSave = false; await s.tick();
  assert.equal((await s.list())[0].history[0].status, "running");
  await s.cancel("workbench", job.id);
  const restored = await f.create();
  assert.equal((await restored.list())[0].enabled, false);
  assert.equal((await restored.list())[0].history[0].status, "cancelled");
});
