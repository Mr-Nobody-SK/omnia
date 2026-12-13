## Summary

<!-- Describe what this Pull Request adds or fixes -->

## Related Issue

<!-- Link issue if applicable, e.g. Closes #12 -->

## Testing Checklist

- [ ] `npm run build` completes without errors
- [ ] `cargo test --manifest-path src-tauri/Cargo.toml` passes all tests
- [ ] Tested opening/viewing affected file types manually in Omnia
- [ ] Security boundaries preserved (CSP, `sandbox=""`, Rust `verify_allowed`, offline-only)
