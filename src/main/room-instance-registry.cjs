"use strict";

const fsp = require("node:fs/promises");
const path = require("node:path");
const crypto = require("node:crypto");
const { ROOM_ID_PATTERN } = require("./manifest.cjs");

const INSTANCE_PREFIX = "local.roomillion.instance.";
const INSTANCE_ID = /^local\.roomillion\.instance\.[a-f0-9]{32}$/;

function pageTitle(value) {
  if (typeof value !== "string" || !value.trim() || value.trim().length > 80 || /[\u0000-\u001f]/.test(value)) throw new Error("页面名称需要 1–80 个字符，不能含控制字符");
  return value.trim();
}

class RoomInstanceRegistry {
  constructor(dataRoot) {
    this.filename = path.join(dataRoot, "room-instances.json");
    this.state = { version: 1, instances: {}, titles: {}, counters: {} };
    this.queue = Promise.resolve();
  }
  async init() {
    try {
      const value = JSON.parse(await fsp.readFile(this.filename, "utf8"));
      if (value?.version !== 1 || [value.instances, value.titles, value.counters].some(item => !item || typeof item !== "object" || Array.isArray(item))) throw new Error("多开页面记录格式无效");
      for (const [id, item] of Object.entries(value.instances)) {
        if (!INSTANCE_ID.test(id) || !item || typeof item !== "object" || item.id !== id || !ROOM_ID_PATTERN.test(item.roomId) || item.roomId.startsWith(INSTANCE_PREFIX) || !Number.isSafeInteger(item.number) || item.number < 2) throw new Error("多开页面记录无效");
        if (item.title !== undefined) pageTitle(item.title);
      }
      for (const [id, title] of Object.entries(value.titles)) { if (!ROOM_ID_PATTERN.test(id)) throw new Error("页面名称记录无效"); pageTitle(title); }
      for (const [id, number] of Object.entries(value.counters)) if (!ROOM_ID_PATTERN.test(id) || !Number.isSafeInteger(number) || number < 1) throw new Error("多开页面编号无效");
      this.state = value;
    } catch (error) { if (error.code !== "ENOENT") throw error; }
    return this;
  }
  get(id) { return Object.hasOwn(this.state.instances, id) ? this.state.instances[id] : null; }
  list(roomId) { return Object.values(this.state.instances).filter(item => !roomId || item.roomId === roomId); }
  mutate(operation) {
    const next = this.queue.catch(() => {}).then(async () => {
      const state = structuredClone(this.state);
      const result = operation(state);
      await fsp.mkdir(path.dirname(this.filename), { recursive: true });
      await fsp.writeFile(`${this.filename}.tmp`, JSON.stringify(state, null, 2) + "\n", "utf8");
      await fsp.rename(`${this.filename}.tmp`, this.filename);
      this.state = state;
      return result;
    });
    this.queue = next;
    return next;
  }
  create(roomId) {
    return this.mutate(state => {
      const number = Math.max(1, ...Object.values(state.instances).filter(item => item.roomId === roomId).map(item => item.number), Number(state.counters[roomId]) || 1) + 1;
      if (!Number.isSafeInteger(number)) throw new Error("多开页面编号超出可保存范围");
      const item = { id: INSTANCE_PREFIX + crypto.randomBytes(16).toString("hex"), roomId, number, createdAt: new Date().toISOString() };
      state.instances[item.id] = item;
      state.counters[roomId] = number;
      return item;
    });
  }
  rename(id, title) {
    const name = pageTitle(title);
    return this.mutate(state => { if (Object.hasOwn(state.instances, id)) state.instances[id].title = name; else state.titles[id] = name; });
  }
  forget(id) { return this.mutate(state => { delete state.instances[id]; }); }
  forgetRoom(roomId) {
    return this.mutate(state => {
      for (const [id, item] of Object.entries(state.instances)) if (item.roomId === roomId) delete state.instances[id];
      delete state.titles[roomId]; delete state.counters[roomId];
    });
  }
}

module.exports = { RoomInstanceRegistry, INSTANCE_PREFIX, INSTANCE_ID, pageTitle };
