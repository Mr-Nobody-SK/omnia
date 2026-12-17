# Omnia — One Reader for Everything

> Created by **MR NOBODY** • Open Source under the [MIT License](LICENSE)

A fast, 100% offline desktop file reader, inspector, and annotator built with **Rust + Tauri v2** and **Vite**. Open, inspect, search, compare, highlight, and annotate documents, archives, emails, databases, media, fonts, 3D models, and binary files locally on **Windows** and **Linux**.

## Key Features

- **Universal File Detection & Multiple View Modes**: Magic-byte signature detection with `Smart`, `Text`, `Strings`, `Hex`, and `Info` (metadata + MD5/SHA-256 hashes) modes.
- **Command Palette (`Ctrl+K`), Drag-to-Reorder Tabs & Folder Search**:
  - Quick keyboard **Command Palette** (`Ctrl+K` or `Ctrl+P`) to jump across open tabs and run app actions.
  - Drag-and-drop tab reordering, multi-file open, and an **Empty-State Welcome Screen** with typed recent history.
  - Left activity rail with **Explorer**, **Unified Folder Search (`Ctrl+Shift+F`)**, and **Bookmarks / Reading Progress** per file.
  - **Split View** side-by-side comparison with line-by-line **Diff** highlighting, synchronized scrolling, and cross-pane search.
- **Offline OCR (Tesseract WASM)**: On-demand text extraction (`Extract Text (OCR)` / `OCR Page`) for scanned PDF pages and images (`.png`, `.jpg`, `.webp`) using locally bundled WASM and `eng.traineddata` with zero network requests.
- **Encrypted Archives & Documents**: Detects encryption on `.zip`, `.7z`, `.rar`, `.pdf`, `.docx`, and `.xlsx` files and unlocks them via a **RAM-only password prompt** (passwords are never saved to disk).
- **8-Point Rich-Text Annotations & Conditional Eraser**:
  - Non-destructive local storage of annotations per file with explicit **Save Copy / Export** or confirmed **Overwrite Original**.
  - 8-point resizable text boxes with proportional text scaling and per-selection inline rich-text formatting (`B`, `I`, `A+`/`A-`, color), 4-color highlights (Yellow, Green, Red, Purple), **Pencil** tool, and conditional **Eraser** with live size preview.
  - Undo (`Ctrl+Z`), Redo (`Ctrl+Y`), Pan/Move mode, wheel zoom, Fit, and **Fullscreen Book Mode (`F11`)**.
- **Email, Media, Font & 3D Previews**:
  - **Email & Chat Exports**: `.eml`, `.msg`, and `.mbox` headers, sanitized bodies, and openable attachments.
  - **Rich Media & SVG**: `.mp4`, `.mkv`, `.mp3`, `.flac`, `.wav`, and sandboxed `.svg` with waveform/playback controls and codec/EXIF inspection.
  - **Fonts & 3D Models**: `.ttf`, `.otf`, `.woff2` interactive glyph waterfall preview; `.obj`, `.stl`, `.gltf` interactive local WebGL viewer with wireframe toggle and mesh stats.
- **Documents, Data, Comics & Logs**:
  - `.docx`, `.xlsx`/`.xls`/`.csv` (with `#REF!` partial-row recovery, sorting, filtering, and CSV export), `.epub`, `.sqlite`/`.db`, and `.parquet` table/schema inspection.
  - `.cbz`/`.cbr` comic reader (Single Page, Double Spread, Vertical Webtoon Strip, RTL toggle), `.7z`/`.rar`/`.zip` archive browsing, structured data trees (JSON/YAML/XML/TOML), and live-tailing `.log` viewer (`ERROR`/`WARN`/`INFO` pills).
- **Safe `.html` Handling**: Prompts **"Do you trust this file?"** before previewing; previews stay strictly sandboxed (`sandbox=""` with scripts blocked), with optional **Open in Browser** for trusted local `.html`/`.htm` files.
- **Themes**: Light, Dark, and System themes.

## Suggest Ideas & Contribute

Omnia is open source, and community feedback is welcome!

- **Suggest an improvement or new feature:** Open a **Feature Request** in the repository **Issues** tab.
- **Report a bug:** Open a **Bug Report** issue with the file extension/type, view mode, and steps to reproduce.
- **Contribute code directly:** Fork the repository, make your improvement on a new branch, verify tests pass, and submit a **Pull Request** — see [CONTRIBUTING.md](CONTRIBUTING.md) for guidelines.

All official releases and installers are published exclusively in this repository's **Releases** section by **MR NOBODY**.

## Security Architecture

