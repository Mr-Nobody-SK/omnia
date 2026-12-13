# Omnia — One Reader for Everything

> Created by **MR NOBODY** • Open Source under the [MIT License](LICENSE)

A fast, offline desktop file reader and annotator built with **Rust + Tauri v2** and **Vite**. Open, inspect, search, compare, highlight, and annotate documents, archives, text, spreadsheets, and binary files locally on Windows.

## Key Features

- **Universal File Detection & Multiple View Modes**: Magic-byte signature detection with `Smart`, `Text`, `Strings`, `Hex`, and `Info` (metadata + MD5/SHA-256 hashes) modes.
- **Large-File & Archive Streaming**: Chunked reading (`256 KB` windows) and line pagination for large text/log/CSV files and `.zip` archives without freezing the UI, with built-in decompression limits.
- **PDF Reading, Editing & Split Compare**:
  - Multi-tab browsing with horizontal overflow arrows (`+ Open File`, multi-file open).
  - Read-only **Split View** to compare two files side-by-side with optional sync scroll and cross-pane search.
  - **Pan/Move** mode on by default in Reading Mode, wheel zoom, Fit, and **Fullscreen Book Mode**.
  - Plain-text box annotations (transparent/tinted backgrounds, bold, italic, size, color, resizable), 4-color highlights (Yellow, Green, Red, Purple), **Pencil & continuous rubber Eraser**, Undo (`Ctrl+Z`), section/page copying, and Save (`Ctrl+S`).
- **Document & Code Support**: `.docx`, `.xlsx`/`.xls`/`.csv`, `.sqlite`/`.db`, Markdown, JSON, source code highlighting, and images.
- **Safe `.html` Handling**: Prompts **"Do you trust this file?"** before previewing; previews stay strictly sandboxed (`sandbox=""` with scripts blocked), with optional **Open in Browser** for trusted local `.html`/`.htm` files.
- **Themes**: Light, Dark, and System themes.

## Suggest Ideas & Contribute

Omnia is open source, and community feedback is welcome!

- **Suggest an improvement or new feature:** Open a **Feature Request** in the repository **Issues** tab.
- **Report a bug:** Open a **Bug Report** issue with the file extension/type, view mode, and steps to reproduce.
- **Contribute code directly:** Fork the repository, make your improvement on a new branch, verify tests pass, and submit a **Pull Request** — see [CONTRIBUTING.md](CONTRIBUTING.md) for guidelines.

All official releases and installers are published exclusively in this repository's **Releases** section by **MR NOBODY**.

## Security Architecture

- **100% Offline**: No analytics, telemetry, or external network requests.
- **Strict Content Security Policy (CSP)**: Configured in `src-tauri/tauri.conf.json` (`script-src 'self' 'wasm-unsafe-eval'; object-src 'none'`).
- **Rust Path Allowlist (`allowed_paths`)**: File read/write/reveal/browser-open commands check `verify_allowed` so only files explicitly selected via OS dialogs, drag-and-drop, or startup arguments are accessible, while app internal storage is blocked.
- **Minimal Tauri Capabilities**: Only essential window management permissions are enabled in `src-tauri/capabilities/default.json`.
- **Isolated Parsing**: Document/HTML sanitization via DOMPurify and background Web Worker parsing (`src/parser-worker.js`).

## Building From Source (Windows)

### Prerequisites
- [Node.js](https://nodejs.org/) (v20+)
- [Rust & Cargo](https://rustup.rs/)
- Windows WebView2 Runtime (pre-installed on Windows 10/11)

### Install & Run
```powershell
npm install
cargo test --manifest-path src-tauri/Cargo.toml
npm run tauri dev
```

### Build Installer & Executable
```powershell
npm run tauri build
```
Outputs are written to:
- `src-tauri/target/release/omnia.exe`
- `src-tauri/target/release/bundle/nsis/Omnia_1.0.0_x64-setup.exe`

> **Windows SmartScreen Note:** Official binaries built without a paid Microsoft code-signing certificate may trigger a Windows Defender SmartScreen prompt on first launch. You can inspect the full source code here or build locally from source.

## License

Released under the [MIT License](LICENSE) — Copyright (c) 2026 **MR NOBODY**.
