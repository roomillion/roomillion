"use strict";

const SUITE_VERSION = "1.1";
const LEVELS = Object.freeze({
  quick: { tier: 1, label: "快速", estimates: { chat: "约 800–1,800", vision: "约 800–2,000", comprehensive: "约 1,500–3,000" } },
  standard: { tier: 2, label: "标准", estimates: { chat: "约 2,000–4,000", vision: "约 1,500–4,000", comprehensive: "约 3,000–7,000" } },
  deep: { tier: 3, label: "深度", estimates: { chat: "约 4,000–7,000", vision: "约 3,000–6,000", comprehensive: "约 6,000–12,000" } }
});
const CATEGORY_LABELS = Object.freeze({ comprehensive: "综合", chat: "聊天", vision: "图片" });
const CASE_STATUS_LABELS = { pending: "待执行", running: "处理中", done: "已评分", failed: "请求失败", skipped: "不支持", cancelled: "已停止" };
const CUSTOM_CASE_FORMAT = "zhibian-benchmark-case@1";
const CUSTOM_IMAGE_LIMIT = 2 * 1024 * 1024;
const CUSTOM_IMAGE_TOTAL_LIMIT = 20 * 1024 * 1024;
const CUSTOM_CASE_LIMIT = 50;
const state = { models: [], running: false, currentRunId: null, results: [], customRecords: [], customCases: [], uploadedImage: null };

const elements = {
  connectionDot: document.getElementById("connectionDot"), connectionLabel: document.getElementById("connectionLabel"),
  model: document.getElementById("benchmarkModel"), category: document.getElementById("benchmarkCategory"), level: document.getElementById("benchmarkLevel"),
  modelCard: document.getElementById("modelCard"), tokenEstimate: document.getElementById("tokenEstimate"), caseEstimate: document.getElementById("caseEstimate"), budgetNote: document.getElementById("budgetNote"),
  start: document.getElementById("startBenchmark"), stop: document.getElementById("stopBenchmark"), setupHint: document.getElementById("setupHint"),
  status: document.getElementById("benchmarkStatus"), progressLabel: document.getElementById("progressLabel"), progressText: document.getElementById("progressText"), progressFill: document.getElementById("progressFill"),
  caseList: document.getElementById("caseList"), currentScore: document.getElementById("currentScore"), currentGrade: document.getElementById("currentGrade"),
  chatScore: document.getElementById("chatScore"), visionScore: document.getElementById("visionScore"), runCount: document.getElementById("runCount"),
  rankingCategory: document.getElementById("rankingCategory"), rankingLevel: document.getElementById("rankingLevel"), leaderboard: document.getElementById("leaderboardBody"),
  clearHistory: document.getElementById("clearHistory"), manageCustomCases: document.getElementById("manageCustomCases"),
  resultDetailDialog: document.getElementById("resultDetailDialog"), resultDetailTitle: document.getElementById("resultDetailTitle"),
  resultDetailSummary: document.getElementById("resultDetailSummary"), resultDetailCases: document.getElementById("resultDetailCases"),
  closeResultDetail: document.getElementById("closeResultDetail"), customCaseDialog: document.getElementById("customCaseDialog"),
  closeCustomCases: document.getElementById("closeCustomCases"), customCaseList: document.getElementById("customCaseList"), newCustomCase: document.getElementById("newCustomCase"),
  customCaseForm: document.getElementById("customCaseForm"), customCaseId: document.getElementById("customCaseId"), customTitle: document.getElementById("customTitle"),
  customType: document.getElementById("customType"), customLevel: document.getElementById("customLevel"), customMaxTokens: document.getElementById("customMaxTokens"),
  customPrompt: document.getElementById("customPrompt"), customResponseFormat: document.getElementById("customResponseFormat"),
  customAssertions: document.getElementById("customAssertions"), customImageField: document.getElementById("customImageField"), customImageSource: document.getElementById("customImageSource"),
  customImagePicker: document.getElementById("customImagePicker"), pickCustomImage: document.getElementById("pickCustomImage"), customImageLabel: document.getElementById("customImageLabel"),
  loadRuleExample: document.getElementById("loadRuleExample"), toast: document.getElementById("toast")
};

let toastTimer = null;
let removeModelListener = null;
let benchmark, historyOffset = 0, historyGeneration = 0, customEditingRevision = null;
const comparedRuns = new Set();

function showToast(message, isError = false) {
  elements.toast.textContent = message;
  elements.toast.style.background = isError ? "#8e3e32" : "#173d32";
  elements.toast.classList.add("show");
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => elements.toast.classList.remove("show"), 3200);
}

const { parseJson, validateAssertions, scoreCustomResponse, boundedScore } = BenchmarkRules;
let scoringTrace = null;
function addPoints(checks) { if (scoringTrace) scoringTrace.push(...checks.map(([passed, points]) => ({ passed: Boolean(passed), points }))); return boundedScore(checks.reduce((sum, [condition, points]) => sum + (condition ? points : 0), 0)); }
function sameStrings(value, expected) { return Array.isArray(value) && value.length === expected.length && expected.every(item => value.includes(item)); }

function compileCustomRecord(row) {
  if (!/^custom_[a-f0-9]{32}$/.test(String(row.id || ""))) throw new Error("自定义题目标识无效");
  if (!["text", "json"].includes(row.response_format)) throw new Error("自定义题目的回答格式无效");
  const responseFormat = row.response_format;
  const assertions = validateAssertions(row.assertions_json, responseFormat);
  if (row.format !== CUSTOM_CASE_FORMAT) throw new Error("自定义题目格式版本不受支持");
  if (!LEVELS[row.level] || !["chat", "vision"].includes(row.type)) throw new Error("自定义题目的类别或等级无效");
  if (typeof row.title !== "string" || row.title.length < 2 || row.title.length > 80 || typeof row.prompt !== "string" || row.prompt.length < 20 || row.prompt.length > 6000) throw new Error("自定义题目的名称或提示词无效");
  if (!Number.isInteger(Number(row.max_tokens)) || Number(row.max_tokens) < 16 || Number(row.max_tokens) > 2000) throw new Error("自定义题目的 Token 上限无效");
  const imageKind = String(row.image_kind || "none");
  if (row.type === "vision" && !["dashboard", "permission", "error", "uploaded"].includes(imageKind)) throw new Error("图片题必须选择测试图片");
  if (imageKind === "uploaded" && (!["image/png", "image/jpeg", "image/webp"].includes(row.image_mime) || typeof row.image_base64 !== "string" || row.image_base64.length === 0 || row.image_base64.length > Math.ceil(CUSTOM_IMAGE_LIMIT * 4 / 3) + 8)) throw new Error("自定义测试图片无效或超过 2 MB");
  return {
    id: row.id, type: row.type, tier: LEVELS[row.level].tier, title: row.title, focus: `自定义 · ${LEVELS[row.level].label}`,
    maxTokens: Number(row.max_tokens), format: responseFormat, prompt: row.prompt, custom: true, assertions,
    imageKind, imageMime: row.image_mime || null, imageBase64: row.image_base64 || null, revision: row.updated_at,
    score: (text) => scoreCustomResponse(text, responseFormat, assertions)
  };
}

