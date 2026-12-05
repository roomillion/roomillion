"use strict";
import { Scheduler } from "../../../../../src/shared/scheduler.cjs";
const pending = new Map(); let serial = 0, engine;
window.ScheduleNative.onmessage = event => {
  const response = JSON.parse(event.data), item = pending.get(response.id);
  if (item) { pending.delete(response.id); response.ok ? item.resolve(response.result) : item.reject(Error(response.error)); }
};
function call(method, args = {}) { return new Promise((resolve, reject) => {
  const id = String(++serial); pending.set(id, { resolve, reject });
  try {
    const message = JSON.stringify({ id, method, args });
    if (message.length > 12000000) throw Error("安卓定时任务存档超过通信容量，请删除不需要的计划或缩短参数。");
    window.ScheduleNative.postMessage(message);
  } catch (error) { pending.delete(id); reject(error); }
}); }
const listeners = new Set();
const ready = (async () => {
  engine = await new Scheduler({ storage: { read: () => call("read"), write: value => call("write", { value }) },
    id: () => Array.from(crypto.getRandomValues(new Uint8Array(16)), b => b.toString(16).padStart(2, "0")).join(""),
    executor: {
      validate: (owner, target) => call("validate", { owner, target }), start: (job, runId) => call("start", { job, runId }),
      status: reference => call("status", { reference }), cancel: reference => call("cancel", { reference })
    }, onChange: () => { for (const listener of listeners) listener(); }
  }).init();
  engine.start(); document.documentElement.dataset.schedulerReady = "true";
})();
window.scheduleCommand = async (id, owner, method, args) => {
  try {
    await ready; let value;
    if (method === "list") value = await engine.list(owner);
    else if (method === "create") value = await engine.create(owner, args[0], args[1]);
    else if (method === "update") value = await engine.update(owner, args[0], args[1]);
    else if (["remove", "runNow", "cancel"].includes(method)) value = await engine[method](owner, args[0]);
    else throw Error("不支持的定时任务操作");
    await call("reply", { id, ok: true, result: value });
  } catch (error) { await call("reply", { id, ok: false, error: error.message }); }
};
window.schedulePulse = () => { void ready.then(() => engine.tick()).catch(error => { document.getElementById("scheduleStatus").textContent = error.message; }); };
window.scheduleAPI = {
  health: async () => { await ready; return { error: engine.error }; },
  meta: () => call("meta"), list: async () => { await ready; return engine.list(); },
  create: async input => { await ready; return engine.create("workbench", input); },
  update: async (id, input) => { await ready; return engine.update("workbench", id, input); },
  remove: async id => { await ready; return engine.remove("workbench", id); },
  runNow: async id => { await ready; return engine.runNow("workbench", id); },
  cancel: async id => { await ready; return engine.cancel("workbench", id); },
  close: () => call("close"), openResult: sessionId => call("openResult", { sessionId }),
  onChange: listener => listeners.add(listener)
};
require("../../../../../src/renderer/schedules-ui.js");
void ready.then(() => window.openSchedules()).catch(error => { document.getElementById("scheduleStatus").textContent = error.message; });
