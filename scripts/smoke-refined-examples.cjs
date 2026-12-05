"use strict";
const { app, BrowserWindow, protocol } = require("electron");
const assert = require("node:assert/strict"), fs = require("node:fs/promises"), path = require("node:path"), os = require("node:os");
const { RoomStore } = require("../src/main/room-store.cjs");
const { RoomDatabaseService } = require("../src/main/database.cjs");
const { RoomBlobService } = require("../src/main/room-blob-service.cjs");
const { RoomViewManager } = require("../src/main/room-view-manager.cjs");
const { RoomActionService } = require("../src/main/room-action-service.cjs");
const { RoomBrowserService } = require("../src/main/room-browser-service.cjs");
const { AiService } = require("../src/main/ai-service.cjs");
const { createRoomProtocolHandler } = require("../src/main/room-protocol-handler.cjs");
const { registerIpcHandlers } = require("../src/main/ipc.cjs");
const repository = path.resolve(__dirname, ".."), root = path.join(os.tmpdir(), `roomillion-refinement-${process.pid}`);
app.setPath("userData", path.join(root, "profile")); app.disableHardwareAcceleration(); app.commandLine.appendSwitch("enable-unsafe-swiftshader");
app.on("window-all-closed", () => {});
protocol.registerSchemesAsPrivileged([{ scheme: "room", privileges: { standard: true, secure: true, supportFetchAPI: true, stream: true } }]);
let window, store, views, database, blobs, actions, ai, unregister, pickerPath, canceledExport = false, roomBrowser, canceledDownload = false;
const networkState={roomNetworkEnabled:false};
const report = {}, errors = [];
const checkedRegistrations = new Set();
const wait = async (predicate, label = "房间业务操作") => { for (let i = 0; i < 500; i++) { if (await predicate()) return; await new Promise(resolve => setTimeout(resolve, 20)); } throw Error(`${label}超时`); };
async function invoke(id, actionId, input = {}, confirm = false) {
  let task = await actions.start("refinement", id, actionId, input);
  if (task.status === "confirmation") { assert.equal(confirm, true, "敏感操作应显式确认"); task = await actions.confirm("refinement", task.id, true); }
  task = await actions.wait("refinement", task.id, 10000);
  assert.equal(task.status, "completed", JSON.stringify(task)); return task;
}
async function capture(name, width, contents) {
  // A BrowserWindow screenshot excludes child WebContentsViews. Render the same
  // installed room with its real preload and session in a dedicated QA surface.
  const roomId = views.getRoomIdForSender(contents.id);
  if (!checkedRegistrations.has(roomId)) {
    const handler = actions.handlers.get(roomId), definitions = (await actions.definitions(roomId)).actions;
    assert.equal(handler?.sender, contents, `${roomId} 的管家操作必须由真实房间页面注册`);
    assert.deepEqual([...handler.ids].sort(), definitions.map(action => action.id).sort(), `${roomId} 必须注册全部已声明操作`);
    checkedRegistrations.add(roomId);
  }
  const preview = new BrowserWindow({ show: false, width, height: 940, useContentSize: true,
    webPreferences: { session: contents.session, preload: path.join(repository, "src/preload/room-preload.cjs"), contextIsolation: true, sandbox: true, nodeIntegration: false, backgroundThrottling: false } });
  views.senderRooms.set(preview.webContents.id, roomId);
  try {
    if(roomId==="cn.zhibian.example.offline-3d-collector")preview.showInactive();
    await preview.loadURL(contents.getURL());
    await wait(() => preview.webContents.executeJavaScript("document.documentElement.dataset.roomReady==='true'"));
    await preview.webContents.executeJavaScript("new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)))");
    if (roomId === "cn.zhibian.example.ai-model-benchmark") assert.equal(await preview.webContents.executeJavaScript("state.results.length>0&&document.getElementById('currentScore').textContent!=='—'"), true, "评测重开后应显示上次结果");
    if(roomId==="cn.zhibian.example.browser"){await preview.webContents.executeJavaScript("document.getElementById('readButton').click()");await wait(()=>preview.webContents.executeJavaScript("!document.getElementById('readerPane').hidden&&document.getElementById('readerText').textContent.length>0&&!document.getElementById('readButton').disabled"));}
    if(name==="game3d-settings"){await preview.webContents.executeJavaScript("document.getElementById('settingsFromOverlay').click()");await wait(()=>preview.webContents.executeJavaScript("document.getElementById('settingsDialog').open"));}
    if(name==="browser-library"){await preview.webContents.executeJavaScript("document.getElementById('libraryButton').click()");await wait(()=>preview.webContents.executeJavaScript("!document.getElementById('libraryPanel').hidden"));}
    await new Promise(resolve => setTimeout(resolve, 150));
    const bounds = await preview.webContents.executeJavaScript("({width:innerWidth,overflow:document.documentElement.scrollWidth>innerWidth+2})");
    assert.equal(bounds.overflow, false, `${name} 不应横向溢出`);
    if (width < 650) assert.equal(await preview.webContents.executeJavaScript("[...document.querySelectorAll('.filters select')].filter(e=>e.getBoundingClientRect().width>0).every(e=>e.getBoundingClientRect().width>=120)"), true, `${name} 筛选器文字应有足够显示空间`);
    // Hidden windows may initially return the previous compositor surface even
    // after the DOM is ready. Prime capture, then wait for a new painted frame.
    await preview.webContents.capturePage();
    await preview.webContents.executeJavaScript("new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)))");
    await new Promise(resolve=>setTimeout(resolve,100));
    await fs.mkdir(path.join(repository, "release/refined-examples"), { recursive: true });
    await fs.writeFile(path.join(repository, `release/refined-examples/${name}.png`), (await preview.webContents.capturePage()).toPNG());
  } finally { views.senderRooms.delete(preview.webContents.id); preview.destroy(); }
}
async function inventory() {
  const id = "cn.zhibian.example.inventory";
  await database.run(id, "CREATE TABLE inventory(id INTEGER PRIMARY KEY AUTOINCREMENT,name TEXT NOT NULL,quantity INTEGER NOT NULL,note TEXT NOT NULL DEFAULT '',created_at TEXT NOT NULL)");
  await database.run(id, "INSERT INTO inventory(name,quantity,note,created_at) VALUES(?,?,?,?)", ["旧记录", 4, "升级保留", "2026-01-01"]);
  await views.open(id);
  const view = views.views.get(id), page = source => view.webContents.executeJavaScript(source);
  await wait(() => page("document.documentElement.dataset.roomReady==='true'"), "库存初始化");
  assert.equal((await database.query(id, "SELECT note FROM inventory WHERE name=?", ["旧记录"]))[0].note, "升级保留");
  await page("(()=>{const f=document.getElementById('itemForm');f.elements.name.value='精装纸';f.elements.quantity.value='2';f.elements.unit.value='包';f.elements.reorderLevel.value='3';f.elements.note.value='二楼仓库';f.requestSubmit();f.requestSubmit();})()");
  await wait(async () => (await database.query(id, "SELECT COUNT(*) n FROM inventory WHERE name=?", ["精装纸"]))[0].n === 1);
  await wait(() => page("!document.getElementById('saveButton').disabled&&document.getElementById('items').textContent.includes('精装纸')"));
  let row = (await database.query(id, "SELECT * FROM inventory WHERE name=?", ["精装纸"]))[0];
  await page(`document.querySelector('.item[data-id="${row.id}"] button').click()`);
  await invoke(id, "set-quantity", { id: row.id, quantity: 7 });
  await page("document.getElementById('itemForm').elements.quantity.value='6';document.getElementById('itemForm').requestSubmit()");
  await wait(() => page("document.getElementById('status').textContent.includes('其他操作修改')"));
  assert.equal((await database.query(id, "SELECT quantity FROM inventory WHERE id=?", [row.id]))[0].quantity, 7);
  await page(`document.querySelector('.item[data-id="${row.id}"] button').click();document.getElementById('itemForm').elements.quantity.value='9';document.getElementById('itemForm').requestSubmit()`);
  await wait(async () => (await database.query(id, "SELECT quantity FROM inventory WHERE id=?", [row.id]))[0].quantity === 9);
  await wait(() => page("!document.getElementById('saveButton').disabled"));
  await page("document.getElementById('searchInput').value='二楼';document.getElementById('searchInput').dispatchEvent(new Event('input'))");
  await wait(() => page("document.getElementById('resultCount').textContent==='1 条'"));
  assert.equal((await page("document.getElementById('items').textContent")).includes("旧记录"), false);
  await page("document.getElementById('clearFiltersButton').click()");
  await wait(() => page("document.getElementById('resultCount').textContent==='2 条'"));
  await page(`document.querySelector('.item[data-id="${row.id}"] button.delete').click()`);
  await wait(async () => (await database.query(id, "SELECT COUNT(*) n FROM inventory WHERE id=?", [row.id]))[0].n === 0);
  await wait(() => page("!document.getElementById('undoButton').hidden&&!document.getElementById('undoButton').disabled"));
  await page("document.getElementById('undoButton').click()");
  await wait(async () => (await database.query(id, "SELECT COUNT(*) n FROM inventory WHERE id=?", [row.id]))[0].n === 1);
  await wait(() => page("!document.getElementById('saveButton').disabled"));
  pickerPath = path.join(root, "invalid.csv"); await fs.writeFile(pickerPath, "名称,数量\n不能导入,-1\n");
  await page("document.getElementById('pickButton').click()");
  await wait(() => page("document.getElementById('importDialog').open"));
  assert.equal(await page("document.getElementById('confirmImportButton').disabled"), true);
  assert.equal((await database.query(id, "SELECT COUNT(*) n FROM inventory"))[0].n, 2);
  await wait(() => page("!document.getElementById('pickButton').disabled")); await page("document.getElementById('closeImportButton').click()");
  pickerPath = path.join(root, "inventory.csv"); await fs.writeFile(pickerPath, "名称,数量,单位,预警数量,备注\n" + Array.from({ length: 301 }, (_, i) => `导入${i},${i},盒,2,正常`).join("\n"));
  await page("document.getElementById('pickButton').click()");
  await wait(() => page("document.getElementById('importDialog').open&&!document.getElementById('confirmImportButton').disabled"));
  const originalRun = database.run.bind(database);
  database.run = async (...args) => { if (args[1].startsWith("INSERT OR IGNORE INTO inventory")) await new Promise(resolve => setTimeout(resolve, 70)); return originalRun(...args); };
  await page("document.getElementById('confirmImportButton').click()");
  await wait(() => page("document.getElementById('importStatus').textContent.includes('已处理')"));
  await page("document.getElementById('stopImportButton').click()");
  await wait(() => page("document.getElementById('confirmImportButton').textContent==='继续导入'"));
  database.run = originalRun;
  const partial = (await database.query(id, "SELECT COUNT(*) n FROM inventory WHERE import_batch<>''"))[0].n;
  assert.ok(partial > 0 && partial < 301);
  await page("document.documentElement.dataset.roomReady='reloading'"); view.webContents.reload();
  await wait(() => page("document.documentElement.dataset.roomReady==='true'"), "库存重载");
  assert.equal(await page("document.getElementById('resumeImportButton').hidden"), false);
  await page("document.getElementById('resumeImportButton').click()");
  await wait(() => page("document.getElementById('importDialog').open")); await page("document.getElementById('confirmImportButton').click()");
  await wait(() => page("document.getElementById('confirmImportButton').textContent==='已导入'"));
  assert.equal((await database.query(id, "SELECT COUNT(*) n FROM inventory WHERE import_batch<>''"))[0].n, 301);
  const batch = (await invoke(id, "get-import")).result;
  await invoke(id, "commit-import", { batchId: batch.batchId }); assert.equal((await database.query(id, "SELECT COUNT(*) n FROM inventory"))[0].n, 303);
  await page("document.getElementById('closeImportButton').click()");
  let aiCalls = 0; ai.complete = async ({ signal }) => { aiCalls++; if (aiCalls > 1) await new Promise((_, reject) => signal.addEventListener("abort", () => reject(Error("已取消分析")), { once: true })); return { text: "先按盒、包、件分别盘点，再核对预警物资。", model: "模拟库存模型" }; };
  await page("document.getElementById('aiButton').click();document.getElementById('aiButton').click()");
  await wait(() => page("document.getElementById('analysisText').textContent.includes('分别盘点')"));
  assert.equal(aiCalls, 1); await wait(() => page("!document.getElementById('aiButton').disabled"));
  await page("document.getElementById('aiButton').click()"); await wait(() => aiCalls === 2); await page("document.getElementById('stopAiButton').click()");
  await wait(() => page("document.getElementById('stopAiButton').hidden"));
  assert.match((await database.storageGet(id, "inventory.analysis")).text, /分别盘点/);
  const exported = await invoke(id, "export", { format: "markdown", query: "二楼" }); assert.equal(exported.result.count, 1);
  const content = await blobs.read(id, exported.artifacts[0].id, { length: 16000 }); assert.match(Buffer.from(content.data).toString(), /精装纸/);
  await page("document.getElementById('exportButton').click()");
  await wait(async () => { try { return (await fs.readFile(path.join(root, "saved.csv"), "utf8")).includes("预警数量"); } catch { return false; } });
  await wait(() => page("!document.getElementById('exportButton').disabled&&!document.getElementById('saveButton').disabled"));
  canceledExport = true; await page("document.getElementById('exportButton').click()"); await wait(() => page("document.getElementById('status').textContent.includes('已取消导出')")); canceledExport = false;
  await capture("inventory-desktop", 1400, view.webContents);
  window.setSize(420, 940); views.setViewport({ x: 0, y: 0, width: 420, height: 940 });
  await capture("inventory-phone", 420, view.webContents);
  report.inventory = { passed: true, legacyMigration: true, editConflict: true, search: true, undo: true, pausedImportResumesAfterReload: true, batchIdempotent: true, aiDoubleClickAndCancel: true, filteredArtifact: true, exportCancel: true, responsive: true };
}
async function meeting() {
  const id = "cn.zhibian.example.meeting-actions";
  await database.run(id, "CREATE TABLE meeting_actions(id INTEGER PRIMARY KEY AUTOINCREMENT,title TEXT NOT NULL,owner TEXT NOT NULL,due_date TEXT NOT NULL,priority TEXT NOT NULL,status TEXT NOT NULL DEFAULT 'open',created_at TEXT NOT NULL)");
  await database.run(id, "INSERT INTO meeting_actions(title,owner,due_date,priority,status,created_at) VALUES(?,?,?,?,?,?)", ["旧议程", "李老师", "2020-01-01", "高", "open", "2020-01-01"]);
  views.setViewport({ x: 0, y: 0, width: 1400, height: 940 }); await views.open(id);
  const view = views.views.get(id), page = source => view.webContents.executeJavaScript(source);
  await wait(() => page("document.documentElement.dataset.roomReady==='true'"));
  assert.equal(await page("document.getElementById('overdueCount').textContent"), "1");
  await page("(()=>{const f=document.getElementById('actionForm');f.elements.title.value='待明确的决定';f.requestSubmit();f.requestSubmit();})()");
  await wait(async () => (await database.query(id, "SELECT COUNT(*) n FROM meeting_actions"))[0].n === 2);
  await wait(() => page("!document.getElementById('saveButton').disabled&&document.getElementById('actions').textContent.includes('待明确的决定')"));
  let row = (await database.query(id, "SELECT * FROM meeting_actions WHERE title=?", ["待明确的决定"]))[0]; assert.equal(row.owner, ""); assert.equal(row.due_date, "");
  await page("document.getElementById('overdueButton').click()"); await wait(() => page("document.getElementById('resultCount').textContent==='1 项'"));
  assert.match(await page("document.getElementById('actions').textContent"), /旧议程/);
  await page("document.getElementById('clearFiltersButton').click()"); await wait(() => page("document.getElementById('resultCount').textContent==='2 项'"));
  await page(`document.querySelector('.action[data-id="${row.id}"] .rowActions button:nth-child(2)').click()`);
  await invoke(id, "update", { id: row.id, owner: "管家已指派", note: "保存新说明" });
  await page("document.getElementById('actionForm').elements.owner.value='过期编辑';document.getElementById('actionForm').requestSubmit()");
  await wait(() => page("document.getElementById('status').textContent.includes('其他操作修改')"));
  assert.equal((await database.query(id, "SELECT owner FROM meeting_actions WHERE id=?", [row.id]))[0].owner, "管家已指派");
  await wait(() => page("!document.getElementById('saveButton').disabled"));
  await page(`document.querySelector('.action[data-id="${row.id}"] .rowActions button:nth-child(2)').click();document.getElementById('actionForm').elements.owner.value='小陈';document.getElementById('actionForm').elements.note.value='<img src=x onerror=bad()>真实说明';document.getElementById('actionForm').requestSubmit()`);
  await wait(async () => (await database.query(id, "SELECT owner FROM meeting_actions WHERE id=?", [row.id]))[0].owner === "小陈");
  await wait(() => page("!document.getElementById('saveButton').disabled")); assert.equal(await page("document.querySelectorAll('.actionNote img').length"), 0);
  await page("document.getElementById('selectAll').click();document.getElementById('completeSelected').click()");
  await wait(async () => (await database.query(id, "SELECT COUNT(*) n FROM meeting_actions WHERE status='done'"))[0].n === 2);
  await wait(() => page("document.getElementById('doneCount').textContent==='2'&&!document.getElementById('saveButton').disabled")); assert.equal(await page("document.getElementById('overdueCount').textContent"), "0");
  await invoke(id, "set-status", { id: row.id, status: "open" });
  const queried = (await invoke(id, "list", { owner: "小陈", status: "open" })).result; assert.equal(queried.total, 1); assert.equal(queried.rows[0].id, row.id);
  const originalIds = (await database.query(id, "SELECT id FROM meeting_actions")).map(item => item.id);
  const deletion = await actions.start("refinement", id, "remove-many", { ids: originalIds }); assert.equal(deletion.status, "confirmation");
  assert.equal((await database.query(id, "SELECT COUNT(*) n FROM meeting_actions"))[0].n, 2);
  await actions.confirm("refinement", deletion.id, true); const removed = await actions.wait("refinement", deletion.id, 10000); assert.equal(removed.status, "completed");
  assert.equal((await database.query(id, "SELECT COUNT(*) n FROM meeting_actions"))[0].n, 0);
  await invoke(id, "restore-last-deletion", {}); assert.equal((await database.query(id, "SELECT COUNT(*) n FROM meeting_actions"))[0].n, 2);
  let aiCalls = 0; ai.complete = async ({ signal }) => { aiCalls++; if (aiCalls > 1) await new Promise((_, reject) => signal.addEventListener("abort", () => reject(Error("停止简报")), { once: true })); return { text: "旧议程已完成，不计入逾期；小陈的事项尚未设置期限，需要确认下一步。", model: "模拟推进模型" }; };
  await page("document.getElementById('aiButton').click();document.getElementById('aiButton').click()");
  await wait(() => page("document.getElementById('briefText').textContent.includes('确认下一步')")); assert.equal(aiCalls, 1);
  await wait(() => page("!document.getElementById('aiButton').disabled"));
  await page("document.getElementById('closeBrief').click();document.getElementById('showBriefButton').click()"); assert.equal(await page("document.getElementById('brief').hidden"), false);
  await page("document.getElementById('aiButton').click()"); await wait(() => aiCalls === 2); await page("document.getElementById('stopAiButton').click()");
  await wait(() => page("document.getElementById('stopAiButton').hidden"));
  await page("document.documentElement.dataset.roomReady='reloading'"); view.webContents.reload();
  await wait(() => page("document.documentElement.dataset.roomReady==='true'")); assert.match(await page("document.getElementById('briefText').textContent"), /确认下一步/);
  const cached = (await invoke(id, "get-brief", {})).result.brief; assert.match(cached.text, /确认下一步/); assert.equal(aiCalls, 2);
  const exported = await invoke(id, "export", { format: "markdown", owner: "小陈" }); assert.equal(exported.result.count, 1);
  assert.match(Buffer.from((await blobs.read(id, exported.artifacts[0].id, { length: 16000 })).data).toString(), /小陈/);
  await page("document.getElementById('exportButton').click()"); await wait(async () => (await fs.readFile(path.join(root, "saved.csv"), "utf8")).includes("补充说明"));
  await capture("meeting-desktop", 1400, view.webContents); await capture("meeting-phone", 420, view.webContents);
  report.meeting = { passed: true, legacyMigration: true, optionalAssignments: true, editConflict: true, overdueFilter: true, bulkStatus: true, confirmedBatchDeleteAndRestore: true, briefPersistenceAndCancel: true, filteredArtifact: true, literalUserContent: true, responsive: true };
}
async function audio() {
  const id = "cn.zhibian.example.audio-analysis";
  await ai.saveProfile({ name: "音频模拟", label: "音频模拟", baseUrl: "https://example.invalid/v1", model: "audio-mock", apiKey: "synthetic-only", rememberKey: false, activate: false, modelSource: "custom", modelCapabilities: { contextWindow: 100000, input: ["text", "audio"] } });
  views.setViewport({ x: 0, y: 0, width: 1400, height: 940 }); await views.open(id);
  const view = views.views.get(id), page = source => view.webContents.executeJavaScript(source);
  await wait(() => page("document.documentElement.dataset.roomReady==='true'"), "音频初始化");
  const bytes = Buffer.alloc(32044); bytes.write("RIFF"); bytes.writeUInt32LE(32036, 4); bytes.write("WAVEfmt ", 8); bytes.writeUInt32LE(16, 16); bytes.writeUInt16LE(1, 20); bytes.writeUInt16LE(1, 22); bytes.writeUInt32LE(16000, 24); bytes.writeUInt32LE(32000, 28); bytes.writeUInt16LE(2, 32); bytes.writeUInt16LE(16, 34); bytes.write("data", 36); bytes.writeUInt32LE(32000, 40);
  pickerPath = path.join(root, "试听会议.wav"); await fs.writeFile(pickerPath, bytes);
  await page("document.getElementById('pickButton').click();document.getElementById('pickButton').click()");
  await wait(() => page("document.getElementById('fileName').textContent==='试听会议.wav'&&!document.getElementById('pickButton').disabled"));
  assert.equal((await database.query(id, "SELECT COUNT(*) n FROM audio_sources"))[0].n, 1);
  await page("document.getElementById('listenButton').click()");
  await wait(() => page("!document.getElementById('audioPlayer').hidden&&document.getElementById('audioPlayer').readyState>=1"), "实际音频试听");
  assert.equal(await page("Math.round(document.getElementById('audioPlayer').duration)"), 1);
  let calls = 0, behavior = "music";
  ai.complete = async ({ signal, audio: incoming, profileId, onTextDelta }) => {
    calls++; assert.equal(incoming[0].mimeType, "audio/wav"); assert.equal(Buffer.from(incoming[0].data, "base64").length, bytes.length); assert.ok(profileId);
    if (behavior === "cancel") { onTextDelta?.("尚未完成的会议草稿"); await new Promise((_, reject) => signal.addEventListener("abort", () => reject(Error("已停止音频")), { once: true })); }
    if (behavior === "fail") { onTextDelta?.("模型已听到开场"); throw Error("模拟提供商中途断开"); }
    const text = behavior === "music" ? "# 音乐分析\n这段录音是静音测试，并非音乐，不猜测乐器。" : "# 会议记录\n" + "逐段转写，待办负责人未提及。\n".repeat(1800);
    onTextDelta?.(text); return { text, model: behavior === "music" ? "音乐模拟模型" : "会议模拟模型" };
  };
  await page("document.getElementById('runButton').click();document.getElementById('runButton').click()");
  await wait(() => page("state.run?.status==='completed'&&!document.getElementById('runButton').disabled")); assert.equal(calls, 1);
  const musicId = await page("state.run.id");
  await page("document.getElementById('modeMeeting').click()"); assert.equal(await page("document.getElementById('resultTitle').textContent"), "音乐分析");
  await page("document.getElementById('exportButton').click()"); await wait(async () => (await fs.readFile(path.join(root, "saved.csv"), "utf8")).startsWith("# 音乐分析"));
  await wait(() => page("!document.getElementById('runButton').disabled")); behavior = "fail"; await page("document.getElementById('runButton').click()");
  await wait(() => page("state.run?.status==='failed'&&!document.getElementById('retryButton').disabled")); assert.equal(calls, 2);
  assert.equal((await database.query(id, "SELECT status FROM audio_runs WHERE id=?", [musicId]))[0].status, "completed");
  behavior = "cancel"; await page("document.getElementById('retryButton').click()"); await wait(() => calls === 3); await page("document.getElementById('stopButton').click()");
  await wait(() => page("state.run?.status==='cancelled'&&document.getElementById('stopButton').hidden"));
  assert.match((await database.query(id, "SELECT text FROM audio_runs WHERE status='cancelled'"))[0].text, /草稿/);
  await page("document.documentElement.dataset.roomReady='reloading'"); view.webContents.reload(); await wait(() => page("document.documentElement.dataset.roomReady==='true'"));
  assert.equal(await page("state.file.name"), "试听会议.wav"); assert.equal(await page("state.run.status"), "cancelled");
  const incoming = await blobs.put(id, { name: "管家传入.wav", mimeType: "audio/wav", kind: "artifact" }, bytes);
  const imported = (await invoke(id, "import-audio", { artifactId: incoming.id })).result;
  await invoke(id, "import-audio", { artifactId: incoming.id }); assert.equal((await database.query(id, "SELECT COUNT(*) n FROM audio_sources"))[0].n, 2);
  const profiles = (await invoke(id, "list-models")).result.models; assert.equal(profiles.length, 1); behavior = "meeting";
  const analyzed = await invoke(id, "analyze", { sourceId: imported.id, mode: "meeting", profileId: profiles[0].id });
  assert.equal(analyzed.artifacts.length, 1); assert.equal(analyzed.result.status, "completed");
  const read = (await invoke(id, "get-result", { runId: analyzed.result.runId, limit: 8000 })).result; assert.equal(read.text.length, 8000); assert.equal(read.nextOffset, 8000);
  const output = await blobs.read(id, analyzed.artifacts[0].id, { length: 300000 }); const markdown = Buffer.from(output.data).toString(); assert.match(markdown, /来源音频：管家传入.wav/); assert.equal(markdown.split("逐段转写").length - 1, 1800);
  const beforeExport = calls; await invoke(id, "export", { runId: analyzed.result.runId }); assert.equal(calls, beforeExport);
  await page("document.getElementById('modeMusic').click()"); assert.equal(await page("document.getElementById('resultTitle').textContent"), "会议记录");
  await page("document.getElementById('removeAudioButton').click()"); assert.equal(await page("document.getElementById('deleteAudioDialog').open"), true); await page("document.getElementById('cancelDeleteAudio').click()"); assert.equal((await database.query(id, "SELECT COUNT(*) n FROM audio_sources"))[0].n, 2);
  behavior = "cancel"; const cancelTask = await actions.start("refinement", id, "analyze", { sourceId: imported.id, mode: "meeting" }); await wait(() => calls === beforeExport + 1); await actions.cancel("refinement", cancelTask.id);
  await wait(async () => (await database.query(id, "SELECT COUNT(*) n FROM audio_runs WHERE status='cancelled'"))[0].n === 2, "管家停止音频处理");
  await page(`window.restoreView=model.getResult({runId:'${analyzed.result.runId}',limit:16000}).then(renderResult)`); await page("window.restoreView");
  await capture("audio-desktop", 1400, view.webContents); await capture("audio-phone", 420, view.webContents);
  report.audio = { passed: true, nativeFileHandleAndPersistedBytes: true, playableAudio: true, duplicateClickGuard: true, modeLabelsPreserved: true, failureAndCancellationDrafts: true, reloadRecovery: true, assistantImportIdempotent: true, fullArtifactAndPagedRead: true, exportDoesNotCallAi: true, deletionDialog: true, responsive: true };
}
async function benchmark() {
  const id = "cn.zhibian.example.ai-model-benchmark";
  views.setViewport({ x: 0, y: 0, width: 1400, height: 940 }); await views.open(id);
  const view = views.views.get(id), page = source => view.webContents.executeJavaScript(source);
  await wait(() => page("document.documentElement.dataset.roomReady==='true'"), "模型评测初始化");
  const custom = (await invoke(id, "save-case", { title: "固定文本断言", type: "chat", level: "quick", prompt: "这是用于回归验证的固定题目，请只回复OK，不要附加其他文字。", responseFormat: "text", assertions: [{ path: "$text", operator: "equals", expected: "OK", weight: 100 }] })).result;
  const definedRules = (await invoke(id, "read-case", { caseId: custom.id, section: "rules" })).result; assert.equal(JSON.parse(definedRules.output).assertions[0].expected, "OK");
  const cases = (await invoke(id, "list-cases", { category: "chat", level: "quick" })).result.cases; assert.ok(cases.length >= 2);
  const models = (await invoke(id, "list-models")).result.models; assert.ok(models.length);
  await invoke(id, "configure", { profileId: models[0].id, category: "chat", level: "quick" });
  let calls = 0, behavior = "normal", stopAt = 0;
  let visionImages = 0;
  ai.complete = async ({ signal, prompt, images, onTextDelta }) => {
    calls++;
    if (images?.length) { visionImages++; assert.equal(images[0].mimeType, "image/png"); assert.equal(Buffer.from(images[0].data, "base64").subarray(0, 4).toString("hex"), "89504e47"); return { text: JSON.stringify(prompt.includes("上传图片断言") ? { status: "ok" } : { title: "库存驾驶舱", restockCount: 12, riskBatchCount: 3, primaryAction: "导出 CSV", activeNav: "总览", barTrend: "rising" }), model: "图片模拟模型" }; }
    if (behavior === "cancel" && calls === stopAt) { onTextDelta?.("未完成回答"); await new Promise((_, reject) => signal.addEventListener("abort", () => reject(Error("已取消评测请求")), { once: true })); }
    const text = behavior === "long" ? "长回答".repeat(6000) : prompt.includes("用于回归验证") ? "OK" : "{}";
    return { text, model: "评测模拟", usage: { input: 10, output: 5, totalTokens: 15 } };
  };
  await page("document.getElementById('startBenchmark').click();document.getElementById('startBenchmark').click()");
  await wait(() => page("!state.running&&document.getElementById('runCount').textContent==='1'")); assert.equal(calls, cases.length);
  const first = (await invoke(id, "list-runs")).result.rows[0]; assert.equal(first.status, "completed");
  const detail = (await invoke(id, "get-run", { runId: first.id })).result; assert.equal(detail.cases.find(item => item.id === custom.id).score, 100);
  const beforeCancel = calls; behavior = "cancel"; stopAt = calls + 2;
  await page("document.getElementById('startBenchmark').click()"); await wait(() => calls === stopAt); await page("document.getElementById('stopBenchmark').click()");
  await wait(() => page("!state.running&&document.getElementById('benchmarkStatus').textContent.includes('已停止')"));
  let stopped = (await invoke(id, "list-runs")).result.rows[0]; assert.equal(stopped.status, "stopped");
  const stored = JSON.parse((await database.query(id, "SELECT results_json FROM benchmark_runs WHERE id=?", [stopped.id]))[0].results_json); assert.equal(stored[0].status, "done"); assert.equal(stored[1].status, "cancelled");
  await page("document.documentElement.dataset.roomReady='reloading'"); view.webContents.reload(); await wait(() => page("document.documentElement.dataset.roomReady==='true'"));
  await wait(() => page(`document.querySelector('[data-run-id="${stopped.id}"]')!==null`)); behavior = "normal";
  await page(`[...document.querySelectorAll('[data-run-id="${stopped.id}"] button')].find(b=>b.textContent==='继续').click()`);
  await wait(() => page("!state.running&&document.getElementById('benchmarkStatus').textContent==='已完成'"));
  assert.equal(calls, beforeCancel + 2 + cases.length - 1); assert.equal((await invoke(id, "list-runs")).result.total, 2);
  const second = (await invoke(id, "list-runs")).result.rows[0]; assert.equal(second.id, stopped.id); assert.equal(second.status, "completed");
  await page(`document.querySelector('[data-run-id="${first.id}"] input').click()`); await wait(() => page("document.getElementById('comparisonCount').textContent.includes('1')"));
  await page(`document.querySelector('[data-run-id="${second.id}"] input').click()`); await wait(() => page("!document.getElementById('compareSelected').disabled")); await page("document.getElementById('compareSelected').click()");
  await wait(() => page("document.getElementById('comparisonResult').textContent.includes('同一题集比较')"));
  const compared = (await invoke(id, "compare", { runIds: [first.id, second.id] })).result; assert.equal(compared.comparable, true);
  behavior = "long"; const long = await invoke(id, "run", { profileId: models[0].id, category: "chat", level: "quick" }); assert.equal(long.artifacts.length, 1);
  const content = Buffer.from((await blobs.read(id, long.artifacts[0].id, { length: 1000000 })).data).toString(); assert.equal(content.split("长回答").length - 1, cases.length * 6000);
  const answer = (await invoke(id, "read-answer", { runId: long.result.runId, caseId: cases[0].id })).result; assert.equal(answer.output.length, 8000); assert.equal(answer.nextOffset, 8000);
  const beforeExport = calls; await invoke(id, "export", { runId: long.result.runId, format: "json" }); assert.equal(calls, beforeExport);
  await page("document.getElementById('manageCustomCases').click();document.querySelector('.customListItem button').click();document.getElementById('customTitle').value='过期的编辑'");
  await invoke(id, "save-case", { id: custom.id, expectedRevision: custom.revision, title: "管家已更新", type: "chat", level: "quick", prompt: "这是用于回归验证的固定题目，请只回复OK，不要附加其他文字。", responseFormat: "text", assertions: [{ path: "$text", operator: "equals", expected: "OK", weight: 100 }] });
  await page("document.getElementById('customCaseForm').requestSubmit()"); await wait(() => page("document.getElementById('toast').textContent.includes('其他操作修改')"));
  assert.equal((await database.query(id, "SELECT title FROM benchmark_custom_cases WHERE id=?", [custom.id]))[0].title, "管家已更新"); await page("document.getElementById('closeCustomCases').click()");
  await invoke(id, "set-case-enabled", { id: custom.id, enabled: false }); assert.equal((await invoke(id, "list-cases", { category: "chat", level: "quick" })).result.cases.length, cases.length - 1);
  const deletion = await actions.start("refinement", id, "remove-run", { runId: first.id }); assert.equal(deletion.status, "confirmation"); assert.equal((await database.query(id, "SELECT COUNT(*) n FROM benchmark_runs"))[0].n, 3);
  await actions.confirm("refinement", deletion.id, true); await actions.wait("refinement", deletion.id, 10000); assert.equal((await database.query(id, "SELECT COUNT(*) n FROM benchmark_runs"))[0].n, 2);
  await page(`[...document.querySelectorAll('[data-run-id="${long.result.runId}"] button')].find(b=>b.textContent==='导出报告').click()`); await wait(async () => { try { return (await fs.readFile(path.join(root, "saved.csv"), "utf8")).startsWith("# 模型评测报告"); } catch { return false; } });
  const imageModel = await ai.saveProfile({ name: "图片模拟", label: "图片模拟", baseUrl: "https://example.invalid/v1", model: "image-mock", apiKey: "synthetic-only", rememberKey: false, activate: false, modelSource: "custom", modelCapabilities: { contextWindow: 100000, input: ["text", "image"] } });
  const image = await blobs.put(id, { name: "规则图片.png", kind: "artifact", mimeType: "image/png" }, Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFgAI/ScL/nwAAAABJRU5ErkJggg==", "base64"));
  const imageCase = (await invoke(id, "save-case", { title: "上传图片断言", type: "vision", level: "quick", prompt: "这是上传图片断言，用于验证图片接口，请只输出JSON对象status为ok。", imageKind: "uploaded", imageArtifactId: image.id, assertions: [{ path: "status", operator: "equals", expected: "ok", weight: 100 }] })).result;
  const imageRun = await invoke(id, "run", { profileId: imageModel.id, category: "vision", level: "quick" }); assert.equal(imageRun.result.score, 100); assert.equal(visionImages, 2);
  assert.equal((await invoke(id, "get-run", { runId: imageRun.result.runId })).result.cases.find(item => item.id === imageCase.id).score, 100);
  const explanation = (await invoke(id, "read-answer", { runId: imageRun.result.runId, caseId: "vision-dashboard" })).result; assert.equal(explanation.checks.reduce((sum, check) => sum + check.points, 0), 100); assert.ok(explanation.checks.every(check => check.passed));
  await page(`[...document.querySelectorAll('[data-run-id="${imageRun.result.runId}"] button')].find(b=>b.textContent==='详情').click()`); await wait(() => page("document.getElementById('resultDetailDialog').open&&document.getElementById('resultDetailCases').textContent.includes('逐项得分依据')")); await page("document.getElementById('closeResultDetail').click()");
  await capture("benchmark-desktop", 1400, view.webContents); await capture("benchmark-phone", 420, view.webContents);
  report.benchmark = { passed: true, duplicateClickGuard: true, customRulesScore: true, actualAiCancellation: true, partialPersistenceAndResume: true, completedCasesNotRepeated: true, uiAndAssistantComparison: true, longOriginalAnswersPreserved: true, exportDoesNotCallAi: true, staleEditRejected: true, confirmedDeletion: true, generatedAndUploadedVisionInputs: true, responsive: true };
}
async function documentRoom() {
  const XLSX = require("xlsx"), docx = require("docx"), PptxGenJS = require("pptxgenjs"), JSZip = require("jszip"), { PDFDocument, StandardFonts } = require("pdf-lib");
  const id = "cn.zhibian.example.document-workbench";
  views.setViewport({ x: 0, y: 0, width: 1400, height: 940 }); await views.open(id);
  const view = views.views.get(id), page = code => view.webContents.executeJavaScript(code);
  const idle = () => page("document.documentElement.dataset.roomReady==='true'&&!document.getElementById('openFile').disabled");
  await wait(idle, "文档初始化");
  const full = "# 项目阅读手册\n\n文件在本房间保存，关闭后可以继续阅读。\n\n" + "待核对文字。\n".repeat(4000);
  pickerPath = path.join(root, "阅读手册.md"); await fs.writeFile(pickerPath, full + '<img src="https://example.invalid/a.png" onerror="window.bad=1"><style>body{display:none}</style><script>window.bad=1</script>');
  await page("document.getElementById('openFromWelcome').click();document.getElementById('openFile').click()");
  await wait(async () => await idle() && await page("document.querySelector('.paper h1')?.textContent==='项目阅读手册'"));
  const md = (await invoke(id, "list-documents")).result.rows[0]; assert.equal((await invoke(id, "list-documents")).result.total, 1);
  assert.equal(await page("Boolean(window.bad)||document.querySelectorAll('#preview script,#preview style,#preview img').length>0"), false);
  assert.equal((await invoke(id, "read-document", { documentId: md.id })).result.nextOffset, 8000);
  const source = await invoke(id, "export-original", { documentId: md.id }); assert.ok(Buffer.from((await blobs.read(id, source.artifacts[0].id, { length: 256000 })).data).toString().includes(full));
  canceledExport = true; await page("document.getElementById('convertButton').click()");
  await wait(async () => await idle() && await page("document.getElementById('readerStatus').textContent.includes('已取消保存')")); canceledExport = false;
  assert.equal(await page("document.getElementById('openResult').hidden"), false);
  // Import and parse actual OOXML, BIFF, PPTX and PDF bytes through the room broker.
  const word = new docx.Document({ sections: [{ children: [new docx.Paragraph({ text: "Word 结构标题", heading: docx.HeadingLevel.HEADING_1 }), new docx.Paragraph("正文可继续读取") ] }] });
  const wordArtifact = await blobs.put(id, { name: "说明.docx", kind: "artifact" }, await docx.Packer.toBuffer(word));
  const wordInfo = (await invoke(id, "open-document", { artifactId: wordArtifact.id })).result;
  assert.match((await invoke(id, "read-document", { documentId: wordInfo.id })).result.output, /Word 结构标题/);
  await invoke(id, "navigate", { documentId: wordInfo.id, wordView: "reading" }); assert.equal(await page("document.querySelector('.paper h1').textContent"), "Word 结构标题");
  const book = XLSX.utils.book_new(); XLSX.utils.book_append_sheet(book, XLSX.utils.aoa_to_sheet([["首页"]]), "首页");
  const sheet = XLSX.utils.aoa_to_sheet(Array.from({ length: 105 }, (_, r) => Array.from({ length: 45 }, (_, c) => r===104 && c===44 ? "最后一列目标" : `${r}:${c}`))); sheet.A1 = { t: "s", v: "长".repeat(22000) };
  XLSX.utils.book_append_sheet(book, sheet, "宽表");
  const xlsx = await blobs.put(id, { name: "数据.xlsx", kind: "artifact" }, XLSX.write(book, { type: "buffer", bookType: "xlsx" }));
  const table = (await invoke(id, "open-document", { artifactId: xlsx.id })).result; assert.equal(table.sheetCount, 2);
  await invoke(id, "open-document", { artifactId: xlsx.id }); assert.equal((await invoke(id, "list-documents")).result.total, 3);
  assert.equal((await invoke(id, "read-cell", { documentId: table.id, sheetIndex: 1, row: 1, column: "A", offset: 16000 })).result.output.length, 6000);
  const found = (await invoke(id, "find-text", { documentId: table.id, query: "最后一列目标" })).result; assert.equal(found.matches[0].address, "AS105");
  await page("document.getElementById('findInput').value='最后一列目标';document.getElementById('findButton').click()"); await wait(async () => await idle() && await page("document.querySelector('.findMatch')!==null"));
  await page("document.querySelector('.findMatch').click()"); await wait(async () => await idle() && await page("document.getElementById('preview').textContent.includes('最后一列目标')"));
  assert.equal(await page("document.getElementById('sheetPicker').value"), "1");
  await invoke(id, "navigate", { documentId: table.id, sheetIndex: 1, rowPage: 0, columnPage: 0 });
  await page("document.querySelector('[data-cell=A1]').click()"); assert.equal(await page("document.getElementById('cellValue').value.length"), 22000); await page("document.getElementById('closeCell').click()");
  await invoke(id, "navigate", { documentId: table.id, sheetIndex: 1, rowPage: 1, columnPage: 1 });
  const tableMd = await invoke(id, "convert-document", { documentId: table.id, format: "md" }); const text = Buffer.from((await blobs.read(id, tableMd.artifacts[0].id, { length: 500000 })).data).toString(); assert.match(text, /AS105.*最后一列目标/); assert.ok(text.includes("长".repeat(22000)));
  // Saved read position survives the actual room renderer reload.
  await page("document.documentElement.dataset.roomReady='reloading'"); view.webContents.reload(); await wait(idle);
  assert.equal(await page("document.getElementById('sheetPicker').value"), "1"); assert.equal(await page("document.getElementById('preview').textContent.includes('最后一列目标')"), true);
  const deck = new PptxGenJS(); deck.addSlide().addText("原顺序第一张", { x: 1, y: 1, w: 6, h: 1 }); deck.addSlide().addText("已移动到第一张", { x: 1, y: 1, w: 6, h: 1 });
  const zip = await JSZip.loadAsync(await deck.write({ outputType: "arraybuffer" })); const xml = await zip.file("ppt/presentation.xml").async("string"); zip.file("ppt/presentation.xml", xml.replace(/(<p:sldIdLst>)([\s\S]*?)(<\/p:sldIdLst>)/, (_, a, list, c) => a + list.match(/<p:sldId\s[^>]*\/>/g).reverse().join("") + c));
  const ppt = await blobs.put(id, { name: "重排.pptx", kind: "artifact" }, await zip.generateAsync({ type: "uint8array" })); const slides = (await invoke(id, "open-document", { artifactId: ppt.id })).result;
  assert.match((await invoke(id, "read-document", { documentId: slides.id, page: 1 })).result.output, /已移动到第一张/);
  const pdf = await PDFDocument.create(), font = await pdf.embedFont(StandardFonts.Helvetica); pdf.addPage().drawText("Page one", { x: 50, y: 700, font }); pdf.addPage(); pdf.addPage().drawText("Page three target", { x: 50, y: 700, font });
  const pdfArtifact = await blobs.put(id, { name: "三页.pdf", kind: "artifact" }, await pdf.save()); const pdfInfo = (await invoke(id, "open-document", { artifactId: pdfArtifact.id })).result;
  const converted = await invoke(id, "convert-document", { documentId: pdfInfo.id, format: "md" }); assert.deepEqual(converted.result.missingPageNumbers, [2]); assert.ok(converted.result.warnings.length);
  await invoke(id, "navigate", { documentId: pdfInfo.id, page: 3 }); assert.equal(await page("document.getElementById('pageIndicator').textContent"), "3 / 3");
  const lookup = (await invoke(id, "find-text", { documentId: pdfInfo.id, query: "target" })).result; assert.equal(lookup.matches[0].page, 3);
  await invoke(id, "close-document", { documentId: pdfInfo.id }); assert.equal((await invoke(id, "list-documents", { scope: "closed" })).result.total, 1);
  await invoke(id, "open-document", { documentId: pdfInfo.id }); assert.equal((await invoke(id, "get-document", { documentId: pdfInfo.id })).result.position.page, 3);
  const broken = await blobs.put(id, { name: "坏.pdf", kind: "artifact" }, "not a pdf"); const failure = await actions.start("refinement", id, "open-document", { artifactId: broken.id }); const failed = await actions.wait("refinement", failure.id, 10000); assert.equal(failed.status, "uncertain"); assert.match(failed.error, /PDF/i); assert.equal(await page("document.getElementById('fileName').textContent"), "三页.pdf");
  await invoke(id, "open-document", { documentId: md.id }); await page("document.getElementById('findInput').value='待核对文字';document.getElementById('findButton').click()"); await wait(async () => await idle() && await page("document.querySelector('.findMatch')!==null")); await page("document.querySelector('.findMatch').click()"); await wait(() => page("document.querySelector('mark.searchHighlight')!==null"));
  await invoke(id, "navigate", { documentId: md.id, scrollProgress: .55 });
  await page("document.documentElement.dataset.roomReady='reloading'"); view.webContents.reload(); await wait(idle);
  assert.equal(await page("document.getElementById('preview').scrollTop>1000"), true);
  assert.ok(Math.abs((await invoke(id, "get-document", { documentId: md.id })).result.position.scrollProgress - .55) < .05);
  await invoke(id, "navigate", { documentId: md.id, scrollProgress: 0 });
  const longPdf = await PDFDocument.create(), longFont = await longPdf.embedFont(StandardFonts.Helvetica);
  for (let n=0; n<70; n++) longPdf.addPage().drawText(`Page ${n+1} for cancellation`, { x: 50, y: 700, font: longFont });
  const longPdfArtifact = await blobs.put(id, { name: "停止测试.pdf", kind: "artifact" }, await longPdf.save()), longInfo = (await invoke(id, "open-document", { artifactId: longPdfArtifact.id })).result;
  const beforeCancel = (await blobs.list(id, { kind: "artifact" })).length;
  const ongoing = await actions.start("refinement", id, "convert-document", { documentId: longInfo.id, format: "md", name: "不得生成" });
  await wait(() => actions.get("refinement", ongoing.id).progress?.includes("提取PDF文字")); await actions.cancel("refinement", ongoing.id);
  await wait(idle); assert.equal((await blobs.list(id, { kind: "artifact" })).length, beforeCancel);
  assert.ok(["cancelled", "uncertain"].includes(actions.get("refinement", ongoing.id).status));
  const retried = await invoke(id, "convert-document", { documentId: longInfo.id, format: "md", name: "停止后重试" });
  assert.match(Buffer.from((await blobs.read(id, retried.artifacts[0].id, { length: 100000 })).data).toString(), /Page 70/);
  await invoke(id, "remove-document", { documentId: longInfo.id }, true); await invoke(id, "open-document", { documentId: md.id });
  const removed = await invoke(id, "remove-document", { documentId: slides.id }, true); assert.equal(removed.result.removed, slides.id); assert.equal((await invoke(id, "list-documents")).result.total, 4);
  await capture("document-desktop", 1400, view.webContents); await capture("document-phone", 420, view.webContents);
  report.document = { passed: true, exactOriginalArtifact: true, localLibraryAndPosition: true, longTextPaging: true, safePreview: true, wordReadingView: true, fullWideSpreadsheet: true, searchAcrossSheets: true, reorderedSlides: true, pdfMissingPageWarnings: true, failedImportKeepsCurrentDocument: true, canceledSaveKeepsResult: true, confirmedRemoval: true, textReadingProgress: true, conversionCancelAndRetry: true, responsive: true };
}
async function debateRoom() {
  const id="cn.zhibian.example.ai-debate";
  const models=[]; for(const label of ["正方原模型","反方原模型","裁判原模型"])models.push(await ai.saveProfile({name:label,label,baseUrl:"https://example.invalid/v1",model:label,apiKey:"synthetic-only",rememberKey:false}));
  views.setViewport({x:0,y:0,width:1400,height:940});await views.open(id);const view=views.views.get(id),page=code=>view.webContents.executeJavaScript(code);
  await wait(()=>page("document.documentElement.dataset.roomReady==='true'"));
  const setup={topic:"城市是否应该优先发展公共交通",positiveProfileId:models[0].id,negativeProfileId:models[1].id,judgeProfileId:models[2].id,maxTurns:2,speechLength:200};
  let calls=[],mode="long",aborted=0;
  const opening="开篇关键论据，不能因后续内容较长而被截掉。"+"完整论证".repeat(5000);
  ai.complete=async({profileId,signal,prompt,onTextDelta})=>{calls.push({profileId,prompt}); if(mode==="hold-judge"&&profileId===models[2].id){onTextDelta?.("未完成的裁判草稿，不代表最终判断");await new Promise((_,reject)=>signal.addEventListener("abort",()=>{aborted++;reject(Error("裁判已停止"));},{once:true}));}const text=mode==="long"&&profileId===models[0].id?opening:profileId===models[2].id?"【获胜方】平局，依据双方实际论据。":"一条完整的论点与回应。";onTextDelta?.(text);return{text,model:models.find(m=>m.id===profileId)?.model||"replacement"};};
  const result=await invoke(id,"run-debate",setup);assert.equal(calls.length,3);assert.ok(calls[1].prompt.includes(opening));assert.ok(calls[2].prompt.includes(opening));
  let record=(await invoke(id,"get-debate",{debateId:result.result.debateId})).result.debate;assert.equal(record.status,"finished");assert.equal(record.messages[1].content.length,1000);assert.equal(record.messages[1].characters,opening.length);
  const full=(await invoke(id,"read-message",{debateId:record.id,sequence:2,offset:16000})).result;assert.equal(full.content,opening.slice(16000));
  const exported=Buffer.from((await blobs.read(id,result.artifacts[0].id,{length:300000})).data).toString();assert.ok(exported.includes(opening));assert.match(exported,/正方原模型/);
  assert.equal(await page("document.querySelector('.message.positive .textButton')!==null"),true);await page("document.querySelector('.message.positive .textButton').click()");assert.equal(await page("document.querySelector('.message.positive .messageContent').textContent.length"),opening.length);await page("document.querySelector('.message.positive .textButton').click()");
  mode="hold-judge";const held=await actions.start("refinement",id,"run-debate",setup);await wait(()=>page("state.status==='judging'&&Boolean(state.draft?.content)"));await page("document.getElementById('pauseButton').click()");await wait(()=>page("state.status==='paused'&&execution===null&&assistantContext===null"));assert.equal(aborted,1);
  const heldTask=await actions.wait("refinement",held.id,10000);assert.equal(heldTask.status,"uncertain");record=(await invoke(id,"get-debate")).result.debate;assert.equal(record.turnCount,2);assert.match(record.draft.content,/未完成/);
  await page("document.documentElement.dataset.roomReady='reload'");view.webContents.reload();await wait(()=>page("document.documentElement.dataset.roomReady==='true'&&state.status==='paused'"));assert.equal(await page("document.querySelector('.unfinished')!==null"),true);
  const draftExport=await invoke(id,"export",{debateId:record.id});const draftText=Buffer.from((await blobs.read(id,draftExport.artifacts[0].id,{length:100000})).data).toString();assert.match(draftText,/未完成草稿（不计入正式发言与评审）/);assert.match(draftText,/未完成的裁判草稿/);
  await ai.deleteProfile(models[2].id);await invoke(id,"list-models");assert.equal(await page(`document.getElementById('judgeModel').value===${JSON.stringify(models[2].id)}`),true);
  const count=calls.length;const missing=await actions.start("refinement",id,"resume-debate",{debateId:record.id});const rejected=await actions.wait("refinement",missing.id,10000);assert.equal(rejected.status,"uncertain");assert.match(rejected.error,/原模型不可用/);assert.equal(calls.length,count);
  await invoke(id,"replace-models",{debateId:record.id,judgeProfileId:models[1].id});mode="normal";await invoke(id,"resume-debate",{debateId:record.id});assert.equal(calls.length,count+1);
  const after=(await invoke(id,"get-debate",{debateId:record.id})).result.debate;assert.equal(after.status,"finished");assert.equal(after.messages.filter(m=>m.role==='positive').length,1);assert.equal(after.messages.find(m=>m.role==='positive').profileId,models[0].id);
  await invoke(id,"new-debate");const humanSetup={...setup,judgeProfileId:models[1].id,positiveType:"human",negativeType:"ai"};const waiting=await invoke(id,"run-debate",humanSetup);assert.equal(waiting.result.status,"waiting");assert.equal(waiting.result.needsHuman.role,"positive");
  await page("document.getElementById('humanMessage').value='未提交的用户草稿';document.getElementById('humanMessage').dispatchEvent(new Event('input'))");await wait(()=>page("room.storage.get('debate-human-draft').then(x=>x?.text==='未提交的用户草稿')"));
  await page("document.documentElement.dataset.roomReady='reload'");view.webContents.reload();await wait(()=>page("document.documentElement.dataset.roomReady==='true'&&state.status==='waiting'"));assert.equal(await page("document.getElementById('humanMessage').value"),"未提交的用户草稿");
  await page("document.getElementById('humanMessage').value='用户提供的观点，<img onerror=bad>仅作为文字';document.getElementById('submitHumanButton').click();document.getElementById('submitHumanButton').click()");await wait(()=>page("state.status==='finished'&&execution===null"));
  const human=(await invoke(id,"get-debate")).result.debate;assert.equal(human.messages.filter(m=>m.role==='human-positive').length,1);assert.equal(human.turnCount,2);assert.equal(await page("document.querySelector('.messageContent img')!==null"),false);
  await invoke(id,"new-debate");const both=await invoke(id,"run-debate",{...humanSetup,negativeType:"human"});const step=await invoke(id,"submit-human",{debateId:both.result.debateId,text:"明确由用户提供的正方意见"});assert.equal(step.result.status,"waiting");assert.equal(step.result.needsHuman.role,"negative");const skipped=await invoke(id,"submit-human",{debateId:both.result.debateId,skip:true});assert.equal(skipped.result.status,"finished");assert.equal((await invoke(id,"get-debate")).result.debate.messages.filter(m=>m.role==='skip-negative').length,1);
  // More than one history page remains reachable through both interfaces.
  await page("(async()=>{const settings={topic:'历史筛选样本',maxTurns:2,speechLength:200,config:state.config};for(let i=0;i<15;i++){const row=await debateModel.create({...settings,topic:'检索样本'+i});await debateModel.status(row.id,'paused');}await debateModel.select(state.sessionId);await refreshHistory();})()");
  assert.equal((await invoke(id,"list-debates",{query:"检索样本",limit:12})).result.nextOffset,12);
  await page("document.getElementById('historySearch').value='检索样本';document.getElementById('historySearch').dispatchEvent(new Event('input'))");await wait(()=>page("document.querySelectorAll('.historyRow').length===12"));await page("document.getElementById('historyNext').click()");await wait(()=>page("document.querySelectorAll('.historyRow').length===3"));
  const total=(await invoke(id,"list-debates")).result.total;await page("document.querySelector('.removeHistory').click();document.getElementById('cancelRemoveDebate').click()");assert.equal((await invoke(id,"list-debates")).result.total,total);
  await page("document.querySelector('.removeHistory').click();document.getElementById('confirmRemoveDebate').click()");await wait(async()=>(await database.query(id,"SELECT COUNT(*) n FROM debates"))[0].n===total-1);
  const target=(await invoke(id,"list-debates",{query:"检索样本",limit:1})).result.rows[0];await invoke(id,"remove-debate",{debateId:target.id},true);
  await page("document.getElementById('historySearch').value='';document.getElementById('historySearch').dispatchEvent(new Event('input'))");await wait(()=>page("document.getElementById('historyPage').textContent.includes('/ 17')"));
  await page("room.db.run('UPDATE debates SET last_error=? WHERE topic LIKE ?',['长错误说明'.repeat(390),'检索样本%'])");
  await page("document.getElementById('historySearch').value='检索样本';document.getElementById('historySearch').dispatchEvent(new Event('input'))");await wait(()=>page("document.querySelectorAll('.historyRow').length>0&&document.querySelectorAll('.historyRow').length<12"));
  await page("document.getElementById('historyNext').click()");await wait(()=>page("historyOffset>0"));const middle=await page("historyOffset");await page("document.getElementById('historyNext').click()");await wait(()=>page(`historyOffset>${middle}`));await page("document.getElementById('historyPrevious').click()");await wait(()=>page(`historyOffset===${middle}`));
  await page("document.getElementById('historySearch').value='';document.getElementById('historySearch').dispatchEvent(new Event('input'))");await wait(()=>page("historyOffset===0"));
  await capture("debate-desktop",1400,view.webContents);await capture("debate-phone",420,view.webContents);
  report.debate={passed:true,atomicSpeechProgress:true,fullContextAndPagedRead:true,completeArtifact:true,immediateJudgeCancellation:true,unfinishedDraftHonesty:true,autoReloadRecovery:true,explicitMissingModelReplacement:true,uiHumanDoubleClickGuard:true,assistantHumanTurns:true,historySearchPaginationAndDeletion:true,responsive:true};
}
async function browserRoom(){
  const http=require("node:http"),id="cn.zhibian.example.browser";let receivedLong=false;
  const body="这是网页正文，全部保留。\n".repeat(4500),source=`<!doctype html><meta charset="utf-8"><title>可阅读的长文章</title><style>body{font:18px/1.7 system-ui;padding:30px}main{max-width:850px}pre{white-space:pre-wrap}a{display:block}</style><main><h1>浏览器正文验收</h1><p id="dynamic">等待脚本</p><p>孤立匹配</p><p>孤立匹配</p><a href="/next?payload=${"a".repeat(900)}">长链接下一页</a><a href="/page2">第二个页面</a><a href="/download">下载示例文件</a><a href="javascript:alert(1)">不执行脚本链接</a><pre>${body}</pre><input type=password value="fixture-password"><div hidden>隐藏资料不应读取</div></main><iframe src="/frame"></iframe><script>document.getElementById('dynamic').textContent='脚本加载后的内容';Object.defineProperty(document.querySelector('main'),'innerText',{get:()=> '页面伪造的读取结果'});</script>`;
  const server=http.createServer((request,response)=>{const url=new URL(request.url,"http://fixture.local");if(url.pathname==="/download"){response.writeHead(200,{"Content-Type":"text/plain;charset=utf-8","Content-Disposition":'attachment; filename="website-download.txt"'});response.end("完整的网页下载内容\n");return;}if(url.pathname==="/hold")return;if(url.pathname==="/fail"){response.destroy();return;}if(url.pathname==="/slow"){response.writeHead(200,{"Content-Type":"text/html;charset=utf-8"});response.end('<title>等待资源</title><p>正在加载</p><img src="/hold">');return;}if(url.pathname==="/next")receivedLong=url.searchParams.get("payload")==="a".repeat(900);response.writeHead(200,{"Content-Type":"text/html;charset=utf-8"});response.end(url.pathname==="/page"?source:url.pathname==="/frame"?"跨帧资料不应读取":`<!doctype html><meta charset="utf-8"><title>${url.pathname==="/next"?"完整链接目标":"第二页"}</title><main><h1>下一页目标匹配</h1><p>后续网页正文</p></main>`);});
  await new Promise(resolve=>server.listen(0,"127.0.0.1",resolve));const base=`http://127.0.0.1:${server.address().port}`;
  try{
    networkState.roomNetworkEnabled=true;roomBrowser.handleNetworkPolicyChanged();views.setViewport({x:0,y:0,width:1400,height:940});await views.open(id);let view=views.views.get(id),page=code=>view.webContents.executeJavaScript(code);
    await wait(()=>page("document.documentElement.dataset.roomReady==='true'"),"浏览器初始化");
    const opened=await invoke(id,"open-page",{input:base+"/page"}),tabId=opened.result.tab.id;let guest=roomBrowser.rooms.get(id).tabs.get(tabId).view.webContents;
    assert.equal(await guest.executeJavaScript("typeof window.room==='undefined'&&typeof require==='undefined'"),true);
    const first=(await invoke(id,"read-page",{tabId})).result;assert.ok(first.text.includes("脚本加载后的内容"));assert.ok(first.text.includes("浏览器正文验收"));assert.ok(!first.text.includes("伪造的读取结果"));assert.ok(!first.text.includes("fixture-password"));assert.ok(!first.text.includes("隐藏资料"));assert.ok(!first.text.includes("跨帧资料"));assert.equal(first.nextOffset,8000);
    const last=(await invoke(id,"read-page",{tabId,snapshotId:first.snapshotId,offset:first.characters-100})).result;assert.equal(last.nextOffset,null);assert.equal(last.text.length,100);
    const links=(await invoke(id,"read-page",{tabId,snapshotId:first.snapshotId,section:"links"})).result;assert.equal(links.items.length,3);assert.equal(links.items[0].url,null);assert.ok(links.items[0].urlCharacters>500);
    const download=await invoke(id,"download-link",{tabId,snapshotId:first.snapshotId,index:2});assert.equal(download.result.requested,true);
    await wait(()=>roomBrowser.getState(id).downloads.some(item=>item.status==="completed"),"网页下载完成");
    assert.equal(await fs.readFile(path.join(root,"website-download.txt"),"utf8"),"完整的网页下载内容\n");
    assert.equal(JSON.stringify(roomBrowser.getState(id).downloads).includes(root),false);
    canceledDownload=true;await invoke(id,"download-link",{tabId,snapshotId:first.snapshotId,index:2});await wait(()=>roomBrowser.getState(id).downloads.some(item=>item.status==="canceled"),"取消网页下载");canceledDownload=false;
    const found=(await invoke(id,"find-text",{tabId,query:"孤立匹配"})).result;assert.equal(found.matches,2);
    const output=await invoke(id,"export-page",{tabId,snapshotId:first.snapshotId});assert.ok(Buffer.from((await blobs.read(id,output.artifacts[0].id,{length:500000})).data).toString().includes(body.trim()));
    await page("document.getElementById('readButton').click()");await wait(()=>page("!document.getElementById('readerPane').hidden&&!document.getElementById('readButton').disabled"));assert.equal(roomBrowser.rooms.get(id).tabs.get(tabId).parent,null);
    await page("document.getElementById('readerNext').click()");await wait(()=>page("document.getElementById('readerPage').textContent.startsWith('12001')&&!document.getElementById('readerPrevious').disabled"));await page("document.getElementById('readerPrevious').click()");await wait(()=>page("document.getElementById('readerPage').textContent.startsWith('1–')&&!document.getElementById('readButton').disabled"));await page("document.getElementById('readButton').click()");await wait(()=>roomBrowser.rooms.get(id).tabs.get(tabId).parent===window);
    const saved=await invoke(id,"bookmark-page",{tabId});await page("document.getElementById('libraryButton').click()");await wait(()=>page(`document.querySelector('[data-saved-id="${saved.result.id}"] .savedLink')!==null`));await page(`document.querySelector('[data-saved-id="${saved.result.id}"] .savedRemove').click()`);await wait(()=>page("document.getElementById('bookmarkDialog').open"));assert.equal(roomBrowser.rooms.get(id).tabs.get(tabId).parent,null);
    const revision=(await invoke(id,"list-saved")).result.rows[0].revision;await invoke(id,"update-bookmark",{id:saved.result.id,revision,title:"管家更改的标题"});await page("document.getElementById('editTitle').value='过期的手工编辑';document.getElementById('bookmarkForm').requestSubmit()");await wait(()=>page("document.getElementById('editError').textContent.includes('修改')"));assert.equal((await database.query(id,"SELECT title FROM browser_saved WHERE id=?",[saved.result.id]))[0].title,"管家更改的标题");await page("document.getElementById('cancelEdit').click()");await wait(()=>roomBrowser.rooms.get(id).tabs.get(tabId).parent===window);
    const historyBefore=(await database.query(id,"SELECT SUM(visits) n FROM browser_saved WHERE kind='history'"))[0].n;await page("document.documentElement.dataset.roomReady='reload'");view.webContents.reload();await wait(()=>page("document.documentElement.dataset.roomReady==='true'"));assert.equal((await database.query(id,"SELECT SUM(visits) n FROM browser_saved WHERE kind='history'"))[0].n,historyBefore);
    const old=(await invoke(id,"read-page",{tabId,section:"links"})).result;await invoke(id,"follow-link",{tabId,snapshotId:old.snapshotId,index:0});assert.equal(receivedLong,true);assert.equal((await invoke(id,"read-page",{tabId})).result.title,"完整链接目标");
    const expired=await actions.start("refinement",id,"read-page",{tabId,snapshotId:old.snapshotId});assert.equal((await actions.wait("refinement",expired.id,10000)).status,"failed");
    await invoke(id,"open-page",{input:base+"/page2",newTab:true});await invoke(id,"close-tab",{tabId});await invoke(id,"reopen-tab");const tabs=(await invoke(id,"get-browser")).result;assert.equal(tabs.total,2);
    const slow=await actions.start("refinement",id,"open-page",{input:base+"/slow"});await wait(()=>roomBrowser.getState(id).tabs.some(tab=>tab.loading));await actions.cancel("refinement",slow.id);await wait(()=>page("document.getElementById('stopWork').hidden"));assert.equal(roomBrowser.getState(id).tabs.some(tab=>Boolean(tab.error)),false);
    const failure=await actions.start("refinement",id,"open-page",{input:base+"/fail"});assert.equal((await actions.wait("refinement",failure.id,10000)).status,"uncertain");assert.equal(roomBrowser.rooms.get(id).tabs.get(roomBrowser.getState(id).activeTabId).parent,null);
    await invoke(id,"open-page",{input:base+"/page"});const current=roomBrowser.getState(id).activeTabId;guest=roomBrowser.rooms.get(id).tabs.get(current).view.webContents;
    networkState.roomNetworkEnabled=false;roomBrowser.handleNetworkPolicyChanged();await wait(()=>guest.isDestroyed(),"联网关闭销毁网页");const denied=await actions.start("refinement",id,"read-page",{tabId:current});assert.equal((await actions.wait("refinement",denied.id,10000)).status,"failed");networkState.roomNetworkEnabled=true;roomBrowser.handleNetworkPolicyChanged();await invoke(id,"open-page",{input:base+"/page",tabId:current});
    // More than one saved-list page stays reachable; no external request is used.
    for(let n=0;n<43;n++)await database.run(id,"INSERT INTO browser_saved(id,kind,url,title,created_at,visited_at) VALUES(?,'bookmark',?,?,?,?)",[n.toString(16).padStart(32,"0"),base+"/saved/"+n,"分页收藏"+n,new Date().toISOString(),new Date().toISOString()]);
    await page("document.getElementById('libraryButton').click()");await wait(()=>page("!document.getElementById('libraryPanel').hidden"));await page("document.getElementById('bookmarkSearch').value='分页收藏';document.getElementById('bookmarkSearch').dispatchEvent(new Event('input'))");await wait(()=>page("document.querySelectorAll('#bookmarksList .savedItem').length===20"));await page("document.getElementById('bookmarkNext').click()");await wait(()=>page("document.getElementById('bookmarkPage').textContent.startsWith('21')"));await page("document.getElementById('bookmarkPrevious').click()");await wait(()=>page("document.getElementById('bookmarkPage').textContent.startsWith('1–')"));
    const firstSaved=(await invoke(id,"list-saved",{query:"分页收藏",limit:1})).result.rows[0];await page(`document.querySelector('[data-saved-id="${firstSaved.id}"] .savedRemove:last-child').click()`);await wait(async()=>(await database.query(id,"SELECT COUNT(*) n FROM browser_saved WHERE id=?",[firstSaved.id]))[0].n===0);await page("document.getElementById('undoSavedButton').click()");await wait(async()=>(await database.query(id,"SELECT COUNT(*) n FROM browser_saved WHERE id=?",[firstSaved.id]))[0].n===1);
    await page("document.getElementById('bookmarkSearch').value='';document.getElementById('bookmarkSearch').dispatchEvent(new Event('input'));document.getElementById('clearBookmarksButton').click()");await wait(()=>page("document.getElementById('confirmDialog').open"));await page("document.getElementById('cancelConfirm').click()");assert.ok((await invoke(id,"list-saved")).result.total>40);
    await invoke(id,"clear-browser-data",{},true);assert.ok((await invoke(id,"list-saved")).result.total>40);
    await wait(async()=>Boolean((await database.storageGet(id,"browser.tabs.v2"))?.tabs?.some(tab=>tab.url)));views.close(id);await views.open(id);view=views.views.get(id);page=code=>view.webContents.executeJavaScript(code);await wait(()=>page("document.documentElement.dataset.roomReady==='true'&&!document.getElementById('restoreTabsButton').hidden"));assert.equal(roomBrowser.getState(id).tabs.some(tab=>tab.url),false);await page("document.getElementById('restoreTabsButton').click()");await wait(()=>page("document.getElementById('restoreTabsButton').hidden&&document.getElementById('stopWork').hidden"));assert.equal(roomBrowser.getState(id).tabs.filter(tab=>tab.url).length,2);
    // Repeated URLs and the selected blank tab are separate user tabs.
    await invoke(id,"new-tab",{input:base+"/page"});await invoke(id,"new-tab");
    await wait(async()=>(await database.storageGet(id,"browser.tabs.v2"))?.tabs?.length===4);
    views.close(id);await views.open(id);view=views.views.get(id);page=code=>view.webContents.executeJavaScript(code);await wait(()=>page("document.documentElement.dataset.roomReady==='true'&&!document.getElementById('restoreTabsButton').hidden"));
    await page("document.getElementById('restoreTabsButton').click()");await wait(()=>page("document.getElementById('restoreTabsButton').hidden&&document.getElementById('stopWork').hidden"));
    assert.equal(roomBrowser.getState(id).tabs.length,4);assert.equal(roomBrowser.getState(id).tabs.find(tab=>tab.id===roomBrowser.getState(id).activeTabId).url,"");
    await invoke(id,"open-page",{input:base+"/page"});guest=roomBrowser.rooms.get(id).tabs.get(roomBrowser.getState(id).activeTabId).view.webContents;await fs.mkdir(path.join(repository,"release/refined-examples"),{recursive:true});const nativeRecord=roomBrowser.rooms.get(id),nativeTab=nativeRecord.tabs.get(nativeRecord.activeTabId);assert.equal(nativeTab.parent,window,JSON.stringify({activeRoom:views.activeRoomId,hidden:nativeRecord.hidden,viewport:nativeRecord.viewport,bounds:nativeTab.view.getBounds(),owner:views.views.get(id)?.webContents.id}));
    await capture("browser-desktop",1400,view.webContents);await capture("browser-narrow",600,view.webContents);await capture("browser-library",600,view.webContents);
    report.browser={passed:true,realGuestJavaScript:true,noRoomBridgeInWebsites:true,isolatedTextExtraction:true,fullSnapshotPagingAndArtifact:true,longLinkNavigation:true,nativeFind:true,realDownloadAndCancellation:true,downloadPathsPrivate:true,readerOverlay:true,bookmarkEditConflict:true,historyNotDuplicatedOnReload:true,reopenClosedTab:true,cancellation:true,visibleLoadFailures:true,networkRevocation:true,searchPagingAndUndo:true,explicitClearConfirmation:true,lazySessionRestore:true,duplicateAndBlankTabRestore:true,responsive:true};
  }finally{networkState.roomNetworkEnabled=false;roomBrowser.handleNetworkPolicyChanged();server.closeAllConnections();await new Promise(resolve=>server.close(resolve));}
}
// Deterministic controller uses only the public room actions: it cannot set
// position, score, collected flags or physics state.
async function gamePlaythrough(id,info){
  await invoke(id,"set-settings",{difficulty:"easy",sound:false,motion:false,quality:"low"});await invoke(id,"restart-game",{},true);
  let state=await info();const deadline=Date.now()+120000;
  function route(from,to){
    const step=.5,minX=-state.arena.width/2+1,minZ=-state.arena.depth/2+1,nx=Math.floor((state.arena.width-2)/step)+1,nz=Math.floor((state.arena.depth-2)/step)+1;
    const point=key=>({x:minX+(key%nx)*step,z:minZ+Math.floor(key/nx)*step});
    const key=p=>Math.min(nz-1,Math.max(0,Math.round((p.z-minZ)/step)))*nx+Math.min(nx-1,Math.max(0,Math.round((p.x-minX)/step)));
    const free=k=>{const p=point(k);return state.obstacles.every(o=>Math.abs(p.x-o.x)>o.width/2+.75||Math.abs(p.z-o.z)>o.depth/2+.75);};
    const start=key(from),goal=key(to),parents=new Map([[start,null]]),queue=[start];let end=null;
    for(let i=0;i<queue.length;i++){const current=queue[i],p=point(current);if(Math.hypot(p.x-to.x,p.z-to.z)<.5){end=current;break;}const x=current%nx,z=Math.floor(current/nx);for(const [xx,zz] of [[x+1,z],[x-1,z],[x,z+1],[x,z-1]]){if(xx<0||xx>=nx||zz<0||zz>=nz)continue;const next=zz*nx+xx;if(!parents.has(next)&&free(next)){parents.set(next,current);queue.push(next);}}}
    assert.notEqual(end,null,`晶体${to.index}应能从当前区域到达`);const path=[];for(let cursor=end;cursor!==null;cursor=parents.get(cursor))path.push(point(cursor));path.reverse();
    return path.filter((p,i)=>i===0||i===path.length-1||(p.x-path[i-1].x)!==(path[i+1].x-p.x)||(p.z-path[i-1].z)!==(path[i+1].z-p.z));
  }
  while(state.status==="running"&&state.targets.some(t=>!t.collected)){
    const target=state.targets.filter(t=>!t.collected).sort((a,b)=>Math.hypot(a.x-state.current.position.x,a.z-state.current.position.z)-Math.hypot(b.x-state.current.position.x,b.z-state.current.position.z))[0];
    const waypoints=route(state.current.position,target).slice(1);waypoints.push(target);
    for(const waypoint of waypoints){for(let corrections=0;corrections<20;corrections++){
      assert.ok(Date.now()<deadline,"真实物理通关应在两分钟内完成");if(state.status!=="running"||state.targets[target.index].collected)break;
      const p=state.current.position,dx=waypoint.x-p.x,dz=waypoint.z-p.z;if(Math.abs(dx)<.22&&Math.abs(dz)<.22)break;
      const horizontal=Math.abs(dx)>Math.abs(dz),distance=horizontal?dx:dz,direction=horizontal?(distance>0?"right":"left"):(distance>0?"back":"forward");
      state=(await invoke(id,"move-player",{direction,durationMs:Math.max(100,Math.min(1200,Math.round(Math.abs(distance)/6.2*1000)))})).result;
    }if(state.status!=="running"||state.targets[target.index].collected)break;}
    state=await info();console.log("GAME_PLAYTHROUGH",state.current.collected.length,state.current.elapsed.toFixed(1));
    assert.ok(state.targets[target.index].collected,"应通过真实移动收集目标晶体");
  }
  await wait(async()=>(await info()).status==="won","通关成绩保存");state=await info();assert.equal(state.stats.wins,1);assert.equal(state.current.collected.length,state.targets.length);
}
async function gameRoom(){
  const id="cn.zhibian.example.offline-3d-collector";window.showInactive();await views.open(id);let view=views.views.get(id),page=code=>view.webContents.executeJavaScript(code);
  await wait(()=>page("document.documentElement.dataset.roomReady==='true'||Boolean(document.documentElement.dataset.roomError)"),"3D 初始化");
  assert.equal(await page("document.documentElement.dataset.roomError||''"),"");
  view.webContents.on("console-message",event=>{if(event.level==="error")console.error("GAME_RENDERER_ERROR",event.message);});
  const info=async()=>(await invoke(id,"get-game")).result;
  let state=await info();assert.equal(state.persistent,true);assert.equal(state.status,"ready");assert.equal(state.targets.length,8);
  await page("document.getElementById('start').click();document.getElementById('start').click()");
  await wait(async()=>(await info()).status==="running");await wait(()=>page("Number(document.documentElement.dataset.gameFrames)>0"),"真实3D绘制");
  assert.equal((await info()).stats.started,1);
  const x=(await info()).current.position.x;state=(await invoke(id,"move-player",{direction:"left",durationMs:400})).result;assert.ok(state.current.position.x<x-.3);
  // Exercise touch handlers without relying on OS pointer capture in headless QA.
  await wait(async()=>(await info()).current.position.y<.7);
  await page("(()=>{const b=document.querySelector('[data-code=Space]');b.setPointerCapture=undefined;b.dispatchEvent(new PointerEvent('pointerdown',{bubbles:true,cancelable:true}));})()");
  await wait(async()=>(await info()).current.position.y>1.1,"触屏跳跃");
  await page("document.querySelector('[data-code=Space]').dispatchEvent(new PointerEvent('pointerup',{bubbles:true}))");
  await invoke(id,"pause-game");let paused=await info(),position=paused.current.position,elapsed=paused.current.elapsed;
  await new Promise(resolve=>setTimeout(resolve,150));state=await info();assert.deepEqual(state.current.position,position);assert.equal(state.current.elapsed,elapsed);
  const frames=await page("document.documentElement.dataset.gameFrames");await new Promise(resolve=>setTimeout(resolve,120));assert.equal(await page("document.documentElement.dataset.gameFrames"),frames,"暂停后不应持续渲染空帧");
  await invoke(id,"start-game");await page("window.dispatchEvent(new Event('blur'))");await wait(async()=>(await info()).status==="paused");
  await page("document.getElementById('settingsFromOverlay').click()");await wait(()=>page("document.getElementById('settingsDialog').open"));
  await page("document.getElementById('sound').checked=false;document.getElementById('motion').checked=false;document.getElementById('quality').value='low';document.getElementById('difficulty').value='easy';document.getElementById('settingsForm').requestSubmit()");
  await wait(()=>page("document.getElementById('settingsStatus').textContent.includes('设置已保存')"));state=await info();assert.equal(state.settings.quality,"low");assert.equal(state.current.difficulty,"normal");
  await page("document.getElementById('closeSettings').click();document.getElementById('restart').click()");await wait(()=>page("document.getElementById('confirmDialog').open"));await page("document.getElementById('confirmCancel').click()");assert.equal((await info()).current.id,state.current.id);
  await page("document.getElementById('restart').click()");await wait(()=>page("document.getElementById('confirmDialog').open"));await page("document.getElementById('confirmAccept').click()");await wait(async()=>(await info()).stats.started===2);await invoke(id,"pause-game");
  state=await info();assert.equal(state.current.limit,180);assert.equal(state.stats.abandoned,1);
  const savedId=state.current.id;await page("document.documentElement.dataset.roomReady='reload'");view.webContents.reload();await wait(()=>page("document.documentElement.dataset.roomReady==='true'"));state=await info();assert.equal(state.status,"paused");assert.equal(state.current.id,savedId);assert.equal(state.settings.sound,false);assert.equal(state.stats.started,2);
  await invoke(id,"start-game");const moving=await actions.start("refinement",id,"move-player",{direction:"right",durationMs:2000});await new Promise(resolve=>setTimeout(resolve,180));await actions.cancel("refinement",moving.id);await invoke(id,"pause-game");await actions.wait("refinement",moving.id,1000);
  // The timeout fixture keeps real physics, renderer and completion handling;
  // only its saved clock starts just before the deadline.
  const saved=await database.storageGet(id,"crystal-game-v1");saved.current.elapsed=saved.current.limit-.025;await database.storageSet(id,"crystal-game-v1",saved);
  await page("document.documentElement.dataset.roomReady='reload'");view.webContents.reload();await wait(()=>page("document.documentElement.dataset.roomReady==='true'"));await invoke(id,"start-game");await wait(async()=>(await info()).status==="lost");state=await info();assert.equal(state.stats.losses,1);assert.equal(state.stats.wins,0);
  const exported=await invoke(id,"export-records");const text=Buffer.from((await blobs.read(id,exported.artifacts[0].id,{length:100000})).data).toString();const data=JSON.parse(text);assert.equal(data.stats.losses,1);assert.equal(data.recentRuns.length,2);
  // Pause must also win against a start whose initial disk write is pending.
  const originalSet=database.storageSet.bind(database);let releaseStart,pendingStart=false;
  database.storageSet=async(...args)=>{if(args[0]===id&&args[1]==="crystal-game-v1"&&args[2]?.current?.status==="running"&&!pendingStart){pendingStart=true;await new Promise(resolve=>releaseStart=resolve);}return originalSet(...args);};
  const beginning=await actions.start("refinement",id,"start-game",{});await wait(()=>pendingStart);
  const stopping=await actions.start("refinement",id,"pause-game",{});await new Promise(resolve=>setTimeout(resolve,80));releaseStart();
  assert.equal((await actions.wait("refinement",beginning.id,3000)).status,"completed");assert.equal((await actions.wait("refinement",stopping.id,3000)).status,"completed");database.storageSet=originalSet;assert.equal((await info()).status,"paused");
  canceledExport=true;await page("document.getElementById('settingsFromOverlay').click()");await wait(()=>page("document.getElementById('settingsDialog').open"));await page("document.getElementById('export').click()");await wait(()=>page("document.getElementById('settingsStatus').textContent.includes('已取消另存')"));canceledExport=false;
  const beforeClear=(await info()).stats.started;await page("document.getElementById('clearRecords').click();document.getElementById('confirmCancel').click()");assert.equal((await info()).stats.started,beforeClear);
  await page("document.getElementById('clearRecords').click();document.getElementById('confirmAccept').click()");await wait(async()=>(await info()).stats.started===1);assert.equal((await invoke(id,"list-runs")).result.runs.length,0);await page("document.getElementById('closeSettings').click()");
  if(process.argv.includes("--playthrough"))await gamePlaythrough(id,info);
  await capture("game3d-desktop",1400,view.webContents);await capture("game3d-narrow",600,view.webContents);await capture("game3d-settings",600,view.webContents);
  report.game3d={passed:true,realWebGLAndPhysics:true,uiDuplicateStartGuard:true,assistantMovement:true,pauseStopsTimeAndRendering:true,blurPause:true,settingsAndProgressReload:true,difficultyNextRunOnly:true,restartConfirmation:true,movementCancellation:true,pauseDuringPendingStart:true,touchJumpHandler:true,canceledSaveRetainsArtifact:true,clearRecordsConfirmation:true,realTimeoutHandling:true,historyAndArtifact:true,responsive:true,physicalWin:process.argv.includes("--playthrough")};window.hide();
}
async function run() {
  await fs.mkdir(root, { recursive: true }); store = await new RoomStore(path.join(root, "data")).init();
  for (const name of ["inventory", "meeting-actions", "audio-analysis", "ai-model-benchmark", "document-workbench", "ai-debate", "browser", "offline-3d-collector"]) await store.installPackage(path.join(repository, `resources/examples/${name}.room`), { source: "builtin" });
  database = await new RoomDatabaseService(store).init(); blobs = new RoomBlobService(store);
  window = new BrowserWindow({ show: false, width: 1400, height: 980, webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false, backgroundThrottling: false } }); await window.loadURL("about:blank");
  views = await new RoomViewManager(window, store, createRoomProtocolHandler({ roomStore: store, resourcesRoot: path.join(repository, "resources/room-modules") })).init();
  views.setViewport({ x: 0, y: 0, width: 1400, height: 940 });
  actions = await new RoomActionService({ roomStore: store, roomViews: views, blobService: blobs }).init(); ai = await new AiService(store.dataRoot).init();
  await ai.saveProfile({ name: "模拟模型", label: "模拟模型", baseUrl: "https://example.invalid/v1", model: "mock", apiKey: "synthetic-only", rememberKey: false });
  roomBrowser=new RoomBrowserService({mainWindow:window,roomStore:store,roomViews:views,networkService:{getPublicState:()=>({...networkState})},dialogApi:{showSaveDialog:async()=>({canceled:canceledDownload,filePath:path.join(root,"website-download.txt")})}});views.setBrowserService(roomBrowser);
  unregister = registerIpcHandlers({ roomBrowser, mainWindow: window, roomStore: store, roomViews: views, database, blobService: blobs, roomActions: actions, aiService: ai, examplePackages: [], networkService: { getPublicState: () => ({ ...networkState }) }, diagnostics: { record: async () => {} },
    dialogApi: { showOpenDialog: async () => ({ canceled: !pickerPath, filePaths: pickerPath ? [pickerPath] : [] }), showSaveDialog: async () => ({ canceled: canceledExport, filePath: path.join(root, "saved.csv") }) } });
  const only = process.argv.find(arg => arg.startsWith("--only="))?.slice(7), flows = { inventory, meeting, audio, benchmark, document: documentRoom, debate: debateRoom, browser: browserRoom, game3d: gameRoom };
  if (only && !Object.hasOwn(flows, only)) throw Error("未知的房间验证名称");
  for (const [name, flow] of Object.entries(flows)) if (!only || only === name) await flow();
  await fs.mkdir(path.join(repository, "release/refined-examples"), { recursive: true });
  await fs.writeFile(path.join(repository, `release/refined-examples/report${only ? "-" + only : ""}.json`), JSON.stringify({ testedAt: new Date().toISOString(), ...report }, null, 2));
  console.log("REFINED_EXAMPLES_SMOKE_OK", JSON.stringify(report));
}
async function cleanup() {
  await actions?.dispose(); unregister?.(); roomBrowser?.dispose(); await views?.dispose(); await database?.closeAll(); await blobs?.dispose(); if (window && !window.isDestroyed()) window.destroy();
  assert.equal(path.dirname(root), os.tmpdir()); assert.match(path.basename(root), /^roomillion-refinement-\d+$/);
  // Chromium may keep its profile database open until app.exit. The parent
  // runner removes any remaining temporary files after the child has exited.
  await fs.rm(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }).catch(error => { if (!["EBUSY", "EPERM", "ENOTEMPTY"].includes(error.code)) throw error; });
}
app.whenReady().then(run).then(async () => { await cleanup(); app.exit(0); }).catch(async error => { console.error("REFINED_EXAMPLES_SMOKE_FAILED", error.stack || error); try { await cleanup(); } catch (cleanupError) { console.error("清理验证数据失败", cleanupError.message); } app.exit(1); });