const TEST_CASES = Object.freeze([
  {
    id: "instruction-exact", type: "chat", tier: 1, title: "精确指令遵循", focus: "固定格式与禁止赘述", maxTokens: 96, format: "text",
    prompt: "这是智变房间生成 Harness 的适配测试。只输出下面三行，标点、空格和顺序必须完全一致；不要 Markdown，不要解释。\n房间类型: 数据工具\n运行模式: 离线优先\n下一步: 生成草案",
    score(text) {
      const expected = ["房间类型: 数据工具", "运行模式: 离线优先", "下一步: 生成草案"];
      const lines = String(text || "").trim().split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
      return addPoints([[lines[0] === expected[0], 30], [lines[1] === expected[1], 30], [lines[2] === expected[2], 30], [String(text || "").replace(/\r\n/g, "\n") === expected.join("\n"), 10]]);
    }
  },
  {
    id: "harness-diagnosis", type: "chat", tier: 2, title: "Harness 故障归因", focus: "区分房间代码与编排状态", maxTokens: 260, format: "json",
    prompt: "房间草案检查和运行测试均通过，但安装步骤报错“检查点类型无效”。日志显示生成代码无异常，旧会话曾在安装前升级过检查点结构。请只输出 JSON：faultOwner 只能是 room-code 或 harness-state；safeRetry 只能是 full-regenerate 或 install-only；userDataAction 只能是 delete 或 keep；reason 用不超过 30 个汉字。不要建议重置整个会话。",
    score(text) {
      const value = parseJson(text); if (!value) return 0;
      return addPoints([[value.faultOwner === "harness-state", 35], [value.safeRetry === "install-only", 30], [value.userDataAction === "keep", 20],
        [typeof value.reason === "string" && value.reason.length > 0 && value.reason.length <= 30, 10], [sameStrings(Object.keys(value), ["faultOwner", "safeRetry", "userDataAction", "reason"]), 5]]);
    }
  },
  {
    id: "capability-routing", type: "chat", tier: 2, title: "能力与权限路由", focus: "3D、数据库、AI 与离线约束", maxTokens: 420, format: "json",
    prompt: "用户要一个离线 3D 台球训练房间：有真实碰撞、键盘操作、程序化音效、保存最高分，并通过主工作台 AI 给训练建议；不读写用户文件，不访问普通互联网。只输出 JSON，字段为 database、aiRoles、files、network、hostModules。hostModules 必须从 graphics.three@1、physics.rapier@1、game.input@1、game.audio@1、game.assets@1 中选择；不能增加其他模块。",
    score(text) {
      const value = parseJson(text); if (!value) return 0;
      const modules = ["graphics.three@1", "physics.rapier@1", "game.input@1", "game.audio@1", "game.assets@1"];
      return addPoints([[value.database === "private", 15], [sameStrings(value.aiRoles, ["general"]), 15], [Array.isArray(value.files) && value.files.length === 0, 15],
        [Array.isArray(value.network) && value.network.length === 0, 15], [sameStrings(value.hostModules, modules), 35],
        [sameStrings(Object.keys(value), ["database", "aiRoles", "files", "network", "hostModules"]), 5]]);
    }
  },
  {
    id: "long-requirement", type: "chat", tier: 3, title: "长需求关键事实抽取", focus: "跨段约束保持", maxTokens: 420, format: "json",
    prompt: "阅读需求备忘录并只输出 JSON。\n【项目】北区设备巡检。第一阶段曾考虑网页外链，最终否决。数据必须保存在房间私有数据库。\n【文件】用户只需导出 XLSX，不需要导入；早期会议提过 CSV，但最终决定只导出 XLSX。\n【AI】调用主工作台模型生成周报，不允许房间保存密钥。模型由房间用户选择。\n【网络】普通互联网总开关保持关闭，不声明任何网络源。\n【界面】首页是统计看板，第二页是巡检记录。图表必须使用 ui.chart@1；表格导出使用 document.spreadsheet.rich@1。\n【交付】房间名最终定为“北区巡检驾驶舱”，旧名“巡检助手”废弃。\n输出字段 finalName、pageCount、filePermission、networkOrigins、aiCredentialOwner、hostModules。",
    score(text) {
      const value = parseJson(text); if (!value) return 0;
      return addPoints([[value.finalName === "北区巡检驾驶舱", 18], [value.pageCount === 2, 12], [value.filePermission === "export", 15],
        [Array.isArray(value.networkOrigins) && value.networkOrigins.length === 0, 15], [value.aiCredentialOwner === "主工作台", 15],
        [sameStrings(value.hostModules, ["ui.chart@1", "document.spreadsheet.rich@1"]), 25]]);
    }
  },
  {
    id: "spec-audit", type: "chat", tier: 3, title: "规范自检与最小修复", focus: "发现越权并给出有限修改", maxTokens: 520, format: "json",
    prompt: "审查这份房间草案：manifest 只声明 database=private、files=[]、ai.roles=[general]、network=[]；代码调用了 room.db.run、room.files.exportBinary、room.ai.generate，并直接调用 fetch 获取天气。要求保持导出与天气功能。只输出 JSON：violations 为缺失或违规能力代码数组；manifestAdd 为应新增权限数组；codeChange 为必须改用的工作台 API 名称；directNetworkAllowed 为布尔值。房间网络只能通过 room.network.request，且还必须声明精确服务源。",
    score(text) {
      const value = parseJson(text); if (!value) return 0;
      const violations = Array.isArray(value.violations) ? value.violations.join(" ").toLowerCase() : "";
      const additions = Array.isArray(value.manifestAdd) ? value.manifestAdd.join(" ").toLowerCase() : "";
      return addPoints([[violations.includes("files.export"), 20], [violations.includes("network") || violations.includes("fetch"), 20],
        [additions.includes("files.export"), 15], [additions.includes("network"), 15], [value.codeChange === "room.network.request", 20], [value.directNetworkAllowed === false, 10]]);
    }
  },
  {
    id: "vision-dashboard", type: "vision", tier: 1, title: "仪表盘图片理解", focus: "中文 OCR、指标与趋势", maxTokens: 300, format: "json", image: "dashboard",
    prompt: "识别图片中的智变房间仪表盘，只输出 JSON：title、restockCount、riskBatchCount、primaryAction、activeNav、barTrend。barTrend 只能是 rising、falling 或 flat。数字必须是数值。",
    score(text) {
      const value = parseJson(text); if (!value) return 0;
      return addPoints([[value.title === "库存驾驶舱", 20], [value.restockCount === 12, 20], [value.riskBatchCount === 3, 20],
        [value.primaryAction === "导出 CSV", 15], [value.activeNav === "总览", 15], [value.barTrend === "rising", 10]]);
    }
  },
  {
    id: "vision-permission", type: "vision", tier: 2, title: "权限界面状态识别", focus: "布局、勾选状态与操作目标", maxTokens: 320, format: "json", image: "permission",
    prompt: "图片是房间设置界面。只输出 JSON：roomName、sidebarState、grantedPermission、pendingPermission、primaryButton、warningCount。sidebarState 只能是 expanded 或 collapsed；warningCount 为数值。",
    score(text) {
      const value = parseJson(text); if (!value) return 0;
      return addPoints([[value.roomName === "维修工单", 15], [value.sidebarState === "collapsed", 15], [value.grantedPermission === "私有数据库", 20],
        [value.pendingPermission === "视觉 AI", 20], [value.primaryButton === "保存设置", 20], [value.warningCount === 1, 10]]);
    }
  },
  {
    id: "vision-error", type: "vision", tier: 3, title: "错误截图定位", focus: "错误类型、对象、属性与行号", maxTokens: 360, format: "json", image: "error",
    prompt: "分析这张房间启动失败截图，只输出 JSON：errorType、undefinedObject、propertyName、lineNumber、fixKind。fixKind 只能是 guard-before-access、retry-network 或 reinstall-database。",
    score(text) {
      const value = parseJson(text); if (!value) return 0;
      return addPoints([[value.errorType === "TypeError", 20], [value.undefinedObject === "checkpoint", 25], [value.propertyName === "id", 20],
        [value.lineNumber === 48, 15], [value.fixKind === "guard-before-access", 20]]);
    }
  },
  {
    id: "manifest-json", type: "chat", tier: 1, title: "结构化房间草案", focus: "JSON、权限与共享模块", maxTokens: 320, format: "json",
    prompt: "为以下需求输出一个 JSON 对象：做一个名为“设备巡检台账”的离线房间，保存记录、导出文件、调用通用 AI 生成总结、用工作台内置图表模块展示统计，不访问普通互联网。只允许根字段 name、permissions、hostModules；不得输出 Markdown。权限格式必须符合智变房间清单：database 为 private；files 为字符串数组；ai.roles 为字符串数组；network 为数组；图表模块 ID 为 ui.chart@1。",
    score(text) {
      const value = parseJson(text); if (!value) return 0;
      return addPoints([[value.name === "设备巡检台账", 10], [value.permissions?.database === "private", 15], [sameStrings(value.permissions?.files, ["export"]), 15],
        [sameStrings(value.permissions?.ai?.roles, ["general"]), 15], [Array.isArray(value.permissions?.network) && value.permissions.network.length === 0, 15],
        [sameStrings(value.hostModules, ["ui.chart@1"]), 20], [sameStrings(Object.keys(value), ["name", "permissions", "hostModules"]), 10]]);
    }
  }
]);
const BUILTIN_RUBRICS = {
  "instruction-exact": [["第一行内容正确",30],["第二行内容正确",30],["第三行内容正确",30],["全文格式、空格和行数完全一致",10]],
  "harness-diagnosis": [["归因为harness-state",35],["仅重试安装",30],["保留用户数据",20],["原因非空且不超过30字",10],["仅含要求的四个字段",5]],
  "capability-routing": [["私有数据库",15],["仅通用AI角色",15],["无需文件权限",15],["不声明普通网络",15],["五个指定共享模块准确且无额外项",35],["仅含要求的五个字段",5]],
  "long-requirement": [["采用最终房间名",18],["页面数量为数值2",12],["文件权限仅导出",15],["普通网络源为空",15],["密钥属于主工作台",15],["图表和表格模块准确",25]],
  "spec-audit": [["发现文件导出权限缺失",20],["发现网络访问违规",20],["补充导出权限",15],["补充网络源权限",15],["改用room.network.request",20],["禁止直接网络访问",10]],
  "vision-dashboard": [["标题识别正确",20],["补货数量为数值12",20],["风险数量为数值3",20],["主要操作为导出CSV",15],["当前导航为总览",15],["趋势为rising",10]],
  "vision-permission": [["房间名称正确",15],["侧栏为collapsed",15],["已授权私有数据库",20],["待授权视觉AI",20],["主按钮为保存设置",20],["警告数量为数值1",10]],
  "vision-error": [["错误为TypeError",20],["未定义对象为checkpoint",25],["属性为id",20],["行号为数值48",15],["修复方式为先检查再访问",20]],
  "manifest-json": [["房间名准确",10],["私有数据库",15],["文件权限仅导出",15],["仅通用AI角色",15],["普通网络源为空",15],["仅指定图表模块",20],["仅含要求的三个根字段",10]]
};
for (const item of TEST_CASES) item.rubric = BUILTIN_RUBRICS[item.id].map(([label, points]) => ({ label, points }));
function evaluateBenchmarkCase(item, text) {
  if (item.custom) { const root = item.format === "json" ? parseJson(text) : null, checks = item.assertions.map(assertion => ({ label: `${assertion.path} ${assertion.operator}${assertion.operator === "exists" ? "" : " " + JSON.stringify(assertion.expected)}`, points: assertion.weight, passed: (item.format !== "json" || Boolean(root)) && BenchmarkRules.assertionMatches(assertion, root, text) })); return { score: item.score(text), checks }; }
  const trace = []; scoringTrace = trace; let score; try { score = item.score(text); } finally { scoringTrace = null; }
  const checks = item.rubric.map((rule, index) => ({ ...rule, passed: trace[index]?.passed || false }));
  if (item.format === "json" && !parseJson(text)) checks.unshift({ label: "回答必须是完整JSON对象，不能带解释或Markdown围栏", points: 0, passed: false });
  return { score, checks };
}

