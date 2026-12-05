# Roomillion

[简体中文](README.md) | English

Roomillion is an offline-first desktop workbench. Its AI can create, revise, install, and share “Rooms”: small applications for office work, documents, data, and interactive tools. Rooms use controlled workbench APIs for files, storage, and AI. They cannot directly read system credentials or arbitrary files.

The current source version is 0.4.2. Windows x64 has an installer and two portable formats; generic Linux x64 is a technical preview. Each platform needs its own workbench build, but compatible .room packages can move between them. There is no publishable macOS build yet. This is still a technical preview, and the Linux build is not certification for any particular UOS release.

An independent [experimental Android Room host](android/README.md) is under development. It can import a subset of compatible Rooms and use AI to modify installed Rooms. It has not been officially released; creating new Rooms with AI is not yet supported on Android.

## Get started

When release assets are published, download them from the matching GitHub Release and verify the accompanying SHA-256 checksums. GitHub's automatically generated “Source code” archives are not runnable applications. Locally built release/ files are not stored in this repository.

| Platform | Artifact | Intended use |
| --- | --- | --- |
| Windows x64 | Roomillion-0.4.2-Setup.exe | Per-user installation with .room file association |
| Windows x64 | Roomillion-0.4.2-Portable-Folder.zip | Extract and run; data defaults to the extracted folder |
| Windows x64 | Roomillion-0.4.2-Portable.exe | Single-file portable build; data defaults to the user's application-data folder |
| Linux x64 | Roomillion-0.4.2-linux-x64.tar.xz and Roomillion-0.4.2-x86_64.AppImage | Generic technical preview; validate on the target distribution |

Windows binaries are currently unsigned. None of the three Windows formats requires Node.js, Git, SQLite, or npm packages on the target computer.

The extracted portable version stores workbench and Room data in Roomillion-data/ beside the application by default. On first launch, the single-file portable version lets you choose a data location; if you do not, it uses the current user's application-data folder. The installer also uses that folder. You can view or change the location under Settings → Room location. Copying the single executable alone does not carry your Rooms to another computer. For migration, export a Room with “Application + data” and import it on the other computer. API keys are encrypted by the operating system and must be configured again there.

When closing the workbench, you can quit or keep it running in the background. Background mode hides its windows while Rooms and AI tasks continue; the system tray restores the workbench.

To run from source (Node.js 22 or a newer compatible version):

    npm ci --cache .npm-cache
    npm run build:resources
    npm start

These commands are for development from source. Users of published packages do not need to install Node.js or npm.

## Architecture at a glance

```mermaid
flowchart LR
  UI["Workbench UI<br/>Chromium"] <-->|Controlled bridge| Host["Workbench main process<br/>Electron · bundled Node.js<br/>Permissions · AI gateway · Pi Agent"]
  Room["Isolated Room<br/>Chromium"] <-->|Room SDK · controlled bridge| Host
  Host --> Data["Local data and .room packages"]
  Host --> Models["User-configured AI models"]
```

- **Workbench main process:** Electron's bundled Node.js runtime manages windows, Room installation, permissions, storage, files, the AI gateway, and bundled Git. The Pi SDK-based Room development agent runs in the workbench too.
- **Workbench UI and Rooms:** Chromium renders the UI and each Room in an isolated context. Rooms request capabilities through the controlled Room SDK; they cannot call Node.js or Electron directly or read credentials.
- **Build and distribution:** Node.js, npm, and electron-builder build the workbench; published packages carry their own runtime. Rooms ship as .room packages and share the workbench's official modules.

## Rooms and AI

The desktop and Android workbenches include scheduled tasks: run once, at fixed minute intervals, daily, or weekly. A task can invoke a declared room action or give a self-contained request to the workbench AI assistant. You can edit, pause, run immediately, and review results. Schedules stay on the current device and are not shared in `.room` packages. The workbench must remain running; desktop background mode is supported. After a full exit or shutdown, due tasks resume when reopened, with missed occurrences coalesced into one run. Android power management can delay execution, and timing is not guaranteed after the app is killed or while background execution is restricted.

Rooms declare `permissions.schedules: ["manage"]` and obtain user consent before using `room.schedules.create/list/update/remove/runNow/cancel`. They can manage their own schedules and invoke their own declared and registered actions. Existing AI, network, and file permissions still apply.

The desktop source build now includes a Workbench Assistant. Describe a task and it finds installed Rooms with callable functions. For example, it can register inventory, generate a list, and pass it to the document Room to create a PDF. It uses your configured AI models, with model and thinking-level selection, local conversation history, file attachments, task progress, cancellation, and result saving. Ordinary operations run directly; deletion and sending data to external recipients require confirmation.

