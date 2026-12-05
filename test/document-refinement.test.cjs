"use strict";
const test = require("node:test"), assert = require("node:assert/strict"), fs = require("node:fs/promises"), os = require("node:os"), path = require("node:path");
const XLSX = require("xlsx");
const Library = require("../examples/document-workbench/app/document-library.js");
const Reader = require("../examples/document-workbench/app/document-reader.js");
const { RoomStore } = require("../src/main/room-store.cjs"), { RoomDatabaseService } = require("../src/main/database.cjs"), { RoomBlobService } = require("../src/main/room-blob-service.cjs");
async function fixture(t, extra = {}) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "document-refine-")), store = await new RoomStore(root).init();
  const room = await store.installPackage(path.resolve(__dirname, "../resources/examples/document-workbench.room"), { source: "builtin" });
  const service = await new RoomDatabaseService(store).init(), blobService = new RoomBlobService(store);
  const db = { query: (sql, values) => service.query(room.id, sql, values), run: (sql, values) => service.run(room.id, sql, values) };
  const blobs = Object.fromEntries(["list", "begin", "write", "finish", "abort", "put", "read", "remove"].map(name => [name, (...args) => blobService[name](room.id, ...args)]));
  const storage = { get: key => service.storageGet(room.id, key), set: (key, value) => service.storageSet(room.id, key, value) };
  // Private SQLite and blob services are real; parsing has independent runtime coverage.
  const options = { db, blobs, storage, inspect: async source => ({ markdown: new TextDecoder().decode(source.bytes) }), ...extra }, model = await Library.create(options).init();
  t.after(async () => { await blobService.dispose(); await service.closeAll(); assert.equal(path.dirname(root), os.tmpdir()); assert.match(path.basename(root), /^document-refine-/); await fs.rm(root, { recursive: true, force: true }); });
  return { model, options, db, blobs };
}
test("document library saves exact bytes, restores open state and position, and closes without deleting", async t => {
  const { model, options, blobs } = await fixture(t), bytes = new TextEncoder().encode("# 原文件\n" + "书".repeat(100000));
  const { record } = await model.importBytes("书稿.md", bytes, "text/markdown");
  await model.setPosition(record.id, { page: 2, columnPage: 1, scrollProgress: .6, wordView: "reading" }); await model.setActive(record.id); await model.close(record.id);
  const restored = await Library.create(options).init(); assert.equal((await restored.list({ scope: "open" })).total, 0); assert.equal((await restored.list({ scope: "closed" })).total, 1);
  assert.deepEqual(await restored.readBytes(record.id), bytes); assert.equal((await restored.load(record.id)).prepared.markdown, new TextDecoder().decode(bytes));
  assert.equal((await restored.get(record.id)).position.scrollProgress, .6); assert.equal((await restored.get(record.id)).position.columnPage, 1); assert.equal(await restored.getActive(), record.id);
  await restored.open(record.id); assert.equal((await restored.list({ query: "书稿", scope: "open" })).total, 1);
  await assert.rejects(restored.setPosition(record.id, { path: "C:/private" }), /未知/); await assert.rejects(restored.setPosition(record.id, { page: 0 }), /无效/);
  await restored.remove(record.id); assert.equal((await restored.list()).total, 0); assert.equal((await blobs.list()).length, 0);
});
test("only current room artifacts are imported, same artifact is idempotent and invalid files leave no library entry", async t => {
  const { model, blobs } = await fixture(t, { maxBytes: 300000 });
  const received = await blobs.put({ name: "收到.md", kind: "artifact" }, "原文");
  const [a, b] = await Promise.all([model.importArtifact(received.id), model.importArtifact(received.id)]); assert.equal(a.record.id, b.record.id); assert.equal((await model.received()).total, 0);
  const privateBlob = await blobs.put({ name: "private.md" }, "private"); await assert.rejects(model.importArtifact(privateBlob.id), /未找到/);
  await assert.rejects(model.importArtifact("a".repeat(32)), /未找到/); await assert.rejects(model.importArtifact("../private"), /编号/);
  for (const [name, bytes] of [["旧文件.doc", new Uint8Array(3)], ["过大.md", new Uint8Array(300001)], ["空.pdf", new Uint8Array()]]) await assert.rejects(model.importBytes(name, bytes));
  assert.equal((await model.list()).total, 1); assert.equal((await blobs.list()).length, 2);
});
test("parse, cancellation and storage failures clean prepared resources without deleting received originals", async t => {
  let destroyed = 0, stopped = false;
  const { model, options, blobs, db } = await fixture(t, { inspect: async source => { if (source.name === "坏.pdf") throw Error("invalid PDF"); stopped = true; return { pdf: { destroy: async () => { destroyed++; } } }; } });
  await assert.rejects(model.importBytes("坏.pdf", new Uint8Array([1])), /invalid PDF/);
  const context = { throwIfCancelled() { if (stopped) throw Error("停止"); } };
  await assert.rejects(model.importBytes("取消.pdf", new Uint8Array([1]), undefined, context), /停止/); assert.equal(destroyed, 1); assert.equal((await blobs.list()).length, 0);
  stopped = false; const received = await blobs.put({ name: "收到.pdf", kind: "artifact" }, new Uint8Array([1]));
  await assert.rejects(model.importArtifact(received.id, context), /停止/); assert.equal(destroyed, 2); assert.equal((await blobs.list()).length, 1);
  const original = db.run; db.run = async (sql, values) => { if (sql.startsWith("INSERT INTO document_library")) throw Error("disk full"); return original(sql, values); };
  const again = await Library.create(options).init(); await assert.rejects(again.importBytes("无法保存.pdf", new Uint8Array([1])), /disk full/); assert.equal(destroyed, 3);
  assert.equal((await blobs.list()).length, 1); assert.equal((await model.list()).total, 0);
});
function workbook() {
  const wb = XLSX.utils.book_new(), values = Array.from({ length: 103 }, (_, row) => Array.from({ length: 45 }, (_, col) => row === 102 && col === 44 ? "远处目标" : `${row}:${col}`));
  const sheet = XLSX.utils.aoa_to_sheet(values); sheet.A1 = { t: "s", v: "长".repeat(22000) }; sheet.B1 = { t: "n", v: 3, f: "1+2" };
  XLSX.utils.book_append_sheet(wb, sheet, "宽表"); XLSX.utils.book_append_sheet(wb, {}, "空表"); XLSX.utils.book_append_sheet(wb, { C1001: { t: "s", v: "稀疏|<值>" }, "!ref": "C1001:C1001" }, "稀疏表");
  return { id: "doc", name: "宽表.xlsx", kind: "xlsx", workbook: wb, sheetIndex: 0 };
}
test("sheet reader pages actual rows and columns and returns full long cells and unexecuted formulas", () => {
  const reader = Reader.create({ XLSX }), item = workbook(), page = reader.readSheet(item, { columnOffset: 40, rowOffset: 100 });
  assert.equal(page.columns[4], "AS"); assert.equal(page.rows[2].row, 103); assert.equal(page.rows[2].values[4], "远处目标"); assert.equal(page.nextRowOffset, null); assert.equal(page.nextColumnOffset, null);
  const first = reader.readSheet(item); assert.equal(first.rows[0].values[0].length, 160); assert.equal(first.cellCharacters[0][0], 22000); assert.ok(JSON.stringify(first).length < 16000);
  const long = reader.readCell(item, { row: 1, column: "a" }); assert.equal(long.output.length, 8000); assert.equal(long.nextOffset, 8000); assert.equal(reader.readCell(item, { row: 1, column: "A", offset: 16000 }).output.length, 6000);
  assert.equal(reader.readCell(item, { row: 1, column: "B", section: "formula" }).output, "1+2");
  assert.equal(reader.readSheet(item, { sheetIndex: 1 }).totalRows, 0); assert.equal(reader.readSheet(item, { sheetIndex: 2 }).rows[0].row, 1001);
  for (const bad of [{ row: 0, column: "A" }, { row: 1, column: "XFE" }, { row: 1, column: "A", limit: 16001 }]) assert.throws(() => reader.readCell(item, bad));
});
test("find is literal, pageable, cancellable and traverses sheets and PDF pages with honest missing text flags", async () => {
  const reader = Reader.create({ XLSX, Core: { pdfPageToMarkdown: async (_, page) => ({ markdown: page === 2 ? "" : "needle", hasText: page !== 2 }) } });
  const md = { id: "md", kind: "md", markdown: "[x].* [x].* [x].*" }, first = await reader.find(md, { query: "[x].*", limit: 1 });
  assert.equal(first.matches[0].offset, 0); const second = await reader.find(md, { query: "[x].*", limit: 1, cursor: first.nextCursor }); assert.equal(second.matches[0].offset, 6);
  const match = await reader.find(workbook(), { query: "远处目标" }); assert.equal(match.matches[0].address, "AS103");
  const pdf = { id: "pdf", kind: "pdf", pdf: { numPages: 3 } }, pages = await reader.find(pdf, { query: "needle" }); assert.deepEqual(pages.matches.map(x => x.page), [1, 3]); assert.equal(pages.missingTextPages, 1);
  const read = await reader.read(pdf, { page: 2 }); assert.equal(read.missingTextLayer, true); assert.equal(read.nextPage, 3);
  await assert.rejects(reader.find(md, { query: "x" }, { throwIfCancelled() { throw Error("cancelled"); } }), /cancelled/);
  await assert.rejects(reader.find(md, { query: "" }), /查找/); await assert.rejects(reader.read(pdf, { page: 4 }), /页码/);
});
test("spreadsheet extraction preserves wide cells, sparse source row numbers and empty sheets without truncation", async () => {
  const reader = Reader.create({ XLSX }), result = await reader.extract(workbook());
  assert.ok(result.markdown.includes("长".repeat(22000))); assert.match(result.markdown, /AS103.*远处目标/); assert.match(result.markdown, /空工作表/); assert.match(result.markdown, /1001.*稀疏\\\|&lt;值&gt;/); assert.ok(result.warnings.length);
  const item = { id: "md", name: "长文.md", kind: "md", markdown: "段".repeat(24000) }; assert.equal((await reader.read(item)).nextOffset, 8000); assert.equal((await reader.read(item, { offset: 16000 })).output.length, 8000);
});
