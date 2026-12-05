"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fsp = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const { RoomCredentialService } = require("../src/main/room-credential-service.cjs");
const { NetworkService } = require("../src/main/network-service.cjs");
const { validateManifest } = require("../src/main/manifest.cjs");
const { keysForPermissions, permissionsForKeys, permissionItems } = require("../src/main/permission-service.cjs");

function room(id = "cn.test.first") {
  const permissions = { network: ["https://api.example.com"], credentials: ["own-key"] };
  return { id, permissions, requestedPermissions: permissions, grantedPermissions: permissions };
}
const secureStorage = { isEncryptionAvailable: () => true, encryptString: value => Buffer.from(value.split("").reverse().join("")), decryptString: value => value.toString().split("").reverse().join("") };
async function fixture(t) { const root = await fsp.mkdtemp(path.join(os.tmpdir(), "roomillion-owned-key-")); t.after(() => fsp.rm(root, { recursive: true, force: true })); return root; }

test("room-owned credentials survive restart without disclosing or changing another room or global keys", async t => {
  const root = await fixture(t), service = await new RoomCredentialService(root, { secureStorage }).init();
  const first = room(), second = room("cn.test.second"), copy = room("local.roomillion.instance." + "a".repeat(32));
  const input = { alias: "own-key", origin: "https://api.example.com", value: "global-secret", remember: true };
  await service.set(input);
  const saved = await service.setForRoom(first, { ...input, value: "first-secret", headerName: "api-key", prefix: "" });
  await service.setForRoom(second, { ...input, value: "second-secret" });
  assert.doesNotMatch(JSON.stringify(saved), /first-secret/);
  assert.equal(saved.roomOwned, true);
  assert.equal(service.resolveForRoom(first, "own-key", input.origin).value, "first-secret");
  assert.equal(service.resolveForRoom(second, "own-key", input.origin).value, "Bearer second-secret");
  assert.equal(service.resolveForRoom(copy, "own-key", input.origin).value, "Bearer global-secret");
  assert.equal(service.listForRoom(first)[0].roomOwned, true);
  const reload = await new RoomCredentialService(root, { secureStorage }).init();
  assert.equal(reload.resolveForRoom(first, "own-key", input.origin).value, "first-secret");
  assert.equal(reload.list()[0].alias, "own-key");
  await reload.removeForRoom(first, "own-key");
  assert.equal(reload.resolveForRoom(first, "own-key", input.origin).value, "Bearer global-secret");
  assert.equal(reload.resolveForRoom(second, "own-key", input.origin).value, "Bearer second-secret");
  assert.doesNotMatch(await fsp.readFile(path.join(root, "room-credentials", "scopes", service.scopeKey(second), "index.json"), "utf8"), /second-secret/);
});

test("room-owned key writes require declared alias and granted origin, reject injection and never persist plaintext fallback", async t => {
  const root = await fixture(t), service = await new RoomCredentialService(root).init(), own = room();
  const input = { alias: "own-key", origin: "https://api.example.com", value: "test-only-secret" };
  await assert.rejects(service.setForRoom({ ...own, grantedPermissions: {} }, input), /凭据权限/);
  await assert.rejects(service.setForRoom(own, { ...input, alias: "other-key" }), /凭据权限/);
  await assert.rejects(service.setForRoom(own, { ...input, origin: "https://evil.example" }), /已获授权/);
  await assert.rejects(service.setForRoom({ ...own, requestedPermissions: { credentials: ["own-key"] } }, input), /已获授权/);
  await assert.rejects(service.setForRoom(own, { ...input, remember: true }), /系统安全存储不可用/);
  assert.equal(service.listForRoom(own).length, 0);
  await assert.rejects(service.setForRoom(own, { ...input, value: "bad\nvalue" }), /换行/);
  await assert.rejects(service.setForRoom(own, { ...input, headerName: "cookie" }), /请求头/);
  await service.setForRoom(own, input);
  assert.equal(service.listForRoom(own)[0].persistent, false);
  assert.throws(() => service.resolveForRoom(own, input.alias, "https://evil.example"), /只能用于/);
  assert.throws(() => service.resolveForRoom({ ...own, grantedPermissions: {} }, input.alias, input.origin), /凭据权限/);
  const reload = await new RoomCredentialService(root).init();
  assert.equal(reload.listForRoom(own)[0].available, false);
});

