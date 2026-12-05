"use strict";

const assert = require("node:assert/strict");
const path = require("node:path");
const test = require("node:test");
const { roomPackagePathsFromArguments } = require("../src/main/external-room-open.cjs");

test("file association arguments select current and legacy room packages", () => {
  const cwd = path.resolve("shared");
  const legacyRoom = path.resolve(cwd, "..", "rooms", "旧房间.ZROOM");
  assert.deepEqual(roomPackagePathsFromArguments([
    "千万间 Roomillion", "demo.room", "notes.txt", "demo.room", legacyRoom
  ], cwd), [path.resolve(cwd, "demo.room"), legacyRoom]);
});

test("openRoomRequestFromArguments extracts and validates --open-room values", () => {
  const { openRoomRequestFromArguments } = require("../src/main/external-room-open.cjs");
  assert.equal(openRoomRequestFromArguments(["electron", ".", "--open-room=cn.zhibian.example.inventory"]), "cn.zhibian.example.inventory");
  assert.equal(openRoomRequestFromArguments(["--open-room=local.roomillion.instance.abc123"]), "local.roomillion.instance.abc123");
  assert.equal(openRoomRequestFromArguments(["demo.room", "--open-room=cn.a"]), "cn.a");
  assert.equal(openRoomRequestFromArguments(["--open-room=cn.a", "--open-room=cn.b"]), "cn.a");
  assert.equal(openRoomRequestFromArguments(["--open-room="]), null);
  assert.equal(openRoomRequestFromArguments(["--open-room=带空格"]), null);
  assert.equal(openRoomRequestFromArguments(["--open-room=.bad-id"]), null);
  assert.equal(openRoomRequestFromArguments([]), null);
  assert.equal(openRoomRequestFromArguments(undefined), null);
  assert.equal(openRoomRequestFromArguments(["demo.room"]), null);
});
