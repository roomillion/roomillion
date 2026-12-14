"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const { canUseProfile, credentialStatus, importNotices, shouldSubmitAgentPrompt, orderRooms } = require("../src/renderer/workbench-presentation.js");

test("a delayed settings close does not clear a newly reopened AI model editor", () => {
  const source = fs.readFileSync(path.resolve(__dirname, "../src/renderer/app.js"), "utf8");
  const handler = source.match(/elements\.aiUtilityDialog\.addEventListener\("close", \(\) => \{([\s\S]*?)\n\}\);/)[1];
  const state = { editingAiUtilityKind: "intuition", editingAiUtilityProfileId: "second", creatingAiUtilityProfile: true, aiUtilityReturnTarget: "provider" };
  const elements = { aiUtilityDialog: { open: true } }; let restored = 0;
  const context = { state, elements, restoreActiveRoomAfterDialog: () => { restored++; } };
  vm.runInNewContext(`(() => {${handler}})()`, context);
  assert.equal(state.editingAiUtilityProfileId, "second"); assert.equal(restored, 0);
  elements.aiUtilityDialog.open = false;
  vm.runInNewContext(`(() => {${handler}})()`, context);
  assert.equal(state.editingAiUtilityProfileId, null); assert.equal(restored, 1);
});
test("stored credentials are not equated with usable credentials; local anonymous gateways remain supported", () => {
  const profile = { baseUrl: "https://example.test/v1", hasStoredKey: true };
  assert.equal(canUseProfile(profile), false);
  assert.match(credentialStatus(profile), /无法读取/);
  assert.equal(canUseProfile({ ...profile, hasSessionKey: true }), true);
  assert.equal(canUseProfile({ baseUrl: "http://localhost:8000/v1" }), true);
  assert.equal(canUseProfile(null), false);
  assert.match(credentialStatus({ baseUrl: profile.baseUrl }), /缺少密钥/);
});
test("import copy separates program replacement from snapshot replacement for every version change", () => {
  for (const versionChange of ["same", "upgrade", "downgrade", "install"]) {
    for (const protectedPackage of [true, false]) {
      const input = { room: { version: "1.1.0" }, existing: versionChange === "install" ? null : { version: "1.0.0" }, versionChange,
        transfer: { kind: "app-and-data", protected: protectedPackage } };
      const notices = importNotices(input);
      assert.doesNotMatch(notices.program, /保留现有业务数据|不会.*覆盖/);
      assert.match(notices.data, input.existing ? /替换.*不会合并/ : /初始化/);
      assert.equal(notices.button, input.existing ? "安装并替换数据" : "安装并恢复数据");
      assert.match(notices.data, /Blob/);
      const legacy = importNotices({ ...input, transfer: { ...input.transfer, formatVersion: "0.2" } });
      assert.match(legacy.data, /旧版包/);
      assert.doesNotMatch(legacy.data, /随包数据库、Blob/);
      const appOnly = importNotices({ ...input, transfer: { kind: "app-only" } });
      assert.match(appOnly.program, /保留现有业务数据/);
      assert.equal(appOnly.data, "");
    }
  }
});
test("hidden elements stay hidden despite component layout and questionnaire controls stay inline", () => {
  const css = fs.readFileSync(path.join(__dirname, "../src/renderer/styles.css"), "utf8");
  assert.match(css, /\[hidden\]\s*\{\s*display:\s*none\s*!important/);
  assert.match(css, /\.agentQuestionForm \.agentQuestionOption\s*\{\s*display: flex/);
  const html = fs.readFileSync(path.join(__dirname, "../src/renderer/index.html"), "utf8");
  assert.ok(html.indexOf('workbench-presentation.js') < html.indexOf('src="./app.js"'));
  assert.match(html, /id="roomStandby"/);
});
test("room collections remain reachable in a short non-fullscreen window", () => {
  const css = fs.readFileSync(path.join(__dirname, "../src/renderer/styles.css"), "utf8");
  assert.match(css, /\.appShell\s*\{[^}]*height:\s*auto[^}]*min-height:\s*0[^}]*overflow:\s*hidden/s);
  assert.match(css, /\.workspace\s*\{[^}]*min-height:\s*0[^}]*overflow:\s*hidden[^}]*grid-template-rows:\s*68px minmax\(0,\s*1fr\)/s);
  assert.match(css, /\.roomList\s*\{[^}]*flex:\s*1 1 0[^}]*min-height:\s*0[^}]*overflow-y:\s*auto/s);
  assert.match(css, /\.sidebarFooter\s*\{[^}]*flex:\s*0 0 auto/s);
  assert.match(css, /\.homePage\s*\{[^}]*height:\s*100%[^}]*min-height:\s*0[^}]*overflow-y:\s*auto/s);
  assert.match(css, /\.installedRoomsGrid\s*\{[^}]*overflow:\s*visible/s);
  assert.doesNotMatch(css, /\.installedRoomsGrid\s*\{[^}]*max-height/s);
});
test("AI room composer submits on Enter and keeps Shift+Enter for a newline", () => {
  assert.equal(shouldSubmitAgentPrompt({ key: "Enter", shiftKey: false, isComposing: false, keyCode: 13 }), true);
  assert.equal(shouldSubmitAgentPrompt({ key: "Enter", shiftKey: true, isComposing: false, keyCode: 13 }), false);
  assert.equal(shouldSubmitAgentPrompt({ key: "Enter", shiftKey: false, isComposing: true, keyCode: 13 }), false);
  assert.equal(shouldSubmitAgentPrompt({ key: "Enter", shiftKey: false, isComposing: false, keyCode: 229 }), false);
  assert.equal(shouldSubmitAgentPrompt({ key: "a", shiftKey: false, isComposing: false, keyCode: 65 }), false);

  const html = fs.readFileSync(path.join(__dirname, "../src/renderer/index.html"), "utf8");
  assert.match(html, /回车发送，Shift \+ 回车换行/);
  const renderer = fs.readFileSync(path.join(__dirname, "../src/renderer/app.js"), "utf8");
  assert.match(renderer, /commands\.length && event\.key === "Tab"/);
  assert.doesNotMatch(renderer, /\["Tab", "Enter"\]\.includes\(event\.key\)/);
});

