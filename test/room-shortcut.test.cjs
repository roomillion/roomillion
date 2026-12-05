"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { buildShortcutScript, psString, resolveShortcutPath, sanitizeShortcutFileName } = require("../src/main/room-shortcut.cjs");

test("shortcut file names strip Windows-illegal characters and fall back sanely", () => {
  assert.equal(sanitizeShortcutFileName("物资台账"), "物资台账");
  assert.equal(sanitizeShortcutFileName('报表: A/B?"x"'), "报表 A B x");
  assert.equal(sanitizeShortcutFileName("   "), "房间");
  assert.equal(sanitizeShortcutFileName("", "cn.zhibian.example.inventory"), "cn.zhibian.example.inventory");
  const long = "名".repeat(120);
  assert.equal(sanitizeShortcutFileName(long).length, 80);
});

test("shortcut scripts quote paths, join arguments, and set icon and description", () => {
  const script = buildShortcutScript({
    shortcutPath: "C:\\Users\\t\\Desktop\\物资台账.lnk",
    targetPath: "C:\\Apps\\Roomillion\\千万间 Roomillion.exe",
    launchArguments: ["--open-room=cn.zhibian.example.inventory"],
    workingDirectory: "C:\\Apps\\Roomillion",
    iconPath: "C:\\Apps\\Roomillion\\resources\\room.ico",
    description: "打开物资台账"
  });
  assert.match(script, /CreateShortcut\('C:\\Users\\t\\Desktop\\物资台账\.lnk'\)/);
  assert.match(script, /\$shortcut\.TargetPath = 'C:\\Apps\\Roomillion\\千万间 Roomillion\.exe'/);
  assert.match(script, /\$shortcut\.Arguments = '--open-room=cn\.zhibian\.example\.inventory'/);
  assert.match(script, /\$shortcut\.WorkingDirectory = 'C:\\Apps\\Roomillion'/);
  assert.match(script, /\$shortcut\.IconLocation = 'C:\\Apps\\Roomillion\\resources\\room\.ico,0'/);
  assert.match(script, /\$shortcut\.Description = '打开物资台账'/);
  assert.match(script, /\$shortcut\.Save\(\)/);

  // 含空格的启动参数自动加引号；PowerShell 单引号转义为两个单引号
  const quoted = buildShortcutScript({
    shortcutPath: "D:\\x.lnk",
    targetPath: "D:\\electron.exe",
    launchArguments: ["D:\\My Apps\\app", "--open-room=cn.a"],
    description: "it's ok"
  });
  assert.match(quoted, /\$shortcut\.Arguments = '"D:\\My Apps\\app" --open-room=cn\.a'/);
  assert.match(quoted, /\$shortcut\.Description = 'it''s ok'/);
  assert.doesNotMatch(quoted, /IconLocation/);
  assert.doesNotMatch(quoted, /WorkingDirectory/);
  assert.throws(() => buildShortcutScript({ targetPath: "D:\\x.exe" }), /缺少目标路径/);
});

test("psString escapes single quotes", () => {
  assert.equal(psString("a'b"), "'a''b'");
  assert.equal(psString(""), "''");
});

test("resolveShortcutPath appends numeric suffixes for existing shortcuts", () => {
  // 期望值必须经同一 path 模块构造：分隔符语义随平台变化（Windows/POSIX）。
  const fakePath = require("node:path");
  const directory = "D:\\桌面";
  const existing = new Set([fakePath.join(directory, "物资台账.lnk"), fakePath.join(directory, "物资台账 (2).lnk")]);
  const first = resolveShortcutPath(directory, "物资台账", fakePath, (candidate) => existing.has(candidate));
  assert.equal(first, fakePath.join(directory, "物资台账 (3).lnk"));
  const free = resolveShortcutPath(directory, "物资台账", fakePath, () => false);
  assert.equal(free, fakePath.join(directory, "物资台账.lnk"));
});
