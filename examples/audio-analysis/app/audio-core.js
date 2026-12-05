(function (root, factory) {
  "use strict";
  if (typeof module === "object" && module.exports) module.exports = factory();
  else root.AudioCore = factory();
})(typeof globalThis === "object" ? globalThis : this, function () {
  "use strict";
  const extensions = ["wav", "mp3", "ogg", "flac", "m4a", "webm"];
  const modes = Object.freeze({
    music: { title: "音乐分析", maxTokens: 3000, timeoutMs: 180000, prompt: "请仔细听这段音频，用简体中文分析：乐器编制、风格与流派（说明依据）、情绪、节奏与大致速度、结构段落，最后用一句话总结。音频不是音乐或听不出时如实说明；不要编造精确时间、曲名、作者或 BPM。用清晰的 Markdown 标题组织内容。" },
    meeting: { title: "会议记录", maxTokens: 8000, timeoutMs: 300000, prompt: "请把这段录音转写成简体中文 Markdown。按说话人分段，能辨认名字时用名字，否则按音色标为说话人 A/B。保留原意，可去掉无意义重复，不增删事实。听不清处标为 [不可辨]，不要猜测。转写后整理 ## 讨论要点、## 决定事项、## 待办事项。负责人、期限只记录音频中明确提及的内容；未提及时标注待确认。如果不是会议，如实说明听到的内容。" }
  });
  function checkId(value) { if (typeof value !== "string" || !/^[a-f0-9]{32}$/.test(value)) throw Error("音频或记录编号无效，请从列表选择"); return value; }
  function mime(data) {
    const s = (a, b) => String.fromCharCode(...data.slice(a, b));
    if (s(0, 4) === "RIFF" && s(8, 12) === "WAVE") return "audio/wav";
    if (s(0, 4) === "OggS") return "audio/ogg";
    if (s(0, 4) === "fLaC") return "audio/flac";
    if (s(4, 8) === "ftyp") return "audio/mp4";
    if (data[0] === 26 && data[1] === 69 && data[2] === 223 && data[3] === 163) return "audio/webm";
    if (s(0, 3) === "ID3" || (data[0] === 255 && (data[1] & 224) === 224 && ((data[1] >> 3) & 3) !== 1)) return "audio/mpeg";
    throw Error("无法识别音频内容，请选择有效的 wav、mp3、ogg、flac、m4a 或 webm 文件");
  }
  function paging(input = {}) {
    const limit = input.limit ?? 20, offset = input.offset ?? 0;
    if (!Number.isInteger(limit) || limit < 1 || limit > 100 || !Number.isSafeInteger(offset) || offset < 0) throw Error("列表分页范围无效");
    return { limit, offset };
  }
  const errorText = error => String(error?.message || error).replace(/^Error invoking remote method '[^']+':\s*(?:Error:\s*)?/, "").slice(0, 2000);
  function create({ db, blobs, ai, maxBytes = 64 * 1024 ** 2, onChange = () => {}, onChunk = () => {}, id = () => Array.from(crypto.getRandomValues(new Uint8Array(16)), n => n.toString(16).padStart(2, "0")).join("") }) {
    let queue = Promise.resolve(), active = null;
    const serial = fn => { const result = queue.then(fn); queue = result.catch(() => {}); return result; };
    const notify = () => { try { Promise.resolve(onChange()).catch(() => {}); } catch {} };
    const validSize = size => { if (!Number.isSafeInteger(size) || size < 12) throw Error("音频文件内容无效"); if (size > maxBytes) throw Error(`音频超过 ${Math.floor(maxBytes / 1024 ** 2)} MiB，请先截取较短片段`); };
    const getSource = async sourceId => { const row = (await db.query("SELECT * FROM audio_sources WHERE id=?", [checkId(sourceId)]))[0]; if (!row) throw Error("音频不存在，可能已删除，请重新导入"); return row; };
    const getRun = async runId => { const row = (await db.query("SELECT * FROM audio_runs WHERE id=?", [checkId(runId)]))[0]; if (!row) throw Error("分析记录不存在，可能已删除"); return row; };
    const addSource = async item => {
      const name = String(item.name || "音频").slice(0, 240);
      await db.run("INSERT OR IGNORE INTO audio_sources(id,name,mime_type,size,created_at) VALUES(?,?,?,?,?)", [item.id, name, item.mimeType, item.size, new Date().toISOString()]);
      notify(); return getSource(item.id);
    };
    async function readBytes(sourceId) {
      const source = await getSource(sourceId); validSize(source.size);
      const data = new Uint8Array(source.size); let offset = 0;
      while (offset < data.length) { const part = await blobs.read(source.id, { offset, length: Math.min(256 * 1024, data.length - offset) }); const chunk = new Uint8Array(part.data); if (part.nextOffset !== offset + chunk.length || !chunk.length || part.nextOffset > data.length) throw Error("音频读取不完整，请重新导入"); data.set(chunk, offset); offset = part.nextOffset; }
      return { source, data };
    }
    const api = {
      async init() {
        await db.run("CREATE TABLE IF NOT EXISTS audio_sources(id TEXT PRIMARY KEY,name TEXT NOT NULL,mime_type TEXT NOT NULL,size INTEGER NOT NULL,created_at TEXT NOT NULL)");
        await db.run("CREATE TABLE IF NOT EXISTS audio_runs(id TEXT PRIMARY KEY,source_id TEXT NOT NULL,source_name TEXT NOT NULL,mode TEXT NOT NULL,profile_id TEXT NOT NULL,model TEXT NOT NULL DEFAULT '',status TEXT NOT NULL,text TEXT NOT NULL DEFAULT '',error TEXT NOT NULL DEFAULT '',created_at TEXT NOT NULL,finished_at TEXT NOT NULL DEFAULT '')");
        await db.run("UPDATE audio_runs SET status='interrupted',error='上次处理因房间关闭或重载而中断，可保留草稿或重新分析。' WHERE status='running'"); return api;
      },
      importHandle: handle => serial(async () => {
        let write, finished;
        try {
          validSize(handle.size); let offset = 0;
          while (offset < handle.size) {
            const part = await handle.read(offset, Math.min(256 * 1024, handle.size - offset)), data = new Uint8Array(part.data);
            if (!data.length || part.nextOffset !== offset + data.length || part.nextOffset > handle.size) throw Error("音频文件读取未完成，请重新选择");
            if (!write) write = await blobs.begin({ name: handle.name, mimeType: mime(data), metadata: { audioSource: true } });
            await blobs.write(write.token, data); offset = part.nextOffset;
          }
          finished = await blobs.finish(write.token); return await addSource(finished);
        } catch (error) { if (finished) await blobs.remove(finished.id).catch(() => {}); else if (write) await blobs.abort(write.token).catch(() => {}); throw error; }
        finally { if (handle.close) await Promise.resolve().then(() => handle.close()).catch(() => {}); }
      }),
      importArtifact: artifactId => serial(async () => {
        checkId(artifactId); const item = (await blobs.list()).find(item => item.id === artifactId && item.kind === "artifact");
        if (!item) throw Error("未找到当前房间接收的音频制品，请先让管家传入音频文件"); validSize(item.size);
        const part = await blobs.read(item.id, { offset: 0, length: Math.min(32, item.size) });
        return addSource({ ...item, mimeType: mime(new Uint8Array(part.data)) });
      }),
      async listSources(input = {}) {
        await queue; const { limit, offset } = paging(input), query = input.query || "";
        if (typeof query !== "string" || query.length > 200) throw Error("搜索词最多 200 字");
        const all = await db.query("SELECT * FROM audio_sources ORDER BY created_at DESC,rowid DESC"), matching = all.filter(row => row.name.toLocaleLowerCase().includes(query.toLocaleLowerCase()));
        return { rows: matching.slice(offset, offset + limit), total: matching.length, nextOffset: offset + limit < matching.length ? offset + limit : null, maxAudioBytes: maxBytes };
      },
      async getSource(sourceId) { await queue; return getSource(sourceId); },
      async receivedArtifacts() { const sources = await db.query("SELECT id FROM audio_sources"); return (await blobs.list({ kind: "artifact" })).filter(item => !sources.some(source => source.id === item.id) && (/^audio\//.test(item.mimeType) || extensions.includes(item.name.split(".").pop().toLowerCase()))).map(({ id, name, size }) => ({ id, name, size })); },
      async listRuns(input = {}) {
        await queue; const { limit, offset } = paging(input), params = [], where = [];
        if (input.sourceId) { where.push("source_id=?"); params.push(checkId(input.sourceId)); }
        if (input.mode) { if (!Object.prototype.hasOwnProperty.call(modes, input.mode)) throw Error("请选择音乐分析或会议转写"); where.push("mode=?"); params.push(input.mode); }
        const clause = where.length ? " WHERE " + where.join(" AND ") : "", total = (await db.query("SELECT COUNT(*) n FROM audio_runs" + clause, params))[0].n;
        const rows = await db.query("SELECT id,source_id,source_name,mode,profile_id,model,status,LENGTH(text) characters,error,created_at,finished_at FROM audio_runs" + clause + " ORDER BY created_at DESC,rowid DESC LIMIT ? OFFSET ?", [...params, limit, offset]);
        return { rows, total, nextOffset: offset + limit < total ? offset + limit : null };
      },
      async getResult(input) {
        const run = await getRun(input.runId), offset = input.offset ?? 0, limit = input.limit ?? 8000;
        if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isInteger(limit) || limit < 1 || limit > 16000) throw Error("结果读取范围无效");
        const full = run.text; return { ...run, text: full.slice(offset, offset + limit), characters: full.length, nextOffset: offset + limit < full.length ? offset + limit : null };
      },
      async markdown(runId, allowIncomplete = false) {
        const run = await getRun(runId); if (!run.text.trim()) throw Error("这条记录还没有可导出的正文");
        if (run.status !== "completed" && !allowIncomplete) throw Error("这条记录尚未完成；需要草稿时明确选择导出未完成内容");
        const title = modes[run.mode].title, line = value => String(value).replace(/[\r\n]/g, " ");
        return { run, name: `${title}${run.status === "completed" ? "" : "-未完成草稿"}.md`, text: `# ${title}${run.status === "completed" ? "" : "（未完成草稿）"}\n\n- 来源音频：${line(run.source_name)}\n- 模型：${line(run.model || run.profile_id)}\n- 生成时间：${line(run.created_at)}\n- 状态：${{ completed: "已完成", running: "处理中", failed: "失败", cancelled: "已停止", interrupted: "已中断" }[run.status]}\n\n---\n\n${run.text}` };
      },
      async publish(runId, allowIncomplete = false) { const output = await api.markdown(runId, allowIncomplete), item = await blobs.put({ name: output.name, mimeType: "text/markdown", kind: "artifact" }, output.text); return { runId, status: output.run.status, characters: output.run.text.length, artifacts: [item.id] }; },
      readBytes,
      async stop() { if (!active) return { stopped: false }; active.stopped = true; await ai.cancel(active.id); return { stopped: true }; },
      run(input, context = {}) {
        if (active) return Promise.reject(Error("已有音频正在处理，请等待或先停止"));
        const task = { id: id(), stopped: false }; active = task; notify();
        return (async () => {
          let record, text = "", checkpoint = Promise.resolve(), lastCheckpoint = 0;
          const cancelled = () => task.stopped || context.isCancelled?.();
          const timer = setInterval(() => { if (context.isCancelled?.() && !task.stopped) { task.stopped = true; void ai.cancel(task.id).catch(() => {}); } }, 150);
          try {
            if (!Object.prototype.hasOwnProperty.call(modes, input.mode)) throw Error("请选择音乐分析或会议转写");
            await queue; const source = await getSource(input.sourceId); validSize(source.size);
            const models = await ai.listModels(), profile = input.profileId ? models.find(model => model.id === input.profileId) : models.find(model => model.supportsAudio === true && model.ready !== false && model.isDefault) || models.find(model => model.supportsAudio === true && model.ready !== false);
            if (!profile || profile.supportsAudio !== true || profile.ready === false) throw Error("没有就绪的音频模型，请在工作台启用支持音频输入的模型，或重新选择");
            if (cancelled()) throw Error("已停止");
            record = { id: task.id, source_id: source.id, source_name: source.name, mode: input.mode, profile_id: profile.id, model: profile.label || profile.model || profile.id, status: "running", text: "", error: "", created_at: new Date().toISOString(), finished_at: "" };
            await db.run("INSERT INTO audio_runs(id,source_id,source_name,mode,profile_id,model,status,text,error,created_at,finished_at) VALUES(?,?,?,?,?,?,?,?,?,?,?)", Object.values(record)); notify();
            if (cancelled()) throw Error("已停止"); await context.report?.(`正在处理“${source.name}”，${modes[input.mode].title}`);
            if (cancelled()) throw Error("已停止");
            const result = await ai.generate(modes[input.mode].prompt, { profileId: profile.id, requestId: task.id, audio: [{ blobId: source.id }], maxTokens: modes[input.mode].maxTokens, timeoutMs: modes[input.mode].timeoutMs,
              onChunk: (delta, full) => { text = String(full); onChunk({ ...record, text }); if (Date.now() - lastCheckpoint > 1000) { lastCheckpoint = Date.now(); const snapshot = text; checkpoint = checkpoint.catch(() => {}).then(() => db.run("UPDATE audio_runs SET text=? WHERE id=?", [snapshot, record.id])); checkpoint.catch(() => {}); } }
            });
            await checkpoint; text = typeof result.text === "string" ? result.text : text;
            if (cancelled()) throw Error("处理已停止，已生成的草稿保存在历史中"); if (!text.trim()) throw Error("模型没有返回文字，请换一个音频模型或截取较短片段重试");
            await db.run("UPDATE audio_runs SET status='completed',text=?,model=?,finished_at=? WHERE id=?", [text, result.model || record.model, new Date().toISOString(), record.id]); return await getRun(record.id);
          } catch (error) {
            const message = cancelled() ? "已停止处理。已生成的文字仅为未完成草稿，可以重新分析。" : errorText(error);
            if (record) { await checkpoint.catch(() => {}); await db.run("UPDATE audio_runs SET status=?,text=?,error=?,finished_at=? WHERE id=?", [cancelled() ? "cancelled" : "failed", text, message, new Date().toISOString(), record.id]); }
            throw Error(message);
          } finally { clearInterval(timer); active = null; notify(); }
        })();
      },
      removeRun: runId => serial(async () => { if (active) throw Error("请先停止当前处理再删除历史"); await getRun(runId); await db.run("DELETE FROM audio_runs WHERE id=?", [runId]); notify(); return { removed: runId }; }),
      removeSource: sourceId => serial(async () => { if (active) throw Error("请先停止当前处理再删除音频"); await getSource(sourceId); await db.run("DELETE FROM audio_runs WHERE source_id=?", [sourceId]); await db.run("DELETE FROM audio_sources WHERE id=?", [sourceId]); await blobs.remove(sourceId); notify(); return { removed: sourceId }; }),
      get running() { return active !== null; }
    };
    return api;
  }
  return { create, modes, extensions, mime };
});
