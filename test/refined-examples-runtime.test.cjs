"use strict";
const test = require("node:test"), assert = require("node:assert/strict"), path = require("node:path"), { spawn } = require("node:child_process");
const fs = require("node:fs/promises"), os = require("node:os");
test("refined builtin room UIs and assistant actions exercise real persistence, recovery and published files", { timeout: 200000 }, async () => {
  const env = { ...process.env }; delete env.ELECTRON_RUN_AS_NODE;
  const result = await new Promise((resolve, reject) => {
    // 全量测试并行运行时机器负载高，固定短看门狗会把慢而不死的流程误判为悬挂；
    // 保留较长上限以捕捉真正的卡死。
    const child = spawn(require("electron"), [path.resolve(__dirname, "../scripts/smoke-refined-examples.cjs")], { cwd: path.resolve(__dirname, ".."), env, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] }); let output = "";
    const timer = setTimeout(() => { child.kill(); reject(Error(`内置房间流程检查超时\n${output}`)); }, 180000);
    child.stdout.on("data", part => { output += part; }); child.stderr.on("data", part => { output += part; }); child.once("error", error => { clearTimeout(timer); reject(error); }); child.once("exit", async code => { clearTimeout(timer); const root = path.join(os.tmpdir(), `roomillion-refinement-${child.pid}`); try { assert.equal(path.dirname(root), os.tmpdir()); assert.match(path.basename(root), /^roomillion-refinement-\d+$/); await fs.rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); resolve({ code, output }); } catch (error) { reject(error); } });
  });
  assert.equal(result.code, 0, result.output); assert.match(result.output, /REFINED_EXAMPLES_SMOKE_OK/); assert.doesNotMatch(result.output, /REFINED_EXAMPLES_SMOKE_FAILED/);
});
