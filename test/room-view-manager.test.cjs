"use strict";

const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const fsp = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const { RoomViewManager, normalizeBounds } = require("../src/main/room-view-manager.cjs");

let nextWebContentsId = 40;

class FakeContentView {
  constructor() { this.children = new Set(); }
  addChildView(view) { this.children.add(view); }
  removeChildView(view) { this.children.delete(view); }
}

class FakeWebContents extends EventEmitter {
  constructor(owner) {
    super();
    this.owner = owner;
    this.id = nextWebContentsId++;
    this.destroyed = false;
    this.url = "";
    this.focusCount = 0;
    this.session = {
      protocol: { isProtocolHandled: () => true, handle: () => {} },
      setPermissionRequestHandler: handler => { this.permissionRequest = handler; },
      setPermissionCheckHandler: handler => { this.permissionCheck = handler; }
    };
  }

  setWindowOpenHandler(handler) { this.windowOpenHandler = handler; }
  isDestroyed() { return this.destroyed; }
  getURL() { return this.url; }
  async loadURL(url) { this.url = url; }
  focus() { this.focusCount += 1; }
  close() {
    if (this.destroyed) return;
    this.destroyed = true;
    this.owner.webContents = undefined;
    this.emit("destroyed");
  }
}

class FakeView {
  constructor(options) {
    this.options = options;
    this.webContents = new FakeWebContents(this);
    this.bounds = null;
  }
  setBackgroundColor() {}
  setBounds(bounds) { this.bounds = { ...bounds }; }
}

// 能承载标签条页面的视图：FakeWebContents 需要有 loadFile，否则组会降级为无标签条模式。
class StripHostView extends FakeView {
  constructor(options) {
    super(options);
    this.webContents.loadFile = async () => {};
  }
}

class FakeMainWindow extends EventEmitter {
  constructor() {
    super();
    this.contentView = new FakeContentView();
    this.bounds = { x: 100, y: 80, width: 1200, height: 800 };
    this.destroyed = false;
    this.focusCount = 0;
  }
  getBounds() { return { ...this.bounds }; }
  isDestroyed() { return this.destroyed; }
  isMinimized() { return false; }
  show() { this.shown = true; }
  focus() { this.focusCount += 1; }
}

class FakeDetachedWindow extends EventEmitter {
  static instances = [];

  constructor(options) {
    super();
    this.options = options;
    this.bounds = { x: options.x, y: options.y, width: options.width, height: options.height };
    this.contentView = new FakeContentView();
    this.destroyed = false;
    this.webContents = new EventEmitter();
    this.webContents.setWindowOpenHandler = (handler) => { this.windowOpenHandler = handler; };
    this.focusCount = 0;
    FakeDetachedWindow.instances.push(this);
  }
  removeMenu() { this.menuRemoved = true; }
  isDestroyed() { return this.destroyed; }
  isMinimized() { return false; }
  getBounds() { return { ...this.bounds }; }
  getContentBounds() { return { x: this.bounds.x, y: this.bounds.y, width: this.bounds.width, height: this.bounds.height }; }
  setBounds(bounds) { this.bounds = { ...bounds }; }
  show() { this.shown = true; }
  focus() { this.focusCount += 1; }
  destroy() {
    if (this.destroyed) return;
    this.destroyed = true;
    this.emit("closed");
  }
  closeFromUser() {
    const event = { prevented: false, preventDefault() { this.prevented = true; } };
    this.emit("close", event);
    if (!event.prevented) this.destroy();
    return event;
  }
}

function fixture({ cursor = { x: 1600, y: 300 }, windowStatePath } = {}) {
  const mainWindow = new FakeMainWindow();
  const rooms = new Map([["cn.zhibian.test.room", {
    id: "cn.zhibian.test.room",
    name: "测试房间",
    version: "1.0.0",
    entry: "app/index.html"
  }], ["cn.zhibian.test.second", {
    id: "cn.zhibian.test.second",
    name: "新安装的房间",
    version: "1.0.0",
    entry: "app/index.html"
  }]]);
  const events = [];
  const manager = new RoomViewManager(
    mainWindow,
    { dataRoot: path.dirname(windowStatePath || path.join(os.tmpdir(), "unused.json")), getRoom: (roomId) => rooms.get(roomId) || null, assertRoomCompatible: async () => {} },
    () => {},
    {
      ViewClass: FakeView,
      WindowClass: FakeDetachedWindow,
      screenApi: {
        getCursorScreenPoint: () => ({ ...cursor }),
        getDisplayMatching: () => ({ workArea: { x: 0, y: 0, width: 2560, height: 1440 } })
      },
      onWindowStateChange: (payload) => events.push(payload),
      ...(windowStatePath ? { windowStatePath } : {})
    }
  );
  return { manager, mainWindow, events, rooms };
}

