"use strict";
const test = require("node:test"), assert = require("node:assert/strict"), path = require("node:path");
const { spawn } = require("node:child_process");
test("real workbench schedules persist room work, enforce SDK isolation and expose execution results", { timeout: 60000 }, async () => {
  const env = { ...process.env }; delete env.ELECTRON_RUN_AS_NODE;
  const result = await new Promise((resolve, reject) => {
    const child = spawn(require("electron"), [path.resolve(__dirname, "../scripts/smoke-schedules.cjs")], { cwd: path.resolve(__dirname, ".."), env, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
    let output = "";
    const timer = setTimeout(() => { child.kill(); reject(Error(`定时任务界面检查超时\n${output}`)); }, 50000);
    child.stdout.on("data", chunk => { output += chunk; }); child.stderr.on("data", chunk => { output += chunk; });
    child.on("error", error => { clearTimeout(timer); reject(error); });
    child.on("exit", code => { clearTimeout(timer); resolve({ code, output }); });
  });
  assert.equal(result.code, 0, result.output); assert.match(result.output, /SCHEDULES_SMOKE_OK/);
});
