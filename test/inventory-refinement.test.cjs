"use strict";
const test = require("node:test"), assert = require("node:assert/strict"), fs = require("node:fs/promises"), path = require("node:path"), os = require("node:os");
const Papa = require("papaparse");
const { RoomStore } = require("../src/main/room-store.cjs");
const { RoomDatabaseService } = require("../src/main/database.cjs");
const Core = require("../examples/inventory/app/inventory-core.js");
async function fixture(t, { legacy = false, failChunk = false } = {}) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "inventory-refine-"));
  const store = await new RoomStore(root).init();
  const room = await store.installPackage(path.resolve(__dirname, "../resources/examples/inventory.room"), { source: "builtin" });
  const service = await new RoomDatabaseService(store).init(); let chunks = 0;
  const db = { query: (sql, values) => service.query(room.id, sql, values), run: (sql, values) => {
    if (sql.startsWith("INSERT OR IGNORE") && failChunk && ++chunks === 2) throw Error("模拟第二批写入失败");
    return service.run(room.id, sql, values);
  } };
  const storage = { get: key => service.storageGet(room.id, key), set: (key, value) => service.storageSet(room.id, key, value) };
  if (legacy) {
    await db.run("CREATE TABLE inventory(id INTEGER PRIMARY KEY AUTOINCREMENT,name TEXT NOT NULL,quantity INTEGER NOT NULL,note TEXT NOT NULL DEFAULT '',created_at TEXT NOT NULL)");
    await db.run("INSERT INTO inventory(name,quantity,note,created_at) VALUES(?,?,?,?)", ["旧物资", 3, "保留原备注", "2026-01-01"]);
  }
  const model = await Core.create({ db, storage, parser: Papa }).init();
  t.after(async () => { await service.closeAll(); assert.equal(path.dirname(root), os.tmpdir()); await fs.rm(root, { recursive: true, force: true }); });
  return { model, db, storage };
}
test("inventory migration preserves existing rows and mixed units are never added together", async t => {
  const { model } = await fixture(t, { legacy: true });
  const old = (await model.list()).rows[0]; assert.equal(old.note, "保留原备注"); assert.equal(old.unit, "件"); assert.equal(old.revision, 1);
  await model.add({ name: "纸", quantity: 7, unit: "包", reorderLevel: 10 });
  assert.deepEqual((await model.list()).summary, { count: 2, lowCount: 1, zeroCount: 0, totalsByUnit: { 包: 7, 件: 3 } });
});
test("concurrent adds return their actual IDs, stale edits fail, and all numeric/string inputs are validated", async t => {
  const { model } = await fixture(t);
  const [a, b] = await Promise.all([model.add({ name: "甲", quantity: 1 }), model.add({ name: "乙", quantity: 2 })]);
  assert.notEqual(a.id, b.id); assert.equal(a.name, "甲"); assert.equal(b.name, "乙");
  const updated = await model.update({ id: a.id, quantity: 5, expectedRevision: 1 }); assert.equal(updated.revision, 2);
  await assert.rejects(model.update({ id: a.id, name: "不能覆盖", expectedRevision: 1 }), /其他操作修改/);
  for (const input of [{ name: " ", quantity: 0 }, { name: "x", quantity: -1 }, { name: "x", quantity: 1.5 }, { name: "x", quantity: 1, note: {} }, { name: "x", quantity: 1, reorderLevel: -1 }]) await assert.rejects(model.add(input));
  assert.equal((await model.list()).total, 2);
});
test("inventory search covers notes and units; counts, filters, ordering and pagination stay consistent", async t => {
  const { model } = await fixture(t);
  await model.add({ name: "打印纸", quantity: 0, unit: "包", note: "二楼", reorderLevel: 2 });
  await model.add({ name: "墨盒", quantity: 3, unit: "盒", note: "一楼", reorderLevel: 1 });
  assert.equal((await model.list({ query: "二楼" })).rows[0].name, "打印纸");
  assert.equal((await model.list({ stock: "low" })).total, 1); assert.equal((await model.list({ stock: "zero" })).total, 1);
  const first = await model.list({ limit: 1, sort: "quantity-asc" }); assert.equal(first.rows[0].quantity, 0); assert.equal(first.nextOffset, 1); assert.equal(first.total, 2);
  assert.equal((await model.list({ limit: 1, offset: first.nextOffset, sort: "quantity-asc" })).nextOffset, null);
});
test("CSV preview reports malformed rows without inserting; quoted multiline fields and old headers round-trip", async t => {
  const { model } = await fixture(t);
  const invalid = await model.preview("名称,数量\n无效,-1\n空数量,\n"); assert.equal(invalid.canCommit, false); assert.equal(invalid.batchId, null); assert.deepEqual(invalid.errors.map(e => e.row), [2, 3]); assert.equal((await model.list()).total, 0);
  const preview = await model.preview('\ufeffname,quantity,note\r\n"纸,加厚",2,"两行\n备注"\r\n');
  assert.equal(preview.canCommit, true); await model.commit(preview.batchId);
  const result = await model.export({ format: "csv" }); const parsed = Papa.parse(result.content.replace(/^\ufeff/, ""), { header: true });
  assert.equal(parsed.data[0].名称, "纸,加厚"); assert.equal(parsed.data[0].备注, "两行\n备注");
  await assert.rejects(model.preview("只有一列\n内容"), /需包含/);
});
test("CSV import resumes across chunks without duplicating rows, and a completed batch never resurrects deletions", async t => {
  const { model } = await fixture(t);
  const preview = await model.preview("名称,数量\n" + Array.from({ length: 230 }, (_, i) => `物资${i},${i}`).join("\n"));
  let stop = false;
  const paused = await model.commit(preview.batchId, { isCancelled: () => stop, report: () => { stop = true; } }); assert.equal(paused.status, "paused"); assert.equal(paused.count, 100);
  const completed = await model.commit(preview.batchId); assert.equal(completed.status, "completed"); assert.equal(completed.count, 230);
  assert.equal((await model.commit(preview.batchId)).count, 230); assert.equal((await model.list()).total, 230);
  await model.remove((await model.list()).rows[0].id); await model.commit(preview.batchId); assert.equal((await model.list()).total, 229);
});
test("partial storage failures preserve an import batch for safe retry", async t => {
  const { model } = await fixture(t, { failChunk: true });
  const preview = await model.preview("名称,数量\n" + Array.from({ length: 205 }, (_, i) => `库存${i},1`).join("\n"));
  await assert.rejects(model.commit(preview.batchId), /第二批/); assert.equal((await model.list()).total, 100);
  const retried = await model.commit(preview.batchId); assert.equal(retried.count, 205); assert.equal((await model.list()).total, 205);
});
test("deletion can be undone after reload; exporting literal formulas and Markdown cannot execute or break a table", async t => {
  const { model, db, storage } = await fixture(t);
  const row = await model.add({ name: "=危险公式", quantity: 3, note: "'); DROP TABLE inventory;--\n含|竖线" });
  const exported = await model.export({ format: "csv" }); assert.match(exported.content, /"'=危险公式"/);
  assert.match((await model.export({ format: "markdown" })).content, /含\\\|竖线/);
  await model.remove(row.id); assert.equal((await model.list()).total, 0);
  const reloaded = await Core.create({ db, storage, parser: Papa }).init(); const restored = await reloaded.restore(); assert.equal(restored.id, row.id); assert.equal(restored.note, row.note); assert.equal((await model.list()).total, 1);
  await assert.rejects(reloaded.restore(), /没有可撤销/);
});
