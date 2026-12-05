"use strict";
((root, factory) => {
  const api = factory(); if (typeof module === "object" && module.exports) module.exports = api; else root.InventoryCore = api;
})(typeof globalThis === "object" ? globalThis : window, () => {
  const columns = "id,name,quantity,note,unit,reorder_level,revision,created_at,updated_at";
  const clean = (value, label, max) => { if (typeof value !== "string" || value.length > max) throw Error(`${label}需为不超过 ${max} 字的文本`); return value.trim(); };
  function integer(value, label) { if (!Number.isSafeInteger(value) || value < 0) throw Error(`${label}需为非负整数`); return value; }
  function record(input) {
    const name = clean(input.name, "名称", 80); if (!name) throw Error("请填写物资名称");
    return { name, quantity: integer(input.quantity, "数量"), note: clean(input.note ?? "", "备注", 500), unit: clean(input.unit ?? "件", "单位", 20) || "件", reorderLevel: integer(input.reorderLevel ?? 0, "预警数量") };
  }
  const csvCell = value => { const s = String(value ?? ""); return '"' + (/^\s*[=+\-@]|^[\t\r\n]/.test(s) ? "'" + s : s).replaceAll('"', '""') + '"'; };
  const csv = rows => ["名称,数量,单位,预警数量,备注", ...rows.map(row => [row.name, row.quantity, row.unit, row.reorder_level, row.note].map(csvCell).join(","))].join("\r\n");
  const md = value => String(value ?? "").replaceAll("\\", "\\\\").replaceAll("|", "\\|").replace(/[\r\n]+/g, " ");
  function filtered(rows, options = {}) {
    const query = String(options.query || "").trim().toLocaleLowerCase(), stock = options.stock || "all", sort = options.sort || "newest";
    if (!["all", "low", "zero"].includes(stock) || !["newest", "name", "quantity-asc", "quantity-desc"].includes(sort)) throw Error("库存筛选或排序方式无效");
    return rows.filter(row => (!query || `${row.name} ${row.note} ${row.unit}`.toLocaleLowerCase().includes(query)) && (stock === "all" || stock === "zero" && row.quantity === 0 || stock === "low" && row.quantity <= row.reorder_level))
      .sort((a, b) => sort === "name" ? a.name.localeCompare(b.name, "zh-CN") || b.id - a.id : sort === "quantity-asc" ? a.quantity - b.quantity || b.id - a.id : sort === "quantity-desc" ? b.quantity - a.quantity || b.id - a.id : b.id - a.id);
  }
  function summary(rows) {
    const totals = new Map();
    for (const row of rows) totals.set(row.unit, (totals.get(row.unit) || 0) + row.quantity);
    return { count: rows.length, lowCount: rows.filter(row => row.quantity <= row.reorder_level).length, zeroCount: rows.filter(row => row.quantity === 0).length, totalsByUnit: Object.fromEntries(totals) };
  }
  function previewCsv(text, parser) {
    const parsed = parser.parse(String(text).replace(/^\ufeff/, ""), { skipEmptyLines: "greedy" });
    const errorsInFormat = parsed.errors.filter(error => error.code !== "UndetectableDelimiter");
    if (errorsInFormat.length) throw Error(`CSV 格式错误，请检查第 ${(errorsInFormat[0].row ?? 0) + 1} 行的分隔符和引号`);
    const [head, ...data] = parsed.data;
    if (!head || !data.length) throw Error("CSV 中没有可导入的记录，请先下载模板");
    const aliases = { name: ["名称", "物资名称", "name"], quantity: ["数量", "库存", "quantity"], unit: ["单位", "unit"], reorderLevel: ["预警数量", "预警阈值", "reorderLevel", "reorder_level"], note: ["备注", "note"] };
    const indices = Object.fromEntries(Object.entries(aliases).map(([key, names]) => [key, head.findIndex(value => names.includes(String(value).trim()))]));
    for (const [key, names] of Object.entries(aliases)) if (head.filter(value => names.includes(String(value).trim())).length > 1) throw Error(`CSV 存在重复的 ${names[0]} 列，请保留其中一列`);
    if (indices.name < 0 || indices.quantity < 0) throw Error("CSV 需包含“名称”和“数量”两列，也兼容 name、quantity 表头");
    const rows = [], errors = [];
    for (let i = 0; i < data.length; i++) {
      try {
        const get = key => indices[key] < 0 ? undefined : String(data[i][indices[key]] ?? "");
        const quantity = get("quantity");
        if (!/^\d+$/.test(quantity.trim())) throw Error("数量需为非负整数，不能为空或带小数");
        const threshold = get("reorderLevel"); if (threshold?.trim() && !/^\d+$/.test(threshold.trim())) throw Error("预警数量需为非负整数");
        rows.push(record({ name: get("name"), quantity: Number(quantity), unit: get("unit"), note: get("note"), reorderLevel: threshold?.trim() ? Number(threshold) : 0 }));
      } catch (error) { errors.push({ row: i + 2, message: error.message }); }
    }
    return { rows, errors, count: data.length };
  }
  function create({ db, storage, parser, changed = () => {} }) {
    let queue = Promise.resolve();
    const mutate = operation => { const next = queue.then(operation); queue = next.catch(() => {}); return next; };
    const all = () => db.query(`SELECT ${columns} FROM inventory ORDER BY id DESC`);
    const get = async id => { if (!Number.isSafeInteger(id) || id < 1) throw Error("物资编号无效"); const [row] = await db.query(`SELECT ${columns} FROM inventory WHERE id=?`, [id]); if (!row) throw Error("物资记录不存在，请刷新列表"); return row; };
    const notify = value => { Promise.resolve().then(changed).catch(() => {}); return value; };
    const model = {
      async snapshot(options = {}) { await queue; return filtered(await all(), options); },
      async init() {
        await db.run("CREATE TABLE IF NOT EXISTS inventory (id INTEGER PRIMARY KEY AUTOINCREMENT,name TEXT NOT NULL,quantity INTEGER NOT NULL,note TEXT NOT NULL DEFAULT '',created_at TEXT NOT NULL)");
        const present = new Set((await db.query("PRAGMA table_info(inventory)")).map(row => row.name));
        for (const [name, declaration] of Object.entries({ unit: "TEXT NOT NULL DEFAULT '件'", reorder_level: "INTEGER NOT NULL DEFAULT 0", revision: "INTEGER NOT NULL DEFAULT 1", updated_at: "TEXT NOT NULL DEFAULT ''", import_batch: "TEXT NOT NULL DEFAULT ''", import_row: "INTEGER NOT NULL DEFAULT 0" })) if (!present.has(name)) await db.run(`ALTER TABLE inventory ADD COLUMN ${name} ${declaration}`);
        await db.run("CREATE UNIQUE INDEX IF NOT EXISTS inventory_import_row ON inventory(import_batch,import_row) WHERE import_batch<>''");
        return model;
      },
      async list(options = {}) { await queue; const rows = await all(), matching = filtered(rows, options); const offset = options.offset ?? 0, limit = options.limit ?? 50;
        if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(limit) || limit < 1 || limit > 200) throw Error("分页参数无效，limit 需为 1–200");
        return { rows: matching.slice(offset, offset + limit), total: matching.length, nextOffset: offset + limit < matching.length ? offset + limit : null, summary: summary(rows) }; },
      add: input => mutate(async () => { const row = record(input), now = new Date().toISOString(); const saved = await db.run("INSERT INTO inventory(name,quantity,note,unit,reorder_level,created_at,updated_at) VALUES(?,?,?,?,?,?,?)", [row.name, row.quantity, row.note, row.unit, row.reorderLevel, now, now]); return notify(await get(saved.lastInsertId)); }),
      update: input => mutate(async () => { const current = await get(input.id);
        if (input.expectedRevision !== undefined && input.expectedRevision !== current.revision) throw Error("这条物资已被其他操作修改，请重新点“编辑”后保存");
        const row = record({ name: current.name, quantity: current.quantity, unit: current.unit, reorderLevel: current.reorder_level, note: current.note, ...input });
        const saved = await db.run("UPDATE inventory SET name=?,quantity=?,note=?,unit=?,reorder_level=?,revision=revision+1,updated_at=? WHERE id=? AND revision=?", [row.name, row.quantity, row.note, row.unit, row.reorderLevel, new Date().toISOString(), input.id, current.revision]);
        if (!saved.changes) throw Error("记录已改变，请刷新后重试"); return notify(await get(input.id)); }),
      remove: id => mutate(async () => { const row = await get(id); await storage.set("inventory.last-deleted", row); await db.run("DELETE FROM inventory WHERE id=?", [id]); return notify({ removed: id, undoAvailable: true }); }),
      restore: () => mutate(async () => { const row = await storage.get("inventory.last-deleted"); if (!row) throw Error("当前没有可撤销的删除"); const existing = await db.query(`SELECT ${columns} FROM inventory WHERE id=?`, [row.id]);
        if (!existing.length) await db.run("INSERT INTO inventory(id,name,quantity,note,unit,reorder_level,created_at,updated_at,revision) VALUES(?,?,?,?,?,?,?,?,?)", [row.id, row.name, row.quantity, row.note, row.unit, row.reorder_level, row.created_at, new Date().toISOString(), row.revision + 1]);
        await storage.set("inventory.last-deleted", null); return notify(await get(row.id)); }),
      async export(options) { await queue; const rows = filtered(await all(), options); const format = options.format ?? "csv"; if (!["csv", "markdown"].includes(format)) throw Error("导出格式无效");
        return { count: rows.length, content: format === "csv" ? "\ufeff" + csv(rows) : ["# 物资清单", "", `共 ${rows.length} 种物资；数量按单位分别统计。`, "", "| 名称 | 数量 | 单位 | 预警数量 | 备注 |", "| --- | ---: | --- | ---: | --- |", ...rows.map(row => `| ${md(row.name)} | ${row.quantity} | ${md(row.unit)} | ${row.reorder_level} | ${md(row.note)} |`)].join("\n"), format }; },
      async preview(text) { await queue; const checked = previewCsv(text, parser); if (checked.errors.length) return { ...checked, rows: checked.rows.slice(0, 10), batchId: null, canCommit: false };
        const batchId = `import_${Date.now()}_${Math.random().toString(36).slice(2)}`;
        await storage.set(`inventory.${batchId}`, { rows: checked.rows, createdAt: Date.now() });
        await storage.set("inventory.last-import", batchId);
        return { count: checked.rows.length, rows: checked.rows.slice(0, 10), errors: [], batchId, canCommit: true }; },
      async getImport(batchId) {
        await queue; const id = batchId || await storage.get("inventory.last-import");
        if (!id) return null;
        if (typeof id !== "string" || !/^import_\d+_[a-z0-9]+$/.test(id)) throw Error("导入批次编号无效");
        const draft = await storage.get(`inventory.${id}`); if (!draft) return null;
        const [current] = await db.query("SELECT COUNT(*) AS count FROM inventory WHERE import_batch=?", [id]);
        return { batchId: id, count: draft.count ?? draft.rows.length, importedCount: current.count, status: draft.completed ? "completed" : current.count ? "paused" : "pending", canCommit: !draft.completed, errors: [], rows: draft.rows?.slice(0, 10) || [] };
      },
      commit: (batchId, context = {}) => mutate(async () => {
        if (typeof batchId !== "string" || !/^import_\d+_[a-z0-9]+$/.test(batchId)) throw Error("导入批次编号无效");
        const draft = await storage.get(`inventory.${batchId}`); if (!draft) throw Error("预览已失效，请重新选择文件");
        if (draft.completed) return { batchId, count: draft.count, total: draft.count, status: "completed", message: "此批次已完成，没有重复添加" };
        const now = new Date().toISOString(); let stopped = false;
        for (let start = 0; start < draft.rows.length; start += 100) {
          if (context.isCancelled?.()) { stopped = true; break; }
          const chunk = draft.rows.slice(start, start + 100), params = chunk.flatMap((row, index) => [row.name, row.quantity, row.note, row.unit, row.reorderLevel, now, now, batchId, start + index]);
          await db.run(`INSERT OR IGNORE INTO inventory(name,quantity,note,unit,reorder_level,created_at,updated_at,import_batch,import_row) VALUES ${chunk.map(() => "(?,?,?,?,?,?,?,?,?)").join(",")}`, params);
          await context.report?.(`已处理 ${Math.min(start + chunk.length, draft.rows.length)} / ${draft.rows.length} 条`);
        }
        const [row] = await db.query("SELECT COUNT(*) AS count FROM inventory WHERE import_batch=?", [batchId]);
        if (!stopped) await storage.set(`inventory.${batchId}`, { completed: true, count: draft.rows.length, createdAt: draft.createdAt });
        return notify({ batchId, count: row.count, total: draft.rows.length, status: stopped ? "paused" : "completed", message: stopped ? "已暂停；使用同一批次继续不会重复添加" : "导入完成；再次提交同一批次不会重复添加" });
      })
    };
    return model;
  }
  return { create, record, filtered, summary, previewCsv, csv };
});
