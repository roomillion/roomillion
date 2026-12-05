"use strict";
(() => {
  if (window.top !== window || window.room || !window.RoomillionNative) return;
  // Android 12's bundled WebView predates Array.at, which public document modules use.
  if (!Array.prototype.at) Object.defineProperty(Array.prototype, "at", {
    configurable: true, writable: true,
    value(index) { const position = Math.trunc(Number(index) || 0); return this[position < 0 ? this.length + position : position]; }
  });
  if (globalThis.crypto?.getRandomValues && !crypto.randomUUID) Object.defineProperty(crypto, "randomUUID", {
    configurable: true,
    value() {
      const data = crypto.getRandomValues(new Uint8Array(16));
      data[6] = (data[6] & 15) | 64;
      data[8] = (data[8] & 63) | 128;
      const hex = Array.from(data, (byte) => byte.toString(16).padStart(2, "0")).join("");
      return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
    }
  });
  let nextId = 0;
  const pending = new Map();
  const modelListeners = new Set();
  const networkListeners = new Set();
  const networkRequests = new Map();
  window.addEventListener("roomillion:network-changed", event => { for (const callback of networkListeners) { try { callback(event.detail); } catch (error) { console.error(error); } } });
  window.addEventListener("roomillion:models-changed", () => {
    for (const listener of modelListeners) {
      try { listener(); } catch (error) { console.error(error); }
    }
  });
  window.RoomillionNative.onmessage = (event) => {
    let response;
    try { response = JSON.parse(event.data); } catch { return; }
    const request = pending.get(response.id);
    if (!request) return;
    if (response.event === "chunk") {
      if (typeof request.onChunk === "function") {
        request.queue = request.queue.then(() => request.onChunk(response.delta, response.fullText))
          .catch((error) => console.error(error));
      }
      return;
    }
    pending.delete(response.id);
    request.queue.then(() => {
      if (response.ok) request.resolve(response.result);
      else request.reject(new Error(response.error || "房间操作失败"));
    });
  };
  function call(method, ...args) {
    return new Promise((resolve, reject) => {
      const id = String(++nextId);
      pending.set(id, { resolve, reject, queue: Promise.resolve() });
      try { window.RoomillionNative.postMessage(JSON.stringify({ id, method, args })); }
      catch (error) { pending.delete(id); reject(error); }
    });
  }
  function callGenerate(prompt, requestOptions, onChunk) {
    if (typeof onChunk !== "function") return call("ai.generate", prompt, requestOptions);
    return new Promise((resolve, reject) => {
      const id = String(++nextId);
      pending.set(id, { resolve, reject, onChunk, queue: Promise.resolve() });
      try { window.RoomillionNative.postMessage(JSON.stringify({ id, method: "ai.generate", args: [prompt, { ...requestOptions, stream: true }] })); }
      catch (error) { pending.delete(id); reject(error); }
    });
  }
  const MAX_AI_MEDIA_BYTES = 16 * 1024 * 1024;
  async function stageAiMedia(kind, item) {
    if (!item || typeof item !== "object" || item.directory || item.uploadToken) {
      throw new TypeError("安卓 AI 只接受直接数据或房间 Blob 引用");
    }
    if (typeof item.blobId === "string" && item.blobId && item.data === undefined) {
      return { blobId: item.blobId, ...(item.mimeType ? { mimeType: item.mimeType } : {}) };
    }
    const data = typeof item.data === "string" ? fromBase64(item.data) : exportChunkBytes(item.data);
    if (data.length < 1 || data.length > MAX_AI_MEDIA_BYTES) throw new RangeError("单个 AI 媒体文件必须在 1 字节至 16 MiB 之间");
    const handle = await call("ai.mediaBegin", kind);
    try {
      for (let offset = 0; offset < data.length; offset += 256 * 1024) {
        await call("ai.mediaWrite", handle.token, toBase64(data.subarray(offset, offset + 256 * 1024)));
      }
      return { uploadToken: handle.token, ...(item.mimeType ? { mimeType: item.mimeType } : {}) };
    } catch (error) {
      await call("ai.mediaAbort", handle.token).catch(() => {});
      throw error;
    }
  }
  async function generate(prompt, options = {}) {
    if (!options || typeof options !== "object" || Array.isArray(options)) throw new TypeError("AI 调用选项无效");
    const { onChunk, images, audio, ...requestOptions } = options;
    if (images !== undefined && !Array.isArray(images)) throw new TypeError("AI 图片输入必须是数组");
    if (audio !== undefined && !Array.isArray(audio)) throw new TypeError("AI 音频输入必须是数组");
    const media = [...(images || []), ...(audio || [])];
    if (media.length > 8) throw new RangeError("一次 AI 请求最多携带 8 个媒体文件");
    const tokens = [];
    try {
      const stagedImages = [];
      const stagedAudio = [];
      for (const item of images || []) {
        const staged = await stageAiMedia("image", item);
        if (staged.uploadToken) tokens.push(staged.uploadToken);
        stagedImages.push(staged);
      }
      for (const item of audio || []) {
        const staged = await stageAiMedia("audio", item);
        if (staged.uploadToken) tokens.push(staged.uploadToken);
        stagedAudio.push(staged);
      }
      return await callGenerate(prompt, { ...requestOptions,
        ...(images !== undefined ? { images: stagedImages } : {}),
        ...(audio !== undefined ? { audio: stagedAudio } : {}) }, onChunk);
    } finally {
      await Promise.all(tokens.map((token) => call("ai.mediaAbort", token).catch(() => {})));
    }
  }
  function fromBase64(base64) {
    const raw = atob(base64);
    const data = new Uint8Array(raw.length);
    for (let index = 0; index < raw.length; index++) data[index] = raw.charCodeAt(index);
    return data;
  }
  async function readBinary(token, options = {}) {
    const result = await call("files.readBinary", token, options);
    return { data: fromBase64(result.base64), offset: result.offset, nextOffset: result.nextOffset, eof: result.eof };
  }
  async function pickBinary(options = {}) {
    const handle = await call("files.openBinary", options);
    if (!handle) return null;
    try {
      if (handle.size > 32 * 1024 * 1024) throw new Error("文件超过直接读取的 32 MiB 上限，请使用分块读取");
      const data = new Uint8Array(handle.size);
      let offset = 0;
      while (offset < handle.size) {
        const chunk = await readBinary(handle.token, { offset, length: handle.maxChunkBytes });
        if (chunk.nextOffset <= offset) throw new Error("读取文件时没有取得新数据");
        data.set(chunk.data, offset);
        offset = chunk.nextOffset;
      }
      return { name: handle.name, size: handle.size, type: handle.type, data };
    } finally { await call("files.closeBinary", handle.token); }
  }
  function toBase64(data) {
    let binary = "";
    for (let offset = 0; offset < data.length; offset += 8192) {
      binary += String.fromCharCode(...data.subarray(offset, offset + 8192));
    }
    return btoa(binary);
  }
  async function networkOpen(options) {
    if (!options || typeof options !== "object" || Array.isArray(options)) throw TypeError("网络参数必须是对象");
    const input = { ...options, headers: { ...(options.headers || {}) } };
    input.requestId = input.requestId || crypto.randomUUID();
    if (networkRequests.has(input.requestId)) throw Error("网络请求 ID 正在使用");
    const operation = { cancelled: false }; networkRequests.set(input.requestId, operation);
    let bodyToken;
    const check = () => { if (operation.cancelled) throw Object.assign(Error("网络请求已取消"), { name: "AbortError" }); };
    try {
      if (input.body !== undefined && input.body !== null) {
        let bytes;
        if (typeof input.body === "string") bytes = new TextEncoder().encode(input.body);
        else if (input.body instanceof ArrayBuffer || ArrayBuffer.isView(input.body)) bytes = exportChunkBytes(input.body);
        else { bytes = new TextEncoder().encode(JSON.stringify(input.body)); if (!Object.keys(input.headers).some(key => key.toLowerCase() === "content-type")) input.headers["content-type"] = "application/json; charset=utf-8"; }
        // All large bodies, including ASR base64 and images, cross in small host-owned chunks.
        bodyToken = (await call("network.beginBody")).token; check();
        for (let offset = 0; offset < bytes.length; offset += 256 * 1024) { check(); await call("network.writeBody", bodyToken, toBase64(bytes.subarray(offset, offset + 256 * 1024))); }
        delete input.body; input.bodyToken = bodyToken;
      }
      check();
      return await call("network.open", input);
    } finally { networkRequests.delete(input.requestId); if (bodyToken) await call("network.abortBody", bodyToken).catch(() => {}); }
  }
  async function networkRead(token, options = {}) { const result = await call("network.read", token, options); const { base64, ...rest } = result; return { ...rest, data: fromBase64(base64) }; }
  async function networkRequest(options) {
    const { token, ...metadata } = await networkOpen(options); let done = false, text = "", bytes = 0; const decoder = new TextDecoder();
    try { while (!done) { const part = await networkRead(token); done = part.done; bytes += part.bytes; if (bytes > 32 * 1024 * 1024) throw Error("便捷网络响应超过 32 MiB，请使用 open/read 分块处理"); text += decoder.decode(part.data, { stream: !done }); } return { ...metadata, text, bytes }; }
    finally { if (!done) await call("network.close", token).catch(() => {}); }
  }
  function exportChunkBytes(content) {
    if (typeof content === "string") return new TextEncoder().encode(content);
    if (content instanceof Uint8Array) return content;
    if (content instanceof ArrayBuffer) return new Uint8Array(content);
    if (ArrayBuffer.isView(content)) return new Uint8Array(content.buffer, content.byteOffset, content.byteLength);
    throw new TypeError("导出分块必须是文本或二进制数据");
  }
  function beginExport(suggestedName = "export.bin") {
    return call("files.beginExport", suggestedName);
  }
  async function writeExport(token, content) {
    const bytes = exportChunkBytes(content);
    if (bytes.length < 1 || bytes.length > 256 * 1024) {
      throw new RangeError("导出分块必须在 1 字节至 256 KiB 之间");
    }
    return call("files.writeExport", token, toBase64(bytes));
  }
  function finishExport(token) {
    return call("files.finishExport", token);
  }
  function abortExport(token) {
    return call("files.abortExport", token);
  }
  const SQL_BLOB_KEY = "__roomillionSqlBlobBase64";
  const MAX_SQL_BLOB_BYTES = 512 * 1024;
  function sqlParams(params) {
    if (!Array.isArray(params)) throw new TypeError("SQL 参数必须是数组");
    return params.map((value) => {
      if (!(value instanceof Uint8Array)) return value;
      if (value.length > MAX_SQL_BLOB_BYTES) throw new RangeError("数据库二进制参数超过 512 KiB，请使用房间文件或附件接口");
      return { [SQL_BLOB_KEY]: toBase64(value) };
    });
  }
  function sqlRows(rows) {
    return rows.map((row) => Object.fromEntries(Object.entries(row).map(([key, value]) => [key,
      value && typeof value === "object" && Object.keys(value).length === 1 && typeof value[SQL_BLOB_KEY] === "string"
        ? fromBase64(value[SQL_BLOB_KEY]) : value
    ])));
  }
  function blobBegin(options = {}) { return call("blobs.begin", options); }
  async function blobWrite(token, content) {
    const data = exportChunkBytes(content);
    let result = null;
    if (!data.length) return call("blobs.write", token, "");
    for (let offset = 0; offset < data.length; offset += 256 * 1024) {
      result = await call("blobs.write", token, toBase64(data.subarray(offset, offset + 256 * 1024)));
    }
    return result;
  }
  function blobFinish(token) { return call("blobs.finish", token); }
  function blobAbort(token) { return call("blobs.abort", token); }
  async function blobPut(options, content) {
    const opened = await blobBegin(options);
    try {
      await blobWrite(opened.token, content);
      return await blobFinish(opened.token);
    } finally { await blobAbort(opened.token).catch(() => {}); }
  }
  async function blobRead(id, options = {}) {
    const length = options?.length;
    if (length === undefined || length <= 256 * 1024) {
      const result = await call("blobs.read", id, options);
      const { base64, ...metadata } = result;
      return { ...metadata, data: fromBase64(base64) };
    }
    if (!Number.isSafeInteger(length) || length > 8 * 1024 * 1024) {
      throw new RangeError("安卓附件每次最多读取 8 MiB，请分块读取");
    }
    const offset = options.offset ?? 0;
    if (!Number.isSafeInteger(offset) || offset < 0) throw new RangeError("附件读取位置无效");
    const data = new Uint8Array(length);
    let count = 0;
    let result;
    do {
      result = await call("blobs.read", id, { offset: offset + count, length: Math.min(256 * 1024, length - count) });
      const chunk = fromBase64(result.base64);
      if (!chunk.length && !result.eof) throw new Error("附件读取未继续前进");
      data.set(chunk, count);
      count += chunk.length;
    } while (count < length && !result.eof);
    const { base64, ...metadata } = result;
    return { ...metadata, offset, data: data.subarray(0, count) };
  }
  async function exportBinary(suggestedName, content) {
    const data = content instanceof Uint8Array ? content : new Uint8Array(content);
    if (!data.length) throw new Error("导出二进制内容不能为空");
    const handle = await beginExport(suggestedName);
    if (!handle) return null;
    try {
      for (let offset = 0; offset < data.length; offset += 256 * 1024) {
        await writeExport(handle.token, data.subarray(offset, offset + 256 * 1024));
      }
      const saved = await finishExport(handle.token);
      return saved?.path ?? null;
    } finally { await abortExport(handle.token); }
  }
  const actionHandlers = new Map(), actionRuns = new Map(); let actionRegistration = Promise.resolve();
  window.__roomillionActionInvoke = async request => {
    if (!request || actionRuns.has(request.taskId)) return;
    const controller = new AbortController(); actionRuns.set(request.taskId, controller);
    const reply = payload => call("actions.reply", { taskId: request.taskId, ...payload });
    try {
      const handler = actionHandlers.get(request.actionId); if (!handler) throw Error("房间没有注册此操作");
      const result = await handler(request.input, Object.freeze({ taskId: request.taskId, isCancelled: () => controller.signal.aborted, throwIfCancelled: () => { if (controller.signal.aborted) throw Error("操作已停止"); }, report: progress => reply({progress:String(progress)}) }));
      const payload = {ok:true,result:result ?? null}; if (JSON.stringify(payload).length > 900000) throw Error("操作结果过大，大文件请发布为制品");
      await reply(payload);
    } catch(error) { await reply({ok:false,error:String(error.message||error)}).catch(()=>{}); }
    finally { actionRuns.delete(request.taskId); }
  };
  window.__roomillionActionCancel = id => actionRuns.get(id)?.abort();
  window.room = Object.freeze({
    credentials: Object.freeze({list: () => call("credentials.list"), set: input => call("credentials.set", input), remove: alias => call("credentials.remove", alias)}),
    network: Object.freeze({
      getStatus: () => call("network.getStatus"), open: networkOpen, read: networkRead, close: token => call("network.close", token), request: networkRequest,
      cancel: requestId => { const pending = networkRequests.get(requestId); if (pending) pending.cancelled = true; return call("network.cancel", requestId); },
      onStatusChanged: callback => { if (typeof callback !== "function") throw TypeError("联网监听器必须是函数"); networkListeners.add(callback); return () => networkListeners.delete(callback); }
    }),
    actions: Object.freeze({register: (id, handler) => {
      if (typeof id !== "string" || typeof handler !== "function") throw TypeError("操作需要 ID 和处理函数");
      const previous = actionHandlers.get(id); actionHandlers.set(id, handler);
      actionRegistration = actionRegistration.catch(()=>{}).then(()=>call("actions.register", [...actionHandlers.keys()])).catch(error=>{ if(actionHandlers.get(id)===handler) { if(previous)actionHandlers.set(id,previous);else actionHandlers.delete(id); } throw error; }); return actionRegistration;
    }}),
    multiplayer: Object.freeze({
      getStatus: () => call("multiplayer.getStatus"),
      create: (options = {}) => call("multiplayer.create", options),
      join: (options) => call("multiplayer.join", options),
      send: (data, options = {}) => call("multiplayer.send", data, options),
      read: (options = {}) => call("multiplayer.read", options),
      leave: () => call("multiplayer.leave")
    }),
    getInfo: () => call("getInfo"),
    db: Object.freeze({
      query: async (sql, params = []) => sqlRows(await call("db.query", sql, sqlParams(params))),
      run: async (sql, params = []) => call("db.run", sql, sqlParams(params))
    }),
    storage: Object.freeze({
      get: (key) => call("storage.get", key),
      set: (key, value) => call("storage.set", key, value)
    }),
    blobs: Object.freeze({
      list: (options = {}) => call("blobs.list", options),
      put: blobPut, begin: blobBegin, write: blobWrite, finish: blobFinish, abort: blobAbort,
      read: blobRead, remove: (id) => call("blobs.remove", id)
    }),
    artifacts: Object.freeze({
      list: () => call("blobs.list", { kind: "artifact" }),
      put: (name, content, options = {}) => blobPut({ ...options, name, kind: "artifact" }, content),
      begin: (name, options = {}) => blobBegin({ ...options, name, kind: "artifact" }),
      write: blobWrite, finish: blobFinish, abort: blobAbort, read: blobRead,
      remove: (id) => call("blobs.remove", id)
    }),
    schedules: Object.freeze({
      list: () => call("schedules.list"),
      create: input => call("schedules.create", input),
      update: (id, patch) => call("schedules.update", id, patch),
      remove: id => call("schedules.remove", id),
      runNow: id => call("schedules.runNow", id),
      cancel: id => call("schedules.cancel", id)
    }),
    location: Object.freeze({
      getCurrentPosition: (options = {}) => call("location.getCurrentPosition", options)
    }),
    documents: Object.freeze({
      markdownToPdf: (source, options = {}) => call("documents.markdownToPdf", source, options)
    }),
    files: Object.freeze({
      pickText: () => call("files.pickText"),
      exportText: (suggestedName, content) => call("files.exportText", suggestedName, content),
      openBinary: (options = {}) => call("files.openBinary", options),
      readBinary,
      closeBinary: (token) => call("files.closeBinary", token),
      pickBinary,
      exportBinary,
      beginExport,
      writeExport,
      finishExport,
      abortExport
    }),
    ai: Object.freeze({
      listModels: () => call("ai.listModels"),
      generate,
      cancel: requestId => call("ai.cancel", requestId),
      onModelsChanged: (callback) => {
        if (typeof callback !== "function") throw new TypeError("模型目录监听器必须是函数");
        modelListeners.add(callback);
        return () => modelListeners.delete(callback);
      }
    })
  });
})();
