"use strict";

const assert = require("node:assert/strict");
const fsp = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const { GitService } = require("../src/main/git-service.cjs");
const { RoomStore } = require("../src/main/room-store.cjs");
const { readProjectFile } = require("../src/main/project-source.cjs");
const { RoomAgentService: ProductionRoomAgentService, compactAgentContext, evaluateCustomRoomContract } = require("../src/main/room-agent-service.cjs");
// Unit tests isolate Electron; the real subprocess validator has separate smoke coverage.
const runtimeStub = async () => ({
  passed: true,
  kind: "unit-test-stub",
  checks: [
    { id: "startup", passed: true },
    { id: "reload", passed: true },
    { id: "interactions", passed: true, tested: ["测试按钮"], skipped: [] }
  ]
});
class RoomAgentService extends ProductionRoomAgentService {
  constructor(options) { super({ runtimeValidator: runtimeStub, installedProgramValidator: runtimeStub, ...options }); }
}
const { getTestGitToolchain } = require("../test-support/bundled-git.cjs");

test("session persistence retries temporary Windows rename locks without losing the last save", async t => {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), "roomillion-persist-lock-"));
  t.after(() => fsp.rm(root, { recursive: true, force: true }));
  const service = { persistQueues: new Map(), sessionPath: () => path.join(root, "session.json") };
  await fsp.writeFile(service.sessionPath(), JSON.stringify({ id: "test", message: "old" }));
  const rename = fsp.rename;
  let attempts = 0;
  t.mock.method(fsp, "rename", async (...args) => {
    attempts += 1;
    if (attempts < 3) throw Object.assign(new Error("locked"), { code: "EPERM" });
    return rename(...args);
  });
  await ProductionRoomAgentService.prototype.persist.call(service, { id: "test", message: "new" });
  assert.equal(attempts, 3);
  assert.equal(JSON.parse(await fsp.readFile(service.sessionPath(), "utf8")).message, "new");
  t.mock.method(fsp, "rename", async () => { throw Object.assign(new Error("disk error"), { code: "EIO" }); });
  await assert.rejects(ProductionRoomAgentService.prototype.persist.call(service, { id: "test", message: "lost" }), /disk error/);
  assert.equal(JSON.parse(await fsp.readFile(service.sessionPath(), "utf8")).message, "new");
  assert.deepEqual(await fsp.readdir(root), ["session.json"]);
  t.mock.restoreAll();
});

test("multi-file room contract finds interaction logic in imported JavaScript modules", () => {
  const spec = {
    files: {
      html: '<main><textarea id="source"></textarea><button id="translate">翻译</button><output id="result"></output></main>',
      javascript: 'import { start } from "./views/translate.js"; start();',
      "views/translate.js": 'export function start() { const button = document.getElementById("translate"); button.addEventListener("click", async () => { document.getElementById("result").textContent = (await window.room.ai.generate(document.getElementById("source").value)).text; }); }',
      "room-tests.json": JSON.stringify({ version: 1, mocks: { ai: [{ text: "Hello" }] }, scenarios: [{ name: "翻译", actions: [{ type: "input", selector: "#source", value: "你好" }, { type: "click", selector: "#translate" }, { type: "assertText", selector: "#result", value: "Hello" }] }] })
    },
    capabilities: { aiRoles: ["general"], files: [], browser: [] },
    hostModules: []
  };
  const result = evaluateCustomRoomContract(spec, "用大模型翻译左侧文本并在右侧显示", { passed: true });
  assert.equal(result.passed, true);
  assert.equal(result.checks.find((check) => check.id === "meaningful-logic").passed, true);
  const withoutBusinessTest = evaluateCustomRoomContract({ ...spec, files: { ...spec.files, "room-tests.json": undefined } }, "用大模型翻译左侧文本并在右侧显示", { passed: true });
  assert.equal(withoutBusinessTest.checks.find((check) => check.id === "declared-business-scenarios").passed, false);
  const delayedEntry = evaluateCustomRoomContract({ ...spec, files: { ...spec.files, javascript: 'import { start } from "./views/translate.js"; document.addEventListener("DOMContentLoaded", start);' } }, "用大模型翻译左侧文本并在右侧显示", { passed: true });
  assert.equal(delayedEntry.checks.find((check) => check.id === "entry-init-timing").passed, false);
  const guardedEntry = evaluateCustomRoomContract({ ...spec, files: { ...spec.files, javascript: 'import { start } from "./views/translate.js"; if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", start); else start();' } }, "用大模型翻译左侧文本并在右侧显示", { passed: true });
  assert.equal(guardedEntry.checks.find((check) => check.id === "entry-init-timing").passed, true);
});

test("turn-based games need input but no animation loop, and storage guidance does not turn them into browsers", () => {
  const spec = {
    files: {
      html: '<main><h1>离线推箱子</h1><div id="board">玩家 箱子 目标</div><button id="reset">重新开始</button></main>',
      javascript: 'const board = document.getElementById("board"); document.addEventListener("keydown", (event) => { if (event.key === "ArrowUp") board.textContent = "玩家向上移动"; }); document.getElementById("reset").addEventListener("click", () => { board.textContent = "重新开始"; });'
    },
    capabilities: { aiRoles: [], files: [], browser: [] },
    hostModules: []
  };
  const turnBased = evaluateCustomRoomContract(spec, "创建一个离线推箱子游戏。使用 room.storage，浏览器 localStorage 不随数据迁移。", { passed: true });
  assert.equal(turnBased.passed, true, turnBased.issues.join("；"));
  assert.equal(turnBased.checks.find((check) => check.id === "game-loop-or-input").passed, true);
  assert.equal(turnBased.checks.some((check) => check.id === "controlled-browser-capability"), false);
  const browser = evaluateCustomRoomContract(spec, "创建一个浏览器房间，支持网页导航", { passed: true });
  assert.equal(browser.checks.find((check) => check.id === "controlled-browser-capability").passed, false);
  const realtime = evaluateCustomRoomContract(spec, "创建一个实时台球游戏", { passed: true });
  assert.equal(realtime.checks.find((check) => check.id === "game-loop-or-input").passed, false);
});

test("creation plan supplies acceptance criteria when the model omits the optional field", async t => {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), "roomillion-optional-acceptance-"));
  t.after(() => fsp.rm(root, { recursive: true, force: true }));
  const roomStore = await new RoomStore(root).init();
  const service = await new RoomAgentService({ roomStore, aiService: { getPublicProfile: () => ({ id: "test", model: "test", hasSessionKey: true }) } }).init();
  t.after(() => service.dispose());
  const session = service.requireSession((await service.createSession()).id);
  session.workflow = { phase: "clarifying", answered: true };
  const pi = await import("@earendil-works/pi-ai");
  const propose = service.createTools(session, { pi }).find(tool => tool.name === "propose_room_plan");
  assert.equal(propose.parameters.required.includes("acceptance"), false);
  await propose.execute("plan", { summary: "个人使用的双向翻译工具", features: "输入文本后自动识别方向并通过 AI 翻译", usesAi: true }, new AbortController().signal);
  assert.equal(session.workflow.phase, "review");
  assert.match(session.workflow.plan.acceptance, /关键按钮可用/);
});

test("room development Agent exposes workbench-gated web research tools", async t => {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), "roomillion-agent-web-tools-"));
  t.after(() => fsp.rm(root, { recursive: true, force: true }));
  const roomStore = await new RoomStore(root).init();
  const calls = [];
  const agentWebService = {
    getStatus: () => ({ available: true }),
    search: async (query, options) => { calls.push(["search", query, options]); return { query, results: [{ title: "文档", url: "https://example.com", snippet: "摘要" }] }; },
    read: async (url, options) => { calls.push(["read", url, options]); return { url, text: "正文", truncated: false }; }
  };
  const service = await new RoomAgentService({
    roomStore,
    agentWebService,
    aiService: { getPublicProfile: () => ({ id: "test", model: "test", hasSessionKey: true }) }
  }).init();
  t.after(() => service.dispose());
  const session = service.requireSession((await service.createSession()).id);
  const pi = await import("@earendil-works/pi-ai");
  const tools = service.createTools(session, { pi });
  const search = tools.find((tool) => tool.name === "web_search");
  const read = tools.find((tool) => tool.name === "read_web_page");
  assert.ok(search);
  assert.ok(read);
  await search.execute("search", { query: "Roomillion", limit: 3 }, new AbortController().signal);
  await read.execute("read", { url: "https://example.com", maxChars: 5000 }, new AbortController().signal);
  assert.deepEqual(calls, [
    ["search", "Roomillion", { limit: 3 }],
    ["read", "https://example.com", { maxChars: 5000, renderJavaScript: undefined }]
  ]);
});

test("a real clarification run keeps web tools in the Pi Agent tool list", async t => {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), "roomillion-agent-web-run-"));
  t.after(() => fsp.rm(root, { recursive: true, force: true }));
  const roomStore = await new RoomStore(root).init();
  const pi = await import("@earendil-works/pi-ai");
  let visibleTools = [];
  class CapturingToolsAgent extends FakeAgent {
    constructor(options) {
      super(options);
      visibleTools = options.initialState.tools.map((tool) => tool.name);
    }
    async prompt(prompt) {
      this.state.messages.push(
        { role: "user", content: prompt, timestamp: Date.now() },
        { role: "assistant", content: [{ type: "text", text: "已检查网页工具。" }], stopReason: "stop", usage: { input: 1, output: 1, totalTokens: 2 }, timestamp: Date.now() }
      );
    }
  }
  const aiService = {
    getPublicProfile: () => ({ id: "test", providerId: "test", name: "测试", model: "test", hasSessionKey: true }),
    getModelCapabilities: async () => ({ model: "test", input: ["text"], supportsImages: false, supportsReasoning: false }),
    createAgentRuntime: async () => ({ pi, model: { id: "test", maxTokens: 16000 }, streamFn: () => { throw new Error("不应调用模型流"); } })
  };
  const service = await new RoomAgentService({
    roomStore,
    aiService,
    agentWebService: { getStatus: () => ({ available: true }), search: async () => ({}), read: async () => ({}) },
    agentModuleLoader: async () => ({ Agent: CapturingToolsAgent })
  }).init();
  t.after(() => service.dispose());
  const session = await service.createSession();
  await service.send(session.id, "打开这个网站并说明用法：https://example.com");
  await service.waitForIdle(session.id);
  assert.ok(visibleTools.includes("web_search"));
  assert.ok(visibleTools.includes("read_web_page"));
});

test("project migration requires assessment, explicit mode and approval; original source and notices survive", async t => {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), "zhibian-project-migration-"));
  t.after(() => fsp.rm(root, { recursive: true, force: true }));
  const sourceRoot = path.join(root, "source");
  await fsp.mkdir(sourceRoot);
  const original = "<main><h1>Original game</h1></main>";
  await fsp.writeFile(path.join(sourceRoot, "index.html"), original);
  await fsp.writeFile(path.join(sourceRoot, "LICENSE"), "Original project copyright and permission");
  const store = await new RoomStore(path.join(root, "data")).init();
  const options = { roomStore: store, aiService: { getPublicProfile: () => ({ id: "test", model: "test", hasSessionKey: true }) } };
  const service = await new RoomAgentService(options).init();
  t.after(() => service.dispose());
  const session = service.requireSession((await service.createSession()).id);
  const imported = await service.importSourceProject(session.id, sourceRoot);
  assert.equal(imported.sourceProject.files.length, 2);
  assert.equal(JSON.stringify(imported).includes(original), false);
  await assert.rejects(service.importSourceProject(session.id, sourceRoot), /新建房间对话/);
  const pi = await import("@earendil-works/pi-ai");
  const tools = service.createTools(session, { pi });
  const invoke = (name, args) => tools.find(tool => tool.name === name).execute("test", args, new AbortController().signal);
  const plan = { summary: "测试迁移方案：保留原来的游戏交互。", features: "保留核心玩法并适配房间运行环境。", acceptance: "打开房间后主要操作可用且测试通过。", usesAi: false };
  session.workflow.answered = true;
  await assert.rejects(invoke("propose_room_plan", plan), /评估/);
  const assessment = { recommendation: "unsupported", ...Object.fromEntries(["summary", "evidence", "preserved", "changes", "dependencies", "risks", "acceptance"].map(key => [key, "测试评估说明：需检查原项目差异。 "])) };
  await assert.rejects(invoke("assess_project_migration", assessment), /读取项目/);
  await invoke("inspect_source_project", {});
  await invoke("read_source_project_file", { path: "index.html" });
  await invoke("assess_project_migration", assessment);
  await assert.rejects(invoke("propose_room_plan", { ...plan, migrationMode: "adapt" }), /难以迁移/);
  await invoke("assess_project_migration", { ...assessment, recommendation: "refactor" });
  await assert.rejects(invoke("propose_room_plan", { ...plan, migrationMode: "adapt" }), /需要重构/);
  await invoke("propose_room_plan", { ...plan, migrationMode: "refactor" });
  await assert.rejects(saveCustomDraft(tools, freeBilliardsSpec()), /用户确认/);
  service.run = async () => {};
  await service.send(session.id, { approvePlanId: session.workflow.plan.id });
  assert.equal(tools.some((tool) => ["build_room", "build_3d_room", "draft_custom_room"].includes(tool.name)), false);
  await saveCustomDraft(tools, freeBilliardsSpec());
  await invoke("test_custom_room", {});
  await invoke("install_custom_room", {});
  assert.ok(session.roomId);
  assert.equal(await fsp.readFile(path.join(sourceRoot, "index.html"), "utf8"), original);
  const provenancePath = await store.resolveProgramFile(session.roomId, "project-migration.json");
  const provenance = JSON.parse(await fsp.readFile(provenancePath, "utf8"));
  assert.equal(provenance.mode, "refactor");
  assert.equal(provenance.notices[0].content, "Original project copyright and permission");
  // A later non-migration editor must not discard the collected notices.
  const { createCustomRoom } = require("../src/main/custom-room.cjs");
  await createCustomRoom({ spec: freeBilliardsSpec(), roomStore: store, roomId: session.roomId, version: "1.0.1" });
  assert.deepEqual(JSON.parse(await fsp.readFile(await store.resolveProgramFile(session.roomId, "project-migration.json"), "utf8")), provenance);
  const restored = await new RoomAgentService(options).init();
  t.after(() => restored.dispose());
  assert.equal(restored.getSession(session.id).sourceProject.id, imported.sourceProject.id);
  assert.equal((await readProjectFile(restored.requireSession(session.id).sourceProject, "index.html")).content, original);
});

