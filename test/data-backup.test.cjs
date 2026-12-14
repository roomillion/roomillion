"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const fsp = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const { pipeline } = require("node:stream/promises");
const yazl = require("yazl");
const { DataBackupService, describeRoomPackageError } = require("../src/main/data-backup-service.cjs");
const { RoomDatabaseService } = require("../src/main/database.cjs");
const { RoomBlobService } = require("../src/main/room-blob-service.cjs");
const { RoomJobService } = require("../src/main/room-job-service.cjs");
const { packDirectory, extractZip, walkFiles, sha256 } = require("../src/main/room-package.cjs");
const { RoomStore } = require("../src/main/room-store.cjs");

async function createInstalledRoom(root, id = "cn.zhibian.backup-test") {
  const source = path.join(root, "source");
  const packagePath = path.join(root, "room.room");
  await fsp.mkdir(path.join(source, "app"), { recursive: true });
  await fsp.writeFile(path.join(source, "manifest.json"), JSON.stringify({
    formatVersion: "0.1",
    id,
    name: "数据备份测试",
    version: "1.0.0",
    runtime: { roomSdk: "1", minimumWorkbench: "0.1.0" },
    entry: "app/index.html",
    permissions: { database: "private", network: [] },
    hostModules: []
  }), "utf8");
  await fsp.writeFile(path.join(source, "app", "index.html"), "<!doctype html><title>backup</title>", "utf8");
  await packDirectory(source, packagePath);
  const store = await new RoomStore(path.join(root, "workbench-data")).init();
  const room = await store.installPackage(packagePath, { source: "local-generated" });
  return { room, store };
}

async function zipFiles(root, destination) {
  const zip = new yazl.ZipFile();
  const completed = pipeline(zip.outputStream, fs.createWriteStream(destination, { flags: "wx" }));
  for (const file of await walkFiles(root)) zip.addFile(file.fullPath, file.relativePath);
  zip.end();
  await completed;
}

test("encrypted zdata restores a room and preserves a pre-restore recovery point", async (t) => {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), "zhibian-data-backup-test-"));
  const { room, store } = await createInstalledRoom(root);
  const database = await new RoomDatabaseService(store).init();
  t.after(async () => {
    await database.closeAll();
    await fsp.rm(root, { recursive: true, force: true });
  });
  const backups = await new DataBackupService(store, database).init();
  await database.run(room.id, "CREATE TABLE records(value TEXT NOT NULL)");
  await database.run(room.id, "INSERT INTO records(value) VALUES(?)", ["ORIGINAL_SECRET_VALUE"]);

  const destination = path.join(root, "room-data.zdata");
  const created = await backups.createBackup(room.id, "correct horse battery", destination);
  assert.equal(created.roomId, room.id);
  const encoded = await fsp.readFile(destination, "utf8");
  assert.doesNotMatch(encoded, /ORIGINAL_SECRET_VALUE/);
  assert.doesNotMatch(encoded, /correct horse battery/);

  await database.run(room.id, "DELETE FROM records");
  await database.run(room.id, "INSERT INTO records(value) VALUES(?)", ["CHANGED_AFTER_BACKUP"]);
  const inspection = await backups.inspectBackup(destination, room.id);
  await assert.rejects(() => backups.restoreBackup(inspection.token, "wrong password"), /密码错误|已损坏/);
  assert.deepEqual(await database.query(room.id, "SELECT value FROM records"), [{ value: "CHANGED_AFTER_BACKUP" }]);

  const restored = await backups.restoreBackup(inspection.token, "correct horse battery");
  assert.equal(restored.backupCreated, true);
  assert.deepEqual(await database.query(room.id, "SELECT value FROM records"), [{ value: "ORIGINAL_SECRET_VALUE" }]);

  const recoveryDirectory = path.join(store.dataRoot, "backups", room.id);
  const recoveryFiles = await fsp.readdir(recoveryDirectory);
  assert.equal(recoveryFiles.filter((name) => name.endsWith("-pre-restore.room.db")).length, 1);
  const points = await backups.listRecoveryPoints(room.id);
  assert.equal(points.length, 1);
  assert.ok(points[0].bytes > 0);
  await assert.rejects(() => backups.readRecoveryPoint(room.id, "../room.db"), /不存在/);
  await assert.rejects(() => backups.readRecoveryPoint("cn.zhibian.other", points[0].name), /不存在/);
  const recovery = await backups.readRecoveryPoint(room.id, points[0].name);
  await backups.restorePlainSnapshot(room.id, recovery);
  assert.deepEqual(await database.query(room.id, "SELECT value FROM records"), [{ value: "CHANGED_AFTER_BACKUP" }]);
});