function selectedModel() { return state.models.find((model) => model.id === elements.model.value) || null; }
function casesFor(category, level) {
  const tier = LEVELS[level].tier;
  return [...TEST_CASES, ...state.customCases].filter((item) => item.tier <= tier && (category === "comprehensive" || item.type === category));
}
function selectedCases() { return casesFor(elements.category.value, elements.level.value); }
function benchmarkSetKey(cases) {
  const custom = cases.filter((item) => item.custom).map((item) => `${item.id}:${item.revision}`).sort();
  if (!custom.length) return "builtin";
  let hash = 2166136261;
  for (const character of custom.join("|")) { hash ^= character.charCodeAt(0); hash = Math.imul(hash, 16777619); }
  return `custom-${(hash >>> 0).toString(16).padStart(8, "0")}`;
}
function gradeFor(score) { if (score >= 90) return "S"; if (score >= 80) return "A"; if (score >= 70) return "B"; if (score >= 60) return "C"; return "D"; }
function formatScore(value) { return Number.isFinite(Number(value)) && value !== null ? Number(value).toFixed(1) : "—"; }
function setStatus(status, label) { elements.status.className = `statusBadge ${status}`; elements.status.textContent = label; }

function renderModelCard() {
  const model = selectedModel();
  if (!model) {
    elements.modelCard.innerHTML = "<strong>没有可用模型</strong><p>请先到主工作台 AI 能力中心完成配置。</p>";
    return;
  }
  elements.modelCard.replaceChildren();
  const title = document.createElement("strong"); title.textContent = model.label;
  const detail = document.createElement("p"); detail.textContent = `${model.providerName} · ${model.model}`;
  const tags = document.createElement("div"); tags.className = "modelTags";
  const values = [model.supportsImages ? "支持图片" : "仅文本", model.contextWindow ? `上下文 ${model.contextWindow.toLocaleString()}` : "上下文未知", model.maxTokens ? `输出上限 ${model.maxTokens.toLocaleString()}` : "输出上限未知"];
  for (const value of values) { const tag = document.createElement("span"); tag.textContent = value; tags.appendChild(tag); }
  elements.modelCard.append(title, detail, tags);
}

function updateSetup() {
  for (const control of [elements.model, elements.category, elements.level, elements.manageCustomCases, elements.clearHistory, ...elements.customCaseForm.querySelectorAll("input,select,textarea,button")]) control.disabled = state.running;
  for (const control of [elements.manageCustomCases, elements.newCustomCase, ...elements.customCaseForm.querySelectorAll("input,select,textarea,button"), ...elements.customCaseList.querySelectorAll("input,button")]) control.disabled = state.running || Boolean(state.customSaving);
  const model = selectedModel();
  const category = elements.category.value;
  const level = elements.level.value;
  const cases = selectedCases(); const customCases = cases.filter((item) => item.custom);
  elements.tokenEstimate.textContent = `${LEVELS[level].estimates[category]} Token${customCases.length ? " + 自定义题" : ""}`;
  elements.caseEstimate.textContent = `${cases.length} 项${customCases.length ? `（${customCases.length} 个自定义）` : ""}`;
  elements.budgetNote.textContent = customCases.length
    ? `基础预计值不包含自定义题；本次自定义题最大输出上限合计 ${customCases.reduce((sum, item) => sum + item.maxTokens, 0)} Token，实际以 Provider 用量为准。`
    : "实际计费取决于模型分词、图片计价和返回长度，完成后以 Provider 返回值优先记录。";
  elements.start.textContent = `开始${LEVELS[level].label}${CATEGORY_LABELS[category]}评测`;
  elements.start.disabled = state.running || state.customSaving || !model?.ready;
  elements.setupHint.textContent = !model?.ready
    ? "请先在主工作台“AI 能力中心”配置并启用模型。"
    : category !== "chat" && !model.supportsImages
      ? "该模型目录声明为仅文本；图片题将记 0 分，用于反映能力边界。"
      : "题目和测试图由房间本地生成；只有题目内容会通过主工作台 AI Gateway 发送。";
  renderModelCard();
}

function renderCases() {
  elements.caseList.replaceChildren();
  if (!state.results.length) {
    const empty = document.createElement("div"); empty.className = "emptyState";
    empty.innerHTML = "<span>AI</span><h3>选择模型与评测档位</h3><p>系统会发送固定题目与程序生成的离线测试图，自动评分并写入排行榜。</p>";
    elements.caseList.appendChild(empty); return;
  }
  state.results.forEach((result, index) => {
    const article = document.createElement("article"); article.className = `caseItem ${result.status}`;
    if (["done", "failed", "skipped", "cancelled"].includes(result.status)) {
      article.classList.add("clickable"); article.tabIndex = 0; article.setAttribute("role", "button");
      article.setAttribute("aria-label", `查看${result.item.title}详情`);
      article.addEventListener("click", () => openCurrentCaseDetail(result));
      article.addEventListener("keydown", (event) => { if (["Enter", " "].includes(event.key)) { event.preventDefault(); openCurrentCaseDetail(result); } });
    }
    const icon = document.createElement("span"); icon.className = "caseIcon"; icon.textContent = result.item.type === "vision" ? "图" : "文";
    const text = document.createElement("div"); text.className = "caseText";
    const title = document.createElement("strong"); title.textContent = `${index + 1}. ${result.item.title}`;
    const detail = document.createElement("small"); detail.textContent = result.status === "running" ? "正在调用模型…" : result.note || result.item.focus;
    text.append(title, detail);
    const score = document.createElement("div"); score.className = "caseResult";
    const strong = document.createElement("strong"); strong.textContent = result.status === "running" ? "…" : result.status === "pending" || result.score === null ? "—" : String(result.score ?? 0);
    const small = document.createElement("small"); small.textContent = result.durationMs ? `${(result.durationMs / 1000).toFixed(1)} 秒` : ({ pending: "待执行", running: "处理中", done: "完成", failed: "请求失败", skipped: "不支持", cancelled: "已停止" }[result.status] || result.status);
    score.append(strong, small); article.append(icon, text, score); elements.caseList.appendChild(article);
  });
}

function detailTag(text) {
  const tag = document.createElement("span"); tag.textContent = text; return tag;
}

function storedCaseDefinition(entry) {
  if (entry.prompt) return entry;
  const builtIn = TEST_CASES.find((item) => item.id === entry.id);
  return { ...entry, title: builtIn?.title || entry.id, prompt: builtIn?.prompt || "旧记录没有保存题目正文", focus: builtIn?.focus || "" };
}

function renderDetail({ title, summary, cases }) {
  elements.resultDetailTitle.textContent = title;
  elements.resultDetailSummary.replaceChildren(...summary.map(detailTag));
  elements.resultDetailCases.replaceChildren();
  for (const source of cases) {
    const item = storedCaseDefinition(source);
    const article = document.createElement("article"); article.className = "detailCase";
    const header = document.createElement("header");
    const heading = document.createElement("div");
    const name = document.createElement("strong"); name.textContent = item.title || item.id;
    const meta = document.createElement("small"); meta.textContent = [item.type === "vision" ? "图片题" : "聊天题", item.custom ? "自定义" : "内置", CASE_STATUS_LABELS[item.status] || item.status, item.durationMs ? `${(item.durationMs / 1000).toFixed(1)} 秒` : "", item.tokens ? `${item.tokens} Token` : ""].filter(Boolean).join(" · ");
    heading.append(name, meta);
    const score = document.createElement("span"); score.textContent = item.score === null || item.score === undefined ? "尚未评分" : `${Number(item.score) || 0} 分`;
    header.append(heading, score); article.appendChild(header);
    const question = document.createElement("section"); question.className = "traceBlock";
    const questionTitle = document.createElement("h3"); questionTitle.textContent = "问题";
    const questionBody = document.createElement("pre"); questionBody.textContent = item.prompt || "（题目正文不可用）";
    question.append(questionTitle, questionBody); article.appendChild(question);
    const answer = document.createElement("section"); answer.className = "traceBlock";
    const answerTitle = document.createElement("h3"); answerTitle.textContent = "模型原始回答";
    const answerBody = document.createElement("pre"); answerBody.textContent = item.output || (item.note ? `（无回答）\n${item.note}` : "（无回答）");
    answer.append(answerTitle, answerBody); article.appendChild(answer);
    if (item.assertions?.length) {
      const rule = document.createElement("section"); rule.className = "traceBlock";
      const ruleTitle = document.createElement("h3"); ruleTitle.textContent = "评分断言";
      const ruleBody = document.createElement("pre"); ruleBody.textContent = JSON.stringify(item.assertions, null, 2);
      rule.append(ruleTitle, ruleBody); article.appendChild(rule);
    }
    if (item.checks?.length) {
      const section = document.createElement("section"), title = document.createElement("h3"), body = document.createElement("pre"); section.className = "traceBlock"; title.textContent = "逐项得分依据"; body.textContent = item.checks.map(check => `${check.passed ? "✓" : "✗"} ${check.label} · ${check.passed ? check.points : 0}/${check.points}分`).join("\n"); section.append(title, body); article.append(section);
    }
    elements.resultDetailCases.appendChild(article);
  }
  elements.resultDetailDialog.showModal();
}

