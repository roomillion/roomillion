"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fsp = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const { EXAMPLE_CATALOG, resolveExamplePackages } = require("../src/main/example-catalog.cjs");
const { validateManifest } = require("../src/main/manifest.cjs");
const { extractAndValidate, packDirectory } = require("../src/main/room-package.cjs");

const projectRoot = path.resolve(__dirname, "..");

test("public sources and all distribution configs contain only the nine approved examples", async () => {
  const approvedIds = [
    "ai-debate", "ai-model-benchmark", "audio-analysis", "browser", "document-workbench", "inventory", "markdown-reader", "meeting-actions", "offline-3d-collector"
  ];
  assert.deepEqual(EXAMPLE_CATALOG.map((example) => example.id).sort(), approvedIds);
  const sourceEntries = await fsp.readdir(path.join(projectRoot, "examples"), { withFileTypes: true });
  assert.deepEqual(sourceEntries.map((entry) => entry.name).sort(), approvedIds);
  assert.ok(sourceEntries.every((entry) => entry.isDirectory() && !entry.isSymbolicLink()));
  const approvedPackages = approvedIds.map((id) => `${id}.room`);
  const configs = [
    require("../package.json").build,
    require("../build/electron-builder.installer.cjs"),
    require("../build/electron-builder.portable-folder.cjs"),
    require("../build/electron-builder.linux.cjs")
  ];
  for (const config of configs) {
    const resources = config.extraResources.filter((entry) => entry.to === "examples");
    assert.equal(resources.length, 1);
    assert.equal(resources[0].from, "resources/examples");
    assert.deepEqual([...resources[0].filter].sort(), approvedPackages);
  }
});