test("zdata rejects room mismatch and authenticated tampering without changing data", async (t) => {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), "zhibian-data-tamper-test-"));
  const { room, store } = await createInstalledRoom(root);
  const database = await new RoomDatabaseService(store).init();
  t.after(async () => {
    await database.closeAll();
    await fsp.rm(root, { recursive: true, force: true });
  });
  const backups = await new DataBackupService(store, database).init();
  await database.run(room.id, "CREATE TABLE records(value TEXT NOT NULL)");
  await database.run(room.id, "INSERT INTO records(value) VALUES('SAFE_CURRENT_VALUE')");
  const destination = path.join(root, "room-data.zdata");
  await backups.createBackup(room.id, "password-123", destination);

  await assert.rejects(
    () => backups.inspectBackup(destination, "cn.zhibian.different-room"),
    /不能恢复到当前房间/
  );

  const envelope = JSON.parse(await fsp.readFile(destination, "utf8"));
  const first = envelope.payload[0];
  envelope.payload = `${first === "A" ? "B" : "A"}${envelope.payload.slice(1)}`;
  const tamperedPath = path.join(root, "tampered.zdata");
  await fsp.writeFile(tamperedPath, JSON.stringify(envelope), "utf8");
  const inspection = await backups.inspectBackup(tamperedPath, room.id);
  await assert.rejects(() => backups.restoreBackup(inspection.token, "password-123"), /密码错误|已损坏/);
  assert.deepEqual(await database.query(room.id, "SELECT value FROM records"), [{ value: "SAFE_CURRENT_VALUE" }]);
});

test("zdata enforces password policy before writing", async (t) => {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), "zhibian-data-password-test-"));
  const { room, store } = await createInstalledRoom(root);
  const database = await new RoomDatabaseService(store).init();
  t.after(async () => {
    await database.closeAll();
    await fsp.rm(root, { recursive: true, force: true });
  });
  const backups = await new DataBackupService(store, database).init();
  const destination = path.join(root, "weak.zdata");
  await assert.rejects(() => backups.createBackup(room.id, "short", destination), /8-128/);
  await assert.rejects(() => fsp.access(destination));
});

test("zdata export refuses low disk space without replacing an existing file", async (t) => {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), "zhibian-data-disk-export-test-"));
  const { room, store } = await createInstalledRoom(root);
  const database = await new RoomDatabaseService(store).init();
  t.after(async () => {
    await database.closeAll();
    await fsp.rm(root, { recursive: true, force: true });
  });
  const backups = await new DataBackupService(store, database, {
    getAvailableBytes: async () => 0n
  }).init();
  const destination = path.join(root, "existing.zdata");
  await fsp.writeFile(destination, "KEEP_EXISTING_BACKUP", "utf8");
  await assert.rejects(
    () => backups.createBackup(room.id, "password-123", destination),
    /磁盘可用空间不足/
  );
  assert.equal(await fsp.readFile(destination, "utf8"), "KEEP_EXISTING_BACKUP");
});

