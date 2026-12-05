"use strict";
const test = require("node:test"), assert = require("node:assert/strict"), fs = require("node:fs/promises"), path = require("node:path"), os = require("node:os");
const { RoomStore } = require("../src/main/room-store.cjs"), { RoomDatabaseService } = require("../src/main/database.cjs");
const Core = require("../examples/ai-model-benchmark/app/benchmark-core.js");
const schema = "CREATE TABLE benchmark_runs(id INTEGER PRIMARY KEY AUTOINCREMENT,suite_version TEXT NOT NULL,custom_set TEXT NOT NULL DEFAULT 'builtin',profile_id TEXT NOT NULL,model_label TEXT NOT NULL,model_name TEXT NOT NULL,provider_id TEXT NOT NULL,provider_name TEXT NOT NULL,category TEXT NOT NULL,level TEXT NOT NULL,score REAL NOT NULL,chat_score REAL,vision_score REAL,grade TEXT NOT NULL,input_tokens INTEGER NOT NULL,output_tokens INTEGER NOT NULL,total_tokens INTEGER NOT NULL,token_source TEXT NOT NULL,duration_ms INTEGER NOT NULL,case_count INTEGER NOT NULL,error_count INTEGER NOT NULL,settings_json TEXT NOT NULL,results_json TEXT NOT NULL,created_at TEXT NOT NULL)";
async function fixture(t, legacy = false) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "benchmark-refine-")), store = await new RoomStore(root).init();
  const room = await store.installPackage(path.resolve(__dirname, "../resources/examples/ai-model-benchmark.room"), { source: "builtin" }), service = await new RoomDatabaseService(store).init();
  const db = { query: (sql, values) => service.query(room.id, sql, values), run: (sql, values) => service.run(room.id, sql, values) }; await db.run(schema);
  if (legacy) {
    const row = { suite_version: "1.0", custom_set: "builtin", profile_id: "legacy", model_label: "旧模型", model_name: "old", provider_id: "old", provider_name: "旧服务", category: "comprehensive", level: "quick", score: 50, chat_score: 100, vision_score: 0, grade: "D", input_tokens: 1, output_tokens: 1, total_tokens: 2, token_source: "provider", duration_ms: 10, case_count: 2, error_count: 1, settings_json: "{}", results_json: JSON.stringify([{ id: "old", title: "旧题", prompt: "旧问题", status: "done", output: "旧回答" }, { id: "image", title: "旧图片题", prompt: "旧图片问题", status: "skipped", output: "" }]), created_at: "2025-01-01T00:00:00Z" };
    await db.run(`INSERT INTO benchmark_runs(${Object.keys(row).join(',')}) VALUES(${Object.keys(row).map(()=>'?').join(',')})`, Object.values(row));
  }
  const ai = { generate: async () => ({ text: "OK", usage: { input: 3, output: 1, totalTokens: 4 } }), cancel: async () => {} };
  const options = { db, ai, suiteVersion: "1.0", setKey: () => "builtin", aggregate: results => ({ score: results.reduce((sum, result) => sum + (result.score || 0), 0) / results.length, chat: 100, vision: null }), grade: score => score >= 90 ? "A" : "D", usageFor: usage => ({ input: usage?.input ?? 1, output: usage?.output ?? 1, total: usage?.totalTokens ?? 2, source: usage ? "provider" : "estimated" }), makeImage: async () => ({ data: new Uint8Array([1]) }) };
  const model = await Core.create(options).init();
  const cases = ["one", "two", "three"].map(id => ({ id, title: "问题" + id, prompt: "请回答OK", type: "chat", maxTokens: 100, format: "text", score: text => text === "OK" ? 100 : 0 }));
  const config = { model: { id: "profile", label: "测试模型", ready: true }, category: "chat", level: "quick", cases };
  t.after(async () => { await service.closeAll(); assert.equal(path.dirname(root), os.tmpdir()); assert.match(path.basename(root), /^benchmark-refine-/); await fs.rm(root, { recursive: true, force: true }); });
  return { model, options, db, ai, config };
}
test("benchmark adds lifecycle columns and claims work durably before each AI request", async t => {
  const { model, db, ai, config } = await fixture(t); let calls = 0;
  ai.generate = async () => { calls++; const row = (await db.query("SELECT status,results_json FROM benchmark_runs"))[0]; assert.equal(row.status, "running"); assert.equal(JSON.parse(row.results_json)[calls - 1].status, "running"); return { text: "OK" }; };
  const result = await model.run(config); assert.equal(calls, 3); assert.equal(result.status, "completed"); assert.equal(result.score, 100); assert.equal(result.error_count, 0); assert.equal(result.cases.length, 3);
  assert.ok((await db.query("PRAGMA table_info(benchmark_runs)")).some(row => row.name === "status"));
  assert.equal((await model.list()).total, 1);
});
test("legacy history retains original answers and distinguishes skipped image inputs from failed requests", async t => {
  const { model } = await fixture(t, true), row = await model.get(1); assert.equal(row.status, "completed"); assert.equal(row.error_count, 0); assert.equal(row.cases[0].output, "旧回答");
  const report = await model.export(1); assert.match(report.content, /旧回答/); assert.match(report.content, /前8000字/);
});
test("stopping cancels an active request, rejects overlap and resumes only unfinished questions", async t => {
  const { model, ai, config } = await fixture(t); let calls = 0, rejectRequest, started;
  const pending = new Promise(resolve => { started = resolve; });
  ai.generate = async (prompt, input) => { calls++; if (calls === 2) { input.onChunk("部分回答", "部分回答"); started(); return new Promise((_, reject) => { rejectRequest = reject; }); } return { text: "OK" }; };
  ai.cancel = async id => { assert.match(id, /^benchmark-/); rejectRequest(Error("aborted")); };
  const running = model.run(config); await pending; await assert.rejects(model.run(config), /已有评测/); await assert.rejects(model.remove(1), /先停止/);
  await model.stop(); const stopped = await running; assert.equal(stopped.status, "stopped"); assert.equal(stopped.cases[0].status, "done"); assert.equal(stopped.cases[1].status, "cancelled"); assert.equal(stopped.cases[1].output, "部分回答");
  const resumed = await model.run({ ...config, runId: stopped.id }); assert.equal(resumed.id, stopped.id); assert.equal(resumed.status, "completed"); assert.equal(calls, 4); assert.equal(resumed.cases[0].attempts, 1); assert.equal(resumed.cases[1].attempts, 2); assert.equal((await model.list()).total, 1);
});
test("restart marks unfinished records honestly and rejects changed models or question snapshots", async t => {
  const { model, options, db, config } = await fixture(t), run = await model.run(config);
  await db.run("UPDATE benchmark_runs SET status='running' WHERE id=?", [run.id]); const restored = await Core.create(options).init(); assert.equal((await restored.get(run.id)).status, "interrupted");
  await assert.rejects(restored.run({ ...config, model: { id: "other", ready: true }, runId: run.id }), /模型或题目已改变/);
  await assert.rejects(restored.run({ ...config, cases: config.cases.map((item, index) => index ? item : { ...item, prompt: "变化的问题" }), runId: run.id }), /模型或题目已改变/);
  assert.equal((await restored.get(run.id)).status, "interrupted");
  const done = await restored.run({ ...config, runId: run.id }); assert.equal(done.status, "completed"); await assert.rejects(restored.run({ ...config, runId: run.id }), /已经完成/);
});
test("long original answers are preserved and paged; reports and comparisons do not call AI", async t => {
  const { model, ai, config } = await fixture(t); let calls = 0; ai.generate = async () => { calls++; return { text: "长".repeat(23000) }; };
  const one = await model.run(config), two = await model.run({ ...config, model: { id: "second", ready: true } }); assert.equal(calls, 6);
  const page = await model.readCase({ runId: one.id, caseId: "one" }); assert.equal(page.output.length, 8000); assert.equal(page.nextOffset, 8000);
  const report = await model.export(one.id); assert.match(report.content, /模型评测报告/); assert.equal(report.content.split("长").length - 1, 69000);
  const json = JSON.parse((await model.export(one.id, "json")).content); assert.equal(json.cases[2].output.length, 23000);
  const compared = await model.compare([one.id, two.id]); assert.equal(compared.comparable, true); assert.equal(compared.cases.length, 3); assert.equal(calls, 6);
  const different = await model.run({ ...config, level: "standard" }); assert.equal((await model.compare([one.id, different.id])).comparable, false);
});
test("failed requests are distinct from rule failures, and invalid comparisons or read ranges fail clearly", async t => {
  const { model, ai, config } = await fixture(t); let calls = 0; ai.generate = async () => { if (++calls === 2) throw Error("provider disconnected"); return { text: "wrong" }; };
  const one = await model.run(config); assert.equal(one.status, "completed"); assert.equal(one.error_count, 1); assert.equal(one.cases[0].status, "done"); assert.equal(one.cases[0].score, 0); assert.equal(one.cases[1].status, "failed");
  const two = await model.run(config); const comparison = await model.compare([one.id, two.id]); assert.equal(comparison.comparable, false); assert.match(comparison.reasons.join(), /请求失败/);
  await assert.rejects(model.compare([one.id, one.id])); await assert.rejects(model.readCase({ runId: one.id, caseId: "missing" })); await assert.rejects(model.readCase({ runId: one.id, caseId: "one", limit: 20000 })); await assert.rejects(model.list({ offset: -1 }));
});
test("no audio or text request is sent after cancellation during progress acknowledgement", async t => {
  const { model, ai, config } = await fixture(t); let calls = 0, release, ready;
  const pending = new Promise(resolve => { ready = resolve; }); ai.generate = async () => { calls++; return { text: "OK" }; };
  const run = model.run(config, { report: () => { ready(); return new Promise(resolve => { release = resolve; }); } }); await pending; await model.stop(); release();
  assert.equal((await run).status, "stopped"); assert.equal(calls, 0); assert.equal(model.running, false);
});
test("a failed durable claim never dispatches work; deleting one history record preserves others", async t => {
  const { model, ai, db, config } = await fixture(t); let calls = 0; ai.generate = async () => { calls++; return { text: "OK" }; };
  const original = db.run; db.run = async (sql, params) => { if (sql.startsWith("INSERT INTO benchmark_runs")) throw Error("disk full"); return original(sql, params); };
  await assert.rejects(model.run(config), /disk full/); assert.equal(calls, 0); assert.equal(model.running, false); db.run = original;
  const one = await model.run(config), two = await model.run(config); await model.remove(one.id); assert.equal((await model.list()).total, 1); assert.equal((await model.get(two.id)).status, "completed"); await assert.rejects(model.get(one.id), /不存在/);
});
test("models without vision input skip image questions without dispatching invalid AI requests", async t => {
  const { model, ai, config } = await fixture(t); let calls = 0; ai.generate = async () => { calls++; return { text: "bad" }; };
  const result = await model.run({ ...config, category: "vision", cases: config.cases.map(item => ({ ...item, type: "vision" })) });
  assert.equal(calls, 0); assert.equal(result.status, "completed"); assert.equal(result.error_count, 0); assert.ok(result.cases.every(item => item.status === "skipped" && item.score === 0));
});
test("large question rules are read in bounded sections so assistant results remain structured", () => {
  const item = { id: "large", title: "长规则", prompt: "问题".repeat(3000), assertions: Array.from({ length: 12 }, () => ({ path: "$text", operator: "equals", expected: "字".repeat(2000), weight: 1 })) };
  const first = Core.readDefinition(item, { section: "rules", limit: 8000 }); assert.equal(first.output.length, 8000); assert.equal(first.nextOffset, 8000);
  let text = first.output, offset = first.nextOffset; while (offset !== null) { const part = Core.readDefinition(item, { section: "rules", offset, limit: 8000 }); text += part.output; offset = part.nextOffset; }
  assert.equal(JSON.parse(text).assertions.length, 12); assert.equal(Core.readDefinition(item).output, item.prompt);
});
