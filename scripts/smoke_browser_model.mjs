// Runs the vendored transformers.js (with the cohere_asr_v2 patch) in Node on the ORT web/wasm
// backend, the path the extension takes without WebGPU, and transcribes a 16 kHz mono WAV.
// Run: node scripts/smoke_browser_model.mjs <clip.wav> [modelDir]
//   modelDir: optional local mirror of the HF repo (same layout, q4 files); else downloads (~545 MB, uncached).
// Make a clip on macOS: say -o x.aiff "hello there" && afconvert -f WAVE -d LEI16@16000 -c 1 x.aiff x.wav
import fs from 'node:fs';
import path from 'node:path';
import { Readable } from 'node:stream';

const [wavPath, modelDir] = process.argv.slice(2);
if (!wavPath) throw new Error('usage: node scripts/smoke_browser_model.mjs <clip.wav> [modelDir]');

// Take the bundle's web path: in Node it would pick onnxruntime-node, which is not vendored.
Object.defineProperty(process, 'release', { value: { ...process.release, name: 'subdat-smoke' } });
const tf = await import('../extension/vendor/transformers/transformers.js');
const { MODEL_ID } = await import('../extension/offscreen/browser-engine.js');
const ort = new URL('../extension/vendor/ort/', import.meta.url);
tf.env.allowLocalModels = false;
tf.env.useWasmCache = false;
tf.env.useBrowserCache = false;
tf.env.backends.onnx.wasm.wasmPaths = { mjs: new URL('ort-wasm-simd-threaded.asyncify.mjs', ort).href };
// Node's fetch cannot read file:// URLs: hand ORT the wasm bytes.
tf.env.backends.onnx.wasm.wasmBinary = fs.readFileSync(new URL('ort-wasm-simd-threaded.asyncify.wasm', ort));
// Single thread, like the (not cross-origin-isolated) offscreen document; threads would also fetch the .mjs.
tf.env.backends.onnx.wasm.numThreads = 1;
if (modelDir) {
  tf.env.useCustomCache = true;
  tf.env.customCache = {
    async match(req) {
      const file = path.join(modelDir, String(req?.url ?? req).split('/resolve/main/')[1] ?? '');
      if (!fs.existsSync(file) || !fs.statSync(file).isFile()) return undefined;
      return new Response(Readable.toWeb(fs.createReadStream(file)), {
        headers: { 'content-length': String(fs.statSync(file).size) }
      });
    },
    async put() {}
  };
}

// 16-bit PCM WAV -> Float32Array (finds the data chunk, assumes 16 kHz mono).
const wav = fs.readFileSync(wavPath);
let off = 12;
while (wav.toString('ascii', off, off + 4) !== 'data') off += 8 + wav.readUInt32LE(off + 4);
const pcm = new Int16Array(wav.buffer.slice(wav.byteOffset + off + 8, wav.byteOffset + off + 8 + wav.readUInt32LE(off + 4)));
const audio = Float32Array.from(pcm, (s) => s / 32768);

let t0 = performance.now();
const asr = await tf.pipeline('automatic-speech-recognition', MODEL_ID, { device: 'wasm', dtype: 'q4' });
console.log(`load ${((performance.now() - t0) / 1000).toFixed(1)} s`);
for (const language of [null, 'en']) {
  t0 = performance.now();
  const out = await asr(audio, { max_new_tokens: 448, return_timestamps: 'word', ...(language ? { language } : {}) });
  const sec = (performance.now() - t0) / 1000;
  console.log(`\nlanguage=${language ?? 'auto'}: ${JSON.stringify(out.text)}`);
  for (const w of out.chunks ?? []) console.log(`  ${w.timestamp[0].toFixed(2)}-${w.timestamp[1].toFixed(2)} ${w.text}`);
  if (out.alignment_error) console.log(`  alignment_error: ${out.alignment_error}`);
  console.log(`  ${sec.toFixed(2)} s for ${(audio.length / 16000).toFixed(2)} s audio, RTF ${(sec / (audio.length / 16000)).toFixed(2)}`);
}
await asr.dispose();
