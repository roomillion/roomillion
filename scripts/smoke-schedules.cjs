"use strict";
// Real Electron workbench UI, persistent scheduler, hidden room and SDK. Uses
// deterministic provider replies; never reads an actual user profile or key.
const { app, BrowserWindow, protocol } = require("electron");
const assert = require("node:assert/strict"), fs = require("node:fs/promises"), path = require("node:path"), os = require("node:os");
const { RoomStore } = require("../src/main/room-store.cjs");
const { RoomDatabaseService } = require("../src/main/database.cjs");
const { RoomBlobService } = require("../src/main/room-blob-service.cjs");
const { RoomViewManager } = require("../src/main/room-view-manager.cjs");
const { RoomActionService } = require("../src/main/room-action-service.cjs");
const { WorkbenchAssistantService } = require("../src/main/workbench-assistant-service.cjs");
const { RoomScheduleService } = require("../src/main/room-schedule-service.cjs");
const { AiService } = require("../src/main/ai-service.cjs");
const { createRoomProtocolHandler } = require("../src/main/room-protocol-handler.cjs");
const { registerIpcHandlers } = require("../src/main/ipc.cjs");
const { packDirectory } = require("../src/main/room-package.cjs");
const root = path.join(os.tmpdir(), `roomillion-schedules-${process.pid}`), repo = path.resolve(__dirname, ".."), roomId = "cn.zhibian.example.inventory";
app.setPath("userData", path.join(root, "profile")); app.disableHardwareAcceleration();
protocol.registerSchemesAsPrivileged([{ scheme: "room", privileges: { standard: true, secure: true, supportFetchAPI: true, stream: true } }]);
let window, views, database, blobs, actions, assistant, scheduler, unregister;
const wait = async predicate => { for (let i = 0; i < 400; i++) { if (await predicate()) return; await new Promise(resolve => setTimeout(resolve, 50)); } throw Error("定时任务界面检查超时"); };
async function run() {
  await fs.mkdir(root, { recursive: true });
  const source = path.join(root, "source"); await fs.cp(path.join(repo, "examples/inventory"), source, { recursive: true });
  const manifest = JSON.parse(await fs.readFile(path.join(source, "manifest.json"), "utf8")); manifest.permissions.schedules = ["manage"];
  await fs.writeFile(path.join(source, "manifest.json"), JSON.stringify(manifest));
  const packed = path.join(root, "test.room"); await packDirectory(source, packed);
  const store = await new RoomStore(path.join(root, "data")).init(); await store.installPackage(packed, { source: "builtin" });
  database = await new RoomDatabaseService(store).init(); blobs = new RoomBlobService(store);
  window = new BrowserWindow({ show: false, width: 1400, height: 940, titleBarStyle: "hidden", titleBarOverlay: true, webPreferences: { preload: path.join(repo, "src/preload/workbench-preload.cjs"), sandbox: true, contextIsolation: true, nodeIntegration: false, backgroundThrottling: false } });
  const errors = []; window.webContents.on("console-message", event => { if (event.level === "error") { errors.push(event.message); console.error("SCHEDULE_UI_ERROR", event.message); } });
  const handler = createRoomProtocolHandler({ roomStore: store, resourcesRoot: path.join(repo, "resources/room-modules") });
  views = await new RoomViewManager(window, store, handler).init();
  actions = await new RoomActionService({ roomStore: store, roomViews: views, blobService: blobs }).init();
  const ai = await new AiService(path.join(root, "ai")).init();
  assistant = await new WorkbenchAssistantService({ roomStore: store, actions, aiService: ai }).init();
  scheduler = await new RoomScheduleService({ roomStore: store, actions, assistant, aiService: ai, onChange: () => window.webContents.send("workbench:schedulesChanged", {}) }).init(); assistant.scheduler = scheduler;
  unregister = registerIpcHandlers({ mainWindow: window, roomStore: store, database, aiService: ai, roomViews: views, roomActions: actions, workbenchAssistant: assistant, scheduler, blobService: blobs, examplePackages: [], environment: { appVersion: "0.4.2", electron: process.versions.electron, node: process.versions.node, chrome: process.versions.chrome, platform: process.platform, arch: process.arch, git: "smoke" }, networkService: { getPublicState: () => ({ roomNetworkEnabled: false }) }, diagnostics: { record: async () => {} } });
  await window.loadFile(path.join(repo, "src/renderer/index.html"));
  const page = code => window.webContents.executeJavaScript(code);
  await wait(() => page("state.environment!==null")); await page("document.getElementById('schedulesButton').click()");
  await wait(() => page("document.getElementById('schedulesDialog').open && document.getElementById('scheduleNotice').textContent.includes('工作台需保持运行')"));
  await page(`document.getElementById('scheduleNew').click();document.getElementById('scheduleTitle').value='定时登记';document.getElementById('scheduleType').value='room';document.getElementById('scheduleType').dispatchEvent(new Event('change'));document.getElementById('scheduleRoom').value='${roomId}';document.getElementById('scheduleRoom').dispatchEvent(new Event('change'));document.getElementById('scheduleAction').value='add';document.getElementById('scheduleAction').dispatchEvent(new Event('change'));document.getElementById('scheduleInput').value=JSON.stringify({name:'定时铅笔',quantity:2});document.getElementById('scheduleForm').requestSubmit();`);
  await wait(async () => (await scheduler.list()).length === 1);
  await wait(() => page("[...document.querySelectorAll('#scheduleList button')].some(b=>b.textContent==='立即执行')"));
  let [job] = await scheduler.list(); assert.equal(job.target.actionId, "add");
  await page("[...document.querySelectorAll('#scheduleList button')].find(b=>b.textContent==='立即执行').click()");
  await wait(async () => { await scheduler.tick(); return (await scheduler.list())[0].history[0]?.status === "completed"; });
  assert.equal((await database.query(roomId, "SELECT quantity FROM inventory WHERE name=?", ["定时铅笔"]))[0].quantity, 2);
  // Exercise the actual room preload/IPC rather than constructing an owner ID in JS.
  const view = await views.ensureViewLoaded(roomId, store.getRoom(roomId));
  const roomContents = views.handlers?.get?.(roomId)?.webContents || [...actions.handlers.values()].find(item => item.sender && views.getRoomIdForSender(item.sender.id) === roomId)?.sender;
  assert.ok(roomContents);
  const own = await roomContents.executeJavaScript(`room.schedules.create({title:'房间自己的计划',enabled:false,rule:{kind:'interval',minutes:5},target:{type:'room',roomId:'${roomId}',actionId:'list',input:{}}})`);
  assert.equal(own.owner, `room:${roomId}`);
  assert.equal((await roomContents.executeJavaScript("room.schedules.list()")).length, 1);
  await assert.rejects(roomContents.executeJavaScript("room.schedules.create({title:'越界',rule:{kind:'interval',minutes:1},target:{type:'assistant',prompt:'bad'}})"), /房间不能/);
  await page("document.getElementById('scheduleRefresh').click()");
  await wait(() => page("document.querySelectorAll('#scheduleList .scheduleCard').length===2"));
  await page(`document.querySelector('[data-job-id="${own.id}"] details').open=true;document.getElementById('scheduleRefresh').click()`);
  await wait(() => page(`document.querySelector('[data-job-id="${own.id}"] details').open`));
  await page(`[...document.querySelectorAll('[data-job-id="${own.id}"] button')].find(b=>b.textContent==='修改').click();document.getElementById('scheduleTitle').value='只改名称，不重置间隔';document.getElementById('scheduleForm').requestSubmit();`);
  await wait(async () => (await scheduler.list()).find(j => j.id === own.id)?.title === "只改名称，不重置间隔");
  const edited = (await scheduler.list()).find(j => j.id === own.id);
  assert.equal(edited.rule.startAt, own.rule.startAt); assert.equal(edited.nextRunAt, own.nextRunAt);
  const precise = await scheduler.create("workbench", { title: "精确时间", enabled: false, rule: { kind: "once", at: "2030-01-02T03:04:42.123Z" }, target: own.target });
  await wait(() => page(`document.querySelector('[data-job-id="${precise.id}"]')!==null&&document.querySelector('#schedulesDialog').getAttribute('aria-busy')==='false'`));
  await page(`[...document.querySelectorAll('[data-job-id="${precise.id}"] button')].find(b=>b.textContent==='修改').click();document.getElementById('scheduleTitle').value='保留秒和毫秒';document.getElementById('scheduleForm').requestSubmit();`);
  await wait(async () => (await scheduler.list()).find(j => j.id === precise.id)?.title === "保留秒和毫秒");
  assert.equal((await scheduler.list()).find(j => j.id === precise.id).rule.at, precise.rule.at);
  await scheduler.remove("workbench", precise.id);
  for (const width of [1280, 800]) {
    window.setSize(width, 900);
    const overflow = await page("document.getElementById('schedulesDialog').scrollWidth>document.getElementById('schedulesDialog').clientWidth+2"); assert.equal(overflow, false);
  }
  await fs.mkdir(path.join(repo, "release/schedules-qa"), { recursive: true });
  await fs.writeFile(path.join(repo, "release/schedules-qa/desktop.png"), (await window.webContents.capturePage()).toPNG());
  await page("document.querySelector('#scheduleList details').open=true");
  await page("[...document.querySelectorAll('#scheduleList button')].find(b=>b.textContent==='查看结果')?.click()");
  await wait(() => page("document.getElementById('assistantDialog').open"));
  assert.deepEqual(errors, []); console.log("SCHEDULES_SMOKE_OK", JSON.stringify({ realUi: true, roomSdk: true, hiddenRoom: true, persistedWrite: true, isolation: true, resultViewer: true, unchangedScheduleKeepsTime: true, expandedHistorySurvivesRefresh: true }));
}
async function cleanup() { await scheduler?.dispose(); await assistant?.dispose(); await actions?.dispose(); unregister?.(); await views?.dispose(); await database?.closeAll(); await blobs?.dispose(); if (window && !window.isDestroyed()) window.destroy(); await fs.rm(root, { recursive: true, force: true }).catch(() => {}); }
app.whenReady().then(run).then(async () => { await cleanup(); app.exit(0); }).catch(async error => { console.error(error.stack || error); await cleanup(); app.exit(1); });
