"use strict";

(() => {
  const Core = window.DocumentCore;
  if (!Core || !window.DocumentLibrary || !window.DocumentReader || !window.room || !window.DOMPurify || !window.marked || !window.docx || !window.mammoth || !window.XLSX || !window.JSZip) {
    document.documentElement.dataset.roomError = "文档房间所需的离线模块未完整加载";
    return;
  }
  const state = { documents: [], allRecords: [], activeId: null, activeItem: null, busy: false, renderId: 0, objectUrls: [], pdfRenderTask: null, pdfjs: null, libraryView: "open", libraryOffset: 0, work: null, lastArtifact: null, findCursor: null };
  let library, reader, ready;
  const byId = (id) => document.getElementById(id);
  const ui = Object.fromEntries([
    "openFile", "openFromWelcome", "documentList", "documentCount", "fileKind", "fileName", "fileMeta", "closeDocument",
    "preview", "previewToolbar", "pageControls", "previousPage", "nextPage", "pageIndicator", "sheetControls", "sheetPicker",
    "previousRows", "nextRows", "rowIndicator", "zoomControls", "zoomOut", "zoomIn", "zoomValue", "readerStatus",
    "sourceFormat", "targetFormat", "convertButton", "conversionHint", "documentSearch", "openDocumentsTab", "allDocumentsTab", "libraryPrevious", "libraryNext", "libraryPage", "receivedSelect", "openReceived", "receivedFiles", "exportOriginal", "openResult", "stopWork", "wordControls", "wordView", "encodingControls", "encodingSelect", "fitPage", "pageNumber", "goToPage", "previousColumns", "nextColumns", "columnIndicator", "findInput", "findButton", "findNext", "findResults", "deleteDialog", "deleteName", "cancelDelete", "confirmDelete"
  ].map((id) => [id, byId(id)]));
  const LABELS = { md: "Markdown", docx: "Word · DOCX", xlsx: "Excel 表格", pptx: "演示文稿 · PPTX", pdf: "PDF" };
  const TARGETS = { md: "Markdown · .md", docx: "Word · .docx", pdf: "PDF · .pdf" };
  const selected = () => state.activeItem;

  function setStatus(message, error = false) {
    ui.readerStatus.textContent = String(message).replace(/^Error invoking remote method '[^']+':\s*(?:Error:\s*)?/, "");
    ui.readerStatus.classList.toggle("error", error);
  }

  function updateBusy(value) {
    state.busy = value;
    ui.preview.setAttribute("aria-busy", String(value));
    ui.openFile.disabled = value;
    ui.openFromWelcome.disabled = value;
    ui.closeDocument.disabled = value;
    ui.convertButton.disabled = value || !selected() || !ui.targetFormat.value;
    ui.convertButton.textContent = value ? "处理中…" : "转换并保存";
    for (const control of document.querySelectorAll("[data-idle]")) control.disabled = value;
    ui.stopWork.hidden = !value; ui.exportOriginal.disabled = value || !selected();
    for (const control of document.querySelectorAll(".documentItem button")) control.disabled = value;
  }

  function formatSize(bytes) {
    if (bytes < 1024) return `${bytes} B`;
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
    return `${(bytes / (1024 * 1024)).toFixed(1)} MiB`;
  }

  function renderLibrary() {
    const { scrollTop, scrollLeft } = ui.documentList;
    ui.documentCount.textContent = String(state.documents.length);
    ui.documentList.replaceChildren();
    const all = state.libraryView === "all" ? state.allRecords : state.documents, matching = all.filter(item => item.name.toLocaleLowerCase().includes(ui.documentSearch.value.toLocaleLowerCase()));
    if (state.libraryOffset && state.libraryOffset >= matching.length) state.libraryOffset = Math.max(0, Math.floor((matching.length - 1) / 20) * 20);
    const visible = matching.slice(state.libraryOffset, state.libraryOffset + 20); ui.libraryPrevious.disabled = state.libraryOffset === 0; ui.libraryNext.disabled = state.libraryOffset + 20 >= matching.length; ui.libraryPage.textContent = matching.length ? `${state.libraryOffset + 1}–${state.libraryOffset + visible.length} / ${matching.length}` : "暂无文档";
    ui.openDocumentsTab.classList.toggle("active", state.libraryView === "open"); ui.allDocumentsTab.classList.toggle("active", state.libraryView === "all");
    if (!visible.length) {
      const hint = document.createElement("p");
      hint.className = "emptyLibrary";
      hint.textContent = ui.documentSearch.value ? "没有找到这个文档，试试别的文件名。" : state.libraryView === "all" ? "还没有保存的文档。打开文件后会自动保存在本房间。" : "还没有打开文档。可以从全部文档重新打开，也可以选择新文件。";
      ui.documentList.append(hint);
      return;
    }
    for (const item of visible) {
      const row = document.createElement("div");
      row.className = `documentItem${item.id === state.activeId ? " active" : ""}`;
      row.dataset.id = item.id;
      row.tabIndex = 0;
      row.setAttribute("role", "button");
      row.setAttribute("aria-label", `查看 ${item.name}`);
      const extension = document.createElement("span");
      extension.className = "extension";
      extension.textContent = item.kind === "xlsx" ? "XLS" : item.kind.toUpperCase();
      const details = document.createElement("span");
      const title = document.createElement("strong");
      title.textContent = item.name;
      const meta = document.createElement("small");
      meta.textContent = `${LABELS[item.kind]} · ${formatSize(item.size)}${item.opened ? "" : " · 已关闭，可重开"}`;
      details.append(title, meta);
      const remove = document.createElement("button");
      remove.type = "button";
      remove.className = "remove";
      remove.textContent = state.libraryView === "all" ? "移除" : "×";
      remove.title = `${state.libraryView === "all" ? "移出文档库" : "关闭"} ${item.name}`;
      remove.setAttribute("aria-label", remove.title); remove.disabled = state.busy;
      remove.addEventListener("click", (event) => { event.stopPropagation(); if (state.libraryView === "all") requestRemove(item); else void runUi(() => closeDocument(item.id)); });
      row.append(extension, details, remove);
      row.addEventListener("click", () => void runUi(context => activate(item.id, null, context)));
      row.addEventListener("keydown", (event) => { if (event.key === "Enter" || event.key === " ") { event.preventDefault(); void runUi(context => activate(item.id, null, context)); } });
      ui.documentList.append(row);
    }
    ui.documentList.scrollTop = scrollTop;
    ui.documentList.scrollLeft = scrollLeft;
  }

  function updateConversion() {
    const item = selected();
    const previous = ui.targetFormat.dataset.documentId === item?.id ? ui.targetFormat.value : "";
    ui.targetFormat.dataset.documentId = item?.id || "";
    ui.sourceFormat.textContent = item ? LABELS[item.kind] : "尚未选择";
    ui.targetFormat.replaceChildren();
    if (!item) {
      const option = document.createElement("option");
      option.value = "";
      option.textContent = "先打开文档";
      ui.targetFormat.append(option);
      ui.targetFormat.disabled = true;
      ui.convertButton.disabled = true;
      ui.conversionHint.textContent = "Markdown、Word（DOCX）和 PDF 支持互转；表格和演示文稿可提取为 Markdown。";
      return;
    }
    const targets = Core.CONVERTIBLE.includes(item.kind) ? Core.CONVERTIBLE.filter(value => value !== item.kind) : ["md"];
    for (const kind of targets) {
      const option = document.createElement("option");
      option.value = kind;
      option.textContent = TARGETS[kind];
      ui.targetFormat.append(option);
    }
    if (targets.includes(previous)) ui.targetFormat.value = previous;
    ui.targetFormat.disabled = state.busy;
    ui.convertButton.disabled = state.busy;
    ui.conversionHint.textContent = item.kind === "xlsx" ? "提取所有工作表保存的显示值，保留单元格行号；不重新计算公式。" : item.kind === "pptx" ? "按幻灯片顺序提取文字，不包含图片中的文字和动画。" : item.kind === "pdf"
      ? "PDF 转换依赖可提取的文字层。扫描页和复杂分栏可能需要 OCR 或人工校对。"
      : item.kind === "docx"
        ? "转换保留主要文字结构；浮动图形、批注和复杂页面版式可能需要调整。"
        : "标题、列表、表格和基本行内样式会尽量保留。外部图片引用不会自动读取。";
  }

  function updateHeader() {
    const item = selected();
    ui.fileKind.textContent = item ? item.kind.toUpperCase() : "预览";
    ui.fileName.textContent = item?.name || "打开文档，开始阅读";
    ui.fileMeta.textContent = item ? `${LABELS[item.kind]} · ${formatSize(item.size)} · 已保存在本房间` : "关闭文档后仍可从全部文档重开。";
    ui.closeDocument.hidden = !item;
    ui.previewToolbar.hidden = !item;
    ui.wordControls.hidden = !item || item.kind !== "docx"; ui.wordView.value = item?.wordView || "layout";
    ui.encodingControls.hidden = !item || item.kind !== "md"; ui.encodingSelect.value = item?.encoding || "utf-8";
    ui.pageControls.hidden = !item || !["pdf", "pptx"].includes(item.kind);
    ui.sheetControls.hidden = !item || item.kind !== "xlsx";
    ui.zoomControls.hidden = !item || item.kind !== "pdf";
    if (item?.kind === "pdf" || item?.kind === "pptx") {
      const total = item.kind === "pdf" ? item.pdf.numPages : item.presentation.slides.length;
      ui.pageIndicator.textContent = `${item.page} / ${total}`;
      ui.pageNumber.value = item.page; ui.pageNumber.max = total;
      ui.previousPage.disabled = item.page <= 1;
      ui.nextPage.disabled = item.page >= total;
    }
    if (item?.kind === "pdf") ui.zoomValue.textContent = `${Math.round(item.zoom * 100)}%`;
    ui.fitPage.setAttribute("aria-pressed", String(Boolean(item?.fitWidth)));
    for (const control of ui.previewToolbar.querySelectorAll("button,input,select")) {
      if (state.busy) control.disabled = true;
      else if (![ui.previousPage, ui.nextPage, ui.previousRows, ui.nextRows, ui.previousColumns, ui.nextColumns].includes(control)) control.disabled = false;
    }
    ui.findButton.disabled = state.busy || !item; ui.findNext.disabled = state.busy || !item;
    updateConversion();
    ui.exportOriginal.disabled = state.busy || !item;
    renderLibrary();
  }

  function clearPreviewResources() {
    if (state.pdfRenderTask) { state.pdfRenderTask.cancel(); state.pdfRenderTask = null; }
    for (const url of state.objectUrls) URL.revokeObjectURL(url);
    state.objectUrls.length = 0;
    ui.preview.replaceChildren();
  }

  function welcome() {
    const wrapper = document.createElement("div");
    wrapper.className = "welcome";
    const mark = document.createElement("span"); mark.className = "welcomeIcon"; mark.textContent = "文";
    const title = document.createElement("h3"); title.textContent = "把常用文档放在同一张桌面上";
    const text = document.createElement("p"); text.textContent = "浏览 Markdown、Word、Excel、演示文稿和 PDF；需要分享时，将 Markdown、Word 与 PDF 互相转换。";
    const open = document.createElement("button"); open.id = "openFromWelcome"; open.type = "button"; open.className = "secondaryButton"; open.textContent = "选择一个文档"; ui.openFromWelcome = open;
    open.addEventListener("click", () => openFile());
    wrapper.append(mark, title, text, open);
    ui.preview.append(wrapper);
  }

  function safeHtml(html) {
    const parsed = new DOMParser().parseFromString(DOMPurify.sanitize(html, { USE_PROFILES: { html: true }, FORBID_TAGS: ["form", "iframe", "object", "embed", "svg", "math", "style", "link", "meta"], FORBID_ATTR: ["style", "srcset"] }), "text/html");
    for (const image of parsed.querySelectorAll("img")) if (!/^data:image\/(png|jpeg|gif|webp);base64,/i.test(image.getAttribute("src") || "")) { const text = parsed.createElement("span"); text.textContent = `[外部图片未自动加载${image.alt ? "：" + image.alt : ""}]`; image.replaceWith(text); }
    return parsed.body.innerHTML;
  }

  function renderMarkdown(item) {
    const paper = document.createElement("article");
    paper.className = "paper prose";
    paper.innerHTML = safeHtml(marked.parse(item.markdown, { gfm: true, breaks: false }));
    ui.preview.append(paper);
  }

  async function renderWord(item, renderId) {
    const wrapper = document.createElement("div");
    wrapper.className = "docxWrapper";
    ui.preview.append(wrapper);
    if (item.wordView === "reading") { wrapper.className = "paper prose"; wrapper.innerHTML = item.safeHtml; return; }
    try {
      if (!window.docxPreview?.renderAsync) throw new Error("排版预览不可用");
      await window.docxPreview.renderAsync(item.bytes.buffer.slice(item.bytes.byteOffset, item.bytes.byteOffset + item.bytes.byteLength), wrapper, null, { breakPages: true, ignoreLastRenderedPageBreak: false });
      if (renderId !== state.renderId) return;
    } catch (_error) {
      if (renderId !== state.renderId) return;
      wrapper.className = "paper prose";
      wrapper.innerHTML = item.safeHtml;
      setStatus("已切换到安全阅读视图；原始 Word 版式无法完整渲染。");
    }
  }

  async function renderPdf(item, renderId) {
    const page = await item.pdf.getPage(item.page);
    if (renderId !== state.renderId) return;
    const base = page.getViewport({ scale: 1 }), fit = item.fitWidth ? Math.max(.1, (ui.preview.clientWidth - 32) / base.width) : 1.2;
    const viewport = page.getViewport({ scale: item.zoom * fit });
    const canvas = document.createElement("canvas");
    canvas.className = "pdfCanvas";
    const ratio = Math.min(window.devicePixelRatio || 1, 2, 4096 / viewport.width, 4096 / viewport.height);
    canvas.width = Math.ceil(viewport.width * ratio);
    canvas.height = Math.ceil(viewport.height * ratio);
    canvas.style.width = `${viewport.width}px`;
    canvas.style.height = `${viewport.height}px`;
    ui.preview.append(canvas);
    const text = await page.getTextContent();
    if (renderId !== state.renderId) return;
    if (!text.items.some((part) => part.str?.trim())) {
      const note = document.createElement("p"); note.className = "pdfNote";
      note.textContent = "这一页没有可提取文字，可能是扫描图像。阅读仍可用；转为 Markdown / Word 需要先进行 OCR。";
      ui.preview.prepend(note);
    }
    const task = page.render({ canvasContext: canvas.getContext("2d"), viewport, transform: ratio === 1 ? null : [ratio, 0, 0, ratio, 0, 0] });
    state.pdfRenderTask = task;
    const painted = task.promise.then(() => { canvas.dataset.rendered = "true"; }).catch((error) => {
      if (error.name !== "RenderingCancelledException" && renderId === state.renderId) setStatus(`PDF 页面渲染失败：${error.message || error}`, true);
    }).finally(() => { if (state.pdfRenderTask === task) state.pdfRenderTask = null; });
    // PDF.js paints via animation frames. Hidden rooms may not receive frames;
    // opening/reading a file must not hold the operation lock until it is shown.
    if (document.visibilityState === "visible") await painted;
  }

  function renderSheet(item) {
    ui.sheetPicker.replaceChildren();
    for (const [index, name] of item.workbook.SheetNames.entries()) {
      const option = document.createElement("option"); option.value = String(index); option.textContent = name; ui.sheetPicker.append(option);
    }
    ui.sheetPicker.value = String(item.sheetIndex);
    const sheet = item.workbook.Sheets[item.workbook.SheetNames[item.sheetIndex]];
    const bounds = sheet?.["!ref"] ? XLSX.utils.decode_range(sheet["!ref"]) : null;
    if (!bounds) { const empty = document.createElement("p"); empty.className = "documentWarning"; empty.textContent = "这个工作表没有单元格内容。"; ui.preview.append(empty); return; }
    const rowCount = bounds.e.r - bounds.s.r + 1;
    const maxPage = Math.max(0, Math.ceil(rowCount / 100) - 1);
    item.rowPage = Math.min(item.rowPage, maxPage);
    const firstRow = bounds.s.r + item.rowPage * 100;
    const lastRow = Math.min(bounds.e.r, firstRow + 99);
    item.columnPage = Math.min(item.columnPage, Math.max(0, Math.ceil((bounds.e.c-bounds.s.c+1)/40)-1));
    const firstColumn = bounds.s.c + item.columnPage * 40, lastColumn = Math.min(bounds.e.c, firstColumn + 39);
    const rows = XLSX.utils.sheet_to_json(sheet, { header: 1, raw: false, blankrows: true, defval: "", range: { s: { r: firstRow, c: firstColumn }, e: { r: lastRow, c: lastColumn } } });
    ui.rowIndicator.textContent = `${firstRow + 1}–${lastRow + 1} / ${bounds.e.r + 1}`;
    ui.previousRows.disabled = item.rowPage === 0;
    ui.nextRows.disabled = item.rowPage >= maxPage;
    ui.columnIndicator.textContent = `${XLSX.utils.encode_col(firstColumn)}–${XLSX.utils.encode_col(lastColumn)}`; ui.previousColumns.disabled = item.columnPage === 0; ui.nextColumns.disabled = lastColumn >= bounds.e.c;
    const table = document.createElement("table"); table.className = "spreadsheet";
    const header = document.createElement("tr");
    const corner = document.createElement("th"); corner.className = "rowNumber"; header.append(corner);
    for (let column = firstColumn; column <= lastColumn; column += 1) { const th = document.createElement("th"); th.textContent = XLSX.utils.encode_col(column); header.append(th); }
    table.append(header);
    for (let row = firstRow; row <= lastRow; row += 1) {
      const tr = document.createElement("tr");
      const number = document.createElement("th"); number.className = "rowNumber"; number.textContent = String(row + 1); tr.append(number);
      const cells = rows[row - firstRow] || [];
      for (let column = firstColumn; column <= lastColumn; column += 1) { const td = document.createElement("td"); td.textContent = String(cells[column - firstColumn] ?? ""); td.dataset.cell = XLSX.utils.encode_cell({ r: row, c: column }); td.tabIndex = 0; td.setAttribute("role", "button"); td.setAttribute("aria-label", `${td.dataset.cell}，查看完整内容`); td.title = "点击查看完整内容与公式"; tr.append(td); }
      table.append(tr);
    }
    ui.preview.append(table);
  }

  async function renderSlide(item, renderId) {
    const shapes = await Core.loadSlide(item.presentation, item.page - 1);
    if (renderId !== state.renderId) return;
    const slide = document.createElement("div"); slide.className = "slideCanvas";
    const texts = [];
    for (const shape of shapes) {
      const element = document.createElement(shape.type === "image" ? "img" : "div");
      element.className = shape.type === "image" ? "slidePicture" : "slideShape";
      for (const [property, value] of Object.entries(shape.position)) element.style[property] = `${value}%`;
      if (shape.type === "image") {
        const url = URL.createObjectURL(new Blob([shape.bytes], { type: shape.mimeType }));
        state.objectUrls.push(url); element.src = url; element.alt = "幻灯片图片";
      } else { element.textContent = shape.text; texts.push(shape.text); }
      slide.append(element);
    }
    if (!shapes.length) { const fallback = document.createElement("div"); fallback.className = "slideFallback"; fallback.textContent = "这页没有可显示的文字或常见图片。"; slide.append(fallback); }
    ui.preview.append(slide);
    if (texts.length) {
      const details = document.createElement("details"); details.className = "pptTextList";
      const title = document.createElement("summary"); title.textContent = "查看本页文字";
      const body = document.createElement("p"); body.textContent = texts.join("\n"); body.style.whiteSpace = "pre-wrap";
      details.append(title, body); ui.preview.append(details);
    }
  }

  async function renderActive() {
    const renderId = ++state.renderId;
    clearPreviewResources();
    ui.readerStatus.classList.remove("error");
    const item = selected();
    updateHeader();
    if (!item) { welcome(); setStatus("准备就绪"); return; }
    ui.preview.scrollTop = 0;
    try {
      if (item.kind === "md") renderMarkdown(item);
      else if (item.kind === "docx") await renderWord(item, renderId);
      else if (item.kind === "pdf") await renderPdf(item, renderId);
      else if (item.kind === "xlsx") renderSheet(item);
      else if (item.kind === "pptx") await renderSlide(item, renderId);
      if (["md", "docx"].includes(item.kind)) ui.preview.scrollTop = item.scrollProgress * Math.max(0, ui.preview.scrollHeight - ui.preview.clientHeight);
      if (renderId === state.renderId && !ui.readerStatus.classList.contains("error")) setStatus(`${item.name} · ${LABELS[item.kind]} · 已就绪`);
    } catch (error) { if (renderId === state.renderId) { setStatus(`预览失败：${error.message || error}`, true); showPreviewError(error); } }
  }

  function showPreviewError(error) {
    const message = document.createElement("p");
    message.className = "documentWarning";
    message.textContent = `无法预览：${error.message || error}`;
    ui.preview.append(message);
  }

  function cancelled(context) { context.throwIfCancelled?.(); }
  async function release(item) { if (!item) return; await item.pdf?.destroy?.().catch(() => {}); item.bytes = null; item.pdf = null; item.workbook = null; item.presentation = null; }
  async function inspectDocument(source) {
    const item = { page: 1, zoom: 1, fitWidth: true, sheetIndex: 0, rowPage: 0, columnPage: 0, scrollProgress: 0, ...source, wordView: source.wordView || (innerWidth < 780 ? "reading" : "layout") };
    if (item.kind === "md") {
      item.encoding = source.encoding || (item.bytes[0] === 255 && item.bytes[1] === 254 ? "utf-16le" : item.bytes[0] === 254 && item.bytes[1] === 255 ? "utf-16be" : "utf-8");
      try { item.markdown = new TextDecoder(item.encoding, { fatal: true }).decode(item.bytes); }
      catch { item.encoding = "gb18030"; item.markdown = new TextDecoder(item.encoding).decode(item.bytes); item.warning = "已按GB18030读取。如文字不正确，可切换文本编码。"; }
    } else if (item.kind === "docx") {
      const arrayBuffer = item.bytes.buffer.slice(item.bytes.byteOffset, item.bytes.byteOffset + item.bytes.byteLength), result = await mammoth.convertToHtml({ arrayBuffer });
      item.safeHtml = safeHtml(result.value); item.markdown = Core.htmlToMarkdown(item.safeHtml); item.warning = result.messages?.map(entry => entry.message).filter(Boolean).slice(0, 3).join("；") || "";
    } else if (item.kind === "xlsx") {
      item.workbook = XLSX.read(item.bytes, { type: "array", cellDates: true, dense: false }); if (!item.workbook.SheetNames.length) throw Error("这份表格没有可读取的工作表"); item.sheetIndex = Math.min(item.sheetIndex, item.workbook.SheetNames.length - 1);
    } else if (item.kind === "pptx") { item.presentation = await Core.openPresentation(item.bytes); item.page = Math.min(item.page, item.presentation.slides.length); }
    else if (item.kind === "pdf") {
      if (!state.pdfjs) state.pdfjs = await import("/_modules/document.pdf.view@1/pdf.min.mjs");
      state.pdfjs.GlobalWorkerOptions.workerSrc = "/_modules/document.pdf.view@1/pdf.worker.min.mjs";
      const task = state.pdfjs.getDocument({ data: new Uint8Array(item.bytes), cMapUrl: "/_modules/document.pdf.view@1/cmaps/", cMapPacked: true, standardFontDataUrl: "/_modules/document.pdf.view@1/standard_fonts/", wasmUrl: "/_modules/document.pdf.view@1/wasm/" });
      try { item.pdf = await task.promise; item.page = Math.min(item.page, item.pdf.numPages); } catch (error) { await task.destroy().catch(() => {}); if (error.name === "PasswordException") throw Error("这份PDF需要密码，请先解锁文件后导入"); throw error; }
    }
    return item;
  }
  async function refreshLibrary() {
    const records = []; let offset = 0;
    for (;;) { const result = await library.list({ limit: 100, offset }); records.push(...result.rows); if (result.nextOffset === null) break; offset = result.nextOffset; }
    state.allRecords = records; state.documents = records.filter(item => item.opened); renderLibrary();
    const received = await library.received({ limit: 50 }); ui.receivedFiles.hidden = !received.total; ui.receivedSelect.replaceChildren();
    for (const item of received.rows) { const option = document.createElement("option"); option.value = item.id; option.textContent = `${item.name} · ${formatSize(item.size)}`; ui.receivedSelect.append(option); }
    ui.openResult.hidden = !state.lastArtifact;
  }
  async function activate(id, supplied = null, context = {}) {
    cancelled(context);
    if (selected()?.id === id && !supplied) return metadata(selected());
    const loaded = supplied || await library.load(id);
    try { cancelled(context); } catch (error) { await release(loaded.prepared); throw error; }
    const item = { ...loaded.prepared, ...loaded.record.position, ...loaded.record, ...(loaded.record.position || {}) };
    await library.open(id); await library.setActive(id); clearPreviewResources(); const old = selected(); state.activeItem = item; state.activeId = id;
    state.findCursor = null; ui.findResults.replaceChildren(); await release(old); await refreshLibrary(); await renderActive(); cancelled(context);
    if (item.warning) setStatus(`已打开；${item.warning}`); return metadata(item);
  }
  function workContext(external = {}) {
    const work = { stopped: false }; state.work = work;
    return { isCancelled: () => work.stopped || external.isCancelled?.(), throwIfCancelled() { if (work.stopped || external.isCancelled?.()) throw Error("已停止处理，原文档仍然保留"); }, async report(message) { setStatus(message); await external.report?.(message); } };
  }
  async function locked(operation, external = {}) {
    if (state.busy) throw Error("文档房间正在处理其他操作，请等待或先停止");
    updateBusy(true); const context = workContext(external);
    try { await ready; return await operation(context); }
    finally { state.work = null; updateBusy(false); updateHeader(); updateSheetNavigation(); }
  }
  async function runUi(operation) { if (state.busy) return; try { return await locked(operation); } catch (error) { setStatus(error.message, true); } }
  async function withDocument(id, operation) {
    if (selected()?.id === id) return operation(selected());
    const loaded = await library.load(id), item = { ...loaded.prepared, ...loaded.record, ...loaded.record.position };
    try { return await operation(item); } finally { await release(item); }
  }
  function metadata(item, input = {}) {
    const value = { id: item.id, name: item.name, kind: item.kind, size: item.size, position: { page: item.page, zoom: item.zoom, fitWidth: item.fitWidth, sheetIndex: item.sheetIndex, rowPage: item.rowPage, columnPage: item.columnPage, wordView: item.wordView, scrollProgress: item.scrollProgress || 0, ...(item.encoding ? { encoding: item.encoding } : {}) }, warning: item.warning || "", canConvertTo: Core.CONVERTIBLE.includes(item.kind) ? ["md", "docx", "pdf"].filter(kind => kind !== item.kind) : ["md"] };
    if (item.kind === "pdf" || item.kind === "pptx") value.totalPages = item.kind === "pdf" ? item.pdf.numPages : item.presentation.slides.length;
    if (item.kind === "md" || item.kind === "docx") value.characters = item.markdown.length;
    if (item.kind === "xlsx") { const offset = input.sheetOffset ?? 0; if (!Number.isSafeInteger(offset) || offset < 0) throw Error("工作表目录偏移无效"); value.sheetCount = item.workbook.SheetNames.length; value.sheets = item.workbook.SheetNames.slice(offset, offset + 20).map((name, i) => { const index = offset + i, current = reader.sheet(item, index); return { index, name, range: current.value["!ref"] || "", rows: current.bounds ? current.bounds.e.r - current.bounds.s.r + 1 : 0, columns: current.bounds ? current.bounds.e.c - current.bounds.s.c + 1 : 0 }; }); value.nextSheetOffset = offset + 20 < value.sheetCount ? offset + 20 : null; }
    return value;
  }
  async function openFile() {
    return runUi(async context => {
      const picked = await room.files.pickBinary({ extensions: Core.OFFICE_EXTENSIONS }); if (!picked) { setStatus("已取消打开文档，原文档仍然保留"); return; }
      await context.report(`正在读取 ${picked.name}…`); const result = await library.importBytes(picked.name, picked.data, picked.type, context); await activate(result.record.id, result, context);
    });
  }
  async function openArtifact(id, context) { const result = await library.importArtifact(id, context); return activate(result.record.id, result.prepared ? result : null, context); }
  async function closeDocument(id) {
    await library.close(id); if (state.activeId === id) { const next = (await library.list({ scope: "open", limit: 1 })).rows[0]; if (next) await activate(next.id); else { clearPreviewResources(); await release(selected()); state.activeItem = null; state.activeId = null; await library.setActive(null); await renderActive(); } }
    await refreshLibrary(); setStatus("文档已关闭，可从“全部文档”重新打开");
  }
  function requestRemove(item) { if (state.busy) return; state.pendingRemove = item.id; ui.deleteName.textContent = item.name; ui.deleteDialog.showModal(); }
  async function removeDocument(id, context = {}) {
    if (state.activeId === id) await closeDocument(id); cancelled(context); await library.remove(id); await refreshLibrary(); setStatus("文档及本房间保存的源文件已移除，外部原始文件不受影响"); return { removed: id };
  }
  function updateSheetNavigation() {
    const item = selected(); if (item?.kind !== "xlsx") return;
    const { bounds } = reader.sheet(item, item.sheetIndex), rows = bounds ? bounds.e.r - bounds.s.r + 1 : 0, columns = bounds ? bounds.e.c - bounds.s.c + 1 : 0;
    ui.previousRows.disabled = state.busy || item.rowPage === 0; ui.nextRows.disabled = state.busy || (item.rowPage + 1) * 100 >= rows;
    ui.previousColumns.disabled = state.busy || item.columnPage === 0; ui.nextColumns.disabled = state.busy || (item.columnPage + 1) * 40 >= columns;
    if (!bounds) { ui.rowIndicator.textContent = "空表"; ui.columnIndicator.textContent = "—"; }
  }
  async function navigate(id, patch, context = {}) {
    if (selected()?.id !== id) await activate(id, null, context); const item = selected(); const next = DocumentLibrary.position(patch);
    if (next.page !== undefined) { const total = item.kind === "pdf" ? item.pdf.numPages : item.kind === "pptx" ? item.presentation.slides.length : 0; if (!total || next.page > total) throw Error("此文档没有指定页码"); }
    if (item.kind === "xlsx") { const index = next.sheetIndex ?? item.sheetIndex; reader.sheet(item, index); if (index !== item.sheetIndex) { next.rowPage ??= 0; next.columnPage ??= 0; } const { bounds } = reader.sheet(item, index); if (next.rowPage !== undefined && next.rowPage > Math.max(0, Math.ceil(((bounds?.e.r || 0) - (bounds?.s.r || 0) + 1) / 100) - 1)) throw Error("表格行范围不存在"); if (next.columnPage !== undefined && next.columnPage > Math.max(0, Math.ceil(((bounds?.e.c || 0) - (bounds?.s.c || 0) + 1) / 40) - 1)) throw Error("表格列范围不存在"); }
    else if (["sheetIndex", "rowPage", "columnPage"].some(key => next[key] !== undefined)) throw Error("只有表格支持工作表与行列范围切换");
    if ((next.zoom !== undefined || next.fitWidth !== undefined) && item.kind !== "pdf") throw Error("只有PDF支持缩放与适合宽度");
    if (next.scrollProgress !== undefined && !["md", "docx"].includes(item.kind)) throw Error("此类文档请使用页码或表格位置");
    if (next.encoding && item.kind !== "md") throw Error("只有文本文档可切换编码"); if (next.wordView && item.kind !== "docx") throw Error("只有Word文档可切换阅读视图");
    Object.assign(item, next); if (next.encoding) item.markdown = new TextDecoder(item.encoding).decode(item.bytes); await library.setPosition(id, next); await renderActive(); cancelled(context); return metadata(item);
  }
  async function createConvertedArtifact(markdown, name, format, context = {}) {
    if (!String(markdown || "").trim()) throw Error("文档没有可转换的文字"); if (!["md", "docx", "pdf"].includes(format)) throw Error("请选择Markdown、Word或PDF格式");
    cancelled(context); let artifact;
    try { if (format === "pdf") artifact = await room.documents.markdownToPdf(markdown, { title: name, name: `${name}.pdf` }); else { const content = format === "docx" ? await Core.markdownToDocx(markdown, name, context) : markdown; cancelled(context); artifact = await room.artifacts.put(`${name}.${format}`, content, { mimeType: format === "docx" ? "application/vnd.openxmlformats-officedocument.wordprocessingml.document" : "text/markdown" }); } cancelled(context); state.lastArtifact = artifact; ui.openResult.hidden = false; return artifact; }
    catch (error) { if (artifact) await room.artifacts.remove(artifact.id).catch(() => {}); throw error; }
  }
  async function exportFile(id, name, context) {
    const stream = await room.files.beginExport(name); if (!stream) return null;
    try { let offset = 0; for (;;) { cancelled(context); const part = await room.blobs.read(id, { offset, length: 256 * 1024 }); if (part.data.length) await room.files.writeExport(stream.token, part.data); offset = part.nextOffset; if (part.eof) break; } cancelled(context); return await room.files.finishExport(stream.token); }
    catch (error) { await room.files.abortExport(stream.token).catch(() => {}); throw error; }
  }
  async function convertDocument(input, context) {
    return withDocument(input.documentId, async item => {
      if (!Core.CONVERTIBLE.includes(item.kind) && input.format !== "md") throw Error("表格和演示文稿当前支持导出Markdown文字，不直接转换为Word/PDF版式");
      const extracted = await reader.extract(item, context); cancelled(context); await context.report?.("正在排版和生成文档…"); const artifact = await createConvertedArtifact(extracted.markdown, Core.cleanName(input.name || item.name), input.format, context); await refreshLibrary();
      return { name: artifact.name, mimeType: artifact.mimeType, size: artifact.size, warnings: extracted.warnings, missingPageNumbers: extracted.missingPageNumbers || [], artifacts: [artifact.id] };
    });
  }
  async function convert() {
    const item = selected(), target = ui.targetFormat.value; if (!item || !target) return;
    return runUi(async context => { const result = await convertDocument({ documentId: item.id, format: target }, context), saved = await exportFile(result.artifacts[0], result.name, context); setStatus(saved ? `已保存 ${result.name}${result.warnings.length ? "；" + result.warnings.join("；") : ""}` : `已取消保存，${result.name}仍保存在本房间，可打开结果后重试导出`); });
  }
  async function originalArtifact(id, context) {
    const info = await library.get(id), item = (await room.blobs.list()).find(item => item.id === id); if (!item) throw Error("文档源文件已不存在，请重新导入"); if (item.kind === "artifact") return { name: item.name, artifacts: [id] };
    const created = await room.artifacts.begin(info.name, { mimeType: info.mime_type });
    try { let offset = 0; for (;;) { cancelled(context); const part = await room.blobs.read(id, { offset, length: 256 * 1024 }); if (part.data.length) await room.artifacts.write(created.token, part.data); offset = part.nextOffset; if (part.eof) break; } const done = await room.artifacts.finish(created.token); return { name: done.name, size: done.size, artifacts: [done.id] }; }
    catch (error) { await room.artifacts.abort(created.token).catch(() => {}); throw error; }
  }
  async function convertMarkdown(input, context) {
    if ((typeof input.text === "string") === (typeof input.artifactId === "string")) throw Error("请提供text或artifactId中的一个"); let markdown = input.text;
    if (input.artifactId) { let offset = 0; const parts = [], decoder = new TextDecoder("utf-8", { fatal: true }); for (;;) { cancelled(context); const part = await room.artifacts.read(input.artifactId, { offset, length: 256 * 1024 }); if (!/\.(md|markdown|txt)$/i.test(part.item.name)) throw Error("此功能只接收Markdown或纯文本；其他格式先用open-document和convert-document"); parts.push(decoder.decode(part.data, { stream: true })); offset = part.nextOffset; if (part.eof) { parts.push(decoder.decode()); break; } } markdown = parts.join(""); }
    await context.report?.("正在排版和生成文档…"); const artifact = await createConvertedArtifact(markdown, Core.cleanName(input.name || "文档"), input.format, context); await refreshLibrary(); return { name: artifact.name, mimeType: artifact.mimeType, size: artifact.size, artifacts: [artifact.id] };
  }
  function highlightMatch(query, offset = 0) {
    for (const mark of ui.preview.querySelectorAll("mark.searchHighlight")) mark.replaceWith(document.createTextNode(mark.textContent));
    ui.preview.normalize();
    const walker = document.createTreeWalker(ui.preview, NodeFilter.SHOW_TEXT); let node;
    const wanted = query.toLocaleLowerCase();
    let skip = Math.max(0, selected().markdown.slice(0, offset).toLocaleLowerCase().split(wanted).length - 1);
    while ((node = walker.nextNode())) {
      if (node.parentElement.closest("script,style,summary")) continue;
      const text = node.textContent.toLocaleLowerCase(); let index = text.indexOf(wanted);
      while (index >= 0 && skip > 0) { skip--; index = text.indexOf(wanted, index + wanted.length); }
      if (index < 0) continue;
      const range = document.createRange(); range.setStart(node, index); range.setEnd(node, index + query.length);
      const mark = document.createElement("mark"); mark.className = "searchHighlight"; range.surroundContents(mark); mark.scrollIntoView({ block: "center" });
      setStatus("已在阅读视图中标出匹配文字"); return;
    }
    setStatus("匹配位于文档标记中，可转换为Markdown查看原文");
  }
  function showFindResult(result) {
    ui.findResults.replaceChildren(); state.findCursor = result.nextCursor; ui.findNext.hidden = !result.nextCursor;
    if (!result.matches.length) { const p = document.createElement("p"); p.textContent = "没有找到匹配文字。扫描图片中的文字需要先做OCR。"; ui.findResults.append(p); }
    for (const match of result.matches) { const b = document.createElement("button"); b.type = "button"; b.className = "findMatch"; b.textContent = `${match.page ? "第" + match.page + "页 · " : match.address ? match.sheetName + " · " + match.address + " · " : ""}${match.snippet}`; b.onclick = () => void runUi(async context => { const item = selected(); if (match.page) await navigate(item.id, { page: match.page }, context); else if (match.address) { const { bounds } = reader.sheet(item, match.sheetIndex); await navigate(item.id, { sheetIndex: match.sheetIndex, rowPage: Math.floor((match.row - 1 - (bounds?.s.r || 0)) / 100), columnPage: Math.floor((XLSX.utils.decode_col(match.column) - (bounds?.s.c || 0)) / 40) }, context); } if (!match.page && !match.address) highlightMatch(result.query, match.offset); else setStatus("已定位到匹配文字所在的页面或表格区域"); }); ui.findResults.append(b); }
  }
  async function registerActions() {
    if (!room.actions) return;
    const write = operation => (input, context) => locked(ctx => operation(input, ctx), context);
    await room.actions.register("list-documents", input => library.list(input));
    await room.actions.register("list-received", input => library.received(input));
    await room.actions.register("list-artifacts", () => room.artifacts.list());
    await room.actions.register("open-document", write(async (input, context) => { if (Boolean(input.documentId) === Boolean(input.artifactId)) throw Error("请提供documentId或artifactId中的一个"); return input.artifactId ? openArtifact(input.artifactId, context) : activate(input.documentId, null, context); }));
    await room.actions.register("get-document", write((input) => withDocument(input.documentId, item => metadata(item, input))));
    await room.actions.register("read-document", write((input, context) => withDocument(input.documentId, item => reader.read(item, input, context))));
    await room.actions.register("read-sheet", write(input => withDocument(input.documentId, item => reader.readSheet(item, input))));
    await room.actions.register("read-cell", write(input => withDocument(input.documentId, item => reader.readCell(item, input))));
    await room.actions.register("find-text", write((input, context) => withDocument(input.documentId, item => reader.find(item, input, context))));
    await room.actions.register("navigate", write((input, context) => { const { documentId, ...patch } = input; return navigate(documentId, patch, context); }));
    await room.actions.register("close-document", write(async input => { await closeDocument(input.documentId); return { closed: input.documentId }; }));
    await room.actions.register("remove-document", write((input, context) => removeDocument(input.documentId, context)));
    await room.actions.register("convert-markdown", write(convertMarkdown));
    await room.actions.register("convert-document", write(convertDocument));
    await room.actions.register("export-original", write((input, context) => originalArtifact(input.documentId, context)));
  }
  ui.openFile.onclick = openFile; ui.openFromWelcome.onclick = openFile; ui.convertButton.onclick = convert;
  ui.closeDocument.onclick = () => { if (state.activeId) void runUi(() => closeDocument(state.activeId)); };
  ui.stopWork.onclick = () => { if (state.work) { state.work.stopped = true; setStatus("正在停止。若正在排版，会在当前步骤结束后返回；原文档保留。"); } };
  ui.openReceived.onclick = () => void runUi(context => openArtifact(ui.receivedSelect.value, context));
  ui.openResult.onclick = () => { if (state.lastArtifact) void runUi(context => openArtifact(state.lastArtifact.id, context)); };
  ui.exportOriginal.onclick = () => { if (selected()) void runUi(async context => { const saved = await exportFile(selected().id, selected().name, context); setStatus(saved ? `已保存原文件 ${selected().name}` : "已取消保存原文件"); }); };
  for (const [id, view] of [["openDocumentsTab", "open"], ["allDocumentsTab", "all"]]) ui[id].onclick = () => { state.libraryView = view; state.libraryOffset = 0; renderLibrary(); };
  ui.documentSearch.oninput = () => { state.libraryOffset = 0; renderLibrary(); }; ui.libraryPrevious.onclick = () => { state.libraryOffset = Math.max(0, state.libraryOffset - 20); renderLibrary(); }; ui.libraryNext.onclick = () => { state.libraryOffset += 20; renderLibrary(); };
  ui.cancelDelete.onclick = () => ui.deleteDialog.close(); ui.confirmDelete.onclick = () => void runUi(async context => { if (state.pendingRemove) await removeDocument(state.pendingRemove, context); ui.deleteDialog.close(); state.pendingRemove = null; });
  const move = patch => { if (selected()) void runUi(context => navigate(selected().id, patch, context)); };
  ui.previousPage.onclick = () => move({ page: selected().page - 1 }); ui.nextPage.onclick = () => move({ page: selected().page + 1 });
  ui.goToPage.onclick = () => move({ page: Number(ui.pageNumber.value) }); ui.pageNumber.onkeydown = event => { if (event.key === "Enter") { event.preventDefault(); ui.goToPage.click(); } };
  ui.sheetPicker.onchange = () => move({ sheetIndex: Number(ui.sheetPicker.value) });
  ui.previousRows.onclick = () => move({ rowPage: selected().rowPage - 1 }); ui.nextRows.onclick = () => move({ rowPage: selected().rowPage + 1 });
  ui.previousColumns.onclick = () => move({ columnPage: selected().columnPage - 1 }); ui.nextColumns.onclick = () => move({ columnPage: selected().columnPage + 1 });
  ui.zoomOut.onclick = () => move({ zoom: Math.max(.5, Math.round((selected().zoom - .25) * 4) / 4) }); ui.zoomIn.onclick = () => move({ zoom: Math.min(2.5, Math.round((selected().zoom + .25) * 4) / 4) }); ui.fitPage.onclick = () => move({ fitWidth: !selected().fitWidth, zoom: 1 });
  ui.wordView.onchange = () => move({ wordView: ui.wordView.value }); ui.encodingSelect.onchange = () => move({ encoding: ui.encodingSelect.value });
  const findUi = cursor => { if (selected()) void runUi(async context => showFindResult(await reader.find(selected(), { query: ui.findInput.value, ...(cursor ? { cursor } : {}) }, context))); };
  ui.findButton.onclick = () => findUi(null); ui.findNext.onclick = () => findUi(state.findCursor); ui.findInput.onkeydown = event => { if (event.key === "Enter") { event.preventDefault(); findUi(null); } };
  function inspectCell(target) {
    const cell = target.closest("td[data-cell]"); if (!cell || state.busy || selected()?.kind !== "xlsx") return;
    const item = selected(), source = item.workbook.Sheets[item.workbook.SheetNames[item.sheetIndex]][cell.dataset.cell];
    byId("cellAddress").textContent = `${item.workbook.SheetNames[item.sheetIndex]} · ${cell.dataset.cell}`;
    byId("cellValue").value = source ? String(source.w ?? XLSX.utils.format_cell(source) ?? "") : "";
    byId("cellFormula").textContent = source?.f ? `保存的公式（不在此重算）：\n=${source.f}` : ""; byId("cellFormula").hidden = !source?.f;
    byId("cellDialog").showModal();
  }
  byId("closeCell").onclick = () => byId("cellDialog").close();
  ui.preview.addEventListener("click", event => { if (event.target.closest("a")) event.preventDefault(); inspectCell(event.target); });
  ui.preview.addEventListener("keydown", event => { if ((event.key === "Enter" || event.key === " ") && event.target.matches("td[data-cell]")) { event.preventDefault(); inspectCell(event.target); } });
  let scrollSave;
  ui.preview.addEventListener("scroll", () => { const item = selected(); if (state.busy || !item || !["md", "docx"].includes(item.kind)) return; const span = ui.preview.scrollHeight - ui.preview.clientHeight; if (span <= 0) return; item.scrollProgress = ui.preview.scrollTop / span; const id = item.id, scrollProgress = item.scrollProgress; clearTimeout(scrollSave); scrollSave = setTimeout(() => { void library.setPosition(id, { scrollProgress }).catch(error => setStatus(`阅读进度未保存：${error.message}`, true)); }, 180); });
  window.addEventListener("beforeunload", () => { clearPreviewResources(); void release(selected()); });
  ready = (async () => {
    updateBusy(true); const info = await room.getInfo(), maxBytes = Number(info?.limits?.directBinaryBytes) || 64 * 1024 ** 2;
    library = await DocumentLibrary.create({ db: room.db, blobs: room.blobs, storage: room.storage, inspect: inspectDocument, maxBytes }).init();
    reader = DocumentReader.create({ Core, XLSX, toPlain: markdown => new DOMParser().parseFromString(safeHtml(marked.parse(markdown)), "text/html").body.textContent });
    await refreshLibrary(); const saved = await library.getActive(), active = state.documents.find(item => item.id === saved) || state.documents[0];
    if (active) { try { await activate(active.id); } catch (error) { setStatus(`上次文档未能恢复：${error.message}。可在全部文档中重试，或打开其他文件。`, true); } } else await renderActive();
    await registerActions(); updateBusy(false); updateHeader(); updateSheetNavigation(); document.documentElement.dataset.roomReady = "true";
  })().catch(error => { document.documentElement.dataset.roomError = error.message; setStatus(`初始化失败：${error.message}。文档未被自动删除，可重新打开房间重试。`, true); throw error; });
  ready.catch(() => {});
})();
