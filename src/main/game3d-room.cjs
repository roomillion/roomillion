"use strict";

const { expandHostModules, getRoomModule } = require("./room-module-catalog.cjs");

const GAME3D_GENRES = Object.freeze(["collector", "maze", "runner"]);
const GAME3D_DIFFICULTIES = Object.freeze(["easy", "normal", "hard"]);
const GAME3D_THEMES = Object.freeze({
  forest: Object.freeze({ background: "#bfe3d0", ground: "#5f8f68", primary: "#f4f0c8", accent: "#ffcc4d", obstacle: "#365c45" }),
  neon: Object.freeze({ background: "#090b24", ground: "#191c45", primary: "#53f5ff", accent: "#ff4fd8", obstacle: "#343879" }),
  sand: Object.freeze({ background: "#efd9a9", ground: "#bd8c55", primary: "#fff0c2", accent: "#39b8a7", obstacle: "#805b3f" }),
  ice: Object.freeze({ background: "#d8f4ff", ground: "#8bc9dc", primary: "#ffffff", accent: "#ff6f91", obstacle: "#4a8fa8" })
});
const GAME3D_HOST_MODULES = Object.freeze(expandHostModules([
  "graphics.three@1",
  "physics.rapier@1",
  "game.input@1",
  "game.audio@1",
  "game.assets@1"
]));

function clamp(value, minimum, maximum, fallback) {
  const number = Number(value);
  return Number.isFinite(number) ? Math.min(maximum, Math.max(minimum, number)) : fallback;
}

function cleanText(value, maximum) {
  return String(value || "").trim().slice(0, maximum);
}

function isGame3dPrompt(prompt) {
  const text = String(prompt || "");
  const says3d = /(?:\b3d\b|三维|立体|three\.js|webgl)/i.test(text);
  const saysGame = /(?:游戏|闯关|迷宫|跑酷|收集|躲避|game|runner|maze|collector)/i.test(text);
  return says3d && saysGame;
}

function validateGame3dDefinition(input) {
  if (!input || typeof input !== "object" || Array.isArray(input)) throw new Error("3D 游戏定义必须是对象");
  const name = cleanText(input.name, 60);
  const description = cleanText(input.description, 240);
  const instructions = cleanText(input.instructions, 240) || "使用 WASD 或方向键移动，空格键跳跃，收集全部能量晶体。";
  if (!name) throw new Error("3D 游戏定义缺少名称");
  const genre = GAME3D_GENRES.includes(input.genre) ? input.genre : "collector";
  const difficulty = GAME3D_DIFFICULTIES.includes(input.difficulty) ? input.difficulty : "normal";
  const theme = Object.hasOwn(GAME3D_THEMES, input.theme) ? input.theme : "forest";
  const defaults = difficulty === "easy"
    ? { speed: 5.8, jump: 7.2, obstacles: 7, collectibles: 6, time: 180 }
    : difficulty === "hard"
      ? { speed: 6.8, jump: 7.8, obstacles: 19, collectibles: 12, time: 90 }
      : { speed: 6.2, jump: 7.5, obstacles: 12, collectibles: 8, time: 120 };
  const player = {
    speed: clamp(input.player?.speed, 3.5, 9, defaults.speed),
    jumpForce: clamp(input.player?.jumpForce, 4, 12, defaults.jump)
  };
  const level = {
    size: Math.round(clamp(input.level?.size, 16, 48, 28)),
    obstacleCount: Math.round(clamp(input.level?.obstacleCount, 4, 30, defaults.obstacles)),
    collectibleCount: Math.round(clamp(input.level?.collectibleCount, 3, 20, defaults.collectibles)),
    timeLimitSeconds: Math.round(clamp(input.level?.timeLimitSeconds, 45, 300, defaults.time))
  };
  const seed = cleanText(input.seed, 80) || `${name}-${genre}-${difficulty}`;
  return Object.freeze({
    kind: "game3d",
    name,
    description,
    genre,
    difficulty,
    theme,
    palette: GAME3D_THEMES[theme],
    instructions,
    seed,
    player: Object.freeze(player),
    level: Object.freeze(level),
    hostModules: GAME3D_HOST_MODULES
  });
}