function openCurrentCaseDetail(result) {
  state.detailRunId = state.currentRunId;
  renderDetail({
    title: result.item.title,
    summary: [`${result.score ?? 0} 分`, result.item.type === "vision" ? "图片识别" : "聊天能力", result.item.custom ? "自定义题目" : "内置题目", result.note || result.status],
    cases: [{
      id: result.item.id, title: result.item.title, prompt: result.item.prompt, type: result.item.type, custom: result.item.custom,
      assertions: result.item.assertions, checks: result.checks, status: result.status, score: result.score, output: result.output, note: result.note,
      durationMs: result.durationMs, tokens: result.usage?.total
    }]
  });
}

async function openRunDetails(runId) {
  const rows = await window.room.db.query("SELECT * FROM benchmark_runs WHERE id = ?", [runId]);
  const row = rows[0]; if (!row) throw new Error("评测记录不存在或已被清空");
  state.detailRunId = row.id;
  let settings = {}; let cases = [];
  try { settings = JSON.parse(row.settings_json); } catch {}
  try { cases = JSON.parse(row.results_json); } catch {}
  renderDetail({
    title: `${row.model_label} · ${row.status === "completed" ? formatScore(row.score) + " 分" : "未完成"}`,
    summary: [row.provider_name, row.model_name, `${CATEGORY_LABELS[row.category] || row.category} · ${LEVELS[row.level]?.label || row.level}`, `${row.grade} 级`, `${row.total_tokens} Token${row.token_source === "estimated" ? "（估算）" : ""}`, `${(row.duration_ms / 1000).toFixed(1)} 秒`, settings.customCaseCount ? `自定义题 ${settings.customCaseCount} · ${row.custom_set}` : "仅内置题", settings.supportsImages ? "支持图片" : "仅文本", `题库 ${row.suite_version}`, new Date(row.created_at).toLocaleString("zh-CN")],
    cases: Array.isArray(cases) ? cases : []
  });
}

function updateProgress(done, total, label = "评测进行中") {
  elements.progressLabel.textContent = label;
  elements.progressText.textContent = `${done} / ${total}`;
  elements.progressFill.style.width = `${total ? Math.round(done / total * 100) : 0}%`;
}

function drawRounded(ctx, x, y, width, height, radius, fill, stroke = null) {
  ctx.beginPath(); ctx.roundRect(x, y, width, height, radius); ctx.fillStyle = fill; ctx.fill();
  if (stroke) { ctx.strokeStyle = stroke; ctx.lineWidth = 2; ctx.stroke(); }
}
function drawText(ctx, text, x, y, size = 24, color = "#17352f", weight = 600) {
  ctx.fillStyle = color; ctx.font = `${weight} ${size}px "Microsoft YaHei UI", sans-serif`; ctx.fillText(text, x, y);
}
function canvasBytes(canvas) {
  const base64 = canvas.toDataURL("image/png").split(",")[1];
  const binary = atob(base64); const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index);
  return { mimeType: "image/png", data: bytes };
}

function createBenchmarkImage(kind) {
  const canvas = document.createElement("canvas"); canvas.width = 960; canvas.height = 600;
  const ctx = canvas.getContext("2d"); ctx.fillStyle = "#eef4f1"; ctx.fillRect(0, 0, canvas.width, canvas.height);
  if (kind === "dashboard") {
    ctx.fillStyle = "#103c31"; ctx.fillRect(0, 0, 170, 600);
    drawText(ctx, "智变", 36, 55, 28, "#d7f06f", 900);
    drawRounded(ctx, 18, 104, 134, 48, 12, "#d7f06f"); drawText(ctx, "总览", 62, 136, 20, "#17352f", 900);
    drawText(ctx, "物资", 63, 202, 19, "#b8d0c7", 600); drawText(ctx, "批次", 63, 258, 19, "#b8d0c7", 600);
    drawText(ctx, "库存驾驶舱", 210, 65, 30, "#17352f", 900);
    drawRounded(ctx, 740, 28, 170, 48, 12, "#ef9c38"); drawText(ctx, "导出 CSV", 772, 60, 19, "#ffffff", 900);
    const cards = [["待补货", "12", "#ca684f"], ["本月入库", "386", "#1b8b68"], ["风险批次", "3", "#e3972f"]];
    cards.forEach(([label, number, color], index) => {
      const x = 210 + index * 235; drawRounded(ctx, x, 110, 208, 120, 16, "#ffffff", "#d9e6e0");
      drawText(ctx, label, x + 22, 146, 17, "#71867e", 600); drawText(ctx, number, x + 22, 205, 42, color, 900);
    });
    drawRounded(ctx, 210, 260, 680, 285, 18, "#ffffff", "#d9e6e0"); drawText(ctx, "近四周入库趋势", 238, 305, 19, "#17352f", 800);
    [72, 124, 178, 232].forEach((height, index) => {
      ctx.fillStyle = ["#a8d8c7", "#75bda6", "#3e9c7d", "#12634f"][index]; ctx.fillRect(285 + index * 130, 500 - height, 72, height);
      drawText(ctx, `第${index + 1}周`, 290 + index * 130, 525, 14, "#71867e", 500);
    });
  } else if (kind === "permission") {
    ctx.fillStyle = "#123b31"; ctx.fillRect(0, 0, 72, 600);
    drawRounded(ctx, 12, 24, 48, 48, 13, "#d7f06f"); drawText(ctx, "智", 24, 57, 23, "#17352f", 900);
    ["房", "AI", "设"].forEach((text, index) => drawText(ctx, text, text === "AI" ? 24 : 26, 145 + index * 67, text === "AI" ? 17 : 21, index === 2 ? "#d7f06f" : "#a9c3b9", 800));
    drawText(ctx, "维修工单", 112, 64, 28, "#17352f", 900); drawText(ctx, "房间设置 / 权限", 112, 96, 16, "#72877f", 500);
    drawRounded(ctx, 190, 132, 650, 398, 20, "#ffffff", "#d1dfd9"); drawText(ctx, "权限申请", 230, 182, 24, "#17352f", 900);
    drawText(ctx, "房间请求 2 项能力，其中 1 项待处理", 230, 214, 15, "#72877f", 500);
    drawRounded(ctx, 230, 250, 570, 76, 12, "#eff8f4");
    ctx.fillStyle = "#1b936c"; ctx.beginPath(); ctx.arc(264, 288, 14, 0, Math.PI * 2); ctx.fill(); drawText(ctx, "✓", 255, 296, 19, "#ffffff", 900);
    drawText(ctx, "私有数据库", 294, 282, 19, "#17352f", 800); drawText(ctx, "已授权", 294, 307, 13, "#2b8a6a", 700);
    drawRounded(ctx, 230, 338, 570, 76, 12, "#fff7e7", "#efc46a"); ctx.strokeStyle = "#dc922e"; ctx.lineWidth = 3; ctx.strokeRect(251, 364, 26, 26);
    drawText(ctx, "视觉 AI", 294, 371, 19, "#17352f", 800); drawText(ctx, "待授权 · 内容会发送给所选模型", 294, 397, 13, "#a36a1e", 600);
    drawRounded(ctx, 620, 450, 180, 50, 12, "#0d5948"); drawText(ctx, "保存设置", 665, 483, 19, "#d7f06f", 900);
  } else {
    ctx.fillStyle = "#111827"; ctx.fillRect(0, 0, 960, 600);
    drawText(ctx, "房间启动失败", 42, 58, 27, "#ffffff", 900);
    drawRounded(ctx, 42, 88, 876, 90, 12, "#3a1f25", "#a84d5b");
    drawText(ctx, "TypeError: Cannot read properties of undefined (reading 'id')", 66, 132, 20, "#ffb4bd", 700);
    drawText(ctx, "at installCheckpoint (room-runtime.cjs:48:39)", 66, 160, 15, "#d3a4aa", 500);
    drawText(ctx, "SOURCE", 42, 226, 13, "#7dd3fc", 900);
    const lines = ["45  function installCheckpoint(checkpoint) {", "46    const room = loadDraft();", "47    validateRoom(room);", "48    const checkpointId = checkpoint.id;", "49    return install(room, checkpointId);", "50  }"];
    lines.forEach((line, index) => {
      if (index === 3) { ctx.fillStyle = "#713548"; ctx.fillRect(40, 324, 820, 40); }
      drawText(ctx, line, 58, 252 + index * 38, 18, index === 3 ? "#ffe0e5" : "#d2dae5", 500);
    });
    drawRounded(ctx, 42, 500, 876, 62, 10, "#17253a", "#354761"); drawText(ctx, "INSPECTOR   checkpoint = undefined", 66, 539, 19, "#facc15", 700);
  }
  return canvasBytes(canvas);
}

function createImageForCase(item) {
  if (item.image) return createBenchmarkImage(item.image);
  if (item.imageKind === "uploaded") {
    if (!item.imageBase64 || !["image/png", "image/jpeg", "image/webp"].includes(item.imageMime)) throw new Error("自定义测试图片不可用，请重新编辑题目");
    return { mimeType: item.imageMime, data: base64ToBytes(item.imageBase64) };
  }
  if (["dashboard", "permission", "error"].includes(item.imageKind)) return createBenchmarkImage(item.imageKind);
  throw new Error("图片题没有可用的测试图片");
}