test("media permission handlers allow only granted microphone requests from the owning room main frame", () => {
  const { manager, rooms } = fixture();
  const id = "cn.zhibian.test.room", room = rooms.get(id);
  room.requestedPermissions = { media: ["microphone"] };
  let granted = false;
  manager.roomStore.hasPermission = (roomId, domain, value) => granted && roomId === id && domain === "media" && value === "microphone";
  const view = manager.createView(id), sender = view.webContents;
  const details = { isMainFrame: true, requestingUrl: `room://${id}/app/index.html`, mediaTypes: ["audio"] };
  let result;
  const request = (who = sender, permission = "media", input = details) => { sender.permissionRequest(who, permission, value => { result = value; }, input); return result; };
  assert.equal(request(), false);
  granted = true;
  assert.equal(request(), true);
  for (const input of [{ ...details, mediaTypes: ["video"] }, { ...details, mediaTypes: ["audio", "video"] }, { ...details, mediaTypes: [] }, { ...details, isMainFrame: false }, { ...details, requestingUrl: "https://evil.example" }, { ...details, requestingUrl: "room://cn.other/app/index.html" }]) assert.equal(request(sender, "media", input), false);
  assert.equal(request({ id: sender.id }), false);
  assert.equal(request(sender, "display-capture"), false);
  assert.equal(request(sender, "geolocation"), false);
  assert.equal(sender.permissionCheck(sender, "media", `room://${id}`, { ...details, mediaType: "audio" }), true);
  assert.equal(sender.permissionCheck(sender, "media", `room://${id}`, { ...details, mediaType: "unknown" }), false);
  room.requestedPermissions.media = [];
  assert.equal(request(), false);
  let reloaded = 0;
  sender.reload = () => reloaded++;
  room.requestedPermissions.media = ["microphone"];
  manager.handlePermissionsChanged(id);
  assert.equal(reloaded, 0);
  granted = false;
  manager.handlePermissionsChanged(id);
  assert.equal(reloaded, 1);
});

test("copies keep separate views, partitions, dialogs and update protection while closing one leaves others running", async () => {
  const { manager, rooms, mainWindow } = fixture();
  const base = rooms.get("cn.zhibian.test.room");
  const copy = { ...base, id: "local.roomillion.instance." + "a".repeat(32), sourceRoomId: base.id, pageName: "处理书 A" };
  rooms.set(copy.id, copy);
  await manager.open(base.id);
  const original = manager.views.get(base.id);
  await manager.open(copy.id);
  const other = manager.views.get(copy.id);
  assert.notEqual(original.options.webPreferences.partition, other.options.webPreferences.partition);
  assert.equal(manager.getRoomIdForSender(other.webContents.id), copy.id);
  await manager.detach(copy.id, { force: true });
  assert.equal(manager.getDialogParent(copy.id), manager.detachedWindows.get(copy.id).window);
  assert.equal(manager.getDialogParent(base.id), mainWindow);
  await assert.rejects(manager.roomStore.beforeProgramChange(base.id), /多开页面正在运行/);
  const originalSender = original.webContents.id;
  manager.close(copy.id);
  assert.equal(manager.getRoomIdForSender(originalSender), base.id);
  assert.equal(original.webContents.isDestroyed(), false);
  assert.equal(manager.views.get(base.id), original);
  await manager.roomStore.beforeProgramChange(base.id);
  manager.destroyAll();
});

test("file dialogs follow the room through detach and dock, and reject closed windows", async () => {
  const { manager, mainWindow } = fixture();
  const roomId = "cn.zhibian.test.room";
  await manager.open(roomId);
  assert.equal(manager.getDialogParent(roomId), mainWindow);
  await manager.detach(roomId);
  const detached = manager.detachedWindows.get(roomId).window;
  assert.equal(manager.getDialogParent(roomId), detached);
  detached.destroyed = true;
  assert.throws(() => manager.getDialogParent(roomId), /窗口已关闭/);
  detached.destroyed = false;
  await manager.dock(roomId);
  assert.equal(manager.getDialogParent(roomId), mainWindow);
  mainWindow.destroyed = true;
  assert.throws(() => manager.getDialogParent(roomId), /窗口已关闭/);
  mainWindow.destroyed = false;
  manager.close(roomId);
  assert.throws(() => manager.getDialogParent(roomId), /窗口已关闭/);
});