function validateAiGame3dDefinition(input) {
  if (!input || typeof input !== "object" || Array.isArray(input)) throw new Error("AI 3D 游戏定义必须是 JSON 对象");
  if (typeof input.name !== "string" || !input.name.trim()) throw new Error("AI 3D 游戏定义缺少名称");
  if (typeof input.description !== "string" || input.description.trim().length < 4) throw new Error("AI 3D 游戏说明过短");
  if (!GAME3D_GENRES.includes(input.genre)) throw new Error("genre 只能是 collector、maze 或 runner");
  if (!GAME3D_DIFFICULTIES.includes(input.difficulty)) throw new Error("difficulty 只能是 easy、normal 或 hard");
  if (!Object.hasOwn(GAME3D_THEMES, input.theme)) throw new Error("theme 只能是 forest、neon、sand 或 ice");
  if (typeof input.instructions !== "string" || input.instructions.trim().length < 4) throw new Error("AI 3D 游戏缺少操作说明");
  for (const [name, value] of Object.entries({
    "player.speed": input.player?.speed,
    "player.jumpForce": input.player?.jumpForce,
    "level.size": input.level?.size,
    "level.obstacleCount": input.level?.obstacleCount,
    "level.collectibleCount": input.level?.collectibleCount,
    "level.timeLimitSeconds": input.level?.timeLimitSeconds
  })) {
    if (!Number.isFinite(Number(value))) throw new Error(`${name} 必须是数值`);
  }
  return validateGame3dDefinition(input);
}

function evaluateGame3dQuality(definition, prompt) {
  const text = String(prompt || "");
  const checks = {
    hasDescription: definition.description.length >= 4,
    hasInstructions: definition.instructions.length >= 4,
    requestedMaze: !/(?:迷宫|maze)/i.test(text) || definition.genre === "maze",
    requestedRunner: !/(?:跑酷|runner)/i.test(text) || definition.genre === "runner",
    offlineRuntime: GAME3D_HOST_MODULES.every((moduleId) => definition.hostModules.includes(moduleId)),
    boundedLevel: definition.level.obstacleCount <= 30 && definition.level.collectibleCount <= 20
  };
  const names = {
    hasDescription: "游戏说明过短",
    hasInstructions: "缺少操作说明",
    requestedMaze: "明确要求迷宫但 genre 不是 maze",
    requestedRunner: "明确要求跑酷但 genre 不是 runner",
    offlineRuntime: "缺少内置 3D 运行模块",
    boundedLevel: "关卡规模超过第一版安全上限"
  };
  const issues = Object.entries(checks).filter(([, passed]) => !passed).map(([key]) => names[key]);
  return Object.freeze({ passed: issues.length === 0, checks: Object.freeze(checks), issues: Object.freeze(issues) });
}

function parseGame3dDefinition(text) {
  if (typeof text !== "string" || text.length > 100_000) throw new Error("3D 游戏定义文件无效");
  const match = text.trim().match(/^window\.GAME_DEFINITION\s*=\s*(\{[\s\S]*\})\s*;?$/);
  if (!match) throw new Error("当前房间不是可安全修改的 3D 游戏房间");
  return validateGame3dDefinition(JSON.parse(match[1]));
}

function moduleScripts() {
  return GAME3D_HOST_MODULES.flatMap((moduleId) => getRoomModule(moduleId).assets
    .filter((asset) => asset.type === "script")
    .map((asset) => `  <script src="/_modules/${moduleId}/${asset.publicName}"></script>`)).join("\n");
}

function template(name) { return require("node:fs").readFileSync(require("node:path").join(__dirname, "room-templates", "game3d", name), "utf8"); }
function generatedGame3dIndexHtml() { return template("index.html").replace("<!-- MODULES -->", moduleScripts()); }
function generatedGame3dStyles() { return template("styles.css"); }
function generatedGame3dAppJs() { return template("game-state.js") + "\n" + template("app.js"); }

module.exports = {
  GAME3D_DIFFICULTIES,
  GAME3D_GENRES,
  GAME3D_HOST_MODULES,
  GAME3D_THEMES,
  evaluateGame3dQuality,
  generatedGame3dAppJs,
  generatedGame3dIndexHtml,
  generatedGame3dStyles,
  isGame3dPrompt,
  parseGame3dDefinition,
  validateAiGame3dDefinition,
  validateGame3dDefinition
};