test("zdata restore refuses low disk space without changing current data", async (t) => {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), "zhibian-data-disk-restore-test-"));
  const { room, store } = await createInstalledRoom(root);
  const database = await new RoomDatabaseService(store).init();
  t.after(async () => {
    await database.closeAll();
    await fsp.rm(root, { recursive: true, force: true });
  });
  await database.run(room.id, "CREATE TABLE records(value TEXT NOT NULL)");
  await database.run(room.id, "INSERT INTO records(value) VALUES('BACKED_UP')");
  const destination = path.join(root, "room-data.zdata");
  const normalBackups = await new DataBackupService(store, database).init();
  await normalBackups.createBackup(room.id, "password-123", destination);
  await database.run(room.id, "DELETE FROM records");
  await database.run(room.id, "INSERT INTO records(value) VALUES('CURRENT_SAFE_DATA')");

  const lowSpaceBackups = await new DataBackupService(store, database, {
    getAvailableBytes: async () => 0n
  }).init();
  const inspection = await lowSpaceBackups.inspectBackup(destination, room.id);
  await assert.rejects(
    () => lowSpaceBackups.restoreBackup(inspection.token, "password-123"),
    /磁盘可用空间不足/
  );
  assert.deepEqual(await database.query(room.id, "SELECT value FROM records"), [{ value: "CURRENT_SAFE_DATA" }]);
});

test("zdata migrates equivalent data between two independent workbench data roots", async (t) => {
  const rootA = await fsp.mkdtemp(path.join(os.tmpdir(), "zhibian-data-source-root-"));
  const rootB = await fsp.mkdtemp(path.join(os.tmpdir(), "zhibian-data-target-root-"));
  const source = await createInstalledRoom(rootA, "cn.zhibian.cross-root");
  const target = await createInstalledRoom(rootB, "cn.zhibian.cross-root");
  const sourceDatabase = await new RoomDatabaseService(source.store).init();
  const targetDatabase = await new RoomDatabaseService(target.store).init();
  t.after(async () => {
    await sourceDatabase.closeAll();
    await targetDatabase.closeAll();
    await fsp.rm(rootA, { recursive: true, force: true });
    await fsp.rm(rootB, { recursive: true, force: true });
  });

  await sourceDatabase.run(source.room.id, "CREATE TABLE records(value TEXT NOT NULL)");
  await sourceDatabase.run(source.room.id, "INSERT INTO records(value) VALUES('FROM_INDEPENDENT_ROOT_A')");
  await targetDatabase.run(target.room.id, "CREATE TABLE records(value TEXT NOT NULL)");
  await targetDatabase.run(target.room.id, "INSERT INTO records(value) VALUES('OLD_ROOT_B_VALUE')");
  const packagePath = path.join(rootA, "cross-root.zdata");
  const sourceBackups = await new DataBackupService(source.store, sourceDatabase).init();
  await sourceBackups.createBackup(source.room.id, "password-123", packagePath);

  const targetBackups = await new DataBackupService(target.store, targetDatabase).init();
  const inspection = await targetBackups.inspectBackup(packagePath, target.room.id);
  const restored = await targetBackups.restoreBackup(inspection.token, "password-123");
  assert.equal(restored.backupCreated, true);
  assert.deepEqual(await targetDatabase.query(target.room.id, "SELECT value FROM records"), [{ value: "FROM_INDEPENDENT_ROOT_A" }]);
  assert.notEqual(source.store.dataRoot, target.store.dataRoot);
});

test("plain app-only export remains a compatible .room", async (t) => {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), "zhibian-transfer-app-plain-"));
  const source = await createInstalledRoom(root, "cn.zhibian.transfer-app-plain");
  const database = await new RoomDatabaseService(source.store).init();
  t.after(async () => {
    await database.closeAll();
    await fsp.rm(root, { recursive: true, force: true });
  });
  const transfers = await new DataBackupService(source.store, database).init();
  const output = path.join(root, "app-only.room");
  const exported = await transfers.createRoomTransfer(source.room.id, { includeData: false, password: "" }, output);
  assert.equal(exported.mode, "app-only");
  assert.equal(exported.protected, false);
  const inspection = await transfers.inspectRoomTransfer(output);
  assert.equal(inspection.locked, undefined);
  assert.equal(inspection.transfer, undefined);
  assert.equal(inspection.room.id, source.room.id);
  await source.store.cancelImport(inspection.token);

  const legacyOutput = path.join(root, "legacy-app-only.zroom");
  await fsp.copyFile(output, legacyOutput);
  const legacyInspection = await transfers.inspectRoomTransfer(legacyOutput);
  assert.equal(legacyInspection.room.id, source.room.id);
  await source.store.cancelImport(legacyInspection.token);
});

