# Contributing to Omnia

Thank you for helping improve **Omnia — One Reader for Everything** (created by **MR NOBODY**)!

Whether you want to suggest a new idea, report a weird file format issue, or submit code fixes directly via a Pull Request, your help is welcome.

---

## Ways to Help

1. **Suggest Features & Ideas:** Open an Issue using the **Feature / Improvement Idea** template explaining what you'd like added and why.
2. **Report Bugs:** Open an Issue using the **Bug Report** template. Include the file extension (without attaching private/sensitive documents), view mode (`Smart`, `Text`, `Strings`, `Hex`, `Info`), and what went wrong.
3. **Submit a Pull Request (Code Changes):**
   - Fork the repository and create a branch from `main` (e.g., `git checkout -b fix/pdf-zoom`).
   - Make focused changes and keep existing behavior intact.
   - Test locally before pushing:
     ```powershell
     npm run build
     cargo test --manifest-path src-tauri/Cargo.toml
     ```
   - Open a Pull Request describing what you changed and why.

---

## Security & Code Rules

Because Omnia opens untrusted local files safely, Pull Requests must preserve these protections:

- Do **not** weaken the Content Security Policy (`src-tauri/tauri.conf.json`) or add `allow-scripts` / `allow-same-origin` to the HTML preview `<iframe>`.
- Do **not** bypass `verify_allowed` / `AppState.allowed_paths` in `src-tauri/src/main.rs` or expand `src-tauri/capabilities/default.json` unnecessarily.
- Do **not** add telemetry, analytics, or external network requests.
- Keep user-facing text and error messages clean and safe (avoid raw `innerHTML` with untrusted file data).

---

## License & Attribution

By submitting a contribution, you agree that your contribution will be licensed under the project's [MIT License](LICENSE) (`Copyright (c) 2026 MR NOBODY`). **MR NOBODY** reviews and maintains official merges and releases.