test("split drafts survive restart and implementation feedback invalidates tests without losing approval", async t => {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), "zhibian-draft-test-"));
  t.after(() => fsp.rm(root, { recursive: true, force: true }));
  const store = await new RoomStore(root).init();
  const profile = { id: "test", name: "Test", model: "test", hasSessionKey: true };
  const options = { roomStore: store, aiService: { getPublicProfile: () => profile }, gitService: {} };
  const service = await new RoomAgentService(options).init();
  const session = service.requireSession((await service.createSession()).id);
  session.workflow = { phase: "implementing", plan: { id: "plan" }, approvedPlanId: "plan" };
  const pi = await import("@earendil-works/pi-ai");
  const tools = service.createTools(session, { pi });
  const invoke = (name, params) => tools.find(tool => tool.name === name).execute("test", params, new AbortController().signal);
  const spec = freeBilliardsSpec();
  await invoke("begin_custom_room", spec);
  let revision = 1;
  for (const [file, content] of Object.entries(spec.files)) await invoke("write_custom_room_file", { file, content, expectedRevision: revision++ });
  await invoke("test_custom_room", {});
  assert.equal(session.customDraft.tested, true);
  const restored = await new RoomAgentService(options).init();
  const restoredSession = restored.requireSession(session.id);
  assert.equal(restoredSession.customWorkspace.files.javascript, spec.files.javascript);
  assert.equal(restoredSession.workflow.phase, "review");
  restored.run = async () => {};
  await restored.send(session.id, "把标题改短一点，其他不改");
  assert.equal(restoredSession.customDraft.tested, false);
  assert.equal(restoredSession.customWorkspace.files.javascript, spec.files.javascript);
  assert.equal(restoredSession.workflow.approvedPlanId, "plan");
  assert.equal(restoredSession.workflow.phase, "implementing");
  await service.dispose(); await restored.dispose();
});

test("room modification can inspect and page through only the installed program copy during clarification", async t => {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), "zhibian-current-room-read-"));
  t.after(() => fsp.rm(root, { recursive: true, force: true }));
  const store = await new RoomStore(root).init();
  const { createCustomRoom } = require("../src/main/custom-room.cjs");
  const built = await createCustomRoom({ spec: freeBilliardsSpec(), roomStore: store });
  const service = await new RoomAgentService({ roomStore: store, aiService: { getPublicProfile: () => ({ id: "test", model: "test", hasSessionKey: true }) } }).init();
  t.after(() => service.dispose());
  const session = service.requireSession((await service.createSession({ roomId: built.room.id })).id);
  const pi = await import("@earendil-works/pi-ai");
  const tools = service.createTools(session, { pi });
  const inspect = tools.find((tool) => tool.name === "inspect_current_room");
  const read = tools.find((tool) => tool.name === "read_current_room_file");
  assert.ok(inspect && read);
  const firstIndexPage = JSON.parse((await inspect.execute("inspect", { pageSize: 2 }, new AbortController().signal)).content[0].text);
  assert.equal(firstIndexPage.files.length, 2);
  assert.equal(firstIndexPage.complete, false);
  assert.equal(firstIndexPage.nextCursor, 2);
  const remainingIndex = JSON.parse((await inspect.execute("inspect-next", { cursor: firstIndexPage.nextCursor, pageSize: 50 }, new AbortController().signal)).content[0].text);
  const indexedPaths = [...firstIndexPage.files, ...remainingIndex.files].map((file) => file.path);
  assert.ok(indexedPaths.includes("app/app.js"));
  assert.equal(remainingIndex.complete, true);
  const page = JSON.parse((await read.execute("read", { path: "app/app.js", offset: 0 }, new AbortController().signal)).content[0].text);
  assert.match(page.content, /THREE\.Scene/);
  await inspect.execute("inspect-again", { pageSize: 1 }, new AbortController().signal);
  assert.ok(session.currentRoomInspection.readFiles.includes("app/app.js"));
  assert.equal(JSON.stringify(page).includes(store.getDataRoot(built.room.id)), false);
  await assert.rejects(() => read.execute("bad", { path: "../../data/room.sqlite" }, new AbortController().signal), /没有该程序文件/);
  session.workflow = { phase: "clarifying", answered: true };
  await assert.rejects(
    () => tools.find((tool) => tool.name === "propose_room_plan").execute("plan", testPlan, new AbortController().signal),
    /无需重新提交实施方案/
  );
  assert.equal(session.workflow.phase, "clarifying");
});

test("room program inspection includes multi-file modules and update drops obsolete grants safely", async t => {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), "zhibian-multifile-permissions-"));
  t.after(() => fsp.rm(root, { recursive: true, force: true }));
  const store = await new RoomStore(root).init();
  const { createCustomRoom } = require("../src/main/custom-room.cjs");
  const original = freeBilliardsSpec();
  original.capabilities.files = ["pick", "export"];
  const built = await createCustomRoom({ spec: original, roomStore: store });
  const extraPath = await store.resolveProgramFile(built.room.id, "app/store.js");
  await fsp.writeFile(extraPath, "export const marker = 'multi-file';\n", "utf8");
  const service = await new RoomAgentService({ roomStore: store, aiService: { getPublicProfile: () => ({ id: "test", model: "test", hasSessionKey: true }) } }).init();
  t.after(() => service.dispose());
  const session = service.requireSession((await service.createSession({ roomId: built.room.id })).id);
  session.workflow = { phase: "implementing", answered: true, plan: { ...testPlan, id: "plan" }, approvedPlanId: "plan" };
  const pi = await import("@earendil-works/pi-ai");
  const tools = service.createTools(session, { pi });
  const inspected = JSON.parse((await tools.find((tool) => tool.name === "inspect_current_room").execute("inspect", {}, new AbortController().signal)).content[0].text);
  assert.ok(inspected.files.some((file) => file.path === "app/store.js"));
  const source = JSON.parse((await tools.find((tool) => tool.name === "read_current_room_file").execute("read", { path: "app/store.js" }, new AbortController().signal)).content[0].text);
  assert.match(source.content, /multi-file/);
  const updated = freeBilliardsSpec();
  updated.capabilities.files = ["pick"];
  await saveCustomDraft(tools, updated);
  await tools.find((tool) => tool.name === "test_custom_room").execute("test", {}, new AbortController().signal);
  await tools.find((tool) => tool.name === "install_custom_room").execute("install", {}, new AbortController().signal);
  assert.deepEqual(store.getRoom(built.room.id).grantedPermissions.files, ["pick"]);
});

test("installed multi-file rooms can be patched, tested in a temporary copy and upgraded in place", async t => {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), "zhibian-program-patch-"));
  t.after(() => fsp.rm(root, { recursive: true, force: true }));
  const store = await new RoomStore(root).init();
  const { createCustomRoom } = require("../src/main/custom-room.cjs");
  const original = freeBilliardsSpec();
  original.capabilities.files = ["pick"];
  const built = await createCustomRoom({ spec: original, roomStore: store });
  const validationRoots = [];
  const service = await new RoomAgentService({
    roomStore: store,
    aiService: { getPublicProfile: () => ({ id: "test", model: "test", hasSessionKey: true }) },
    installedProgramValidator: async ({ programRoot }) => {
      validationRoots.push(programRoot);
      assert.match(await fsp.readFile(path.join(programRoot, "app", "app.js"), "utf8"), validationRoots.length === 1 ? /speed=\.12/ : /speed=\.16/);
      return { passed: true, kind: "unit-test-program" };
    }
  }).init();
  t.after(() => service.dispose());
  const session = service.requireSession((await service.createSession({ roomId: built.room.id })).id);
  session.workflow = { phase: "implementing", mode: "maintenance", answered: true };
  session.status = "working";
  const pi = await import("@earendil-works/pi-ai");
  const tools = service.createTools(session, { pi });
  const invoke = (name, params = {}) => tools.find((tool) => tool.name === name).execute(name, params, new AbortController().signal);
  await invoke("read_custom_room", { file: "javascript" });
  assert.match(session.customWorkspace.files.javascript, /speed=\.08/);
  await invoke("inspect_current_room");
  await invoke("read_current_room_file", { path: "app/app.js" });
  await invoke("patch_current_room_file", { path: "app/app.js", find: "speed=.08", replacement: "speed=.12", expectedRevision: 1 });
  assert.doesNotMatch(await fsp.readFile(await store.resolveProgramFile(built.room.id, "app/app.js"), "utf8"), /speed=\.12/);
  const workingCopy = JSON.parse((await invoke("read_current_room_file", { path: "app/app.js" })).content[0].text);
  assert.match(workingCopy.content, /speed=\.12/);
  assert.equal(workingCopy.source, "patch-draft");
  assert.equal(workingCopy.patchRevision, 2);
  await invoke("test_current_room_patch");
  assert.equal(validationRoots.length, 1);
  await invoke("install_current_room_patch");
  assert.equal(store.getRoom(built.room.id).version, "1.0.1");
  assert.match(await fsp.readFile(await store.resolveProgramFile(built.room.id, "app/app.js"), "utf8"), /speed=\.12/);
  assert.deepEqual(store.getRoom(built.room.id).grantedPermissions.files, ["pick"]);
  assert.equal(session.programPatch, null);
  assert.equal(session.customWorkspace, null);
  const freshDraft = JSON.parse((await invoke("read_custom_room", { file: "javascript" })).content[0].text);
  assert.match(freshDraft.content, /speed=\.12/);
  assert.doesNotMatch(freshDraft.content, /speed=\.08/);
  const installedCopy = JSON.parse((await invoke("read_current_room_file", { path: "app/app.js" })).content[0].text);
  assert.equal(installedCopy.source, "installed");
  assert.equal(installedCopy.patchRevision, null);
  assert.equal(session.workflow.phase, "implementing");
  await invoke("inspect_current_room");
  await invoke("read_current_room_file", { path: "app/app.js" });
  await invoke("patch_current_room_file", { path: "app/app.js", find: "speed=.12", replacement: "speed=.16", expectedRevision: 1 });
  await invoke("test_current_room_patch");
  await invoke("install_current_room_patch");
  assert.equal(store.getRoom(built.room.id).version, "1.0.2");
  assert.match(await fsp.readFile(await store.resolveProgramFile(built.room.id, "app/app.js"), "utf8"), /speed=\.16/);
  await invoke("inspect_current_room");
  await invoke("read_current_room_file", { path: "app/index.html" });
  await invoke("patch_current_room_file", { path: "app/index.html", find: "</h1>", replacement: '</h1><button id="csv-dedupe">去重</button>', expectedRevision: 1 });
  const patchedHtml = await invoke("read_current_room_file", { path: "app/index.html" });
  assert.match(JSON.parse(patchedHtml.content[0].text).content, /csv-dedupe/);
  await assert.rejects(invoke("patch_current_room_file", { path: "app/index.html", find: "./bootstrap.mjs", replacement: "./other.mjs", expectedRevision: 2 }), /宿主/);
});

test("installed permission patches preserve identity and require grants for new capabilities", async t => {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), "roomillion-permission-patch-"));
  t.after(() => fsp.rm(root, { recursive: true, force: true }));
  const store = await new RoomStore(root).init();
  const { createCustomRoom } = require("../src/main/custom-room.cjs");
  const spec = freeBilliardsSpec();
  spec.capabilities.files = ["pick"];
  const built = await createCustomRoom({ spec, roomStore: store });
  const service = await new RoomAgentService({ roomStore: store,
    aiService: { getPublicProfile: () => ({ id: "test", model: "test", hasSessionKey: true }) },
    installedProgramValidator: async () => ({ passed: true })
  }).init();
  t.after(() => service.dispose());
  const session = service.requireSession((await service.createSession({ roomId: built.room.id })).id);
  session.workflow = { phase: "implementing", mode: "maintenance", answered: true };
  const tools = service.createTools(session, { pi: await import("@earendil-works/pi-ai") });
  session.status = "working";
  const invoke = (name, params = {}) => tools.find(tool => tool.name === name).execute(name, params, new AbortController().signal);
  const read = async () => JSON.parse((await invoke("read_current_room_file", { path: "manifest.json" })).content[0].text);
  const initial = await read();
  const manifest = JSON.parse(initial.content);
  const patch = replacement => invoke("patch_current_room_file", { path: "manifest.json", find: initial.content, replacement: JSON.stringify(replacement), expectedRevision: 1 });
  await assert.rejects(patch({ ...manifest, id: "local.changed.identity" }), /身份/);
  await assert.rejects(patch({ ...manifest, entry: "app/other.html" }), /身份/);
  await assert.rejects(patch({ ...manifest, permissions: { ...manifest.permissions, files: ["arbitraryDisk"] } }), /不支持的文件权限/);
  assert.equal(session.programPatch, null);
  await patch({ ...manifest, permissions: { ...manifest.permissions, files: ["pick", "pickMany", "export"] } });
  assert.deepEqual(store.getRoom(built.room.id).permissions.files, ["pick"]);
  await assert.rejects(invoke("install_current_room_patch"), /最新测试/);
  await invoke("test_current_room_patch");
  const installed = JSON.parse((await invoke("install_current_room_patch")).content[0].text);
  assert.deepEqual(installed.pendingPermissionKeys.sort(), ["files.export", "files.pickMany"]);
  assert.match(installed.instruction, /房间设置/);
  assert.deepEqual(store.getRoom(built.room.id).grantedPermissions.files, ["pick"]);
  assert.equal(store.getRoom(built.room.id).id, built.room.id);
  const next = await read();
  const revoked = JSON.parse(next.content);
  revoked.permissions.files = [];
  await invoke("patch_current_room_file", { path: "manifest.json", find: next.content, replacement: JSON.stringify(revoked), expectedRevision: 1 });
  await invoke("test_current_room_patch");
  await invoke("install_current_room_patch");
  assert.equal(store.hasPermission(built.room.id, "files", "pick"), false);
  assert.equal(store.hasPermission(built.room.id, "files", "pickMany"), false);
});

test("Agent context compaction removes thinking but preserves valid recent source calls", () => {
  const huge = "x".repeat(30000);
  const compacted = compactAgentContext([
    { role: "user", content: "旧需求", timestamp: 1 },
    { role: "assistant", content: [{ type: "thinking", thinking: huge, thinkingSignature: huge }, { type: "text", text: "已了解" }], timestamp: 2 },
    { role: "user", content: "开始实施", timestamp: 3 },
    { role: "assistant", content: [{ type: "thinking", thinking: huge, thinkingSignature: huge }, { type: "toolCall", id: "write", name: "write_custom_room_file", arguments: { file: "javascript", content: huge } }], timestamp: 4 },
    { role: "toolResult", toolCallId: "write", toolName: "write_custom_room_file", content: [{ type: "text", text: "saved" }] },
    { role: "assistant", content: [{ type: "text", text: "继续测试" }], timestamp: 5 }
  ]);
  const serialized = JSON.stringify(compacted);
  assert.ok(serialized.length < 40000);
  assert.doesNotMatch(serialized, /thinkingSignature/);
  assert.equal(compacted.find(message => message.role === "assistant" && message.content.some(block => block.id === "write")).content.find(block => block.id === "write").arguments.content, huge);
  assert.match(serialized, /saved/);
  assert.doesNotMatch(serialized, /contentOmitted|contentCharacters/);
  assert.doesNotMatch(serialized, /内容已由 Harness 保存/);
});

