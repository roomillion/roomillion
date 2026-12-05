"use strict";

const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const test = require("node:test");
const {
  MAX_BROWSER_TABS,
  RoomBrowserService,
  normalizeBrowserInput,
  normalizeViewport
} = require("../src/main/room-browser-service.cjs");

let nextId = 800;

class FakeContentView {
  constructor() { this.children = new Set(); }
  addChildView(view) { this.children.add(view); }
  removeChildView(view) { this.children.delete(view); }
}

class FakeSession extends EventEmitter {
  constructor() {
    super();
    this.webRequest = { onBeforeRequest: (_filter, handler) => { this.requestHandler = handler; } };
  }
  setPermissionCheckHandler(handler) { this.permissionCheckHandler = handler; }
  setPermissionRequestHandler(handler) { this.permissionRequestHandler = handler; }
  async clearStorageData(options) { this.clearedStorage = options; }
  async clearCache() { this.cacheCleared = true; }
}

class FakeGuestWebContents extends EventEmitter {
  constructor(session) {
    super();
    this.id = nextId++;
    this.session = session;
    this.url = "";
    this.title = "";
    this.destroyed = false;
    this.loading = false;
    this.navigationHistory = {
      canGoBack: () => this.backCount > 0,
      canGoForward: () => this.forwardCount > 0,
      goBack: () => { this.wentBack = true; },
      goForward: () => { this.wentForward = true; }
    };
  }
  isDestroyed() { return this.destroyed; }
  setWindowOpenHandler(handler) { this.windowOpenHandler = handler; }
  getURL() { return this.url; }
  getTitle() { return this.title; }
  async loadURL(url) {
    this.loading = true;
    this.emit("did-start-loading");
    this.url = url;
    this.title = "测试页面";
    this.emit("did-navigate", {}, url);
    this.emit("page-title-updated", { preventDefault() {} }, this.title);
    this.loading = false;
    this.emit("did-stop-loading");
  }
  downloadURL(url) { this.downloaded = url; }
  reload() { this.reloaded = true; }
  stop() { this.stopped = true; this.loading = false; }
  async executeJavaScriptInIsolatedWorld(world, scripts) { this.extraction={world,scripts};if(this.pendingExtraction)return this.pendingExtraction;return {title:this.title,url:this.url,text:"开头论点\n"+"网页正文".repeat(6000),links:[{label:"下一页",url:"https://example.com/next"}],headings:[{level:1,text:"文章标题"}]}; }
  findInPage(text,options) { this.findOptions={text,options};const id=++nextId;queueMicrotask(()=>this.emit("found-in-page",{}, {requestId:id,finalUpdate:true,matches:3,activeMatchOrdinal:1}));return id; }
  stopFindInPage(action) { this.stoppedFind=action; }
  close() { if (!this.destroyed) { this.destroyed = true; this.emit("destroyed"); } }
}

class FakeGuestView {
  static sessions = new Map();
  constructor(options) {
    this.options = options;
    const partition = options.webPreferences.partition;
    if (!FakeGuestView.sessions.has(partition)) FakeGuestView.sessions.set(partition, new FakeSession());
    this.webContents = new FakeGuestWebContents(FakeGuestView.sessions.get(partition));
  }
  setBackgroundColor(color) { this.background = color; }
  setBounds(bounds) { this.bounds = { ...bounds }; }
}

function fixture() {
  FakeGuestView.sessions.clear();
  const roomId = "cn.zhibian.test.browser";
  const permissions = new Set(["navigate", "download"]);
  const roomStore = {
    getRoom: (id) => id === roomId ? { id, name: "浏览器", grantedPermissions: { browser: [...permissions] } } : null,
    hasPermission: (id, domain, value) => id === roomId && domain === "browser" && permissions.has(value)
  };
  const ownerMessages = [];
  const ownerWebContents = { id: 700, isDestroyed: () => false, send: (channel, payload) => ownerMessages.push({ channel, payload }) };
  const mainWindow = { contentView: new FakeContentView(), isDestroyed: () => false };
  const roomViews = {
    views: new Map([[roomId, { webContents: ownerWebContents }]]),
    detachedWindows: new Map(),
    activeRoomId: roomId,
    viewport: { x: 296, y: 80, width: 900, height: 700 }
  };
  const networkState = { roomNetworkEnabled: false };
  const networkService = { getPublicState: () => ({ ...networkState }) };
  const dialogApi = { showSaveDialog: async () => ({ canceled: true }) };
  const service = new RoomBrowserService({ mainWindow, roomStore, roomViews, networkService, ViewClass: FakeGuestView, dialogApi });
  return { service, roomId, permissions, roomViews, mainWindow, networkState, ownerMessages };
}

