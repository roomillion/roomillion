"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const { createRequire } = require("node:module");

test("room credential writes and network cancellation derive ownership from the authenticated sender", async () => {
  const handlers = new Map(), calls = [];
  const filename = path.resolve(__dirname, "../src/main/ipc.cjs"), localRequire = createRequire(filename), module = { exports: {} };
  vm.runInThisContext(`(function(require,module,exports){${fs.readFileSync(filename,"utf8")}\n})`, { filename })(id => id === "electron" ? { ipcMain: { handle: (key, fn) => handlers.set(key, fn), removeHandler: () => {} } } : localRequire(id), module, module.exports);
  const first = { id: "cn.test.one" }, second = { id: "cn.test.two" };
  module.exports.registerIpcHandlers({
    mainWindow: { webContents: { id: 1 } }, roomStore: { dataRoot: process.cwd(), getRoom: id => id === first.id ? first : id === second.id ? second : null },
    roomViews: { getRoomIdForSender: id => id === 2 ? first.id : id === 3 ? second.id : null },
    credentialService: { setForRoom: async (room, input) => calls.push({ method: "set", id: room.id, input }), removeForRoom: async (room, alias) => calls.push({ method: "remove", id: room.id, alias }) },
    networkService: { cancel: (room, requestId) => calls.push({ method: "cancel", id: room.id, requestId }) }
  });
  const set = handlers.get("room:credentialSet"), remove = handlers.get("room:credentialRemove"), cancel = handlers.get("room:networkCancel");
  await assert.rejects(set({ sender: { id: 1 } }, {}), /无法识别/);
  await assert.rejects(remove({ sender: { id: 99 } }, "key"), /无法识别/);
  await assert.rejects(cancel({ sender: { id: 99 } }, "req"), /无法识别/);
  const input = { roomId: second.id, alias: "key", value: "synthetic-only" };
  await set({ sender: { id: 2 } }, input);
  await remove({ sender: { id: 3 } }, "key");
  await cancel({ sender: { id: 2 } }, "req");
  assert.deepEqual(calls, [{ method: "set", id: first.id, input }, { method: "remove", id: second.id, alias: "key" }, { method: "cancel", id: first.id, requestId: "req" }]);
});
