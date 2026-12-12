"use strict";

const crypto = require("node:crypto");
const fs = require("node:fs");
const fsp = require("node:fs/promises");
const path = require("node:path");
const os = require("node:os");
const { BrowserWindow, WebContentsView, screen, Menu, nativeImage } = require("electron");
const { activateWindow } = require("./window-activation.cjs");

function escapeIconText(value) {
  return String(value).replace(/[&<>"']/g, (character) => (
    { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[character]
  ));
}

// 截屏整页同色（典型为纯白）= 内容尚未绘制，视为栅格化失败。
function imageIsUniformColor(image) {
  try {
    const small = image.resize({ width: 24, height: 24 });
    const buffer = small.toBitmap();
    if (buffer.length < 4) return true;
    const first = buffer.subarray(0, 3).toString("hex");
    const step = 4 * 3;
    for (let offset = step; offset + 3 <= buffer.length; offset += step) {
      if (buffer.subarray(offset, offset + 3).toString("hex") !== first) return false;
    }
    return true;
  } catch {
    return false;
  }
}

const WINDOW_STATE_FORMAT = "0.1";
const TAB_STRIP_HEIGHT = 36;
// "+" 房间选择面板展开时标签条视图的覆盖高度（36px 标签行 + 面板）。
// 面板是标签条页面的一部分：视图不临时加高，面板就会被 36px 视图边界裁掉，
// 用户只能看到搜索框（实测问题）。收起后恢复固定标签行高度。
const TAB_STRIP_PICKER_HEIGHT = 356;

function windowUsable(window) {
  return Boolean(window) && (typeof window.isDestroyed !== "function" || !window.isDestroyed());
}

function webContentsUsable(view) {
  const webContents = view?.webContents;
  return Boolean(webContents) && (typeof webContents.isDestroyed !== "function" || !webContents.isDestroyed());
}

function stripUsable(group) {
  return Boolean(group?.strip) && webContentsUsable(group.strip);
}

// 标签条视图当前应有的高度：固定标签行；下拉展开时加高为覆盖面板。
function stripViewHeight(group, contentHeight) {
  if (!group.pickerOpen) return TAB_STRIP_HEIGHT;
  const available = Number.isFinite(contentHeight) ? contentHeight - 40 : TAB_STRIP_PICKER_HEIGHT;
  return Math.max(TAB_STRIP_HEIGHT + 120, Math.min(TAB_STRIP_PICKER_HEIGHT, available));
}

function normalizeBounds(input) {
  if (!input || typeof input !== "object") return null;
  const bounds = {
    x: Math.round(Number(input.x)),
    y: Math.round(Number(input.y)),
    width: Math.round(Number(input.width)),
    height: Math.round(Number(input.height))
  };
  if (!Object.values(bounds).every(Number.isFinite)) return null;
  if (bounds.x < -100000 || bounds.x > 100000 || bounds.y < -100000 || bounds.y > 100000) return null;
  if (bounds.width < 480 || bounds.width > 8000 || bounds.height < 320 || bounds.height > 8000) return null;
  return bounds;
}

class RoomViewManager {
  constructor(mainWindow, roomStore, roomProtocolHandler, {
    ViewClass = WebContentsView,
    WindowClass = BrowserWindow,
    screenApi = screen,
    onWindowStateChange = () => {},
    windowStatePath = path.join(roomStore.dataRoot || ".", "room-window-state.json")
  } = {}) {
    this.mainWindow = mainWindow;
    this.roomStore = roomStore;
    this.roomProtocolHandler = roomProtocolHandler;
    this.ViewClass = ViewClass;
    this.WindowClass = WindowClass;
    this.screenApi = screenApi;
    this.onWindowStateChange = onWindowStateChange;
    this.windowStatePath = windowStatePath;
    this.views = new Map();
    this.detachedWindows = new Map();
    this.detachedGroups = new Map();
    this.stripSenders = new Map();
    this.lastActiveGroupId = null;
    this.draggingRoomId = null;
    this.senderRooms = new Map();
    this.windowBounds = new Map();
    this.activeRoomId = null;
    this.openEpoch = 0;
    this.viewport = { x: 296, y: 80, width: 900, height: 700 };
    this.persistTimer = null;
    this.persistQueue = Promise.resolve();
    this.isDestroying = false;
    this.browserService = null;
    const previousGuard = roomStore.beforeProgramChange;
    roomStore.beforeProgramChange = async roomId => {
      await previousGuard?.(roomId);
      const copies = [...this.views.keys()].filter(id => roomStore.getRoom(id)?.sourceRoomId === roomId);
      if (copies.length) throw new Error(`这个房间还有 ${copies.length} 个多开页面正在运行，请先关闭这些页面再更新程序；已保存内容会保留`);
    };
  }

  setBrowserService(browserService) {
    this.browserService = browserService || null;
  }

  handlePermissionsChanged(roomId) {
    const room = this.roomStore.getRoom(roomId);
    if (room?.requestedPermissions?.media?.includes("microphone") && !this.roomStore.hasPermission(roomId, "media", "microphone")) {
      // A permission check stops future requests, not existing MediaStream tracks.
      // Reload the owning renderer to end active capture immediately.
      const view = this.views.get(roomId);
      if (webContentsUsable(view)) view.webContents.reload();
    }
  }

  async init() {
    try {
      const stored = JSON.parse(await fsp.readFile(this.windowStatePath, "utf8"));
      if (stored?.formatVersion === WINDOW_STATE_FORMAT && stored.rooms && typeof stored.rooms === "object") {
        for (const [roomId, bounds] of Object.entries(stored.rooms)) {
          const normalized = normalizeBounds(bounds);
          if (normalized && roomId.length <= 200) this.windowBounds.set(roomId, normalized);
        }
      }
    } catch (error) {
      if (error.code !== "ENOENT") console.error("读取房间独立窗口状态失败", error);
    }
    return this;
  }

  getRoomIdForSender(senderId) {
    return this.senderRooms.get(senderId) ?? null;
  }

  getDialogParent(roomId) {
    // Resolve at invocation time: the same view can move between windows.
    const window = this.detachedWindows.get(roomId)?.window || this.mainWindow;
    if (!webContentsUsable(this.views.get(roomId)) || !windowUsable(window)) {
      throw new Error("房间窗口已关闭，请重新打开房间后再试");
    }
    return window;
  }

  getWindowStates() {
    return [...this.detachedWindows.keys()].map((roomId) => ({ roomId, mode: "detached" }));
  }

  emitWindowState(roomId, mode, reason) {
    try { this.onWindowStateChange({ roomId, mode, reason }); } catch (error) { console.error("同步房间窗口状态失败", error); }
  }

  setViewport(input) {
    if (!input || typeof input !== "object") return;
    const bounds = {
      x: Math.max(0, Math.round(Number(input.x) || 0)),
      y: Math.max(0, Math.round(Number(input.y) || 0)),
      width: Math.max(100, Math.round(Number(input.width) || 100)),
      height: Math.max(100, Math.round(Number(input.height) || 100))
    };
    this.viewport = bounds;
    const active = this.views.get(this.activeRoomId);
    if (active && !this.detachedWindows.has(this.activeRoomId)) active.setBounds(bounds);
    if (this.activeRoomId) this.browserService?.showRoom(this.activeRoomId);
  }

  createView(roomId) {
    const partitionHash = crypto.createHash("sha256").update(roomId).digest("hex").slice(0, 20);
    const view = new this.ViewClass({
      webPreferences: {
        preload: path.join(__dirname, "..", "preload", "room-preload.cjs"),
        nodeIntegration: false,
        contextIsolation: true,
        sandbox: true,
        webSecurity: true,
        allowRunningInsecureContent: false,
        backgroundThrottling: false,
        partition: `room-${partitionHash}`
      }
    });
    const webContents = view.webContents;
    const senderId = webContents.id;
    view.setBackgroundColor("#f4f7f5");
    webContents.setWindowOpenHandler(() => ({ action: "deny" }));
    webContents.on("will-navigate", (event, targetUrl) => {
      try {
        const parsed = new URL(targetUrl);
        if (parsed.protocol !== "room:" || parsed.hostname !== roomId) event.preventDefault();
      } catch {
        event.preventDefault();
      }
    });
    const mayUseMicrophone = (sender, permission, requestingUrl, details, types) => {
      if (sender !== webContents || permission !== "media" || details?.isMainFrame !== true) return false;
      if (!Array.isArray(types) || !types.length || types.some(type => type !== "audio")) return false;
      try {
        const url = new URL(requestingUrl);
        if (url.protocol !== "room:" || url.hostname !== roomId || url.username || url.password || url.port) return false;
        const room = this.roomStore.getRoom(roomId);
        return Boolean(room?.requestedPermissions?.media?.includes("microphone") && this.roomStore.hasPermission(roomId, "media", "microphone"));
      } catch { return false; }
    };
    webContents.session.setPermissionRequestHandler((sender, permission, callback, details) => {
      callback(mayUseMicrophone(sender, permission, details?.requestingUrl, details, details?.mediaTypes));
    });
    webContents.session.setPermissionCheckHandler((sender, permission, origin, details) =>
      mayUseMicrophone(sender, permission, details?.requestingUrl || origin, details, [details?.mediaType]));
    if (!webContents.session.protocol.isProtocolHandled("room")) {
      webContents.session.protocol.handle("room", this.roomProtocolHandler);
    }
    webContents.on("destroyed", () => {
      this.senderRooms.delete(senderId);
      // Electron can finish closing the previous renderer after the same room
      // has reopened. Its callback must not remove the replacement or its guests.
      if (this.views.get(roomId) !== view) return;
      this.browserService?.destroyRoom(roomId);
      this.views.delete(roomId);
      if (this.activeRoomId === roomId) this.activeRoomId = null;
      const detached = this.detachedWindows.get(roomId);
      if (detached) {
        this.detachedWindows.delete(roomId);
        detached.allowClose = true;
        if (windowUsable(detached.window)) detached.window.destroy();
      }
    });
    this.senderRooms.set(senderId, roomId);
    this.views.set(roomId, view);
    return view;
  }

  async ensureViewLoaded(roomId, room) {
    await this.roomStore.assertRoomCompatible(roomId);
    let view = this.views.get(roomId);
    if (!webContentsUsable(view)) view = this.createView(roomId);
    const expectedUrl = `room://${roomId}/${room.entry}`;
    if (view.webContents.getURL() !== expectedUrl) await view.webContents.loadURL(expectedUrl);
    return view;
  }

  async open(roomId) {
    const room = this.roomStore.getRoom(roomId);
    if (!room) throw new Error("房间不存在");
    const detached = this.detachedWindows.get(roomId);
    if (detached && windowUsable(detached.window)) {
      if (detached.groupId) this.activateGroupTab(detached.groupId, roomId);
      this.focusDetached(roomId);
      return { ...room, windowMode: "detached" };
    }
    this.hide();
    const openEpoch = this.openEpoch;
    const view = await this.ensureViewLoaded(roomId, room);
    if (openEpoch !== this.openEpoch || !webContentsUsable(view)) {
      return { ...room, windowMode: "superseded" };
    }
    this.mainWindow.contentView.addChildView(view);
    view.setBounds(this.viewport);
    this.activeRoomId = roomId;
    view.webContents.focus();
    this.browserService?.showRoom(roomId);
    return { ...room, windowMode: "attached" };
  }

  hide() {
    this.openEpoch += 1;
    // A previous asynchronous open may have left a view attached after another
    // room became active. Remove every attached room before showing a modal.
    for (const [roomId, view] of this.views) {
      if (this.detachedWindows.has(roomId)) continue;
      this.browserService?.hideRoom(roomId);
      try { this.mainWindow.contentView.removeChildView(view); } catch {}
    }
    this.activeRoomId = null;
  }

  cursorOutsideMainWindow() {
    if (!windowUsable(this.mainWindow) || typeof this.mainWindow.getBounds !== "function") return true;
    const point = this.screenApi?.getCursorScreenPoint?.();
    if (!point) return true;
    const bounds = this.mainWindow.getBounds();
    return point.x < bounds.x || point.y < bounds.y || point.x >= bounds.x + bounds.width || point.y >= bounds.y + bounds.height;
  }

  clampToDisplay(bounds) {
    const normalized = normalizeBounds(bounds) || { x: 80, y: 80, width: 1000, height: 720 };
    const display = this.screenApi?.getDisplayMatching?.(normalized);
    const area = display?.workArea;
    if (!area) return normalized;
    const width = Math.min(normalized.width, area.width);
    const height = Math.min(normalized.height, area.height);
    return {
      width,
      height,
      x: Math.min(Math.max(normalized.x, area.x), area.x + area.width - width),
      y: Math.min(Math.max(normalized.y, area.y), area.y + area.height - height)
    };
  }

  detachedBounds(roomId, fromDrag) {
    const stored = this.windowBounds.get(roomId);
    if (stored) return this.clampToDisplay(stored);
    const main = windowUsable(this.mainWindow) && typeof this.mainWindow.getBounds === "function"
      ? this.mainWindow.getBounds()
      : { x: 20, y: 20, width: 1200, height: 800 };
    const width = Math.max(720, Math.min(1180, main.width - 120));
    const height = Math.max(556, Math.min(820, main.height - 100));
    const cursor = fromDrag ? this.screenApi?.getCursorScreenPoint?.() : null;
    return this.clampToDisplay({
      width,
      height,
      x: cursor ? cursor.x - Math.round(width / 2) : main.x + 70,
      y: cursor ? cursor.y - 24 : main.y + 70
    });
  }

  groupForRoom(roomId) {
    const record = this.detachedWindows.get(roomId);
    return record?.groupId ? this.detachedGroups.get(record.groupId) || null : null;
  }

  // 标签条占用窗口顶部的固定高度；浏览器房间 guest 视图等据此避开标签条。
  groupContentInsets(roomId) {
    const group = this.groupForRoom(roomId);
    return { y: stripUsable(group) ? TAB_STRIP_HEIGHT : 0 };
  }

  resizeGroup(group) {
    if (!group || !windowUsable(group.window)) return;
    // Windows 最小化时 getContentBounds 会返回异常小尺寸（约 110×30），
    // 此时保持视图原状；恢复/显示事件会重新铺满。窗口最小尺寸为 480×356。
    if (group.window.isMinimized?.()) return;
    const content = group.window.getContentBounds?.() || group.window.getBounds?.() || { width: 800, height: 600 };
    if (content.width < 480 || content.height < 356) return;
    const stripHeight = stripUsable(group) ? TAB_STRIP_HEIGHT : 0;
    if (stripHeight) {
      // 标签条创建时后于房间视图挂载（在上层）：下拉展开时临时加高覆盖房间顶部，
      // 房间视图 bounds 不动，避免内容跳动，guest 视图锚点也不受影响。
      group.strip.setBounds({ x: 0, y: 0, width: content.width, height: stripViewHeight(group, content.height) });
    }
    const activeView = this.views.get(group.activeRoomId);
    if (webContentsUsable(activeView)) {
      activeView.setBounds({ x: 0, y: stripHeight, width: content.width, height: content.height - stripHeight });
    }
    if (group.activeRoomId) this.browserService?.showRoom(group.activeRoomId);
  }

  resizeDetached(record) {
    const group = record?.groupId ? this.detachedGroups.get(record.groupId) : null;
    if (group) return this.resizeGroup(group);
    if (!windowUsable(record?.window) || !webContentsUsable(record.view)) return;
    if (record.window.isMinimized?.()) return;
    const content = record.window.getContentBounds?.() || record.window.getBounds?.() || { width: 800, height: 600 };
    if (content.width < 480 || content.height < 320) return;
    record.view.setBounds({ x: 0, y: 0, width: content.width, height: content.height });
    const roomId = this.getRoomIdForSender(record.view.webContents?.id);
    if (roomId) this.browserService?.showRoom(roomId);
  }

  captureGroupBounds(group) {
    if (!group || !windowUsable(group.window) || typeof group.window.getBounds !== "function") return;
    const bounds = normalizeBounds(group.window.getBounds());
    if (!bounds) return;
    for (const roomId of group.rooms) this.windowBounds.set(roomId, bounds);
    this.schedulePersist();
  }

  captureDetachedBounds(roomId, record) {
    const group = record?.groupId ? this.detachedGroups.get(record.groupId) : null;
    if (group) return this.captureGroupBounds(group);
    if (!windowUsable(record?.window) || typeof record.window.getBounds !== "function") return;
    const bounds = normalizeBounds(record.window.getBounds());
    if (!bounds) return;
    this.windowBounds.set(roomId, bounds);
    this.schedulePersist();
  }

  schedulePersist() {
    if (this.persistTimer) clearTimeout(this.persistTimer);
    this.persistTimer = setTimeout(() => {
      this.persistTimer = null;
      this.persistWindowStates().catch((error) => console.error("保存房间独立窗口状态失败", error));
    }, 250);
    this.persistTimer.unref?.();
  }

  async persistWindowStates() {
    const payload = {
      formatVersion: WINDOW_STATE_FORMAT,
      rooms: Object.fromEntries(this.windowBounds)
    };
    this.persistQueue = this.persistQueue.then(async () => {
      await fsp.mkdir(path.dirname(this.windowStatePath), { recursive: true });
      const temporaryPath = `${this.windowStatePath}.tmp`;
      await fsp.writeFile(temporaryPath, `${JSON.stringify(payload, null, 2)}\n`, "utf8");
      await fsp.rename(temporaryPath, this.windowStatePath);
    });
    return this.persistQueue;
  }

  focusDetached(roomId) {
    const record = this.detachedWindows.get(roomId);
    if (!record) return false;
    const group = record.groupId ? this.detachedGroups.get(record.groupId) : null;
    if (group) {
      this.lastActiveGroupId = group.id;
      const activeView = this.views.get(group.activeRoomId);
      return activateWindow(group.window, activeView?.webContents);
    }
    return activateWindow(record.window, record.view?.webContents);
  }

  activateGroupTab(groupId, roomId) {
    const group = this.detachedGroups.get(groupId);
    if (!group || !windowUsable(group.window)) return false;
    if (!group.rooms.includes(roomId)) return false;
    const activeRoom = this.roomStore.getRoom(roomId) || { id: roomId, name: roomId };
    const stripHeight = stripUsable(group) ? TAB_STRIP_HEIGHT : 0;
    for (const otherId of group.rooms) {
      if (otherId === roomId) continue;
      const otherView = this.views.get(otherId);
      if (webContentsUsable(otherView)) {
        try { group.window.contentView.removeChildView(otherView); } catch {}
        this.browserService?.hideRoom(otherId);
      }
    }
    const view = this.views.get(roomId);
    if (!webContentsUsable(view)) return false;
    const wasActive = group.activeRoomId === roomId;
    group.activeRoomId = roomId;
    const content = group.window.getContentBounds?.() || { width: 800, height: 600 };
    group.window.contentView.addChildView(view);
    view.setBounds({ x: 0, y: stripHeight, width: content.width, height: Math.max(200, content.height - stripHeight) });
    if (typeof group.window.setTitle === "function") group.window.setTitle(`${activeRoom.pageName || activeRoom.name} · 千万间`);
    this.browserService?.showRoom(roomId);
    if (!wasActive) view.webContents.focus();
    this.applyRoomWindowIcon(group.window, activeRoom)
      .catch((error) => console.error("设置独立房间窗口图标失败", error));
    this.pushStripState(group);
    return true;
  }

  pushStripState(group) {
    if (!stripUsable(group)) return;
    const tabs = group.rooms.map((roomId) => {
      const room = this.roomStore.getRoom(roomId);
      return {
        roomId,
        name: room?.pageName || room?.name || roomId,
        iconUrl: room?.icon ? `room://${roomId}/${room.icon}` : null,
        active: roomId === group.activeRoomId
      };
    });
    const rooms = this.roomStore.listRooms().map((room) => ({
      roomId: room.id,
      name: room.pageName || room.name,
      inGroup: group.rooms.includes(room.id)
    }));
    try { group.strip.webContents.send("roomTabs:state", { groupId: group.id, tabs, rooms, pickerOpen: Boolean(group.pickerOpen) }); } catch {}
  }

  setGroupPickerOpen(groupId, open) {
    const group = this.detachedGroups.get(String(groupId || ""));
    if (!group || !stripUsable(group)) return false;
    const next = Boolean(open);
    if (group.pickerOpen === next) return true;
    group.pickerOpen = next;
    this.resizeGroup(group);
    this.pushStripState(group);
    return true;
  }

  registerStripSender(senderId, groupId) {
    const group = this.detachedGroups.get(String(groupId || ""));
    if (!group || !stripUsable(group) || group.strip.webContents.id !== senderId) throw new Error("标签条身份无效");
    this.stripSenders.set(senderId, group.id);
    this.pushStripState(group);
    return true;
  }

  handleStripAction(senderId, payload) {
    const groupId = this.stripSenders.get(senderId);
    if (!groupId || !payload || typeof payload !== "object" || payload.groupId !== groupId) throw new Error("标签条身份无效");
    const roomId = String(payload.roomId || "").trim();
    if (payload.type === "activate") {
      this.setGroupPickerOpen(groupId, false);
      this.activateGroupTab(groupId, roomId);
      return { ok: true };
    }
    if (payload.type === "closeTab") {
      this.dock(roomId, { reason: "tab-close" }).catch((error) => console.error("从标签条关闭房间失败", error));
      return { ok: true };
    }
    if (payload.type === "openRoom") {
      this.setGroupPickerOpen(groupId, false);
      this.openRoomInGroup(groupId, roomId)
        .then(() => this.pushStripState(this.detachedGroups.get(groupId)))
        .catch((error) => console.error("从标签条打开房间失败", error));
      return { ok: true };
    }
    if (payload.type === "picker") {
      // "+" 下拉展开/收起：展开时主进程加高标签条视图，面板才不会被 36px 裁掉。
      this.setGroupPickerOpen(groupId, payload.open);
      return { ok: true };
    }
    if (payload.type === "dropRoom") {
      // 拖入房间：优先用 dataTransfer 里的房间 ID，读不到时回退主进程记录的拖拽中房间。
      const roomIdForDrop = roomId || this.draggingRoomId;
      if (!roomIdForDrop) throw new Error("拖入的房间不明确");
      this.moveRoomToGroup(groupId, roomIdForDrop)
        .catch((error) => console.error("拖入房间到独立窗口失败", error));
      return { ok: true };
    }
    if (payload.type === "moveTab") {
      // 从另一个独立窗口的标签条拖过来的房间标签：移入本窗口。
      this.moveRoomToGroup(groupId, roomId)
        .catch((error) => console.error("移动房间标签失败", error));
      return { ok: true };
    }
    throw new Error("未知的标签条操作");
  }

  async openRoomInGroup(groupId, roomId) {
    const group = this.detachedGroups.get(groupId);
    if (!group || !windowUsable(group.window)) throw new Error("独立窗口已关闭");
    const record = this.detachedWindows.get(roomId);
    if (record) {
      if (record.groupId === groupId) this.activateGroupTab(groupId, roomId);
      else this.focusDetached(roomId);
      return;
    }
    const room = this.roomStore.getRoom(roomId);
    if (!room) throw new Error("房间不存在");
    const view = await this.ensureViewLoaded(roomId, room);
    this.browserService?.hideRoom(roomId);
    if (this.activeRoomId === roomId) this.hide();
    else {
      try { this.mainWindow.contentView.removeChildView(view); } catch {}
    }
    this.addRoomToGroup(group, roomId, view);
    this.focusDetached(roomId);
    this.emitWindowState(roomId, "detached", "tab-strip");
  }

  addRoomToGroup(group, roomId, view) {
    group.rooms.push(roomId);
    this.detachedWindows.set(roomId, { window: group.window, view, allowClose: false, groupId: group.id });
    this.lastActiveGroupId = group.id;
    this.activateGroupTab(group.id, roomId);
  }

  removeRoomFromGroup(roomId) {
    const record = this.detachedWindows.get(roomId);
    const group = record?.groupId ? this.detachedGroups.get(record.groupId) : null;
    if (!group) return null;
    const index = group.rooms.indexOf(roomId);
    if (index >= 0) group.rooms.splice(index, 1);
    let nextActive = null;
    if (group.activeRoomId === roomId) {
      nextActive = group.rooms[Math.min(index, group.rooms.length - 1)] || group.rooms[group.rooms.length - 1] || null;
      group.activeRoomId = nextActive;
    }
    if (!group.rooms.length) {
      this.detachedGroups.delete(group.id);
      if (this.lastActiveGroupId === group.id) this.lastActiveGroupId = null;
      this.stripSenders.delete(group.strip?.webContents?.id);
    }
    return { group, nextActive, emptied: !group.rooms.length };
  }

  destroyGroupWindow(group) {
    if (!group) return;
    if (this.lastActiveGroupId === group.id) this.lastActiveGroupId = null;
    this.stripSenders.delete(group.strip?.webContents?.id);
    if (windowUsable(group.window)) group.window.destroy();
  }

  async applyRoomWindowIcon(window, room) {
    try {
      if (process.platform === "win32" && typeof window.setAppDetails === "function") {
        window.setAppDetails({ appId: room.id });
      }
      const image = await this.resolveRoomIconImage(room);
      if (image && !image.isEmpty() && typeof window.setIcon === "function") window.setIcon(image);
    } catch (error) {
      console.error("应用房间窗口图标失败", error);
    }
  }

  async resolveRoomIconImage(room) {
    const iconPath = typeof room.icon === "string" ? room.icon : "";
    const extension = path.extname(iconPath).toLowerCase();
    const fallbackText = escapeIconText((room.pageName || room.name || "房").slice(0, 1) || "房");
    const tileMarkup = `<div style="width:256px;height:256px;background:#2b594c;color:#d7f36a;font-family:'Microsoft YaHei UI','Microsoft YaHei',sans-serif;font-weight:900;font-size:132px;line-height:256px;text-align:center;border-radius:52px">${fallbackText}</div>`;
    if (iconPath && extension !== ".svg") {
      try {
        const file = await this.roomStore.resolveProgramFile(room.id, iconPath);
        const image = nativeImage.createFromPath(file.path);
        if (!image.isEmpty()) return image.resize({ width: 256 });
      } catch {}
    }
    const attempts = [];
    if (iconPath && extension === ".svg") {
      try {
        const file = await this.roomStore.resolveProgramFile(room.id, iconPath);
        const svgBase64 = Buffer.from(await fsp.readFile(file.path), "utf8").toString("base64");
        attempts.push(`<img src="data:image/svg+xml;base64,${svgBase64}" style="width:256px;height:256px">`);
      } catch {}
    }
    attempts.push(tileMarkup);
    // 每种内容重试多次强制合成（截到整页白/纯色视为失败）；SVG 失败回退字块；
    // 全部失败返回 null：调用方跳过 setIcon，保留应用默认图标，绝不交付纯白图块。
    let delays = [0, 250, 700];
    for (const markup of attempts) {
      for (const delay of delays) {
        const captured = await this.rasterizeIconMarkup(markup, delay);
        if (captured) return captured;
      }
      delays = [250, 700];
    }
    return null;
  }

  async rasterizeIconMarkup(innerMarkup, settleDelayMs = 0, requireContent = true) {
    const renderWindow = new BrowserWindow({
      width: 256,
      height: 256,
      useContentSize: true,
      show: false,
      frame: false,
      paintWhenInitiallyHidden: true,
      backgroundThrottling: false,
      webPreferences: { sandbox: true, nodeIntegration: false, contextIsolation: true }
    });
    const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
    const pagePath = path.join(os.tmpdir(), `roomillion-icon-${crypto.randomUUID()}.html`);
    try {
      await fsp.writeFile(pagePath, `<!doctype html><html><head><meta charset="utf-8"><style>html,body{margin:0;overflow:hidden}</style></head><body>${innerMarkup}</body></html>`, "utf8");
      await renderWindow.loadFile(pagePath);
      // 等图片/字体真正解码绘制完成，再截屏；否则会截到空白页。
      await renderWindow.webContents.executeJavaScript(`(async () => {
        try { await Promise.all([...document.images].map((image) => image.decode().catch(() => {}))); } catch {}
        if (document.fonts?.ready) await document.fonts.ready;
        await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
        await new Promise((resolve) => setTimeout(resolve, ${Math.max(60, settleDelayMs)}));
      })()`);
      // 隐藏窗口的 capturePage 可能拒绝或截到未合成的白帧；
      // invalidate → showInactive 逐级强制合成，仍失败则返回 null 交给调用方回退。
      let image = null;
      for (const settleDelay of [Math.max(60, settleDelayMs), 250, 600]) {
        try { image = await renderWindow.webContents.capturePage(); } catch { image = null; }
        const hasContent = image && !image.isEmpty() && !imageIsUniformColor(image);
        if (!requireContent || hasContent) break;
        renderWindow.webContents.invalidate();
        if (!renderWindow.isVisible()) renderWindow.showInactive();
        await sleep(settleDelay);
      }
      return image && !image.isEmpty() && !imageIsUniformColor(image) ? image : null;
    } finally {
      if (!renderWindow.isDestroyed()) renderWindow.destroy();
      fsp.unlink(pagePath).catch(() => {});
    }
  }

  attachToMain(roomId, view) {
    this.hide();
    this.browserService?.hideRoom(roomId);
    this.mainWindow.contentView.addChildView(view);
    view.setBounds(this.viewport);
    this.activeRoomId = roomId;
    view.webContents.focus();
    if (typeof this.mainWindow.isMinimized === "function" && this.mainWindow.isMinimized()) this.mainWindow.restore();
    this.mainWindow.show?.();
    this.mainWindow.focus?.();
    this.browserService?.showRoom(roomId);
  }

  async detach(roomId, { force = false, fromDrag = false, targetGroup } = {}) {
    const room = this.roomStore.getRoom(roomId);
    if (!room) throw new Error("房间不存在");
    const existing = this.detachedWindows.get(roomId);
    if (existing && windowUsable(existing.window)) {
      this.focusDetached(roomId);
      if (existing.groupId && targetGroup !== "new") this.activateGroupTab(existing.groupId, roomId);
      return { roomId, mode: "detached", detached: false };
    }
    if (!force && !this.cursorOutsideMainWindow()) return { roomId, mode: "attached", detached: false };
    const view = await this.ensureViewLoaded(roomId, room);
    this.browserService?.hideRoom(roomId);
    if (this.activeRoomId === roomId) this.hide();
    else {
      try { this.mainWindow.contentView.removeChildView(view); } catch {}
    }
    const group = this.resolveDetachTargetGroup(targetGroup);
    if (group) {
      this.addRoomToGroup(group, roomId, view);
      this.focusDetached(roomId);
      this.emitWindowState(roomId, "detached", fromDrag ? "drag" : "button");
      this.applyRoomWindowIcon(group.window, room)
        .catch((error) => console.error("设置独立房间窗口图标失败", error));
      return { roomId, mode: "detached", detached: true };
    }
    const bounds = this.detachedBounds(roomId, fromDrag);
    const created = this.createGroupWindow(roomId, room, view, bounds);
    this.emitWindowState(roomId, "detached", fromDrag ? "drag" : "button");
    return { roomId, mode: "detached", detached: true, groupId: created.id };
  }

  resolveDetachTargetGroup(targetGroup) {
    if (targetGroup === "new") return null;
    if (typeof targetGroup === "string" && targetGroup) {
      const group = this.detachedGroups.get(targetGroup);
      return group && windowUsable(group.window) ? group : null;
    }
    // 默认不并入既有窗口：每次独立窗口打开都新建（拖入标签条才会并组）。
    return null;
  }

  beginRoomDrag(roomId) {
    const room = this.roomStore.getRoom(roomId);
    if (!room) throw new Error("房间不存在");
    this.draggingRoomId = roomId;
  }

  endRoomDrag() {
    this.draggingRoomId = null;
  }

  // 把房间放进目标独立窗口：已在其他独立窗口的房间会从原组移入（原组空了就销毁），
  // 未独立打开的房间会加载视图后并入。
  async moveRoomToGroup(targetGroupId, roomId) {
    const target = this.detachedGroups.get(targetGroupId);
    if (!target || !windowUsable(target.window)) throw new Error("目标独立窗口已关闭");
    const room = this.roomStore.getRoom(roomId);
    if (!room) throw new Error("房间不存在");
    const record = this.detachedWindows.get(roomId);
    if (record) {
      if (record.groupId === target.id) {
        this.activateGroupTab(target.id, roomId);
        return { roomId, mode: "detached", moved: false };
      }
      const sourceGroup = record.groupId ? this.detachedGroups.get(record.groupId) : null;
      this.captureDetachedBounds(roomId, record);
      record.allowClose = true;
      try { record.window.contentView.removeChildView(record.view); } catch {}
      this.detachedWindows.delete(roomId);
      if (sourceGroup) {
        const index = sourceGroup.rooms.indexOf(roomId);
        if (index >= 0) sourceGroup.rooms.splice(index, 1);
        if (sourceGroup.activeRoomId === roomId) {
          sourceGroup.activeRoomId = sourceGroup.rooms[Math.min(index, sourceGroup.rooms.length - 1)] || sourceGroup.rooms[sourceGroup.rooms.length - 1] || null;
        }
        if (sourceGroup.rooms.length) {
          this.resizeGroup(sourceGroup);
          this.pushStripState(sourceGroup);
        } else {
          this.destroyGroupWindow(sourceGroup);
        }
      }
      this.addRoomToGroup(target, roomId, record.view);
      this.focusDetached(roomId);
      this.emitWindowState(roomId, "detached", "tab-drop");
      return { roomId, mode: "detached", moved: true };
    }
    const view = await this.ensureViewLoaded(roomId, room);
    this.browserService?.hideRoom(roomId);
    if (this.activeRoomId === roomId) this.hide();
    else {
      try { this.mainWindow.contentView.removeChildView(view); } catch {}
    }
    this.addRoomToGroup(target, roomId, view);
    this.focusDetached(roomId);
    this.emitWindowState(roomId, "detached", "tab-drop");
    return { roomId, mode: "detached", moved: true };
  }

  createGroupWindow(roomId, room, view, bounds) {
    const groupId = `group-${crypto.randomUUID()}`;
    const detachedWindow = new this.WindowClass({
      ...bounds,
      minWidth: 480,
      minHeight: 356,
      show: false,
      title: `${room.pageName || room.name} · 千万间`,
      backgroundColor: "#07120e",
      // 隐藏原生标题栏与菜单栏：标签条顶到窗口最上方，系统窗口按钮由
      // titleBarOverlay 叠加在右上角（与主窗口、AI 窗口同一模式）。
      titleBarStyle: "hidden",
      titleBarOverlay: {
        color: "#eef1f5",
        symbolColor: "#42574e",
        height: TAB_STRIP_HEIGHT
      },
      autoHideMenuBar: true,
      webPreferences: {
        nodeIntegration: false,
        contextIsolation: true,
        sandbox: true,
        webSecurity: true
      }
    });
    const group = { id: groupId, window: detachedWindow, strip: null, rooms: [roomId], activeRoomId: roomId, allowClose: false, pickerOpen: false };
    this.detachedGroups.set(groupId, group);
    this.detachedWindows.set(roomId, { window: detachedWindow, view, allowClose: false, groupId });
    this.lastActiveGroupId = groupId;
    // 标签条已承担窗口操作：合并/关闭由每个标签的 × 与"+"下拉完成，不再挂原生菜单。
    detachedWindow.webContents?.setWindowOpenHandler?.(() => ({ action: "deny" }));
    detachedWindow.webContents?.on?.("will-navigate", (event) => event.preventDefault());
    detachedWindow.contentView.addChildView(view);
    try {
      const strip = new this.ViewClass({
        webPreferences: {
          preload: path.join(__dirname, "..", "preload", "room-tabs-preload.cjs"),
          nodeIntegration: false,
          contextIsolation: true,
          sandbox: true
        }
      });
      // 透明基底：标签行由页面自身画成不透明；下拉展开的加高区域内，
      // 面板悬浮在房间视图之上（半透明遮罩 + 白色面板）。
      strip.setBackgroundColor("#00000000");
      group.strip = strip;
      this.stripSenders.set(strip.webContents.id, groupId);
      detachedWindow.contentView.addChildView(strip);
      strip.webContents.loadFile(path.join(__dirname, "..", "renderer", "room-tabs.html"), { query: { groupId } });
      strip.webContents.on("destroyed", () => { if (group.strip === strip) group.strip = null; });
    } catch (error) {
      console.error("创建房间标签条失败，独立窗口将以无标签条模式运行", error);
      if (group.strip) {
        try { group.window.contentView.removeChildView(group.strip); } catch {}
        group.strip = null;
      }
    }
    this.resizeGroup(group);
    detachedWindow.on("resize", () => {
      this.resizeGroup(group);
      this.captureGroupBounds(group);
    });
    detachedWindow.on("move", () => this.captureGroupBounds(group));
    detachedWindow.on("restore", () => this.resizeGroup(group));
    detachedWindow.on("show", () => this.resizeGroup(group));
    detachedWindow.on("maximize", () => this.resizeGroup(group));
    detachedWindow.on("unmaximize", () => this.resizeGroup(group));
    // 窗口失焦时收起"+"下拉：避免面板覆盖在房间顶部却已无人操作。
    detachedWindow.on("blur", () => this.setGroupPickerOpen(group.id, false));
    detachedWindow.on("close", (event) => {
      if (group.allowClose || this.isDestroying) return;
      event.preventDefault();
      Promise.all(group.rooms.map((id) => this.dock(id, { reason: "window-close" }).catch((error) => {
        console.error("收回独立房间窗口失败", error);
        this.close(id);
      }))).catch((error) => console.error("收回独立房间窗口失败", error));
    });
    detachedWindow.on("closed", () => {
      this.stripSenders.delete(group.strip?.webContents?.id);
      for (const id of [...group.rooms]) {
        const record = this.detachedWindows.get(id);
        if (!record || record.groupId !== group.id) continue;
        this.detachedWindows.delete(id);
        if (!this.isDestroying && webContentsUsable(record.view) && windowUsable(this.mainWindow)) {
          this.attachToMain(id, record.view);
          this.emitWindowState(id, "attached", "window-closed");
        } else if (webContentsUsable(record.view)) {
          record.view.webContents.close();
        }
      }
      this.detachedGroups.delete(group.id);
      if (this.lastActiveGroupId === group.id) this.lastActiveGroupId = null;
    });
    this.resizeGroup(group);
    this.browserService?.showRoom(roomId);
    this.applyRoomWindowIcon(detachedWindow, room)
      .catch((error) => console.error("设置独立房间窗口图标失败", error));
    this.pushStripState(group);
    return group;
  }

  async dock(roomId, { reason = "button" } = {}) {
    const record = this.detachedWindows.get(roomId);
    if (!record) {
      const room = this.roomStore.getRoom(roomId);
      if (!room) throw new Error("房间不存在");
      return { roomId, mode: "attached", docked: false };
    }
    const group = record.groupId ? this.detachedGroups.get(record.groupId) : null;
    this.captureDetachedBounds(roomId, record);
    this.browserService?.hideRoom(roomId);
    record.allowClose = true;
    try { record.window.contentView.removeChildView(record.view); } catch {}
    this.detachedWindows.delete(roomId);
    if (group) {
      const index = group.rooms.indexOf(roomId);
      if (index >= 0) group.rooms.splice(index, 1);
      if (group.activeRoomId === roomId) {
        group.activeRoomId = group.rooms[Math.min(index, group.rooms.length - 1)] || group.rooms[group.rooms.length - 1] || null;
      }
      if (!group.rooms.length) this.destroyGroupWindow(group);
    } else if (windowUsable(record.window)) {
      record.window.destroy();
    }
    if (!windowUsable(this.mainWindow)) {
      if (webContentsUsable(record.view)) record.view.webContents.close();
      return { roomId, mode: "closed", docked: false };
    }
    this.attachToMain(roomId, record.view);
    if (group && group.rooms.length && windowUsable(group.window)) {
      this.resizeGroup(group);
      this.pushStripState(group);
      const activeRoom = group.activeRoomId ? this.roomStore.getRoom(group.activeRoomId) : null;
      if (activeRoom) {
        if (typeof group.window.setTitle === "function") group.window.setTitle(`${activeRoom.pageName || activeRoom.name} · 千万间`);
        this.applyRoomWindowIcon(group.window, activeRoom)
          .catch((error) => console.error("设置独立房间窗口图标失败", error));
      }
    }
    this.emitWindowState(roomId, "attached", reason);
    return { roomId, mode: "attached", docked: true };
  }

  close(roomId) {
    this.browserService?.destroyRoom(roomId);
    const view = this.views.get(roomId);
    const detached = this.detachedWindows.get(roomId);
    const group = detached?.groupId ? this.detachedGroups.get(detached.groupId) : null;
    if (detached) {
      this.captureDetachedBounds(roomId, detached);
      detached.allowClose = true;
      try { detached.window.contentView.removeChildView(detached.view); } catch {}
      this.detachedWindows.delete(roomId);
      if (group) {
        const index = group.rooms.indexOf(roomId);
        if (index >= 0) group.rooms.splice(index, 1);
        if (group.activeRoomId === roomId) {
          group.activeRoomId = group.rooms[Math.min(index, group.rooms.length - 1)] || group.rooms[group.rooms.length - 1] || null;
        }
        if (!group.rooms.length) this.destroyGroupWindow(group);
      } else if (windowUsable(detached.window)) detached.window.destroy();
    }
    if (!view) return;
    const webContents = view.webContents;
    if (this.activeRoomId === roomId) this.hide();
    else if (!detached) {
      try { this.mainWindow.contentView.removeChildView(view); } catch {}
    }
    if (group && group.rooms.length && group.activeRoomId && windowUsable(group.window)) {
      this.activateGroupTab(group.id, group.activeRoomId);
    }
    if (webContents) this.senderRooms.delete(webContents.id);
    this.views.delete(roomId);
    if (webContents && !webContents.isDestroyed()) webContents.close();
    this.emitWindowState(roomId, "closed", "close-room");
  }

  destroyAll() {
    this.isDestroying = true;
    for (const roomId of [...this.views.keys()]) this.close(roomId);
    this.isDestroying = false;
  }

  async dispose() {
    this.destroyAll();
    if (this.persistTimer) {
      clearTimeout(this.persistTimer);
      this.persistTimer = null;
    }
    await this.persistWindowStates();
  }
}

module.exports = { RoomViewManager, WINDOW_STATE_FORMAT, normalizeBounds };
