# Vendored libraries

Copied unmodified from the npm tarballs (no build step). Model weights are never vendored:
they download at runtime into the browser Cache API (`transformers-cache`).

- `transformers/transformers.js` — @huggingface/transformers 4.3.2 (`dist/transformers.js`), Apache-2.0 (`transformers/LICENSE`). npm tarball sha256 5414fb47b11ae2a8c10a3aac68f833e6fb6e9bde03e9e612ad7da3ea9e9d2663
- `ort/ort-wasm-simd-threaded.asyncify.{mjs,wasm}` — onnxruntime-web 1.31.0-dev.20260914-8d85527a0 (`dist/`, the version transformers.js 4.3.2 pins), MIT (https://github.com/microsoft/onnxruntime/blob/main/LICENSE). npm tarball sha256 0de27582f3e3189dec4a2082513a0af1ea79ae7fd3039bbfe634a526e173cbe0
