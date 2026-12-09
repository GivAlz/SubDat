/**
 * AudioWorkletProcessor that downmixes tab audio to mono, applies box-filtered
 * resampling to 16 kHz, and emits 100 ms (1600-sample) Int16 PCM frames.
 */
class PcmDownsamplerProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this.targetRate = 16000;
    this.frameSamples = 1600; // 100 ms at 16 kHz
    this.ratio = sampleRate / this.targetRate;
    this.phase = 0;
    this.accum = 0;
    this.accumCount = 0;
    this.outBuffer = new Int16Array(this.frameSamples);
    this.outIndex = 0;
    this.rmsSumSq = 0;
  }

  process(inputs) {
    const input = inputs[0];
    if (!input || input.length === 0) {
      return true;
    }

    const numChannels = input.length;
    const blockLength = input[0].length;
    if (blockLength === 0) {
      return true;
    }

    for (let i = 0; i < blockLength; i++) {
      // Mix all available channels to mono
      let sample = 0;
      for (let ch = 0; ch < numChannels; ch++) {
        sample += input[ch][i];
      }
      sample /= numChannels;

      // Box-filter accumulation across each input-to-16kHz step reduces aliasing
      this.accum += sample;
      this.accumCount += 1;
      this.phase += 1;

      if (this.phase >= this.ratio) {
        this.phase -= this.ratio;
        const avg = this.accumCount > 0 ? this.accum / this.accumCount : sample;
        this.accum = 0;
        this.accumCount = 0;

        const clamped = Math.max(-1, Math.min(1, avg));
        this.rmsSumSq += clamped * clamped;
        this.outBuffer[this.outIndex++] = clamped < 0
          ? Math.round(clamped * 32768)
          : Math.round(clamped * 32767);

        if (this.outIndex >= this.frameSamples) {
          const rms = Math.sqrt(this.rmsSumSq / this.frameSamples);
          const transferBuf = this.outBuffer.buffer;
          this.port.postMessage({ pcm: transferBuf, rms }, [transferBuf]);
          this.outBuffer = new Int16Array(this.frameSamples);
          this.outIndex = 0;
          this.rmsSumSq = 0;
        }
      }
    }

    return true;
  }
}

registerProcessor('pcm-downsampler-processor', PcmDownsamplerProcessor);