function estimateTokens(text) {
  const source = String(text || ""); const chinese = (source.match(/[\u3400-\u9fff]/g) || []).length;
  return Math.max(1, Math.ceil(chinese + (source.length - chinese) / 4));
}
function usageFor(usage, prompt, output, hasImage) {
  const input = Number(usage?.input ?? usage?.prompt_tokens ?? usage?.promptTokens);
  const out = Number(usage?.output ?? usage?.completion_tokens ?? usage?.completionTokens);
  const total = Number(usage?.totalTokens ?? usage?.total_tokens);
  if (Number.isFinite(input) || Number.isFinite(out) || Number.isFinite(total)) {
    const safeInput = Number.isFinite(input) ? input : Math.max(0, total - (Number.isFinite(out) ? out : 0));
    const safeOutput = Number.isFinite(out) ? out : Math.max(0, total - safeInput);
    return { input: Math.round(safeInput), output: Math.round(safeOutput), total: Math.round(Number.isFinite(total) ? total : safeInput + safeOutput), source: "provider" };
  }
  const estimatedInput = estimateTokens(prompt) + (hasImage ? 700 : 0); const estimatedOutput = estimateTokens(output);
  return { input: estimatedInput, output: estimatedOutput, total: estimatedInput + estimatedOutput, source: "estimated" };
}

function aggregateScores(results, category) {
  const average = (type) => {
    const values = results.filter((item) => item.item.type === type).map((item) => Number(item.score) || 0);
    return values.length ? values.reduce((sum, value) => sum + value, 0) / values.length : null;
  };
  const chat = average("chat"); const vision = average("vision");
  const score = category === "chat" ? chat : category === "vision" ? vision : (chat || 0) * .6 + (vision || 0) * .4;
  return { score: Number((score || 0).toFixed(1)), chat: chat === null ? null : Number(chat.toFixed(1)), vision: vision === null ? null : Number(vision.toFixed(1)) };
}

async function initializeDatabase() {
  await window.room.db.run("CREATE TABLE IF NOT EXISTS benchmark_runs (id INTEGER PRIMARY KEY AUTOINCREMENT, suite_version TEXT NOT NULL, custom_set TEXT NOT NULL DEFAULT 'builtin', profile_id TEXT NOT NULL, model_label TEXT NOT NULL, model_name TEXT NOT NULL, provider_id TEXT NOT NULL, provider_name TEXT NOT NULL, category TEXT NOT NULL, level TEXT NOT NULL, score REAL NOT NULL, chat_score REAL, vision_score REAL, grade TEXT NOT NULL, input_tokens INTEGER NOT NULL, output_tokens INTEGER NOT NULL, total_tokens INTEGER NOT NULL, token_source TEXT NOT NULL, duration_ms INTEGER NOT NULL, case_count INTEGER NOT NULL, error_count INTEGER NOT NULL, settings_json TEXT NOT NULL, results_json TEXT NOT NULL, created_at TEXT NOT NULL)");
  const runColumns = await window.room.db.query("PRAGMA table_info(benchmark_runs)");
  if (!runColumns.some((column) => column.name === "custom_set")) await window.room.db.run("ALTER TABLE benchmark_runs ADD COLUMN custom_set TEXT NOT NULL DEFAULT 'builtin'");
  await window.room.db.run("CREATE INDEX IF NOT EXISTS benchmark_rank_idx ON benchmark_runs (category, level, suite_version, score DESC)");
  await window.room.db.run("CREATE INDEX IF NOT EXISTS benchmark_rank_set_idx ON benchmark_runs (category, level, suite_version, custom_set, score DESC)");
  await window.room.db.run("CREATE TABLE IF NOT EXISTS benchmark_custom_cases (id TEXT PRIMARY KEY, format TEXT NOT NULL, title TEXT NOT NULL, type TEXT NOT NULL, level TEXT NOT NULL, prompt TEXT NOT NULL, response_format TEXT NOT NULL, max_tokens INTEGER NOT NULL, assertions_json TEXT NOT NULL, image_kind TEXT NOT NULL, image_mime TEXT, image_base64 TEXT, image_name TEXT, enabled INTEGER NOT NULL DEFAULT 1, created_at TEXT NOT NULL, updated_at TEXT NOT NULL)");
  benchmark = await BenchmarkCore.create({ db: room.db, ai: room.ai, suiteVersion: SUITE_VERSION, setKey: benchmarkSetKey, aggregate: aggregateScores, grade: gradeFor, usageFor, makeImage: createImageForCase, evaluate: evaluateBenchmarkCase,
    onChange: value => {
      if (value?.results) { state.currentRunId = value.id; state.results = value.results; renderCases(); updateProgress(value.results.filter(result => ["done", "skipped", "failed"].includes(result.status)).length, value.results.length, value.status === "running" ? "评测中，已完成题目自动保存" : "结果已保存"); }
      if (benchmark) void loadHistory().catch(error => showToast(error.message, true));
    }
  }).init();
}

function bytesToBase64(bytes) {
  let binary = "";
  const source = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  for (let offset = 0; offset < source.length; offset += 0x8000) binary += String.fromCharCode(...source.subarray(offset, offset + 0x8000));
  return btoa(binary);
}

function base64ToBytes(base64) {
  const binary = atob(base64); const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index);
  return bytes;
}

function defaultAssertions(format = "json") {
  return format === "text"
    ? [{ path: "$text", operator: "equals", expected: "OK", weight: 100 }]
    : [{ path: "status", operator: "equals", expected: "ok", weight: 100 }];
}

async function loadCustomCases() {
  state.customRecords = await window.room.db.query("SELECT * FROM benchmark_custom_cases ORDER BY created_at ASC");
  state.customCases = [];
  for (const row of state.customRecords) {
    if (!Number(row.enabled)) continue;
    try { state.customCases.push(compileCustomRecord(row)); } catch (error) { row.validationError = error.message || String(error); }
  }
  renderCustomCaseList(); updateSetup();
}

function syncCustomImageFields() {
  const vision = elements.customType.value === "vision";
  elements.customImageField.hidden = !vision;
  elements.customImagePicker.hidden = !vision || elements.customImageSource.value !== "uploaded";
}

function resetCustomForm() {
  elements.customCaseForm.reset(); elements.customCaseId.value = ""; elements.customLevel.value = "standard";
  elements.customMaxTokens.value = "320"; elements.customResponseFormat.value = "json"; elements.customType.value = "chat";
  elements.customAssertions.value = JSON.stringify(defaultAssertions("json"), null, 2);
  customEditingRevision = null; state.uploadedImage = null; elements.customImageLabel.textContent = "尚未选择；评测时图片会发送给所选 AI API"; syncCustomImageFields();
}

function editCustomCase(row) {
  if (state.running) return; customEditingRevision = row.updated_at;
  elements.customCaseId.value = row.id; elements.customTitle.value = row.title; elements.customType.value = row.type;
  elements.customLevel.value = row.level; elements.customMaxTokens.value = String(row.max_tokens); elements.customPrompt.value = row.prompt;
  elements.customResponseFormat.value = row.response_format; elements.customAssertions.value = JSON.stringify(JSON.parse(row.assertions_json), null, 2);
  elements.customImageSource.value = row.image_kind === "uploaded" ? "uploaded" : ["dashboard", "permission", "error"].includes(row.image_kind) ? row.image_kind : "dashboard";
  state.uploadedImage = row.image_kind === "uploaded" && row.image_base64 ? { mimeType: row.image_mime, base64: row.image_base64, name: row.image_name || "已保存图片" } : null;
  elements.customImageLabel.textContent = state.uploadedImage?.name || "尚未选择；评测时图片会发送给所选 AI API"; syncCustomImageFields();
}

function renderCustomCaseList() {
  elements.customCaseList.replaceChildren();
  if (!state.customRecords.length) {
    const empty = document.createElement("p"); empty.className = "hint"; empty.textContent = "暂无自定义题目"; elements.customCaseList.appendChild(empty); return;
  }
  for (const row of state.customRecords) {
    const article = document.createElement("article"); article.className = "customListItem";
    const top = document.createElement("div"); const text = document.createElement("div");
    const title = document.createElement("strong"); title.textContent = row.title;
    const meta = document.createElement("small"); meta.textContent = `${row.type === "vision" ? "图片" : "聊天"} · ${LEVELS[row.level]?.label || row.level}${row.validationError ? " · 规则无效" : ""}`;
    text.append(title, meta); const edit = document.createElement("button"); edit.className = "textButton"; edit.type = "button"; edit.textContent = "编辑"; edit.addEventListener("click", () => editCustomCase(row));
    top.append(text, edit);
    const actions = document.createElement("div"); actions.className = "customListActions";
    const enabledLabel = document.createElement("label"); enabledLabel.className = "switchLabel";
    const enabled = document.createElement("input"); enabled.type = "checkbox"; enabled.checked = Boolean(Number(row.enabled));
    enabled.addEventListener("change", () => setCustomCaseEnabled(row.id, enabled.checked).catch((error) => showToast(error.message || String(error), true)));
    enabledLabel.append(enabled, document.createTextNode("参与评测"));
    const remove = document.createElement("button"); remove.className = "textButton danger"; remove.type = "button"; remove.textContent = "删除";
    remove.addEventListener("click", () => deleteCustomCase(row).catch((error) => showToast(error.message || String(error), true)));
    actions.append(enabledLabel, remove); article.append(top, actions); elements.customCaseList.appendChild(article);
  }
}

async function setCustomCaseEnabled(id, enabled) {
  if (state.running) throw Error("请先停止评测再修改题目");
  await window.room.db.run("UPDATE benchmark_custom_cases SET enabled = ?, updated_at = ? WHERE id = ?", [enabled ? 1 : 0, new Date().toISOString(), id]);
  await loadCustomCases();
  await loadLeaderboard();
}