test("browser input accepts addresses and turns plain text into bounded search URLs", () => {
  assert.equal(normalizeBrowserInput("example.com"), "https://example.com/");
  assert.match(normalizeBrowserInput("千万间 Roomillion"), /^https:\/\/www\.baidu\.com\/s\?wd=/);
  assert.throws(() => normalizeBrowserInput("file:///C:/secret.txt"), /HTTP 和 HTTPS/);
  assert.throws(() => normalizeBrowserInput("https://user:secret@example.com"), /用户名或密码/);
  assert.deepEqual(normalizeViewport({ x: 0, y: 100, width: 800, height: 500 }), { x: 0, y: 100, width: 800, height: 500 });
  assert.throws(() => normalizeViewport({ x: -1, y: 0, width: 800, height: 500 }), /超出房间/);
});

test("browser tabs are isolated, network-gated and reparent with their ordinary room", async () => {
  const { service, roomId, roomViews, mainWindow, networkState } = fixture();
  let state = service.createTab(roomId);
  assert.equal(state.tabs.length, 1);
  assert.equal(state.maximumTabs, MAX_BROWSER_TABS);
  assert.equal(service.rooms.get(roomId).tabs.values().next().value.view, null);
  service.setViewport(roomId, { x: 0, y: 96, width: 900, height: 580 });
  await assert.rejects(() => service.navigate(roomId, state.activeTabId, "example.com"), /尚未允许房间联网/);

  networkState.roomNetworkEnabled = true;
  state = await service.navigate(roomId, state.activeTabId, "example.com");
  const tab = service.rooms.get(roomId).tabs.get(state.activeTabId);
  assert.equal(state.tabs[0].url, "https://example.com/");
  assert.equal(mainWindow.contentView.children.has(tab.view), true);
  assert.deepEqual(tab.view.bounds, { x: 296, y: 176, width: 900, height: 580 });
  assert.equal(tab.view.webContents.session.permissionRequestHandler instanceof Function, true);
  assert.equal(tab.view.options.webPreferences.backgroundThrottling, false);

  const detachedParent = new FakeContentView();
  const detachedWindow = { contentView: detachedParent, isDestroyed: () => false, getContentBounds: () => ({ width: 1000, height: 720 }) };
  roomViews.detachedWindows.set(roomId, { window: detachedWindow });
  service.hideRoom(roomId);
  service.showRoom(roomId);
  assert.equal(mainWindow.contentView.children.has(tab.view), false);
  assert.equal(detachedParent.children.has(tab.view), true);
  assert.equal(tab.parent, detachedWindow);
  assert.deepEqual(tab.view.bounds, { x: 0, y: 96, width: 900, height: 580 });

  roomViews.detachedWindows.delete(roomId);
  service.hideRoom(roomId);
  service.showRoom(roomId);
  assert.equal(mainWindow.contentView.children.has(tab.view), true);
  assert.equal(tab.parent, mainWindow);
  service.destroyRoom(roomId);
  assert.equal(tab.view, null);
});

test("browser permissions, privacy clearing and global network revocation are enforced", async () => {
  const { service, roomId, permissions, networkState, ownerMessages } = fixture();
  networkState.roomNetworkEnabled = true;
  let state = service.createTab(roomId);
  state = await service.navigate(roomId, state.activeTabId, "example.com");
  const record = service.rooms.get(roomId);
  const tab = record.tabs.get(state.activeTabId);
  const browserSession = tab.view.webContents.session;
  await service.clearData(roomId);
  assert.equal(browserSession.cacheCleared, true);
  assert.ok(browserSession.clearedStorage.storages.includes("cookies"));

  let permissionAnswer = null;
  browserSession.permissionRequestHandler(tab.view.webContents, "geolocation", (allowed) => { permissionAnswer = allowed; }, { requestingUrl: "https://example.com/location" });
  const request = ownerMessages.findLast((item) => item.channel === "room:browserPermissionRequest")?.payload;
  assert.ok(request?.requestId);
  service.respondToPermission(roomId, request.requestId, true);
  assert.equal(permissionAnswer, true);
  assert.equal(browserSession.permissionCheckHandler(tab.view.webContents, "geolocation", "https://example.com"), true);

  tab.loading = true;
  const firstGuest = tab.view.webContents;
  networkState.roomNetworkEnabled = false;
  service.handleNetworkPolicyChanged();
  assert.equal(firstGuest.destroyed, true);
  assert.equal(tab.view, null);
  assert.equal(service.getState(roomId).networkAllowed, false);

  networkState.roomNetworkEnabled = true;
  await service.navigationAction(roomId, state.activeTabId, "reload");
  assert.notEqual(tab.view, null);
  assert.notEqual(tab.view.webContents.id, firstGuest.id);
  assert.equal(tab.view.webContents.url, "https://example.com/");

  permissions.delete("navigate");
  service.handlePermissionsChanged(roomId);
  assert.equal(mainWindowHasNoGuest(service, roomId), true);
  assert.throws(() => service.createTab(roomId), /没有浏览网页权限/);
});