test("example catalog exposes nine unique portable rooms", async () => {
  assert.equal(EXAMPLE_CATALOG.length, 9);
  assert.equal(new Set(EXAMPLE_CATALOG.map((item) => item.id)).size, EXAMPLE_CATALOG.length);
  assert.equal(new Set(EXAMPLE_CATALOG.map((item) => item.roomId)).size, EXAMPLE_CATALOG.length);
  for (const example of EXAMPLE_CATALOG) {
    const sourceRoot = path.join(projectRoot, "examples", example.id);
    const manifest = validateManifest(JSON.parse(await fsp.readFile(path.join(sourceRoot, "manifest.json"), "utf8")));
    assert.equal(manifest.id, example.roomId);
    assert.equal(manifest.name, example.name);
    assert.ok(manifest.actions?.length > 0, `${example.id} must expose callable assistant actions`);
    assert.deepEqual(manifest.permissions.network, []);
    for (const requiredFile of ["app/index.html", "app/styles.css", "app/app.js"]) {
      assert.equal((await fsp.stat(path.join(sourceRoot, ...requiredFile.split("/")))).isFile(), true);
    }
    const program = (await Promise.all(["index.html", "styles.css", "app.js"].map((file) =>
      fsp.readFile(path.join(sourceRoot, "app", file), "utf8")
    ))).join("\n");
    assert.doesNotMatch(program, /https?:\/\//i, `${example.id} must not reference remote resources`);
    if (program.includes("room.db.")) assert.equal(manifest.permissions.database, "private");
    if (program.includes("room.files.pickText")) assert.ok(manifest.permissions.files?.includes("pick"));
    if (program.includes("room.files.pickBinary") || program.includes("room.files.openBinary")) {
      assert.ok(manifest.permissions.files?.includes("pick"));
    }
    if (program.includes("room.files.exportText")) assert.ok(manifest.permissions.files?.includes("export"));
    if (program.includes("room.largeText.")) assert.ok(manifest.permissions.files?.includes("largeText"));
    if (program.includes("room.ai.generate")) assert.ok(manifest.permissions.ai?.roles?.length);
    if (program.includes("room.browser.")) assert.ok(manifest.permissions.browser?.includes("navigate"));
    if (example.id === "browser") {
      assert.deepEqual(manifest.permissions.browser, ["navigate", "read", "download"]);
      assert.equal(manifest.permissions.database, "private");
      assert.match(program, /room\.browser\.setViewport/);
      assert.match(program, /await reportViewport\(\)/);
      assert.match(program, /room\.browser\.onStateChanged/);
      assert.match(program, /room\.browser\.onPermissionRequest/);
      assert.doesNotMatch(program, /<iframe|<webview|fetch\(|XMLHttpRequest/i);
    }
    if (example.id === "ai-debate") {
      assert.match(program, /room\.ai\.listModels/);
      assert.match(program, /room\.ai\.generate\(prompt, \{ profileId, requestId,/);
      assert.deepEqual(manifest.actions.map(action => action.id), ["list-models", "configure", "run-debate", "get-debate", "resume-debate", "export", "list-debates", "read-message", "select-debate", "replace-models", "new-debate", "pause", "submit-human", "remove-debate"]);
      assert.doesNotMatch(program, /apiKey|baseUrl|fetch\(|EventSource/);
      assert.ok(manifest.permissions.files.includes("export"));
    }
    if (example.id === "ai-model-benchmark") {
      assert.equal(manifest.permissions.database, "private");
      assert.ok(manifest.permissions.ai.roles.includes("general"));
      assert.ok(manifest.permissions.ai.roles.includes("vision"));
      assert.match(program, /room\.ai\.listModels/);
      const benchmarkCore = await fsp.readFile(path.join(sourceRoot, "app/benchmark-core.js"), "utf8");
      assert.match(benchmarkCore, /ai\.generate\(result\.item\.prompt/);
      assert.match(benchmarkCore, /images, maxTokens/);
      assert.ok(manifest.actions.some(action => action.id === "run"));
      assert.ok(manifest.actions.some(action => action.id === "resume"));
      assert.ok(manifest.actions.some(action => action.id === "compare"));
      assert.ok(manifest.permissions.files.includes("export"));
      assert.match(program, /CREATE TABLE IF NOT EXISTS benchmark_runs/);
      assert.match(program, /CREATE TABLE IF NOT EXISTS benchmark_custom_cases/);
      assert.match(program, /suite_version/);
      assert.match(program, /zhibian-benchmark-case@1/);
      assert.match(program, /resultDetailDialog/);
      assert.match(program, /customCaseDialog/);
      assert.ok(manifest.permissions.files.includes("pick"));
      assert.doesNotMatch(program, /apiKey|baseUrl|EventSource/);
    }
    if (example.id === "offline-3d-collector") {
      assert.deepEqual(manifest.hostModules, ["graphics.three@1", "physics.rapier@1", "game.input@1", "game.audio@1", "game.assets@1"]);
      assert.match(program, /window\.RAPIER\.init/);
    }
    if (example.id === "document-workbench") {
      assert.ok(manifest.hostModules.includes("document.pdf.view@1"));
      assert.ok(manifest.hostModules.includes("document.word.read@1"));
      assert.ok(manifest.hostModules.includes("document.word.write@1"));
      assert.ok(manifest.hostModules.includes("document.spreadsheet@1"));
      assert.ok(manifest.permissions.files.includes("export"));
      assert.match(program, /room\.documents\.markdownToPdf/);
      assert.match(program, /room\.files\.pickBinary/);
    }
    if (example.id === "audio-analysis") {
      assert.ok(manifest.permissions.ai.roles.includes("audio"));
      assert.ok(manifest.permissions.ai.roles.includes("general"));
      assert.ok(manifest.permissions.files.includes("pick"));
      assert.ok(manifest.permissions.files.includes("export"));
      assert.match(program, /room\.ai\.listModels/);
      const audioCore = await fsp.readFile(path.join(sourceRoot, "app/audio-core.js"), "utf8");
      assert.match(audioCore, /audio: \[\{ blobId: source\.id \}\]/);
      assert.match(audioCore, /CREATE TABLE IF NOT EXISTS audio_runs/);
      assert.match(program, /supportsAudio/);
      assert.match(program, /room\.files\.openBinary\(\{ extensions: AUDIO_EXTENSIONS, maxBytes: state\.maxAudioBytes \}\)/);
      assert.match(program, /room\.files\.readBinary\(/);
      assert.match(program, /room\.files\.closeBinary\(/);
      assert.match(program, /room\.files\.exportText\(output\.name, output\.text\)/);
      assert.deepEqual(manifest.actions.map(action => action.id), ["list-models", "list-audio", "import-audio", "analyze", "list-results", "get-result", "export", "remove-result", "remove-audio"]);
      assert.doesNotMatch(program, /apiKey|baseUrl|fetch\(|EventSource/);
    }
    if (example.id === "markdown-reader") {
      assert.equal(manifest.permissions.database, "private");
      for (const key of ["pick", "export", "directoryRead", "directoryWrite"]) {
        assert.ok(manifest.permissions.files.includes(key), `files 权限缺少 ${key}`);
      }
      assert.equal(manifest.permissions.ai, undefined);
      for (const moduleId of ["document.markdown@1", "diagram.mermaid@1", "security.sanitize@1"]) {
        assert.ok(manifest.hostModules.includes(moduleId), `hostModules 缺少 ${moduleId}`);
      }
      assert.match(program, /marked\.parse/);
      assert.match(program, /DOMPurify\.sanitize/);
      assert.match(program, /mermaid\.initialize/);
      assert.match(program, /mermaid\.render/);
      assert.match(program, /room\.files\.pickBinary\(\{ extensions: MARKDOWN_EXTENSIONS \}\)/);
      assert.match(program, /room\.files\.openDirectory\(\{ mode: "readwrite" \}\)/);
      assert.match(program, /room\.files\.listDirectory\(/);
      assert.match(program, /room\.files\.readDirectoryFile\(/);
      assert.match(program, /room\.files\.writeDirectoryFile\(state\.grant\.id, state\.source\.relativePath, text\)/);
      assert.match(program, /room\.files\.exportText\(state\.source\.name, text\)/);
      assert.doesNotMatch(program, /apiKey|baseUrl|fetch\(|EventSource/);
    }
  }
});

test("every example packs and passes the cross-platform room contract", async (t) => {
  const tempRoot = await fsp.mkdtemp(path.join(os.tmpdir(), "zhibian-examples-test-"));
  t.after(() => fsp.rm(tempRoot, { recursive: true, force: true }));
  for (const example of EXAMPLE_CATALOG) {
    const packagePath = path.join(tempRoot, example.packageName);
    await packDirectory(path.join(projectRoot, "examples", example.id), packagePath);
    const extracted = await extractAndValidate(packagePath, path.join(tempRoot, `extract-${example.id}`));
    assert.equal(extracted.manifest.id, example.roomId);
    assert.equal(extracted.packageInfo.portability.status, "portable");
    assert.deepEqual(extracted.packageInfo.portability.targets, ["win32-x64", "linux-x64"]);
  }
});

test("example package resolver keeps private paths out of public metadata", () => {
  const source = resolveExamplePackages({ isPackaged: false, appPath: "C:\\workbench", resourcesPath: "C:\\ignored" });
  const packaged = resolveExamplePackages({ isPackaged: true, appPath: "/ignored", resourcesPath: "/opt/zhibian/resources" });
  const sourceInventory = source.find((item) => item.id === "inventory");
  const packagedInventory = packaged.find((item) => item.id === "inventory");
  assert.equal(sourceInventory.packagePath, path.join("C:\\workbench", "resources", "examples", "inventory.room"));
  assert.equal(packagedInventory.packagePath, path.join("/opt/zhibian/resources", "examples", "inventory.room"));
  assert.equal(Object.hasOwn(sourceInventory, "packageName"), false);
});
