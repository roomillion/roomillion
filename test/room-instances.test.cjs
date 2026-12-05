"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const { RoomStore } = require("../src/main/room-store.cjs");
const { RoomDatabaseService } = require("../src/main/database.cjs");
const { RoomBlobService } = require("../src/main/room-blob-service.cjs");
const { DataBackupService } = require("../src/main/data-backup-service.cjs");
const { INSTANCE_PREFIX } = require("../src/main/room-instance-registry.cjs");
const { RoomInstanceRegistry } = require("../src/main/room-instance-registry.cjs");

async function fixture(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "room-instances-"));
  const store = await new RoomStore(root).init();
  const room = await store.installPackage(path.resolve(__dirname, "../resources/examples/inventory.room"));
  const db = await new RoomDatabaseService(store).init();
  const blobs = new RoomBlobService(store);
  t.after(async () => { await blobs.dispose(); await db.closeAll(); await fs.rm(root, { recursive: true, force: true }); });
  return { root, store, room, db, blobs };
}

test("malformed persisted page registries cannot redirect data directories", async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "room-instance-invalid-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  for (const state of [
    { version: 1, instances: [], titles: {}, counters: {} },
    { version: 1, instances: { [INSTANCE_PREFIX + "a".repeat(32)]: { id: INSTANCE_PREFIX + "a".repeat(32), roomId: "../outside", number: 2 } }, titles: {}, counters: {} },
    { version: 1, instances: {}, titles: {}, counters: { "test.room": -1 } }
  ]) {
    await fs.writeFile(path.join(root, "room-instances.json"), JSON.stringify(state));
    await assert.rejects(new RoomInstanceRegistry(root).init(), /无效/);
  }
});

test("room copies share code and grants while storage, blobs and saved names stay independent across restart", async t => {
  const { root, store, room, db, blobs } = await fixture(t);
  const [a, b] = await Promise.all([store.createRoomInstance(room.id), store.createRoomInstance(room.id)]);
  assert.notEqual(a.id, b.id);
  assert.deepEqual([a.instanceNumber, b.instanceNumber], [2, 3]);
  assert.equal(store.listRooms().length, 1);
  assert.equal(store.getProgramRoot(a.id), store.getProgramRoot(room.id));
  assert.notEqual(store.getDataRoot(a.id), store.getDataRoot(room.id));
  assert.notEqual(store.getDataRoot(a.id), store.getDataRoot(b.id));
  await db.storageSet(room.id, "document", "原房间");
  assert.equal(await db.storageGet(a.id, "document"), null);
  await db.storageSet(a.id, "document", "书 A");
  await db.storageSet(b.id, "document", "书 B");
  const blob = await blobs.put(a.id, { name: "a.txt", mimeType: "text/plain" }, Buffer.from("synthetic"));
  await assert.rejects(blobs.read(b.id, blob.id, {}));
  assert.equal((await blobs.list(b.id)).length, 0);
  assert.equal(store.hasPermission(a.id, "database"), true);
  await store.setRoomPermissions(room.id, ["database.private"]);
  assert.equal(store.hasPermission(a.id, "files", "export"), false);
  assert.equal(store.getPermissionDetails(b.id).room.id, b.id);
  await store.renameRoomPage(a.id, "处理书 A");
  await store.renameRoomPage(room.id, "我的台账");
  await db.closeAll();
  const restored = await new RoomStore(root).init();
  assert.equal(restored.getRoom(a.id).pageName, "处理书 A");
  assert.equal(restored.listRooms()[0].pageName, "我的台账");
  assert.equal(restored.getRoom(room.id).name, room.name);
  const nextDb = await new RoomDatabaseService(restored).init();
  try {
    assert.equal(await nextDb.storageGet(a.id, "document"), "书 A");
    assert.equal(await nextDb.storageGet(b.id, "document"), "书 B");
    assert.equal(await nextDb.storageGet(room.id, "document"), "原房间");
  } finally { await nextDb.closeAll(); }
});