test("microphone is an explicit optional room permission; camera, duplicate and malformed media permissions fail", () => {
  const manifest = { formatVersion: "0.1", id: "cn.test.media", name: "语音", version: "1.0.0", runtime: { roomSdk: "1", minimumWorkbench: "0.4.2" }, entry: "app/index.html", permissions: { media: ["microphone"] } };
  assert.deepEqual(validateManifest(manifest).permissions.media, ["microphone"]);
  assert.deepEqual(keysForPermissions(manifest.permissions), ["media.microphone"]);
  assert.deepEqual(permissionsForKeys(manifest.permissions, []), {});
  assert.deepEqual(permissionsForKeys(manifest.permissions, ["media.microphone"]), { media: ["microphone"] });
  assert.equal(permissionItems(manifest.permissions)[0].defaultGranted, false);
  for (const media of [true, "microphone", ["camera"], ["microphone", "microphone"]]) assert.throws(() => validateManifest({ ...manifest, permissions: { media } }), /media/);
});

test("Android approximate location is optional, cannot grant undeclared location or request precise/background tracking", () => {
  const manifest = { formatVersion: "0.1", id: "cn.test.location", name: "位置", version: "1.0.0", runtime: { roomSdk: "1", minimumWorkbench: "0.4.2" }, entry: "app/index.html", permissions: { location: ["approximate"] } };
  assert.deepEqual(validateManifest(manifest).permissions.location, ["approximate"]);
  assert.deepEqual(permissionsForKeys(manifest.permissions, []), {});
  assert.deepEqual(permissionsForKeys(manifest.permissions, ["location.approximate"]), manifest.permissions);
  assert.equal(permissionItems(manifest.permissions)[0].defaultGranted, false);
  assert.throws(() => permissionsForKeys({}, ["location.approximate"]), /未申请/);
  for (const location of [true, "approximate", ["precise"], ["background"], ["approximate", "approximate"]]) assert.throws(() => validateManifest({ ...manifest, permissions: { location } }), /location/);
});

test("network cancellation covers pending headers and live streams and is isolated by room and request ID", async t => {
  const root = await fixture(t);
  const service = await new NetworkService(root, { autoDetect: false, fetchImpl: async (_url, { signal }) => new Promise((_resolve, reject) => signal.addEventListener("abort", () => reject(Error("aborted")), { once: true })) }).init();
  await service.setRoomNetworkEnabled(true);
  const first = room(), second = room("cn.test.second"), options = { url: "https://api.example.com/stream", requestId: "same", timeoutMs: 5000 };
  const a = service.open(first, options), b = service.open(second, options);
  await assert.rejects(service.open(first, options), /正在使用/);
  assert.equal(service.cancel(first, "same"), true);
  await assert.rejects(a, /取消/);
  assert.equal(service.pending.size, 1);
  service.closeRoom(second.id);
  await assert.rejects(b, /取消/);
  assert.equal(service.pending.size, 0);
  service.fetchImpl = async () => new Response(new ReadableStream({ start(controller) { controller.enqueue(new TextEncoder().encode("first")); } }));
  const opened = await service.open(first, options);
  const part = await service.read(first, opened.token, { waitForBytes: false });
  assert.equal(Buffer.from(part.data).toString(), "first");
  assert.equal(part.done, false);
  assert.equal(service.cancel(second, "same"), false);
  assert.equal(service.cancel(first, "same"), true);
  assert.equal(service.streams.size, 0);
  await assert.rejects(service.read(first, opened.token), /不存在/);
});