test("settings expose one clear room default AI model in both entry points", () => {
  const html = fs.readFileSync(path.join(__dirname, "../src/renderer/index.html"), "utf8");
  const renderer = fs.readFileSync(path.join(__dirname, "../src/renderer/app.js"), "utf8");
  assert.match(html, /id="settingsDefaultRoomModelSelect"/);
  assert.match(html, /id="providerDefaultRoomModelSelect"/);
  assert.match(html, /没有单独选择模型的房间会使用此模型/);
  assert.match(renderer, /window\.workbench\.setActiveProvider\(profileId\)/);
  assert.match(renderer, /房间默认 AI 模型已切换为/);
});

test("AI settings expose separate embedding, rerank and Jev capability configuration", () => {
  const html = fs.readFileSync(path.join(__dirname, "../src/renderer/index.html"), "utf8");
  const renderer = fs.readFileSync(path.join(__dirname, "../src/renderer/app.js"), "utf8");
  const roomPreload = fs.readFileSync(path.join(__dirname, "../src/preload/room-preload.cjs"), "utf8");
  for (const kind of ["embedding", "rerank", "intuition"]) assert.match(html, new RegExp(`data-ai-utility-kind="${kind}"`));
  assert.match(html, /直觉 · Jev/);
  assert.match(renderer, /jev-latest/);
  assert.match(renderer, /saveAiCapabilityProfile/);
  assert.match(roomPreload, /rerank: \(query, documents/);
  assert.match(roomPreload, /intuition: \(state, questions/);
  assert.match(roomPreload, /getCapabilities:/);
});

test("orderRooms applies the persisted drag order, appends unknown rooms, and ignores stale ids", () => {
  const rooms = [
    { id: "cn.a", name: "物资台账" },
    { id: "cn.b", name: "会议行动项" },
    { id: "cn.c", name: "AI 辩论场" }
  ];
  assert.deepEqual(orderRooms(rooms, ["cn.c", "cn.a"]).map(room => room.id), ["cn.c", "cn.a", "cn.b"]);
  assert.deepEqual(orderRooms(rooms, []).map(room => room.id), ["cn.a", "cn.b", "cn.c"]);
  assert.deepEqual(orderRooms(rooms, undefined).map(room => room.id), ["cn.a", "cn.b", "cn.c"]);
  // 陈旧 ID（已卸载房间）被忽略，不影响现存顺序
  assert.deepEqual(orderRooms(rooms, ["cn.gone", "cn.b"]).map(room => room.id), ["cn.b", "cn.a", "cn.c"]);
  // 稳定性：同一 rank 的房间保持原有相对顺序；非法输入回退原序
  assert.deepEqual(orderRooms(rooms, ["cn.b", "cn.b", "cn.a"]).map(room => room.id), ["cn.b", "cn.a", "cn.c"]);
  assert.deepEqual(orderRooms(rooms, "not-an-array").map(room => room.id), ["cn.a", "cn.b", "cn.c"]);
  assert.deepEqual(orderRooms([], ["cn.a"]), []);
  // 返回新数组，不改动入参
  assert.equal(orderRooms(rooms, ["cn.c", "cn.a"]) === rooms, false);
  assert.deepEqual(rooms.map(room => room.id), ["cn.a", "cn.b", "cn.c"]);
});

test("welcome examples hint follows the built-in example catalog count", () => {
  const { EXAMPLE_CATALOG } = require("../src/main/example-catalog.cjs");
  const html = fs.readFileSync(path.join(__dirname, "../src/renderer/index.html"), "utf8");
  const renderer = fs.readFileSync(path.join(__dirname, "../src/renderer/app.js"), "utf8");
  const hint = html.match(/id="welcomeExample"[\s\S]*?<small>([^<]+)<\/small>/);
  assert.ok(hint, "欢迎页体验示例卡片应带数量提示");
  assert.ok(
    hint[1].includes(String(EXAMPLE_CATALOG.length)),
    `静态数量提示应与内置示例数量一致（目录当前 ${EXAMPLE_CATALOG.length} 个），实际文案：“${hint[1]}”`
  );
  // 启动时按实际目录动态同步，新增示例后文案不再漂移
  assert.match(renderer, /welcomeExample small/);
  assert.match(renderer, /从 \$\{state\.examples\.length\} 个内置房间中选择并安装/);
});

test("provider test failures describe known causes in Chinese and keep unknown errors", () => {
  const renderer = fs.readFileSync(path.join(__dirname, "../src/renderer/app.js"), "utf8");
  // 映射函数存在且覆盖已知失败类别
  assert.match(renderer, /function describeProviderTestError\(error\)/);
  assert.match(renderer, /无法建立连接：请检查 API 地址与端口是否正确/);
  assert.match(renderer, /连接超时：服务响应过慢或网络不稳定/);
  assert.match(renderer, /鉴权失败：API Key 无效或缺少权限/);
  assert.match(renderer, /未找到服务或模型：请确认 API 地址与模型 ID 是否正确/);
  // testProvider 失败路径接入映射（不再直出底层英文异常）
  assert.match(renderer, /summary \+ describeProviderTestError\(error\)/);
  assert.doesNotMatch(renderer, /summary \+ formatError\(error\)/);
  // formatError 剥掉 IPC 前缀与 Chromium 的 "Error: " 前缀，文案以中文正文开始
  assert.match(renderer, /\.replace\(\/\^Error: \/,\s*""\)/);
});
