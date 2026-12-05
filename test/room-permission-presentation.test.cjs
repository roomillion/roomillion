"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const { permissionsForKeys } = require("../src/main/permission-service.cjs");

const source = fs.readFileSync(path.join(__dirname, "../src/renderer/app.js"), "utf8");
const handler = source.slice(source.indexOf("async function confirmImport(event)"), source.indexOf("async function hideRoomForModal()"));
const selection = source.slice(source.indexOf("function selectedPermissionKeys(root)"), source.indexOf("async function openHome()"));

function setup(keys, install = async () => ({ id: "test.room", name: "测试" })) {
  const inputs = keys.map((key, i) => ({ dataset: { permissionKey: key }, checked: i === 0 }));
  const calls = [], opened = [];
  const elements = {
    confirmImportButton: { disabled: false }, allowAllImportButton: { disabled: false },
    importPermissions: { querySelectorAll: (selector) => selector.endsWith(":checked") ? inputs.filter((input) => input.checked) : inputs },
    importStatus: {}, importDialog: { open: true, close() { this.open = false; } }, examplesDialog: { open: false }
  };
  const context = vm.createContext({ elements, state: { pendingImport: { token: "current-room" } },
    window: { workbench: { confirmImport: async (token, selected) => { calls.push({ token, keys: Array.from(selected) }); return install(); } } },
    setInlineStatus: (target, message) => { target.message = message; }, formatError: (error) => error.message,
    refreshExamples: async () => {}, showToast() {}, openRoom: async (id) => opened.push(id) });
  vm.runInContext(selection + handler, context);
  return { elements, inputs, calls, opened, submit: (all = false) => context.confirmImport({ preventDefault() {}, submitter: all ? elements.allowAllImportButton : elements.confirmImportButton }) };
}

test("allow-all installs once with all current declarations including dependent browser permissions", async () => {
  const requested = { database: "private", files: ["pick", "export"], ai: { roles: ["general"] }, browser: ["navigate", "download"] };
  const keys = ["database.private", "files.pick", "files.export", "ai.general", "browser.navigate", "browser.download"];
  let finish;
  const ui = setup(keys, () => new Promise((resolve) => { finish = resolve; }));
  const pending = ui.submit(true);
  assert.equal(ui.elements.allowAllImportButton.disabled, true);
  await ui.submit(true);
  assert.equal(ui.calls.length, 1);
  assert.deepEqual(ui.calls[0], { token: "current-room", keys });
  assert.deepEqual(permissionsForKeys(requested, ui.calls[0].keys), requested);
  assert.throws(() => permissionsForKeys(requested, [...keys, "files.system"]), /未申请/);
  finish({ id: "test.room", name: "测试" }); await pending;
  assert.deepEqual(ui.opened, ["test.room"]);
  assert.equal(ui.elements.importDialog.open, false);
});

test("normal confirmation keeps individual choices and permission-free rooms still install", async () => {
  const ui = setup(["database.private", "files.pick", "files.export"]);
  ui.inputs[2].checked = true;
  await ui.submit();
  assert.deepEqual(ui.calls[0].keys, ["database.private", "files.export"]);
  const empty = setup([]); await empty.submit(true);
  assert.deepEqual(empty.calls[0].keys, []);
  assert.deepEqual(empty.opened, ["test.room"]);
});

test("failed allow-all can be retried with a revised individual selection", async () => {
  let attempt = 0;
  const ui = setup(["files.pick", "files.export"], async () => {
    if (++attempt === 1) throw new Error("安装失败");
    return { id: "test.room", name: "测试" };
  });
  await ui.submit(true);
  assert.equal(ui.elements.importStatus.message, "安装失败");
  assert.equal(ui.elements.confirmImportButton.disabled, false);
  assert.equal(ui.elements.allowAllImportButton.disabled, false);
  assert.equal(ui.elements.importDialog.open, true);
  ui.inputs[1].checked = false;
  await ui.submit();
  assert.deepEqual(ui.calls[1].keys, ["files.pick"]);
  assert.deepEqual(ui.opened, ["test.room"]);
});