test("Agent context compaction preserves the Pi system prompt and tool declarations", async () => {
  const pi = await import("@earendil-works/pi-ai");
  const tools = [{ name: "inspect_room_capabilities", description: "读取房间能力", parameters: { type: "object", properties: {} } }];
  const original = pi.createInitialSystemMessage("你是房间开发 Agent", tools);
  const compacted = compactAgentContext([
    original,
    { role: "user", content: "创建俄罗斯方块房间", timestamp: 1 }
  ]);
  assert.equal(compacted[0].role, "system");
  assert.equal(pi.getCurrentSystemPrompt(compacted), "你是房间开发 Agent");
  assert.deepEqual(pi.getCurrentTools(compacted).map(tool => tool.name), ["inspect_room_capabilities"]);
  assert.deepEqual(compactAgentContext(compacted), compacted);
});

test("resumed room run refreshes the current workflow prompt in its saved Pi transcript", async t => {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), "roomillion-resumed-prompt-"));
  t.after(() => fsp.rm(root, { recursive: true, force: true }));
  const roomStore = await new RoomStore(root).init();
  const pi = await import("@earendil-works/pi-ai");
  let captured;
  class CapturingAgent {
    constructor(options) { captured = options.initialState; this.state = { messages: options.initialState.messages }; }
    subscribe() { return () => {}; }
    async prompt() {}
    clearAllQueues() {}
    abort() {}
  }
  const service = await new RoomAgentService({
    roomStore,
    aiService: {
      getPublicProfile: () => ({ id: "test", name: "测试", model: "test", hasSessionKey: true }),
      createAgentRuntime: async () => ({ pi, model: { id: "test", maxTokens: 8000 }, streamFn: () => {} })
    },
    agentModuleLoader: async () => ({ Agent: CapturingAgent })
  }).init();
  t.after(() => service.dispose());
  const session = service.requireSession((await service.createSession()).id);
  session.workflow = { phase: "implementing", mode: "creation", plan: { id: "plan" }, approvedPlanId: "plan" };
  session.agentMessages = [
    { role: "system", content: "旧的需求沟通提示", toolsAdded: [{ name: "inspect_room_capabilities", parameters: { type: "object" } }], timestamp: 0 },
    { role: "user", content: "先前的需求", timestamp: 1 }
  ];
  await service.run(session, "继续实施");
  assert.equal(captured.messages[0].role, "system");
  assert.equal(captured.messages[0].content, captured.systemPrompt);
  assert.match(captured.systemPrompt, /当前工作流.*implementing/);
  assert.match(captured.systemPrompt, /room_builder_skill/);
  assert.equal(captured.messages[0].toolsAdded[0].name, "inspect_room_capabilities");
});

test("write summaries preserve pending calls and paired reads while migrating legacy omissions", () => {
  const history = [
    { role: "user", content: "继续", timestamp: 1 },
    { role: "assistant", stopReason: "toolUse", content: [
      { type: "toolCall", id: "legacy", name: "write_custom_room_file", arguments: { file: "modules/data.js", contentOmitted: true, contentCharacters: 9000 } },
      { type: "toolCall", id: "read", name: "read_custom_room", arguments: { file: "javascript" } }
    ] },
    { role: "toolResult", toolCallId: "legacy", toolName: "write_custom_room_file", isError: true, content: [{ type: "text", text: "revision conflict" }] },
    { role: "toolResult", toolCallId: "read", toolName: "read_custom_room", content: [{ type: "text", text: "current source" }] },
    { role: "assistant", stopReason: "toolUse", content: [{ type: "toolCall", id: "pending", name: "patch_current_room_file", arguments: { path: "app/app.js", find: "before", replacement: "x".repeat(2000), expectedRevision: 2 } }] }
  ];
  const original = JSON.stringify(history);
  const compacted = compactAgentContext(history);
  assert.equal(JSON.stringify(history), original);
  const calls = compacted.filter(m => m.role === "assistant").flatMap(m => m.content).filter(b => b.type === "toolCall");
  assert.deepEqual(calls.map(b => b.id), ["read", "pending"]);
  assert.equal(calls[1].arguments.replacement.length, 2000);
  assert.deepEqual(compacted.filter(m => m.role === "toolResult").map(m => m.toolCallId), ["read"]);
  assert.match(JSON.stringify(compacted), /失败.*revision conflict/);
  assert.doesNotMatch(JSON.stringify(compacted), /contentOmitted|contentCharacters/);
  assert.deepEqual(compactAgentContext(compacted), compacted);
});

test("Agent context keeps recent file evidence when the user resumes after an error", async () => {
  const compacted = compactAgentContext([
    { role: "user", content: "很早以前的需求", timestamp: 1 },
    { role: "assistant", content: [{ type: "toolCall", id: "stale-read", name: "read_current_room_file", arguments: { path: "old.js" } }], timestamp: 2 },
    { role: "toolResult", toolCallId: "stale-read", toolName: "read_current_room_file", content: [{ type: "text", text: "STALE_FILE_EVIDENCE" }], timestamp: 3 },
    { role: "user", content: "确认方案", timestamp: 4 },
    { role: "assistant", content: [{ type: "text", text: "开始实施" }], timestamp: 5 },
    { role: "user", content: "创建房间", timestamp: 6 },
    { role: "assistant", content: [{ type: "toolCall", id: "recent-read", name: "read_current_room_file", arguments: { path: "app/app.js" } }], stopReason: "toolUse", timestamp: 7 },
    { role: "toolResult", toolCallId: "recent-read", toolName: "read_current_room_file", content: [{ type: "text", text: "const PRESERVED_ACROSS_RESUME = true;" }], timestamp: 8 },
    { role: "assistant", content: [{ type: "text", text: "网关临时失败" }], stopReason: "error", timestamp: 9 },
    { role: "user", content: "继续", timestamp: 10 }
  ]);
  const serialized = JSON.stringify(compacted);
  assert.match(serialized, /PRESERVED_ACROSS_RESUME/);
  assert.match(serialized, /recent-read/);
  assert.match(serialized, /继续/);
  assert.doesNotMatch(serialized, /STALE_FILE_EVIDENCE/);
  for (const message of compacted.filter((item) => item.role === "assistant")) {
    assert.equal(Number.isFinite(message.usage?.totalTokens), true);
  }
  // pi-agent-core 1.10.0 不再导出 estimateContextTokens；压缩结果必须仍可被
  // 工作台内置的长度回退估算（contextEstimate 的 JSON 长度路径）用于统计。
  assert.equal(Number.isFinite(Math.ceil(JSON.stringify(compacted).length / 2.8)), true);
});

test("maintenance context preserves Pi assistant content blocks across old turns", () => {
  const history = [
    { role: "user", content: "最初创建翻译房间", timestamp: 1 },
    { role: "assistant", content: [{ type: "text", text: "翻译房间已安装" }], timestamp: 2 },
    { role: "user", content: "增加历史记录", timestamp: 3 },
    { role: "assistant", content: [{ type: "text", text: "历史记录已添加" }], timestamp: 4 },
    { role: "user", content: "点击翻译显示 401", timestamp: 5 },
    { role: "assistant", content: [{ type: "text", text: "我会检查模型选择" }], timestamp: 6 },
    { role: "user", content: "继续修复", timestamp: 7 }
  ];
  const compacted = compactAgentContext(history);
  assert.ok(compacted.some(message => message.role === "assistant" && message.content[0]?.text === "翻译房间已安装"));
  for (const message of compacted.filter(item => item.role === "assistant")) {
    assert.ok(Array.isArray(message.content));
    assert.doesNotThrow(() => message.content.flatMap(block => [block]));
  }
});

test("slash commands expose harness status, switch models and persist semantic compaction", async t => {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), "zhibian-agent-commands-"));
  t.after(() => fsp.rm(root, { recursive: true, force: true }));
  const store = await new RoomStore(root).init();
  const profiles = [
    { id: "first", label: "主模型", name: "Provider A", model: "model-a", hasSessionKey: true },
    { id: "second", label: "审查模型", name: "Provider B", model: "model-b", hasSessionKey: true }
  ];
  const aiService = {
    getPublicProfile: (id = "first") => profiles.find((item) => item.id === id) || null,
    listPublicProfiles: () => profiles,
    getModelCapabilities: async () => ({ contextWindow: 128000 }),
    complete: async () => ({ text: "目标\n保留当前修改。\n约束\n不联网。\n已确认决定\n按方案实施。\n进度与证据\n已读取入口。\n问题与风险\n尚未测试。\n下一步\n完成修改并测试。", usage: { input: 20, output: 10, totalTokens: 30 } })
  };
  const service = await new RoomAgentService({ roomStore: store, aiService }).init();
  t.after(() => service.dispose());
  const session = service.requireSession((await service.createSession({ profileId: "first" })).id);
  session.agentMessages = [{ role: "user", content: "旧任务", timestamp: 1 }, { role: "assistant", content: [{ type: "text", text: "已读取入口" }], stopReason: "stop", timestamp: 2 }];
  assert.match((await service.send(session.id, "/help")).session.messages.at(-1).content, /\/compact/);
  assert.match((await service.send(session.id, "/models")).session.messages.at(-1).content, /model-b/);
  await service.send(session.id, "/model second");
  assert.equal(service.getSession(session.id).profileId, "second");
  assert.match((await service.send(session.id, "/context")).session.messages.at(-1).content, /tokens/);
  const tuned = await service.send(session.id, "/runtime thinking=high retries=3");
  assert.deepEqual(tuned.session.runtimeOptions, { thinkingLevel: "high", maxRetries: 3 });
  const compacted = await service.send(session.id, "/compact");
  assert.equal(compacted.session.context.hasSummary, true);
  assert.equal(compacted.session.context.compaction.count, 1);
  assert.match(service.requireSession(session.id).contextSummary, /下一步/);
});

test("continue after clarification accepts recommended answers without becoming a new requirement", async t => {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), "zhibian-agent-defaults-"));
  t.after(() => fsp.rm(root, { recursive: true, force: true }));
  const store = await new RoomStore(root).init();
  const profile = { id: "test", name: "Test", model: "test", hasSessionKey: true };
  const service = await new RoomAgentService({ roomStore: store, aiService: { getPublicProfile: () => profile } }).init();
  t.after(() => service.dispose());
  const session = service.requireSession((await service.createSession()).id);
  session.latestUserGoal = "修复文本分段并增加预览";
  session.messages.push({ id: "u1", role: "user", content: session.latestUserGoal, attachments: [], status: "sent", createdAt: new Date().toISOString() });
  session.workflow = { phase: "clarifying", questions: [{ id: "q1" }], askedAtMessage: 1 };
  let received = "";
  service.run = async (_session, prompt) => { received = prompt; };
  await service.send(session.id, "继续");
  assert.match(received, /接受.*推荐答案/);
  assert.equal(session.latestUserGoal, "修复文本分段并增加预览");
  assert.equal(session.workflow.answered, true);
});

test("implementation can delegate multiple read-only reviews to child Pi agents", async t => {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), "zhibian-subagent-"));
  t.after(() => fsp.rm(root, { recursive: true, force: true }));
  const store = await new RoomStore(root).init();
  const profile = { id: "test", name: "Test", model: "test", hasSessionKey: true };
  let childTools = [];
  let childUsageWasNormalized = false;
  class ChildAgent {
    constructor(options) { this.options = options; this.listeners = []; this.state = { messages: [] }; childTools = options.initialState.tools.map((tool) => tool.name); }
    subscribe(listener) { this.listeners.push(listener); }
    async prompt(task) {
      const readDraft = this.options.initialState.tools.find(tool => tool.name === "read_custom_room");
      const source = JSON.parse((await readDraft.execute("draft", { file: "javascript" })).content[0].text);
      assert.match(source.content, /reviewEvidence/);
      const search = this.options.initialState.tools.find(tool => tool.name === "search_custom_room");
      const found = JSON.parse((await search.execute("search", { query: "reviewEvidence" })).content[0].text);
      assert.equal(found.results[0].file, "javascript");
      const intermediate = { role: "assistant", content: [{ type: "toolCall", id: "inspect", name: "inspect_current_room", arguments: {} }], stopReason: "toolUse", timestamp: Date.now() };
      for (const listener of this.listeners) await listener({ type: "message_end", message: intermediate });
      childUsageWasNormalized = intermediate.usage?.totalTokens === 0;
      this.state.messages.push({ role: "user", content: task }, intermediate, { role: "assistant", content: [{ type: "text", text: "结论：修改点可行。证据：入口已核对。风险：需回归。建议：先局部修复再测试。" }] });
    }
    abort() {}
  }
  const service = await new RoomAgentService({ roomStore: store, aiService: { getPublicProfile: () => profile } }).init();
  t.after(() => service.dispose());
  const session = service.requireSession((await service.createSession()).id);
  session.workflow = { phase: "implementing", plan: { id: "plan" }, approvedPlanId: "plan" };
  session.customWorkspace = require("../src/main/room-draft-workspace.cjs").createWorkspace({ name: "待审查草稿", description: "只读审查测试", hostModules: [], capabilities: {} });
  session.customWorkspace.files.javascript = "const reviewEvidence = 1;";
  const pi = await import("@earendil-works/pi-ai");
  const runtime = { pi, model: { id: "test" }, streamFn: () => {}, agentModule: { Agent: ChildAgent }, harnessState: { subagentCount: 0 } };
  const tool = service.createTools(session, runtime).find((item) => item.name === "delegate_room_task");
  const invoke = () => tool.execute("delegate", { role: "代码审查", task: "检查当前实现可能遗漏的回归场景并给出证据" }, new AbortController().signal);
  assert.match((await invoke()).content[0].text, /修改点可行/);
  assert.deepEqual(childTools.sort(), ["inspect_current_room", "inspect_room_capabilities", "inspect_source_project", "read_current_room_file", "read_source_project_file", "read_custom_room", "search_custom_room"].sort());
  assert.equal(childUsageWasNormalized, true);
  assert.equal(session.subagents.at(-1).status, "complete");
  await invoke(); await invoke(); await invoke();
  assert.equal(session.subagents.length, 4);
});

