"use strict";
const test = require("node:test"), assert = require("node:assert/strict"), fs = require("node:fs/promises"), path = require("node:path"), os = require("node:os");
const Papa = require("papaparse");
const { RoomStore } = require("../src/main/room-store.cjs");
const { RoomDatabaseService } = require("../src/main/database.cjs");
const Core = require("../examples/meeting-actions/app/meeting-core.js");
async function fixture(t, legacy = false) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "meeting-refine-"));
  const store = await new RoomStore(root).init(), room = await store.installPackage(path.resolve(__dirname, "../resources/examples/meeting-actions.room"), { source: "builtin" });
  const service = await new RoomDatabaseService(store).init();
  const db = { query: (sql, values) => service.query(room.id, sql, values), run: (sql, values) => service.run(room.id, sql, values) };
  const storage = { get: key => service.storageGet(room.id, key), set: (key, value) => service.storageSet(room.id, key, value) };
  if (legacy) {
    await db.run("CREATE TABLE meeting_actions(id INTEGER PRIMARY KEY AUTOINCREMENT,title TEXT NOT NULL,owner TEXT NOT NULL,due_date TEXT NOT NULL,priority TEXT NOT NULL,status TEXT NOT NULL DEFAULT 'open',created_at TEXT NOT NULL)");
    await db.run("INSERT INTO meeting_actions(title,owner,due_date,priority,status,created_at) VALUES(?,?,?,?,?,?)", ["旧事项", "李老师", "2026-10-10", "高", "open", "2026-10-01"]);
  }
  const model = await Core.create({ db, storage, today: () => "2026-10-29" }).init();
  t.after(async () => { await service.closeAll(); assert.equal(path.dirname(root), os.tmpdir()); await fs.rm(root, { recursive: true, force: true }); });
  return { model, db, storage };
}
test("meeting migration preserves existing ownership, deadline and state; unspecified fields stay honestly unspecified", async t => {
  const { model } = await fixture(t, true); const first = (await model.list()).rows[0]; assert.equal(first.owner, "李老师"); assert.equal(first.due_date, "2026-10-10"); assert.equal(first.priority, "高"); assert.equal(first.revision, 1);
  const optional = await model.add({ title: "尚需确认的决定" }); assert.equal(optional.owner, ""); assert.equal(optional.due_date, "");
  const list = await model.list(); assert.equal(list.summary.unassignedCount, 1); assert.equal(list.summary.overdueCount, 1);
});
test("overdue, today and next-seven-day filters use real local dates and never flag completed or undated work", async t => {
  const { model } = await fixture(t);
  await model.add({ title: "逾期", dueDate: "2026-10-28" }); await model.add({ title: "今天", dueDate: "2026-10-29" }); await model.add({ title: "本周末端", dueDate: "2026-11-04" });
  await model.add({ title: "范围外", dueDate: "2026-11-05" }); await model.add({ title: "已完成旧项", dueDate: "2026-10-01", status: "done" }); await model.add({ title: "无日期" });
  assert.deepEqual((await model.list({ due: "overdue" })).rows.map(row => row.title), ["逾期"]);
  assert.deepEqual((await model.list({ due: "today" })).rows.map(row => row.title), ["今天"]);
  assert.equal((await model.list({ due: "week" })).total, 2); assert.equal((await model.list({ due: "undated" })).rows[0].title, "无日期");
  for (const dueDate of ["2026-02-29", "2026-13-01", "2026-02-31", "not-date"]) await assert.rejects(model.add({ title: "无效日期", dueDate }), /截止日期无效/);
});
test("search, owner and status filters paginate the full matching set and prioritize actionable items", async t => {
  const { model } = await fixture(t);
  await model.add({ title: "乙", owner: "小陈", note: "评审背景", priority: "低" }); await model.add({ title: "甲", owner: "小陈", priority: "高", dueDate: "2026-10-30" }); await model.add({ title: "丙", owner: "小李", status: "done" });
  assert.equal((await model.list({ query: "评审" })).rows[0].title, "乙");
  const first = await model.list({ owner: "小陈", limit: 1 }); assert.equal(first.total, 2); assert.equal(first.rows[0].title, "甲"); assert.equal(first.nextOffset, 1);
  assert.equal((await model.list({ owner: "小陈", offset: 1, limit: 1 })).nextOffset, null);
  assert.equal((await model.list({ status: "done" })).rows[0].title, "丙");
});
test("edits cannot overwrite newer changes and malformed bulk updates never partially modify records", async t => {
  const { model } = await fixture(t), row = await model.add({ title: "事项", owner: "小陈" });
  await model.update({ id: row.id, note: "新说明", expectedRevision: 1 }); await assert.rejects(model.update({ id: row.id, owner: "旧编辑", expectedRevision: 1 }), /其他操作修改/);
  await assert.rejects(model.setStatus([row.id, 9999], "done"), /不存在/); assert.equal((await model.list()).rows[0].status, "open");
  for (const values of [[], [row.id, row.id], [-1], [1.5]]) await assert.rejects(model.setStatus(values, "done"));
  await assert.rejects(model.add({ title: "x", priority: "constructor" }), /优先级/);
  await assert.rejects(model.setStatus([row.id], "unexpected"), /状态无效/);
  const result = await model.setStatus([row.id], "done"); assert.equal(result.count, 1); const current = (await model.list()).rows[0]; assert.equal(current.note, "新说明"); assert.equal(current.owner, "小陈");
});
test("batch deletion restores across reload and failed restore resumes without overwriting already restored edits", async t => {
  const { model, db, storage } = await fixture(t);
  const rows = []; for (let i = 0; i < 83; i++) rows.push(await model.add({ title: `待办${i}`, owner: "小陈" }));
  await model.remove(rows.map(row => row.id)); assert.equal((await model.list()).total, 0);
  let inserts = 0; const interruptedDb = { ...db, run: (sql, values) => { if (sql.startsWith("INSERT OR IGNORE") && ++inserts === 2) throw Error("恢复过程模拟中断"); return db.run(sql, values); } };
  const restored = await Core.create({ db: interruptedDb, storage }).init(); await assert.rejects(restored.restore(), /模拟中断/); assert.equal((await model.list()).total, 80);
  await model.update({ id: rows[0].id, note: "已恢复记录的新修改" }); await restored.restore(); assert.equal((await model.list()).total, 83);
  assert.equal((await model.list({ query: "新修改" })).rows[0].note, "已恢复记录的新修改"); await assert.rejects(restored.restore(), /没有可撤销/);
});
test("filtered exports contain actual matching records, safe formulas, notes and honest missing assignments", async t => {
  const { model } = await fixture(t);
  await model.add({ title: "=不执行公式", note: '带"引号"\n和|分隔符', priority: "高" }); await model.add({ title: "不在筛选范围", owner: "小陈", priority: "低" });
  const csv = await model.export({ priority: "高", format: "csv" }); assert.equal(csv.count, 1);
  const parsed = Papa.parse(csv.content.replace(/^\ufeff/, ""), { header: true }); assert.equal(parsed.data[0].事项, "'=不执行公式"); assert.equal(parsed.data[0].负责人, "待指派"); assert.equal(parsed.data[0].补充说明, '带"引号"\n和|分隔符');
  const md = await model.export({ owner: "", format: "markdown" }); assert.equal(md.count, 1); assert.match(md.content, /未设期限/); assert.doesNotMatch(md.content, /不在筛选范围/);
});
