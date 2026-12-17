# Security Policy

## 100% Offline & Zero-Telemetry Guarantee

Omnia is designed to process sensitive local files strictly on your device:

- **No network telemetry, analytics, or crash uploads:** Omnia never sends filenames, file contents, hashes, passwords, search queries, or usage telemetry over the network.
- **100% offline processing:** Document rendering, archive decryption, structured data parsing, 3D/font/media previews, and Tesseract WASM OCR run locally using bundled assets and offline Web Workers.
- **Volatile password handling:** Passwords entered to unlock encrypted `.zip`, `.7z`, `.rar`, `.pdf`, `.docx`, or `.xlsx` files remain strictly in RAM and are never written to disk or local storage.
- **Strict OS path isolation:** Files and folders are accessible only after explicit user authorization via OS file/folder pickers, drag-and-drop, or startup arguments (`allowed_paths` / `allowed_folders`), while internal application storage remains blocked.

## Supported Versions

Security updates are applied to the latest release series:

| Version | Supported |
| ------- | ------------------ |
| `v1.1.x` | :white_check_mark: Active support |
| `v1.0.x` | :x: Upgrade to `v1.1.x` |

## Reporting a Vulnerability

Please report security issues responsibly so they can be investigated and patched before public disclosure:

1. **Private Report (Preferred):** Use **GitHub Security Advisories** (**Security → Advisories → Report a vulnerability**) on this repository (`Mr-Nobody-SK/omnia`).
2. **Public Issue (Non-Critical / Hardening Ideas):** If private advisories are unavailable for your report and it does not expose sensitive user data, open an issue in the repository **Issues** tab labeled with `security`.

When reporting a vulnerability, please include:
- Omnia version and operating system (Windows or Linux distro/desktop)
- File format or component involved (e.g., archive extractor, HTML/SVG/Email renderer, Tauri IPC command)
- Clear reproduction steps or a minimal proof-of-concept sample file (without sensitive private data)

All verified fixes are shipped exclusively through official releases in this repository by **MR NOBODY**.
