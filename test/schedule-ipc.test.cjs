"use strict";
const test = require("node:test"), assert = require("node:assert/strict"), fs = require("node:fs"), path = require("node:path"), vm = require("node:vm");
const { createRequire } = require("node:module");
const { keysForPermissions, permissionsForKeys } = require("../src/main/permission-service.cjs");
const { validateManifest } = require("../src/main/manifest.cjs");
test("schedule IPC derives ownership from sender, rejects rooms and subframes at workbench endpoints, and checks grants", async () => {
  const handlers = new Map(), filename = path.resolve(__dirname, "../src/main/ipc.cjs"), module = { exports: {} }, seen = [], localRequire = createRequire(filename);
  vm.runInThisContext(`(function(require,module,exports){${fs.readFileSync(filename, "utf8")}\n})`, { filename })(id => id === "electron" ? { ipcMain: { handle: (key, fn) => handlers.set(key, fn), removeHandler: key => handlers.delete(key) } } : localRequire(id), module, module.exports);
  let granted = true;
  const scheduler = Object.fromEntries(["list", "create", "update", "remove", "runNow", "cancel"].map(method => [method, (...args) => { seen.push({ method, args }); return args[0]; }]));
  const unregister = module.exports.registerIpcHandlers({ scheduler, mainWindow: { webContents: { id: 1 } }, roomStore: { getRoom: id => ({ id, grantedPermissions: granted ? { schedules: ["manage"] } : {} }) }, roomViews: { getRoomIdForSender: id => id === 2 ? "a" : null } });
  const frame = {}, workbench = { sender: { id: 1, mainFrame: frame }, senderFrame: frame }, room = { sender: { id: 2, mainFrame: frame }, senderFrame: frame };
  for (const operation of ["List", "Create", "Update", "Remove", "RunNow", "Cancel"]) {
    assert.equal(await handlers.get(`room:schedule${operation}`)(room, "payload", {}), "room:a");
    assert.equal(await handlers.get(`workbench:schedule${operation}`)(workbench, "payload", {}), "workbench");
    await assert.rejects(Promise.resolve().then(() => handlers.get(`workbench:schedule${operation}`)(room)), /工作台/);
    await assert.rejects(Promise.resolve().then(() => handlers.get(`room:schedule${operation}`)({ ...room, senderFrame: {} })), /主页面/);
  }
  granted = false; await assert.rejects(Promise.resolve().then(() => handlers.get("room:scheduleCreate")(room, {})), /权限/);
  assert.ok(seen.every(item => ["room:a", "workbench"].includes(item.args[0]))); unregister();
});
test("schedule permission must be declared, separately granted and schema checked", () => {
  const manifest = { formatVersion: "0.1", id: "a", name: "a", version: "1.0.0", entry: "app/index.html", runtime: { roomSdk: "1", minimumWorkbench: "0.1.0" }, permissions: { schedules: ["manage"] } };
  assert.deepEqual(validateManifest(manifest).permissions.schedules, ["manage"]);
  assert.deepEqual(keysForPermissions(manifest.permissions), ["schedules.manage"]);
  assert.deepEqual(permissionsForKeys(manifest.permissions, []), {});
  assert.deepEqual(permissionsForKeys(manifest.permissions, ["schedules.manage"]), manifest.permissions);
  assert.throws(() => permissionsForKeys({}, ["schedules.manage"]));
  for (const schedules of [true, ["all"], ["manage", "manage"]]) assert.throws(() => validateManifest({ ...manifest, permissions: { schedules } }));
});
