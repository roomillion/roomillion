"use strict";

const { contextBridge, ipcRenderer } = require("electron");

let aiRequestCounter = 0;
const actionHandlers = new Map();
const actionRuns = new Map();
let actionRegistration = Promise.resolve();
ipcRenderer.on("room:actionInvoke", async (_event, request) => {
  if (!request || actionRuns.has(request.taskId)) return;
  const handler = actionHandlers.get(request.actionId);
  const controller = new AbortController();
  actionRuns.set(request.taskId, controller);
  const reply = payload => ipcRenderer.invoke("room:actionReply", { taskId: request.taskId, ...payload });
  try {
    if (!handler) throw new Error("房间没有注册此操作");
    const result = await handler(request.input, Object.freeze({
      taskId: request.taskId,
      isCancelled: () => controller.signal.aborted,
      throwIfCancelled: () => controller.signal.throwIfAborted(),
      report: progress => reply({ progress: String(progress) })
    }));
    await reply({ ok: true, result: result ?? null });
  } catch (error) { await reply({ ok: false, error: String(error.message || error) }).catch(() => {}); }
  finally { actionRuns.delete(request.taskId); }
});
ipcRenderer.on("room:actionCancel", (_event, taskId) => actionRuns.get(taskId)?.abort());
async function generateAi(prompt, options = {}) {
  if (!options || typeof options !== "object" || Array.isArray(options)) {
    return ipcRenderer.invoke("room:aiGenerate", prompt, options);
  }
  const { onChunk, ...requestOptions } = options;
  if (typeof onChunk !== "function") return ipcRenderer.invoke("room:aiGenerate", prompt, requestOptions);
  const requestId = `r${Date.now().toString(36)}-${++aiRequestCounter}`;
  let received = "";
  let closed = false;
  let callbacks = Promise.resolve();
  let finishStream;
  const streamFinished = new Promise(resolve => { finishStream = resolve; });
  const deliver = (delta) => {
    received += delta;
    const fullText = received;
    callbacks = callbacks.then(async () => {
      try { await onChunk(delta, fullText); } catch (error) { console.error(error); }
    });
  };
  const listener = (_event, payload) => {
    if (closed || payload?.requestId !== requestId) return;
    if (payload.done === true) { finishStream(); return; }
    if (typeof payload.delta !== "string") return;
    deliver(payload.delta);
  };
  ipcRenderer.on("room:aiTextDelta", listener);
  try {
    const result = await ipcRenderer.invoke("room:aiGenerate", prompt, { ...requestOptions, streamRequestId: requestId });
    let finishTimeout;
    try {
      await Promise.race([streamFinished, new Promise(resolve => { finishTimeout = setTimeout(resolve, 5000); })]);
    } finally { clearTimeout(finishTimeout); }
    closed = true;
    ipcRenderer.removeListener("room:aiTextDelta", listener);
    const finalText = typeof result?.text === "string" ? result.text : "";
    if (finalText.startsWith(received) && finalText.length > received.length) {
      deliver(finalText.slice(received.length));
    }
    await callbacks;
    return result;
  } finally {
    closed = true;
    ipcRenderer.removeListener("room:aiTextDelta", listener);
  }
}

