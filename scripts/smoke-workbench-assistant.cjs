"use strict";
// Isolated real Electron rooms + real Pi loop, with deterministic provider replies.
const { app, BrowserWindow, protocol } = require("electron");
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const { RoomStore } = require("../src/main/room-store.cjs");
const { RoomDatabaseService } = require("../src/main/database.cjs");
const { RoomBlobService } = require("../src/main/room-blob-service.cjs");
const { RoomViewManager } = require("../src/main/room-view-manager.cjs");
const { RoomActionService } = require("../src/main/room-action-service.cjs");
const { WorkbenchAssistantService } = require("../src/main/workbench-assistant-service.cjs");
const { AiService } = require("../src/main/ai-service.cjs");
const { createRoomProtocolHandler } = require("../src/main/room-protocol-handler.cjs");
const { registerIpcHandlers } = require("../src/main/ipc.cjs");
const repository = path.resolve(__dirname, "..");
const realMode = process.argv.includes("--real-ai");
const root = path.join(os.tmpdir(), `roomillion-assistant-smoke-${process.pid}`);
app.setPath("userData", path.join(root, "profile"));
app.disableHardwareAcceleration(); app.commandLine.appendSwitch("disable-gpu");
protocol.registerSchemesAsPrivileged([{ scheme: "room", privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: false, stream: true } }]);
let views, assistant, actions, database, blobs, window, unregister;
const inventory = "cn.zhibian.example.inventory", documents = "cn.zhibian.example.document-workbench", meeting = "cn.zhibian.example.meeting-actions", debate = "cn.zhibian.example.ai-debate";
const sleep = milliseconds => new Promise(resolve => setTimeout(resolve, milliseconds));
async function waitFor(predicate, timeout = 15000) { const end = Date.now() + timeout; while (Date.now() < end) { if (await predicate()) return; await sleep(50); } throw new Error("Smoke 等待超时"); }
function answer(content, error) { return { role: "assistant", content, api: "openai-completions", provider: "smoke", model: "smoke", usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } }, stopReason: error ? "error" : content.some(part => part.type === "toolCall") ? "toolUse" : "stop", ...(error ? { errorMessage: error } : {}), timestamp: Date.now() }; }
async function smoke() {
  const store = await new RoomStore(path.join(root, "data")).init();
  for (const name of ["inventory", "document-workbench", "meeting-actions", "ai-debate"]) await store.installPackage(path.join(repository, "resources/examples", `${name}.room`), { source: "builtin" });
  database = await new RoomDatabaseService(store).init(); blobs = new RoomBlobService(store);
  window = new BrowserWindow({ show: false, width: 1400, height: 940, titleBarStyle: "hidden", titleBarOverlay: true, webPreferences: { preload: path.join(repository, "src/preload/workbench-preload.cjs"), sandbox: true, contextIsolation: true, nodeIntegration: false, backgroundThrottling: false } });
  const errors = []; window.webContents.on("console-message", event => { if (event.level === "error") errors.push(event.message); });
  const protocolHandler = createRoomProtocolHandler({ roomStore: store, resourcesRoot: path.join(repository, "resources/room-modules") });
  views = await new RoomViewManager(window, store, protocolHandler).init();
  const emit = payload => window.webContents.send("workbench:assistantEvent", payload);
  actions = await new RoomActionService({ roomStore: store, roomViews: views, blobService: blobs, onEvent: emit }).init();
  const ai = await new AiService(store.dataRoot).init();
  const { AssistantMessageEventStream } = await import("@earendil-works/pi-ai/utils/event-stream");
  let broken = false, polls = 0, debateProfiles = [];
  if (realMode) {
    if (!process.env.MIMO_API_KEY) throw new Error("需要 MIMO_API_KEY 环境变量");
    await ai.saveProfile({ providerId: "xiaomi-token-plan-cn", model: "mimo-v2.6-flash", apiKey: process.env.MIMO_API_KEY, rememberKey: false });
  }
  if (!realMode) ai.createAgentRuntime = async () => ({ model: { id: "smoke", provider: "smoke", api: "openai-completions", maxTokens: 8000 }, streamFn: (_model, context) => {
    const users = context.messages.filter(message => message.role === "user"); const turn = users.length;
    const last = context.messages.at(-1); const stream = new AssistantMessageEventStream(); let result;
    const call = (name, input, suffix = "0") => answer([{ type: "toolCall", name, id: `t${turn}-${suffix}`, arguments: input }]);
    const payload = last.role === "toolResult" ? JSON.parse(last.content[0].text) : null;
    if (String(users.at(-1)?.content).startsWith("辩论测试")) {
      if (last.role === "user") result = call("find_rooms", { query: "辩论" });
      else if (last.toolName === "find_rooms") result = call("inspect_room_actions", { roomId: debate }, "inspect");
      else if (last.toolName === "inspect_room_actions") result = call("call_room_action", { roomId: debate, actionId: "list-models", input: {} }, "models");
      else if (["queued", "running"].includes(payload?.status)) result = call("get_room_task", { taskId: payload.id, waitMs: 1000 }, `wait-${++polls}`);
      else if (payload?.actionId === "list-models") result = call("call_room_action", { roomId: debate, actionId: "run-debate", input: { topic: "城市是否应该鼓励骑行", positiveProfileId: debateProfiles[0].id, negativeProfileId: debateProfiles[1].id, judgeProfileId: debateProfiles[2].id, maxTurns: 2, speechLength: 200 } }, "run");
      else { assert.equal(payload.status, "completed"); assert.equal(payload.result.status, "finished"); assert.equal(payload.artifacts.length, 1); result = answer([{ type: "text", text: "辩论和评审已经完成，记录可在执行结果中保存。" }]); }
    } else if (last.role === "user") {
      if (turn === 1) result = call("call_room_action", { roomId: inventory, actionId: "add", input: { name: "铅笔", quantity: 5, note: "助手登记" } });
      else if (turn === 2) result = call("call_room_action", { roomId: inventory, actionId: "set-quantity", input: { id: 1, quantity: 8 } });
      else if (turn === 3) result = call("call_room_action", { roomId: inventory, actionId: "export", input: { format: "markdown" } });
      else if (turn === 4) result = call("call_room_action", { roomId: inventory, actionId: "remove", input: { id: 1 } });
      else result = call("get_room_task", { taskId: actions.list(assistant.list()[0].id).find(task => task.actionId === "remove").id });
    } else if (["queued", "running"].includes(payload?.status)) {
      result = call("get_room_task", { taskId: payload.id, waitMs: 1000 }, `wait-${++polls}`);
    } else if (turn === 3 && ["call_room_action", "get_room_task"].includes(last.toolName) && payload.actionId === "export") {
      if (!broken) { broken = true; result = answer([], "Stream ended without finish_reason"); }
      else result = call("transfer_room_file", { targetRoomId: documents, taskId: payload.id, artifactId: payload.artifacts[0].id }, "1");
    } else if (turn === 3 && last.toolName === "transfer_room_file") result = call("call_room_action", { roomId: documents, actionId: "convert-markdown", input: { artifactId: payload.artifactId, format: "pdf", name: "物资清单" } }, "2");
    else result = answer([{ type: "text", text: payload?.status === "confirmation" ? "请在执行记录中确认删除。" : "已完成，结果保存在执行记录中。" }]);
    stream.push(result.stopReason === "error" ? { type: "error", reason: "error", error: result } : { type: "done", reason: result.stopReason, message: result }); stream.end(result); return stream;
  } });
  assistant = await new WorkbenchAssistantService({ roomStore: store, aiService: ai, actions, onEvent: emit }).init();
  const outputPath = path.join(root, "saved.pdf");
  unregister = registerIpcHandlers({ mainWindow: window, roomStore: store, database, aiService: ai, blobService: blobs, roomViews: views, roomActions: actions, workbenchAssistant: assistant, examplePackages: [], environment: { appVersion: "0.4.1", electron: process.versions.electron, node: process.versions.node, platform: process.platform, arch: process.arch, git: "smoke" }, networkService: { getPublicState: () => ({ roomNetworkEnabled: false }) }, diagnostics: { record: async () => {} }, dialogApi: { showSaveDialog: async () => ({ canceled: false, filePath: outputPath }) } });
  await window.loadFile(path.join(repository, "src/renderer/index.html"));
  await waitFor(() => window.webContents.executeJavaScript("state.environment !== null && state.environment !== undefined"));
  await window.webContents.executeJavaScript("document.getElementById('assistantButton').click()");
  await waitFor(() => window.webContents.executeJavaScript("document.getElementById('assistantDialog').open"));
  const sessionId = assistant.list()[0].id;
  async function turn(text) {
    await waitFor(() => window.webContents.executeJavaScript("!document.getElementById('assistantSend').disabled"));
    await window.webContents.executeJavaScript(`document.getElementById('assistantPrompt').value=${JSON.stringify(text)};document.getElementById('assistantForm').requestSubmit();`);
    try { await waitFor(() => assistant.require(sessionId).status === "working" || assistant.require(sessionId).messages.filter(message => message.role === "user").length > turn.count); } catch(error) { console.error("UI_STATE", await window.webContents.executeJavaScript("JSON.stringify({status:document.getElementById('assistantStatus').textContent,disabled:document.getElementById('assistantSend').disabled,open:document.getElementById('assistantDialog').open,prompt:document.getElementById('assistantPrompt').value})")); throw error; }
    await waitFor(() => !assistant.runs.has(sessionId), realMode ? 180000 : 30000); turn.count++;
    assert.equal(assistant.get(sessionId).status, "idle", assistant.get(sessionId).error);
  }
  turn.count = 0;
  if (realMode) {
    const started = Date.now();
    await turn("请直接用已安装的物资台账登记一条物资：名称‘助手真实测试铅笔’，数量 5，备注‘隔离测试’。完成后核实记录。不需要创建或修改房间程序。");
    assert.equal((await database.query(inventory, "SELECT quantity FROM inventory WHERE name = ?", ["助手真实测试铅笔"]))[0].quantity, 5);
    await turn("把刚才登记的‘助手真实测试铅笔’数量改为 8，再把当前物资清单生成 Markdown 文件，交给已安装的文档浏览与转换房间转成 PDF。请完成并核实文件；文件留在执行记录中，不需要弹出系统保存窗口。");
    assert.equal((await database.query(inventory, "SELECT quantity FROM inventory WHERE name = ?", ["助手真实测试铅笔"]))[0].quantity, 8);
    assert.equal((await database.query(inventory, "SELECT count(*) AS n FROM inventory"))[0].n, 1);
    const converted = actions.list(sessionId).find(task => task.actionId === "convert-markdown" && task.status === "completed");
    assert.ok(converted, "实际模型应调用文档房间完成 PDF 转换");
    const header = await blobs.read(documents, converted.artifacts[0].id, { length: 5 }); assert.equal(Buffer.from(header.data).toString(), "%PDF-");
    const messages = assistant.require(sessionId).messages;
    const report = { passed: true, model: "mimo-v2.6-flash", turns: 2, tasks: actions.list(sessionId).length, requests: messages.filter(message => message.role === "assistant").length, totalTokens: messages.reduce((sum, message) => sum + (Number(message.usage?.totalTokens) || 0), 0), milliseconds: Date.now() - started, realPdf: true };
    await fs.writeFile(path.join(repository, "release/assistant-real-ai-smoke.json"), JSON.stringify(report, null, 2));
    console.log("WORKBENCH_ASSISTANT_REAL_AI_OK", JSON.stringify(report)); return;
  }
  await turn("登记 5 支铅笔");
  assert.equal((await database.query(inventory, "SELECT quantity FROM inventory"))[0].quantity, 5);
  await turn("把刚才的数量改为 8");
  assert.equal((await database.query(inventory, "SELECT quantity FROM inventory"))[0].quantity, 8);
  const nativeView = views.views.get(inventory);
  await nativeView.webContents.executeJavaScript("document.getElementById('itemForm').elements.name.value='橡皮';document.getElementById('itemForm').elements.quantity.value='2';document.getElementById('itemForm').requestSubmit()");
  await waitFor(async () => (await database.query(inventory, "SELECT count(*) AS n FROM inventory"))[0].n === 2);
  nativeView.webContents.reload();
  await waitFor(() => actions.handlers.get(inventory)?.ids.has("export"));
  await turn("把清单交给文档房间，生成 PDF");
  assert.equal(actions.list(sessionId).filter(task => task.actionId === "export").length, 1);
  const converted = actions.list(sessionId).find(task => task.actionId === "convert-markdown");
  assert.equal(converted.status, "completed", converted.error); assert.ok(converted.artifacts[0].size > 1000);
  const pdf = await blobs.read(documents, converted.artifacts[0].id, { length: 5 }); assert.equal(Buffer.from(pdf.data).toString(), "%PDF-");
  const exported = await window.webContents.executeJavaScript(`window.workbench.assistant.saveArtifact(${JSON.stringify(sessionId)},${JSON.stringify(converted.id)},${JSON.stringify(converted.artifacts[0].id)})`);
  assert.equal(exported.name, "saved.pdf"); assert.equal((await fs.readFile(outputPath)).subarray(0, 5).toString(), "%PDF-");
  await turn("删除刚才登记的铅笔");
  const deletion = actions.list(sessionId).find(task => task.actionId === "remove"); assert.equal(deletion.status, "confirmation");
  assert.equal((await database.query(inventory, "SELECT count(*) AS n FROM inventory"))[0].n, 2);
  await window.webContents.executeJavaScript("[...document.querySelectorAll('#assistantTasks button')].find(button=>button.textContent==='确认执行').click()");
  await waitFor(() => actions.get(sessionId, deletion.id).status === "completed");
  await turn("我确认了，查看结果"); assert.equal((await database.query(inventory, "SELECT count(*) AS n FROM inventory"))[0].n, 1);
  const meetingTask = await actions.start(sessionId, meeting, "add", { title: "验收助手", owner: "小明", dueDate: "2026-10-20", priority: "中" });
  assert.equal((await actions.wait(sessionId, meetingTask.id)).status, "completed");
  const updated = await actions.start(sessionId, meeting, "set-status", { id: 1, status: "done" }); assert.equal((await actions.wait(sessionId, updated.id)).status, "completed");
  const meetingFile = await actions.start(sessionId, meeting, "export", { format: "markdown" }); assert.equal((await actions.wait(sessionId, meetingFile.id)).status, "completed");
  // A room cannot use the trusted assistant APIs or register undeclared functionality.
  assert.match(await nativeView.webContents.executeJavaScript("room.actions.register('undeclared',()=>({})).then(()=> 'bad').catch(error=>error.message)"), /声明/);
  // A malformed action registration must not poison previously valid handlers.
  assert.equal((await actions.start(sessionId, inventory, "list", {}, "post-invalid")).roomId, inventory);
  await waitFor(() => [...actions.tasks.values()].filter(task => task.sessionId === sessionId).every(task => !["queued", "running"].includes(task.status)));
  const geometry = await window.webContents.executeJavaScript(`(() => { const dialog=document.getElementById('assistantDialog'),messages=document.getElementById('assistantMessages');return {overflow:dialog.scrollWidth-dialog.clientWidth,scroll:messages.scrollHeight>messages.clientHeight,buttons:document.querySelectorAll('#assistantTasks button').length};})()`);
  assert.ok(geometry.overflow <= 2); assert.ok(geometry.buttons > 3);
  await waitFor(() => window.webContents.executeJavaScript("!document.getElementById('assistantSend').disabled && document.querySelectorAll('#assistantMessages .assistantMessage.user').length === 5"));
  await sleep(150);
  // The same real Pi tool loop discovers a room, chooses three distinct profiles,
  // waits for the debate and receives an actual downloadable Markdown artifact.
  for (const label of ["正方测试", "反方测试", "裁判测试"]) debateProfiles.push(await ai.saveProfile({ name: label, label, baseUrl: "https://example.invalid/v1", model: label, apiKey: "synthetic-only", rememberKey: false }));
  let replies = [], generated = [];
  ai.complete = async ({ profileId, prompt, signal }) => {
    generated.push({ profileId, prompt }); const next = replies.shift(); assert.ok(next, "不应出现未预期的模型调用");
    if (next.hold) await new Promise((resolve, reject) => { const cancel = () => reject(new Error("模拟请求已取消")); if (signal.aborted) cancel(); else signal.addEventListener("abort", cancel, { once: true }); });
    if (next.error) throw new Error(next.error);
    return { text: next.text, model: debateProfiles.find(profile => profile.id === profileId).model };
  };
  replies = [{ text: "正方赞成骑行" }, { text: "反方指出道路条件差异" }, { text: "【获胜方】平局，双方各有充分理由。" }];
  await turn("辩论测试：设置三个不同模型，运行并生成记录");
  const debateTask = actions.list(sessionId).find(task => task.actionId === "run-debate"); assert.equal(debateTask.status, "completed", debateTask.error);
  assert.deepEqual(generated.map(call => call.profileId), debateProfiles.map(profile => profile.id));
  const markdown = Buffer.from((await blobs.read(debate, debateTask.artifacts[0].id, { length: 30000 })).data).toString();
  assert.match(markdown, /城市是否应该鼓励骑行/); assert.match(markdown, /正方赞成骑行/); assert.match(markdown, /反方指出道路条件差异/); assert.match(markdown, /【获胜方】平局/); assert.match(markdown, /裁判测试/); assert.doesNotMatch(markdown, /synthetic-only/);
  await window.webContents.executeJavaScript(`window.workbench.assistant.saveArtifact(${JSON.stringify(sessionId)},${JSON.stringify(debateTask.id)},${JSON.stringify(debateTask.artifacts[0].id)})`); assert.equal(await fs.readFile(outputPath, "utf8"), markdown);
  const debateView = views.views.get(debate).webContents;
  const page = code => debateView.executeJavaScript(code);
  async function invoke(actionId, input = {}, expected = "completed") { const task = await actions.start(sessionId, debate, actionId, input); const result = await actions.wait(sessionId, task.id, 10000); assert.equal(result.status, expected, result.error); return result; }
  const config = { topic: "学校是否应该增加户外课程", positiveProfileId: debateProfiles[0].id, negativeProfileId: debateProfiles[1].id, judgeProfileId: debateProfiles[2].id, maxTurns: 2, speechLength: 200 };
  await invoke("configure", { ...config, positiveProfileId: "missing-model" }, "uncertain");
  assert.equal((await database.query(debate, "SELECT count(*) AS n FROM debates"))[0].n, 1);
  await assert.rejects(actions.start(sessionId, debate, "run-debate", { ...config, maxTurns: 3 }), /允许的选项/);
  await invoke("configure", config);
  const oldExport = await invoke("export", { debateId: 1 }); assert.equal(oldExport.result.topic, "城市是否应该鼓励骑行"); assert.equal(generated.length, 3);
  // A middle failure and renderer reload preserve completed speeches and models.
  replies = [{ text: "已保存的正方观点" }, { error: "模拟反方故障" }];
  await invoke("run-debate", {}, "uncertain");
  assert.equal((await invoke("get-debate")).result.debate.turnCount, 1);
  await page(`document.getElementById('positiveModel').value=${JSON.stringify(debateProfiles[1].id)};document.getElementById('positiveModel').dispatchEvent(new Event('change'));document.getElementById('exportButton').click()`);
  await waitFor(async () => (await fs.readFile(outputPath, "utf8")).includes("已保存的正方观点"));
  assert.match(await fs.readFile(outputPath, "utf8"), /正方：正方测试/);
  await page("delete document.documentElement.dataset.roomReady"); debateView.reload(); await waitFor(() => page("document.documentElement.dataset.roomReady==='true'"));
  replies = [{ text: "恢复的反方观点" }, { text: "恢复后的裁判结论" }]; const resumed = await invoke("resume-debate", { debateId: 2 }); assert.equal(resumed.result.debateId, 2);
  const restored = (await invoke("get-debate", { debateId: 2 })).result.debate; assert.equal(restored.status, "finished"); assert.equal(restored.messages.filter(message => message.role === "positive").length, 1); assert.equal(restored.messages.filter(message => message.role === "negative").length, 1);
  const before = generated.length; await invoke("resume-debate", { debateId: 2 }); assert.equal(generated.length, before, "已完成的辩论不再调用 AI");
  replies = [{ text: "评审重试正方" }, { text: "评审重试反方" }, { error: "模拟裁判故障" }]; await invoke("run-debate", config, "uncertain");
  replies = [{ text: "只重试裁判" }]; const judgeStart = generated.length; await invoke("resume-debate", { debateId: 3 }); assert.equal(generated.length, judgeStart + 1); assert.equal(generated.at(-1).profileId, debateProfiles[2].id);
  // Cancellation aborts the current room-scoped AI request, then resumes the
  // same database record. UI controls cannot start a conflicting second loop.
  replies = [{ hold: true }]; const cancellation = await actions.start(sessionId, debate, "run-debate", config); await waitFor(() => page("activeRequestId!==null"));
  assert.equal(await page("document.getElementById('resetButton').disabled&&document.getElementById('positiveModel').disabled"), true);
  await actions.cancel(sessionId, cancellation.id); await waitFor(() => page("execution===null&&assistantContext===null"));
  assert.equal((await invoke("get-debate", { debateId: 4 })).result.debate.status, "paused");
  replies = [{ text: "停止后正方" }, { text: "停止后反方" }, { text: "停止后裁判" }]; await invoke("resume-debate", { debateId: 4 });
  const records = await database.query(debate, "SELECT count(*) AS n FROM debates"); assert.equal(records[0].n, 4);
  // Manual human/AI mode and its export still use the same business functions.
  replies = [{ text: "人工辩论中的反方" }, { text: "人工辩论中的裁判" }];
  await page("resetDebate();document.getElementById('topicInput').value='人工与AI共同辩论';document.getElementById('positiveType').value='human';document.getElementById('positiveType').dispatchEvent(new Event('change'));document.getElementById('startButton').click()");
  await waitFor(() => page("state.status==='waiting'&&execution===null"));
  await page("document.getElementById('humanMessage').value='我的人工正方观点';document.getElementById('submitHumanButton').click()"); await waitFor(() => page("state.status==='finished'&&execution===null"));
  const human = (await invoke("get-debate", { debateId: 5 })).result.debate; assert.equal(human.messages.filter(message => message.role === "human-positive").length, 1);
  assert.equal(replies.length, 0); assert.deepEqual(errors, []);
  const screenshotArg = process.argv.find(arg => arg.startsWith("--screenshot="));
  if (screenshotArg) { const image = await window.webContents.capturePage(); await fs.writeFile(screenshotArg.slice(13), image.toPNG()); }
  assert.deepEqual(errors, []);
  console.log("WORKBENCH_ASSISTANT_SMOKE_OK", JSON.stringify({ turns: 6, tasks: actions.list(sessionId).length, streamRetry: broken, realPdf: true, permissionIsolation: true, debate: { threeModels: true, markdownSaved: true, resumeAfterReload: true, judgeRetry: true, cancellation: true, manualHuman: true } }));
}
app.whenReady().then(smoke).then(async () => { await assistant?.dispose(); await actions?.dispose(); unregister?.(); await views?.dispose(); await database?.closeAll(); await blobs?.dispose(); if (window && !window.isDestroyed()) window.destroy(); await fs.rm(root, { recursive: true, force: true }).catch(() => {}); app.exit(0); }).catch(error => { let message = String(error.stack || error); if (process.env.MIMO_API_KEY) message = message.replaceAll(process.env.MIMO_API_KEY, "[密钥已隐藏]"); console.error(message); app.exit(1); });