test("password can protect an app-only .room and wrong passwords keep it locked", async (t) => {
  const sourceRoot = await fsp.mkdtemp(path.join(os.tmpdir(), "zhibian-transfer-app-protected-source-"));
  const targetRoot = await fsp.mkdtemp(path.join(os.tmpdir(), "zhibian-transfer-app-protected-target-"));
  const source = await createInstalledRoom(sourceRoot, "cn.zhibian.transfer-app-protected");
  const sourceDatabase = await new RoomDatabaseService(source.store).init();
  const targetStore = await new RoomStore(path.join(targetRoot, "workbench-data")).init();
  const targetDatabase = await new RoomDatabaseService(targetStore).init();
  t.after(async () => {
    await sourceDatabase.closeAll();
    await targetDatabase.closeAll();
    await fsp.rm(sourceRoot, { recursive: true, force: true });
    await fsp.rm(targetRoot, { recursive: true, force: true });
  });
  const output = path.join(sourceRoot, "app-only-protected.room");
  const sourceTransfers = await new DataBackupService(source.store, sourceDatabase).init();
  const exported = await sourceTransfers.createRoomTransfer(source.room.id, {
    includeData: false,
    password: "app-password"
  }, output);
  assert.equal(exported.protected, true);
  const targetTransfers = await new DataBackupService(targetStore, targetDatabase).init();
  const locked = await targetTransfers.inspectRoomTransfer(output);
  assert.equal(locked.locked, true);
  assert.equal(locked.transfer.kind, "app-only");
  await assert.rejects(() => targetTransfers.unlockRoomTransfer(locked.token, "wrong-password"), /密码错误|已损坏/);
  assert.equal(targetTransfers.pendingEncryptedTransfers.size, 1);
  const inspection = await targetTransfers.unlockRoomTransfer(locked.token, "app-password");
  assert.equal(inspection.transfer.protected, true);
  const installed = await targetStore.commitImport(inspection.token, inspection.defaultSelectedKeys);
  const completion = await targetTransfers.completeRoomTransferImport(inspection.token, installed.id);
  assert.equal(completion.kind, "app-only");
  assert.equal(targetTransfers.pendingEncryptedTransfers.size, 0);
  assert.equal(targetTransfers.pendingRoomBundles.size, 0);
});

