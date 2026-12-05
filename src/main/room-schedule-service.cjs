"use strict";
const crypto = require("node:crypto");
const fs = require("node:fs/promises");
const path = require("node:path");
const { Scheduler } = require("../shared/scheduler.cjs");
const { validateValue } = require("./room-action-schema.cjs");

function createScheduleExecutor({ roomStore, actions, assistant, aiService }) {
  const authorize = (owner, target) => {
    if (owner !== "workbench" && (target.type !== "room" || owner !== `room:${target.roomId}` || !roomStore.hasPermission(target.roomId, "schedules", "manage"))) throw new Error("房间没有定时任务权限，或只能安排自己的操作");
    if (target.type === "room") actions.assertAccess(target.roomId);
  };
  return {
    async validate(owner, target) {
      authorize(owner, target);
      if (target.type === "assistant") {
        if (target.profileId && !aiService.listPublicProfiles().some(profile => profile.id === target.profileId)) throw new Error("定时任务所选 AI 模型已不存在");
        return "assistant";
      }
      const { actions: definitions } = await actions.definitions(target.roomId);
      const action = definitions.find(action => action.id === target.actionId);
      if (!action) throw new Error("房间尚未开放此操作，请先让房间通过 actions 接口提供该功能");
      validateValue(action.inputSchema, target.input);
      return JSON.stringify(action);
    },
    async start(job, runId) {
      const created = await assistant.create(), session = assistant.require(created.id);
      session.title = `定时 · ${job.title}`; await assistant.persist(session);
      if (job.target.type === "assistant") {
        if (job.target.profileId) await assistant.configure(session.id, { profileId: job.target.profileId });
        await assistant.send(session.id, `这是用户设定的定时任务“${job.title}”的一次执行。当前时间：${new Date().toISOString()}。按本次需求执行并核实结果，不要因为这是定时触发而创建新的定时任务。\n${job.target.prompt}`);
        return { sessionId: session.id, owner: job.owner, type: "assistant" };
      }
      const task = await actions.start(session.id, job.target.roomId, job.target.actionId, job.target.input, `schedule:${job.id}:${runId}`);
      return { sessionId: session.id, taskId: task.id, owner: job.owner, roomId: job.target.roomId, type: "room" };
    },
    async status(ref) {
      if (ref.type === "room") {
        try { authorize(ref.owner, { type: "room", roomId: ref.roomId }); }
        catch (error) { await actions.cancel(ref.sessionId, ref.taskId); return { status: "failed", error: error.message }; }
        const task = actions.get(ref.sessionId, ref.taskId);
        return { status: task.status, error: task.error || "" };
      }
      const session = assistant.require(ref.sessionId), tasks = actions.list(ref.sessionId);
      const failed = tasks.find(task => ["failed", "uncertain", "cancelled"].includes(task.status));
      if (session.status === "working") return { status: "running" };
      if (["error", "stopped"].includes(session.status)) return { status: "failed", error: session.error || "助手已停止" };
      if (tasks.some(task => task.status === "confirmation")) return { status: "confirmation" };
      if (tasks.some(task => ["running", "queued"].includes(task.status))) return { status: "running" };
      return failed ? { status: failed.status, error: failed.error } : { status: "completed" };
    },
    async cancel(ref) {
      if (ref.taskId) await actions.cancel(ref.sessionId, ref.taskId);
      else {
        assistant.stop(ref.sessionId);
        for (const task of actions.list(ref.sessionId)) if (["running", "queued", "confirmation"].includes(task.status)) await actions.cancel(ref.sessionId, task.id);
      }
    }
  };
}
class RoomScheduleService extends Scheduler {
  constructor(options) {
    const file = path.join(options.roomStore.dataRoot, "schedules", "tasks.json");
    super({ ...options, id: () => crypto.randomBytes(16).toString("hex"), executor: createScheduleExecutor(options), storage: {
      async read() { try { return JSON.parse(await fs.readFile(file, "utf8")); } catch (error) { if (error.code === "ENOENT") return null; throw error; } },
      async write(value) { await fs.mkdir(path.dirname(file), { recursive: true }); await fs.writeFile(`${file}.tmp`, JSON.stringify(value), { mode: 0o600 }); await fs.rename(`${file}.tmp`, file); }
    } });
  }
}
module.exports = { RoomScheduleService, createScheduleExecutor };
