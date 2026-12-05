"use strict";

// 极简 Markdown 阅读器：渲染 / 源码一键切换，支持 Mermaid 图表。
// 打开方式两种：单个文件（保存时另存）、文件夹授权（读到的文件原位保存）。

const DEMO_DOCUMENT = [
  "# Markdown 阅读器",
  "",
  "选择左侧顶栏的 **打开文件** 阅读单个文档，或 **打开文件夹** 后原位阅读与保存整个笔记目录。",
  "",
  "顶部按钮可在 **渲染视图** 与 **源码视图** 之间一键切换；源码视图支持直接修改并保存（Ctrl+S）。",
  "",
  "## 支持的语法",
  "",
  "| 元素 | 支持 |",
  "|---|---|",
  "| 标题 / 列表 / 表格 | 是 |",
  "| 代码块 / 引用 | 是 |",
  "| Mermaid 图表 | 是 |",
  "",
  "```mermaid",
  "graph LR",
  "A[打开文档] --> B{渲染视图}",
  "B --> C[阅读]",
  "B --> D[源码视图]",
  "D --> E[编辑并保存]",
  "E --> B",
  "```",
  "",
  "```mermaid",
  "sequenceDiagram",
  "participant 用户",
  "participant 房间",
  "用户->>房间: 打开 Markdown",
  "房间->>用户: 渲染正文与图表",
  "```",
  "",
  "> 提示：Mermaid 图写在 \\`\\`\\`mermaid 代码块中，离开源码视图即自动重新渲染。",
  "",
  "```js",
  "// 普通代码块按原样展示",
  "console.log(\"hello\");",
  "```"
].join("\n");

const MARKDOWN_EXTENSIONS = Object.freeze(["md", "markdown"]);
const MAX_SOURCE_BYTES = 64 * 1024 * 1024;
const PREFERENCE_KEY = "markdown-reader-preferences";

const state = {
  grant: null,
  source: null,
  text: "",
  savedText: "",
  view: "render",
  mermaidSequence: 0
};

const elements = {
  openFileButton: document.getElementById("openFileButton"),
  openFolderButton: document.getElementById("openFolderButton"),
  fileSelect: document.getElementById("fileSelect"),
  fileName: document.getElementById("fileName"),
  saveButton: document.getElementById("saveButton"),
  viewToggle: document.getElementById("viewToggle"),
  renderArea: document.getElementById("renderArea"),
  sourceEditor: document.getElementById("sourceEditor"),
  statusLine: document.getElementById("statusLine")
};

function setStatus(message, isError = false) {
  elements.statusLine.textContent = message;
  elements.statusLine.classList.toggle("error", isError);
}

function describeSource() {
  if (!state.source) return "内置示例（未保存到文件）";
  return state.source.kind === "grant" ? state.source.relativePath : state.source.name;
}

function updateChrome() {
  const dirty = state.text !== state.savedText;
  elements.fileName.textContent = describeSource();
  elements.saveButton.disabled = !state.source;
  elements.saveButton.classList.toggle("dirty", dirty && Boolean(state.source));
  elements.saveButton.textContent = dirty && state.source ? "保存 ●" : "保存";
  elements.viewToggle.textContent = state.view === "render" ? "源码视图" : "渲染视图";
}

function setView(view) {
  state.view = view;
  if (view === "render") {
    renderMarkdown(elements.sourceEditor.value);
    elements.sourceEditor.hidden = true;
    elements.renderArea.hidden = false;
  } else {
    elements.renderArea.hidden = true;
    elements.sourceEditor.hidden = false;
    elements.sourceEditor.value = state.text;
  }
  updateChrome();
  window.room.storage.set(PREFERENCE_KEY, { view }).catch(() => {});
}

let mermaidReady = false;
function ensureMermaid() {
  if (mermaidReady || typeof mermaid === "undefined") return;
  mermaid.initialize({ startOnLoad: false, securityLevel: "strict", theme: "default" });
  mermaidReady = true;
}

async function renderMarkdown(text) {
  state.text = text;
  const html = DOMPurify.sanitize(marked.parse(text));
  elements.renderArea.innerHTML = html;
  const blocks = [...elements.renderArea.querySelectorAll("code.language-mermaid")];
  for (const block of blocks) {
    const code = block.textContent;
    const holder = document.createElement("div");
    holder.className = "mermaidBox";
    const sourcePre = block.closest("pre");
    sourcePre.replaceWith(holder);
    ensureMermaid();
    if (!mermaidReady) {
      holder.innerHTML = "";
      holder.className = "mermaidError";
      holder.textContent = "Mermaid 模块不可用，无法渲染图表。";
      continue;
    }
    try {
      state.mermaidSequence += 1;
      const { svg } = await mermaid.render(`mmd-${state.mermaidSequence}`, code);
      holder.innerHTML = svg;
    } catch (error) {
      holder.className = "mermaidError";
      holder.textContent = `Mermaid 图表无法渲染：${error?.message || error}`;
    }
  }
}

async function openPickedFile() {
  const picked = await window.room.files.pickBinary({ extensions: MARKDOWN_EXTENSIONS });
  if (!picked) return;
  if (picked.size > MAX_SOURCE_BYTES) {
    setStatus("文件超过 64 MiB，超出阅读器的处理范围", true);
    return;
  }
  state.grant = null;
  state.source = { kind: "picked", name: picked.name };
  elements.fileSelect.hidden = true;
  loadText(new TextDecoder().decode(picked.data));
  setStatus(`已打开 ${picked.name}；保存时将弹出另存对话框。`);
}