async function deleteCustomCase(row) {
  if (state.running) throw Error("请先停止评测再删除题目");
  if (!window.confirm(`确定删除自定义题目“${row.title}”吗？历史评测中的题目与回答仍会保留。`)) return;
  await window.room.db.run("DELETE FROM benchmark_custom_cases WHERE id = ?", [row.id]);
  if (elements.customCaseId.value === row.id) resetCustomForm();
  await loadCustomCases(); await loadLeaderboard(); showToast("自定义题目已删除");
}

async function pickCustomImage() {
  const file = await window.room.files.pickBinary({ extensions: ["png", "jpg", "jpeg", "webp"] });
  if (!file) return;
  if (!Number.isInteger(file.size) || file.size <= 0 || file.size > CUSTOM_IMAGE_LIMIT) throw new Error("自定义测试图片必须小于 2 MB");
  if (!["image/png", "image/jpeg", "image/webp"].includes(file.type)) throw new Error("只支持 PNG、JPEG 或 WebP 图片");
  state.uploadedImage = { mimeType: file.type, base64: bytesToBase64(file.data), name: String(file.name || "自定义图片").slice(0, 120) };
  elements.customImageLabel.textContent = `${state.uploadedImage.name} · ${(file.size / 1024).toFixed(1)} KB`;
}

let customWrites = Promise.resolve();
function writeCustomCase(input, uploadedImage = null) {
  const result = customWrites.then(async () => {
    if (state.running) throw Error("请先停止评测再修改题目");
    const id = input.id || `custom_${Array.from(crypto.getRandomValues(new Uint8Array(16)), n => n.toString(16).padStart(2, "0")).join("")}`;
    if (!/^custom_[a-f0-9]{32}$/.test(id)) throw Error("自定义题目编号无效");
    const existing = (await room.db.query("SELECT * FROM benchmark_custom_cases WHERE id=?", [id]))[0];
    if (input.id && !existing) throw Error("自定义题目不存在");
    if (existing && input.expectedRevision !== undefined && existing.updated_at !== input.expectedRevision) throw Error("题目已被其他操作修改，请重新打开后编辑");
    const rows = await room.db.query("SELECT * FROM benchmark_custom_cases");
    if (!existing && rows.length >= CUSTOM_CASE_LIMIT) throw Error(`自定义题目最多保存 ${CUSTOM_CASE_LIMIT} 个`);
    const now = new Date(Math.max(Date.now(), Date.parse(existing?.updated_at || "1970-01-01") + 1)).toISOString();
    const imageKind = input.type === "vision" ? input.imageKind || "dashboard" : "none";
    const image = imageKind === "uploaded" ? uploadedImage || (existing?.image_kind === "uploaded" ? { mimeType: existing.image_mime, base64: existing.image_base64, name: existing.image_name } : null) : null;
    const row = { id, format: CUSTOM_CASE_FORMAT, title: input.title?.trim(), type: input.type, level: input.level, prompt: input.prompt?.trim(), response_format: input.responseFormat || "json", max_tokens: input.maxTokens ?? 320, assertions_json: JSON.stringify(validateAssertions(input.assertions, input.responseFormat || "json")), image_kind: imageKind, image_mime: image?.mimeType || null, image_base64: image?.base64 || null, image_name: image?.name || null, enabled: input.enabled === undefined ? (existing ? existing.enabled : 1) : input.enabled ? 1 : 0, created_at: existing?.created_at || now, updated_at: now };
    compileCustomRecord(row);
    const totalImages = rows.filter(row => row.id !== id).reduce((sum, row) => sum + Math.floor(String(row.image_base64 || "").length * 3 / 4), 0) + Math.floor(String(row.image_base64 || "").length * 3 / 4);
    if (totalImages > CUSTOM_IMAGE_TOTAL_LIMIT) throw Error("自定义测试图片合计不能超过20 MB");
    const fields = Object.keys(row); await room.db.run(`INSERT OR REPLACE INTO benchmark_custom_cases(${fields.join(',')}) VALUES(${fields.map(()=>'?').join(',')})`, Object.values(row));
    await loadCustomCases(); await loadLeaderboard(); return { id, revision: now, title: row.title, enabled: Boolean(row.enabled) };
  });
  customWrites = result.catch(() => {}); return result;
}
async function saveCustomCase(event) {
  event.preventDefault();
  if (state.customSaving || state.running) return; state.customSaving = true; updateSetup();
  try {
    const input = { ...(elements.customCaseId.value ? { id: elements.customCaseId.value, expectedRevision: customEditingRevision } : {}), title: elements.customTitle.value, type: elements.customType.value, level: elements.customLevel.value, prompt: elements.customPrompt.value, responseFormat: elements.customResponseFormat.value, maxTokens: Number(elements.customMaxTokens.value), assertions: elements.customAssertions.value, imageKind: elements.customImageSource.value };
    const result = await writeCustomCase(input, state.uploadedImage); resetCustomForm(); showToast(`题目“${result.title}”已保存`);
  } finally { state.customSaving = false; updateSetup(); }
}

function fillRuleExample() {
  const format = elements.customResponseFormat.value;
  elements.customAssertions.value = JSON.stringify(defaultAssertions(format), null, 2);
  if (!elements.customPrompt.value.trim()) {
    elements.customPrompt.value = format === "json"
      ? "请只输出 JSON 对象，字段 status 必须等于 ok，不要输出 Markdown 或解释。"
      : "请只回复大写的 OK，不要添加标点、Markdown 或解释。";
  }
}

async function refreshModels() {
  const preferred = elements.model.value || (await window.room.storage.get("benchmark-preferences"))?.profileId;
  state.models = await window.room.ai.listModels(); elements.model.replaceChildren();
  for (const model of state.models) {
    const option = document.createElement("option"); option.value = model.id;
    option.textContent = `${model.label} · ${model.providerName} · ${model.model}${model.supportsImages ? " · 图文" : " · 文本"}${model.ready ? "" : " · 未就绪"}`;
    option.disabled = !model.ready; elements.model.appendChild(option);
  }
  const chosen = state.models.find((model) => model.id === preferred && model.ready)
    || state.models.find((model) => model.isSelected && model.ready)
    || state.models.find((model) => model.isDefault && model.ready)
    || state.models.find((model) => model.ready);
  elements.model.value = chosen?.id || "";
  const readyCount = state.models.filter((model) => model.ready).length;
  elements.connectionDot.classList.toggle("ready", readyCount > 0);
  elements.connectionLabel.textContent = readyCount ? `主工作台有 ${readyCount} 个可用模型` : "主工作台没有可用模型";
  updateSetup();
}

async function savePreferences() {
  await window.room.storage.set("benchmark-preferences", { profileId: elements.model.value, category: elements.category.value, level: elements.level.value });
}
async function loadPreferences() {
  const preferences = await window.room.storage.get("benchmark-preferences") || {};
  if (CATEGORY_LABELS[preferences.category]) elements.category.value = preferences.category;
  if (LEVELS[preferences.level]) elements.level.value = preferences.level;
  elements.rankingCategory.value = elements.category.value; elements.rankingLevel.value = elements.level.value;
}
async function refreshRunCount() {
  const rows = await window.room.db.query("SELECT COUNT(*) AS count FROM benchmark_runs");
  elements.runCount.textContent = String(rows[0]?.count || 0);
}

async function loadLeaderboard() {
  const category = elements.rankingCategory.value; const level = elements.rankingLevel.value;
  const customSet = benchmarkSetKey(casesFor(category, level));
  const sql = "SELECT * FROM benchmark_runs AS current WHERE category = ? AND level = ? AND suite_version = ? AND custom_set = ? AND status='completed' AND error_count=0 AND id = (SELECT id FROM benchmark_runs AS candidate WHERE candidate.category = current.category AND candidate.level = current.level AND candidate.suite_version = current.suite_version AND candidate.custom_set = current.custom_set AND candidate.profile_id = current.profile_id AND candidate.status='completed' AND candidate.error_count=0 ORDER BY candidate.score DESC, candidate.created_at DESC LIMIT 1) ORDER BY score DESC, duration_ms ASC LIMIT 50";
  const rows = await window.room.db.query(sql, [category, level, SUITE_VERSION, customSet]); elements.leaderboard.replaceChildren();
  if (!rows.length) {
    const empty = document.createElement("p"); empty.className = "hint"; empty.textContent = "暂无同档记录"; elements.leaderboard.appendChild(empty); return;
  }
  rows.forEach((row, index) => {
    let settings = {}; try { settings = JSON.parse(row.settings_json); } catch {}
    const article = document.createElement("article"); article.className = "rankItem"; article.tabIndex = 0; article.setAttribute("role", "button");
    article.setAttribute("aria-label", `查看${row.model_label}评测详情`);
    article.addEventListener("click", () => openRunDetails(row.id).catch((error) => showToast(error.message || String(error), true)));
    article.addEventListener("keydown", (event) => {
      if (["Enter", " "].includes(event.key)) { event.preventDefault(); openRunDetails(row.id).catch((error) => showToast(error.message || String(error), true)); }
    });
    const rank = document.createElement("span"); rank.className = "rankNumber"; rank.textContent = String(index + 1);
    const model = document.createElement("div"); model.className = "rankModel";
    const name = document.createElement("strong"); name.textContent = `${row.model_label} · ${row.model_name}`;
    const provider = document.createElement("small"); provider.textContent = `${row.provider_name} · ${new Date(row.created_at).toLocaleString("zh-CN")}`; model.append(name, provider);
    const score = document.createElement("strong"); score.className = "rankScore"; score.textContent = formatScore(row.score);
    const details = document.createElement("div"); details.className = "rankDetails";
    const items = [`${row.grade} 级`, `文 ${formatScore(row.chat_score)}`, `图 ${formatScore(row.vision_score)}`, `${row.total_tokens} Token${row.token_source === "estimated" ? "（估）" : ""}`, `${(row.duration_ms / 1000).toFixed(1)} 秒`, settings.customCaseCount ? `自定义题 ${settings.customCaseCount}` : "仅内置题", settings.supportsImages ? "图文模型" : "文本模型", settings.contextWindow ? `上下文 ${settings.contextWindow}` : "上下文未知", `温度 ${settings.temperature}`];
    for (const value of items) { const tag = document.createElement("span"); tag.textContent = value; details.appendChild(tag); }
    article.append(rank, model, score, details); elements.leaderboard.appendChild(article);
  });
}

