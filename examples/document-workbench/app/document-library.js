(function (root, factory) {
  "use strict";
  if (typeof module === "object" && module.exports) module.exports = factory(); else root.DocumentLibrary = factory();
})(typeof globalThis === "object" ? globalThis : this, function () {
  "use strict";
  const extensions = ["md", "markdown", "txt", "docx", "xlsx", "xls", "pptx", "pdf"];
  function kindOf(name) { const ext = String(name).split(".").pop().toLowerCase(); return ["md", "markdown", "txt"].includes(ext) ? "md" : ["xls", "xlsx"].includes(ext) ? "xlsx" : ["docx", "pptx", "pdf"].includes(ext) ? ext : null; }
  function assertId(id) { if (typeof id !== "string" || !/^[a-f0-9]{32}$/.test(id)) throw Error("文档编号无效，请从文档库选择"); return id; }
  function position(input = {}) {
    if (!input || typeof input !== "object" || Array.isArray(input)) throw Error("阅读位置格式无效");
    const result = {};
    for (const [key, value] of Object.entries(input)) {
      if (["page", "sheetIndex", "rowPage", "columnPage"].includes(key)) { if (!Number.isSafeInteger(value) || value < (key === "page" ? 1 : 0)) throw Error("页码、工作表或表格范围无效"); }
      else if (key === "zoom") { if (!Number.isFinite(value) || value < .5 || value > 2.5) throw Error("缩放范围为50%–250%"); }
      else if (key === "fitWidth") { if (typeof value !== "boolean") throw Error("适合宽度选项无效"); }
      else if (key === "scrollProgress") { if (!Number.isFinite(value) || value < 0 || value > 1) throw Error("阅读进度应为0到1"); }
      else if (key === "wordView") { if (!["reading", "layout"].includes(value)) throw Error("Word阅读视图无效"); }
      else if (key === "encoding") { if (!["utf-8", "gb18030", "utf-16le", "utf-16be"].includes(value)) throw Error("文本编码无效"); }
      else throw Error("未知的阅读位置参数");
      result[key] = value;
    }
    return result;
  }
  function create({ db, blobs, storage, inspect = async () => ({}), maxBytes = 64 * 1024 ** 2 }) {
    let queue = Promise.resolve();
    const serial = fn => { const result = queue.then(fn); queue = result.catch(() => {}); return result; };
    const unpack = row => ({ ...row, opened: Boolean(row.opened), position: JSON.parse(row.position_json) });
    const get = async id => { const row = (await db.query("SELECT * FROM document_library WHERE id=?", [assertId(id)]))[0]; if (!row) throw Error("文档不在本房间文档库中，可能已移除"); return unpack(row); };
    function descriptor(name, size, mimeType = "application/octet-stream") {
      const kind = kindOf(name); if (!kind) throw Error("当前支持MD、DOCX、XLSX、XLS、PPTX和PDF；旧版DOC/PPT请先另存为新格式");
      if (!Number.isSafeInteger(size) || size < 0 || (size === 0 && kind !== "md")) throw Error("文档内容为空或大小无效");
      if (size > maxBytes) throw Error(`本机单份文档上限为${Math.floor(maxBytes / 1024 ** 2)} MiB，请先拆分较大的文档`);
      const types = { md: "text/markdown", docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document", xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", pptx: "application/vnd.openxmlformats-officedocument.presentationml.presentation", pdf: "application/pdf" };
      return { name: String(name).replace(/^.*[\\/]/, "").replace(/[\x00-\x1f]/g, "").slice(0, 240), size, kind, mime_type: mimeType === "application/octet-stream" ? types[kind] : mimeType };
    }
    async function readBytes(id, size) {
      descriptor((await blobs.list()).find(item => item.id === id)?.name || "文档.md", size);
      const bytes = new Uint8Array(size); let offset = 0;
      while (offset < size) { const part = await blobs.read(id, { offset, length: Math.min(256 * 1024, size - offset) }), data = new Uint8Array(part.data); if (!data.length || part.nextOffset !== offset + data.length || part.nextOffset > size) throw Error("文档读取未完成，请重新导入"); bytes.set(data, offset); offset = part.nextOffset; }
      return bytes;
    }
    async function register(id, info) {
      const now = new Date().toISOString();
      await db.run("INSERT INTO document_library(id,name,kind,size,mime_type,opened,created_at,opened_at,position_json) VALUES(?,?,?,?,?,1,?,?,?)", [id, info.name, info.kind, info.size, info.mime_type, now, now, "{}"]);
      return get(id);
    }
    async function open(id) { await get(id); await db.run("UPDATE document_library SET opened=1 WHERE id=?", [id]); return get(id); }
    const api = {
      async init() { await db.run("CREATE TABLE IF NOT EXISTS document_library(id TEXT PRIMARY KEY,name TEXT NOT NULL,kind TEXT NOT NULL,size INTEGER NOT NULL,mime_type TEXT NOT NULL,opened INTEGER NOT NULL DEFAULT 1,created_at TEXT NOT NULL,opened_at TEXT NOT NULL,position_json TEXT NOT NULL DEFAULT '{}')"); return api; },
      get: async id => { await queue; return get(id); },
      async list(input = {}) {
        await queue; const { scope = "all", query = "", offset = 0, limit = 20 } = input;
        if (!["all", "open", "closed"].includes(scope) || typeof query !== "string" || query.length > 200 || !Number.isSafeInteger(offset) || offset < 0 || !Number.isInteger(limit) || limit < 1 || limit > 100) throw Error("文档查询范围无效");
        const rows = await db.query("SELECT * FROM document_library ORDER BY opened_at DESC,rowid DESC"), matching = rows.filter(row => (scope === "all" || Boolean(row.opened) === (scope === "open")) && row.name.toLocaleLowerCase().includes(query.toLocaleLowerCase()));
        return { rows: matching.slice(offset, offset + limit).map(unpack), total: matching.length, nextOffset: offset + limit < matching.length ? offset + limit : null, maxDocumentBytes: maxBytes };
      },
      async received(input = {}) {
        const { offset = 0, limit = 20 } = input; if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isInteger(limit) || limit < 1 || limit > 50) throw Error("文件列表分页范围无效");
        const registered = await db.query("SELECT id FROM document_library"), all = (await blobs.list({ kind: "artifact" })).filter(item => kindOf(item.name) && !registered.some(row => row.id === item.id));
        return { rows: all.slice(offset, offset + limit).map(({ id, name, size, mimeType }) => ({ id, name, size, mimeType })), total: all.length, nextOffset: offset + limit < all.length ? offset + limit : null };
      },
      importBytes: (name, source, mimeType, context = {}) => serial(async () => {
        const bytes = new Uint8Array(source), info = descriptor(name, bytes.length, mimeType); context.throwIfCancelled?.();
        const prepared = await inspect({ ...info, bytes });
        let write, finished;
        try {
          context.throwIfCancelled?.();
          write = await blobs.begin({ name: info.name, mimeType: info.mime_type, metadata: { documentSource: true } });
          for (let offset = 0; offset < bytes.length; offset += 256 * 1024) { context.throwIfCancelled?.(); await blobs.write(write.token, bytes.slice(offset, offset + 256 * 1024)); }
          finished = await blobs.finish(write.token); context.throwIfCancelled?.(); const record = await register(finished.id, info); return { record, prepared };
        } catch (error) { if (finished) await blobs.remove(finished.id).catch(() => {}); else if (write) await blobs.abort(write.token).catch(() => {}); await prepared?.pdf?.destroy?.().catch(() => {}); throw error; }
      }),
      importArtifact: (id, context = {}) => serial(async () => {
        assertId(id); const prior = (await db.query("SELECT id FROM document_library WHERE id=?", [id]))[0]; if (prior) return { record: await open(id) };
        const item = (await blobs.list({ kind: "artifact" })).find(item => item.id === id); if (!item) throw Error("未找到本房间收到的文档文件，请先传入制品");
        const info = descriptor(item.name, item.size, item.mimeType); context.throwIfCancelled?.(); const bytes = await readBytes(id, info.size), prepared = await inspect({ ...info, bytes });
        try { context.throwIfCancelled?.(); return { record: await register(id, info), prepared }; }
        catch (error) { await prepared?.pdf?.destroy?.().catch(() => {}); throw error; }
      }),
      load: async id => { await queue; const record = await get(id), bytes = await readBytes(id, record.size); return { record, prepared: await inspect({ ...record, bytes, ...record.position }) }; },
      open: id => serial(() => open(id)),
      close: id => serial(async () => { await get(id); await db.run("UPDATE document_library SET opened=0 WHERE id=?", [id]); return { closed: id }; }),
      setPosition: (id, patch) => serial(async () => { const current = await get(id), value = { ...current.position, ...position(patch) }; await db.run("UPDATE document_library SET position_json=? WHERE id=?", [JSON.stringify(value), id]); return value; }),
      setActive: id => serial(async () => { if (id !== null) await get(id); await storage.set("document-workbench.active", id); return id; }),
      getActive: () => storage.get("document-workbench.active"),
      remove: id => serial(async () => { await get(id); await db.run("DELETE FROM document_library WHERE id=?", [id]); await blobs.remove(id); return { removed: id }; }),
      readBytes: async id => { await queue; const row = await get(id); return readBytes(id, row.size); }
    };
    return api;
  }
  return { create, kindOf, position, extensions };
});