test("closing a room does not read webContents after Electron destroys it", () => {
  const { manager } = fixture();
  const view = manager.createView("cn.zhibian.test.room");
  const senderId = view.webContents.id;
  assert.equal(manager.getRoomIdForSender(senderId), "cn.zhibian.test.room");
  assert.doesNotThrow(() => manager.close("cn.zhibian.test.room"));
  assert.equal(manager.getRoomIdForSender(senderId), null);
  assert.equal(manager.views.has("cn.zhibian.test.room"), false);
  assert.doesNotThrow(() => manager.close("cn.zhibian.test.room"));
});

test("room renderers remain unthrottled while the workbench is in the background", () => {
  const { manager } = fixture();
  const view = manager.createView("cn.zhibian.test.room");
  assert.equal(view.options.webPreferences.backgroundThrottling, false);
  manager.close("cn.zhibian.test.room");
});

test("a stale room open cannot cover a newer room or a workbench modal", async () => {
  const { manager, mainWindow } = fixture();
  const oldId = "cn.zhibian.test.room";
  const newId = "cn.zhibian.test.second";
  const oldView = manager.createView(oldId);
  let releaseOldLoad;
  let oldLoadStarted;
  const started = new Promise((resolve) => { oldLoadStarted = resolve; });
  const blocked = new Promise((resolve) => { releaseOldLoad = resolve; });
  oldView.webContents.loadURL = async (url) => {
    oldLoadStarted();
    await blocked;
    oldView.webContents.url = url;
  };

  const staleOpen = manager.open(oldId);
  await started;
  const current = await manager.open(newId);
  releaseOldLoad();
  assert.equal((await staleOpen).windowMode, "superseded");
  assert.equal(current.windowMode, "attached");
  assert.equal(manager.activeRoomId, newId);
  assert.deepEqual([...mainWindow.contentView.children], [manager.views.get(newId)]);

  // Also clean up a view left attached by an older app version.
  mainWindow.contentView.addChildView(oldView);
  manager.hide();
  assert.equal(manager.activeRoomId, null);
  assert.equal(mainWindow.contentView.children.size, 0);

  const opening = manager.open(oldId);
  manager.hide();
  assert.equal((await opening).windowMode, "superseded");
  assert.equal(mainWindow.contentView.children.size, 0);
});

test("detaching and docking reparents the same live WebContentsView without reloading", async () => {
  FakeDetachedWindow.instances.length = 0;
  const { manager, mainWindow, events } = fixture();
  await manager.open("cn.zhibian.test.room");
  const view = manager.views.get("cn.zhibian.test.room");
  const webContents = view.webContents;
  const url = webContents.getURL();
  assert.equal(mainWindow.contentView.children.has(view), true);

  const detached = await manager.detach("cn.zhibian.test.room", { force: true });
  assert.equal(detached.mode, "detached");
  assert.equal(manager.views.get("cn.zhibian.test.room"), view);
  assert.equal(view.webContents, webContents);
  assert.equal(webContents.getURL(), url);
  assert.equal(webContents.isDestroyed(), false);
  assert.equal(mainWindow.contentView.children.has(view), false);
  assert.equal(FakeDetachedWindow.instances[0].contentView.children.has(view), true);
  assert.equal(manager.getRoomIdForSender(webContents.id), "cn.zhibian.test.room");
  assert.deepEqual(manager.getWindowStates(), [{ roomId: "cn.zhibian.test.room", mode: "detached" }]);

  const docked = await manager.dock("cn.zhibian.test.room");
  assert.equal(docked.docked, true);
  assert.equal(manager.views.get("cn.zhibian.test.room").webContents, webContents);
  assert.equal(webContents.getURL(), url);
  assert.equal(mainWindow.contentView.children.has(view), true);
  assert.equal(manager.activeRoomId, "cn.zhibian.test.room");
  assert.equal(FakeDetachedWindow.instances[0].destroyed, true);
  assert.deepEqual(events.map((event) => event.mode), ["detached", "attached"]);
});

test("reopening a minimized detached room restores and raises the existing window", async () => {
  const { manager } = fixture();
  const roomId = "cn.zhibian.test.room";
  await manager.detach(roomId, { force: true });
  const { window, view } = manager.detachedWindows.get(roomId);
  const actions = [];
  window.isMinimized = () => true;
  window.restore = () => actions.push("restore");
  window.show = () => actions.push("show");
  window.moveTop = () => actions.push("raise");
  window.focus = () => actions.push("focus");
  view.webContents.focus = () => actions.push("content");
  assert.equal((await manager.detach(roomId, { force: true })).detached, false);
  assert.deepEqual(actions, ["restore", "show", "raise", "focus", "content"]);
  manager.close(roomId);
  assert.equal(manager.focusDetached(roomId), false);
});

