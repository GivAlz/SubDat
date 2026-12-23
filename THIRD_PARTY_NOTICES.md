# Third-party notices

SubDat itself is licensed under the GNU AGPL-3.0 (see `LICENSE`). The components below are not
covered by that license: each keeps its own license, as listed here.

## Included in this repository

| Component | Where | License |
|---|---|---|
| [@huggingface/transformers](https://github.com/huggingface/transformers.js) 4.3.2 (`dist/transformers.js`) | `extension/vendor/transformers/` | Apache-2.0 (`extension/vendor/transformers/LICENSE`) |
| [onnxruntime-web](https://github.com/microsoft/onnxruntime) 1.31.0-dev.20260914-8d85527a0 (`ort-wasm-simd-threaded.asyncify.{mjs,wasm}`) | `extension/vendor/ort/` | [MIT](https://github.com/microsoft/onnxruntime/blob/main/LICENSE) |
| [ONNX Runtime](https://github.com/microsoft/onnxruntime) C API header (`onnxruntime_c_api.h`) | `server/common/Sources/CSubdatDiarizer/` | [MIT](https://github.com/microsoft/onnxruntime/blob/main/LICENSE), Copyright (c) Microsoft Corporation |

**Modified file:** `extension/vendor/transformers/transformers.js` is not the pristine 4.3.2 file. It
carries a hand port of the `cohere_asr_v2` model support from the open pull request
[huggingface/transformers.js#1995](https://github.com/huggingface/transformers.js/pull/1995) (head
commit `a1b5a3de8519e4a447d5202de10f8e8bd6afcfbb`). Every changed hunk is marked `RTSUBS PATCH`, and
`extension/vendor/transformers/cohere_asr_v2.patch` is the full diff against the original. The
modified file stays under Apache-2.0. Details: `extension/vendor/README.md`.

## Build dependencies (cloned by `setup.sh` into `vendor/`, not in the repository)

| Component | Used by | License |
|---|---|---|
| [cohere-metal](https://github.com/BradleyFarquharson/cohere-metal) by Bradley Farquharson | macOS server (`subdat-mac`) | MIT |
| [cohere-asr.c](https://github.com/antirez/cohere-asr.c) by Salvatore Sanfilippo (antirez) | other-systems server (`subdat-server`), optional 2B on macOS | MIT |

## Models (downloaded at runtime or by `setup.sh`, not in the repository)

| Model | Used for | License |
|---|---|---|
| [Cohere Transcribe 2.0 Nano](https://huggingface.co/CohereLabs/cohere-transcribe-2.0-nano) | native engines (default model) | Apache-2.0 |
| [Cohere Transcribe 2.0 Nano for cohere-metal](https://huggingface.co/GivAlz/cohere-transcribe-2.0-nano-cohere-metal) (converted from Cohere's) | macOS server | Apache-2.0 |
| [Cohere Transcribe 2.0 Nano ONNX](https://huggingface.co/onnx-community/cohere-transcribe-2.0-nano-ONNX) | browser engine | Apache-2.0 |
| [Cohere Transcribe 2.0 (2B)](https://huggingface.co/CohereLabs/cohere-transcribe-2.0) | optional Hybrid / Definitive modes | Apache-2.0 |
| [Cohere Transcribe 2.0 (2B) for cohere-metal](https://huggingface.co/GivAlz/cohere-transcribe-2.0-cohere-metal-q8q4) (converted from Cohere's, 8-bit encoder, 4-bit decoder) | optional Hybrid / Definitive modes on macOS | Apache-2.0 |
| [Pyannote Segmentation 3.0](https://huggingface.co/pyannote/segmentation-3.0) (ONNX export from [sherpa-onnx](https://github.com/k2-fsa/sherpa-onnx/releases/tag/speaker-segmentation-models)) | speaker diarization | MIT |
| [WeSpeaker ResNet34-LM](https://huggingface.co/Wespeaker/wespeaker-voxceleb-resnet34-LM) (ONNX from [sherpa-onnx](https://github.com/k2-fsa/sherpa-onnx/releases/tag/speaker-recongition-models)) | speaker embeddings (default) | CC-BY-4.0 |
| [WeSpeaker CAM++](https://huggingface.co/Wespeaker/wespeaker-voxceleb-campplus) (ONNX from [sherpa-onnx](https://github.com/k2-fsa/sherpa-onnx/releases/tag/speaker-recongition-models)) | speaker embeddings (optional) | Apache-2.0 |

The licenses above are the ones stated on each project's model card or repository. `onnxruntime`,
which `setup.sh` installs into `vendor/cohere-metal/.venv` on macOS, keeps its own license (MIT) as well.