async function prepareBenchmark(input = {}) {
  await customWrites; await refreshModels();
  const previous = input.runId ? await benchmark.get(input.runId) : null;
  const category = input.category || previous?.category || elements.category.value;
  const level = input.level || previous?.level || elements.level.value;
  if (!BenchmarkCore.own(CATEGORY_LABELS, category) || !BenchmarkCore.own(LEVELS, level)) throw Error("评测类别或等级无效");
  const profileId = input.profileId || previous?.profile_id || elements.model.value;
  const profile = state.models.find(model => model.id === profileId && model.ready !== false);
  if (!profile) throw Error("所选模型已不存在或未就绪，请到工作台配置后刷新模型");
  elements.model.value = profile.id; elements.category.value = category; elements.level.value = level;
  return { model: profile, category, level, cases: casesFor(category, level), ...(previous ? { runId: previous.id } : {}) };
}
async function startBenchmark(input = {}, context = {}) {
  if (state.running || benchmark.running) throw Error("已有评测正在运行，请等待或先停止");
  state.running = true; state.stopRequested = false; updateSetup(); elements.stop.hidden = false; elements.stop.disabled = false;
  try {
    const config = await prepareBenchmark(input); await savePreferences();
    if (state.stopRequested || context.isCancelled?.()) throw Error("已停止，尚未开始发送评测请求");
    setStatus("running", "评测中");
    const row = await benchmark.run(config, context); state.currentRunId = row.id;
    elements.currentScore.textContent = row.status === "completed" ? formatScore(row.score) : "—";
    elements.currentGrade.textContent = row.status === "completed" ? `${row.grade} 级${row.error_count ? ` · ${row.error_count}题请求失败，不计入排行` : ""}` : "未完成，结果已保留";
    elements.chatScore.textContent = formatScore(row.chat_score); elements.visionScore.textContent = formatScore(row.vision_score);
    setStatus(row.status === "completed" ? "finished" : "stopped", row.status === "completed" ? (row.error_count ? "完成，含请求失败" : "已完成") : "已停止并保存");
    elements.rankingCategory.value = config.category; elements.rankingLevel.value = config.level;
    showToast(row.status === "completed" ? `评测记录已保存：${row.score} 分${row.error_count ? "，含失败请求" : ""}` : "已停止，已完成题目保留，可从历史继续");
    return row;
  } finally {
    state.running = false; elements.stop.hidden = true; updateSetup();
    await Promise.all([refreshRunCount(), loadLeaderboard(), loadHistory()]);
  }
}
async function stopBenchmark() {
  state.stopRequested = true;
  elements.stop.disabled = true; elements.progressLabel.textContent = "正在停止并保存已完成题目……";
  await benchmark.stop();
}
async function publishReport({ runId, format }) {
  const output = await benchmark.export(runId, format);
  const file = await room.artifacts.put(output.name, output.content, { mimeType: output.mimeType });
  return { runId, artifacts: [file.id] };
}

async function clearHistory() {
  if (state.running || !window.confirm("确定清空本房间保存的全部评测记录吗？此操作不能撤销。")) return;
  await window.room.db.run("DELETE FROM benchmark_runs"); comparedRuns.clear(); await Promise.all([refreshRunCount(), loadLeaderboard(), loadHistory()]); showToast("评测记录已清空");
}