test("closing a detached native window safely docks it back into the workbench", async () => {
  FakeDetachedWindow.instances.length = 0;
  const { manager, mainWindow, events } = fixture();
  await manager.open("cn.zhibian.test.room");
  const view = manager.views.get("cn.zhibian.test.room");
  await manager.detach("cn.zhibian.test.room", { force: true });
  const event = FakeDetachedWindow.instances[0].closeFromUser();
  assert.equal(event.prevented, true);
  assert.equal(manager.detachedWindows.has("cn.zhibian.test.room"), false);
  assert.equal(mainWindow.contentView.children.has(view), true);
  assert.equal(view.webContents.isDestroyed(), false);
  assert.equal(events.at(-1).reason, "window-close");
});

test("tab drag detaches only after the pointer leaves the main window", async () => {
  const inside = fixture({ cursor: { x: 300, y: 200 } });
  await inside.manager.open("cn.zhibian.test.room");
  assert.deepEqual(await inside.manager.detach("cn.zhibian.test.room", { fromDrag: true }), {
    roomId: "cn.zhibian.test.room", mode: "attached", detached: false
  });
  assert.equal(inside.manager.detachedWindows.size, 0);

  const outside = fixture({ cursor: { x: 1800, y: 400 } });
  await outside.manager.open("cn.zhibian.test.room");
  assert.equal((await outside.manager.detach("cn.zhibian.test.room", { fromDrag: true })).detached, true);
  assert.equal(outside.manager.detachedWindows.size, 1);
  outside.manager.destroyAll();
});

test("detached window bounds are persisted and restored with validation", async (t) => {
  const dataRoot = await fsp.mkdtemp(path.join(os.tmpdir(), "zhibian-window-state-"));
  t.after(() => fsp.rm(dataRoot, { recursive: true, force: true }));
  const statePath = path.join(dataRoot, "room-window-state.json");
  const first = fixture({ windowStatePath: statePath });
  await first.manager.init();
  await first.manager.open("cn.zhibian.test.room");
  await first.manager.detach("cn.zhibian.test.room", { force: true });
  const window = first.manager.detachedWindows.get("cn.zhibian.test.room").window;
  window.bounds = { x: 420, y: 160, width: 1100, height: 760 };
  window.emit("move");
  await first.manager.persistWindowStates();

  const second = fixture({ windowStatePath: statePath });
  await second.manager.init();
  assert.deepEqual(second.manager.windowBounds.get("cn.zhibian.test.room"), { x: 420, y: 160, width: 1100, height: 760 });
  assert.equal(normalizeBounds({ x: 0, y: 0, width: 10, height: 10 }), null);
  first.manager.destroyAll();
});

test("closing a detached tab destroys both its native window and room WebContents", async () => {
  FakeDetachedWindow.instances.length = 0;
  const { manager } = fixture();
  await manager.open("cn.zhibian.test.room");
  const view = manager.views.get("cn.zhibian.test.room");
  const webContents = view.webContents;
  await manager.detach("cn.zhibian.test.room", { force: true });
  manager.close("cn.zhibian.test.room");
  assert.equal(FakeDetachedWindow.instances[0].destroyed, true);
  assert.equal(webContents.isDestroyed(), true);
  assert.equal(manager.views.has("cn.zhibian.test.room"), false);
  assert.equal(manager.detachedWindows.has("cn.zhibian.test.room"), false);
});

test("a delayed destroyed callback from a closed renderer cannot delete its replacement or browser guests", async () => {
  const {manager}=fixture(),id="cn.zhibian.test.room",destroyed=[];manager.setBrowserService({showRoom(){},hideRoom(){},destroyRoom:roomId=>destroyed.push(roomId)});
  await manager.open(id);const old=manager.views.get(id).webContents;old.close=()=>{old.destroyed=true;};manager.close(id);await manager.open(id);const replacement=manager.views.get(id),before=destroyed.length;
  old.emit("destroyed");assert.equal(manager.views.get(id),replacement);assert.equal(manager.activeRoomId,id);assert.equal(manager.getRoomIdForSender(replacement.webContents.id),id);assert.equal(destroyed.length,before);manager.destroyAll();
});