test("invalid pages and names fail before mutation; deleting one copy preserves siblings and original data", async t => {
  const { store, room, db } = await fixture(t);
  await assert.rejects(store.createRoomInstance("../escape"));
  await assert.rejects(store.createRoomInstance("missing.room"), /不存在/);
  await assert.rejects(store.createRoomInstance("constructor"), /不存在/);
  const a = await store.createRoomInstance(room.id), b = await store.createRoomInstance(a.id);
  for (const value of [null, "", " \n", "x".repeat(81), "bad\0name"]) await assert.rejects(store.renameRoomPage(a.id, value));
  const forged = INSTANCE_PREFIX + "0".repeat(32);
  assert.equal(store.getRoom(forged), null);
  assert.throws(() => store.getDataRoot(forged), /不存在/);
  await assert.rejects(store.deleteRoomInstance(room.id), /不存在/);
  await assert.rejects(store.deleteRoom(a.id), /删除这一份/);
  await db.storageSet(b.id, "kept", "yes");
  await store.deleteRoomInstance(a.id);
  assert.equal(store.getRoom(a.id), null);
  assert.equal(await db.storageGet(b.id, "kept"), "yes");
  assert.ok(store.getRoom(room.id));
  const c = await store.createRoomInstance(room.id);
  assert.equal(c.instanceNumber, 4);
});

test("copy export preserves the installed package identity and includes only that copy's data", async t => {
  const { root, store, room, db, blobs } = await fixture(t);
  const copy = await store.createRoomInstance(room.id);
  await db.storageSet(room.id, "source", "original must not leak");
  await db.storageSet(copy.id, "source", "copy data");
  await blobs.put(copy.id, { name: "copy.txt", mimeType: "text/plain" }, Buffer.from("copy artifact"));
  const transfer = await new DataBackupService(store, db).init();
  const target = await new RoomStore(path.join(root, "receiver")).init();
  const targetDb = await new RoomDatabaseService(target).init();
  const receiver = await new DataBackupService(target, targetDb).init();
  try {
    for (const password of ["", "test-password-123"]) {
      const file = path.join(root, password ? "protected.room" : "copy.room");
      await transfer.createRoomTransfer(copy.id, { includeData: true, password }, file);
      let inspection = await receiver.inspectRoomTransfer(file);
      if (password) inspection = await receiver.unlockRoomTransfer(inspection.token, password);
      assert.equal(inspection.room.id, room.id);
      const installed = await target.commitImport(inspection.token, inspection.defaultSelectedKeys);
      await receiver.completeRoomTransferImport(inspection.token, installed.id);
      assert.equal(await targetDb.storageGet(room.id, "source"), "copy data");
      assert.equal((await new RoomBlobService(target).list(room.id))[0].name, "copy.txt");
    }
  } finally { await targetDb.closeAll(); }
});

test("closing blob writes and uninstalling retained copies do not damage other pages", async t => {
  const { root, store, room, db, blobs } = await fixture(t);
  const a = await store.createRoomInstance(room.id), b = await store.createRoomInstance(room.id);
  const first = await blobs.begin(a.id, { name: "a.txt" }), second = await blobs.begin(b.id, { name: "b.txt" });
  await blobs.closeRoom(a.id);
  await assert.rejects(blobs.write(a.id, first.token, Buffer.from("closed")), /不存在或已关闭/);
  await blobs.write(b.id, second.token, Buffer.from("still running"));
  const saved = await blobs.finish(b.id, second.token);
  assert.equal((await blobs.read(b.id, saved.id, {})).data.length, 13);
  await db.storageSet(b.id, "kept", "reinstall");
  await db.closeAll();
  await store.deleteRoom(room.id);
  assert.equal(store.listRoomInstances().length, 0);
  await store.installPackage(path.resolve(__dirname, "../resources/examples/inventory.room"));
  assert.equal(store.listRoomInstances().length, 2);
  assert.equal(await db.storageGet(b.id, "kept"), "reinstall");
  await db.closeAll();
  await store.deleteRoom(room.id, { deleteData: true });
  assert.equal(store.instances.list().length, 0);
  assert.equal(await fs.stat(path.join(root, "rooms", room.id)).then(() => true, () => false), false);
});
