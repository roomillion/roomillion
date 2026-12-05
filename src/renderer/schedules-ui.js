"use strict";
(() => {
  const api = window.scheduleAPI || window.workbench.schedules;
  const $ = id => document.getElementById(`schedule${id}`), root = document.getElementById("schedulesDialog");
  const status = message => { $("Status").textContent = message; };
  let meta, jobs = [], editing = null, original = null, originalAtValue = "", busy = false, visible = false;
  function setBusy(value) {
    busy = value; root.setAttribute("aria-busy", String(value));
    for (const control of root.querySelectorAll("#scheduleList button, #scheduleNew, #scheduleRefresh, #scheduleSave")) control.disabled = value;
  }
  const date = time => time == null ? "无" : new Date(time).toLocaleString();
  const labels = { running: "执行中", queued: "等待执行", confirmation: "等待确认", completed: "已完成", failed: "失败", cancelled: "已停止", uncertain: "请检查上次结果" };
  const ruleText = rule => rule.kind === "once" ? `单次 · ${date(Date.parse(rule.at))}` : rule.kind === "interval" ? `每 ${rule.minutes} 分钟` : `${rule.kind === "daily" ? "每天" : "每周 " + rule.days.map(day => "一二三四五六日"[day - 1]).join("、")} ${rule.time}（${rule.timezone}）`;
  function button(label, operation, local = false) {
    const b = document.createElement("button"); b.type = "button"; b.className = "secondaryButton"; b.textContent = label;
    b.disabled = busy;
    if (local) { b.onclick = () => { if (!busy) operation(); }; return b; }
    b.onclick = async () => { if (busy) return; setBusy(true); try { await operation(); await refresh(); } catch (error) { status(error.message); } finally { setBusy(false); } };
    return b;
  }
  function option(select, value, name) { const o = document.createElement("option"); o.value = value; o.textContent = name; select.append(o); }
  function actionFields(actionId) {
    const room = meta.rooms.find(room => room.id === $("Room").value), select = $("Action"); select.replaceChildren();
    for (const action of room?.actions || []) option(select, action.id, action.name);
    if (actionId) select.value = actionId;
    showAction();
  }
  function showAction() {
    const action = meta.rooms.find(room => room.id === $("Room").value)?.actions.find(action => action.id === $("Action").value);
    $("ActionHelp").textContent = action ? `${action.description || ""}${["destructive", "external"].includes(action.effect) ? " 此功能执行时需要在运行记录中确认。" : ""}` : "这个房间尚未开放可调用功能，可以让 AI 为房间接入 actions 接口。";
    $("Schema").textContent = action ? JSON.stringify(action.inputSchema, null, 2) : "";
  }
  function visibility() {
    $("AssistantFields").hidden = $("Type").value !== "assistant"; $("RoomFields").hidden = $("Type").value !== "room";
    $("OnceFields").hidden = $("Kind").value !== "once"; $("IntervalFields").hidden = $("Kind").value !== "interval";
    $("CalendarFields").hidden = !["daily", "weekly"].includes($("Kind").value); $("Days").hidden = $("Kind").value !== "weekly";
    $("Prompt").required = $("Type").value === "assistant"; $("At").required = $("Kind").value === "once";
    $("Minutes").required = $("Kind").value === "interval";
    $("At").disabled = $("Kind").value !== "once"; $("Minutes").disabled = $("Kind").value !== "interval";
    $("Time").disabled = !["daily", "weekly"].includes($("Kind").value);
  }
  function edit(job) {
    editing = job?.id || null; original = job ? JSON.parse(JSON.stringify(job)) : null; $("Form").reset();
    $("Title").value = job?.title || ""; $("Type").value = job?.target.type || "assistant";
    $("Kind").value = job?.rule.kind || "once"; $("Prompt").value = job?.target.prompt || "";
    $("Model").value = job?.target.profileId || "";
    $("Timezone").value = job?.rule.timezone || meta.timezone;
    const at = job?.rule.at ? new Date(job.rule.at) : new Date(Date.now() + 3600000);
    $("At").value = new Date(at.getTime() - at.getTimezoneOffset() * 60000).toISOString().slice(0, 16);
    originalAtValue = $("At").value;
    $("Minutes").value = String(job?.rule.minutes || 60); $("Time").value = job?.rule.time || "09:00";
    for (const input of $("Days").querySelectorAll("input")) input.checked = (job?.rule.days || [1, 2, 3, 4, 5]).includes(Number(input.value));
    $("Enabled").checked = job?.enabled !== false;
    if (job?.target.roomId) $("Room").value = job.target.roomId;
    actionFields(job?.target.actionId); $("Input").value = JSON.stringify(job?.target.input || {}, null, 2);
    $("Save").textContent = editing ? "保存修改" : "保存任务";
    visibility(); $("Editor").open = true; status(""); $("Title").focus();
  }
  function render() {
    const expanded = new Set([...$("List").querySelectorAll(".scheduleCard")].filter(card => card.querySelector("details")?.open).map(card => card.dataset.jobId));
    $("List").replaceChildren();
    if (!jobs.length) { const p = document.createElement("p"); p.textContent = "还没有定时任务。可以在这里添加，也可以直接告诉房间 AI 助手要在什么时间做什么。"; $("List").append(p); }
    for (const job of jobs) {
      const card = document.createElement("article"); card.className = `scheduleCard${job.enabled ? "" : " paused"}`;
      card.dataset.jobId = job.id;
      const title = document.createElement("h3"); title.textContent = job.title;
      const info = document.createElement("p"); info.textContent = `${job.active ? "执行中" : job.enabled ? "已启用" : "已暂停"} · ${ruleText(job.rule)}`;
      const next = document.createElement("p"); next.textContent = `下次执行：${job.enabled ? date(job.nextRunAt) : "暂停中"} · ${job.target.type === "assistant" ? "AI 助手" : meta.rooms.find(room => room.id === job.target.roomId)?.name || "房间已卸载"}${job.owner.startsWith("room:") ? " · 房间自行设置" : ""}`;
      const controls = document.createElement("div"); controls.className = "scheduleToolbar";
      if (!job.active || job.enabled) controls.append(button(job.enabled ? "暂停" : "启用", () => api.update(job.id, { enabled: !job.enabled })));
      if (job.active) controls.append(button("停止并暂停", () => api.cancel(job.id)));
      else controls.append(button("立即执行", () => api.runNow(job.id)), button("修改", () => edit(job), true), button("删除", () => api.remove(job.id)));
      const details = document.createElement("details"), summary = document.createElement("summary"), content = document.createElement("pre");
      details.open = expanded.has(job.id);
      summary.textContent = `执行内容与记录（最近 ${job.history.length} 次）`; content.textContent = job.target.type === "assistant" ? job.target.prompt : `${job.target.actionId}\n${JSON.stringify(job.target.input, null, 2)}`;
      details.append(summary, content);
      for (const run of job.history) {
        const row = document.createElement("div"); row.className = "scheduleHistory";
        const p = document.createElement("p"); p.textContent = `${date(run.startedAt)} · ${labels[run.status] || run.status}${run.manual ? " · 手动执行" : ""}${run.error ? "\n" + run.error : ""}`;
        row.append(p);
        if (run.reference?.sessionId) row.append(button(run.status === "confirmation" ? "查看并确认" : "查看结果", async () => {
          if (api.openResult) await api.openResult(run.reference.sessionId);
          else { root.close(); await window.openAssistantSession(run.reference.sessionId); }
        }));
        details.append(row);
      }
      card.append(title, info, next, controls, details); $("List").append(card);
      const last = job.history[0];
      if (last && ["failed", "uncertain", "confirmation"].includes(last.status)) { const note = document.createElement("p"); note.textContent = `${labels[last.status]}${last.error ? "：" + last.error : "，请展开执行记录处理"}`; card.insertBefore(note, controls); }
    }
  }
  async function refresh() { jobs = await api.list(); render(); const health = await api.health?.(); if (health?.error) status(`定时任务服务暂时无法运行：${health.error}`); }
  window.openSchedules = async () => {
    try {
      if (window.hideRoomForModal) await hideRoomForModal();
      visible = true; if (root.tagName === "DIALOG" && !root.open) root.showModal();
      $("Notice").textContent = "正在读取定时任务……";
      meta = await api.meta(); $("Notice").textContent = meta.notice;
      $("Room").replaceChildren(); for (const room of meta.rooms) option($("Room"), room.id, room.name);
      $("Model").replaceChildren(); option($("Model"), "", "工作台默认模型"); for (const profile of meta.profiles) option($("Model"), profile.id, `${profile.label || profile.model} · ${profile.model}`);
      $("Editor").open = false; visible = true;
      if (root.tagName === "DIALOG" && !root.open) root.showModal();
      status(""); await refresh();
    } catch (error) { status(error.message); }
  };
  $("New").onclick = () => edit(null); $("CancelEdit").onclick = () => { if (busy) return; editing = null; original = null; $("Editor").open = false; };
  $("Refresh").onclick = () => refresh().catch(error => status(error.message));
  $("Type").onchange = visibility; $("Kind").onchange = visibility; $("Room").onchange = () => actionFields(); $("Action").onchange = showAction;
  $("Close").onclick = () => { visible = false; if (root.tagName === "DIALOG") root.close(); api.close?.(); };
  root.addEventListener("close", () => { visible = false; if (window.restoreActiveRoomAfterDialog) void restoreActiveRoomAfterDialog(); });
  $("Form").onsubmit = async event => {
    event.preventDefault(); if (busy) return; setBusy(true);
    try {
      const kind = $("Kind").value;
      const rule = kind === "once" ? { kind, at: new Date($("At").value).toISOString() } : kind === "interval" ? { kind, minutes: Number($("Minutes").value) } : { kind, time: $("Time").value, timezone: $("Timezone").value, ...(kind === "weekly" ? { days: [...$("Days").querySelectorAll("input:checked")].map(input => Number(input.value)) } : {}) };
      if (kind === "once" && original?.rule.kind === kind && $("At").value === originalAtValue) rule.at = original.rule.at;
      // Editing a title or input must not restart an unchanged interval clock.
      if (kind === "interval" && original?.rule.kind === kind && original.rule.minutes === rule.minutes) rule.startAt = original.rule.startAt;
      const target = $("Type").value === "assistant" ? { type: "assistant", prompt: $("Prompt").value, ...($("Model").value ? { profileId: $("Model").value } : {}) } : { type: "room", roomId: $("Room").value, actionId: $("Action").value, input: JSON.parse($("Input").value) };
      const input = { title: $("Title").value, rule, target, enabled: $("Enabled").checked };
      if (editing) {
        const changes = Object.fromEntries(Object.entries(input).filter(([key, value]) => JSON.stringify(value) !== JSON.stringify(original[key])));
        await api.update(editing, changes);
      } else await api.create(input);
      $("Editor").open = false; editing = null; original = null; status("定时任务已保存"); await refresh();
    } catch (error) { status(error.message); } finally { setBusy(false); }
  };
  const launch = document.getElementById("schedulesButton"); if (launch) launch.onclick = window.openSchedules;
  api.onChange?.(() => { if (visible) void refresh().catch(error => status(error.message)); });
})();
