"use strict";

// Shared by Electron and the trusted Android scheduling host. No room code or
// platform paths are stored as executable callbacks.
const clone = value => JSON.parse(JSON.stringify(value));
const terminal = new Set(["completed", "failed", "cancelled", "uncertain"]);
const object = value => value && typeof value === "object" && !Array.isArray(value);
function fields(value, allowed, label) {
  if (!object(value) || Object.keys(value).some(key => !allowed.includes(key))) throw new Error(`${label}格式无效或含未知字段`);
}
function text(value, label, limit = 200) {
  if (typeof value !== "string" || !value.trim() || value.length > limit) throw new Error(`${label}不能为空，且不能超过 ${limit} 字符`);
  return value.trim();
}
function instant(value) {
  if (typeof value !== "string" || !/(?:Z|[+-]\d\d:\d\d)$/.test(value) || !Number.isFinite(Date.parse(value))) throw new Error("执行时间需要带时区的 ISO 日期，例如 2026-10-22T09:00:00+08:00");
  return new Date(value).toISOString();
}
function normalizeRule(rule, now = Date.now()) {
  fields(rule, ["kind", "at", "minutes", "startAt", "time", "timezone", "days"], "时间规则");
  if (rule.kind === "once") { fields(rule, ["kind", "at"], "单次规则"); return { kind: "once", at: instant(rule.at) }; }
  if (rule.kind === "interval") {
    fields(rule, ["kind", "minutes", "startAt"], "间隔规则");
    if (!Number.isInteger(rule.minutes) || rule.minutes < 1 || rule.minutes > 525600) throw new Error("执行间隔需要是 1–525600 分钟的整数");
    return { kind: "interval", minutes: rule.minutes, startAt: rule.startAt === undefined ? new Date(now + rule.minutes * 60000).toISOString() : instant(rule.startAt) };
  }
  if (!["daily", "weekly"].includes(rule.kind)) throw new Error("请选择单次、间隔、每天或每周执行");
  fields(rule, rule.kind === "daily" ? ["kind", "time", "timezone"] : ["kind", "time", "timezone", "days"], "日历规则");
  if (typeof rule.time !== "string" || !/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(rule.time)) throw new Error("执行时刻需要是 HH:mm");
  let timezone;
  try { timezone = new Intl.DateTimeFormat("en", { timeZone: text(rule.timezone, "时区", 100) }).resolvedOptions().timeZone; }
  catch { throw new Error("时区无效，例如 Asia/Shanghai"); }
  let days;
  if (rule.kind === "weekly") {
    if (!Array.isArray(rule.days) || !rule.days.length || rule.days.some(day => !Number.isInteger(day) || day < 1 || day > 7) || new Set(rule.days).size !== rule.days.length) throw new Error("每周日期应为不重复的 1–7，1 表示周一");
    days = [...rule.days].sort((a, b) => a - b);
  }
  return { kind: rule.kind, time: rule.time, timezone, ...(days ? { days } : {}) };
}
const formatters = new Map();
function parts(time, timezone) {
  if (!formatters.has(timezone)) formatters.set(timezone, new Intl.DateTimeFormat("en-GB", { timeZone: timezone, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23" }));
  return Object.fromEntries(formatters.get(timezone).formatToParts(new Date(time)).filter(part => part.type !== "literal").map(part => [part.type, Number(part.value)]));
}
function stamp(p) { return Date.UTC(p.year, p.month - 1, p.day, p.hour || 0, p.minute || 0, p.second || 0); }
function nextRun(rule, after) {
  if (rule.kind === "once") { const at = Date.parse(rule.at); return at > after ? at : null; }
  if (rule.kind === "interval") {
    const first = Date.parse(rule.startAt), step = rule.minutes * 60000;
    return first > after ? first : first + (Math.floor((after - first) / step) + 1) * step;
  }
  const today = parts(after, rule.timezone), [hour, minute] = rule.time.split(":").map(Number);
  // Solve local wall time from offsets around each candidate day. This skips
  // nonexistent DST times and selects only the first occurrence of a repeated time.
  for (let day = 0; day <= 8; day++) {
    const date = new Date(Date.UTC(today.year, today.month - 1, today.day + day));
    if (rule.days && !rule.days.includes(date.getUTCDay() || 7)) continue;
    const wanted = { year: date.getUTCFullYear(), month: date.getUTCMonth() + 1, day: date.getUTCDate(), hour, minute };
    const local = stamp(wanted), offsets = new Set();
    for (const delta of [-86400000, 0, 86400000]) { const t = local + delta; offsets.add(stamp(parts(t, rule.timezone)) - t); }
    const matches = [...offsets].map(offset => local - offset).filter(time => stamp(parts(time, rule.timezone)) === local).sort((a, b) => a - b);
    if (matches.length && matches[0] > after) return matches[0];
  }
  throw new Error("无法计算下一次执行时间");
}
function normalizeTarget(target, owner) {
  if (!object(target)) throw new Error("执行内容无效");
  if (target.type === "room") {
    fields(target, ["type", "roomId", "actionId", "input"], "房间执行内容");
    const roomId = text(target.roomId, "房间 ID", 100), actionId = text(target.actionId, "房间操作", 80);
    if (owner !== "workbench" && owner !== `room:${roomId}`) throw new Error("房间只能安排自己的操作");
    const input = target.input === undefined ? {} : target.input;
    if (!object(input) || JSON.stringify(input).length > 100000) throw new Error("房间操作参数必须是最多 100000 字符的 JSON 对象");
    return { type: "room", roomId, actionId, input: clone(input) };
  }
  if (owner !== "workbench" || target.type !== "assistant") throw new Error("房间不能创建工作台助手任务");
  fields(target, ["type", "prompt", "profileId"], "助手执行内容");
  return { type: "assistant", prompt: text(target.prompt, "助手需求", 20000), ...(target.profileId ? { profileId: text(target.profileId, "模型 ID", 100) } : {}) };
}

class Scheduler {
  constructor({ storage, executor, id = () => globalThis.crypto.randomUUID().replaceAll("-", ""), now = () => Date.now(), onChange = () => {} }) {
    Object.assign(this, { storage, executor, id, now, onChange });
    this.jobs = new Map(); this.queue = Promise.resolve(); this.closed = false; this.timer = null; this.started = false; this.error = "";
  }
  async init() {
    const state = await this.storage.read();
    if (state) {
      if (state.version !== 1 || !Array.isArray(state.jobs)) throw new Error("定时任务存档格式无效");
      for (const job of state.jobs) {
        if (!/^schedule_[a-f0-9]{32}$/.test(job.id) || typeof job.owner !== "string" || !Array.isArray(job.history)) throw new Error("定时任务记录无效");
        normalizeRule(job.rule, this.now()); normalizeTarget(job.target, job.owner);
        if (job.active) {
          const run = job.history.find(run => run.id === job.active);
          if (run) { run.status = "uncertain"; run.error = "工作台曾中断，请检查上次执行结果后再启用。"; run.finishedAt = this.now(); }
          job.active = null; job.enabled = false;
        }
        this.jobs.set(job.id, job);
      }
      await this.save();
    }
    return this;
  }
  serial(operation) {
    if (this.closed) return Promise.reject(new Error("定时任务服务已关闭"));
    const result = this.queue.then(operation);
    this.queue = result.catch(() => {}); return result;
  }
  async save() { await this.storage.write({ version: 1, jobs: [...this.jobs.values()] }); }
  emit() { try { this.onChange(); } catch {} }
  require(owner, id) {
    const job = this.jobs.get(id);
    if (!job || (owner !== "workbench" && job.owner !== owner)) throw new Error("定时任务不存在或不属于当前房间");
    return job;
  }
  async list(owner = "workbench") {
    await this.queue;
    return [...this.jobs.values()].filter(job => owner === "workbench" || job.owner === owner).sort((a, b) => b.createdAt - a.createdAt).map(job => clone(job));
  }
  create(owner, input, dedupKey) {
    return this.serial(async () => {
      fields(input, ["title", "rule", "target", "enabled"], "定时任务");
      if (dedupKey) { const prior = [...this.jobs.values()].find(job => job.owner === owner && job.dedupKey === dedupKey); if (prior) return clone(prior); }
      if (input.enabled !== undefined && typeof input.enabled !== "boolean") throw new Error("启用状态无效");
      const target = normalizeTarget(input.target, owner), rule = normalizeRule(input.rule, this.now());
      const signature = await this.executor.validate(owner, target);
      const job = { id: `schedule_${this.id()}`, owner, title: text(input.title, "任务名称"), rule, target, signature, enabled: input.enabled !== false, nextRunAt: rule.kind === "once" ? Date.parse(rule.at) : nextRun(rule, this.now()), active: null, history: [], createdAt: this.now(), updatedAt: this.now(), ...(dedupKey ? { dedupKey } : {}) };
      this.jobs.set(job.id, job);
      try { await this.save(); } catch (error) { this.jobs.delete(job.id); throw error; }
      this.emit(); return clone(job);
    });
  }
  update(owner, id, patch) {
    return this.serial(async () => {
      fields(patch, ["title", "rule", "target", "enabled"], "任务修改");
      const job = this.require(owner, id), next = clone(job);
      if (job.active && patch.enabled === true && !job.enabled && job.rule.kind === "once") throw new Error("本次任务仍在执行，完成后再重新启用");
      if (job.active && (patch.rule || patch.target)) throw new Error("请先停止本次执行再修改内容或时间");
      if (patch.enabled !== undefined) { if (typeof patch.enabled !== "boolean") throw new Error("启用状态无效"); next.enabled = patch.enabled; }
      if (patch.title !== undefined) next.title = text(patch.title, "任务名称");
      if (patch.target !== undefined) next.target = normalizeTarget(patch.target, job.owner);
      if (patch.rule !== undefined) next.rule = normalizeRule(patch.rule, this.now());
      if (patch.target || patch.rule || patch.enabled === true) next.signature = await this.executor.validate(job.owner, next.target);
      if (patch.rule || (patch.enabled === true && !job.enabled)) next.nextRunAt = next.rule.kind === "once" ? Math.max(Date.parse(next.rule.at), this.now()) : nextRun(next.rule, this.now());
      next.updatedAt = this.now(); this.jobs.set(id, next);
      try { await this.save(); } catch (error) { this.jobs.set(id, job); throw error; }
      this.emit(); return clone(next);
    });
  }
  remove(owner, id) {
    return this.serial(async () => {
      const job = this.require(owner, id);
      if (job.active) throw new Error("请先停止本次执行，再删除定时任务");
      this.jobs.delete(id);
      try { await this.save(); } catch (error) { this.jobs.set(id, job); throw error; }
      this.emit(); return { removed: id };
    });
  }
  async launch(job, manual) {
    if (job.active) throw new Error("该定时任务正在执行，不会重复启动");
    const run = { id: this.id(), startedAt: this.now(), status: "running", manual };
    const previous = clone(job);
    job.history.unshift(run); job.history = job.history.slice(0, 20); job.active = run.id;
    if (manual && job.rule.kind === "once") { job.nextRunAt = null; job.enabled = false; }
    else if (!manual || (job.nextRunAt !== null && job.nextRunAt <= this.now())) { job.nextRunAt = nextRun(job.rule, this.now()); if (job.nextRunAt === null) job.enabled = false; }
    // Claim durably before invoking any room or model; never retry a write on
    // startup merely because its acknowledgement was lost.
    try { await this.save(); } catch (error) { Object.assign(job, previous); throw error; }
    try {
      const signature = await this.executor.validate(job.owner, job.target);
      if (signature !== job.signature) throw new Error("房间功能或参数定义已改变，请重新保存此任务");
      run.reference = await this.executor.start(clone(job), run.id);
    } catch (error) { run.status = "failed"; run.error = String(error.message || error).slice(0, 2000); run.finishedAt = this.now(); job.active = null; job.enabled = false; }
    job.updatedAt = this.now(); await this.save(); this.emit(); return clone(job);
  }
  runNow(owner, id) { return this.serial(() => this.launch(this.require(owner, id), true)); }
  cancel(owner, id) {
    return this.serial(async () => {
      const job = this.require(owner, id), wasEnabled = job.enabled; job.enabled = false;
      const run = job.history.find(run => run.id === job.active);
      try { await this.save(); } catch (error) { job.enabled = wasEnabled; throw error; }
      if (run?.reference) await this.executor.cancel(run.reference);
      // Let the executor report whether a partly completed write is uncertain.
      if (run) { run.status = "cancelled"; run.error = "已请求停止；如有写入，请检查房间结果。"; run.finishedAt = this.now(); }
      job.active = null; await this.save(); this.emit(); return clone(job);
    });
  }
  tick() {
    return this.serial(async () => {
      for (const job of this.jobs.values()) {
        if (job.active) {
          const run = job.history.find(run => run.id === job.active);
          if (!run?.reference) continue;
          let result;
          try { result = await this.executor.status(run.reference); } catch (error) { result = { status: "failed", error: error.message }; }
          if (result.status !== run.status || String(result.error || "") !== (run.error || "")) {
            Object.assign(run, { status: result.status, error: String(result.error || "").slice(0, 2000) });
            if (terminal.has(result.status)) { run.finishedAt = this.now(); job.active = null; if (result.status !== "completed") job.enabled = false; }
            await this.save(); this.emit();
          }
        }
        if (!job.active && job.enabled && job.nextRunAt !== null && job.nextRunAt <= this.now()) await this.launch(job, false);
      }
    });
  }
  start() {
    if (this.started || this.closed) return;
    this.started = true;
    const pulse = async () => {
      if (this.closed) return;
      try { await this.tick(); this.error = ""; } catch (error) { this.error = String(error.message || error); this.emit(); }
      if (!this.closed) { this.timer = setTimeout(pulse, 1000); this.timer.unref?.(); }
    };
    void pulse();
  }
  async dispose() { this.closed = true; clearTimeout(this.timer); await this.queue; }
}
module.exports = { Scheduler, normalizeRule, normalizeTarget, nextRun };