for (const protectedTransfer of [false, true]) {
  test(`app-and-data uses .room and restores data ${protectedTransfer ? "with" : "without"} a password`, async (t) => {
    const suffix = protectedTransfer ? "protected" : "plain";
    const sourceRoot = await fsp.mkdtemp(path.join(os.tmpdir(), `zhibian-transfer-data-${suffix}-source-`));
    const targetRoot = await fsp.mkdtemp(path.join(os.tmpdir(), `zhibian-transfer-data-${suffix}-target-`));
    const source = await createInstalledRoom(sourceRoot, `cn.zhibian.transfer-data-${suffix}`);
    const sourceDatabase = await new RoomDatabaseService(source.store).init();
    const targetStore = await new RoomStore(path.join(targetRoot, "workbench-data")).init();
    const targetDatabase = await new RoomDatabaseService(targetStore).init();
    t.after(async () => {
      await sourceDatabase.closeAll();
      await targetDatabase.closeAll();
      await fsp.rm(sourceRoot, { recursive: true, force: true });
      await fsp.rm(targetRoot, { recursive: true, force: true });
    });
    await sourceDatabase.run(source.room.id, "CREATE TABLE records(value TEXT NOT NULL)");
    await sourceDatabase.run(source.room.id, "INSERT INTO records(value) VALUES('TRANSFERRED_DATA')");
    const sourceBlobs = new RoomBlobService(source.store);
    const sourceJobs = new RoomJobService(source.store);
    const page = await sourceBlobs.put(source.room.id, { name: "第001页.png", mimeType: "image/png" }, Buffer.from("FAKE_SCAN_PAGE"));
    const markdown = await sourceBlobs.put(source.room.id, { name: "整本书.md", mimeType: "text/markdown", kind: "artifact" }, "# 测试书籍\n");
    const job = await sourceJobs.create(source.room.id, { type: "ocr", payload: { pageId: page.id }, total: 1 });
    await sourceJobs.transition(source.room.id, job.id, { state: "running", checkpoint: { done: 0 } });
    await fsp.writeFile(path.join(source.store.getDataRoot(source.room.id), "files", "private-note.txt"), "MIGRATED_FILE", "utf8");
    const output = path.join(sourceRoot, `app-and-data-${suffix}.room`);
    const sourceTransfers = await new DataBackupService(source.store, sourceDatabase).init();
    const exported = await sourceTransfers.createRoomTransfer(source.room.id, {
      includeData: true,
      password: protectedTransfer ? "data-password" : ""
    }, output);
    assert.equal(path.extname(exported.path), ".room");
    assert.equal(exported.mode, "app-and-data");
    assert.equal(exported.protected, protectedTransfer);
    assert.ok(exported.dataBytes > 0);
    const raw = (await fsp.readFile(output)).toString("latin1");
    if (protectedTransfer) assert.doesNotMatch(raw, /TRANSFERRED_DATA|data-password/);

    const targetTransfers = await new DataBackupService(targetStore, targetDatabase).init();
    const initial = await targetTransfers.inspectRoomTransfer(output);
    assert.equal(Boolean(initial.locked), protectedTransfer);
    const inspection = protectedTransfer
      ? await targetTransfers.unlockRoomTransfer(initial.token, "data-password")
      : initial;
    assert.equal(inspection.transfer.kind, "app-and-data");
    assert.equal(inspection.transfer.protected, protectedTransfer);
    assert.equal(inspection.transfer.data.encrypted, protectedTransfer);
    const installed = await targetStore.commitImport(inspection.token, inspection.defaultSelectedKeys);
    const completion = await targetTransfers.completeRoomTransferImport(inspection.token, installed.id);
    assert.equal(completion.kind, "data-restored");
    assert.deepEqual(
      await targetDatabase.query(installed.id, "SELECT value FROM records"),
      [{ value: "TRANSFERRED_DATA" }]
    );
    const targetBlobs = new RoomBlobService(targetStore);
    const targetJobs = new RoomJobService(targetStore);
    assert.deepEqual((await targetBlobs.list(installed.id)).map((item) => item.id).sort(), [page.id, markdown.id].sort());
    assert.equal(Buffer.from((await targetBlobs.read(installed.id, page.id)).data).toString(), "FAKE_SCAN_PAGE");
    assert.equal(Buffer.from((await targetBlobs.read(installed.id, markdown.id)).data).toString(), "# 测试书籍\n");
    assert.deepEqual((await targetJobs.get(installed.id, job.id)).checkpoint, { done: 0 });
    assert.equal(await fsp.readFile(path.join(targetStore.getDataRoot(installed.id), "files", "private-note.txt"), "utf8"), "MIGRATED_FILE");
  });
}