function mainWindowHasNoGuest(service, roomId) {
  const record = service.rooms.get(roomId);
  return [...record.tabs.values()].every((tab) => tab.parent === null);
}

test("page text and links use a fixed isolated-world reader, stable pages and separate read permission", async () => {
  const { service,roomId,permissions,networkState }=fixture();networkState.roomNetworkEnabled=true;
  const opened=await service.createTab(roomId,"example.com"),tabId=opened.activeTabId;
  assert.throws(()=>service.readPage(roomId,tabId),/读取|浏览网页/);
  permissions.add("read");const first=await service.readPage(roomId,tabId),guest=service.rooms.get(roomId).tabs.get(tabId).view.webContents;
  assert.equal(first.text.length,8000);assert.equal(first.nextOffset,8000);assert.equal(first.trust,"untrusted-web");assert.equal(guest.extraction.world,1007);assert.equal(guest.extraction.scripts.length,1);
  const rest=await service.readPage(roomId,tabId,{snapshotId:first.snapshotId,offset:16000});assert.equal(rest.text.length,8000);assert.equal(rest.snapshotId,first.snapshotId);
  const links=await service.readPage(roomId,tabId,{snapshotId:first.snapshotId,section:"links"});assert.equal(links.items[0].index,0);assert.equal(links.items[0].url,"https://example.com/next");
  await assert.rejects(service.readPage(roomId,tabId,{code:"process.env"}),/参数/);
  await service.followLink(roomId,tabId,first.snapshotId,0);assert.equal(guest.url,"https://example.com/next");await assert.rejects(service.readPage(roomId,tabId,{snapshotId:first.snapshotId}),/失效/);
  const fresh=await service.readPage(roomId,tabId);service.closeTab(roomId,tabId);assert.throws(()=>service.readPage(roomId,tabId,{snapshotId:fresh.snapshotId}),/尚未打开/);service.dispose();
});
test("revoked access, page changes and closed tabs invalidate in-flight page extraction", async () => {
  for(const mutate of [f=>{f.permissions.delete("read");f.service.handlePermissionsChanged(f.roomId);},f=>{f.service.closeTab(f.roomId,f.tabId);},f=>{f.tab.documentVersion++;}]){
    const f=fixture();f.networkState.roomNetworkEnabled=true;f.permissions.add("read");const opened=await f.service.createTab(f.roomId,"example.com");f.tabId=opened.activeTabId;f.tab=f.service.rooms.get(f.roomId).tabs.get(f.tabId);let done;f.tab.view.webContents.pendingExtraction=new Promise(resolve=>done=resolve);const pending=f.service.readPage(f.roomId,f.tabId);mutate(f);done({title:"private",url:"https://example.com/",text:"private",links:[],headings:[]});await assert.rejects(pending);f.service.dispose();
  }
});
test("guest overlays stay hidden during room dialogs and failures expose the host's error surface", async () => {
  const {service,roomId,mainWindow,networkState}=fixture();networkState.roomNetworkEnabled=true;const opened=await service.createTab(roomId,"example.com"),tab=service.rooms.get(roomId).tabs.get(opened.activeTabId);
  service.setViewport(roomId,{x:0,y:100,width:700,height:400});assert.equal(mainWindow.contentView.children.has(tab.view),true);
  service.setViewport(roomId,null);assert.equal(mainWindow.contentView.children.has(tab.view),false);service.setViewport(roomId,{x:0,y:100,width:700,height:400});
  service.hideRoom(roomId);service.setViewport(roomId,{x:0,y:120,width:700,height:400});assert.equal(mainWindow.contentView.children.has(tab.view),false);service.showRoom(roomId);assert.equal(mainWindow.contentView.children.has(tab.view),true);
  tab.view.webContents.emit("did-fail-load",{},-105,"ERR_NAME_NOT_RESOLVED","https://invalid.test/",true);assert.equal(mainWindow.contentView.children.has(tab.view),false);assert.match(service.getState(roomId).tabs[0].error,/RESOLVED/);service.dispose();
});
test("native page finding is bounded and canceled on read permission revocation", async () => {
  const f=fixture();f.permissions.add("read");f.networkState.roomNetworkEnabled=true;const {activeTabId}=await f.service.createTab(f.roomId,"example.com"),tab=f.service.rooms.get(f.roomId).tabs.get(activeTabId);
  const found=await f.service.findInPage(f.roomId,activeTabId,"正文",{findNext:true});assert.equal(found.matches,3);assert.equal(found.activeMatchOrdinal,1);
  await f.service.findInPage(f.roomId,activeTabId,"");assert.equal(tab.view.webContents.stoppedFind,"clearSelection");assert.throws(()=>f.service.findInPage(f.roomId,activeTabId,"x",{code:"eval"}),/参数/);
  tab.view.webContents.findInPage=()=>123;const pending=f.service.findInPage(f.roomId,activeTabId,"pending");f.permissions.delete("read");f.service.handlePermissionsChanged(f.roomId);await assert.rejects(pending,/撤销/);f.service.dispose();
});