contextBridge.exposeInMainWorld("room", Object.freeze({
  schedules: Object.freeze({
    list: () => ipcRenderer.invoke("room:scheduleList"),
    create: input => ipcRenderer.invoke("room:scheduleCreate", input),
    update: (id, patch) => ipcRenderer.invoke("room:scheduleUpdate", id, patch),
    remove: id => ipcRenderer.invoke("room:scheduleRemove", id),
    runNow: id => ipcRenderer.invoke("room:scheduleRunNow", id),
    cancel: id => ipcRenderer.invoke("room:scheduleCancel", id)
  }),
  actions: Object.freeze({
    register: (id, handler) => {
      if (typeof id !== "string" || typeof handler !== "function") throw new TypeError("房间操作需要 ID 和处理函数");
      const previous = actionHandlers.get(id);
      actionHandlers.set(id, handler);
      actionRegistration = actionRegistration.catch(() => {}).then(() => ipcRenderer.invoke("room:actionRegister", [...actionHandlers.keys()])).catch(error => {
        if (actionHandlers.get(id) === handler) { if (previous) actionHandlers.set(id, previous); else actionHandlers.delete(id); }
        throw error;
      });
      return actionRegistration;
    }
  }),
  getInfo: () => ipcRenderer.invoke("room:getInfo"),
  vector: Object.freeze(Object.fromEntries(["create", "list", "upsert", "search", "remove", "drop"].map((method) => [method, (...args) => ipcRenderer.invoke(`room:vector:${method}`, ...args)]))),
  db: Object.freeze({
    query: (sql, params = []) => ipcRenderer.invoke("room:dbQuery", sql, params),
    run: (sql, params = []) => ipcRenderer.invoke("room:dbRun", sql, params)
  }),
  storage: Object.freeze({
    get: (key) => ipcRenderer.invoke("room:storageGet", key),
    set: (key, value) => ipcRenderer.invoke("room:storageSet", key, value)
  }),
  files: Object.freeze({
    openBinary: (options = {}) => ipcRenderer.invoke("room:binaryOpen", options),
    readBinary: (token, options = {}) => ipcRenderer.invoke("room:binaryRead", token, options),
    closeBinary: (token) => ipcRenderer.invoke("room:binaryClose", token),
    pickMany: (options = {}) => ipcRenderer.invoke("room:filePickMany", options),
    openDirectory: (options = {}) => ipcRenderer.invoke("room:directoryOpen", options),
    listDirectoryGrants: () => ipcRenderer.invoke("room:directoryGrants"),
    listDirectory: (grantId, options = {}) => ipcRenderer.invoke("room:directoryList", grantId, options),
    readDirectoryFile: (grantId, relativePath, options = {}) => ipcRenderer.invoke("room:directoryRead", grantId, relativePath, options),
    writeDirectoryFile: (grantId, relativePath, content) => ipcRenderer.invoke("room:directoryWrite", grantId, relativePath, content),
    revokeDirectory: (grantId) => ipcRenderer.invoke("room:directoryRevoke", grantId),
    pickText: () => ipcRenderer.invoke("room:pickText"),
    pickBinary: (options = {}) => ipcRenderer.invoke("room:pickBinary", options),
    exportText: (suggestedName, content) => ipcRenderer.invoke("room:exportText", suggestedName, content),
    exportBinary: (suggestedName, content) => ipcRenderer.invoke("room:exportBinary", suggestedName, content),
    beginExport: (suggestedName) => ipcRenderer.invoke("room:exportBegin", suggestedName),
    writeExport: (token, content) => ipcRenderer.invoke("room:exportWrite", token, content),
    finishExport: (token) => ipcRenderer.invoke("room:exportFinish", token),
    abortExport: (token) => ipcRenderer.invoke("room:exportAbort", token)
  }),
  largeText: Object.freeze({
    open: (options = {}) => ipcRenderer.invoke("room:largeTextOpen", options),
    readNext: (token, options = {}) => ipcRenderer.invoke("room:largeTextReadNext", token, options),
    reset: (token) => ipcRenderer.invoke("room:largeTextReset", token),
    setEncoding: (token, encoding) => ipcRenderer.invoke("room:largeTextSetEncoding", token, encoding),
    startSearch: (token, query, options = {}) => ipcRenderer.invoke("room:largeTextStartSearch", token, query, options),
    cancelTask: (taskId) => ipcRenderer.invoke("room:largeTextCancelTask", taskId),
    close: (token) => ipcRenderer.invoke("room:largeTextClose", token),
    onTaskEvent: (callback) => {
      if (typeof callback !== "function") throw new TypeError("超长文本任务监听器必须是函数");
      const listener = (_event, payload) => callback(payload);
      ipcRenderer.on("room:largeTextTask", listener);
      return () => ipcRenderer.removeListener("room:largeTextTask", listener);
    }
  }),
  blobs: Object.freeze({
    list: (options = {}) => ipcRenderer.invoke("room:blobList", options),
    put: (options, content) => ipcRenderer.invoke("room:blobPut", options, content),
    begin: (options = {}) => ipcRenderer.invoke("room:blobBegin", options),
    write: (token, content) => ipcRenderer.invoke("room:blobWrite", token, content),
    finish: (token) => ipcRenderer.invoke("room:blobFinish", token),
    abort: (token) => ipcRenderer.invoke("room:blobAbort", token),
    read: (id, options = {}) => ipcRenderer.invoke("room:blobRead", id, options),
    remove: (id) => ipcRenderer.invoke("room:blobRemove", id)
  }),
  artifacts: Object.freeze({
    list: () => ipcRenderer.invoke("room:blobList", { kind: "artifact" }),
    put: (name, content, options = {}) => ipcRenderer.invoke("room:blobPut", { ...options, name, kind: "artifact" }, content),
    begin: (name, options = {}) => ipcRenderer.invoke("room:blobBegin", { ...options, name, kind: "artifact" }),
    write: (token, content) => ipcRenderer.invoke("room:blobWrite", token, content),
    finish: (token) => ipcRenderer.invoke("room:blobFinish", token),
    abort: (token) => ipcRenderer.invoke("room:blobAbort", token),
    read: (id, options = {}) => ipcRenderer.invoke("room:blobRead", id, options),
    remove: (id) => ipcRenderer.invoke("room:blobRemove", id),
    exportToDirectory: (id, grantId, relativePath) => ipcRenderer.invoke("room:artifactExportDirectory", id, grantId, relativePath)
  }),
  tools: Object.freeze({
    list: () => ipcRenderer.invoke("room:toolList"),
    call: (id, input = null) => ipcRenderer.invoke("room:toolCall", id, input)
  }),
  documents: Object.freeze({
    markdownToPdf: (source, options = {}) => ipcRenderer.invoke("room:documentMarkdownToPdf", source, options)
  }),
  jobs: Object.freeze({
    create: (input = {}) => ipcRenderer.invoke("room:jobCreate", input),
    list: (options = {}) => ipcRenderer.invoke("room:jobList", options),
    get: (id) => ipcRenderer.invoke("room:jobGet", id),
    transition: (id, input = {}) => ipcRenderer.invoke("room:jobTransition", id, input),
    recover: () => ipcRenderer.invoke("room:jobRecover")
  }),
  ai: Object.freeze({
    embed: (texts, options = {}) => ipcRenderer.invoke("room:aiEmbed", texts, options),
    rerank: (query, documents, options = {}) => ipcRenderer.invoke("room:aiRerank", query, documents, options),
    intuition: (state, questions, options = {}) => ipcRenderer.invoke("room:aiIntuition", state, questions, options),
    getCapabilities: () => ipcRenderer.invoke("room:aiGetCapabilities"),
    listModels: () => ipcRenderer.invoke("room:aiListModels"),
    getSelection: () => ipcRenderer.invoke("room:aiGetSelection"),
    getSlotDefinitions: () => ipcRenderer.invoke("room:aiGetSlotDefinitions"),
    getSlots: () => ipcRenderer.invoke("room:aiGetSlots"),
    selectSlot: (slot, profileId) => ipcRenderer.invoke("room:aiSelectSlot", slot, profileId),
    clearSlot: (slot) => ipcRenderer.invoke("room:aiClearSlot", slot),
    selectModel: (profileId) => ipcRenderer.invoke("room:aiSelectModel", profileId),
    generate: generateAi,
    cancel: (requestId) => ipcRenderer.invoke("room:aiCancel", requestId),
    batch: (requests, options = {}) => ipcRenderer.invoke("room:aiBatch", requests, options),
    onModelsChanged: (callback) => {
      if (typeof callback !== "function") throw new TypeError("模型目录监听器必须是函数");
      const listener = () => callback();
      ipcRenderer.on("room:aiModelsChanged", listener);
      return () => ipcRenderer.removeListener("room:aiModelsChanged", listener);
    }
  }),
  credentials: Object.freeze({
    list: () => ipcRenderer.invoke("room:credentialList"),
    set: (input) => ipcRenderer.invoke("room:credentialSet", input),
    remove: (alias) => ipcRenderer.invoke("room:credentialRemove", alias)
  }),
  multiplayer: Object.freeze({
    getStatus: () => ipcRenderer.invoke("room:multiplayerGetStatus"),
    create: (options = {}) => ipcRenderer.invoke("room:multiplayerCreate", options),
    join: (options) => ipcRenderer.invoke("room:multiplayerJoin", options),
    send: (data, options = {}) => ipcRenderer.invoke("room:multiplayerSend", data, options),
    read: (options = {}) => ipcRenderer.invoke("room:multiplayerRead", options),
    leave: () => ipcRenderer.invoke("room:multiplayerLeave")
  }),
  network: Object.freeze({
    getStatus: () => ipcRenderer.invoke("room:networkGetStatus"),
    request: (options) => ipcRenderer.invoke("room:networkRequest", options),
    open: (options) => ipcRenderer.invoke("room:networkOpen", options),
    read: (token, options = {}) => ipcRenderer.invoke("room:networkRead", token, options),
    close: (token) => ipcRenderer.invoke("room:networkClose", token),
    cancel: (requestId) => ipcRenderer.invoke("room:networkCancel", requestId),
    onStatusChanged: (callback) => {
      if (typeof callback !== "function") throw new TypeError("联网状态监听器必须是函数");
      const listener = (_event, status) => callback(status);
      ipcRenderer.on("room:networkStatusChanged", listener);
      return () => ipcRenderer.removeListener("room:networkStatusChanged", listener);
    }
  }),
  browser: Object.freeze({
    getState: () => ipcRenderer.invoke("room:browserGetState"),
    createTab: (input = "") => ipcRenderer.invoke("room:browserCreateTab", input),
    closeTab: (tabId) => ipcRenderer.invoke("room:browserCloseTab", tabId),
    activateTab: (tabId) => ipcRenderer.invoke("room:browserActivateTab", tabId),
    navigate: (tabId, input) => ipcRenderer.invoke("room:browserNavigate", tabId, input),
    goBack: (tabId) => ipcRenderer.invoke("room:browserGoBack", tabId),
    goForward: (tabId) => ipcRenderer.invoke("room:browserGoForward", tabId),
    reload: (tabId) => ipcRenderer.invoke("room:browserReload", tabId),
    stop: (tabId) => ipcRenderer.invoke("room:browserStop", tabId),
    readPage: (tabId, options = {}) => ipcRenderer.invoke("room:browserReadPage", tabId, options),
    followLink: (tabId, snapshotId, index) => ipcRenderer.invoke("room:browserFollowLink", tabId, snapshotId, index),
    downloadLink: (tabId, snapshotId, index) => ipcRenderer.invoke("room:browserDownloadLink", tabId, snapshotId, index),
    findInPage: (tabId, text, options = {}) => ipcRenderer.invoke("room:browserFindInPage", tabId, text, options),
    setViewport: (bounds) => ipcRenderer.invoke("room:browserSetViewport", bounds),
    clearData: (options = {}) => ipcRenderer.invoke("room:browserClearData", options),
    respondToPermission: (requestId, allowed) => ipcRenderer.invoke("room:browserRespondPermission", requestId, allowed),
    onStateChanged: (callback) => {
      if (typeof callback !== "function") throw new TypeError("浏览器状态监听器必须是函数");
      const listener = (_event, state) => callback(state);
      ipcRenderer.on("room:browserStateChanged", listener);
      return () => ipcRenderer.removeListener("room:browserStateChanged", listener);
    },
    onDownload: (callback) => {
      if (typeof callback !== "function") throw new TypeError("浏览器下载监听器必须是函数");
      const listener = (_event, payload) => callback(payload);
      ipcRenderer.on("room:browserDownload", listener);
      return () => ipcRenderer.removeListener("room:browserDownload", listener);
    },
    onPermissionRequest: (callback) => {
      if (typeof callback !== "function") throw new TypeError("网站权限监听器必须是函数");
      const listener = (_event, payload) => callback(payload);
      ipcRenderer.on("room:browserPermissionRequest", listener);
      return () => ipcRenderer.removeListener("room:browserPermissionRequest", listener);
    }
  })
}));