test("additional detached rooms open new windows by default and join groups via moveRoomToGroup", async () => {
  const { manager } = fixture();
  await manager.detach("cn.zhibian.test.room", { force: true });
  const firstWindow = manager.detachedWindows.get("cn.zhibian.test.room").window;
  assert.equal(manager.detachedGroups.size, 1);
  // 无标签条环境（FakeView 无 loadFile）优雅降级：组照常工作
  const groupId = manager.groupForRoom("cn.zhibian.test.room").id;
  const group = manager.detachedGroups.get(groupId);
  assert.equal(group.strip, null);
  assert.deepEqual(manager.groupContentInsets("cn.zhibian.test.room"), { y: 0 });

  // 默认行为：再次独立窗口打开 = 新窗口（不自动并组）
  await manager.detach("cn.zhibian.test.second", { force: true });
  const secondRecord = manager.detachedWindows.get("cn.zhibian.test.second");
  assert.notEqual(secondRecord.window, firstWindow);
  assert.equal(manager.detachedGroups.size, 2);
  assert.equal(secondRecord.groupId, manager.groupForRoom("cn.zhibian.test.second").id);

  // 拖拽并组：把第二个房间移入第一个房间所在组（记录仍是每房间一份）
  await manager.moveRoomToGroup(groupId, "cn.zhibian.test.second");
  const secondAfter = manager.detachedWindows.get("cn.zhibian.test.second");
  assert.equal(secondAfter.window, firstWindow);
  assert.equal(secondAfter.groupId, groupId);
  assert.equal(group.rooms.join(","), "cn.zhibian.test.room,cn.zhibian.test.second");
  assert.equal(group.activeRoomId, "cn.zhibian.test.second");
  assert.equal(manager.detachedGroups.size, 1);

  // 侧栏点击已独立房间：聚焦窗口并激活其标签
  await manager.open("cn.zhibian.test.room");
  assert.equal(group.activeRoomId, "cn.zhibian.test.room");

  // 关闭一个标签 = 合并回工作台，组保留另一个房间
  await manager.dock("cn.zhibian.test.room", { reason: "tab-close" });
  assert.equal(manager.detachedWindows.has("cn.zhibian.test.room"), false);
  assert.equal(group.rooms.join(","), "cn.zhibian.test.second");
  assert.equal(group.activeRoomId, "cn.zhibian.test.second");

  // 最后一个标签合并后组窗口销毁
  await manager.dock("cn.zhibian.test.second");
  assert.equal(manager.detachedGroups.has(groupId), false);
  assert.equal(manager.detachedWindows.size, 0);
});

test("room picker expands the tab strip over the room view and collapses on close, activation or blur", () => {
  const { manager, rooms } = fixture();
  manager.ViewClass = StripHostView;
  manager.roomStore.listRooms = () => [...rooms.values()];
  return (async () => {
    await manager.detach("cn.zhibian.test.room", { force: true });
    await manager.detach("cn.zhibian.test.second", { force: true });
    const group = manager.groupForRoom("cn.zhibian.test.room");
    assert.ok(group.strip, "测试环境应成功创建标签条视图");
    await manager.moveRoomToGroup(group.id, "cn.zhibian.test.second");
    const senderId = group.strip.webContents.id;
    assert.equal(group.strip.bounds.height, 36, "收起时标签条固定 36px");
    assert.equal(group.pickerOpen, false);

    // 展开下拉：标签条视图加高（覆盖在房间视图上层），房间视图位置保持不变
    manager.handleStripAction(senderId, { groupId: group.id, type: "picker", open: true });
    assert.equal(group.pickerOpen, true);
    assert.ok(group.strip.bounds.height >= 200, `展开后标签条高度 ${group.strip.bounds.height}px`);
    assert.equal(group.strip.bounds.y, 0);
    const activeView = manager.detachedWindows.get(group.activeRoomId).view;
    assert.equal(activeView.bounds.y, 36, "房间视图不因下拉展开而移动");

    // 主进程推送的状态带 pickerOpen，供标签条页面同步
    let lastState = null;
    group.strip.webContents.send = (channel, payload) => { if (channel === "roomTabs:state") lastState = payload; };
    manager.pushStripState(group);
    assert.equal(lastState?.pickerOpen, true);

    // 激活标签 → 自动收起
    manager.handleStripAction(senderId, { groupId: group.id, type: "activate", roomId: "cn.zhibian.test.room" });
    assert.equal(group.pickerOpen, false);
    assert.equal(group.strip.bounds.height, 36);

    // 再展开后窗口失焦 → 自动收起
    manager.handleStripAction(senderId, { groupId: group.id, type: "picker", open: true });
    assert.equal(group.pickerOpen, true);
    group.window.emit("blur");
    assert.equal(group.pickerOpen, false);
    assert.equal(group.strip.bounds.height, 36);

    // 未注册的标签条身份不能操控下拉
    assert.throws(() => manager.handleStripAction(senderId + 999, { groupId: group.id, type: "picker", open: true }));
  })();
});
