(function (root, factory) {
  "use strict";
  if (typeof module === "object" && module.exports) module.exports = factory(); else root.DocumentReader = factory();
})(typeof globalThis === "object" ? globalThis : this, function () {
  "use strict";
  function range(input = {}) { const offset = input.offset ?? 0, limit = input.limit ?? 8000; if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isInteger(limit) || limit < 1 || limit > 16000) throw Error("正文读取范围无效"); return { offset, limit }; }
  function chunk(text, input) { const { offset, limit } = range(input); return { output: text.slice(offset, offset + limit), characters: text.length, nextOffset: offset + limit < text.length ? offset + limit : null }; }
  const mdCell = value => String(value ?? "").replace(/\\/g, "\\\\").replace(/\|/g, "\\|").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/\r?\n/g, "<br>");
  const integer = (value, minimum, maximum, label) => { if (!Number.isSafeInteger(value) || value < minimum || value > maximum) throw Error(`${label}无效`); return value; };
  function create({ Core, XLSX, toPlain = value => value }) {
    function sheet(item, index = 0) { integer(index, 0, item.workbook.SheetNames.length - 1, "工作表编号"); const name = item.workbook.SheetNames[index], value = item.workbook.Sheets[name], bounds = value["!ref"] ? XLSX.utils.decode_range(value["!ref"]) : null; return { name, value, bounds }; }
    const cellValue = value => String(value ? value.w ?? XLSX.utils.format_cell(value) ?? "" : "");
    function cells(value) { return Object.keys(value).filter(key => /^[A-Z]+[1-9][0-9]*$/.test(key)).map(key => ({ key, ...XLSX.utils.decode_cell(key), value: cellValue(value[key]) })).sort((a, b) => a.r - b.r || a.c - b.c); }
    async function pageText(item, page) {
      if (item.kind === "pdf") { const result = await Core.pdfPageToMarkdown(item.pdf, page); return { text: result.markdown, missingTextLayer: !result.hasText }; }
      const shapes = await Core.loadSlide(item.presentation, page - 1, { textOnly: true }); return { text: shapes.filter(shape => shape.type === "text").map(shape => shape.text).join("\n\n"), missingTextLayer: false };
    }
    async function read(item, input = {}, context = {}) {
      context.throwIfCancelled?.(); let text, metadata = {};
      if (item.kind === "md" || item.kind === "docx") text = item.markdown;
      else if (item.kind === "pdf" || item.kind === "pptx") {
        const totalPages = item.kind === "pdf" ? item.pdf.numPages : item.presentation.slides.length, page = input.page ?? item.page ?? 1; integer(page, 1, totalPages, "页码");
        const result = await pageText(item, page); text = result.text; metadata = { page, totalPages, missingTextLayer: result.missingTextLayer, nextPage: page < totalPages ? page + 1 : null };
      } else throw Error("表格请用read-sheet读取区域，或read-cell读取完整单元格");
      context.throwIfCancelled?.(); if (input.format === "text") text = toPlain(text); else if (input.format && input.format !== "markdown") throw Error("读取格式应为markdown或text");
      return { documentId: item.id, name: item.name, kind: item.kind, format: input.format || "markdown", ...metadata, ...chunk(text, input) };
    }
    function readSheet(item, input = {}) {
      if (item.kind !== "xlsx") throw Error("这不是表格文档");
      const index = input.sheetIndex ?? item.sheetIndex ?? 0, current = sheet(item, index), { bounds } = current;
      const rowOffset = input.rowOffset ?? 0, columnOffset = input.columnOffset ?? 0, rowLimit = input.rowLimit ?? 20, columnLimit = input.columnLimit ?? 10;
      integer(rowOffset, 0, 2000000, "表格行偏移"); integer(columnOffset, 0, 20000, "表格列偏移"); integer(rowLimit, 1, 100, "读取行数"); integer(columnLimit, 1, 40, "读取列数");
      const totalRows = bounds ? bounds.e.r - bounds.s.r + 1 : 0, totalColumns = bounds ? bounds.e.c - bounds.s.c + 1 : 0;
      const rows = [], cellCharacters = [], columns = [], startColumn = (bounds?.s.c || 0) + columnOffset;
      for (let col = startColumn; bounds && col <= Math.min(bounds.e.c, startColumn + columnLimit - 1); col++) columns.push(XLSX.utils.encode_col(col));
      let budget = 0;
      for (let row = (bounds?.s.r || 0) + rowOffset; bounds && columns.length && row <= bounds.e.r && rows.length < rowLimit; row++) {
        const values = columns.map(column => cellValue(current.value[column + (row + 1)])), preview = values.map(value => value.slice(0, 160));
        if (!rows.length) while (preview.length > 1 && JSON.stringify(preview).length > 10000) { preview.pop(); values.pop(); columns.pop(); }
        const bytes = JSON.stringify(preview).length;
        if (rows.length && budget + bytes > 12000) break; budget += bytes; rows.push({ row: row + 1, values: preview }); cellCharacters.push(values.map(value => value.length));
      }
      return { documentId: item.id, sheetIndex: index, sheetName: current.name, totalRows, totalColumns, startRow: (bounds?.s.r || 0) + 1, startColumn: (bounds?.s.c || 0) + 1, columns, rows, cellCharacters, nextRowOffset: columns.length && rowOffset + rows.length < totalRows ? rowOffset + rows.length : null, nextColumnOffset: columnOffset + columns.length < totalColumns ? columnOffset + columns.length : null, note: "行列偏移相对已用区域。每格预览最多160字，cellCharacters给出全文字数；更长内容用read-cell。范围可能按结果容量缩小。" };
    }
    function readCell(item, input) {
      if (item.kind !== "xlsx") throw Error("这不是表格文档");
      const current = sheet(item, input.sheetIndex ?? item.sheetIndex ?? 0), row = integer(input.row, 1, 1048576, "单元格行号");
      if (typeof input.column !== "string" || !/^[A-Za-z]{1,3}$/.test(input.column) || XLSX.utils.decode_col(input.column.toUpperCase()) > 16383) throw Error("单元格列应为A到XFD");
      const address = input.column.toUpperCase() + row, cell = current.value[address];
      if (input.section && !["value", "formula"].includes(input.section)) throw Error("请选择读取value或formula");
      const text = input.section === "formula" ? String(cell?.f || "") : cellValue(cell);
      return { documentId: item.id, sheetName: current.name, address, section: input.section || "value", hasFormula: Boolean(cell?.f), ...chunk(text, input) };
    }
    async function extract(item, context = {}) {
      context.throwIfCancelled?.();
      if (["md", "docx"].includes(item.kind)) return { markdown: item.markdown, warnings: item.kind === "docx" ? ["Word仅提取主要文字结构，图片和复杂版式需核对。"] : [] };
      if (item.kind === "pdf") { const result = await Core.pdfToMarkdown(item.pdf, (page, total) => context.report?.(`正在提取PDF文字：${page}/${total}页`), context); return { ...result, warnings: result.missingPages ? [`${result.missingPages}页无文字层，未自动识别图像文字。`] : [] }; }
      const parts = [], warnings = [];
      if (item.kind === "pptx") {
        warnings.push("提取幻灯片文字，不包含图片文字、动画或原始版式。");
        for (let page = 1; page <= item.presentation.slides.length; page++) { context.throwIfCancelled?.(); parts.push(`## 幻灯片 ${page}\n\n${(await pageText(item, page)).text || "（本页没有可提取文字）"}`); await context.report?.(`正在提取幻灯片：${page}/${item.presentation.slides.length}`); await new Promise(resolve => setTimeout(resolve, 0)); }
      } else {
        warnings.push("表格提取保存的显示值，不重算公式；省略空行和全空列，保留源行号。宽表按单元格地址列出。");
        for (let index = 0; index < item.workbook.SheetNames.length; index++) {
          const current = sheet(item, index), entries = cells(current.value), columns = [...new Set(entries.map(cell => cell.c))].sort((a, b) => a - b);
          parts.push(`## ${mdCell(current.name)}\n`);
          if (!entries.length) { parts.push("（空工作表）\n\n"); continue; }
          if (columns.length > 40) { parts.push("| 单元格 | 内容 |\n| --- | --- |\n"); let done = 0; for (const cell of entries) { context.throwIfCancelled?.(); parts.push(`| ${cell.key} | ${mdCell(cell.value)} |\n`); if (++done % 100 === 0) await new Promise(resolve => setTimeout(resolve, 0)); } }
          else { parts.push(`| 行 | ${columns.map(col => XLSX.utils.encode_col(col)).join(" | ")} |\n| --- | ${columns.map(() => "---").join(" | ")} |\n`); const grouped = new Map(); for (const cell of entries) { if (!grouped.has(cell.r)) grouped.set(cell.r, new Map()); grouped.get(cell.r).set(cell.c, cell.value); } let done = 0; for (const [row, values] of grouped) { context.throwIfCancelled?.(); parts.push(`| ${row + 1} | ${columns.map(col => mdCell(values.get(col) || "")).join(" | ")} |\n`); if (++done % 100 === 0) await new Promise(resolve => setTimeout(resolve, 0)); } }
          context.throwIfCancelled?.(); await context.report?.(`已提取工作表：${current.name}`); parts.push("\n");
        }
      }
      return { markdown: parts.join(""), warnings };
    }
    async function* units(item) {
      if (["md", "docx"].includes(item.kind)) yield { text: item.markdown, location: {} };
      else if (["pdf", "pptx"].includes(item.kind)) { const total = item.kind === "pdf" ? item.pdf.numPages : item.presentation.slides.length; for (let page = 1; page <= total; page++) yield { ...await pageText(item, page), location: { page } }; }
      else for (let index = 0; index < item.workbook.SheetNames.length; index++) { const current = sheet(item, index); for (const cell of cells(current.value)) yield { text: cell.value, location: { sheetIndex: index, sheetName: current.name, address: cell.key, row: cell.r + 1, column: XLSX.utils.encode_col(cell.c) } }; }
    }
    async function find(item, input, context = {}) {
      const { query, limit = 20, cursor = { unit: 0, offset: 0 } } = input;
      if (typeof query !== "string" || !query.trim() || query.length > 200) throw Error("请输入1–200字的查找内容"); integer(limit, 1, 30, "匹配数量"); integer(cursor.unit, 0, Number.MAX_SAFE_INTEGER, "查找位置"); integer(cursor.offset, 0, Number.MAX_SAFE_INTEGER, "查找偏移");
      const pattern = new RegExp(query.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), input.caseSensitive ? "gu" : "giu"), matches = []; let index = 0, missingTextPages = 0;
      for await (const unit of units(item)) {
        context.throwIfCancelled?.(); if (unit.missingTextLayer) missingTextPages++; if (index++ < cursor.unit) continue; pattern.lastIndex = index - 1 === cursor.unit ? cursor.offset : 0;
        let match; while ((match = pattern.exec(unit.text))) { matches.push({ ...unit.location, offset: match.index, snippet: unit.text.slice(Math.max(0, match.index - 50), match.index + match[0].length + 100) }); if (matches.length >= limit) return { documentId: item.id, query, matches, nextCursor: { unit: index - 1, offset: pattern.lastIndex }, missingTextPages }; }
        if (index % 100 === 0) { await context.report?.(`已检查${index}个文本区段`); await new Promise(resolve => setTimeout(resolve, 0)); }
      }
      return { documentId: item.id, query, matches, nextCursor: null, missingTextPages };
    }
    return { read, readSheet, readCell, extract, find, sheet, cells };
  }
  return { create, chunk, mdCell };
});