test("AI rooms require explicit test consent and use only the selected model when authorized", async t => {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), "zhibian-authorized-ai-test-"));
  t.after(() => fsp.rm(root, { recursive: true, force: true }));
  const store = await new RoomStore(root).init();
  const calls = [];
  const profiles = new Map([
    ["builder", { id: "builder", model: "builder-model", label: "编程模型", hasSessionKey: true }],
    ["room-test", { id: "room-test", model: "room-model", label: "房间测试模型", hasSessionKey: true }]
  ]);
  const aiService = {
    getPublicProfile: (id = "builder") => profiles.get(id) || null,
    complete: async options => {
      calls.push(options);
      if (options.maxTokens < 256) throw new Error("模拟思考阶段耗尽输出预算，正文为空");
      return { text: options.prompt.match(/ZB-[a-f0-9]+/)[0], usage: { input: 9, output: 2 }, model: "room-model" };
    }
  };
  const service = await new RoomAgentService({ roomStore: store, aiService }).init();
  t.after(() => service.dispose());
  const session = service.requireSession((await service.createSession({ profileId: "builder" })).id);
  const aiPlan = { ...testPlan, usesAi: true, aiTestPurpose: "验证摘要调用" };
  session.workflow = { phase: "review", answered: true, plan: { ...aiPlan, id: "ai-plan" }, approvedPlanId: null };
  service.run = async () => {};
  await assert.rejects(() => service.send(session.id, { approvePlanId: "ai-plan" }), /明确选择/);
  await service.send(session.id, { approvePlanId: "ai-plan", aiTest: { enabled: true, profileId: "room-test" } });
  const pi = await import("@earendil-works/pi-ai");
  const tools = service.createTools(session, { pi });
  const spec = freeBilliardsSpec();
  spec.capabilities.ai = true;
  spec.files.javascript += `\ndocument.getElementById("restart").addEventListener("dblclick",async()=>{await window.room.ai.generate("测试")});`;
  spec.files["room-tests.json"] = JSON.stringify({ version: 1, scenarios: [{ name: "重新开始", actions: [{ type: "click", selector: "#restart" }] }] });
  await saveCustomDraft(tools, spec);
  const controller = new AbortController();
  const tested = await tools.find((tool) => tool.name === "test_custom_room").execute("test", {}, controller.signal);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].profileId, "room-test");
  assert.equal(calls[0].signal, controller.signal);
  assert.equal(tested.details.aiTest.passed, true);
  aiService.complete = async options => {
    assert.equal(options.signal, controller.signal);
    const pending = new Promise((_resolve, reject) => options.signal.addEventListener("abort", () => reject(new Error("模型请求已取消")), { once: true }));
    controller.abort();
    return pending;
  };
  await assert.rejects(service.runAuthorizedAiTest(session, controller.signal), /模型请求已取消/);
});

test("generated AI rooms use the verified builder model and preserve a later room choice", async t => {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), "roomillion-room-model-binding-"));
  t.after(() => fsp.rm(root, { recursive: true, force: true }));
  const store = await new RoomStore(root).init();
  const spec = freeBilliardsSpec();
  spec.capabilities.ai = true;
  const { createCustomRoom } = require("../src/main/custom-room.cjs");
  const room = (await createCustomRoom({ spec, roomStore: store })).room;
  const selected = new Map();
  const aiService = {
    getPublicProfile: id => ({ id, label: id, hasSessionKey: true, ready: true }),
    getRoomModelSelection: id => ({ profileId: selected.get(id) || "global-default", source: selected.has(id) ? "room" : "default" }),
    selectRoomModel: async (id, profileId) => { selected.set(id, profileId); return { profileId, source: "room" }; }
  };
  const service = await new RoomAgentService({ roomStore: store, aiService }).init();
  t.after(() => service.dispose());
  const session = service.requireSession((await service.createSession({ profileId: "builder" })).id);
  session.workflow = { phase: "implementing", mode: "creation", aiTestPolicy: { enabled: true, profileId: "verified-model" } };
  const details = { kind: "custom", updated: false, quality: { passed: true, issues: [], warnings: [] } };
  await service.afterRoomBuilt(session, room, details);
  assert.equal(selected.get(room.id), "verified-model");
  assert.equal(details.aiModelSelection.profileId, "verified-model");
  selected.set(room.id, "manual-choice");
  await service.afterRoomBuilt(session, room, { kind: "custom", updated: true, quality: { passed: true, issues: [], warnings: [] } });
  assert.equal(selected.get(room.id), "manual-choice");
});

test("runtime errors block install and tool generation streams report progress and budget stops", async t => {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), "zhibian-runtime-gate-"));
  t.after(() => fsp.rm(root, { recursive: true, force: true }));
  const store = await new RoomStore(root).init();
  const events = [];
  const service = await new RoomAgentService({ roomStore: store, aiService: { getPublicProfile: () => null }, gitService: {}, onEvent: event => events.push(event), runtimeValidator: async () => ({ passed: false, error: "缺少 DOM 元素" }), runLimits: { maxTokens: 10 } }).init();
  const session = service.requireSession((await service.createSession()).id);
  session.workflow = { phase: "implementing", plan: { id: "plan" }, approvedPlanId: "plan" };
  const pi = await import("@earendil-works/pi-ai");
  const tools = service.createTools(session, { pi });
  const invoke = (name, params) => tools.find(tool => tool.name === name).execute("test", params, new AbortController().signal);
  await saveCustomDraft(tools, freeBilliardsSpec());
  await assert.rejects(invoke("test_custom_room", {}), /缺少 DOM/);
  await assert.rejects(invoke("install_custom_room", {}), /尚未通过测试/);
  assert.equal(store.listRooms().length, 0);
  const run = { tokens: { totalTokens: 0 }, requests: 0, planId: "plan" };
  session.runs = [run];
  const state = { run, seenUsage: new WeakSet() };
  const agent = { abort() { this.aborted = true; }, clearAllQueues() {} };
  await service.handleAgentEvent(session, {}, agent, { type: "message_update", assistantMessageEvent: { type: "toolcall_delta", delta: "123456" } }, state);
  assert.ok(events.some(event => event.type === "activity" && /6 字符/.test(event.label)));
  await service.handleAgentEvent(session, { pi: { contentText: () => "" } }, agent, { type: "message_end", message: { role: "assistant", content: [], usage: { input: 20, output: 1, totalTokens: 21 } } }, state);
  assert.equal(agent.aborted, true);
  assert.match(run.limitReason, /预算/);
  await service.dispose();
});

test("missing provider usage is normalized before Pi starts the next tool turn", async t => {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), "zhibian-missing-usage-"));
  t.after(() => fsp.rm(root, { recursive: true, force: true }));
  const store = await new RoomStore(root).init();
  const service = await new RoomAgentService({ roomStore: store, aiService: { getPublicProfile: () => null } }).init();
  t.after(() => service.dispose());
  const session = service.requireSession((await service.createSession()).id);
  const run = {};
  session.runs = [run];
  const state = { run, seenUsage: new WeakSet() };
  const message = { role: "assistant", content: [{ type: "toolCall", id: "read", name: "read_current_room_file", arguments: {} }], stopReason: "toolUse", timestamp: Date.now() };
  await service.handleAgentEvent(session, { pi: { contentText: () => "" } }, { abort() {}, clearAllQueues() {} }, { type: "message_end", message }, state);
  assert.deepEqual(message.usage, {
    input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 }
  });
  assert.equal(run.missingUsage, 1);
  const hydrated = await service.hydrateAgentMessages({ ...session, agentMessages: [{ role: "assistant", content: [], stopReason: "stop" }] });
  assert.equal(hydrated[0].usage.totalTokens, 0);
});

test("failed agent_end persists the complete transcript instead of only the failure message", async t => {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), "zhibian-failed-transcript-"));
  t.after(() => fsp.rm(root, { recursive: true, force: true }));
  const store = await new RoomStore(root).init();
  const service = await new RoomAgentService({ roomStore: store, aiService: { getPublicProfile: () => null } }).init();
  t.after(() => service.dispose());
  const session = service.requireSession((await service.createSession()).id);
  const failure = { role: "assistant", content: [{ type: "text", text: "临时网关错误" }], stopReason: "error", timestamp: 5 };
  const completeTranscript = [
    { role: "user", content: "创建一个房间", timestamp: 1 },
    { role: "assistant", content: [{ type: "toolCall", id: "read-source", name: "read_source_project_file", arguments: { path: "src/app.js" } }], stopReason: "toolUse", timestamp: 2 },
    { role: "toolResult", toolCallId: "read-source", toolName: "read_source_project_file", content: [{ type: "text", text: "const SOURCE_EVIDENCE = true;" }], timestamp: 3 },
    { role: "user", content: "按方案继续", timestamp: 4 },
    failure
  ];
  session.status = "error";
  const agent = { state: { messages: completeTranscript } };
  await service.handleAgentEvent(session, {}, agent, { type: "agent_end", messages: [failure] }, {});
  assert.equal(session.agentMessages.length, completeTranscript.length);
  assert.match(JSON.stringify(session.agentMessages), /SOURCE_EVIDENCE/);
  assert.equal(session.agentMessages.at(-1).usage.totalTokens, 0);

  const restored = await new RoomAgentService({ roomStore: store, aiService: { getPublicProfile: () => null } }).init();
  t.after(() => restored.dispose());
  assert.match(JSON.stringify(restored.requireSession(session.id).agentMessages), /SOURCE_EVIDENCE/);
});

test("manual conversation titles persist and automatic titles follow built rooms", async (t) => {
  const dataRoot = await fsp.mkdtemp(path.join(os.tmpdir(), "zhibian-title-"));
  t.after(() => fsp.rm(dataRoot, { recursive: true, force: true }));
  const roomStore = await new RoomStore(dataRoot).init();
  const options = { roomStore, aiService: { getPublicProfile: () => ({ model: "fake" }) } };
  const service = await new RoomAgentService(options).init();
  const created = await service.createSession();
  const session = service.requireSession(created.id);
  const room = { id: "demo", name: "坦克游戏", version: "1.0.0", hostModules: [] };
  await service.afterRoomBuilt(session, room, {});
  assert.equal(session.title, "坦克游戏");
  await assert.rejects(service.renameSession(session.id, "  "), /1–80/);
  await assert.rejects(service.renameSession(session.id, "字".repeat(81)), /1–80/);
  await service.renameSession(session.id, "我的游戏");
  const restored = await new RoomAgentService(options).init();
  const restoredSession = restored.requireSession(session.id);
  assert.equal(restoredSession.manualTitle, true);
  await restored.afterRoomBuilt(restoredSession, { ...room, name: "新版游戏" }, {});
  assert.equal(restoredSession.title, "我的游戏");
});

function projectRoomSpec({ modified = false } = {}) {
  const name = modified ? "项目风险与问题中心" : "项目问题跟踪中心";
  const riskField = modified ? '<label>风险说明<textarea id="risk"></textarea></label>' : "";
  return {
    formatVersion: "room-app@1",
    kind: "custom",
    name,
    description: "集中登记、搜索和跟踪项目问题，并可导出本地数据",
    theme: modified ? "violet" : "blue",
    hostModules: [],
    capabilities: { database: true, files: ["export"], ai: false, network: [], browser: [] },
    files: {
      html: `<main><h1>${name}</h1><section><strong id="count">0</strong><span>个问题</span></section><label>搜索<input id="search"></label><form id="form"><label>问题标题<input id="title" required></label>${riskField}<button type="submit">保存问题</button></form><table><thead><tr><th>问题</th><th>风险</th></tr></thead><tbody id="rows"></tbody></table><button id="export" type="button">导出数据</button></main>`,
      css: "body{margin:0;font:16px system-ui;background:#f4f7fb;color:#172033}main{max-width:960px;margin:auto;padding:24px;display:grid;gap:16px}form,label{display:grid;gap:8px}input,textarea,button{font:inherit;padding:10px}table{width:100%;border-collapse:collapse}td,th{padding:8px;border-bottom:1px solid #ccd5e0}@media(max-width:600px){main{padding:12px}}",
      javascript: `const form=document.getElementById("form");const rows=document.getElementById("rows");const search=document.getElementById("search");let items=[];function render(){rows.replaceChildren();const query=search.value.trim().toLowerCase();for(const item of items.filter(entry=>entry.title.toLowerCase().includes(query))){const tr=document.createElement("tr");const title=document.createElement("td");title.textContent=item.title;const risk=document.createElement("td");risk.textContent=item.risk||"";tr.append(title,risk);rows.append(tr)}document.getElementById("count").textContent=String(items.length)}form.addEventListener("submit",async event=>{event.preventDefault();items.push({title:document.getElementById("title").value,risk:document.getElementById("risk")?.value||""});await window.room.storage.set("issues",items);form.reset();render()});search.addEventListener("input",render);document.getElementById("export").addEventListener("click",()=>window.room.files.exportText("issues.json",JSON.stringify(items)));async function init(){items=await window.room.storage.get("issues")||[];render()}init();`
    }
  };
}
function freeBilliardsSpec() {
  return {
    formatVersion: "room-app@1",
    kind: "custom",
    name: "自由 3D 台球房间",
    description: "用鼠标击球并可重新开始的离线三维台球游戏",
    theme: "dark",
    hostModules: ["graphics.three@1", "game.audio@1"],
    capabilities: { database: false, files: [], ai: false },
    files: {
      html: `<main><h1>自由 3D 台球</h1><p>点击球桌击球</p><button id="restart" type="button">重新开始</button><div id="viewport"></div></main>`,
      css: `body{margin:0;background:#071510;color:white}main{min-height:100dvh;display:grid;grid-template-rows:auto auto auto 1fr}#viewport{min-height:70vh}canvas{width:100%;height:100%;display:block}@media(max-width:600px){main{font-size:14px}}`,
      javascript: `const viewport=document.getElementById("viewport");const scene=new THREE.Scene();const camera=new THREE.PerspectiveCamera(50,1,.1,100);camera.position.set(0,7,9);const renderer=new THREE.WebGLRenderer({antialias:true});viewport.appendChild(renderer.domElement);scene.add(new THREE.HemisphereLight(0xffffff,0x224422,2));const ball=new THREE.Mesh(new THREE.SphereGeometry(.3),new THREE.MeshStandardMaterial({color:0xffffff}));scene.add(ball);let speed=0;function resize(){renderer.setSize(Math.max(1,viewport.clientWidth),Math.max(1,viewport.clientHeight));camera.aspect=Math.max(1,viewport.clientWidth)/Math.max(1,viewport.clientHeight);camera.updateProjectionMatrix()}function restart(){ball.position.set(0,0,0);speed=0}renderer.domElement.addEventListener("pointerdown",()=>{speed=.08});document.getElementById("restart").addEventListener("click",restart);window.addEventListener("resize",resize);resize();function frame(){ball.position.x+=speed;speed*=.98;if(Math.abs(ball.position.x)>3)speed*=-1;renderer.render(scene,camera);requestAnimationFrame(frame)}frame();`
    }
  };
}

async function saveCustomDraft(tools, spec) {
  const signal = new AbortController().signal;
  const { files, ...metadata } = spec;
  const begin = await tools.find((tool) => tool.name === "begin_custom_room").execute("begin", metadata, signal);
  let revision = JSON.parse(begin.content[0].text).revision;
  for (const [file, content] of Object.entries(files)) {
    const result = await tools.find((tool) => tool.name === "write_custom_room_file").execute("write", { file, content, expectedRevision: revision }, signal);
    revision = JSON.parse(result.content[0].text).revision;
  }
  return revision;
}
const testPlan = { summary: "测试方案：使用本地数据。", features: "提供主要操作和本地保存能力。", acceptance: "房间可以启动、重载并完成基础按钮交互。", usesAi: false };

