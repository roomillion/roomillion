(function (root, factory) {
  "use strict";
  if (typeof module === "object" && module.exports) module.exports = factory(); else root.BenchmarkCore = factory();
})(typeof globalThis === "object" ? globalThis : this, function () {
  "use strict";
  const terminal = result => ["done", "skipped", "failed"].includes(result.status);
  const own = (value, key) => Object.prototype.hasOwnProperty.call(value, key);
  const cleanError = error => String(error?.message || error).replace(/^Error invoking remote method '[^']+':\s*(?:Error:\s*)?/, "").slice(0, 2000);
  const assertId = id => { if (!Number.isSafeInteger(id) || id < 1) throw Error("评测记录编号无效，请从历史中选择"); return id; };
  const statusLabels = { running: "运行中", completed: "已完成", stopped: "已停止", interrupted: "已中断", failed: "失败" };
  function definition(item) { return { id: item.id, title: item.title, type: item.type, custom: item.custom === true, prompt: item.prompt, focus: item.focus || "", imageKind: item.image || item.imageKind || null, assertions: item.assertions || null, rubric: item.rubric || null, revision: item.revision || "", maxTokens: item.maxTokens, format: item.format }; }
  function fingerprint(cases) { return JSON.stringify(cases.map(definition)); }
  function readDefinition(item, { section = "prompt", offset = 0, limit = 8000 } = {}) {
    if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isInteger(limit) || limit < 1 || limit > 16000) throw Error("读取范围无效");
    if (!["answer", "prompt", "rules", "checks"].includes(section)) throw Error("请选择读取answer、prompt、rules或checks");
    const text = section === "answer" ? String(item.output || "") : section === "prompt" ? String(item.prompt || "旧版本未保存原始问题") : JSON.stringify(section === "rules" ? { assertions: item.assertions || null, rubric: item.rubric || null } : item.checks || [], null, 2);
    return { caseId: item.id, title: item.title || item.id, type: item.type, imageKind: item.image || item.imageKind || null, section, output: text.slice(offset, offset + limit), characters: text.length, nextOffset: offset + limit < text.length ? offset + limit : null };
  }
  function create({ db, ai, suiteVersion, setKey, aggregate, grade, usageFor, makeImage, evaluate = (item, text) => ({ score: item.score(text), checks: [] }), onChange = () => {} }) {
    let active = null, writes = Promise.resolve();
    const serial = fn => { const result = writes.then(fn); writes = result.catch(() => {}); return result; };
    const notify = run => { try { Promise.resolve(onChange(run)).catch(() => {}); } catch {} };
    async function get(id) {
      const row = (await db.query("SELECT * FROM benchmark_runs WHERE id=?", [assertId(id)]))[0]; if (!row) throw Error("评测记录不存在或已删除");
      return { ...row, settings: JSON.parse(row.settings_json), cases: JSON.parse(row.results_json) };
    }
    const summary = row => { const { settings_json, results_json, settings, cases, ...rest } = row; return { ...rest, completedCount: cases ? cases.filter(terminal).length : undefined }; };
    async function save(config, results, status, runId, elapsed, error = "") {
      const scores = aggregate(results, config.category), usage = results.reduce((sum, result) => ({ input: sum.input + (result.usage?.input || 0), output: sum.output + (result.usage?.output || 0), total: sum.total + (result.usage?.total || 0) }), { input: 0, output: 0, total: 0 });
      const model = config.model, customSet = setKey(config.cases), tokenSource = results.some(result => result.usage?.source === "estimated") ? "estimated" : "provider";
      const settings = { category: config.category, level: config.level, suiteVersion, customSet, fingerprint: fingerprint(config.cases), customCaseCount: config.cases.filter(item => item.custom).length, temperature: 0, supportsImages: model.supportsImages === true, input: model.input || ["text"], contextWindow: model.contextWindow || null, modelMaxTokens: model.maxTokens || null };
      const stored = results.map(result => ({ ...definition(result.item), score: result.score, checks: result.checks || [], status: result.status, durationMs: result.durationMs || 0, tokens: result.usage?.total || 0, usage: result.usage || null, attempts: result.attempts || 0, previousErrors: result.previousErrors || [], note: result.note || "", output: String(result.output || "") }));
      const values = [suiteVersion, customSet, model.id, model.label || model.model || model.id, model.model || model.id, model.providerId || "", model.providerName || "自定义服务", config.category, config.level, scores.score, scores.chat, scores.vision, grade(scores.score), usage.input, usage.output, usage.total, tokenSource, elapsed, results.length, results.filter(result => result.status === "failed").length, JSON.stringify(settings), JSON.stringify(stored)];
      const fields = "suite_version,custom_set,profile_id,model_label,model_name,provider_id,provider_name,category,level,score,chat_score,vision_score,grade,input_tokens,output_tokens,total_tokens,token_source,duration_ms,case_count,error_count,settings_json,results_json".split(",");
      if (runId) await db.run(`UPDATE benchmark_runs SET ${fields.map(field => `${field}=?`).join(",")},status=?,error=?,finished_at=? WHERE id=?`, [...values, status, error, status === "running" ? "" : new Date().toISOString(), runId]);
      else { const created = await db.run(`INSERT INTO benchmark_runs(${fields.join(",")},created_at,status,error,finished_at) VALUES(${Array(values.length + 4).fill("?").join(",")})`, [...values, new Date().toISOString(), status, error, ""]); runId = created.lastInsertId; }
      notify({ id: runId, status, results, scores, completed: results.filter(terminal).length }); return get(runId);
    }
    const api = {
      async init() {
        const columns = await db.query("PRAGMA table_info(benchmark_runs)");
        for (const [name, schema] of [["status", "TEXT NOT NULL DEFAULT 'completed'"], ["error", "TEXT NOT NULL DEFAULT ''"], ["finished_at", "TEXT NOT NULL DEFAULT ''"]]) if (!columns.some(column => column.name === name)) await db.run(`ALTER TABLE benchmark_runs ADD COLUMN ${name} ${schema}`);
        if (!columns.some(column => column.name === "status")) {
          // Older versions counted unsupported image inputs as request errors.
          for (const row of await db.query("SELECT id,error_count,results_json FROM benchmark_runs")) { const cases = JSON.parse(row.results_json), failed = cases.filter(item => item.status === "failed").length; if (failed !== row.error_count) await db.run("UPDATE benchmark_runs SET error_count=? WHERE id=?", [failed, row.id]); }
        }
        await db.run("UPDATE benchmark_runs SET status='interrupted',error='房间曾关闭或重载。已完成的题目保留，可以继续未完成部分。' WHERE status='running'"); return api;
      },
      get,
      async list(input = {}) {
        await writes; const limit = input.limit ?? 20, offset = input.offset ?? 0, where = [], params = [];
        if (!Number.isInteger(limit) || limit < 1 || limit > 100 || !Number.isSafeInteger(offset) || offset < 0) throw Error("历史分页范围无效");
        for (const [key, field] of [["category", "category"], ["level", "level"], ["profileId", "profile_id"], ["status", "status"]]) if (input[key] !== undefined) { if (typeof input[key] !== "string") throw Error("历史筛选参数无效"); where.push(`${field}=?`); params.push(input[key]); }
        const clause = where.length ? " WHERE " + where.join(" AND ") : "", total = (await db.query("SELECT COUNT(*) n FROM benchmark_runs" + clause, params))[0].n;
        const rows = await db.query("SELECT id,model_label,model_name,profile_id,category,level,score,chat_score,vision_score,grade,total_tokens,token_source,duration_ms,case_count,error_count,status,error,created_at,suite_version,custom_set FROM benchmark_runs" + clause + " ORDER BY id DESC LIMIT ? OFFSET ?", [...params, limit, offset]);
        return { rows, total, nextOffset: offset + limit < total ? offset + limit : null };
      },
      async readCase({ runId, caseId, section = "answer", offset = 0, limit = 8000 }) {
        const run = await get(runId), item = run.cases.find(item => item.id === caseId); if (!item) throw Error("这条记录没有指定题目");
        return { runId, runStatus: run.status, status: item.status, score: item.score, promptPreview: String(item.prompt || "旧版本未保存原始问题").slice(0, 160), checks: (item.checks || []).map(check => ({ ...check, label: String(check.label || "").slice(0, 120), labelTruncated: String(check.label || "").length > 120 })), ...readDefinition(item, { section, offset, limit }) };
      },
      async compare(ids) {
        if (!Array.isArray(ids) || ids.length < 2 || ids.length > 4 || new Set(ids).size !== ids.length) throw Error("请选择2–4条不同的评测记录");
        const rows = await Promise.all(ids.map(get)), first = rows[0], reasons = [];
        if (rows.some(row => row.status !== "completed")) reasons.push("包含未完成的评测");
        if (rows.some(row => row.error_count > 0)) reasons.push("包含请求失败，不能把通信失败当作能力得分");
        if (rows.some(row => !row.settings.fingerprint)) reasons.push("旧记录没有完整题目快照签名");
        if (rows.some(row => row.suite_version !== first.suite_version || row.category !== first.category || row.level !== first.level || row.custom_set !== first.custom_set || row.settings.fingerprint !== first.settings.fingerprint)) reasons.push("题库、等级、类别或具体题目不同");
        const cases = [...new Set(rows.flatMap(row => row.cases.map(item => item.id)))].map(id => ({ id, title: rows.flatMap(row => row.cases).find(item => item.id === id).title, results: rows.map(row => { const item = row.cases.find(item => item.id === id); return { runId: row.id, status: item?.status || "missing", score: item?.score ?? null, tokens: item?.tokens || 0, durationMs: item?.durationMs || 0 }; }) }));
        return { comparable: !reasons.length, reasons, rows: rows.map(summary), cases, note: "分数只表示这些题目的规则通过程度，不能代表模型所有能力；相同题目也可能有波动。" };
      },
      async export(runId, format = "markdown") {
        const row = await get(runId); if (!["markdown", "json"].includes(format)) throw Error("报告格式应为markdown或json");
        const legacyWarning = row.settings.fingerprint ? "" : "旧版本记录可能只保存了原始回答的前8000字，被截断的内容无法恢复。";
        if (format === "json") return { name: `模型评测-${row.id}.json`, mimeType: "application/json", content: JSON.stringify({ format: "roomillion-benchmark-report@1", run: summary(row), settings: row.settings, legacyWarning, cases: row.cases }, null, 2) };
        const line = value => String(value ?? "").replace(/[\r\n]/g, " ");
        const content = [`# 模型评测报告`, ``, `- 记录：${row.id}`, `- 模型：${line(row.model_label)} / ${line(row.model_name)}`, `- 状态：${statusLabels[row.status]}${row.error_count ? `，${row.error_count}题请求失败` : ""}`, `- 题库：${line(row.suite_version)} · ${line(row.category)} · ${line(row.level)}`, `- 规则得分：${row.score}；聊天 ${row.chat_score ?? "未测"}，图片 ${row.vision_score ?? "未测"}`, `- 用量：${row.total_tokens} Token${row.token_source === "estimated" ? "（估算）" : ""}`, `- 时间：${row.created_at}`, ``, `分数只表示本题集的规则通过程度，不代表模型的整体能力。不完整或含请求失败的结果不能当作正式排行榜成绩。未支持图片的模型，其图片项记0分。`, legacyWarning, row.error ? `\n提示：${row.error}` : "", ...row.cases.flatMap(item => [``, `## ${line(item.title)}`, ``, `- 状态：${item.status}；规则得分：${item.score ?? "尚未评分"}；尝试 ${item.attempts || 1} 次`, ``, `### 原始问题`, ``, item.prompt, ``, `### 原始回答`, ``, item.output || "（未返回回答）", ``, `说明：${item.note || "无"}`, ...(item.checks?.length ? [``, `### 得分依据`, ``, ...item.checks.map(check => `${check.passed ? "✓" : "✗"} ${check.label}：${check.passed ? check.points : 0}/${check.points}分`)] : []), ...(item.assertions ? [``, `### 评分规则`, ``, JSON.stringify(item.assertions, null, 2)] : [])])].join("\n");
        return { name: `模型评测-${row.id}.md`, mimeType: "text/markdown", content };
      },
      remove: id => serial(async () => { if (active) throw Error("请先停止当前评测再删除历史"); await get(id); await db.run("DELETE FROM benchmark_runs WHERE id=?", [id]); notify(); return { removed: id }; }),
      async stop() { if (!active) return { stopped: false }; active.stopped = true; if (active.requestId) await ai.cancel(active.requestId); return { stopped: true }; },
      run(config, context = {}) {
        if (active) return Promise.reject(Error("已有评测正在运行，请等待或先停止"));
        const task = { stopped: false, requestId: null }; active = task;
        return (async () => {
          let results = [], runId = config.runId || null, previousDuration = 0, phase = "running", failure = "";
          const start = Date.now(), stopped = () => task.stopped || context.isCancelled?.();
          const timer = setInterval(() => { if (context.isCancelled?.() && !task.stopped) { task.stopped = true; if (task.requestId) void ai.cancel(task.requestId).catch(() => {}); } }, 150);
          try {
            if (!config.model?.id || config.model.ready === false || !["chat", "vision", "comprehensive"].includes(config.category) || !["quick", "standard", "deep"].includes(config.level) || !Array.isArray(config.cases) || !config.cases.length || config.cases.length > 100 || config.cases.some(item => typeof item.score !== "function")) throw Error("评测模型、类别、等级或题集无效");
            await writes; let old = null;
            if (runId) {
              old = await get(runId); if (old.status === "completed") throw Error("这条记录已经完成，不需要继续；如需复测请新建评测");
              if (old.profile_id !== config.model.id || old.suite_version !== suiteVersion || old.category !== config.category || old.level !== config.level || old.settings.fingerprint !== fingerprint(config.cases)) throw Error("模型或题目已改变，不能混入原记录。请保留原记录并开始新的评测");
              previousDuration = old.duration_ms;
            }
            results = config.cases.map(item => { const prior = old?.cases.find(result => result.id === item.id); return { item, status: prior && ["done", "skipped"].includes(prior.status) ? prior.status : "pending", score: prior?.score ?? null, checks: prior?.checks || [], output: prior?.output || "", note: prior?.note || "", durationMs: prior?.durationMs || 0, usage: prior?.usage || null, attempts: prior?.attempts || 0, previousErrors: prior?.previousErrors || [] }; });
            const first = await save(config, results, "running", runId, previousDuration); runId = first.id;
            for (const result of results) {
              if (stopped()) break; if (["done", "skipped"].includes(result.status)) continue;
              if (result.note && result.attempts) result.previousErrors = [...result.previousErrors, result.note].slice(-5);
              result.status = "running"; result.score = null; result.output = ""; result.attempts++; result.note = ""; task.requestId = `benchmark-${runId}-${result.item.id}-${Date.now()}`;
              await save(config, results, "running", runId, previousDuration + Date.now() - start);
              await context.report?.(`第 ${results.indexOf(result) + 1}/${results.length} 题：${result.item.title}`); if (stopped()) { result.status = "cancelled"; break; }
              const caseStart = Date.now();
              if (result.item.type === "vision" && !config.model.supportsImages) { result.status = "skipped"; result.score = 0; result.note = "模型未声明图片输入能力，本项记0分"; }
              else {
                try {
                  const images = result.item.type === "vision" ? [await makeImage(result.item)] : []; if (stopped()) { result.status = "cancelled"; break; }
                  const response = await ai.generate(result.item.prompt, { profileId: config.model.id, requestId: task.requestId, images, maxTokens: result.item.maxTokens, temperature: 0, structuredOutput: result.item.format === "json", onChunk: (delta, full) => { result.output = String(full); } });
                  result.output = String(response.text || result.output); if (stopped()) { result.status = "cancelled"; break; }
                  const evaluated = evaluate(result.item, result.output); result.score = evaluated.score; result.checks = evaluated.checks; result.status = "done"; result.usage = usageFor(response.usage, result.item.prompt, result.output, images.length > 0); result.note = `${result.item.focus || "规则评分"} · ${result.usage.total} Token${result.usage.source === "estimated" ? "（估算）" : ""}`;
                } catch (error) { result.status = stopped() ? "cancelled" : "failed"; result.score = stopped() ? null : 0; result.note = cleanError(error); result.usage = usageFor(null, result.item.prompt, result.output, result.item.type === "vision"); }
              }
              result.durationMs = Date.now() - caseStart; task.requestId = null;
              await save(config, results, "running", runId, previousDuration + Date.now() - start);
            }
            phase = stopped() ? "stopped" : "completed";
            return await save(config, results, phase, runId, previousDuration + Date.now() - start);
          } catch (error) {
            failure = cleanError(error); phase = "failed";
            if (runId && results.length) await save(config, results, "failed", runId, previousDuration + Date.now() - start, failure).catch(() => {});
            throw Error(failure);
          } finally { clearInterval(timer); active = null; notify({ id: runId, status: phase, results, error: failure }); }
        })();
      },
      get running() { return active !== null; }, summary
    };
    return api;
  }
  return { create, definition, fingerprint, readDefinition, statusLabels, own };
});
