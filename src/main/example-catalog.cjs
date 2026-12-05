"use strict";

const path = require("node:path");

const EXAMPLE_CATALOG = Object.freeze([
  Object.freeze({
    id: "inventory",
    roomId: "cn.zhibian.example.inventory",
    name: "物资台账",
    icon: "资",
    description: "按单位管理库存和补货预警，支持编辑、CSV 预检与中断续导；管家可整理物资、生成库存分析和清单。",
    capabilities: Object.freeze(["库存预警", "CSV 导入导出", "AI 分析", "管家调用"]),
    packageName: "inventory.room"
  }),
  Object.freeze({
    id: "browser",
    roomId: "cn.zhibian.example.browser",
    name: "千万间浏览器",
    icon: "览",
    description: "保存和恢复标签，搜索整理收藏与历史，阅读和导出网页正文；管家可浏览、查找和下载，网页仍与房间数据隔离。",
    capabilities: Object.freeze(["多标签与恢复", "正文阅读与导出", "收藏历史搜索", "管家调用", "受控下载"]),
    packageName: "browser.room"
  }),
  Object.freeze({
    id: "meeting-actions",
    roomId: "cn.zhibian.example.meeting-actions",
    name: "会议行动项",
    icon: "会",
    description: "记录、编辑并批量推进行动项，按负责人和期限筛选；未明确的信息可留空，管家可生成清单与推进简报。",
    capabilities: Object.freeze(["进度与期限", "批量操作", "CSV / Markdown", "管家调用"]),
    packageName: "meeting-actions.room"
  }),
  Object.freeze({
    id: "ai-debate",
    roomId: "cn.zhibian.example.ai-debate",
    name: "AI 辩论场",
    icon: "辩",
    description: "AI 与人类辩手交替发言，支持暂停恢复、明确更换模型和历史查找；管家可推进人工回合、分段读取并导出完整记录。",
    capabilities: Object.freeze(["多模型与人类辩手", "暂停恢复与草稿", "裁判评审", "历史搜索分页", "完整记录导出", "管家接口"]),
    packageName: "ai-debate.room"
  }),
  Object.freeze({
    id: "ai-model-benchmark",
    roomId: "cn.zhibian.example.ai-model-benchmark",
    name: "AI模型能力测试",
    icon: "测",
    description: "用固定题目与明确规则比较模型，保留完整回答；支持停止继续、历史对比、报告导出和管家操作。",
    capabilities: Object.freeze(["聊天与图片评测", "自定义规则", "停止与继续", "历史比较", "完整报告", "管家接口"]),
    packageName: "ai-model-benchmark.room"
  }),
  Object.freeze({
    id: "audio-analysis",
    roomId: "cn.zhibian.example.audio-analysis",
    name: "音频分析室",
    icon: "音",
    description: "保存与试听音频，分析音乐或转写会议；结果可查历史、停止重试，由管家导入音频并导出完整记录。",
    capabilities: Object.freeze(["音乐分析", "会议转写", "试听与历史", "停止与重试", "管家接口", "导出 Markdown"]),
    packageName: "audio-analysis.room"
  }),
  Object.freeze({
    id: "offline-3d-collector",
    roomId: "cn.zhibian.example.offline-3d-collector",
    name: "离线 3D 晶体挑战",
    icon: "游",
    description: "离线探索并收集晶体，支持自动暂停、进度恢复、难度画质设置和成绩导出；管家可查看关卡、实际移动和管理成绩。",
    capabilities: Object.freeze(["离线 3D 与物理碰撞", "进度恢复", "难度与画质", "键盘与触屏", "成绩导出", "管家操控"]),
    packageName: "offline-3d-collector.room",
    template: "game3d"
  }),
  Object.freeze({
    id: "document-workbench",
    roomId: "cn.zhibian.example.document-workbench",
    name: "文档浏览与转换",
    icon: "文",
    description: "本地保存与浏览多种文档，接着上次位置阅读；全文查找、宽表翻页、格式转换，管家也能读取并导出内容。",
    capabilities: Object.freeze(["本地文档库与阅读恢复", "全文查找与表格分页", "Markdown / Word / PDF 转换", "表格与幻灯片提取", "管家读取与导出", "离线处理"]),
    packageName: "document-workbench.room"
  }),
  Object.freeze({
    id: "markdown-reader",
    roomId: "cn.zhibian.example.markdown-reader",
    name: "Markdown 阅读器",
    icon: "读",
    description: "极简阅读 Markdown，支持 Mermaid 图表渲染、源码视图一键切换、编辑与原位保存。",
    capabilities: Object.freeze(["大区域渲染阅读", "Mermaid 图表", "源码视图一键切换", "原位保存 / 另存"]),
    packageName: "markdown-reader.room"
  })
]);

function publicExample(example) {
  const { packageName: _packageName, template: _template, ...result } = example;
  return { ...result, capabilities: [...example.capabilities] };
}

function resolveExamplePackages({ isPackaged, resourcesPath, appPath }) {
  const packageRoot = isPackaged
    ? path.join(resourcesPath, "examples")
    : path.join(appPath, "resources", "examples");
  return EXAMPLE_CATALOG.map((example) => ({
    ...publicExample(example),
    packagePath: path.join(packageRoot, example.packageName)
  }));
}

module.exports = { EXAMPLE_CATALOG, publicExample, resolveExamplePackages };