async function sendApproved(service, sessionId, prompt) {
  await service.send(sessionId, prompt);
  await service.waitForIdle(sessionId);
  await service.send(sessionId, "个人使用，百条数据，其他按你推荐的方案");
  const reviewed = await service.waitForIdle(sessionId);
  assert.equal(reviewed.workflow.phase, "review");
  return service.send(sessionId, { approvePlanId: reviewed.workflow.plan.id });
}

class FakeAgent {
  constructor(options) {
    this.options = options;
    this.listeners = [];
    this.state = { messages: [...(options.initialState.messages || [])], isStreaming: false };
  }

  subscribe(listener) {
    this.listeners.push(listener);
    return () => {};
  }

  async emit(event) {
    for (const listener of this.listeners) await listener(event, new AbortController().signal);
  }

  followUp(message) {
    this.queued = message;
  }

  steer(message) {
    this.steered = message;
  }

  clearAllQueues() {}
  abort() { this.aborted = true; }

  async planning(prompt) {
    const workflow = JSON.parse(this.options.initialState.systemPrompt.match(/当前工作流：(.*?)。下方/)[1]);
    if (workflow.phase === "implementing") return false;
    const user = { role: "user", content: prompt, timestamp: Date.now() };
    this.state.messages.push(user);
    await this.emit({ type: "agent_start" });
    const inspectCurrent = this.options.initialState.tools.find((item) => item.name === "inspect_current_room");
    const readCurrent = this.options.initialState.tools.find((item) => item.name === "read_current_room_file");
    if (inspectCurrent && readCurrent) {
      try {
        const inspected = await inspectCurrent.execute("inspect-current", {}, new AbortController().signal);
        const available = JSON.parse(inspected.content[0].text).files || [];
        const core = available.find((item) => /(?:^|\/)(?:index\.html|[^/]+\.(?:js|mjs))$/i.test(item.path) && item.readable);
        if (core) await readCurrent.execute("read-current", { path: core.path }, new AbortController().signal);
      } catch {
        // 新房间会话没有当前房间可读。
      }
    }
    const tool = this.options.initialState.tools.find((item) => item.name === (workflow.answered ? "propose_room_plan" : "ask_room_questions"));
    await tool.execute("planning", workflow.answered ? testPlan : { questions: ["谁来使用？推荐个人使用。", "多少数据？推荐百条本地数据。"] }, new AbortController().signal);
    const reply = { role: "assistant", content: [{ type: "text", text: "请查看需求与方案卡片。" }], stopReason: "stop", timestamp: Date.now() };
    this.state.messages.push(reply);
    await this.emit({ type: "message_end", message: reply });
    await this.emit({ type: "agent_end", messages: this.state.messages });
    return true;
  }

  async prompt(prompt) {
    if (await this.planning(prompt)) return;
    prompt += this.state.messages.filter((m) => m.role === "user").map((m) => typeof m.content === "string" ? m.content : "").join("\n");
    this.state.isStreaming = true;
    const user = { role: "user", content: prompt, timestamp: Date.now() };
    this.state.messages.push(user);
    await this.emit({ type: "agent_start" });
    await this.emit({ type: "turn_start" });
    const preface = { role: "assistant", content: [{ type: "text", text: "我来设计并构建这个房间。" }], stopReason: "toolUse", timestamp: Date.now() };
    await this.emit({ type: "message_update", message: preface, assistantMessageEvent: { type: "text_delta", delta: "我来设计并构建这个房间。" } });
    await this.emit({ type: "message_end", message: preface });
    const spec = projectRoomSpec({ modified: /风险说明/.test(prompt) });
    const { files, ...metadata } = spec;
    const invocations = [
      ["begin_custom_room", metadata],
      ...Object.entries(files).map(([file, content]) => ["write_custom_room_file", { file, content }]),
      ["test_custom_room", {}],
      ["install_custom_room", {}]
    ];
    let revision;
    this.state.messages.push(preface);
    for (const [toolName, args] of invocations) {
      if (toolName === "write_custom_room_file") args.expectedRevision = revision;
      const tool = this.options.initialState.tools.find((item) => item.name === toolName);
      assert.ok(tool, `missing ${toolName}`);
      const toolCallId = `${toolName}_${Date.now()}`;
      await this.emit({ type: "tool_execution_start", toolCallId, toolName, args });
      let result;
      try {
        result = await tool.execute(toolCallId, args, new AbortController().signal, (partialResult) => {
          this.emit({ type: "tool_execution_update", toolCallId, toolName, args, partialResult });
        });
        await this.emit({ type: "tool_execution_end", toolCallId, toolName, result, isError: false });
      } catch (error) {
        result = { content: [{ type: "text", text: error.message }], details: null };
        await this.emit({ type: "tool_execution_end", toolCallId, toolName, result, isError: true });
        throw error;
      }
      revision = JSON.parse(result.content[0].text).revision || revision;
      this.state.messages.push({ role: "toolResult", toolCallId, toolName, content: result.content, isError: false, timestamp: Date.now() });
    }    const final = { role: "assistant", content: [{ type: "text", text: "房间已经完成，可以直接打开，也可以继续告诉我怎么修改。" }], stopReason: "stop", timestamp: Date.now(), usage: { input: 100, output: 50 } };
    this.state.messages.push(final);
    await this.emit({ type: "turn_start" });
    await this.emit({ type: "message_update", message: final, assistantMessageEvent: { type: "text_delta", delta: "房间已经完成，可以直接打开，也可以继续告诉我怎么修改。" } });
    await this.emit({ type: "message_end", message: final });
    this.state.isStreaming = false;
    await this.emit({ type: "agent_end", messages: this.state.messages });
  }
}

test("interrupted model streams retry in-place with bounds, preserve tools, and respect stop", async t => {
  const pi = await import("@earendil-works/pi-ai");
  for (const mode of ["recover", "exhaust", "authentication", "stop"]) await t.test(mode, async t => {
    const root = await fsp.mkdtemp(path.join(os.tmpdir(), "room-stream-retry-"));
    t.after(() => fsp.rm(root, { recursive: true, force: true }));
    const roomStore = await new RoomStore(root).init();
    let attempts = 0;
    class InterruptedAgent extends FakeAgent {
      async prompt(prompt) {
        this.state.messages.push({ role: "user", content: prompt, timestamp: Date.now() });
        this.state.messages.push({ role: "assistant", content: [{ type: "toolCall", id: "saved", name: "read_custom_room", arguments: {} }], stopReason: "toolUse", timestamp: Date.now() });
        this.state.messages.push({ role: "toolResult", toolCallId: "saved", toolName: "read_custom_room", content: [{ type: "text", text: "existing draft" }], isError: false, timestamp: Date.now() });
        await this.respond();
      }
      async continue() {
        assert.equal(this.state.messages.at(-1).toolCallId, "saved");
        assert.equal(this.state.messages.filter(m => m.role === "user").length, 1);
        assert.equal(this.state.messages.filter(m => m.role === "toolResult").length, 1);
        await this.respond();
      }
      async respond() {
        attempts += 1;
        await this.emit({ type: "agent_start" });
        const failed = mode !== "recover" || attempts === 1;
        const message = { role: "assistant", content: [{ type: "text", text: failed ? "partial" : "continued" }], timestamp: Date.now(), stopReason: failed ? "error" : "stop", ...(failed ? { errorMessage: mode === "authentication" ? "401 Invalid API Key" : "Stream ended without finish_reason" } : {}) };
        this.state.messages.push(message);
        await this.emit({ type: "message_end", message });
        await this.emit({ type: "agent_end", messages: this.state.messages });
      }
    }
    let service;
    service = await new RoomAgentService({ roomStore, gitService: {},
      aiService: {
        getPublicProfile: () => ({ name: "Test", model: "test", hasSessionKey: true }),
        createAgentRuntime: async () => ({ pi, model: { id: "test" }, streamFn: () => {} })
      },
      agentModuleLoader: async () => ({ Agent: InterruptedAgent }),
      onEvent: event => { if (mode === "stop" && event.type === "activity" && event.label.includes("正在重试")) void service.abort(event.sessionId); }
    }).init();
    const session = await service.createSession();
    await service.send(session.id, { prompt: "继续测试任务", runtime: { maxRetries: 2 } });
    const result = await service.waitForIdle(session.id);
    assert.equal(attempts, mode === "recover" ? 2 : mode === "exhaust" ? 3 : 1);
    assert.equal(result.runs.at(-1).status, mode === "stop" ? "stopped" : mode === "recover" ? "complete" : "error");
    assert.equal(result.status, mode === "recover" || mode === "stop" ? "idle" : "error");
  });
});

test("Pi waits on question and plan cards without a redundant model request, including mixed tool batches", async t => {
  const pi = await import("@earendil-works/pi-ai");
  const agentModule = await import("@earendil-works/pi-agent-core");
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), "room-pi-cards-"));
  t.after(() => fsp.rm(root, { recursive: true, force: true }));
  const roomStore = await new RoomStore(root).init();
  const contexts = [];
  const streamFn = (_model, context) => {
    contexts.push(JSON.parse(JSON.stringify(context.messages)));
    const index = contexts.length;
    assert.ok(index <= 2, "waiting cards must not make a third model request");
    const calls = index === 1
      ? [{ name: "inspect_room_capabilities", arguments: {} }, { name: "ask_room_questions", arguments: { questions: [{ topic: "other", title: "只在电脑使用还是也要在安卓手机使用？", options: ["只用电脑", "电脑和安卓手机"] }] } }]
      : [{ name: "inspect_room_capabilities", arguments: {} }, { name: "propose_room_plan", arguments: testPlan }];
    const message = { role: "assistant", api: "openai-completions", provider: "test", model: "test", timestamp: Date.now(), content: calls.map((call, i) => ({ type: "toolCall", id: `call-${index}-${i}`, ...call })), stopReason: "toolUse" };
    const stream = pi.createAssistantMessageEventStream();
    stream.push({ type: "done", reason: "toolUse", message });
    stream.end();
    return stream;
  };
  const service = await new ProductionRoomAgentService({ roomStore, aiService: {
    getPublicProfile: () => ({ name: "Test", model: "test", hasSessionKey: true }),
    createAgentRuntime: async () => ({ pi, model: { id: "test" }, streamFn })
  }, agentModuleLoader: async () => agentModule }).init();
  t.after(() => service.dispose());
  const session = await service.createSession();
  await service.send(session.id, "创建翻译房间");
  const asked = await service.waitForIdle(session.id);
  assert.equal(contexts.length, 1, JSON.stringify({error: asked.error, steps: asked.steps}));
  assert.equal(asked.status, "idle");
  assert.equal(asked.error, "");
  assert.equal(asked.workflow.questions.length, 1);
  assert.equal(service.requireSession(session.id).agentMessages.at(-1).role, "toolResult");
  await service.send(session.id, "只在电脑使用，其他细节按推荐答案");
  const reviewed = await service.waitForIdle(session.id);
  assert.equal(contexts.length, 2);
  assert.equal(reviewed.status, "idle");
  assert.equal(reviewed.error, "");
  assert.equal(reviewed.workflow.phase, "review");
  assert.equal(reviewed.workflow.approvedPlanId, null);
  assert.ok(contexts[1].some(message => message.role === "toolResult" && message.toolName === "ask_room_questions"));
  const restored = await new ProductionRoomAgentService({ roomStore, aiService: {} }).init();
  t.after(() => restored.dispose());
  assert.equal(restored.getSession(session.id).workflow.plan.id, reviewed.workflow.plan.id);
});

test("Pi card completion preserves queued user changes and retries a failed plan call", async t => {
  const pi = await import("@earendil-works/pi-ai");
  const agentModule = await import("@earendil-works/pi-agent-core");
  for (const queued of [false, true]) await t.test(queued ? "queued change" : "failed call", async t => {
    const root = await fsp.mkdtemp(path.join(os.tmpdir(), "room-pi-card-resume-"));
    t.after(() => fsp.rm(root, { recursive: true, force: true }));
    const roomStore = await new RoomStore(root).init();
    let requests = 0, queuedSend;
    const streamFn = (_model, context) => {
      requests += 1;
      assert.ok(requests <= 2);
      if (queued && requests === 2) assert.ok(context.messages.some(message => message.role === "user" && contentTextForTest(message.content).includes("加上清空按钮")));
      const args = !queued && requests === 1 ? { ...testPlan, summary: "短" } : { ...testPlan, features: requests === 2 ? "保留翻译功能，加上清空按钮。" : testPlan.features };
      const message = { role: "assistant", api: "openai-completions", provider: "test", model: "test", timestamp: Date.now(), content: [{ type: "toolCall", id: `plan-${requests}`, name: "propose_room_plan", arguments: args }], stopReason: "toolUse" };
      const stream = pi.createAssistantMessageEventStream();
      stream.push({ type: "done", reason: "toolUse", message });
      stream.end();
      return stream;
    };
    const service = await new ProductionRoomAgentService({ roomStore, aiService: {
      getPublicProfile: () => ({ name: "Test", model: "test", hasSessionKey: true }),
      createAgentRuntime: async () => ({ pi, model: { id: "test" }, streamFn })
    }, agentModuleLoader: async () => agentModule,
    onEvent: event => {
      if (queued && !queuedSend && event.type === "tool_finished" && event.step.toolName === "propose_room_plan" && event.step.status === "success") queuedSend = service.send(event.sessionId, "加上清空按钮");
    } }).init();
    t.after(() => service.dispose());
    const session = await service.createSession();
    await service.send(session.id, "创建简单翻译房间");
    const reviewed = await service.waitForIdle(session.id);
    if (queuedSend) assert.equal((await queuedSend).queued, true);
    assert.equal(requests, 2, reviewed.error);
    assert.equal(reviewed.error, "");
    assert.equal(reviewed.workflow.phase, "review");
    assert.match(reviewed.workflow.plan.features, /清空按钮/);
    assert.equal(reviewed.workflow.approvedPlanId, null);
  });
});

function contentTextForTest(content) {
  return typeof content === "string" ? content : (content || []).filter(block => block.type === "text").map(block => block.text).join("\n");
}

