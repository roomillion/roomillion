"use strict";
((root, factory) => { const api = factory(); if (typeof module === "object" && module.exports) module.exports = api; else root.MeetingCore = api; })(globalThis, () => {
  const columns = "id,title,owner,due_date,priority,status,note,revision,created_at,updated_at";
  const priorityOrder = { 高: 0, 中: 1, 低: 2 };
  function localDate(date = new Date()) { return new Date(date.getTime() - date.getTimezoneOffset() * 60000).toISOString().slice(0, 10); }
  function clean(value, label, max) { if (typeof value !== "string" || value.length > max) throw Error(`${label}需为不超过 ${max} 字的文本`); return value.trim(); }
  function date(value) { if (value === "") return ""; if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value) || !Number.isFinite(Date.parse(value)) || new Date(value).toISOString().slice(0, 10) !== value) throw Error("截止日期无效，请填写真实的年月日或留空待定"); return value; }
  function record(input) {
    const title = clean(input.title, "事项", 120); if (!title) throw Error("请填写需要推进的事项");
    const priority = input.priority ?? "中", status = input.status ?? "open";
    if (!Object.prototype.hasOwnProperty.call(priorityOrder, priority) || !["open", "done"].includes(status)) throw Error("优先级或事项状态无效");
    return { title, owner: clean(input.owner ?? "", "负责人", 60), dueDate: date(input.dueDate ?? ""), priority, status, note: clean(input.note ?? "", "补充说明", 2000) };
  }
  const overdue = (row, today) => row.status === "open" && Boolean(row.due_date) && row.due_date < today;
  function summary(rows, today = localDate()) {
    const owners = new Map(); for (const row of rows) owners.set(row.owner, (owners.get(row.owner) || 0) + 1);
    return { count: rows.length, openCount: rows.filter(row => row.status === "open").length, doneCount: rows.filter(row => row.status === "done").length, overdueCount: rows.filter(row => overdue(row, today)).length, todayCount: rows.filter(row => row.status === "open" && row.due_date === today).length, unassignedCount: rows.filter(row => row.status === "open" && !row.owner).length, owners: [...owners].map(([owner, count]) => ({ owner, count })).sort((a, b) => a.owner.localeCompare(b.owner, "zh-CN")), asOf: today };
  }
  function filtered(rows, options = {}, today = localDate()) {
    const query = String(options.query || "").trim().toLocaleLowerCase(), status = options.status || "all", due = options.due || "all", sort = options.sort || "due", priority = options.priority || "all";
    if (!["all", "open", "done"].includes(status) || !["all", "overdue", "today", "week", "undated"].includes(due) || !["due", "priority", "newest"].includes(sort) || !["all", "高", "中", "低"].includes(priority)) throw Error("筛选或排序方式无效");
    const end = new Date(`${today}T12:00:00`); end.setDate(end.getDate() + 6); const weekEnd = localDate(end);
    return rows.filter(row => (!query || `${row.title} ${row.owner} ${row.note}`.toLocaleLowerCase().includes(query)) && (status === "all" || row.status === status) && (options.owner === undefined || row.owner === options.owner) && (priority === "all" || row.priority === priority) && (due === "all" || due === "undated" && !row.due_date || due === "overdue" && overdue(row, today) || due === "today" && row.status === "open" && row.due_date === today || due === "week" && row.status === "open" && row.due_date >= today && row.due_date <= weekEnd))
      .sort((a, b) => sort === "newest" ? b.id - a.id : (a.status === "done") - (b.status === "done") || (sort === "priority" ? priorityOrder[a.priority] - priorityOrder[b.priority] || (a.due_date || "9999").localeCompare(b.due_date || "9999") : (a.due_date || "9999").localeCompare(b.due_date || "9999") || priorityOrder[a.priority] - priorityOrder[b.priority]) || b.id - a.id);
  }
  const csvCell = value => { const text = String(value ?? ""); return '"' + (/^\s*[=+\-@]|^[\t\r\n]/.test(text) ? "'" + text : text).replaceAll('"', '""') + '"'; };
  const markdown = value => String(value ?? "").replaceAll("\\", "\\\\").replaceAll("|", "\\|").replace(/[\r\n]+/g, " ");
  function ids(values) { if (!Array.isArray(values) || !values.length || values.length > 200 || values.some(id => !Number.isSafeInteger(id) || id < 1) || new Set(values).size !== values.length) throw Error("请选择 1–200 条不同的事项编号"); return values; }
  function create({ db, storage, today = () => localDate() }) {
    let queue = Promise.resolve(); const mutate = operation => { const next = queue.then(operation); queue = next.catch(() => {}); return next; };
    const all = () => db.query(`SELECT ${columns} FROM meeting_actions ORDER BY id DESC`);
    const get = async id => { ids([id]); const [row] = await db.query(`SELECT ${columns} FROM meeting_actions WHERE id=?`, [id]); if (!row) throw Error("行动项不存在，请刷新列表"); return row; };
    const model = {
      async init() {
        await db.run("CREATE TABLE IF NOT EXISTS meeting_actions(id INTEGER PRIMARY KEY AUTOINCREMENT,title TEXT NOT NULL,owner TEXT NOT NULL,due_date TEXT NOT NULL,priority TEXT NOT NULL,status TEXT NOT NULL DEFAULT 'open',created_at TEXT NOT NULL)");
        const names = new Set((await db.query("PRAGMA table_info(meeting_actions)")).map(row => row.name));
        for (const [name, type] of Object.entries({ note: "TEXT NOT NULL DEFAULT ''", revision: "INTEGER NOT NULL DEFAULT 1", updated_at: "TEXT NOT NULL DEFAULT ''" })) if (!names.has(name)) await db.run(`ALTER TABLE meeting_actions ADD COLUMN ${name} ${type}`);
        return model;
      },
      async snapshot(options = {}) { await queue; return filtered(await all(), options, today()); },
      async list(options = {}) { await queue; const rows = await all(), visible = filtered(rows, options, today()), offset = options.offset ?? 0, limit = options.limit ?? 50;
        if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(limit) || limit < 1 || limit > 200) throw Error("分页参数无效，limit 需为 1–200");
        return { rows: visible.slice(offset, offset + limit), total: visible.length, nextOffset: offset + limit < visible.length ? offset + limit : null, summary: summary(rows, today()) }; },
      add: input => mutate(async () => { const row = record(input), now = new Date().toISOString(); const saved = await db.run("INSERT INTO meeting_actions(title,owner,due_date,priority,status,note,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?)", [row.title, row.owner, row.dueDate, row.priority, row.status, row.note, now, now]); return get(saved.lastInsertId); }),
      update: input => mutate(async () => { const current = await get(input.id); if (input.expectedRevision !== undefined && input.expectedRevision !== current.revision) throw Error("该事项已被其他操作修改，请重新点“编辑”后保存");
        const row = record({ title: current.title, owner: current.owner, dueDate: current.due_date, priority: current.priority, status: current.status, note: current.note, ...input });
        const changed = await db.run("UPDATE meeting_actions SET title=?,owner=?,due_date=?,priority=?,status=?,note=?,revision=revision+1,updated_at=? WHERE id=? AND revision=?", [row.title, row.owner, row.dueDate, row.priority, row.status, row.note, new Date().toISOString(), input.id, current.revision]);
        if (!changed.changes) throw Error("事项已改变，请刷新后重试"); return get(input.id); }),
      setStatus: (values, status) => mutate(async () => {
        ids(values); if (!["open", "done"].includes(status)) throw Error("事项状态无效");
        const found = await db.query(`SELECT id FROM meeting_actions WHERE id IN (${values.map(() => "?").join(",")})`, values); if (found.length !== values.length) throw Error("选中的部分事项已不存在，请刷新后重选");
        await db.run(`UPDATE meeting_actions SET status=?,revision=revision+1,updated_at=? WHERE id IN (${values.map(() => "?").join(",")})`, [status, new Date().toISOString(), ...values]);
        return { ids: values, status, count: values.length };
      }),
      remove: values => mutate(async () => {
        ids(values); const found = await db.query(`SELECT ${columns} FROM meeting_actions WHERE id IN (${values.map(() => "?").join(",")})`, values); if (found.length !== values.length) throw Error("部分事项已不存在，请刷新后重选");
        await storage.set("meeting.last-deleted", found); await db.run(`DELETE FROM meeting_actions WHERE id IN (${values.map(() => "?").join(",")})`, values); return { ids: values, count: values.length, undoAvailable: true };
      }),
      restore: () => mutate(async () => { const rows = await storage.get("meeting.last-deleted"); if (!Array.isArray(rows) || !rows.length) throw Error("当前没有可撤销的删除");
        for (let start = 0; start < rows.length; start += 80) {
          const chunk = rows.slice(start, start + 80); await db.run(`INSERT OR IGNORE INTO meeting_actions(id,title,owner,due_date,priority,status,note,revision,created_at,updated_at) VALUES ${chunk.map(() => "(?,?,?,?,?,?,?,?,?,?)").join(",")}`, chunk.flatMap(row => [row.id, row.title, row.owner, row.due_date, row.priority, row.status, row.note, row.revision + 1, row.created_at, new Date().toISOString()]));
        }
        await storage.set("meeting.last-deleted", null); return { ids: rows.map(row => row.id), count: rows.length };
      }),
      async export(options = {}) { const rows = await model.snapshot(options), format = options.format ?? "csv"; if (!["csv", "markdown"].includes(format)) throw Error("导出格式无效");
        const content = format === "csv" ? "\ufeff" + ["事项,负责人,截止日期,优先级,状态,补充说明", ...rows.map(row => [row.title, row.owner || "待指派", row.due_date || "未设期限", row.priority, row.status === "done" ? "已完成" : "进行中", row.note].map(csvCell).join(","))].join("\r\n") : ["# 会议行动清单", "", `统计日期：${today()} · 共 ${rows.length} 条`, "", ...rows.map(row => `- [${row.status === "done" ? "x" : " "}] ${markdown(row.title)} — ${markdown(row.owner || "待指派")}，${row.due_date ? "截止 " + row.due_date : "未设期限"}，${row.priority}优先级${row.note ? "\n  - " + markdown(row.note) : ""}`)].join("\n");
        return { content, count: rows.length, format };
      }
    }; return model;
  }
  return { create, record, localDate, overdue, summary, filtered };
});