async function openFolder() {
  const grant = await window.room.files.openDirectory({ mode: "readwrite" });
  if (!grant) return;
  const listing = await window.room.files.listDirectory(grant.id, { extensions: MARKDOWN_EXTENSIONS, limit: 200 });
  if (!listing.entries.length) {
    setStatus("所选文件夹中没有 Markdown 文件（.md / .markdown）", true);
    return;
  }
  state.grant = grant;
  elements.fileSelect.replaceChildren();
  for (const entry of listing.entries) {
    const option = document.createElement("option");
    option.value = entry.relativePath;
    option.textContent = entry.relativePath;
    elements.fileSelect.appendChild(option);
  }
  elements.fileSelect.hidden = false;
  await openGrantFile(listing.entries[0].relativePath);
  setStatus(`已连接文件夹（${listing.total} 个 Markdown 文件），修改后可直接原位保存。`);
}

async function openGrantFile(relativePath) {
  const data = await window.room.files.readDirectoryFile(state.grant.id, relativePath);
  state.source = { kind: "grant", relativePath };
  loadText(new TextDecoder().decode(data.data));
}

function loadText(text) {
  state.text = text;
  state.savedText = text;
  if (state.view === "source") {
    elements.sourceEditor.value = text;
  } else {
    renderMarkdown(text);
  }
  updateChrome();
}

async function saveCurrent() {
  if (!state.source) return;
  const text = state.view === "source" ? elements.sourceEditor.value : state.text;
  try {
    if (state.source.kind === "grant") {
      await window.room.files.writeDirectoryFile(state.grant.id, state.source.relativePath, text);
      state.savedText = text;
      state.text = text;
      setStatus(`已原位保存 ${state.source.relativePath}`);
    } else {
      const saved = await window.room.files.exportText(state.source.name, text);
      if (!saved) return;
      state.savedText = text;
      state.text = text;
      setStatus(`已另存为 ${saved}`);
    }
  } catch (error) {
    setStatus(`保存失败：${error?.message || error}`, true);
    return;
  }
  updateChrome();
}

async function initialize() {
  if (typeof marked === "undefined" || typeof DOMPurify === "undefined") {
    throw new Error("Markdown 模块未加载");
  }
  const preferences = await window.room.storage.get(PREFERENCE_KEY).catch(() => null);
  state.view = preferences?.view === "source" ? "source" : "render";
  elements.sourceEditor.addEventListener("input", () => updateChrome());
  elements.sourceEditor.addEventListener("keydown", (event) => {
    if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "s") {
      event.preventDefault();
      saveCurrent().catch((error) => setStatus(`保存失败：${error?.message || error}`, true));
    }
  });
  elements.viewToggle.addEventListener("click", () => setView(state.view === "render" ? "source" : "render"));
  elements.saveButton.addEventListener("click", () => saveCurrent().catch((error) => setStatus(`保存失败：${error?.message || error}`, true)));
  elements.openFileButton.addEventListener("click", () => openPickedFile().catch((error) => setStatus(error.message, true)));
  elements.openFolderButton.addEventListener("click", () => openFolder().catch((error) => setStatus(error.message, true)));
  elements.fileSelect.addEventListener("change", () => {
    openGrantFile(elements.fileSelect.value).catch((error) => setStatus(error.message, true));
  });
  if (window.room.actions) {
    await registerAssistantActions();
  }
  setView(state.view);
  loadText(DEMO_DOCUMENT);
  document.documentElement.dataset.roomReady = "true";
}

function registerAssistantActions() {
  return Promise.all([
    window.room.actions.register("get-status", () => ({
      source: describeSource(),
      kind: state.source?.kind || "demo",
      view: state.view,
      dirty: state.text !== state.savedText,
      grantConnected: Boolean(state.grant)
    })),
    window.room.actions.register("list-files", async () => {
      if (!state.grant) throw new Error("尚未在界面中打开文件夹；请先点击“打开文件夹”完成授权");
      const listing = await window.room.files.listDirectory(state.grant.id, { extensions: MARKDOWN_EXTENSIONS, limit: 200 });
      return { total: listing.total, files: listing.entries.map((entry) => ({ relativePath: entry.relativePath, size: entry.size })) };
    }),
    window.room.actions.register("open-file", async ({ relativePath }) => {
      if (!state.grant) throw new Error("尚未在界面中打开文件夹；请先点击“打开文件夹”完成授权");
      await openGrantFile(relativePath);
      return { opened: relativePath, bytes: state.text.length };
    }),
    window.room.actions.register("set-source", ({ text }) => {
      if (state.view === "source") {
        elements.sourceEditor.value = text;
        state.text = text;
      } else {
        renderMarkdown(text);
      }
      updateChrome();
      return { applied: true, chars: text.length, dirty: state.text !== state.savedText };
    }),
    window.room.actions.register("save", async () => {
      if (!state.source) throw new Error("当前是内置示例，没有可保存的文件");
      if (state.source.kind !== "grant") throw new Error("单个打开的文件需要系统另存对话框，请在房间界面中点击“保存”");
      const text = state.view === "source" ? elements.sourceEditor.value : state.text;
      const result = await window.room.files.writeDirectoryFile(state.grant.id, state.source.relativePath, text);
      state.savedText = text;
      state.text = text;
      updateChrome();
      return { saved: true, relativePath: result.relativePath, bytes: result.bytes };
    })
  ]);
}

initialize().catch((error) => {
  document.documentElement.dataset.roomError = String(error?.message || error);
  setStatus(`初始化失败：${error?.message || error}`, true);
});