test("installed Pi validates structured JSON after preparing file-write arguments", async t => {
  const pi = await import("@earendil-works/pi-ai");
  const { Agent } = await import("@earendil-works/pi-agent-core");
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), "room-pi-json-write-"));
  t.after(() => fsp.rm(root, { recursive: true, force: true }));
  const roomStore = await new RoomStore(root).init();
  const service = await new RoomAgentService({ roomStore, aiService: { getPublicProfile: () => ({ model: "fake", hasSessionKey: true }) } }).init();
  t.after(() => service.dispose());
  const session = service.requireSession((await service.createSession()).id);
  session.workflow = { phase: "implementing", plan: { ...testPlan, id: "approved" }, approvedPlanId: "approved" };
  const content = { version: 1, mocks: { ai: [{ text: "你好" }] }, scenarios: [] };
  let requests = 0;
  const agent = new Agent({ initialState: { model: { id: "test" }, tools: service.createTools(session, { pi }).filter(tool => ["begin_custom_room", "write_custom_room_file"].includes(tool.name)) }, streamFn: () => {
    const first = ++requests === 1;
    const message = { role: "assistant", api: "openai-completions", provider: "test", model: "test", timestamp: Date.now(), content: first ? [{ type: "toolCall", id: "begin", name: "begin_custom_room", arguments: { name: "测试房间", description: "测试 JSON 写入", capabilities: { database: false, ai: false, files: [], network: [] } } }, { type: "toolCall", id: "json", name: "write_custom_room_file", arguments: { file: "room-tests.json", content, expectedRevision: 1 } }] : [{ type: "text", text: "文件已保存" }], stopReason: first ? "toolUse" : "stop" };
    const stream = pi.createAssistantMessageEventStream();
    stream.push({ type: "done", reason: message.stopReason, message }); stream.end(); return stream;
  } });
  await agent.prompt("保存测试文件");
  assert.ok(agent.state.messages.filter(message => message.role === "toolResult").every(message => message.isError === false));
  assert.deepEqual(session.customWorkspace.metadata.hostModules, []);
  assert.deepEqual(JSON.parse(session.customWorkspace.files["room-tests.json"]), content);
});

test("stream retry works with the installed Pi Agent API", async t => {
  for (const errorMessage of ["Stream ended without finish_reason", "AI 单次请求超时（90 秒）；已保留此前完成的工具结果"]) {
    await t.test(errorMessage, async t => {
      const pi = await import("@earendil-works/pi-ai");
      const agentModule = await import("@earendil-works/pi-agent-core");
      const root = await fsp.mkdtemp(path.join(os.tmpdir(), "room-real-pi-retry-"));
      t.after(() => fsp.rm(root, { recursive: true, force: true }));
      const roomStore = await new RoomStore(root).init();
      let attempts = 0;
      const contexts = [];
      const streamFn = (_model, context) => {
        contexts.push(JSON.parse(JSON.stringify(context.messages)));
        attempts += 1;
        const failed = attempts === 1;
        const message = { role: "assistant", api: "openai-completions", provider: "test", model: "test", timestamp: Date.now(), content: [{ type: "text", text: failed ? "partial" : "recovered" }], stopReason: failed ? "error" : "stop", ...(failed ? { errorMessage } : {}) };
        const stream = pi.createAssistantMessageEventStream();
        stream.push(failed ? { type: "error", reason: "error", error: message } : { type: "done", reason: "stop", message });
        stream.end();
        return stream;
      };
      const service = await new ProductionRoomAgentService({ roomStore, gitService: {},
        aiService: {
          getPublicProfile: () => ({ name: "Test", model: "test", hasSessionKey: true }),
          createAgentRuntime: async () => ({ pi, model: { id: "test" }, streamFn })
        }, agentModuleLoader: async () => agentModule
      }).init();
      t.after(() => service.dispose());
      const session = await service.createSession();
      await service.send(session.id, { prompt: "保留上下文继续", runtime: { maxRetries: 1 } });
      const result = await service.waitForIdle(session.id);
      assert.equal(attempts, 2);
      assert.equal(result.status, "idle");
      assert.equal(result.error, "");
      assert.equal(result.runs.at(-1).streamRetries, 1);
      assert.equal(contexts[0][0].role, "system");
      assert.match(contexts[0][0].content, /房间开发 Agent/);
      assert.ok(contexts[0][0].toolsAdded.some(tool => tool.name === "inspect_room_capabilities"));
      assert.deepEqual(contexts[1], contexts[0]);
      assert.ok(result.messages.some(message => message.content === "recovered"));
    });
  }
});

class CustomRoomFakeAgent extends FakeAgent {
  async prompt(prompt) {
    if (await this.planning(prompt)) return;
    this.state.isStreaming = true;
    this.state.messages.push({ role: "user", content: prompt, timestamp: Date.now() });
    await this.emit({ type: "agent_start" });
    await this.emit({ type: "turn_start" });
    assert.match(this.options.initialState.systemPrompt, /没有声明式或 3D 模板工具/);
    assert.match(this.options.initialState.systemPrompt, /begin_custom_room → write_custom_room_file → test_custom_room → install_custom_room/);
    assert.match(this.options.initialState.systemPrompt, /capabilities\.ai\.roles/);
    assert.match(this.options.initialState.systemPrompt, /room\.ai\.listModels/);
    const { files, ...metadata } = freeBilliardsSpec();
    const invocations = [
      ["begin_custom_room", metadata],
      ...Object.entries(files).map(([file, content]) => ["write_custom_room_file", { file, content }]),
      ["test_custom_room", {}],
      ["install_custom_room", {}]
    ];
    let revision;
    for (const [toolName, args] of invocations) {
      if (toolName === "write_custom_room_file") args.expectedRevision = revision;
      const tool = this.options.initialState.tools.find((item) => item.name === toolName);
      assert.ok(tool, `missing ${toolName}`);
      const toolCallId = `${toolName}_${Date.now()}`;
      await this.emit({ type: "tool_execution_start", toolCallId, toolName, args });
      const result = await tool.execute(toolCallId, args, new AbortController().signal, (partialResult) => {
        this.emit({ type: "tool_execution_update", toolCallId, toolName, args, partialResult });
      });
      await this.emit({ type: "tool_execution_end", toolCallId, toolName, result, isError: false });
      revision = JSON.parse(result.content[0].text).revision || revision;
      this.state.messages.push({ role: "toolResult", toolCallId, toolName, content: result.content, isError: false, timestamp: Date.now() });
    }
    const final = { role: "assistant", content: [{ type: "text", text: "3D 台球自由房间已通过草拟、测试并安装。" }], stopReason: "stop", timestamp: Date.now(), usage: { input: 500, output: 900 } };
    this.state.messages.push(final);
    await this.emit({ type: "message_update", message: final, assistantMessageEvent: { type: "text_delta", delta: "3D 台球自由房间已通过草拟、测试并安装。" } });
    await this.emit({ type: "message_end", message: final });
    this.state.isStreaming = false;
    await this.emit({ type: "agent_end", messages: this.state.messages });
  }
}

class VisionFakeAgent extends FakeAgent {
  async prompt(prompt, images = []) {
    this.receivedPrompt = prompt;
    this.receivedImages = images;
    this.state.isStreaming = true;
    this.state.messages.push({
      role: "user",
      content: [{ type: "text", text: prompt }, ...images],
      timestamp: Date.now()
    });
    await this.emit({ type: "agent_start" });
    await this.emit({ type: "turn_start" });
    const final = {
      role: "assistant",
      content: [{ type: "text", text: "我已结合参考图片理解并处理要求。" }],
      stopReason: "stop",
      timestamp: Date.now(),
      usage: { input: 20, output: 10 }
    };
    this.state.messages.push(final);
    await this.emit({ type: "message_update", message: final, assistantMessageEvent: { type: "text_delta", delta: "我已结合参考图片理解并处理要求。" } });
    await this.emit({ type: "message_end", message: final });
    this.state.isStreaming = false;
    await this.emit({ type: "agent_end", messages: this.state.messages });
  }
}

test("planning gate requires a current plan and explicit UI approval", async (t) => {
  const dataRoot = await fsp.mkdtemp(path.join(os.tmpdir(), "zhibian-plan-gate-"));
  t.after(() => fsp.rm(dataRoot, { recursive: true, force: true }));
  const roomStore = await new RoomStore(dataRoot).init();
  const pi = await import("@earendil-works/pi-ai");
  const options = {
    roomStore,
    aiService: {
      getPublicProfile: () => ({ model: "fake", hasSessionKey: true }),
      createAgentRuntime: async () => ({ pi, model: { id: "fake" } })
    },
    agentModuleLoader: async () => ({ Agent: FakeAgent })
  };
  const service = await new RoomAgentService(options).init();
  const created = await service.createSession();
  const internal = service.requireSession(created.id);
  const tools = service.createTools(internal, { pi });
  const propose = tools.find((tool) => tool.name === "propose_room_plan");
  const mutating = tools.filter((tool) => !["inspect_room_capabilities", "inspect_source_project", "read_source_project_file", "inspect_current_room", "read_current_room_file", "search_custom_room", "assess_project_migration", "ask_room_questions", "propose_room_plan"].includes(tool.name));
  for (const tool of mutating) await assert.rejects(() => tool.execute("bypass", {}), /用户确认/);
  await assert.rejects(() => propose.execute("early", testPlan), /先接收用户需求/);
  await service.send(created.id, "做一个台账，直接开始不要问我");
  const questioning = await service.waitForIdle(created.id);
  assert.equal(questioning.room, null);
  assert.equal(questioning.workflow.questions.length, 2);
  await assert.rejects(() => propose.execute("self-answer", testPlan), /澄清问题尚未回答/);
  await service.send(created.id, "你来推荐，个人使用，百条记录");
  const reviewed = await service.waitForIdle(created.id);
  assert.equal(reviewed.workflow.phase, "review");
  assert.equal(reviewed.room, null);
  const oldId = reviewed.workflow.plan.id;
  for (const tool of mutating) await assert.rejects(() => tool.execute("bypass", {}), /用户确认/);
  await assert.rejects(() => service.send(created.id, { approvePlanId: "fake" }), /失效/);
  await assert.rejects(() => service.send(created.id, { approvePlanId: oldId, prompt: "再加联网" }), /附加新需求/);
  await service.send(created.id, "好的，但是还需要导出 Excel");
  const revised = await service.waitForIdle(created.id);
  assert.equal(revised.room, null);
  assert.notEqual(revised.workflow.plan.id, oldId);
  await assert.rejects(() => service.send(created.id, { approvePlanId: oldId }), /失效/);
  const restored = await new RoomAgentService(options).init();
  assert.equal(restored.getSession(created.id).workflow.plan.id, revised.workflow.plan.id);
  await restored.send(created.id, { approvePlanId: revised.workflow.plan.id });
  const completed = await restored.waitForIdle(created.id);
  assert.ok(completed.room, completed.error);
  assert.equal(completed.workflow.phase, "complete");
  assert.match(restored.requireSession(created.id).latestUserGoal, /台账/);
  await assert.rejects(() => restored.send(created.id, { approvePlanId: revised.workflow.plan.id }), /无需确认旧方案/);
  await restored.send(created.id, "现在加个筛选功能");
  const next = await restored.waitForIdle(created.id);
  assert.equal(next.workflow.phase, "complete");
  assert.equal(next.workflow.mode, "maintenance");
  assert.equal(next.workflow.plan, null);
  assert.equal(next.workflow.approvedPlanId, null);
  await assert.rejects(() => restored.send(created.id, { approvePlanId: oldId }), /无需确认旧方案/);
  assert.notEqual(next.room.version, completed.room.version);
  assert.equal(next.workflow.questions, null);
  assert.equal(next.steps.some((step) => step.toolName === "ask_room_questions" && step.startedAt > completed.updatedAt), false);

  const maintenanceTools = restored.createTools(restored.requireSession(created.id), { pi });
  const ask = maintenanceTools.find((tool) => tool.name === "ask_room_questions");
  const blockingQuestion = { selection: "single", topic: "other", title: "筛选条件为空时显示全部还是空列表？", options: ["显示全部", "显示空列表"], recommended: "显示全部", example: "清空筛选框后恢复全部记录" };
  await assert.rejects(() => ask.execute("too-many", { questions: [blockingQuestion, { ...blockingQuestion, title: "是否默认记住筛选条件？" }] }, new AbortController().signal), /最多问 1 个/);
  await ask.execute("one-question", { questions: [blockingQuestion] }, new AbortController().signal);
  await assert.rejects(() => ask.execute("repeat-question", { questions: [blockingQuestion] }, new AbortController().signal), /此前已经问过/);
});

test("a complete creation request can reach plan review without redundant clarification", async (t) => {
  const dataRoot = await fsp.mkdtemp(path.join(os.tmpdir(), "zhibian-direct-plan-"));
  t.after(() => fsp.rm(dataRoot, { recursive: true, force: true }));
  const roomStore = await new RoomStore(dataRoot).init();
  const pi = await import("@earendil-works/pi-ai");
  const service = await new RoomAgentService({
    roomStore,
    aiService: { getPublicProfile: () => ({ model: "fake", hasSessionKey: true }), createAgentRuntime: async () => ({ pi, model: { id: "fake" } }) },
    agentModuleLoader: async () => ({ Agent: FakeAgent })
  }).init();
  const session = service.requireSession((await service.createSession()).id);
  session.messages.push({ role: "user", content: "单人离线推箱子，两关、键盘和屏幕按键，room.storage 保存进度，不需要联网或 AI。" });
  const tools = service.createTools(session, { pi });
  const propose = tools.find((tool) => tool.name === "propose_room_plan");
  await propose.execute("direct-plan", testPlan, new AbortController().signal);
  assert.equal(session.workflow.phase, "review");
  assert.equal(session.workflow.questions ?? null, null);
  assert.equal(session.workflow.approvedPlanId, null);
  await assert.rejects(() => tools.find((tool) => tool.name === "begin_custom_room").execute("before-approval", {}), /用户确认/);
  const oneQuestion = { selection: "single", topic: "features", title: "胜利后自动进入下一关吗？", options: ["手动进入", "自动进入"], recommended: "手动进入" };
  await tools.find((tool) => tool.name === "ask_room_questions").execute("one-question", { questions: [oneQuestion] }, new AbortController().signal);
  assert.equal(session.workflow.questions.length, 1);
  assert.equal(session.workflow.questions[0].topic, "features");
});

test("feedback on an approved unfinished creation draft keeps its plan and implementation tools", async (t) => {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), "zhibian-approved-draft-"));
  t.after(() => fsp.rm(root, { recursive: true, force: true }));
  const roomStore = await new RoomStore(root).init();
  const service = await new RoomAgentService({
    roomStore,
    aiService: {
      getPublicProfile: () => ({ id: "test", model: "fake", hasSessionKey: true }),
      createAgentRuntime: async () => { throw new Error("模拟模型初始化失败"); }
    }
  }).init();
  t.after(() => service.dispose());
  const session = service.requireSession((await service.createSession()).id);
  session.workflow = { phase: "review", mode: "creation", answered: true, plan: { ...testPlan, id: "approved-plan" }, approvedPlanId: "approved-plan" };
  session.customWorkspace = { revision: 3, files: {} };
  await service.send(session.id, "碰撞测试的第三次向左才是撞墙，请修正测试并继续实施");
  assert.equal(session.workflow.phase, "implementing");
  assert.equal(session.workflow.plan.id, "approved-plan");
  assert.equal(session.workflow.approvedPlanId, "approved-plan");
  assert.match(session.latestUserGoal, /第三次向左/);
  await service.waitForIdle(session.id);
});

