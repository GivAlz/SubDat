# Vendored libraries

Copied from the npm tarballs (no build step), unmodified except the transformers.js patch below. Model weights are never vendored:
they download at runtime into the browser Cache API (`transformers-cache`).

- `transformers/transformers.js` — @huggingface/transformers 4.3.2 (`dist/transformers.js`), Apache-2.0 (`transformers/LICENSE`). npm tarball sha256 5414fb47b11ae2a8c10a3aac68f833e6fb6e9bde03e9e612ad7da3ea9e9d2663
- `ort/ort-wasm-simd-threaded.asyncify.{mjs,wasm}` — onnxruntime-web 1.31.0-dev.20260914-8d85527a0 (`dist/`, the version transformers.js 4.3.2 pins), MIT (https://github.com/microsoft/onnxruntime/blob/main/LICENSE). npm tarball sha256 0de27582f3e3189dec4a2082513a0af1ea79ae7fd3039bbfe634a526e173cbe0

## transformers.js patch: `cohere_asr_v2`

`transformers/transformers.js` carries a hand port of the open PR
[huggingface/transformers.js#1995](https://github.com/huggingface/transformers.js/pull/1995) at head
commit `a1b5a3de8519e4a447d5202de10f8e8bd6afcfbb`, so Cohere Transcribe 2.0 Nano
(`onnx-community/cohere-transcribe-2.0-nano-ONNX`, model_type `cohere_asr_v2`) loads. A shim module was
not possible: the model/config registries (`MODEL_FOR_SPEECH_SEQ_2_SEQ_MAPPING_NAMES`,
`MODEL_CLASS_TO_NAME_MAPPING`, `getNormalizedConfig`) are module-private in the bundle.

Every hunk sits between `// RTSUBS PATCH cohere_asr_v2 ... BEGIN` / `END` markers (or carries a one-line
`// RTSUBS PATCH cohere_asr_v2` tag); `transformers/cohere_asr_v2.patch` is the full diff against the
pristine 4.3.2 file. Ported from the PR's `src/`: `configs.js` (normalized config case),
`models/cohere_asr_v2/{alignment,processing_cohere_asr_v2,modeling_cohere_asr_v2}.js` (word alignment,
processor with prompt template / language auto-detect / transcript_mode, model class with `encode()`),
the registry/models/processors entries, the `modeling_utils.js` cross-attention KV disposal fix, and the
`cohere_asr_v2` path of the ASR pipeline (`return_timestamps: 'word'`). Patched file sha256:
7ca05ee825af944bbf1fb08239aa701b389db8ca0bdcbc8d48f177f5215f3294

To drop it: once a release includes `cohere_asr_v2`, re-vendor `dist/transformers.js` (and the ORT files it
pins) from that tarball, delete `transformers/cohere_asr_v2.patch` and this section, update the versions
above, and rerun `node scripts/smoke_browser_model.mjs <clip.wav>`.
