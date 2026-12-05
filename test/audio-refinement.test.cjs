"use strict";
const test = require("node:test"), assert = require("node:assert/strict"), fs = require("node:fs/promises"), path = require("node:path"), os = require("node:os");
const { RoomStore } = require("../src/main/room-store.cjs"), { RoomDatabaseService } = require("../src/main/database.cjs"), { RoomBlobService } = require("../src/main/room-blob-service.cjs");
const Core = require("../examples/audio-analysis/app/audio-core.js");
function wav(size = 44) { const bytes = Buffer.alloc(size); bytes.write("RIFF"); bytes.write("WAVE", 8); return new Uint8Array(bytes); }
async function fixture(t, maxBytes) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "audio-refine-")), store = await new RoomStore(root).init();
  const room = await store.installPackage(path.resolve(__dirname, "../resources/examples/audio-analysis.room"), { source: "builtin" });
  const service = await new RoomDatabaseService(store).init(), blobService = new RoomBlobService(store);
  const db = { query: (sql, values) => service.query(room.id, sql, values), run: (sql, values) => service.run(room.id, sql, values) };
  const blobs = Object.fromEntries(["list", "begin", "write", "finish", "abort", "put", "read", "remove"].map(name => [name, (...args) => blobService[name](room.id, ...args)]));
  const ai = { listModels: async () => [{ id: "text", isDefault: true, ready: true }, { id: "audio", label: "听写模型", supportsAudio: true, ready: true }], generate: async () => ({ text: "完整转写", model: "actual-audio" }), cancel: async () => {} };
  const options = { db, blobs, ai, ...(maxBytes ? { maxBytes } : {}) }, model = await Core.create(options).init();
  t.after(async () => { await blobService.dispose(); await service.closeAll(); assert.equal(path.dirname(root), os.tmpdir()); assert.match(path.basename(root), /^audio-refine-/); await fs.rm(root, { recursive: true, force: true }); });
  const importAudio = async (name = "会议.wav", data = wav()) => { let closed = 0; const source = await model.importHandle({ name, size: data.length, read: async (offset, length) => ({ data: data.slice(offset, offset + length), nextOffset: Math.min(data.length, offset + length) }), close: async () => { closed++; } }); assert.equal(closed, 1); return source; };
  return { model, db, blobs, ai, options, importAudio };
}
test("audio import persists bytes in bounded chunks, closes handles and rejects invalid/oversized/incomplete files without remnants", async t => {
  const { model, blobs, options, importAudio } = await fixture(t, 600000);
  const bytes = wav(550000), source = await importAudio("<img onerror=x>.wav", bytes), reloaded = await Core.create(options).init();
  assert.deepEqual((await reloaded.readBytes(source.id)).data, bytes); assert.equal((await reloaded.listSources({ query: "IMG" })).total, 1);
  for (const [size, data, nextOffset] of [[600001, wav(), 44], [44, new Uint8Array(44), 44], [44, wav(20), 19]]) {
    let closed = false; await assert.rejects(model.importHandle({ name: "bad.wav", size, read: async () => ({ data, nextOffset }), close: async () => { closed = true; } })); assert.equal(closed, true);
  }
  assert.equal((await blobs.list()).length, 1); assert.equal((await model.listSources()).total, 1);
});
test("audio accepts only current-room received artifacts, validates actual bytes and imports the same artifact idempotently", async t => {
  const { model, blobs } = await fixture(t);
  const input = await blobs.put({ name: "收到.wav", mimeType: "audio/wav", kind: "artifact" }, wav());
  assert.equal((await model.receivedArtifacts()).length, 1);
  const [first, second] = await Promise.all([model.importArtifact(input.id), model.importArtifact(input.id)]); assert.equal(first.id, second.id); assert.equal((await model.listSources()).total, 1); assert.equal((await model.receivedArtifacts()).length, 0);
  await assert.rejects(model.importArtifact("a".repeat(32)), /未找到/);
  const invalid = await blobs.put({ name: "假音频.wav", kind: "artifact" }, "this is not an audio file"); await assert.rejects(model.importArtifact(invalid.id), /无法识别/);
  const privateBlob = await blobs.put({ name: "private.wav" }, wav()); await assert.rejects(model.importArtifact(privateBlob.id), /未找到/);
});
test("audio uses a ready audio model, not the default text model, and persists original mode and actual model", async t => {
  const { model, ai, importAudio } = await fixture(t), source = await importAudio(); let sent;
  ai.generate = async (prompt, input) => { sent = input; return { text: "音乐以弦乐为主", model: "actual-model" }; };
  const run = await model.run({ sourceId: source.id, mode: "music" });
  assert.equal(sent.profileId, "audio"); assert.deepEqual(sent.audio, [{ blobId: source.id }]); assert.equal(run.mode, "music"); assert.equal(run.model, "actual-model"); assert.equal(run.status, "completed");
  await assert.rejects(model.run({ sourceId: source.id, mode: "meeting", profileId: "text" }), /音频模型/);
  await assert.rejects(model.run({ sourceId: source.id, mode: "constructor" }), /请选择/);
  assert.equal((await model.listRuns()).total, 1); assert.equal(model.running, false);
});
test("cancellation rejects overlapping work, keeps partial drafts separate from prior success, and can retry", async t => {
  const { model, ai, db, importAudio } = await fixture(t), source = await importAudio(), previous = await model.run({ sourceId: source.id, mode: "music" });
  let rejectRequest, started; const startedPromise = new Promise(resolve => { started = resolve; });
  ai.generate = async (prompt, input) => { input.onChunk("部分文字", "部分文字"); started(); return new Promise((_, reject) => { rejectRequest = reject; }); };
  ai.cancel = async () => rejectRequest?.(Error("已停止音频处理"));
  const current = model.run({ sourceId: source.id, mode: "meeting" }); await startedPromise;
  await assert.rejects(model.run({ sourceId: source.id, mode: "meeting" }), /已有音频/); await assert.rejects(model.removeSource(source.id), /先停止/);
  const cancelled = assert.rejects(current, /已停止/); await model.stop(); await cancelled;
  const rows = await db.query("SELECT * FROM audio_runs ORDER BY rowid"); assert.equal(rows[0].id, previous.id); assert.equal(rows[0].status, "completed"); assert.equal(rows[0].text, "完整转写"); assert.equal(rows[1].status, "cancelled"); assert.equal(rows[1].text, "部分文字");
  await assert.rejects(model.publish(rows[1].id), /尚未完成/); const draft = await model.publish(rows[1].id, true); assert.equal(draft.status, "cancelled");
  ai.generate = async () => ({ text: "重试成功", model: "audio-2" }); const retry = await model.run({ sourceId: source.id, mode: "meeting" }); assert.equal(retry.status, "completed"); assert.equal((await model.listRuns()).total, 3);
});
test("failed and interrupted audio runs retain honest status, bounded reads and correctly named artifacts without another model call", async t => {
  const { model, options, ai, blobs, db, importAudio } = await fixture(t), source = await importAudio("音乐.wav"); let calls = 0;
  ai.generate = async (prompt, input) => { calls++; input.onChunk("开头", "开头"); throw Error("provider unavailable"); };
  await assert.rejects(model.run({ sourceId: source.id, mode: "meeting" }), /unavailable/);
  let run = (await model.listRuns()).rows[0]; assert.equal(run.status, "failed"); assert.equal((await model.getResult({ runId: run.id })).text, "开头");
  await db.run("UPDATE audio_runs SET status='running' WHERE id=?", [run.id]); const restored = await Core.create(options).init(); run = await restored.getResult({ runId: run.id }); assert.equal(run.status, "interrupted"); assert.match(run.error, /中断/);
  ai.generate = async () => { calls++; return { text: "一".repeat(22000), model: "实际模型" }; };
  const good = await model.run({ sourceId: source.id, mode: "music" }), page = await model.getResult({ runId: good.id }); assert.equal(page.text.length, 8000); assert.equal(page.nextOffset, 8000);
  const output = await model.publish(good.id); const file = await blobs.read(output.artifacts[0], { length: 200000 }); const text = Buffer.from(file.data).toString();
  assert.equal(file.item.name, "音乐分析.md"); assert.match(text, /# 音乐分析/); assert.match(text, /实际模型/); assert.match(text, /音乐.wav/); assert.equal(text.split("一").length - 1, 22000); assert.equal(calls, 2);
  assert.equal((await model.listRuns({ mode: "music", limit: 1 })).total, 1); await assert.rejects(model.getResult({ runId: good.id, offset: -1 }));
});
test("audio deletion removes only selected source and its results; published files and other source remain", async t => {
  const { model, blobs, importAudio } = await fixture(t), one = await importAudio("甲.wav"), two = await importAudio("乙.wav");
  const run = await model.run({ sourceId: one.id, mode: "meeting" }), artifact = await model.publish(run.id); await model.removeSource(one.id);
  assert.equal((await model.listSources()).total, 1); assert.equal((await model.listRuns()).total, 0); assert.equal((await model.readBytes(two.id)).data.length, 44); assert.ok((await blobs.list()).some(item => item.id === artifact.artifacts[0])); await assert.rejects(model.readBytes(one.id), /不存在/);
});
test("cancelling while progress acknowledgement is pending never sends audio to a model", async t => {
  const { model, ai, importAudio } = await fixture(t), source = await importAudio(); let release, started, calls = 0;
  const reported = new Promise(resolve => { started = resolve; }); ai.generate = async () => { calls++; return { text: "不应执行" }; };
  const run = model.run({ sourceId: source.id, mode: "meeting" }, { report: () => { started(); return new Promise(resolve => { release = resolve; }); } });
  await reported; await model.stop(); const stopped = assert.rejects(run, /已停止/); release(); await stopped;
  assert.equal(calls, 0); assert.equal((await model.listRuns()).rows[0].status, "cancelled");
});