test("resume wording keeps an approved plan even when the first model request failed before any draft", async t => {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), "room-resume-before-draft-"));
  t.after(() => fsp.rm(root, { recursive: true, force: true }));
  const roomStore = await new RoomStore(root).init();
  const service = await new RoomAgentService({ roomStore, aiService: { getPublicProfile: () => ({ id: "test", model: "test", hasSessionKey: true }) } }).init();
  t.after(() => service.dispose());
  const session = service.requireSession((await service.createSession()).id);
  const policy = { enabled: true, profileId: "test" };
  session.workflow = { phase: "review", plan: { ...testPlan, id: "approved", usesAi: true }, approvedPlanId: "approved", aiTestPolicy: policy };
  let seen;
  service.run = async (_session, prompt) => { seen = prompt; };
  const prompt = "继续已确认方案，保留草稿和需求，修正错误、测试并安装。";
  await service.send(session.id, prompt);
  assert.equal(seen, prompt);
  assert.equal(session.workflow.phase, "implementing");
  assert.equal(session.workflow.plan.id, "approved");
  assert.equal(session.workflow.approvedPlanId, "approved");
  assert.equal(session.workflow.aiTestPolicy, policy);
  assert.equal(session.customWorkspace ?? null, null);
  await service.waitForIdle(session.id);
  service.activeRuns.delete(session.id); // The stubbed run omits production cleanup.
  session.workflow.phase = "review";
  await service.send(session.id, "继续已确认方案，但增加联网搜索功能");
  assert.equal(session.workflow.approvedPlanId, null);
  assert.equal(session.workflow.plan, null);
});

test("restoring a legacy session discards a draft older than its installed program", async t => {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), "room-legacy-stale-workspace-"));
  t.after(() => fsp.rm(root, { recursive: true, force: true }));
  const roomStore = await new RoomStore(root).init();
  const { createCustomRoom } = require("../src/main/custom-room.cjs");
  const built = await createCustomRoom({ spec: freeBilliardsSpec(), roomStore });
  const aiService = { getPublicProfile: () => ({ id: "test", model: "test", hasSessionKey: true }) };
  const service = await new RoomAgentService({ roomStore, aiService }).init();
  const session = service.requireSession((await service.createSession({ roomId: built.room.id })).id);
  session.customWorkspace = require("../src/main/room-draft-workspace.cjs").createWorkspace({ name: "旧草稿", description: "旧会话缓存", hostModules: [], capabilities: {} });
  session.customWorkspace.files.javascript = "const staleProgram = true;";
  session.customWorkspace.updatedAt = new Date(Date.parse(built.room.updatedAt) - 1000).toISOString();
  await service.persist(session);
  await service.dispose();
  const restored = await new RoomAgentService({ roomStore, aiService }).init();
  t.after(() => restored.dispose());
  const current = restored.requireSession(session.id);
  assert.equal(current.customWorkspace, null);
  current.workflow.phase = "implementing";
  const pi = await import("@earendil-works/pi-ai");
  const read = restored.createTools(current, { pi }).find(tool => tool.name === "read_custom_room");
  const result = JSON.parse((await read.execute("read", { file: "javascript" })).content[0].text);
  assert.match(result.content, /speed=\.08/);
  assert.doesNotMatch(result.content, /staleProgram/);
});

test("maintenance failures and restored legacy sessions never resurface an old approval plan", async (t) => {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), "zhibian-maintenance-plan-"));
  t.after(() => fsp.rm(root, { recursive: true, force: true }));
  const store = await new RoomStore(root).init();
  const { createCustomRoom } = require("../src/main/custom-room.cjs");
  const built = await createCustomRoom({ spec: freeBilliardsSpec(), roomStore: store });
  const options = {
    roomStore: store,
    aiService: {
      getPublicProfile: () => ({ id: "test", model: "test", hasSessionKey: true }),
      createAgentRuntime: async () => { throw new Error("模拟模型初始化失败"); }
    }
  };
  const service = await new RoomAgentService(options).init();
  const session = service.requireSession((await service.createSession({ roomId: built.room.id })).id);
  session.workflow = { phase: "review", mode: "maintenance", answered: true, plan: { ...testPlan, id: "old-plan" }, approvedPlanId: "old-plan" };
  await assert.rejects(() => service.send(session.id, { approvePlanId: "old-plan" }), /无需确认旧方案/);
  await service.persist(session);
  await service.dispose();
  const restored = await new RoomAgentService(options).init();
  t.after(() => restored.dispose());
  const recovered = restored.getSession(session.id);
  assert.equal(recovered.workflow.phase, "complete");
  assert.equal(recovered.workflow.plan, null);
  await restored.send(session.id, "把按钮改成绿色");
  const failed = await restored.waitForIdle(session.id);
  assert.equal(failed.status, "error");
  assert.equal(failed.workflow.phase, "complete");
  assert.equal(failed.workflow.plan, null);
  assert.equal(failed.workflow.approvedPlanId, null);
  await assert.rejects(() => restored.send(session.id, { approvePlanId: "old-plan" }), /无需确认旧方案/);
  await restored.send(session.id, "继续修复按钮");
  const retried = await restored.waitForIdle(session.id);
  assert.equal(retried.workflow.plan, null);
  assert.equal(retried.workflow.phase, "complete");
});

test("streaming chat batches small deltas and flushes them before the final message", async (t) => {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), "zhibian-stream-batching-"));
  t.after(() => fsp.rm(root, { recursive: true, force: true }));
  const store = await new RoomStore(root).init();
  const events = [];
  const service = await new RoomAgentService({
    roomStore: store,
    aiService: { getPublicProfile: () => ({ id: "test", model: "test", hasSessionKey: true }) },
    onEvent: (event) => events.push(event)
  }).init();
  t.after(() => service.dispose());
  const session = service.requireSession((await service.createSession()).id);
  const state = { assistantMessageId: null, seenUsage: new WeakSet() };
  for (let index = 0; index < 1000; index += 1) {
    await service.handleAgentEvent(session, {}, null, {
      type: "message_update",
      assistantMessageEvent: { type: "text_delta", delta: "x" }
    }, state);
  }
  await service.handleAgentEvent(session, { pi: { contentText: () => "" } }, { state: { messages: [] } }, {
    type: "message_end", message: { role: "assistant", content: [], stopReason: "end" }
  }, state);
  const deltas = events.filter((event) => event.type === "message_delta");
  assert.equal(deltas.map((event) => event.delta).join(""), "x".repeat(1000));
  assert.ok(deltas.length < 50, `received ${deltas.length} IPC deltas`);
  assert.ok(events.findIndex((event) => event.type === "message_finished") > events.findLastIndex((event) => event.type === "message_delta"));
  assert.equal(session.messages.at(-1).content.length, 1000);
});

test("long question answers are not silently truncated and stopped runs stay stopped", async (t) => {
  const dataRoot = await fsp.mkdtemp(path.join(os.tmpdir(), "zhibian-run-ux-"));
  t.after(() => fsp.rm(dataRoot, { recursive: true, force: true }));
  const roomStore = await new RoomStore(dataRoot).init();
  const pi = await import("@earendil-works/pi-ai");
  let ready;
  const started = new Promise((resolve) => { ready = resolve; });
  class WaitingAgent extends FakeAgent {
    async prompt(prompt) {
      this.state.messages.push({ role: 'user', content: prompt, timestamp: Date.now() });
      await this.emit({ type: 'agent_start' });
      await new Promise((resolve) => { this.finish = resolve; ready(); });
      await this.emit({ type: 'agent_end', messages: this.state.messages });
    }
    abort() { this.finish(); }
  }
  const options = { roomStore, aiService: {
    getPublicProfile: () => ({ model: 'fake', hasSessionKey: true }),
    createAgentRuntime: async () => ({ pi, model: { id: 'fake' } })
  }, agentModuleLoader: async () => ({ Agent: WaitingAgent }) };
  const service = await new RoomAgentService(options).init();
  const session = await service.createSession();
  const answer = '需求答案'.repeat(1500);
  await service.send(session.id, answer);
  await started;
  assert.equal(service.getSession(session.id).messages.at(-1).content, answer);
  assert.equal(service.getSession(session.id).runs.at(-1).status, 'working');
  const queued = await service.send(session.id, "补充：保留现有数据，不要重建");
  assert.equal(queued.queued, true);
  assert.match(service.activeAgents.get(session.id).steered.content, /保留现有数据/);
  assert.equal(service.getSession(session.id).messages.at(-1).status, "queued");
  await service.abort(session.id);
  const stopped = await service.waitForIdle(session.id);
  assert.equal(stopped.runs.at(-1).status, 'stopped');
  assert.equal(stopped.runs.at(-1).reportedRequests, 0);
  assert.equal(stopped.runs.at(-1).estimatedCostUsd, null);
  const restored = await new RoomAgentService(options).init();
  assert.equal(restored.getSession(session.id).runs.at(-1).status, 'stopped');
});

test("interrupted approval and runtime startup failures require confirmation again", async (t) => {
  const dataRoot = await fsp.mkdtemp(path.join(os.tmpdir(), "zhibian-plan-restart-"));
  t.after(() => fsp.rm(dataRoot, { recursive: true, force: true }));
  const roomStore = await new RoomStore(dataRoot).init();
  const options = { roomStore, aiService: {
    getPublicProfile: () => ({ model: "fake", hasSessionKey: true }),
    createAgentRuntime: async () => { throw new Error("模拟模型初始化失败"); }
  } };
  const service = await new RoomAgentService(options).init();
  const created = await service.createSession();
  const session = service.requireSession(created.id);
  session.workflow = { phase: "implementing", answered: true, plan: { ...testPlan, id: "plan-interrupted" }, approvedPlanId: "plan-interrupted" };
  await service.persist(session);
  const restored = await new RoomAgentService(options).init();
  assert.equal(restored.getSession(created.id).workflow.phase, "review");
  await restored.send(created.id, { approvePlanId: "plan-interrupted" });
  const failed = await restored.waitForIdle(created.id);
  assert.equal(failed.status, "error");
  assert.equal(failed.workflow.phase, "review");
  assert.equal(failed.workflow.approvedPlanId, "plan-interrupted");
  assert.match(failed.error, /初始化失败/);
  assert.equal(restored.activeRuns.size, 0);
  restored.run = async () => {};
  await restored.send(created.id, "为什么安装失败了？");
  restored.activeRuns.delete(created.id);
  assert.equal(restored.getSession(created.id).workflow.plan.id, "plan-interrupted");
  assert.equal(restored.getSession(created.id).workflow.approvedPlanId, "plan-interrupted");
  assert.equal(restored.getSession(created.id).workflow.phase, "review");
  await restored.send(created.id, "继续安装");
  restored.activeRuns.delete(created.id);
  assert.equal(restored.getSession(created.id).workflow.phase, "implementing");
  assert.equal(restored.getSession(created.id).workflow.approvedPlanId, "plan-interrupted");
});

test("each room Agent session persists and uses its selected programming model", async (t) => {
  const dataRoot = await fsp.mkdtemp(path.join(os.tmpdir(), "zhibian-agent-model-"));
  t.after(() => fsp.rm(dataRoot, { recursive: true, force: true }));
  const roomStore = await new RoomStore(dataRoot).init();
  const pi = await import("@earendil-works/pi-ai");
  const profiles = new Map([
    ["profile-fast", {
      id: "profile-fast",
      providerId: "xiaomi-token-plan-cn",
      name: "MiMo Token Plan（中国）",
      label: "MiMo 快速",
      model: "mimo-v2.5",
      baseUrl: "https://example.invalid",
      hasSessionKey: true
    }],
    ["profile-pro", {
      id: "profile-pro",
      providerId: "xiaomi-token-plan-cn",
      name: "MiMo Token Plan（中国）",
      label: "MiMo Pro",
      model: "mimo-v2.5-pro",
      baseUrl: "https://example.invalid",
      hasSessionKey: true
    }]
  ]);
  const runtimeOptions = [];
  const aiService = {
    getPublicProfile: (profileId = "profile-fast") => profiles.get(profileId) || null,
    getModelCapabilities: async (profileId) => ({
      profileId,
      model: profiles.get(profileId).model,
      input: ["text"],
      supportsImages: false,
      supportsReasoning: true
    }),
    createAgentRuntime: async (options) => {
      runtimeOptions.push(options);
      const profile = profiles.get(options.profileId || "profile-fast");
      return {
        pi,
        model: { id: profile.model, maxTokens: 16000 },
        streamFn: () => { throw new Error("fake agent does not call streamFn"); }
      };
    }
  };
  const agentOptions = [];
  class ConfiguredFakeAgent extends FakeAgent {
    constructor(agentOptionsInput) { super(agentOptionsInput); agentOptions.push(agentOptionsInput); }
  }
  const options = {
    roomStore,
    aiService,
    gitService: { captureRoom: async () => {} },
    agentModuleLoader: async () => ({ Agent: ConfiguredFakeAgent })
  };
  const service = await new RoomAgentService(options).init();
  const created = await service.createSession({ profileId: "profile-fast" });
  assert.equal(created.profileId, "profile-fast");
  assert.equal(created.provider.model, "mimo-v2.5");
  const switched = await service.setSessionModel(created.id, "profile-pro");
  assert.equal(switched.profileId, "profile-pro");
  assert.equal(switched.provider.model, "mimo-v2.5-pro");
  await sendApproved(service, created.id, "创建一个问题跟踪中心");
  const completed = await service.waitForIdle(created.id);
  assert.equal(completed.status, "idle", completed.error);
  assert.equal(agentOptions.at(-1).initialState.thinkingLevel, "medium");
  assert.equal(agentOptions.at(-1).toolExecution, "parallel");
  assert.equal(agentOptions.at(-1).initialState.tools.some((tool) => ["build_room", "build_3d_room", "draft_custom_room"].includes(tool.name)), false);
  assert.equal(runtimeOptions.length, 3);
  assert.deepEqual(runtimeOptions.slice(-1), [{
    maxTokens: 16000,
    timeoutMs: 600000,
    maxRetries: 2,
    profileId: "profile-pro"
  }]);

  const restored = await new RoomAgentService(options).init();
  assert.equal(restored.getSession(created.id).profileId, "profile-pro");
  assert.equal(restored.getSession(created.id).provider.model, "mimo-v2.5-pro");
  await assert.rejects(() => restored.setSessionModel(created.id, "missing-profile"), /不存在/);
});

