"use strict";

const path = require("node:path");

const ROOM_PACKAGE_EXTENSIONS = new Set([".room", ".zroom"]);
const OPEN_ROOM_ARGUMENT_PREFIX = "--open-room=";
const ROOM_ID_PATTERN = /^[a-z0-9](?:[a-z0-9.-]{0,62}[a-z0-9])?$/;

function roomPackagePathsFromArguments(argumentsList, workingDirectory = process.cwd()) {
  const seen = new Set();
  const paths = [];
  for (const argument of argumentsList || []) {
    if (typeof argument !== "string" || !ROOM_PACKAGE_EXTENSIONS.has(path.extname(argument).toLowerCase())) continue;
    const resolved = path.resolve(workingDirectory, argument);
    if (!seen.has(resolved)) { seen.add(resolved); paths.push(resolved); }
  }
  return paths;
}

function openRoomRequestFromArguments(argumentsList) {
  for (const argument of argumentsList || []) {
    if (typeof argument !== "string" || !argument.startsWith(OPEN_ROOM_ARGUMENT_PREFIX)) continue;
    const roomId = argument.slice(OPEN_ROOM_ARGUMENT_PREFIX.length).trim();
    if (ROOM_ID_PATTERN.test(roomId)) return roomId;
  }
  return null;
}

module.exports = { OPEN_ROOM_ARGUMENT_PREFIX, ROOM_PACKAGE_EXTENSIONS, openRoomRequestFromArguments, roomPackagePathsFromArguments };
