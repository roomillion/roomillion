"use strict";
const $ = id => document.getElementById(id), MODES = AudioCore.modes, AUDIO_EXTENSIONS = AudioCore.extensions;
const state = { mode: "music", models: [], file: null, maxAudioBytes: 64 * 1024 ** 2, running: false, resultMarkdown: "", run: null, sourceOffset: 0, historyOffset: 0 };
let model, ready, busy = false, refreshVersion = 0, sourceUrl = null, chunkTimer = null, pendingChunk = null, deletion = null;
const statusLabels = { running: "处理中", completed: "已完成", failed: "失败，可重试", cancelled: "已停止，草稿", interrupted: "已中断，草稿" };
function setStatus(message, error = false) { $("status").textContent = message; $("status").classList.toggle("error", error); }
let toastTimer;
function showToast(message, error = false) { $("toast").textContent = message; $("toast").classList.toggle("error", error); $("toast").hidden = false; clearTimeout(toastTimer); toastTimer = setTimeout(() => { $("toast").hidden = true; }, 4000); }
function size(bytes) { return bytes >= 1024 ** 2 ? `${(bytes / 1024 ** 2).toFixed(1)} MB` : `${Math.max(1, Math.round(bytes / 1024))} KB`; }
function controls() {
  const running = model?.running || false; state.running = running;
  for (const control of document.querySelectorAll("[data-idle]")) control.disabled = busy || running;
  $("runButton").disabled = busy || running || !state.file || !state.models.some(p => p.id === $("modelSelect").value && p.supportsAudio === true && p.ready !== false);
  $("runButton").textContent = running ? "正在处理……" : state.mode === "music" ? "开始分析" : "开始转写";
  $("stopButton").hidden = !running; $("exportButton").disabled = busy || running || !state.run?.text;
  $("clearButton").disabled = running; $("retryButton").hidden = !state.run || state.run.status === "completed" || running;
}
async function ui(operation) { if (busy) return; busy = true; controls(); try { await ready; await operation(); } catch (error) { setStatus(error.message, true); showToast(error.message, true); } finally { busy = false; controls(); } }
function applyMode(mode) {
  state.mode = mode; for (const key of ["music", "meeting"]) { const element = $(key === "music" ? "modeMusic" : "modeMeeting"); element.classList.toggle("active", key === mode); element.setAttribute("aria-pressed", String(key === mode)); }
  $("modeHint").textContent = mode === "music" ? "辨认乐器、流派、节奏与结构；听不清的内容会明确标注。" : "按说话人转写，整理讨论要点、决定与待办；负责人和期限仅依据录音。"; controls();
}
function resetPlayer() { $("audioPlayer").pause(); $("audioPlayer").removeAttribute("src"); $("audioPlayer").load(); $("audioPlayer").hidden = true; if (sourceUrl) URL.revokeObjectURL(sourceUrl); sourceUrl = null; }
async function selectSource(source) {
  if (state.file?.id !== source?.id) resetPlayer(); state.file = source || null;
  $("fileName").textContent = source?.name || "尚未选择音频"; $("fileMeta").textContent = source ? `${size(source.size)} · 已保存在本房间，重开后仍可使用` : `支持 wav、mp3、ogg、flac、m4a、webm · 本机单个上限 ${Math.floor(state.maxAudioBytes / 1024 ** 2)} MiB`;
  $("listenButton").hidden = !source; $("removeAudioButton").hidden = !source;
  await room.storage.set("audio.last-source", source?.id || null); controls();
}
function renderResult(run) {
  state.run = run; state.resultMarkdown = run?.text || ""; $("resultCard").hidden = !run; $("resultTitle").textContent = run ? MODES[run.mode].title : "分析结果";
  $("resultMeta").textContent = run ? `${run.source_name} · ${run.model || run.profile_id} · ${new Date(run.created_at).toLocaleString("zh-CN")} · ${statusLabels[run.status]}` : "";
  $("resultError").textContent = run?.error || ""; $("resultText").textContent = run?.text || (run?.status === "running" ? "正在听取音频……" : "这次没有生成正文，可重新分析。请检查模型是否确实支持音频输入。");
  $("exportButton").textContent = run && run.status !== "completed" ? "导出未完成草稿" : "导出 Markdown"; controls();
}
function button(title, operation, type = "secondary") { const b = document.createElement("button"); b.type = "button"; b.textContent = title; b.className = type; b.dataset.idle = "true"; b.onclick = () => void ui(operation); return b; }
async function refresh() {
  const version = ++refreshVersion;
  const [sources, history, received] = await Promise.all([model.listSources({ query: $("sourceSearch").value, offset: state.sourceOffset, limit: 8 }), model.listRuns({ offset: state.historyOffset, limit: 8, ...($("historyMode").value ? { mode: $("historyMode").value } : {}) }), model.receivedArtifacts()]);
  if (version !== refreshVersion) return;
  if (state.sourceOffset && !sources.rows.length) { state.sourceOffset = Math.max(0, state.sourceOffset - 8); return refresh(); }
  if (state.historyOffset && !history.rows.length) { state.historyOffset = Math.max(0, state.historyOffset - 8); return refresh(); }
  $("sourceCount").textContent = `${sources.total} 个音频`; $("historyCount").textContent = `${history.total} 条记录`; $("sourceList").replaceChildren(); $("historyList").replaceChildren();
  $("sourcePrevious").disabled = state.sourceOffset === 0; $("sourceNext").disabled = sources.nextOffset === null; $("historyPrevious").disabled = state.historyOffset === 0; $("historyNext").disabled = history.nextOffset === null;
  if (!sources.rows.length) $("sourceList").textContent = $("sourceSearch").value ? "没有找到这个音频，试试别的关键词。" : "选择一个音频开始。音频和结果保存在本房间，不必每次重新选择文件。";
  for (const source of sources.rows) {
    const row = document.createElement("article"), label = document.createElement("div"), title = document.createElement("strong"), meta = document.createElement("small"); row.className = "record"; title.textContent = source.name; meta.textContent = `${size(source.size)} · ${new Date(source.created_at).toLocaleDateString("zh-CN")}`; label.append(title, meta);
    row.append(label, button(state.file?.id === source.id ? "已选择" : "使用", async () => { await selectSource(source); await refresh(); setStatus("已选择音频，选择上方模式后开始处理"); })); $("sourceList").append(row);
  }
  if (!history.rows.length) $("historyList").textContent = "还没有分析记录。完成、失败和停止的记录都会保留，可查看或重试。";
  for (const run of history.rows) {
    const row = document.createElement("article"), label = document.createElement("div"), title = document.createElement("strong"), meta = document.createElement("small"); row.className = "record"; row.dataset.runId = run.id; title.textContent = `${MODES[run.mode].title} · ${run.source_name}`; meta.textContent = `${statusLabels[run.status]} · ${run.model} · ${new Date(run.created_at).toLocaleString("zh-CN")}`; label.append(title, meta);
    const buttons = document.createElement("div"); buttons.className = "rowActions"; buttons.append(button("查看", async () => { renderResult(await fullResult(run.id)); $("resultCard").scrollIntoView({ block: "nearest" }); }), button("删除", () => requestDeletion("run", run.id, `${MODES[run.mode].title} · ${run.source_name}`), "textButton")); row.append(label, buttons); $("historyList").append(row);
  }
  $("receivedAudio").hidden = !received.length; $("receivedSelect").replaceChildren(); for (const item of received) { const option = document.createElement("option"); option.value = item.id; option.textContent = `${item.name} · ${size(item.size)}`; $("receivedSelect").append(option); } controls();
}
async function fullResult(runId) { let value = await model.getResult({ runId, limit: 16000 }), text = value.text; while (value.nextOffset !== null) { value = await model.getResult({ runId, offset: value.nextOffset, limit: 16000 }); text += value.text; } return { ...value, text }; }
async function refreshModels() {
  try {
    const profiles = await room.ai.listModels(), old = $("modelSelect").value, pref = await room.storage.get("audio-analysis-preferences"), selection = (await room.ai.getSelection?.().catch(() => null))?.profileId;
    state.models = profiles.filter(p => p.supportsAudio === true); $("modelSelect").replaceChildren();
    for (const profile of state.models) { const option = document.createElement("option"); option.value = profile.id; option.textContent = `${profile.label || profile.model}${profile.ready === false ? "（未就绪）" : ""}`; option.disabled = profile.ready === false; $("modelSelect").append(option); }
    const available = state.models.filter(p => p.ready !== false); $("modelSelect").value = available.find(p => p.id === old)?.id || available.find(p => p.id === pref?.profileId)?.id || available.find(p => p.id === selection)?.id || available.find(p => p.isDefault)?.id || available[0]?.id || "";
    $("modelHint").textContent = available.length ? "使用工作台已配置的音频模型，无需在房间输入密钥。录音会发给所选模型。" : "尚无就绪的音频模型。请在工作台“AI 能力中心”启用支持音频输入的模型；目录外模型可勾选“支持音频输入”。试听、历史与导出仍可使用。";
  } catch (error) { state.models = []; $("modelHint").textContent = `模型列表暂不可用：${error.message}。请配置或授权后点“刷新模型”。历史与文件仍然保留。`; } controls();
}
async function pickAudio() {
  const handle = await room.files.openBinary({ extensions: AUDIO_EXTENSIONS, maxBytes: state.maxAudioBytes }); if (!handle) { setStatus("已取消选择，原音频仍然保留"); return; }
  const source = await model.importHandle({ ...handle, read: (offset, length) => room.files.readBinary(handle.token, { offset, length }), close: () => room.files.closeBinary(handle.token) });
  await selectSource(source); state.sourceOffset = 0; await refresh(); setStatus("音频已保存，可试听或开始处理");
}
async function runAnalysis(input, context = {}) {
  if (model.running) throw Error("已有音频正在处理，请等待或先停止");
  setStatus(`正在${input.mode === "music" ? "分析音乐" : "转写会议"}，可以随时停止。此前的结果仍保存在历史中。`);
  try { const saved = await model.run(input, context); renderResult(saved); setStatus("处理完成，结果已保存在历史记录中"); return saved; }
  catch (error) { const newest = (await model.listRuns({ limit: 1 })).rows[0]; if (newest && newest.source_id === input.sourceId && newest.mode === input.mode) renderResult(await fullResult(newest.id)); throw error; }
  finally { pendingChunk = null; clearTimeout(chunkTimer); chunkTimer = null; await refresh(); controls(); }
}
$("pickButton").onclick = () => void ui(pickAudio);
$("runButton").onclick = () => { if (busy || model.running || !state.file) return; void ui(() => runAnalysis({ sourceId: state.file.id, mode: state.mode, profileId: $("modelSelect").value })); };
$("retryButton").onclick = () => { if (!state.run || model.running) return; const run = state.run; void ui(() => runAnalysis({ sourceId: run.source_id, mode: run.mode, profileId: $("modelSelect").value })); };
$("stopButton").onclick = () => { void model.stop().then(() => setStatus("正在停止，已生成的文字会保存为草稿……")).catch(error => setStatus(error.message, true)); };
for (const [id, mode] of [["modeMusic", "music"], ["modeMeeting", "meeting"]]) $(id).onclick = () => { if (model.running) return; applyMode(mode); void room.storage.set("audio-analysis-preferences", { mode, profileId: $("modelSelect").value }).catch(error => setStatus(error.message, true)); };
$("modelSelect").onchange = () => { controls(); void room.storage.set("audio-analysis-preferences", { mode: state.mode, profileId: $("modelSelect").value }).catch(error => setStatus(error.message, true)); };
$("refreshModels").onclick = () => void ui(refreshModels);
$("clearButton").onclick = () => { renderResult(null); setStatus("结果已收起，仍可从历史记录查看"); };
$("exportButton").onclick = () => void ui(async () => { if (!state.run) return; const output = await model.markdown(state.run.id, state.run.status !== "completed"), saved = await room.files.exportText(output.name, output.text); setStatus(saved ? `${output.name} 已导出` : "已取消导出，结果仍然保留"); });
$("listenButton").onclick = () => void ui(async () => { if (!state.file) return; const loaded = await model.readBytes(state.file.id); resetPlayer(); sourceUrl = URL.createObjectURL(new Blob([loaded.data], { type: loaded.source.mime_type })); $("audioPlayer").src = sourceUrl; $("audioPlayer").hidden = false; setStatus("音频已载入播放器，点击播放试听；试听不调用 AI"); });
$("audioPlayer").onerror = () => setStatus("当前设备无法播放这个音频格式；仍可尝试交给支持该格式的音频模型处理。", true);
function requestDeletion(type, id, name) { deletion = { type, id }; $("deleteAudioTitle").textContent = type === "run" ? "删除这一条处理记录？" : "删除音频与处理记录？"; $("deleteAudioName").textContent = name; $("deleteAudioHelp").textContent = type === "run" ? "只删除这条结果，音频与其他记录保留。已导出的文件不受影响。" : "删除本房间保存的音频及其所有处理记录，原始文件不受影响。已导出的文件仍会保留。"; $("deleteAudioDialog").showModal(); }
$("removeAudioButton").onclick = () => { if (state.file) requestDeletion("source", state.file.id, state.file.name); };
$("cancelDeleteAudio").onclick = () => $("deleteAudioDialog").close();
$("confirmDeleteAudio").onclick = () => void ui(async () => { if (!deletion) return; const { type, id } = deletion; if (type === "run") { await model.removeRun(id); if (state.run?.id === id) renderResult(null); } else { await model.removeSource(id); if (state.file?.id === id) await selectSource(null); if (state.run?.source_id === id) renderResult(null); } deletion = null; $("deleteAudioDialog").close(); await refresh(); setStatus(type === "run" ? "这条结果已删除，原音频保留" : "音频及其处理记录已删除"); });
$("importReceived").onclick = () => void ui(async () => { await selectSource(await model.importArtifact($("receivedSelect").value)); await refresh(); setStatus("已接收管家传入的音频"); });
for (const [id, field, delta] of [["sourcePrevious", "sourceOffset", -8], ["sourceNext", "sourceOffset", 8], ["historyPrevious", "historyOffset", -8], ["historyNext", "historyOffset", 8]]) $(id).onclick = () => { state[field] = Math.max(0, state[field] + delta); void refresh().catch(error => setStatus(error.message, true)); };
$("sourceSearch").oninput = () => { state.sourceOffset = 0; void refresh().catch(error => setStatus(error.message, true)); }; $("historyMode").onchange = () => { state.historyOffset = 0; void refresh().catch(error => setStatus(error.message, true)); };
ready = (async () => {
  busy = true; controls(); const info = await room.getInfo(), limit = Number(info.limits?.aiMediaBytes); if (Number.isSafeInteger(limit) && limit > 0) state.maxAudioBytes = Math.min(state.maxAudioBytes, limit);
  model = await AudioCore.create({ db: room.db, blobs: room.blobs, ai: room.ai, maxBytes: state.maxAudioBytes,
    onChange: () => { if (model) { controls(); void refresh().catch(error => setStatus(error.message, true)); } },
    onChunk: run => { pendingChunk = run; if (!chunkTimer) chunkTimer = setTimeout(() => { chunkTimer = null; if (pendingChunk) renderResult(pendingChunk); }, 100); }
  }).init();
  const pref = await room.storage.get("audio-analysis-preferences"); applyMode(pref?.mode === "meeting" ? "meeting" : "music");
  const sourceId = await room.storage.get("audio.last-source"), sources = await model.listSources({ limit: 1 }); await selectSource((sourceId ? await model.getSource(sourceId).catch(() => null) : null) || sources.rows[0] || null);
  const history = await model.listRuns({ limit: 1 }); if (history.rows[0]) renderResult(await fullResult(history.rows[0].id)); await refreshModels(); await refresh();
  if (room.actions) {
    await room.actions.register("list-models", async () => { await refreshModels(); return { models: state.models.map(({ id, label, model, ready, isDefault }) => ({ id, label, model, ready, isDefault })), maxAudioBytes: state.maxAudioBytes }; });
    await room.actions.register("list-audio", async input => ({ ...await model.listSources(input), receivedArtifacts: await model.receivedArtifacts() }));
    await room.actions.register("import-audio", async ({ artifactId }) => { const source = await model.importArtifact(artifactId); if (!model.running) await selectSource(source); await refresh(); return source; });
    await room.actions.register("analyze", async (input, context) => { const run = await runAnalysis(input, context); return model.publish(run.id); });
    await room.actions.register("list-results", input => model.listRuns(input));
    await room.actions.register("get-result", input => model.getResult(input));
    await room.actions.register("export", ({ runId, allowIncomplete }) => model.publish(runId, allowIncomplete));
    await room.actions.register("remove-result", async ({ runId }) => { const result = await model.removeRun(runId); if (state.run?.id === runId) renderResult(null); await refresh(); return result; });
    await room.actions.register("remove-audio", async ({ sourceId }) => { const result = await model.removeSource(sourceId); if (state.file?.id === sourceId) await selectSource(null); if (state.run?.source_id === sourceId) renderResult(null); await refresh(); return result; });
  }
  room.ai.onModelsChanged?.(() => { if (!model.running) void refreshModels(); }); busy = false; controls(); document.documentElement.dataset.roomReady = "true";
})().catch(error => { document.documentElement.dataset.roomError = error.message; setStatus(`初始化失败：${error.message}。请重新打开房间重试，已有数据不会自动删除。`, true); throw error; });
ready.catch(() => {});
window.addEventListener("beforeunload", () => { resetPlayer(); clearTimeout(chunkTimer); });