test("Pi Agent room session builds, updates, streams events and survives restart", async (t) => {
  const dataRoot = await fsp.mkdtemp(path.join(os.tmpdir(), "zhibian-agent-"));
  t.after(() => fsp.rm(dataRoot, { recursive: true, force: true }));
  const roomStore = await new RoomStore(dataRoot).init();
  const pi = await import("@earendil-works/pi-ai");
  const events = [];
  const checkpoints = [];
  const aiService = {
    getPublicProfile: () => ({ providerId: "xiaomi-token-plan-cn", name: "MiMo Token Plan（中国）", model: "mimo-v2.5", baseUrl: "https://example.invalid", hasSessionKey: true }),
    createAgentRuntime: async () => ({ pi, model: { id: "mimo-v2.5", maxTokens: 8192 }, streamFn: () => { throw new Error("fake agent does not call streamFn"); } })
  };
  const options = {
    roomStore,
    aiService,
    gitService: { captureRoom: async (roomId, label, metadata) => checkpoints.push({ roomId, label, metadata }) },
    onEvent: (event) => events.push(event),
    agentModuleLoader: async () => ({ Agent: FakeAgent })
  };
  const service = await new RoomAgentService(options).init();
  const created = await service.createSession();
  const accepted = await sendApproved(service, created.id, "做一个有统计、图表、搜索和 Excel 导出的项目问题跟踪中心");
  assert.equal(accepted.accepted, true);
  const first = await service.waitForIdle(created.id);
  assert.equal(first.status, "idle", first.error);
  assert.equal(first.room.name, "项目问题跟踪中心");
  assert.equal(first.room.version, "1.0.0");
  assert.equal(first.room.embeddedDependencies.length, 0);
  assert.equal(first.room.grantedPermissions.network?.length || 0, 0);
  assert.ok(first.messages.some((message) => message.role === "assistant"));
  assert.ok(first.steps.some((step) => step.toolName === "install_custom_room" && step.status === "success"));
  assert.ok(events.some((event) => event.type === "message_delta"));
  assert.ok(events.some((event) => event.type === "tool_updated"));
  assert.ok(events.some((event) => event.type === "room_ready"));
  assert.equal(first.runs.length, 3);
  const buildUsage = first.runs.at(-1);
  assert.equal(buildUsage.requests, 2);
  assert.equal(buildUsage.missingUsage, 1);
  assert.equal(buildUsage.tokens.totalTokens, 150);
  assert.equal(buildUsage.reportedFields.input, 1);
  assert.equal(buildUsage.estimatedCostUsd, null);
  assert.equal(buildUsage.status, "complete");
  assert.ok(buildUsage.elapsedMs >= 0);
  assert.ok(events.some((event) => event.type === "usage_updated"));

  await service.send(created.id, "保留原数据，再增加风险说明字段");
  const updated = await service.waitForIdle(created.id);
  assert.equal(updated.room.id, first.room.id);
  assert.equal(updated.room.version, "1.0.1");
  assert.equal(updated.room.name, "项目风险与问题中心");
  assert.equal(checkpoints.length, 3);
  assert.deepEqual(checkpoints.map((item) => item.label), ["Agent 创建初始版本", "Agent 修改前", "Agent 修改完成"]);
  assert.deepEqual(checkpoints.map((item) => item.metadata.kind), ["generated", "ai-before", "ai-update"]);

  const restoredService = await new RoomAgentService(options).init();
  const restored = restoredService.getSession(created.id);
  assert.equal(restored.roomId, first.room.id);
  assert.deepEqual(restored.runs, updated.runs);
  assert.equal(restored.messages.filter((message) => message.role === "user").length, 4);
  assert.equal(restored.steps.filter((step) => step.status === "success").length, 12);
  assert.equal(await restoredService.unlinkRoom(first.room.id), 1);
  assert.equal(restoredService.getSession(created.id).roomId, null);
});

test("Pi Agent harness freely creates an unsupported 3D billiards room through draft, test and install", async (t) => {
  const dataRoot = await fsp.mkdtemp(path.join(os.tmpdir(), "zhibian-agent-custom-"));
  t.after(() => fsp.rm(dataRoot, { recursive: true, force: true }));
  const roomStore = await new RoomStore(dataRoot).init();
  const gitService = await new GitService(roomStore, getTestGitToolchain()).init();
  const pi = await import("@earendil-works/pi-ai");
  const requestedRuntimeOptions = [];
  const aiService = {
    getPublicProfile: () => ({ providerId: "xiaomi-token-plan-cn", name: "MiMo Token Plan（中国）", model: "mimo-v2.5", baseUrl: "https://example.invalid", hasSessionKey: true }),
    createAgentRuntime: async (options) => {
      requestedRuntimeOptions.push(options);
      return { pi, model: { id: "mimo-v2.5", maxTokens: 16000 }, streamFn: () => { throw new Error("fake agent does not call streamFn"); } };
    }
  };
  const service = await new RoomAgentService({
    roomStore,
    aiService,
    gitService,
    agentModuleLoader: async () => ({ Agent: CustomRoomFakeAgent })
  }).init();
  const session = await service.createSession();
  await sendApproved(service, session.id, "创建一个真正能玩的 3D 台球游戏，不要记分表，也不要套用收集、迷宫或跑酷模板");
  const result = await service.waitForIdle(session.id);
  assert.equal(result.status, "idle", result.error);
  assert.equal(result.room.name, "自由 3D 台球房间");
  assert.deepEqual(result.steps.map((step) => step.toolName), ["begin_custom_room", "write_custom_room_file", "write_custom_room_file", "write_custom_room_file", "test_custom_room", "install_custom_room"]);
  assert.ok(result.steps.every((step) => step.status === "success"));
  assert.equal(result.steps.find(step => step.toolName === "test_custom_room").details.testChecks.every((check) => check.passed), true);
  assert.equal(result.room.hostModules.includes("graphics.three@1"), true);
  assert.deepEqual(result.room.embeddedDependencies, []);
  assert.deepEqual(result.room.grantedPermissions.network || [], []);
  assert.equal(requestedRuntimeOptions.length, 3);
  assert.deepEqual(requestedRuntimeOptions.slice(-1), [{ maxTokens: 16000, timeoutMs: 180000, maxRetries: 2 }]);
  const history = await gitService.listHistory(result.room.id);
  assert.equal(history.checkpoints.length, 1);
  assert.equal(history.checkpoints[0].kind, "generated");
  assert.equal(history.checkpoints[0].label, "Agent 创建初始版本");
  const root = roomStore.getProgramRoot(result.room.id);
  assert.equal(JSON.parse(await fsp.readFile(path.join(root, "app", "room-app.json"), "utf8")).formatVersion, "room-app@1");
  assert.match(await fsp.readFile(path.join(root, "app", "app.js"), "utf8"), /THREE\.WebGLRenderer/);
});

test("a post-install MinGit failure is reported as a warning without losing the installed room", async (t) => {
  const dataRoot = await fsp.mkdtemp(path.join(os.tmpdir(), "zhibian-agent-checkpoint-warning-"));
  t.after(() => fsp.rm(dataRoot, { recursive: true, force: true }));
  const roomStore = await new RoomStore(dataRoot).init();
  const pi = await import("@earendil-works/pi-ai");
  const aiService = {
    getPublicProfile: () => ({ providerId: "xiaomi-token-plan-cn", name: "MiMo Token Plan（中国）", model: "mimo-v2.5", baseUrl: "https://example.invalid", hasSessionKey: true }),
    createAgentRuntime: async () => ({ pi, model: { id: "mimo-v2.5", maxTokens: 16000 }, streamFn: () => { throw new Error("fake agent does not call streamFn"); } })
  };
  const options = {
    roomStore,
    aiService,
    gitService: { captureRoom: async () => { throw new Error("模拟 MinGit 写入失败"); } },
    agentModuleLoader: async () => ({ Agent: CustomRoomFakeAgent })
  };
  const service = await new RoomAgentService(options).init();
  const session = await service.createSession();
  await sendApproved(service, session.id, "创建一个真正能玩的 3D 台球游戏");
  const result = await service.waitForIdle(session.id);
  const installStep = result.steps.find((step) => step.toolName === "install_custom_room");
  assert.equal(result.status, "idle", result.error);
  assert.ok(result.room);
  assert.equal(installStep.status, "success");
  assert.match(installStep.details.checkpointWarning, /模拟 MinGit 写入失败/);
  assert.equal(roomStore.getRoom(result.room.id)?.id, result.room.id);

  const restoredService = await new RoomAgentService(options).init();
  assert.equal(restoredService.getSession(session.id).roomId, result.room.id);
});

test("multimodal room chat stores image files out of transcript and restores Pi image blocks", async (t) => {
  const dataRoot = await fsp.mkdtemp(path.join(os.tmpdir(), "zhibian-agent-image-"));
  t.after(() => fsp.rm(dataRoot, { recursive: true, force: true }));
  const sourceImage = path.join(dataRoot, "界面参考.png");
  const imageBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]);
  await fsp.writeFile(sourceImage, imageBytes);
  const roomStore = await new RoomStore(dataRoot).init();
  const pi = await import("@earendil-works/pi-ai");
  let activeAgent;
  class CapturingVisionAgent extends VisionFakeAgent {
    constructor(options) {
      super(options);
      activeAgent = this;
    }
  }
  const aiService = {
    getPublicProfile: () => ({ providerId: "xiaomi-token-plan-cn", name: "MiMo Token Plan（中国）", model: "mimo-v2.5", baseUrl: "https://example.invalid", hasSessionKey: true }),
    getActiveModelCapabilities: async () => ({ model: "mimo-v2.5", input: ["text", "image"], supportsImages: true }),
    createAgentRuntime: async () => ({
      pi,
      model: { id: "mimo-v2.5", input: ["text", "image"], maxTokens: 16000 },
      streamFn: () => { throw new Error("fake agent does not call streamFn"); }
    })
  };
  const options = {
    roomStore,
    aiService,
    agentModuleLoader: async () => ({ Agent: CapturingVisionAgent })
  };
  const service = await new RoomAgentService(options).init();
  const session = await service.createSession();
  await service.send(session.id, {
    prompt: "按照这张参考图创建房间",
    attachments: [{ path: sourceImage, name: "界面参考.png", type: "image/png", size: imageBytes.length }]
  });
  const result = await service.waitForIdle(session.id);
  assert.equal(result.status, "idle", result.error);
  assert.equal(result.messages[0].attachments.length, 1);
  assert.equal(result.messages[0].attachments[0].name, "界面参考.png");
  assert.equal(activeAgent.receivedImages.length, 1);
  assert.equal(activeAgent.receivedImages[0].type, "image");
  assert.equal(activeAgent.receivedImages[0].mimeType, "image/png");
  assert.equal(Buffer.from(activeAgent.receivedImages[0].data, "base64").equals(imageBytes), true);

  const attachment = await service.getAttachment(session.id, result.messages[0].attachments[0].id);
  assert.match(attachment.dataUrl, /^data:image\/png;base64,/);
  const transcriptText = await fsp.readFile(path.join(dataRoot, "agent-sessions", `${session.id}.json`), "utf8");
  assert.equal(transcriptText.includes(sourceImage), false);
  assert.equal(transcriptText.includes(imageBytes.toString("base64")), false);
  assert.match(transcriptText, /"type": "image_ref"/);

  const restoredService = await new RoomAgentService(options).init();
  const restoredInternal = restoredService.requireSession(session.id);
  const hydrated = await restoredService.hydrateAgentMessages(restoredInternal);
  const restoredImage = hydrated.flatMap((message) => Array.isArray(message.content) ? message.content : []).find((block) => block.type === "image");
  assert.equal(Buffer.from(restoredImage.data, "base64").equals(imageBytes), true);
  const attachmentDirectory = restoredService.attachmentDirectory(session.id);
  await restoredService.deleteSession(session.id);
  await assert.rejects(() => fsp.access(attachmentDirectory));
});

test("room chat rejects images for a text-only model instead of silently dropping them", async (t) => {
  const dataRoot = await fsp.mkdtemp(path.join(os.tmpdir(), "zhibian-agent-text-only-"));
  t.after(() => fsp.rm(dataRoot, { recursive: true, force: true }));
  const sourceImage = path.join(dataRoot, "reference.png");
  await fsp.writeFile(sourceImage, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]));
  const roomStore = await new RoomStore(dataRoot).init();
  const service = await new RoomAgentService({
    roomStore,
    aiService: {
      getPublicProfile: () => ({ providerId: "custom-openai-compatible", name: "内网文本模型", model: "text-only", baseUrl: "http://127.0.0.1", hasSessionKey: false }),
      getActiveModelCapabilities: async () => ({ model: "text-only", input: ["text"], supportsImages: false })
    }
  }).init();
  const session = await service.createSession();
  await assert.rejects(() => service.send(session.id, {
    prompt: "参考这个界面",
    attachments: [{ path: sourceImage, name: "reference.png" }]
  }), /不支持图片输入/);
  assert.equal(service.getSession(session.id).messages.length, 0);
});

test("Agent sessions accept local rooms or shared rooms whose publisher allows AI modification", async t => {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), "zhibian-agent-gate-"));
  t.after(() => fsp.rm(root, { recursive: true, force: true }));
  const store = await new RoomStore(path.join(root, "data")).init();
  const { packDirectory } = require("../src/main/room-package.cjs");
  const buildExternal = async (id, sharing) => {
    const source = path.join(root, `src-${id}`);
    await fsp.mkdir(path.join(source, "app"), { recursive: true });
    await fsp.writeFile(path.join(source, "manifest.json"), JSON.stringify({
      formatVersion: "0.1",
      id,
      name: `外部房间 ${id}`,
      version: "1.0.0",
      runtime: { roomSdk: "1", minimumWorkbench: "0.1.0" },
      entry: "app/index.html",
      permissions: { database: "private" },
      hostModules: [],
      ...(sharing ? { sharing } : {})
    }), "utf8");
    await fsp.writeFile(path.join(source, "app", "index.html"), "<!doctype html><title>t</title>", "utf8");
    const packagePath = path.join(root, `${id}.room`);
    await packDirectory(source, packagePath);
    const inspection = await store.inspectPackage(packagePath, { source: "external" });
    return store.commitImport(inspection.token, ["database.private"]);
  };
  const restricted = await buildExternal("cn.example.restricted");
  const shared = await buildExternal("cn.example.shared", { allowAiModification: true });
  const options = { roomStore: store, aiService: { getPublicProfile: () => ({ id: "test", model: "test", hasSessionKey: true }) } };
  const service = await new RoomAgentService(options).init();
  t.after(() => service.dispose());

  await assert.rejects(service.createSession({ roomId: restricted.id }), /允许修改/);
  await assert.rejects(service.createSession({ roomId: "cn.example.missing" }), /允许修改/);
  const session = await service.createSession({ roomId: shared.id });
  assert.equal(session.roomId, shared.id);
});