- **100% Offline & Zero Telemetry**: No analytics, telemetry, external CDNs, or outbound network requests.
- **Strict Content Security Policy (CSP)**: Configured in `src-tauri/tauri.conf.json` (`script-src 'self' 'wasm-unsafe-eval'; object-src 'none'`).
- **Phishing Link Confirmation Modals & Tauri `on_navigation` Lock**:
  - Blocks `javascript:`, `vbscript:`, `data:`, and `file://` URIs in rendered documents.
  - Prompts for explicit per-click confirmation displaying the full URL before opening `http://` / `https://` links in your OS browser.
  - Enforces a Tauri `on_navigation` guard blocking top-level WebView navigation away from the local app origin.
- **Pure-Rust `.7z` Decryption, Archive Traversal Guards & Parser Caps**:
  - Decrypts password-protected `.7z` archives in Rust memory (`sevenz-rust`) without passing passwords via CLI arguments.
  - Validates archive entry names against Zip Slip (`../`, `..\`, leading `/`, Windows drive prefixes) and passes `--` before paths/entries on external CLI fallbacks (`7z`, `unar`, `unrar`, `lsar`).
  - Enforces decompression size caps, TOML/XML/YAML prototype-pollution & recursion depth limits (`MAX_DEPTH = 64`), `PDF.js` `isEvalSupported: false`, and single-statement read-only SQLite checks.
- **Smart CSV/XLSX Formula Injection Neutralization**: Optionally neutralizes formula payloads (`=`, `+`/`-`/`@` expressions, `\t`, `\r`) when exporting CSV/XLSX tables while preserving ordinary numbers, phone numbers, and handles.
- **Rust Path Allowlist (`allowed_paths`)**: File read/write/reveal/browser-open commands check `verify_allowed` so only files/folders explicitly selected via OS dialogs, drag-and-drop, or startup arguments are accessible, while app internal config/storage paths remain protected.
- **Isolated Parsing & Rendering**: Strict DOMPurify sanitization + sandboxed `iframe` isolation for `.html`, `.svg`, `.eml`/`.msg`/`.mbox`, and background Web Worker parsing (`src/parser-worker.js`).

See [SECURITY.md](SECURITY.md) for the security policy and vulnerability reporting process.

## Verifying Release Downloads (SHA-256)

Every official release includes a `SHA256SUMS.txt` file alongside the installers.

### Linux
Download `SHA256SUMS.txt` and your installer into the same folder, then run:
```bash
sha256sum -c --ignore-missing SHA256SUMS.txt
```

### Windows (PowerShell)
Compare the output of `Get-FileHash` against the matching entry in `SHA256SUMS.txt`:
```powershell
Get-FileHash .\Omnia_1.1.0_x64-setup.exe -Algorithm SHA256
Get-Content .\SHA256SUMS.txt
```

## Building From Source (Windows & Linux)

### Prerequisites
- [Node.js](https://nodejs.org/) (v20+)
- [Rust & Cargo](https://rustup.rs/)
- **Windows**: Windows WebView2 Runtime (pre-installed on Windows 10/11)
- **Linux (Debian/Ubuntu)**:
  ```bash
  sudo apt-get install -y libwebkit2gtk-4.1-dev build-essential curl wget file libxdo-dev libssl-dev libayatana-appindicator3-dev librsvg2-dev patchelf rpm
  ```
- **Linux (Fedora)**:
  ```bash
  sudo dnf install -y webkit2gtk4.1-devel openssl-devel libappindicator-gtk3-devel librsvg2-devel rpm-build
  ```

### Install & Run
```bash
npm install
cargo test --manifest-path src-tauri/Cargo.toml
npm run tauri dev
```

### Build Installers & Executables
```bash
npm run tauri build
```

**Windows outputs** (`src-tauri/target/release/`):
- `omnia.exe`
- `bundle/nsis/Omnia_1.1.0_x64-setup.exe`
- `bundle/msi/Omnia_1.1.0_x64_en-US.msi`

**Linux outputs** (`src-tauri/target/release/`):
- `omnia`
- `bundle/rpm/Omnia-1.1.0-1.x86_64.rpm`
- `bundle/deb/Omnia_1.1.0_amd64.deb`
- `bundle/appimage/Omnia_1.1.0_amd64.AppImage`

> **Windows SmartScreen Note:** Official binaries built without a paid Microsoft code-signing certificate may trigger a Windows Defender SmartScreen prompt on first launch. You can verify checksums via `SHA256SUMS.txt`, inspect the full source code here, or build locally from source.

## License

Released under the [MIT License](LICENSE) — Copyright (c) 2026 **MR NOBODY**.
