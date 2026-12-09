/**
 * AudioWorkletProcessor that downmixes tab audio to mono, resamples to 16 kHz
 * (with dynamic captureSpeed support for 2x pitch-unpreserved Lookahead capture),
 * and emits 100 ms (1600-sample) Int16 PCM frames.
 */
class PcmDownsamplerProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this.targetRate = 16000;
    this.frameSamples = 1600; // 100 ms at 16 kHz (1x media time)
    this.captureSpeed = 1.0;
    this.ratio = sampleRate / (this.targetRate * this.captureSpeed);
    this.phase = 0;
    this.accum = 0;
    this.accumCount = 0;
    this.prevSample = 0;
    this.nextOutPos = 0;
    this.outBuffer = new Int16Array(this.frameSamples);
    this.outIndex = 0;
    this.rmsSumSq = 0;

    this.port.onmessage = (e) => {
      if (e.data?.type === 'SET_SPEED') {
        this.setSpeed(e.data.speed);
      }
    };
  }

  setSpeed(rawSpeed) {
    const parsed = Number(rawSpeed);
    const clamped = Number.isFinite(parsed)
      ? Math.max(0.5, Math.min(4.0, parsed))
      : 1.0;
    if (Math.abs(clamped - this.captureSpeed) < 1e-6) return;
    this.captureSpeed = clamped;
    this.ratio = sampleRate / (this.targetRate * this.captureSpeed);
    this.phase = 0;
    this.accum = 0;
    this.accumCount = 0;
    this.nextOutPos = 0;
  }

  emitSample(value) {
    const clamped = Math.max(-1, Math.min(1, value));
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

    const useLinear = this.ratio < 2.2;

    for (let i = 0; i < blockLength; i++) {
      // Mix all available channels to mono
      let sample = 0;
      for (let ch = 0; ch < numChannels; ch++) {
        sample += input[ch][i];
      }
      sample /= numChannels;

      if (useLinear) {
        // Fractional linear interpolation (e.g. ratio 1.5 at 48 kHz @ 2x)
        while (this.nextOutPos <= 1.0) {
          const interp = this.prevSample + (sample - this.prevSample) * this.nextOutPos;
          this.emitSample(interp);
          this.nextOutPos += this.ratio;
        }
        this.nextOutPos -= 1.0;
      } else {
        // Box-filter accumulation across each input-to-16kHz step reduces aliasing at 1x
        this.accum += sample;
        this.accumCount += 1;
        this.phase += 1;

        if (this.phase >= this.ratio) {
          this.phase -= this.ratio;
          const avg = this.accumCount > 0 ? this.accum / this.accumCount : sample;
          this.accum = 0;
          this.accumCount = 0;
          this.emitSample(avg);
        }
      }

      this.prevSample = sample;
    }

    return true;
  }
}

registerProcessor('pcm-downsampler-processor', PcmDownsamplerProcessor);