test("app-and-data replaces prior blobs and rolls them back when database restore fails", async (t) => {
  const sourceRoot = await fsp.mkdtemp(path.join(os.tmpdir(), "zhibian-transfer-replace-source-"));
  const targetRoot = await fsp.mkdtemp(path.join(os.tmpdir(), "zhibian-transfer-replace-target-"));
  const id = "cn.zhibian.transfer-replace";
  const source = await createInstalledRoom(sourceRoot, id);
  const target = await createInstalledRoom(targetRoot, id);
  const sourceDatabase = await new RoomDatabaseService(source.store).init();
  const targetDatabase = await new RoomDatabaseService(target.store).init();
  t.after(async () => {
    await sourceDatabase.closeAll();
    await targetDatabase.closeAll();
    await fsp.rm(sourceRoot, { recursive: true, force: true });
    await fsp.rm(targetRoot, { recursive: true, force: true });
  });
  await sourceDatabase.run(id, "CREATE TABLE records(value TEXT NOT NULL)");
  await sourceDatabase.run(id, "INSERT INTO records(value) VALUES('NEW_DATA')");
  await targetDatabase.run(id, "CREATE TABLE records(value TEXT NOT NULL)");
  await targetDatabase.run(id, "INSERT INTO records(value) VALUES('OLD_DATA')");
  const sourceBlobs = new RoomBlobService(source.store);
  const targetBlobs = new RoomBlobService(target.store);
  const fresh = await sourceBlobs.put(id, { name: "new.md", kind: "artifact" }, "NEW_BLOB");
  const stale = await targetBlobs.put(id, { name: "old.md", kind: "artifact" }, "OLD_BLOB");
  const exportedPath = path.join(sourceRoot, "replace.room");
  const sourceTransfers = await new DataBackupService(source.store, sourceDatabase).init();
  const targetTransfers = await new DataBackupService(target.store, targetDatabase).init();
  await sourceTransfers.createRoomTransfer(id, { includeData: true }, exportedPath);

  let inspection = await targetTransfers.inspectRoomTransfer(exportedPath);
  await target.store.commitImport(inspection.token, inspection.defaultSelectedKeys);
  const originalReplace = targetDatabase.replaceSnapshot.bind(targetDatabase);
  targetDatabase.replaceSnapshot = async () => { throw new Error("INJECTED_RESTORE_FAILURE"); };
  await assert.rejects(() => targetTransfers.completeRoomTransferImport(inspection.token, id), /INJECTED_RESTORE_FAILURE/);
  targetDatabase.replaceSnapshot = originalReplace;
  assert.deepEqual(await targetDatabase.query(id, "SELECT value FROM records"), [{ value: "OLD_DATA" }]);
  assert.deepEqual((await targetBlobs.list(id)).map((item) => item.id), [stale.id]);
  assert.equal(Buffer.from((await targetBlobs.read(id, stale.id)).data).toString(), "OLD_BLOB");

  inspection = await targetTransfers.inspectRoomTransfer(exportedPath);
  await target.store.commitImport(inspection.token, inspection.defaultSelectedKeys);
  await targetTransfers.completeRoomTransferImport(inspection.token, id);
  assert.deepEqual(await targetDatabase.query(id, "SELECT value FROM records"), [{ value: "NEW_DATA" }]);
  assert.deepEqual((await targetBlobs.list(id)).map((item) => item.id), [fresh.id]);
  assert.equal(Buffer.from((await targetBlobs.read(id, fresh.id)).data).toString(), "NEW_BLOB");
});

test("legacy 0.2 app-and-data transfers remain importable without replacing newer data files", async (t) => {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), "zhibian-transfer-legacy-"));
  const source = await createInstalledRoom(path.join(root, "source"), "cn.zhibian.transfer-legacy");
  const target = await createInstalledRoom(path.join(root, "target"), source.room.id);
  const sourceDatabase = await new RoomDatabaseService(source.store).init();
  const targetDatabase = await new RoomDatabaseService(target.store).init();
  t.after(async () => {
    await sourceDatabase.closeAll();
    await targetDatabase.closeAll();
    await fsp.rm(root, { recursive: true, force: true });
  });
  await sourceDatabase.run(source.room.id, "CREATE TABLE records(value TEXT)");
  await sourceDatabase.run(source.room.id, "INSERT INTO records(value) VALUES('LEGACY')");
  const retained = await new RoomBlobService(target.store).put(source.room.id, { name: "retained.bin" }, "RETAINED");
  const bundleRoot = path.join(root, "bundle");
  await fsp.mkdir(bundleRoot);
  const appPath = path.join(bundleRoot, "room.zroom");
  await source.store.exportRoom(source.room.id, appPath);
  const dbPath = path.join(bundleRoot, "data.roomdb");
  const databaseBuffer = await sourceDatabase.exportSnapshot(source.room.id);
  await fsp.writeFile(dbPath, databaseBuffer);
  const appBuffer = await fsp.readFile(appPath);
  await fsp.writeFile(path.join(bundleRoot, "bundle.json"), JSON.stringify({
    kind: "zhibian-room-transfer",
    formatVersion: "0.2",
    contents: "app-and-data",
    room: { id: source.room.id, name: source.room.name, version: source.room.version },
    createdAt: new Date().toISOString(),
    app: { path: "room.zroom", bytes: appBuffer.length, sha256: sha256(appBuffer) },
    data: { path: "data.roomdb", bytes: databaseBuffer.length, sha256: sha256(databaseBuffer) }
  }));
  const legacyPath = path.join(root, "legacy.room");
  await zipFiles(bundleRoot, legacyPath);
  const transfers = await new DataBackupService(target.store, targetDatabase).init();
  const inspection = await transfers.inspectRoomTransfer(legacyPath);
  assert.equal(inspection.transfer.formatVersion, "0.2");
  await target.store.commitImport(inspection.token, inspection.defaultSelectedKeys);
  await transfers.completeRoomTransferImport(inspection.token, source.room.id);
  assert.deepEqual(await targetDatabase.query(source.room.id, "SELECT value FROM records"), [{ value: "LEGACY" }]);
  assert.deepEqual((await new RoomBlobService(target.store).list(source.room.id)).map((item) => item.id), [retained.id]);
});