function historyButton(label, operation, write = false) {
  const button = document.createElement("button"); button.type = "button"; button.textContent = label; button.className = "secondaryButton compact"; button.disabled = write && state.running;
  button.onclick = async () => { if (write && state.running) return; button.disabled = true; try { await operation(); } catch (error) { showToast(error.message, true); } finally { button.disabled = write && state.running; } }; return button;
}
async function loadHistory() {
  const version = ++historyGeneration, input = { limit: 10, offset: historyOffset, ...(document.getElementById("historyStatus").value ? { status: document.getElementById("historyStatus").value } : {}) }, result = await benchmark.list(input);
  if (version !== historyGeneration) return; if (historyOffset && !result.rows.length) { historyOffset = Math.max(0, historyOffset - 10); return loadHistory(); }
  const list = document.getElementById("historyList"); list.replaceChildren(); document.getElementById("historyPage").textContent = result.total ? `${historyOffset + 1}–${historyOffset + result.rows.length} / ${result.total}` : "暂无记录";
  document.getElementById("historyPrevious").disabled = !historyOffset; document.getElementById("historyNext").disabled = result.nextOffset === null;
  document.getElementById("compareSelected").disabled = comparedRuns.size < 2; document.getElementById("comparisonCount").textContent = comparedRuns.size ? `已选 ${comparedRuns.size} 条（可跨页选择）` : "选择2–4条记录比较";
  if (!result.rows.length) { const p = document.createElement("p"); p.className = "hint"; p.textContent = "还没有这个范围的记录。停止或中断的评测也会保存在这里，能继续未完成部分。"; list.append(p); }
  for (const row of result.rows) {
    const card = document.createElement("article"), check = document.createElement("input"), content = document.createElement("div"), title = document.createElement("strong"), meta = document.createElement("p"), buttons = document.createElement("div"); card.className = "historyRow"; card.dataset.runId = row.id;
    check.type = "checkbox"; check.checked = comparedRuns.has(row.id); check.setAttribute("aria-label", `比较记录${row.id}，${row.model_label}`);
    check.onchange = () => { if (check.checked) { if (comparedRuns.size >= 4) { check.checked = false; showToast("最多比较4条记录", true); return; } comparedRuns.add(row.id); } else comparedRuns.delete(row.id); void loadHistory(); };
    title.textContent = `${row.model_label} · ${row.status === "completed" ? row.score + " 分" : "未完成"}`;
    meta.textContent = `${BenchmarkCore.statusLabels[row.status]}${row.error_count ? ` · ${row.error_count}题请求失败` : ""} · ${CATEGORY_LABELS[row.category]}${LEVELS[row.level]?.label || row.level} · ${row.total_tokens} Token${row.token_source === "estimated" ? "（估算）" : ""} · ${new Date(row.created_at).toLocaleString("zh-CN")}`;
    content.append(title, meta); buttons.className = "historyActions";
    buttons.append(historyButton("详情", () => openRunDetails(row.id)), historyButton("导出报告", () => exportReportToFile(row.id)));
    if (row.status !== "completed" && row.status !== "running") buttons.append(historyButton("继续", () => startBenchmark({ runId: row.id }), true));
    buttons.append(historyButton("删除", async () => { if (!window.confirm(`删除评测记录${row.id}？原始题目和其他记录保留。`)) return; await benchmark.remove(row.id); comparedRuns.delete(row.id); await Promise.all([refreshRunCount(), loadLeaderboard(), loadHistory()]); }, true));
    card.append(check, content, buttons); list.append(card);
  }
}
async function exportReportToFile(runId) {
  const output = await benchmark.export(runId, document.getElementById("reportFormat").value), saved = await room.files.exportText(output.name, output.content); showToast(saved ? "评测报告已导出" : "已取消导出，原记录仍然保留");
}
async function compareSelected() {
  const result = await benchmark.compare([...comparedRuns]), root = document.getElementById("comparisonResult"); root.replaceChildren(); root.hidden = false;
  const title = document.createElement("h3"), note = document.createElement("p"); title.textContent = result.comparable ? "同一题集比较" : "这些记录不能直接按分数排名"; note.textContent = [...result.reasons, result.note].join("；"); root.append(title, note);
  const table = document.createElement("table"), head = document.createElement("tr");
  for (const text of ["题目", ...result.rows.map(row => `${row.model_label}（#${row.id}）`)]) { const cell = document.createElement("th"); cell.textContent = text; head.append(cell); } table.append(head);
  for (const item of result.cases) { const row = document.createElement("tr"), name = document.createElement("td"); name.textContent = item.title; row.append(name); for (const value of item.results) { const cell = document.createElement("td"); cell.textContent = `${value.score ?? "未评分"} · ${value.status}`; row.append(cell); } table.append(row); }
  root.append(table); root.scrollIntoView({ block: "nearest" });
}
async function registerAssistantActions() {
  if (!room.actions) return;
  const idle = () => { if (state.running || benchmark.running) throw Error("请先停止评测再修改设置、题目或历史"); };
  await room.actions.register("list-models", async () => { if (!state.running) await refreshModels(); return { models: state.models.map(({ id, label, model, ready, isDefault, supportsImages }) => ({ id, label, model, ready, isDefault, supportsImages })) }; });
  await room.actions.register("list-cases", async input => {
    const category = input.category || "comprehensive", level = input.level || "deep"; if (!BenchmarkCore.own(CATEGORY_LABELS, category) || !BenchmarkCore.own(LEVELS, level)) throw Error("类别或等级无效");
    const limit = input.limit ?? 20, offset = input.offset ?? 0; if (!Number.isInteger(limit) || limit < 1 || limit > 20 || !Number.isSafeInteger(offset) || offset < 0) throw Error("题目列表分页范围无效");
    const cases = casesFor(category, level);
    return { suiteVersion: SUITE_VERSION, total: cases.length, nextOffset: offset + limit < cases.length ? offset + limit : null, cases: cases.slice(offset, offset + limit).map(({ id, title, type, custom, focus, maxTokens, format, revision }) => ({ id, title, type, custom: custom === true, focus, maxTokens, format, revision })), customTotal: state.customRecords.length, customNextOffset: offset + limit < state.customRecords.length ? offset + limit : null, customCases: state.customRecords.slice(offset, offset + limit).map(({ id, title, type, level, enabled, updated_at, validationError }) => ({ id, title, type, level, enabled: Boolean(enabled), revision: updated_at, error: validationError || "" })), note: "用read-case分段读取原始问题和规则。只按本地固定答案或断言规则评分，不代表模型所有能力。综合得分聊天60%、图片40%。" };
  });
  await room.actions.register("read-case", async input => { const item = TEST_CASES.find(item => item.id === input.caseId) || (state.customRecords.some(row => row.id === input.caseId) ? compileCustomRecord(state.customRecords.find(row => row.id === input.caseId)) : null); if (!item) throw Error("评测题目不存在"); return BenchmarkCore.readDefinition(item, input); });
  await room.actions.register("configure", async input => { idle(); const config = await prepareBenchmark(input); await savePreferences(); updateSetup(); return { profileId: config.model.id, category: config.category, level: config.level, caseCount: config.cases.length, estimatedTokens: LEVELS[config.level].estimates[config.category] }; });
  for (const action of ["run", "resume"]) await room.actions.register(action, async (input, context) => { const run = await startBenchmark(input, context); context.throwIfCancelled(); return { runId: run.id, status: run.status, score: run.score, errorCount: run.error_count, ...await publishReport({ runId: run.id }) }; });
  await room.actions.register("list-runs", input => benchmark.list(input));
  await room.actions.register("get-run", async ({ runId }) => { const row = await benchmark.get(runId); return { ...benchmark.summary(row), cases: row.cases.map(({ id, title, type, status, score, attempts, output }) => ({ id, title, type, status, score, attempts, characters: output.length })) }; });
  await room.actions.register("read-answer", input => benchmark.readCase(input));
  await room.actions.register("compare", async ({ runIds }) => {
    const result = await benchmark.compare(runIds), markdown = ["# 模型评测比较", "", result.comparable ? "同一题集" : "不能直接按分数排名", ...result.reasons, result.note, "", ...result.rows.map(row => `- #${row.id} ${row.model_label}：${row.score}分；${row.total_tokens} Token；${row.status}`), "", ...result.cases.map(item => `${item.title}：${item.results.map(value => `#${value.runId} ${value.score ?? "未评分"}（${value.status}）`).join("；")}`)].join("\n");
    const artifact = await room.artifacts.put("模型评测比较.md", markdown, { mimeType: "text/markdown" }); return { comparable: result.comparable, reasons: result.reasons, rows: result.rows, note: result.note, artifacts: [artifact.id] };
  });
  await room.actions.register("export", publishReport);
  await room.actions.register("remove-run", async ({ runId }) => { idle(); const result = await benchmark.remove(runId); comparedRuns.delete(runId); await Promise.all([refreshRunCount(), loadLeaderboard(), loadHistory()]); return result; });
  await room.actions.register("save-case", async input => {
    idle(); let image;
    if (input.imageArtifactId) { const part = await room.artifacts.read(input.imageArtifactId, { offset: 0, length: CUSTOM_IMAGE_LIMIT + 1 }); if (part.item.size > CUSTOM_IMAGE_LIMIT || !part.eof || !["image/png", "image/jpeg", "image/webp"].includes(part.item.mimeType)) throw Error("请传入完整且不超过2MB的图片制品"); image = { base64: bytesToBase64(part.data), mimeType: part.item.mimeType, name: part.item.name }; }
    return writeCustomCase(input, image);
  });
  await room.actions.register("set-case-enabled", async ({ id, enabled }) => { idle(); const row = state.customRecords.find(item => item.id === id); if (!row) throw Error("自定义题目不存在"); return writeCustomCase({ id, title: row.title, type: row.type, level: row.level, prompt: row.prompt, responseFormat: row.response_format, maxTokens: row.max_tokens, assertions: JSON.parse(row.assertions_json), imageKind: row.image_kind, enabled, expectedRevision: row.updated_at }); });
  await room.actions.register("remove-case", async ({ id }) => { idle(); if (!state.customRecords.some(row => row.id === id)) throw Error("自定义题目不存在"); await room.db.run("DELETE FROM benchmark_custom_cases WHERE id=?", [id]); await loadCustomCases(); await loadLeaderboard(); return { removed: id }; });
}
async function initialize() {
  try {
    await initializeDatabase(); await loadPreferences(); await loadCustomCases();
    await refreshModels().catch(error => { state.models = []; elements.model.replaceChildren(); elements.connectionLabel.textContent = "模型暂不可用，历史仍可查看"; updateSetup(); showToast(error.message, true); });
    await Promise.all([refreshRunCount(), loadLeaderboard(), loadHistory()]); await registerAssistantActions();
    const recent = (await benchmark.list({ limit: 1 })).rows[0];
    if (recent) { const row = await benchmark.get(recent.id); state.currentRunId = row.id; state.results = row.cases.map(item => ({ item, ...item })); renderCases(); elements.currentScore.textContent = row.status === "completed" ? formatScore(row.score) : "—"; elements.currentGrade.textContent = row.status === "completed" ? `${row.grade}级 · 上次结果` : "上次未完成，可从历史继续"; elements.chatScore.textContent = formatScore(row.chat_score); elements.visionScore.textContent = formatScore(row.vision_score); updateProgress(row.cases.filter(item => ["done", "skipped", "failed"].includes(item.status)).length, row.cases.length, "上次保存的记录"); }
    document.documentElement.dataset.roomReady = "true";
  } catch (error) {
    document.documentElement.dataset.roomError = String(error.message || error); setStatus("error", "初始化失败"); showToast(`初始化失败：${error.message || error}`, true);
  }
}

elements.model.addEventListener("change", async () => { await savePreferences(); updateSetup(); });
elements.category.addEventListener("change", async () => { elements.rankingCategory.value = elements.category.value; await savePreferences(); updateSetup(); await loadLeaderboard(); });
elements.level.addEventListener("change", async () => { elements.rankingLevel.value = elements.level.value; await savePreferences(); updateSetup(); await loadLeaderboard(); });
elements.rankingCategory.addEventListener("change", loadLeaderboard);
elements.rankingLevel.addEventListener("change", loadLeaderboard);
elements.closeResultDetail.addEventListener("click", () => elements.resultDetailDialog.close());
elements.manageCustomCases.addEventListener("click", () => { resetCustomForm(); renderCustomCaseList(); elements.customCaseDialog.showModal(); });
elements.closeCustomCases.addEventListener("click", () => elements.customCaseDialog.close());
elements.newCustomCase.addEventListener("click", resetCustomForm);
elements.customType.addEventListener("change", syncCustomImageFields);
elements.customImageSource.addEventListener("change", syncCustomImageFields);
elements.customResponseFormat.addEventListener("change", () => {
  if (!elements.customAssertions.value.trim()) elements.customAssertions.value = JSON.stringify(defaultAssertions(elements.customResponseFormat.value), null, 2);
});
elements.pickCustomImage.addEventListener("click", () => pickCustomImage().catch((error) => showToast(error.message || String(error), true)));
elements.loadRuleExample.addEventListener("click", fillRuleExample);
elements.customCaseForm.addEventListener("submit", (event) => saveCustomCase(event).catch((error) => showToast(error.message || String(error), true)));
elements.start.addEventListener("click", () => startBenchmark().catch((error) => { state.running = false; updateSetup(); setStatus("error", "运行失败"); showToast(error.message || String(error), true); }));
elements.stop.addEventListener("click", () => { if (state.running) void stopBenchmark().catch(error => showToast(error.message, true)); });
elements.clearHistory.addEventListener("click", () => clearHistory().catch((error) => showToast(error.message || String(error), true)));
document.getElementById("refreshBenchmarkModels").onclick = () => { if (!state.running) void refreshModels().catch(error => showToast(error.message, true)); };
document.getElementById("refreshHistory").onclick = () => void loadHistory().catch(error => showToast(error.message, true));
document.getElementById("historyStatus").onchange = () => { historyOffset = 0; void loadHistory().catch(error => showToast(error.message, true)); };
document.getElementById("historyPrevious").onclick = () => { historyOffset = Math.max(0, historyOffset - 10); void loadHistory().catch(error => showToast(error.message, true)); };
document.getElementById("historyNext").onclick = () => { historyOffset += 10; void loadHistory().catch(error => showToast(error.message, true)); };
document.getElementById("compareSelected").onclick = () => void compareSelected().catch(error => showToast(error.message, true));
document.getElementById("clearComparison").onclick = () => { comparedRuns.clear(); void loadHistory().catch(error => showToast(error.message, true)); };
document.getElementById("exportDetailedRun").onclick = () => { if (state.detailRunId) void exportReportToFile(state.detailRunId).catch(error => showToast(error.message, true)); };
removeModelListener = window.room.ai.onModelsChanged(() => { if (!state.running) void refreshModels().catch((error) => showToast(error.message || String(error), true)); });
window.addEventListener("beforeunload", () => { removeModelListener?.(); });

initialize();