class FakeDownload extends EventEmitter {
  getFilename() { return "download.txt"; }
  pause() { this.paused = true; }
  resume() { this.resumed = true; }
  cancel() { this.cancelled = true; this.emit("done", {}, "cancelled"); }
  setSavePath(value) { this.path = value; }
  getReceivedBytes() { return 4; }
  getTotalBytes() { return 9; }
}
test("snapshot downloads require read and download grants, publish lifecycle without system paths", async () => {
  const f=fixture(); f.networkState.roomNetworkEnabled=true; f.permissions.add("read");
  const {activeTabId}=await f.service.createTab(f.roomId,"example.com");
  const guest=f.service.rooms.get(f.roomId).tabs.get(activeTabId).view.webContents;
  const snapshot=await f.service.readPage(f.roomId,activeTabId);
  f.permissions.delete("download"); assert.throws(()=>f.service.downloadLink(f.roomId,activeTabId,snapshot.snapshotId,0),/下载权限/);
  f.permissions.add("download"); assert.equal(f.service.downloadLink(f.roomId,activeTabId,snapshot.snapshotId,0).requested,true);
  assert.equal(guest.downloaded,"https://example.com/next");
  f.service.dialog.showSaveDialog=async()=>({canceled:false,filePath:"C:/private/download.txt"});
  const item=new FakeDownload(); guest.session.emit("will-download",{},item,guest);
  await new Promise(resolve=>setImmediate(resolve)); assert.equal(item.resumed,true);
  item.emit("updated",{},"progressing"); item.emit("done",{},"completed");
  const [download]=f.service.getState(f.roomId).downloads;
  assert.equal(download.status,"completed"); assert.equal(download.receivedBytes,4);
  assert.equal(JSON.stringify(download).includes("private"),false);
  assert.equal(f.service.rooms.get(f.roomId).downloads.size,0); f.service.dispose();
});
test("download dialogs cannot restore revoked access or resurrect a closed room", async () => {
  for(const mutation of [f=>{f.permissions.delete("download");f.service.handlePermissionsChanged(f.roomId);},f=>{f.networkState.roomNetworkEnabled=false;f.service.handleNetworkPolicyChanged();},f=>f.service.destroyRoom(f.roomId)]){
    const f=fixture();f.networkState.roomNetworkEnabled=true;
    const {activeTabId}=await f.service.createTab(f.roomId,"example.com");
    const guest=f.service.rooms.get(f.roomId).tabs.get(activeTabId).view.webContents;
    let choose; f.service.dialog.showSaveDialog=()=>new Promise(resolve=>choose=resolve);
    const item=new FakeDownload();guest.session.emit("will-download",{},item,guest);
    mutation(f); const closed=!f.service.rooms.has(f.roomId);
    choose({canceled:false,filePath:"C:/private/download.txt"});await new Promise(resolve=>setImmediate(resolve));
    assert.equal(item.cancelled,true);assert.equal(item.resumed,undefined);assert.equal(item.path,undefined);
    if(closed)assert.equal(f.service.rooms.has(f.roomId),false);f.service.dispose();
  }
});
