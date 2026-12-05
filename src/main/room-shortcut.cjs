"use strict";

// 桌面快捷方式生成：Windows .lnk 经 PowerShell WScript.Shell COM 创建。
// 纯函数（文件名清洗、脚本生成）与执行函数分离，便于测试与冒烟注入。

const { spawn } = require("node:child_process");

const ILLEGAL_FILE_NAME_CHARS = /[\\/:*?"<>|]/g;
const MAX_SHORTCUT_NAME_LENGTH = 80;

function psString(value) {
  return `'${String(value ?? "").replaceAll("'", "''")}'`;
}

function sanitizeShortcutFileName(roomName, fallbackName) {
  const cleaned = String(roomName || "").replace(ILLEGAL_FILE_NAME_CHARS, " ").replace(/\s+/g, " ").trim();
  const base = cleaned || String(fallbackName || "房间").trim() || "房间";
  return base.slice(0, MAX_SHORTCUT_NAME_LENGTH);
}

function buildShortcutScript({ shortcutPath, targetPath, launchArguments = [], workingDirectory = "", iconPath = "", description = "" }) {
  if (!shortcutPath || !targetPath) throw new Error("快捷方式缺少目标路径");
  const lines = [
    "$shell = New-Object -ComObject WScript.Shell",
    `$shortcut = $shell.CreateShortcut(${psString(shortcutPath)})`,
    `$shortcut.TargetPath = ${psString(targetPath)}`,
    `$shortcut.Arguments = ${psString(launchArguments.map((argument) => (/\s/.test(argument) ? `"${argument}"` : argument)).join(" "))}`,
    ...(workingDirectory ? [`$shortcut.WorkingDirectory = ${psString(workingDirectory)}`] : []),
    ...(iconPath ? [`$shortcut.IconLocation = ${psString(`${iconPath},0`)}`] : []),
    `$shortcut.Description = ${psString(description || "以独立窗口打开千万间 Roomillion 房间")}`,
    "$shortcut.Save()"
  ];
  return lines.join("; ");
}

function resolveShortcutPath(directory, baseName, pathModule = require("node:path"), exists = (() => false)) {
  const cleanBase = sanitizeShortcutFileName(baseName);
  let candidate = pathModule.join(directory, `${cleanBase}.lnk`);
  let suffix = 2;
  const taken = new Set();
  while (exists(candidate)) {
    if (taken.has(candidate)) throw new Error("桌面快捷方式命名冲突无法解决");
    taken.add(candidate);
    candidate = pathModule.join(directory, `${cleanBase} (${suffix}).lnk`);
    suffix += 1;
  }
  return candidate;
}

function createDesktopShortcut(options, { spawnProcess = spawn, timeoutMs = 30_000 } = {}) {
  return new Promise((resolve, reject) => {
    const script = buildShortcutScript(options);
    const child = spawnProcess("powershell.exe", ["-NoProfile", "-ExecutionPolicy", "Bypass", "-Command", script], { windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
    let stderr = "";
    const timer = setTimeout(() => { child.kill(); reject(new Error("创建桌面快捷方式超时")); }, timeoutMs);
    child.stderr.on("data", (chunk) => { stderr += chunk; });
    child.once("error", (error) => { clearTimeout(timer); reject(error); });
    child.once("exit", (code) => {
      clearTimeout(timer);
      if (code === 0) resolve({ shortcutPath: options.shortcutPath });
      else reject(new Error(`创建桌面快捷方式失败（退出码 ${code}）：${stderr.trim().slice(0, 500)}`));
    });
  });
}

module.exports = { buildShortcutScript, createDesktopShortcut, psString, resolveShortcutPath, sanitizeShortcutFileName };