test("tampered room Blob is rejected before import confirmation", async (t) => {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), "zhibian-transfer-blob-tamper-"));
  const source = await createInstalledRoom(path.join(root, "source"), "cn.zhibian.transfer-tamper");
  const sourceDatabase = await new RoomDatabaseService(source.store).init();
  const targetStore = await new RoomStore(path.join(root, "target", "workbench-data")).init();
  const targetDatabase = await new RoomDatabaseService(targetStore).init();
  t.after(async () => {
    await sourceDatabase.closeAll();
    await targetDatabase.closeAll();
    await fsp.rm(root, { recursive: true, force: true });
  });
  const item = await new RoomBlobService(source.store).put(source.room.id, { name: "scan.png" }, "ORIGINAL_IMAGE");
  const normal = path.join(root, "normal.room");
  const sourceTransfers = await new DataBackupService(source.store, sourceDatabase).init();
  await sourceTransfers.createRoomTransfer(source.room.id, { includeData: true }, normal);
  const unpacked = path.join(root, "unpacked");
  await extractZip(normal, unpacked);
  await fsp.writeFile(path.join(unpacked, "data", "blobs", `${item.id}.bin`), "TAMPERED_IMAGE");
  const tampered = path.join(root, "tampered.room");
  await zipFiles(unpacked, tampered);
  const targetTransfers = await new DataBackupService(targetStore, targetDatabase).init();
  await assert.rejects(() => targetTransfers.inspectRoomTransfer(tampered), /完整性校验失败/);
  assert.equal(targetStore.pendingImports.size, 0);
  assert.equal(targetTransfers.pendingRoomBundles.size, 0);
});

test("import precheck maps known broken-package errors to plain-Chinese reasons", () => {
  // ZIP 截断/损坏类（yauzl 原文）→ 中文原因与建议
  const truncated = describeRoomPackageError(new Error("End of central directory record signature not found. Either not a zip file, or file is truncated."));
  assert.equal(truncated instanceof Error, true);
  assert.match(truncated.message, /房间包已损坏或被截断/);
  assert.match(truncated.message, /重新获取完整的 \.room 文件/);
  // 配置 JSON 无效类 → 中文原因与建议
  const invalidJson = describeRoomPackageError(new Error("Unexpected token 'R', \"ROOMILLION\"... is not valid JSON"));
  assert.match(invalidJson.message, /无法识别房间包/);
  assert.match(invalidJson.message, /不是有效的房间包配置/);
  // 未识别的错误原样透传，不吞掉诊断信息
  const unknown = new Error("某种未知故障");
  assert.equal(describeRoomPackageError(unknown), unknown);
  assert.equal(describeRoomPackageError(new Error("房间包超过当前运行时可寻址范围")).message, "房间包超过当前运行时可寻址范围");
});