All eight built-in Rooms expose assistant functions. The assistant can select the two debater models and the judge, set a topic, run the debate, and generate a Markdown transcript. Paused or failed debates can continue from their saved records, with human turns, explicit model replacement, searchable history, and paged access to long speeches. Unfinished drafts are marked separately. It can also pass audio to Audio Analysis Studio, choose an audio model for music analysis or meeting transcription, read saved results, and export the full text. Model benchmarks support model and question selection, resuming unfinished work, history comparisons, full reports, and paged access to questions and answers. The document Room keeps local copies and reading positions, supports paged text and cell reads, searches documents, and publishes complete converted files; spreadsheets and presentations can also be extracted as Markdown. The Browser supports tab recovery, searchable bookmarks and history, page reading and full text export; its assistant functions can open pages, read text in chunks, follow links, find text, and request downloads. Offline 3D Crystal Challenge saves progress and scores, supports pause and resume, difficulty and graphics settings, and exposes real movement and score export. Browser and 3D are desktop-only; Android includes the other six built-in Rooms. Update older installed examples through the example library. Other Rooms need to expose function interfaces before the assistant can operate them; otherwise they remain available to open manually. These definitions travel with `.room` packages and can also be generated by the Room development agent. The experimental Android host also supports the Workbench Assistant with the same Room interfaces; its first version is intended for foreground use.

The workbench includes eight public example Rooms: Inventory Ledger, Meeting Action Items, Offline 3D Crystal Challenge, AI Debate Arena, AI Model Capability Benchmark, Roomillion Browser, Document Browser & Converter, and Audio Analysis Studio. They demonstrate private data, file import and export, 3D interaction, multiple models, document conversion, audio analysis, and controlled web browsing. Unpublished examples are not included in this repository or its distribution packages.

A Room can be exported as a .room package containing only the application or both the application and its data, with optional password protection. Legacy .zroom packages can still be imported; new exports use .room. Before installation, the workbench shows integrity and permission checks.

AI can choose among 39 pinned official modules. The workbench supplies these modules offline as shared resources; Rooms cannot install npm packages at runtime. A Room that needs Web dependencies outside the catalog must package the actual assets with exact versions and licenses. Rooms call configured generative, Embedding, Rerank, and “Intuition” models through the workbench gateway; Room code never receives their API keys. Batch AI, persistent directory grants, artifacts, and recoverable jobs are available to Rooms.

Each of Embedding, Rerank, and Intuition can hold multiple model connections, with a user-selected default for each category. Rooms can inspect sanitized model IDs and select another connection for a call, including comparing two Intuition models side by side.

Ordinary Rooms have no arbitrary network access. Roomillion Browser can visit websites only after the user enables workbench networking and grants its permissions. Web content remains isolated from the Room SDK, private data, and AI keys. Reading page text requires a separate grant and covers loaded, visible text from the current page, excluding canvas content, embedded pages, and content that has not loaded. Downloads use the system save dialog to select a destination.

## Platforms and builds

Windows x64 is the primary development and delivery platform. The generic Linux x64 preview can be built and smoke-tested on Ubuntu under WSL, but real GPU behavior, Chinese input, drag and drop, file dialogs, and a specific UOS release still require testing on the target machine. macOS needs its own toolchain, packaging, signing, and notarization work.

Validate the current source:

    npm run build:resources
    npm test
    npm run smoke

On Windows, use npm run build:portable, npm run build:portable-folder, or npm run build:installer to rebuild the current version. npm run release:portable increments the version first, so do not use it merely to rebuild 0.4.2. For Linux x64, prepare a verified Git toolchain on a Linux build host, then run:

    sh scripts/linux/prepare-git-toolchain.sh --output .linux-build/git-linux-x64
    sh scripts/linux/build-generic-preview.sh --toolchain .linux-build/git-linux-x64 --appimage

Linux artifacts are written to release/linux/. A successful build is not UOS certification.

## License and contributing

Original code in this repository is licensed under [Apache License 2.0](LICENSE); see [NOTICE](NOTICE) for attribution. Third-party dependencies, fonts, Electron, Git toolchains, and independently licensed modules retain their own licenses. Review the [third-party notices](THIRD-PARTY-NOTICES.md), [per-package license index](resources/compliance/THIRD-PARTY-LICENSES.md), and [outstanding review items](resources/compliance/LICENSE-REVIEW.md). Some license materials still need review; the project does not claim full compliance certification.

See [CONTRIBUTING.md](CONTRIBUTING.md) for contributions, [SECURITY.md](SECURITY.md) for security reports, and [CHANGELOG.md](CHANGELOG.md) for changes. Internal design and acceptance records remain in the local docs/ directory and are not distributed with the public repository.
