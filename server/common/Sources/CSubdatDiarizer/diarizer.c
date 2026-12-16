#define _POSIX_C_SOURCE 200809L
#if defined(__APPLE__) && !defined(_DARWIN_C_SOURCE)
#define _DARWIN_C_SOURCE
#endif

#include "include/diarizer.h"

#define ORT_API_MANUAL_INIT
#include "onnxruntime_c_api.h"

#include <ctype.h>
#include <dlfcn.h>
#include <glob.h>
#include <limits.h>
#include <math.h>
#include <pthread.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>

#if defined(__APPLE__)
#include <mach-o/dyld.h>
#endif

#ifndef M_PI
#define M_PI 3.14159265358979323846
#endif

#ifndef PATH_MAX
#define PATH_MAX 4096
#endif

/* Audio & Kaldi FBank constants (WeSpeaker ResNet34-LM / CAM++ @ 16 kHz) */
#define SUBDAT_SAMPLE_RATE      16000.0
#define SUBDAT_FRAME_LEN        400     /* 25 ms */
#define SUBDAT_FRAME_SHIFT      160     /* 10 ms */
#define SUBDAT_FFT_SIZE         512
#define SUBDAT_FFT_BITS         9
#define SUBDAT_NUM_FFT_BINS     257     /* FFT_SIZE / 2 + 1 */
#define SUBDAT_NUM_MEL_BINS     80
#define SUBDAT_MEL_LOW_FREQ     20.0
#define SUBDAT_MEL_HIGH_FREQ    7600.0
#define SUBDAT_PREEMPH_COEFF    0.97f
#define SUBDAT_PCM16_SCALE      32768.0f
#define SUBDAT_ENERGY_FLOOR     1e-10f
#define SUBDAT_VOICED_DB_RANGE  5.065687f /* 22 dB in ln(power): 2.2 * ln(10) */
#define SUBDAT_MIN_MASK_FRAMES  20u

/* Pyannote Segmentation 3.0 constants */
#define SUBDAT_SEG_WIN_SAMPLES    160000u /* 10.0 s at 16 kHz */
#define SUBDAT_SEG_HOP_SAMPLES    120000u /* 7.5 s hop */
#define SUBDAT_SEG_FRAMES_PER_WIN 589u
#define SUBDAT_SEG_NUM_CLASSES    7u
#define SUBDAT_SEG_NUM_SPK        3u
#define SUBDAT_SEG_STEP_SEC       (10.0 / 589.0)

/* Clustering & diarization thresholds */
#define SUBDAT_MIN_SAMPLES              4800u   /* 0.30 s at 16 kHz (identify existing speaker) */
#define SUBDAT_MIN_NEW_SPEAKER_SAMPLES  17600u  /* 1.10 s at 16 kHz (identify brand-new speaker) */
#define SUBDAT_SUBTURN_MIN_SAMPLES      4000u   /* 0.25 s at 16 kHz (sub-turn embedding) */
#define SUBDAT_MAX_EMB_DIM              512
#define SUBDAT_FALLBACK_DIM             SUBDAT_NUM_MEL_BINS
#define SUBDAT_DEFAULT_MAX_SPK          16
#define SUBDAT_SPK_GROWTH_PER_30M       15
#define SUBDAT_SPK_GROWTH_INTERVAL_SEC  1800.0
#define SUBDAT_MAX_SPEAKERS_CAP         60
#define SUBDAT_PROBATION_CLEAN_SEC      3.0f
#define SUBDAT_MATURE_CLEAN_SEC         10.0f
#define SUBDAT_MATURE_EMA_EXTRA_MARGIN  0.06f
#define SUBDAT_MAX_EXEMPLARS            4
#define SUBDAT_DEFAULT_SIM_RESNET       0.38f
#define SUBDAT_DEFAULT_SIM_CAMPP        0.42f
#define SUBDAT_DEFAULT_SIM_FB           0.78f
#define SUBDAT_EMA_OLD                  0.88f
#define SUBDAT_EMA_NEW                  0.12f
#define SUBDAT_EMA_CONF_MARGIN          0.05f
#define SUBDAT_SHORT_MATCH_MARGIN       0.10f
#define SUBDAT_EXEMPLAR_DIV_THRESH      0.88f
#define SUBDAT_MERGE_COS_ORT            0.72f
#define SUBDAT_MERGE_COS_FB             0.92f
#define SUBDAT_MERGE_MAX_CLEAN_SEC      6.0f
#define SUBDAT_PAIR_SAME_SPK_COS        0.62f
#define SUBDAT_DUR_RELAX_HIGH_SEC       0.75f
#define SUBDAT_DUR_RELAX_LOW_SEC        0.25f
#define SUBDAT_DUR_RELAX_MAX            0.08f
#define SUBDAT_SAME_WINDOW_SEC          10.0

typedef struct subdat_speaker_cluster {
    int      active;
    int      num_exemplars;
    int      next_exemplar_slot;
    float    clean_sec;
    uint64_t last_seen_seq;
    float    centroid[SUBDAT_MAX_EMB_DIM];
    float    exemplars[SUBDAT_MAX_EXEMPLARS][SUBDAT_MAX_EMB_DIM];
} subdat_speaker_cluster;

typedef struct subdat_cluster_state {
    int                    max_speakers; /* 0 = time-scaled (16 + 15 per 30m, cap 60); >0 = fixed cap */
    float                  sim_threshold;
    int                    emb_dim;
    int                    last_speaker_id;
    uint64_t               seq_counter;
    double                 elapsed_audio_sec;
    subdat_speaker_cluster clusters[SUBDAT_MAX_SPEAKERS_CAP];
} subdat_cluster_state;

struct subdat_diarizer {
    /* Precomputed DSP tables */
    float    povey_window[SUBDAT_FRAME_LEN];
    uint16_t fft_bitrev[SUBDAT_FFT_SIZE];
    float    fft_twiddle_re[SUBDAT_FFT_SIZE / 2];
    float    fft_twiddle_im[SUBDAT_FFT_SIZE / 2];
    int      mel_start[SUBDAT_NUM_MEL_BINS];
    int      mel_end[SUBDAT_NUM_MEL_BINS];
    float    mel_weights[SUBDAT_NUM_MEL_BINS][SUBDAT_NUM_FFT_BINS];

    /* ONNX Runtime shared handles */
    void               *ort_dl;
    const OrtApi       *ort;
    OrtEnv             *env;
    OrtSessionOptions  *session_opts;
    OrtMemoryInfo      *mem_info;

    /* Speaker embedding ONNX session */
    int                 use_ort;
    int                 is_resnet34;
    int                 emb_dim;
    OrtSession         *emb_session;
    char                emb_input_name[64];
    char                emb_output_name[64];
    pthread_mutex_t     ort_mutex;

    /* Pyannote Segmentation 3.0 ONNX session (optional) */
    int                 use_seg;
    OrtSession         *seg_session;
    char                seg_input_name[64];
    char                seg_output_name[64];
    pthread_mutex_t     seg_mutex;
};

struct subdat_diarizer_session {
    subdat_diarizer     *diarizer;
    pthread_mutex_t      mutex;
    subdat_cluster_state state;
};

typedef struct subdat_seg_result {
    size_t   num_frames;
    double   step_sec;
    float   (*probs)[SUBDAT_SEG_NUM_SPK]; /* marginal speaker probabilities [num_frames][3] */
    float   *ov_prob;                     /* overlap probability [num_frames] */
    int8_t  *clean_spk;                   /* 0..2 if clean single-speaker frame, -1 otherwise */
} subdat_seg_result;

typedef struct subdat_subturn {
    size_t word_start;
    size_t word_end;
    double start_sec;
    double end_sec;
    int    ends_with_sentence;
    int    local_k;           /* Pyannote local speaker 0..2, or -1 */
    int    has_emb;
    int    used_clean_mask;
    float  clean_sec;
    float  emb[SUBDAT_MAX_EMB_DIM];
    int    emb_dim;
    int    assigned;
    int    speaker_id;
    float  match_sim;
} subdat_subturn;

/* ============================================================================
 * Small Portable Helpers
 * ============================================================================ */

static int str_contains_icase(const char *haystack, const char *needle) {
    if (!haystack || !needle || !needle[0]) {
        return 0;
    }
    size_t nlen = strlen(needle);
    for (const char *p = haystack; *p; ++p) {
        size_t i = 0;
        while (i < nlen && p[i] &&
               tolower((unsigned char)p[i]) == tolower((unsigned char)needle[i])) {
            ++i;
        }
        if (i == nlen) {
            return 1;
        }
    }
    return 0;
}

static float l2_normalize(float *v, int dim) {
    double sum_sq = 0.0;
    for (int i = 0; i < dim; ++i) {
        sum_sq += (double)v[i] * (double)v[i];
    }
    float norm = (float)sqrt(sum_sq);
    if (norm > 1e-8f) {
        float inv = 1.0f / norm;
        for (int i = 0; i < dim; ++i) {
            v[i] *= inv;
        }
    }
    return norm;
}

static float dot_product(const float *a, const float *b, int dim) {
    double sum = 0.0;
    for (int i = 0; i < dim; ++i) {
        sum += (double)a[i] * (double)b[i];
    }
    return (float)sum;
}

/* ============================================================================
 * Precomputed DSP Tables & Kaldi 80-bin Log-Mel FBank (with Frame Masking)
 * ============================================================================ */

static double hz_to_mel_kaldi(double freq_hz) {
    return 1127.0 * log(1.0 + freq_hz / 700.0);
}

static void init_dsp_tables(subdat_diarizer *d) {
    /* Povey window: (0.5 - 0.5 * cos(2*pi*n / (N - 1)))^0.85 */
    for (int n = 0; n < SUBDAT_FRAME_LEN; ++n) {
        double hann = 0.5 - 0.5 * cos((2.0 * M_PI * (double)n) / (double)(SUBDAT_FRAME_LEN - 1));
        if (hann < 0.0) hann = 0.0;
        d->povey_window[n] = (float)pow(hann, 0.85);
    }

    /* Bit-reversal permutation for 512-point radix-2 FFT */
    for (int i = 0; i < SUBDAT_FFT_SIZE; ++i) {
        uint16_t rev = 0;
        int x = i;
        for (int b = 0; b < SUBDAT_FFT_BITS; ++b) {
            rev = (uint16_t)((rev << 1) | (x & 1));
            x >>= 1;
        }
        d->fft_bitrev[i] = rev;
    }

    /* Twiddle factors exp(-j * 2*pi*k / N) for k = 0..N/2-1 */
    for (int k = 0; k < SUBDAT_FFT_SIZE / 2; ++k) {
        double angle = -2.0 * M_PI * (double)k / (double)SUBDAT_FFT_SIZE;
        d->fft_twiddle_re[k] = (float)cos(angle);
        d->fft_twiddle_im[k] = (float)sin(angle);
    }

    /* Kaldi triangular Mel filterbank: 80 bins from 20 Hz to 7600 Hz */
    double mel_low = hz_to_mel_kaldi(SUBDAT_MEL_LOW_FREQ);
    double mel_high = hz_to_mel_kaldi(SUBDAT_MEL_HIGH_FREQ);
    double mel_delta = (mel_high - mel_low) / (double)(SUBDAT_NUM_MEL_BINS + 1);
    double fft_bin_width = SUBDAT_SAMPLE_RATE / (double)SUBDAT_FFT_SIZE;

    memset(d->mel_weights, 0, sizeof(d->mel_weights));
    for (int m = 0; m < SUBDAT_NUM_MEL_BINS; ++m) {
        double left_mel   = mel_low + (double)m * mel_delta;
        double center_mel = mel_low + (double)(m + 1) * mel_delta;
        double right_mel  = mel_low + (double)(m + 2) * mel_delta;

        int start_bin = SUBDAT_NUM_FFT_BINS;
        int end_bin = -1;

        for (int k = 0; k < SUBDAT_NUM_FFT_BINS; ++k) {
            double freq = (double)k * fft_bin_width;
            double bin_mel = hz_to_mel_kaldi(freq);
            double up_slope   = (bin_mel - left_mel) / (center_mel - left_mel);
            double down_slope = (right_mel - bin_mel) / (right_mel - center_mel);
            double w = up_slope < down_slope ? up_slope : down_slope;
            if (w > 0.0) {
                d->mel_weights[m][k] = (float)w;
                if (k < start_bin) start_bin = k;
                if (k > end_bin)   end_bin = k;
            }
        }
        if (end_bin < start_bin) {
            d->mel_start[m] = 0;
            d->mel_end[m] = -1;
        } else {
            d->mel_start[m] = start_bin;
            d->mel_end[m] = end_bin;
        }
    }
}

static void fft512_real(const subdat_diarizer *d,
                        const float *input_padded,
                        float *out_re,
                        float *out_im) {
    for (int i = 0; i < SUBDAT_FFT_SIZE; ++i) {
        out_re[d->fft_bitrev[i]] = input_padded[i];
        out_im[i] = 0.0f;
    }

    for (int len = 2; len <= SUBDAT_FFT_SIZE; len <<= 1) {
        int half = len >> 1;
        int step = SUBDAT_FFT_SIZE / len;
        for (int i = 0; i < SUBDAT_FFT_SIZE; i += len) {
            for (int j = 0; j < half; ++j) {
                int tw_idx = j * step;
                float wr = d->fft_twiddle_re[tw_idx];
                float wi = d->fft_twiddle_im[tw_idx];

                int idx1 = i + j;
                int idx2 = idx1 + half;

                float ur = out_re[idx1];
                float ui = out_im[idx1];
                float vr = out_re[idx2] * wr - out_im[idx2] * wi;
                float vi = out_re[idx2] * wi + out_im[idx2] * wr;

                out_re[idx1] = ur + vr;
                out_im[idx1] = ui + vi;
                out_re[idx2] = ur - vr;
                out_im[idx2] = ui - vi;
            }
        }
    }
}

/* Extracts Kaldi-compatible 80-bin Log-Mel FBank features into `out_feats`
 * (caller-allocated float[num_frames * 80]).
 * If `frame_mask != NULL` (length num_frames, 1=keep, 0=skip), uses kept frames when
 * >= 20 frames are kept; otherwise falls back to active/voiced frames within 22 dB
 * of peak frame log-energy; if still < 20, uses all frames.
 * If `frame_mask == NULL` and `use_voiced_mask != 0`, applies the 22 dB voiced mask
 * (falling back to all frames if < 20).
 * If `subtract_global_mean != 0`, global per-bin CMVN is computed strictly over kept
 * frames, and kept frames are packed tightly into out_feats[0 .. T_kept * 80 - 1].
 * Returns T_kept (0 if count < SUBDAT_FRAME_LEN or allocation fails). */
static size_t extract_kaldi_fbank_masked(const subdat_diarizer *d,
                                         const float *pcm,
                                         size_t count,
                                         const uint8_t *frame_mask,
                                         int use_voiced_mask,
                                         float *out_feats,
                                         int subtract_global_mean,
                                         int *out_used_external_mask) {
    if (out_used_external_mask) {
        *out_used_external_mask = 0;
    }
    if (!d || !pcm || !out_feats || count < (size_t)SUBDAT_FRAME_LEN) {
        return 0;
    }

    size_t num_frames = (count - (size_t)SUBDAT_FRAME_LEN) / (size_t)SUBDAT_FRAME_SHIFT + 1;
    float *frame_e = (float *)malloc(num_frames * sizeof(float));
    uint8_t *keep = (uint8_t *)malloc(num_frames * sizeof(uint8_t));
    if (!frame_e || !keep) {
        free(frame_e);
        free(keep);
        return 0;
    }

    float frame[SUBDAT_FFT_SIZE];
    float fft_re[SUBDAT_FFT_SIZE];
    float fft_im[SUBDAT_FFT_SIZE];
    float power_spec[SUBDAT_NUM_FFT_BINS];
    float max_e = -1e30f;

    for (size_t t = 0; t < num_frames; ++t) {
        const float *src = pcm + t * (size_t)SUBDAT_FRAME_SHIFT;

        /* 1. Scale to Kaldi unnormalized PCM16 range and compute frame mean */
        double sum = 0.0;
        for (int n = 0; n < SUBDAT_FRAME_LEN; ++n) {
            float v = src[n] * SUBDAT_PCM16_SCALE;
            frame[n] = v;
            sum += (double)v;
        }

        /* 2. Remove DC offset per frame */
        float mean = (float)(sum / (double)SUBDAT_FRAME_LEN);
        for (int n = 0; n < SUBDAT_FRAME_LEN; ++n) {
            frame[n] -= mean;
        }

        /* 3. Kaldi preemphasis (in-place backward pass; sample 0 scaled by 1 - coeff) */
        for (int n = SUBDAT_FRAME_LEN - 1; n > 0; --n) {
            frame[n] -= SUBDAT_PREEMPH_COEFF * frame[n - 1];
        }
        frame[0] *= (1.0f - SUBDAT_PREEMPH_COEFF);

        /* 4. Apply Povey window and zero-pad to 512 */
        for (int n = 0; n < SUBDAT_FRAME_LEN; ++n) {
            frame[n] *= d->povey_window[n];
        }
        memset(frame + SUBDAT_FRAME_LEN, 0,
               (size_t)(SUBDAT_FFT_SIZE - SUBDAT_FRAME_LEN) * sizeof(float));

        /* 5. 512-point FFT -> power spectrum */
        fft512_real(d, frame, fft_re, fft_im);
        for (int k = 0; k < SUBDAT_NUM_FFT_BINS; ++k) {
            power_spec[k] = fft_re[k] * fft_re[k] + fft_im[k] * fft_im[k];
        }

        /* 6. Apply 80 triangular Mel filters and log energy */
        float *dst = out_feats + t * (size_t)SUBDAT_NUM_MEL_BINS;
        double e_sum = 0.0;
        for (int m = 0; m < SUBDAT_NUM_MEL_BINS; ++m) {
            float energy = 0.0f;
            int k0 = d->mel_start[m];
            int k1 = d->mel_end[m];
            const float *w = d->mel_weights[m];
            for (int k = k0; k <= k1; ++k) {
                energy += power_spec[k] * w[k];
            }
            if (energy < SUBDAT_ENERGY_FLOOR) {
                energy = SUBDAT_ENERGY_FLOOR;
            }
            float log_e = logf(energy);
            dst[m] = log_e;
            e_sum += (double)log_e;
        }
        float avg_e = (float)(e_sum / (double)SUBDAT_NUM_MEL_BINS);
        frame_e[t] = avg_e;
        if (avg_e > max_e) {
            max_e = avg_e;
        }
    }

    /* 7. Resolve active/kept frame mask */
    size_t kept_count = 0;
    if (frame_mask != NULL) {
        for (size_t t = 0; t < num_frames; ++t) {
            uint8_t k = frame_mask[t] ? 1u : 0u;
            keep[t] = k;
            kept_count += k;
        }
        if (kept_count >= SUBDAT_MIN_MASK_FRAMES) {
            if (out_used_external_mask) {
                *out_used_external_mask = 1;
            }
        } else {
            /* Fall back to voiced frames within 22 dB of peak frame log-energy */
            float thresh_e = max_e - SUBDAT_VOICED_DB_RANGE;
            kept_count = 0;
            for (size_t t = 0; t < num_frames; ++t) {
                uint8_t k = (frame_e[t] >= thresh_e) ? 1u : 0u;
                keep[t] = k;
                kept_count += k;
            }
            if (kept_count < SUBDAT_MIN_MASK_FRAMES) {
                memset(keep, 1, num_frames);
                kept_count = num_frames;
            }
        }
    } else if (use_voiced_mask) {
        float thresh_e = max_e - SUBDAT_VOICED_DB_RANGE;
        for (size_t t = 0; t < num_frames; ++t) {
            uint8_t k = (frame_e[t] >= thresh_e) ? 1u : 0u;
            keep[t] = k;
            kept_count += k;
        }
        if (kept_count < SUBDAT_MIN_MASK_FRAMES) {
            memset(keep, 1, num_frames);
            kept_count = num_frames;
        }
    } else {
        memset(keep, 1, num_frames);
        kept_count = num_frames;
    }

    /* 8. Pack kept frames tightly and compute CMVN strictly over kept frames */
    double bin_sums[SUBDAT_NUM_MEL_BINS];
    if (subtract_global_mean) {
        memset(bin_sums, 0, sizeof(bin_sums));
    }

    size_t out_t = 0;
    for (size_t t = 0; t < num_frames; ++t) {
        if (!keep[t]) {
            continue;
        }
        const float *src_row = out_feats + t * (size_t)SUBDAT_NUM_MEL_BINS;
        float *dst_row = out_feats + out_t * (size_t)SUBDAT_NUM_MEL_BINS;
        if (dst_row != src_row) {
            memmove(dst_row, src_row, (size_t)SUBDAT_NUM_MEL_BINS * sizeof(float));
        }
        if (subtract_global_mean) {
            for (int m = 0; m < SUBDAT_NUM_MEL_BINS; ++m) {
                bin_sums[m] += (double)dst_row[m];
            }
        }
        out_t++;
    }

    if (subtract_global_mean && out_t > 0) {
        float inv_t = 1.0f / (float)out_t;
        float bin_means[SUBDAT_NUM_MEL_BINS];
        for (int m = 0; m < SUBDAT_NUM_MEL_BINS; ++m) {
            bin_means[m] = (float)(bin_sums[m] * (double)inv_t);
        }
        for (size_t t = 0; t < out_t; ++t) {
            float *row = out_feats + t * (size_t)SUBDAT_NUM_MEL_BINS;
            for (int m = 0; m < SUBDAT_NUM_MEL_BINS; ++m) {
                row[m] -= bin_means[m];
            }
        }
    }

    free(frame_e);
    free(keep);
    return out_t;
}

/* ============================================================================
 * ONNX Runtime & Model Auto-Discovery
 * ============================================================================ */

typedef const OrtApiBase *(ORT_API_CALL *ort_get_api_base_fn)(void);

static int try_open_ort_lib(const char *path, void **out_dl, const OrtApi **out_api) {
    if (!path || !path[0]) {
        return 0;
    }

    void *handle = dlopen(path, RTLD_LAZY | RTLD_LOCAL);
    if (!handle) {
        return 0;
    }

    void *sym = dlsym(handle, "OrtGetApiBase");
    if (!sym) {
        dlclose(handle);
        return 0;
    }

    ort_get_api_base_fn get_api_base = NULL;
    memcpy(&get_api_base, &sym, sizeof(get_api_base));

    const OrtApiBase *base = get_api_base();
    if (!base || !base->GetApi) {
        dlclose(handle);
        return 0;
    }

    const OrtApi *api = base->GetApi(17);
    if (!api) {
        api = base->GetApi(16);
    }
    if (!api) {
        api = base->GetApi(ORT_API_VERSION);
    }
    if (!api) {
        dlclose(handle);
        return 0;
    }

    *out_dl = handle;
    *out_api = api;
    return 1;
}

static int try_glob_ort_in_dir(const char *base_dir, void **out_dl, const OrtApi **out_api) {
    static const char *const suffixes[] = {
        "vendor/cohere-metal/.venv/lib/python*/site-packages/onnxruntime/capi/libonnxruntime*.dylib",
        "vendor/cohere-metal/.venv/lib/python*/site-packages/onnxruntime/capi/libonnxruntime*.so*"
    };

    char pattern[PATH_MAX];
    for (size_t s = 0; s < sizeof(suffixes) / sizeof(suffixes[0]); ++s) {
        int n = snprintf(pattern, sizeof(pattern), "%s/%s", base_dir, suffixes[s]);
        if (n <= 0 || (size_t)n >= sizeof(pattern)) {
            continue;
        }
        glob_t g;
        memset(&g, 0, sizeof(g));
        if (glob(pattern, 0, NULL, &g) == 0) {
            for (size_t i = 0; i < g.gl_pathc; ++i) {
                if (try_open_ort_lib(g.gl_pathv[i], out_dl, out_api)) {
                    globfree(&g);
                    return 1;
                }
            }
            globfree(&g);
        }
    }
    return 0;
}

static int walk_parents_for_ort(const char *start_dir, int max_levels,
                                void **out_dl, const OrtApi **out_api) {
    if (!start_dir || !start_dir[0]) {
        return 0;
    }

    char dir[PATH_MAX];
    size_t len = strlen(start_dir);
    if (len >= sizeof(dir)) {
        return 0;
    }
    memcpy(dir, start_dir, len + 1);

    for (int level = 0; level <= max_levels; ++level) {
        if (try_glob_ort_in_dir(dir, out_dl, out_api)) {
            return 1;
        }
        size_t dlen = strlen(dir);
        while (dlen > 1 && dir[dlen - 1] == '/') {
            dir[--dlen] = '\0';
        }
        if (dlen <= 1) {
            break;
        }
        char *slash = strrchr(dir, '/');
        if (!slash) {
            break;
        }
        if (slash == dir) {
            dir[1] = '\0';
        } else {
            *slash = '\0';
        }
    }
    return 0;
}

static int get_executable_dir(char *out_dir, size_t out_size) {
    char raw_path[PATH_MAX];
    char resolved[PATH_MAX];

#if defined(__APPLE__)
    uint32_t sz = (uint32_t)sizeof(raw_path);
    if (_NSGetExecutablePath(raw_path, &sz) != 0) {
        return 0;
    }
#else
    ssize_t rlen = readlink("/proc/self/exe", raw_path, sizeof(raw_path) - 1);
    if (rlen <= 0) {
        return 0;
    }
    raw_path[rlen] = '\0';
#endif

    const char *src = raw_path;
    if (realpath(raw_path, resolved) != NULL) {
        src = resolved;
    }

    size_t len = strlen(src);
    if (len >= out_size) {
        return 0;
    }
    memcpy(out_dir, src, len + 1);

    char *slash = strrchr(out_dir, '/');
    if (!slash) {
        return 0;
    }
    if (slash == out_dir) {
        out_dir[1] = '\0';
    } else {
        *slash = '\0';
    }
    return 1;
}

static int discover_ort_lib(const char *explicit_path, void **out_dl, const OrtApi **out_api) {
    /* 1. Explicit path argument (strict if provided) */
    if (explicit_path && explicit_path[0]) {
        return try_open_ort_lib(explicit_path, out_dl, out_api);
    }

    /* 2. $ONNXRUNTIME_LIB environment variable */
    const char *env_lib = getenv("ONNXRUNTIME_LIB");
    if (env_lib && env_lib[0]) {
        if (try_open_ort_lib(env_lib, out_dl, out_api)) {
            return 1;
        }
    }

    /* 3. Standard system library names and locations */
    static const char *const sys_candidates[] = {
#if defined(__APPLE__)
        "libonnxruntime.dylib",
        "/opt/homebrew/lib/libonnxruntime.dylib",
        "/usr/local/lib/libonnxruntime.dylib",
#endif
        "libonnxruntime.so",
        "/usr/lib/x86_64-linux-gnu/libonnxruntime.so",
        "/usr/lib/aarch64-linux-gnu/libonnxruntime.so",
        "/usr/local/lib/libonnxruntime.so"
    };
    for (size_t i = 0; i < sizeof(sys_candidates) / sizeof(sys_candidates[0]); ++i) {
        if (try_open_ort_lib(sys_candidates[i], out_dl, out_api)) {
            return 1;
        }
    }

    /* 4. Search relative to current working directory and parent directories */
    char cwd[PATH_MAX];
    if (getcwd(cwd, sizeof(cwd)) != NULL) {
        if (walk_parents_for_ort(cwd, 8, out_dl, out_api)) {
            return 1;
        }
    }

    /* 5. Search relative to executable directory and parent directories */
    char exe_dir[PATH_MAX];
    if (get_executable_dir(exe_dir, sizeof(exe_dir))) {
        if (walk_parents_for_ort(exe_dir, 8, out_dl, out_api)) {
            return 1;
        }
    }

    return 0;
}

static int copy_if_readable(const char *path, char *out_path, size_t out_size) {
    if (!path || !path[0] || access(path, R_OK) != 0) {
        return 0;
    }
    size_t len = strlen(path);
    if (len >= out_size) {
        return 0;
    }
    memcpy(out_path, path, len + 1);
    return 1;
}

static int discover_emb_model_path(const char *explicit_path, char *out_path, size_t out_size) {
    /* 1. Explicit path argument (strict if provided) */
    if (explicit_path && explicit_path[0]) {
        return copy_if_readable(explicit_path, out_path, out_size);
    }

    /* 2. $SUBDAT_DIARIZER_MODEL environment variable */
    const char *env_model = getenv("SUBDAT_DIARIZER_MODEL");
    if (copy_if_readable(env_model, out_path, out_size)) {
        return 1;
    }

    /* 3. $HOME/.cache/subdat/wespeaker_resnet34_lm.onnx then wespeaker_campp.onnx */
    const char *home = getenv("HOME");
    if (home && home[0]) {
        int n = snprintf(out_path, out_size, "%s/.cache/subdat/wespeaker_resnet34_lm.onnx", home);
        if (n > 0 && (size_t)n < out_size && access(out_path, R_OK) == 0) {
            return 1;
        }
        n = snprintf(out_path, out_size, "%s/.cache/subdat/wespeaker_campp.onnx", home);
        if (n > 0 && (size_t)n < out_size && access(out_path, R_OK) == 0) {
            return 1;
        }
    }

    return 0;
}

static int discover_seg_model_path(const char *explicit_path, char *out_path, size_t out_size) {
    /* 1. Explicit path argument (strict if provided) */
    if (explicit_path && explicit_path[0]) {
        return copy_if_readable(explicit_path, out_path, out_size);
    }

    /* 2. $SUBDAT_DIARIZER_SEG_MODEL environment variable */
    const char *env_model = getenv("SUBDAT_DIARIZER_SEG_MODEL");
    if (copy_if_readable(env_model, out_path, out_size)) {
        return 1;
    }

    /* 3. $HOME/.cache/subdat/pyannote_segmentation_3_0.onnx */
    const char *home = getenv("HOME");
    if (home && home[0]) {
        int n = snprintf(out_path, out_size, "%s/.cache/subdat/pyannote_segmentation_3_0.onnx", home);
        if (n > 0 && (size_t)n < out_size && access(out_path, R_OK) == 0) {
            return 1;
        }
    }

    return 0;
}

static void introspect_session_names(const OrtApi *ort,
                                     const OrtSession *session,
                                     char *out_in, size_t in_cap, const char *def_in,
                                     char *out_out, size_t out_cap, const char *def_out,
                                     int *out_last_dim) {
    snprintf(out_in, in_cap, "%s", def_in);
    snprintf(out_out, out_cap, "%s", def_out);
    if (out_last_dim) {
        *out_last_dim = 0;
    }

    OrtAllocator *alloc = NULL;
    OrtStatus *st = ort->GetAllocatorWithDefaultOptions(&alloc);
    if (st != NULL || !alloc) {
        if (st) ort->ReleaseStatus(st);
    } else {
        char *in_name = NULL;
        st = ort->SessionGetInputName(session, 0, alloc, &in_name);
        if (st == NULL && in_name != NULL && in_name[0]) {
            snprintf(out_in, in_cap, "%s", in_name);
            alloc->Free(alloc, in_name);
        } else {
            if (st) ort->ReleaseStatus(st);
            if (in_name) alloc->Free(alloc, in_name);
        }

        char *out_name = NULL;
        st = ort->SessionGetOutputName(session, 0, alloc, &out_name);
        if (st == NULL && out_name != NULL && out_name[0]) {
            snprintf(out_out, out_cap, "%s", out_name);
            alloc->Free(alloc, out_name);
        } else {
            if (st) ort->ReleaseStatus(st);
            if (out_name) alloc->Free(alloc, out_name);
        }
    }

    if (out_last_dim) {
        OrtTypeInfo *type_info = NULL;
        st = ort->SessionGetOutputTypeInfo(session, 0, &type_info);
        if (st == NULL && type_info != NULL) {
            const OrtTensorTypeAndShapeInfo *tinfo = NULL;
            OrtStatus *st2 = ort->CastTypeInfoToTensorInfo(type_info, &tinfo);
            if (st2 == NULL && tinfo != NULL) {
                size_t ndims = 0;
                OrtStatus *st3 = ort->GetDimensionsCount(tinfo, &ndims);
                if (st3 == NULL && ndims > 0 && ndims <= 8) {
                    int64_t dims[8];
                    OrtStatus *st4 = ort->GetDimensions(tinfo, dims, ndims);
                    if (st4 == NULL) {
                        int64_t last_d = dims[ndims - 1];
                        if (last_d > 0 && last_d <= SUBDAT_MAX_EMB_DIM) {
                            *out_last_dim = (int)last_d;
                        }
                    } else {
                        ort->ReleaseStatus(st4);
                    }
                } else if (st3) {
                    ort->ReleaseStatus(st3);
                }
            } else if (st2) {
                ort->ReleaseStatus(st2);
            }
            ort->ReleaseTypeInfo(type_info);
        } else if (st) {
            ort->ReleaseStatus(st);
        }
    }
}

static void ort_cleanup_partial(subdat_diarizer *d) {
    if (d->ort) {
        if (d->seg_session) {
            d->ort->ReleaseSession(d->seg_session);
            d->seg_session = NULL;
        }
        if (d->emb_session) {
            d->ort->ReleaseSession(d->emb_session);
            d->emb_session = NULL;
        }
        if (d->session_opts) {
            d->ort->ReleaseSessionOptions(d->session_opts);
            d->session_opts = NULL;
        }
        if (d->mem_info) {
            d->ort->ReleaseMemoryInfo(d->mem_info);
            d->mem_info = NULL;
        }
        if (d->env) {
            d->ort->ReleaseEnv(d->env);
            d->env = NULL;
        }
        d->ort = NULL;
    }
    if (d->ort_dl) {
        dlclose(d->ort_dl);
        d->ort_dl = NULL;
    }
    d->use_ort = 0;
    d->use_seg = 0;
}

static int init_ort_sessions(subdat_diarizer *d, const subdat_diarizer_config *cfg) {
    const char *explicit_emb = cfg ? cfg->embedding_model_path : NULL;
    const char *explicit_seg = cfg ? cfg->seg_model_path : NULL;
    const char *explicit_ort = cfg ? cfg->ort_lib_path : NULL;
    int disable_seg = cfg ? cfg->disable_segmentation : 0;

    char resolved_emb[PATH_MAX];
    if (!discover_emb_model_path(explicit_emb, resolved_emb, sizeof(resolved_emb))) {
        return 0;
    }

    if (!discover_ort_lib(explicit_ort, &d->ort_dl, &d->ort)) {
        return 0;
    }

    OrtStatus *st = d->ort->CreateEnv(ORT_LOGGING_LEVEL_ERROR, "subdat_diarizer", &d->env);
    if (st != NULL) {
        d->ort->ReleaseStatus(st);
        ort_cleanup_partial(d);
        return 0;
    }

    st = d->ort->CreateSessionOptions(&d->session_opts);
    if (st != NULL) {
        d->ort->ReleaseStatus(st);
        ort_cleanup_partial(d);
        return 0;
    }

    st = d->ort->SetIntraOpNumThreads(d->session_opts, 4);
    if (st != NULL) {
        d->ort->ReleaseStatus(st);
        ort_cleanup_partial(d);
        return 0;
    }

    st = d->ort->SetSessionGraphOptimizationLevel(d->session_opts, ORT_ENABLE_ALL);
    if (st != NULL) {
        d->ort->ReleaseStatus(st);
        ort_cleanup_partial(d);
        return 0;
    }

    st = d->ort->CreateSession(d->env, resolved_emb, d->session_opts, &d->emb_session);
    if (st != NULL) {
        d->ort->ReleaseStatus(st);
        ort_cleanup_partial(d);
        return 0;
    }

    st = d->ort->CreateCpuMemoryInfo(OrtArenaAllocator, OrtMemTypeDefault, &d->mem_info);
    if (st != NULL) {
        d->ort->ReleaseStatus(st);
        ort_cleanup_partial(d);
        return 0;
    }

    int out_dim = 0;
    introspect_session_names(
        d->ort, d->emb_session,
        d->emb_input_name, sizeof(d->emb_input_name), "feats",
        d->emb_output_name, sizeof(d->emb_output_name), "embs",
        &out_dim
    );

    if (out_dim > 0) {
        d->emb_dim = out_dim;
        d->is_resnet34 = (out_dim == 256) ? 1 :
                         (out_dim == 512) ? 0 :
                         str_contains_icase(resolved_emb, "resnet");
    } else {
        d->is_resnet34 = str_contains_icase(resolved_emb, "resnet");
        d->emb_dim = d->is_resnet34 ? 256 : SUBDAT_MAX_EMB_DIM;
    }

    d->use_ort = 1;
    d->use_seg = 0;

    if (!disable_seg) {
        char resolved_seg[PATH_MAX];
        if (discover_seg_model_path(explicit_seg, resolved_seg, sizeof(resolved_seg))) {
            st = d->ort->CreateSession(d->env, resolved_seg, d->session_opts, &d->seg_session);
            if (st == NULL && d->seg_session != NULL) {
                introspect_session_names(
                    d->ort, d->seg_session,
                    d->seg_input_name, sizeof(d->seg_input_name), "x",
                    d->seg_output_name, sizeof(d->seg_output_name), "y",
                    NULL
                );
                d->use_seg = 1;
            } else {
                if (st) d->ort->ReleaseStatus(st);
                if (d->seg_session) {
                    d->ort->ReleaseSession(d->seg_session);
                    d->seg_session = NULL;
                }
            }
        }
    }

    return 1;
}

/* ============================================================================
 * Pyannote Segmentation 3.0 Powerset Decoding & 3!-Permutation Stitching
 * ============================================================================ */

static void free_seg_result(subdat_seg_result *seg) {
    if (!seg) {
        return;
    }
    free(seg->probs);
    free(seg->ov_prob);
    free(seg->clean_spk);
    seg->probs = NULL;
    seg->ov_prob = NULL;
    seg->clean_spk = NULL;
    seg->num_frames = 0;
}

static void powerset_to_probs(const float log_probs[SUBDAT_SEG_NUM_CLASSES],
                              float out_spk_probs[SUBDAT_SEG_NUM_SPK],
                              float out_single_probs[SUBDAT_SEG_NUM_SPK],
                              float *out_sil,
                              float *out_ov) {
    float q[SUBDAT_SEG_NUM_CLASSES];
    for (int c = 0; c < (int)SUBDAT_SEG_NUM_CLASSES; ++c) {
        q[c] = expf(log_probs[c]);
    }
    /* Powerset classes:
     * 0: silence, 1: spk0, 2: spk1, 3: spk2, 4: 0+1, 5: 0+2, 6: 1+2 */
    out_spk_probs[0] = q[1] + q[4] + q[5];
    out_spk_probs[1] = q[2] + q[4] + q[6];
    out_spk_probs[2] = q[3] + q[5] + q[6];

    out_single_probs[0] = q[1];
    out_single_probs[1] = q[2];
    out_single_probs[2] = q[3];

    *out_sil = q[0];
    *out_ov = q[4] + q[5] + q[6];
}

static int run_segmentation_pyannote(subdat_diarizer *d,
                                     const float *pcm,
                                     size_t count,
                                     subdat_seg_result *out_seg) {
    memset(out_seg, 0, sizeof(*out_seg));
    if (!d || !d->use_ort || !d->use_seg || !d->seg_session || !pcm || count == 0) {
        return 0;
    }

    double step = SUBDAT_SEG_STEP_SEC;
    double dur_sec = (double)count / SUBDAT_SAMPLE_RATE;
    size_t total_frames = (size_t)ceil(dur_sec / step);
    if (total_frames == 0) {
        total_frames = 1;
    }

    float (*acc_spk)[SUBDAT_SEG_NUM_SPK] =
        (float (*)[SUBDAT_SEG_NUM_SPK])calloc(total_frames, sizeof(*acc_spk));
    float (*acc_single)[SUBDAT_SEG_NUM_SPK] =
        (float (*)[SUBDAT_SEG_NUM_SPK])calloc(total_frames, sizeof(*acc_single));
    float *acc_sil = (float *)calloc(total_frames, sizeof(float));
    float *acc_ov = (float *)calloc(total_frames, sizeof(float));
    float *acc_w = (float *)calloc(total_frames, sizeof(float));
    int8_t *clean_spk = (int8_t *)malloc(total_frames * sizeof(int8_t));
    float *win_pcm = (float *)malloc((size_t)SUBDAT_SEG_WIN_SAMPLES * sizeof(float));

    if (!acc_spk || !acc_single || !acc_sil || !acc_ov || !acc_w || !clean_spk || !win_pcm) {
        free(acc_spk);
        free(acc_single);
        free(acc_sil);
        free(acc_ov);
        free(acc_w);
        free(clean_spk);
        free(win_pcm);
        return 0;
    }

    static const int perms[6][3] = {
        { 0, 1, 2 },
        { 0, 2, 1 },
        { 1, 0, 2 },
        { 1, 2, 0 },
        { 2, 0, 1 },
        { 2, 1, 0 }
    };

    float win_spk[SUBDAT_SEG_FRAMES_PER_WIN][SUBDAT_SEG_NUM_SPK];
    float win_single[SUBDAT_SEG_FRAMES_PER_WIN][SUBDAT_SEG_NUM_SPK];
    float win_sil[SUBDAT_SEG_FRAMES_PER_WIN];
    float win_ov[SUBDAT_SEG_FRAMES_PER_WIN];

    int ok = 1;
    size_t win_start = 0;
    size_t win_idx = 0;

    for (;;) {
        size_t avail = (win_start < count) ? (count - win_start) : 0;
        if (avail > (size_t)SUBDAT_SEG_WIN_SAMPLES) {
            avail = (size_t)SUBDAT_SEG_WIN_SAMPLES;
        }
        if (avail > 0) {
            memcpy(win_pcm, pcm + win_start, avail * sizeof(float));
        }
        if (avail < (size_t)SUBDAT_SEG_WIN_SAMPLES) {
            memset(win_pcm + avail, 0,
                   ((size_t)SUBDAT_SEG_WIN_SAMPLES - avail) * sizeof(float));
        }

        int64_t input_shape[3] = { 1, 1, (int64_t)SUBDAT_SEG_WIN_SAMPLES };
        const char *input_names[1] = { d->seg_input_name };
        const char *output_names[1] = { d->seg_output_name };
        OrtValue *input_tensor = NULL;
        OrtValue *output_tensor = NULL;
        OrtTensorTypeAndShapeInfo *shape_info = NULL;
        int win_ok = 0;

        pthread_mutex_lock(&d->seg_mutex);

        OrtStatus *st = d->ort->CreateTensorWithDataAsOrtValue(
            d->mem_info,
            win_pcm,
            (size_t)SUBDAT_SEG_WIN_SAMPLES * sizeof(float),
            input_shape,
            3,
            ONNX_TENSOR_ELEMENT_DATA_TYPE_FLOAT,
            &input_tensor
        );
        if (st != NULL) {
            d->ort->ReleaseStatus(st);
            goto win_done;
        }

        const OrtValue *inputs[1] = { input_tensor };
        OrtValue *outputs[1] = { NULL };
        st = d->ort->Run(d->seg_session, NULL, input_names, inputs, 1, output_names, 1, outputs);
        if (st != NULL) {
            d->ort->ReleaseStatus(st);
            goto win_done;
        }
        output_tensor = outputs[0];
        if (!output_tensor) {
            goto win_done;
        }

        size_t elem_count = 0;
        st = d->ort->GetTensorTypeAndShape(output_tensor, &shape_info);
        if (st != NULL) {
            d->ort->ReleaseStatus(st);
            goto win_done;
        }
        st = d->ort->GetTensorShapeElementCount(shape_info, &elem_count);
        if (st != NULL) {
            d->ort->ReleaseStatus(st);
            goto win_done;
        }

        void *raw_out = NULL;
        st = d->ort->GetTensorMutableData(output_tensor, &raw_out);
        if (st != NULL || !raw_out) {
            if (st) d->ort->ReleaseStatus(st);
            goto win_done;
        }

        if (elem_count >= (size_t)(SUBDAT_SEG_FRAMES_PER_WIN * SUBDAT_SEG_NUM_CLASSES)) {
            const float *logp = (const float *)raw_out;
            for (size_t f = 0; f < (size_t)SUBDAT_SEG_FRAMES_PER_WIN; ++f) {
                powerset_to_probs(
                    logp + f * (size_t)SUBDAT_SEG_NUM_CLASSES,
                    win_spk[f],
                    win_single[f],
                    &win_sil[f],
                    &win_ov[f]
                );
            }
            win_ok = 1;
        }

    win_done:
        if (shape_info) d->ort->ReleaseTensorTypeAndShapeInfo(shape_info);
        if (output_tensor) d->ort->ReleaseValue(output_tensor);
        if (input_tensor) d->ort->ReleaseValue(input_tensor);
        pthread_mutex_unlock(&d->seg_mutex);

        if (!win_ok) {
            ok = 0;
            break;
        }

        double win_start_sec = (double)win_start / SUBDAT_SAMPLE_RATE;

        /* Align overlapping window against accumulated global tracks via all 3! = 6 permutations */
        int best_perm_idx = 0;
        if (win_idx > 0) {
            double dot[SUBDAT_SEG_NUM_SPK][SUBDAT_SEG_NUM_SPK];
            memset(dot, 0, sizeof(dot));
            for (size_t f = 0; f < (size_t)SUBDAT_SEG_FRAMES_PER_WIN; ++f) {
                double t_mid = win_start_sec + ((double)f + 0.5) * step;
                if (t_mid > dur_sec + 0.5 * step) {
                    continue;
                }
                long long g_ll = llround(t_mid / step - 0.5);
                if (g_ll < 0) continue;
                size_t g = (size_t)g_ll;
                if (g >= total_frames || acc_w[g] <= 0.0f) {
                    continue;
                }
                float inv_w = 1.0f / acc_w[g];
                for (int gk = 0; gk < (int)SUBDAT_SEG_NUM_SPK; ++gk) {
                    double gp = (double)(acc_spk[g][gk] * inv_w);
                    for (int wk = 0; wk < (int)SUBDAT_SEG_NUM_SPK; ++wk) {
                        dot[gk][wk] += gp * (double)win_spk[f][wk];
                    }
                }
            }

            double best_score = -1.0;
            for (int p = 0; p < 6; ++p) {
                double score = dot[perms[p][0]][0] + dot[perms[p][1]][1] + dot[perms[p][2]][2];
                if (score > best_score + 1e-9) {
                    best_score = score;
                    best_perm_idx = p;
                }
            }
        }

        const int *perm = perms[best_perm_idx];
        for (size_t f = 0; f < (size_t)SUBDAT_SEG_FRAMES_PER_WIN; ++f) {
            double t_mid = win_start_sec + ((double)f + 0.5) * step;
            if (t_mid > dur_sec + 0.5 * step && f > 0) {
                continue;
            }
            long long g_ll = llround(t_mid / step - 0.5);
            if (g_ll < 0) continue;
            size_t g = (size_t)g_ll;
            if (g >= total_frames) {
                continue;
            }
            for (int wk = 0; wk < (int)SUBDAT_SEG_NUM_SPK; ++wk) {
                int gk = perm[wk];
                acc_spk[g][gk] += win_spk[f][wk];
                acc_single[g][gk] += win_single[f][wk];
            }
            acc_sil[g] += win_sil[f];
            acc_ov[g] += win_ov[f];
            acc_w[g] += 1.0f;
        }

        if (win_start + (size_t)SUBDAT_SEG_WIN_SAMPLES >= count) {
            break;
        }
        win_start += (size_t)SUBDAT_SEG_HOP_SAMPLES;
        win_idx++;
    }

    free(win_pcm);

    if (!ok) {
        free(acc_spk);
        free(acc_single);
        free(acc_sil);
        free(acc_ov);
        free(acc_w);
        free(clean_spk);
        return 0;
    }

    for (size_t g = 0; g < total_frames; ++g) {
        if (acc_w[g] > 0.0f) {
            float inv_w = 1.0f / acc_w[g];
            for (int k = 0; k < (int)SUBDAT_SEG_NUM_SPK; ++k) {
                acc_spk[g][k] *= inv_w;
                acc_single[g][k] *= inv_w;
            }
            acc_sil[g] *= inv_w;
            acc_ov[g] *= inv_w;
        }

        int best_k = 0;
        float best_p = acc_spk[g][0];
        for (int k = 1; k < (int)SUBDAT_SEG_NUM_SPK; ++k) {
            if (acc_spk[g][k] > best_p) {
                best_p = acc_spk[g][k];
                best_k = k;
            }
        }
        float second_p = 0.0f;
        for (int k = 0; k < (int)SUBDAT_SEG_NUM_SPK; ++k) {
            if (k != best_k && acc_spk[g][k] > second_p) {
                second_p = acc_spk[g][k];
            }
        }

        /* Clean single-speaker frame: dominant speaker without overlap or pure silence */
        if (best_p >= 0.42f &&
            acc_single[g][best_k] > acc_ov[g] &&
            second_p < 0.25f &&
            (acc_single[g][best_k] > acc_sil[g] || acc_sil[g] < 0.45f)) {
            clean_spk[g] = (int8_t)best_k;
        } else {
            clean_spk[g] = -1;
        }
    }

    free(acc_single);
    free(acc_sil);
    free(acc_w);

    out_seg->num_frames = total_frames;
    out_seg->step_sec = step;
    out_seg->probs = acc_spk;
    out_seg->ov_prob = acc_ov;
    out_seg->clean_spk = clean_spk;
    return 1;
}

/* ============================================================================
 * Embedding Extraction (Masked WeSpeaker ORT + Acoustic Fallback)
 * ============================================================================ */

static int compute_embedding_ort_masked(subdat_diarizer *d,
                                        const float *pcm,
                                        size_t count,
                                        const uint8_t *frame_mask,
                                        int use_voiced_mask,
                                        float *out_emb,
                                        int *out_dim,
                                        size_t *out_kept_frames,
                                        int *out_used_ext_mask) {
    if (out_kept_frames) *out_kept_frames = 0;
    if (out_used_ext_mask) *out_used_ext_mask = 0;
    if (!d || !d->use_ort || !d->emb_session || !pcm || count < (size_t)SUBDAT_FRAME_LEN) {
        return 0;
    }

    size_t num_frames = (count - (size_t)SUBDAT_FRAME_LEN) / (size_t)SUBDAT_FRAME_SHIFT + 1;
    size_t feat_elems = num_frames * (size_t)SUBDAT_NUM_MEL_BINS;
    float *feats = (float *)malloc(feat_elems * sizeof(float));
    if (!feats) {
        return 0;
    }

    int used_ext = 0;
    size_t extracted = extract_kaldi_fbank_masked(
        d, pcm, count, frame_mask, use_voiced_mask, feats, 1, &used_ext
    );
    if (extracted == 0) {
        free(feats);
        return 0;
    }
    if (out_kept_frames) *out_kept_frames = extracted;
    if (out_used_ext_mask) *out_used_ext_mask = used_ext;

    int64_t input_shape[3] = { 1, (int64_t)extracted, SUBDAT_NUM_MEL_BINS };
    const char *input_names[1] = { d->emb_input_name };
    const char *output_names[1] = { d->emb_output_name };
    OrtValue *input_tensor = NULL;
    OrtValue *output_tensor = NULL;
    OrtTensorTypeAndShapeInfo *shape_info = NULL;
    int ok = 0;

    pthread_mutex_lock(&d->ort_mutex);

    OrtStatus *st = d->ort->CreateTensorWithDataAsOrtValue(
        d->mem_info,
        feats,
        extracted * (size_t)SUBDAT_NUM_MEL_BINS * sizeof(float),
        input_shape,
        3,
        ONNX_TENSOR_ELEMENT_DATA_TYPE_FLOAT,
        &input_tensor
    );
    if (st != NULL) {
        d->ort->ReleaseStatus(st);
        goto done;
    }

    const OrtValue *inputs[1] = { input_tensor };
    OrtValue *outputs[1] = { NULL };
    st = d->ort->Run(d->emb_session, NULL, input_names, inputs, 1, output_names, 1, outputs);
    if (st != NULL) {
        d->ort->ReleaseStatus(st);
        goto done;
    }
    output_tensor = outputs[0];
    if (!output_tensor) {
        goto done;
    }

    size_t elem_count = 0;
    st = d->ort->GetTensorTypeAndShape(output_tensor, &shape_info);
    if (st != NULL) {
        d->ort->ReleaseStatus(st);
        goto done;
    }
    st = d->ort->GetTensorShapeElementCount(shape_info, &elem_count);
    if (st != NULL) {
        d->ort->ReleaseStatus(st);
        goto done;
    }

    void *raw_out = NULL;
    st = d->ort->GetTensorMutableData(output_tensor, &raw_out);
    if (st != NULL || !raw_out) {
        if (st) d->ort->ReleaseStatus(st);
        goto done;
    }

    if (elem_count > 0 && elem_count <= (size_t)SUBDAT_MAX_EMB_DIM) {
        memcpy(out_emb, raw_out, elem_count * sizeof(float));
        *out_dim = (int)elem_count;
        ok = 1;
    }

done:
    if (shape_info) {
        d->ort->ReleaseTensorTypeAndShapeInfo(shape_info);
    }
    if (output_tensor) {
        d->ort->ReleaseValue(output_tensor);
    }
    if (input_tensor) {
        d->ort->ReleaseValue(input_tensor);
    }
    pthread_mutex_unlock(&d->ort_mutex);
    free(feats);

    if (ok) {
        float norm = l2_normalize(out_emb, *out_dim);
        if (norm <= 1e-8f) {
            return 0;
        }
    }
    return ok;
}

static int compute_embedding_fallback_masked(const subdat_diarizer *d,
                                             const float *pcm,
                                             size_t count,
                                             const uint8_t *frame_mask,
                                             float *out_emb,
                                             int *out_dim,
                                             size_t *out_kept_frames,
                                             int *out_used_ext_mask) {
    if (out_kept_frames) *out_kept_frames = 0;
    if (out_used_ext_mask) *out_used_ext_mask = 0;
    if (!d || !pcm || count < (size_t)SUBDAT_FRAME_LEN) {
        return 0;
    }

    size_t num_frames = (count - (size_t)SUBDAT_FRAME_LEN) / (size_t)SUBDAT_FRAME_SHIFT + 1;
    size_t feat_elems = num_frames * (size_t)SUBDAT_NUM_MEL_BINS;
    float *feats = (float *)malloc(feat_elems * sizeof(float));
    if (!feats) {
        return 0;
    }

    int used_ext = 0;
    size_t extracted = extract_kaldi_fbank_masked(
        d, pcm, count, frame_mask, 1, feats, 0, &used_ext
    );
    if (extracted == 0) {
        free(feats);
        return 0;
    }
    if (out_kept_frames) *out_kept_frames = extracted;
    if (out_used_ext_mask) *out_used_ext_mask = used_ext;

    double acc[SUBDAT_FALLBACK_DIM];
    memset(acc, 0, sizeof(acc));

    for (size_t t = 0; t < extracted; ++t) {
        const float *row = feats + t * (size_t)SUBDAT_NUM_MEL_BINS;
        double frame_sum = 0.0;
        for (int m = 0; m < SUBDAT_FALLBACK_DIM; ++m) {
            frame_sum += (double)row[m];
        }
        float frame_mean = (float)(frame_sum / (double)SUBDAT_FALLBACK_DIM);
        for (int m = 0; m < SUBDAT_FALLBACK_DIM; ++m) {
            acc[m] += (double)(row[m] - frame_mean);
        }
    }

    free(feats);

    for (int m = 0; m < SUBDAT_FALLBACK_DIM; ++m) {
        out_emb[m] = (float)(acc[m] / (double)extracted);
    }

    *out_dim = SUBDAT_FALLBACK_DIM;
    float norm = l2_normalize(out_emb, *out_dim);
    return norm > 1e-8f ? 1 : 0;
}

static int compute_embedding_with_mask(subdat_diarizer *d,
                                       const float *pcm,
                                       size_t count,
                                       const uint8_t *frame_mask,
                                       int use_voiced_mask,
                                       float *out_emb,
                                       int *out_dim,
                                       size_t *out_kept_frames,
                                       int *out_used_ext_mask) {
    if (d->use_ort) {
        return compute_embedding_ort_masked(
            d, pcm, count, frame_mask, use_voiced_mask,
            out_emb, out_dim, out_kept_frames, out_used_ext_mask
        );
    }
    return compute_embedding_fallback_masked(
        d, pcm, count, frame_mask, out_emb, out_dim, out_kept_frames, out_used_ext_mask
    );
}

/* ============================================================================
 * Speaker Clustering State (Multi-Exemplar, Relaxation, LRU, Online Merge)
 * ============================================================================ */

static int cluster_effective_max_speakers(const subdat_cluster_state *st) {
    int cap;
    if (st->max_speakers > 0) {
        cap = st->max_speakers;
    } else {
        int extra_half_hours = st->elapsed_audio_sec > 0.0
                                   ? (int)(st->elapsed_audio_sec / SUBDAT_SPK_GROWTH_INTERVAL_SEC)
                                   : 0;
        cap = SUBDAT_DEFAULT_MAX_SPK + extra_half_hours * SUBDAT_SPK_GROWTH_PER_30M;
    }
    if (cap < 1) cap = 1;
    if (cap > SUBDAT_MAX_SPEAKERS_CAP) cap = SUBDAT_MAX_SPEAKERS_CAP;
    return cap;
}

static int cluster_active_count(const subdat_cluster_state *st) {
    int eff_max = cluster_effective_max_speakers(st);
    int n = 0;
    for (int i = 0; i < eff_max; ++i) {
        if (st->clusters[i].active) {
            n++;
        }
    }
    return n;
}

static int cluster_first_free_slot(const subdat_cluster_state *st) {
    int eff_max = cluster_effective_max_speakers(st);
    for (int i = 0; i < eff_max; ++i) {
        if (!st->clusters[i].active) {
            return i;
        }
    }
    return -1;
}

static int cluster_find_lru_slot(const subdat_cluster_state *st) {
    int eff_max = cluster_effective_max_speakers(st);
    /* First prefer evicting a probationary (< 3s clean speech) cluster so brief
     * transient/ad voices cannot evict established main-video speakers. */
    int prob_id = -1;
    uint64_t prob_min_seq = UINT64_MAX;
    int lru_id = 0;
    uint64_t min_seq = UINT64_MAX;
    for (int i = 0; i < eff_max; ++i) {
        if (!st->clusters[i].active) continue;
        if (st->clusters[i].clean_sec < SUBDAT_PROBATION_CLEAN_SEC &&
            st->clusters[i].last_seen_seq < prob_min_seq) {
            prob_min_seq = st->clusters[i].last_seen_seq;
            prob_id = i;
        }
        if (st->clusters[i].last_seen_seq < min_seq) {
            min_seq = st->clusters[i].last_seen_seq;
            lru_id = i;
        }
    }
    return prob_id >= 0 ? prob_id : lru_id;
}

static float cluster_score_embedding(const subdat_speaker_cluster *c,
                                     const float *emb,
                                     int dim) {
    float c_cos = dot_product(c->centroid, emb, dim);
    if (c->num_exemplars <= 0) {
        return c_cos;
    }
    float max_ex = -2.0f;
    for (int e = 0; e < c->num_exemplars; ++e) {
        float ex_cos = dot_product(c->exemplars[e], emb, dim);
        if (ex_cos > max_ex) {
            max_ex = ex_cos;
        }
    }
    return 0.60f * c_cos + 0.40f * max_ex;
}

static float compute_duration_relaxed_threshold(float base_thresh, float clean_sec) {
    if (clean_sec >= SUBDAT_DUR_RELAX_HIGH_SEC) {
        return base_thresh;
    }
    float clamped = clean_sec < SUBDAT_DUR_RELAX_LOW_SEC ? SUBDAT_DUR_RELAX_LOW_SEC : clean_sec;
    float frac = (SUBDAT_DUR_RELAX_HIGH_SEC - clamped) /
                 (SUBDAT_DUR_RELAX_HIGH_SEC - SUBDAT_DUR_RELAX_LOW_SEC);
    return base_thresh - SUBDAT_DUR_RELAX_MAX * frac;
}

static void cluster_init_slot(subdat_speaker_cluster *c,
                              const float *emb,
                              int dim,
                              float clean_sec,
                              uint64_t seq) {
    memset(c, 0, sizeof(*c));
    c->active = 1;
    c->num_exemplars = 1;
    c->next_exemplar_slot = 1;
    c->clean_sec = clean_sec;
    c->last_seen_seq = seq;
    memcpy(c->centroid, emb, (size_t)dim * sizeof(float));
    memcpy(c->exemplars[0], emb, (size_t)dim * sizeof(float));
}

static void cluster_add_diverse_exemplar(subdat_speaker_cluster *c,
                                         const float *emb,
                                         int dim) {
    float max_ex = -2.0f;
    for (int e = 0; e < c->num_exemplars; ++e) {
        float ex_cos = dot_product(c->exemplars[e], emb, dim);
        if (ex_cos > max_ex) {
            max_ex = ex_cos;
        }
    }
    if (max_ex >= SUBDAT_EXEMPLAR_DIV_THRESH) {
        return;
    }
    if (c->num_exemplars < SUBDAT_MAX_EXEMPLARS) {
        memcpy(c->exemplars[c->num_exemplars], emb, (size_t)dim * sizeof(float));
        c->num_exemplars++;
    } else {
        /* Keep exemplar[0] as anchor, cycle slots 1..MAX-1 */
        int slot = c->next_exemplar_slot;
        if (slot <= 0 || slot >= SUBDAT_MAX_EXEMPLARS) {
            slot = 1;
        }
        memcpy(c->exemplars[slot], emb, (size_t)dim * sizeof(float));
        c->next_exemplar_slot = (slot + 1 < SUBDAT_MAX_EXEMPLARS) ? (slot + 1) : 1;
    }
}

static void cluster_update_matched(subdat_speaker_cluster *c,
                                   const float *emb,
                                   int dim,
                                   float sim,
                                   float eff_thresh,
                                   float clean_sec,
                                   uint64_t seq) {
    if (seq > c->last_seen_seq) {
        c->last_seen_seq = seq;
    }
    c->clean_sec += clean_sec;

    float ema_margin = SUBDAT_EMA_CONF_MARGIN;
    if (c->clean_sec >= SUBDAT_MATURE_CLEAN_SEC) {
        ema_margin += SUBDAT_MATURE_EMA_EXTRA_MARGIN;
    }

    if (sim >= eff_thresh + ema_margin) {
        float *cent = c->centroid;
        for (int j = 0; j < dim; ++j) {
            cent[j] = SUBDAT_EMA_OLD * cent[j] + SUBDAT_EMA_NEW * emb[j];
        }
        (void)l2_normalize(cent, dim);
        cluster_add_diverse_exemplar(c, emb, dim);
    }
}

static void cluster_run_online_merge(subdat_cluster_state *st,
                                     int use_ort,
                                     subdat_subturn *turns,
                                     size_t num_turns) {
    float merge_thresh = use_ort ? SUBDAT_MERGE_COS_ORT : SUBDAT_MERGE_COS_FB;
    if (st->sim_threshold + 0.10f > merge_thresh) {
        merge_thresh = st->sim_threshold + 0.10f;
    }
    int dim = st->emb_dim;
    int eff_max = cluster_effective_max_speakers(st);

    for (int iter = 0; iter < eff_max; ++iter) {
        int merged = 0;
        for (int a = 0; a < eff_max && !merged; ++a) {
            if (!st->clusters[a].active) continue;
            for (int b = a + 1; b < eff_max; ++b) {
                if (!st->clusters[b].active) continue;

                float min_sec = st->clusters[a].clean_sec < st->clusters[b].clean_sec
                                    ? st->clusters[a].clean_sec
                                    : st->clusters[b].clean_sec;
                if (min_sec >= SUBDAT_MERGE_MAX_CLEAN_SEC) {
                    continue;
                }

                float cos_ab = dot_product(st->clusters[a].centroid, st->clusters[b].centroid, dim);
                if (cos_ab < merge_thresh) {
                    continue;
                }

                int keep = (st->clusters[a].clean_sec >= st->clusters[b].clean_sec) ? a : b;
                int drop = (keep == a) ? b : a;

                subdat_speaker_cluster *ck = &st->clusters[keep];
                subdat_speaker_cluster *cd = &st->clusters[drop];

                float wk = ck->clean_sec > 0.25f ? ck->clean_sec : 0.25f;
                float wd = cd->clean_sec > 0.25f ? cd->clean_sec : 0.25f;
                for (int j = 0; j < dim; ++j) {
                    ck->centroid[j] = wk * ck->centroid[j] + wd * cd->centroid[j];
                }
                (void)l2_normalize(ck->centroid, dim);
                ck->clean_sec += cd->clean_sec;
                if (cd->last_seen_seq > ck->last_seen_seq) {
                    ck->last_seen_seq = cd->last_seen_seq;
                }

                for (int e = 0; e < cd->num_exemplars; ++e) {
                    cluster_add_diverse_exemplar(ck, cd->exemplars[e], dim);
                }

                memset(cd, 0, sizeof(*cd));

                if (st->last_speaker_id == drop) {
                    st->last_speaker_id = keep;
                }
                if (turns) {
                    for (size_t u = 0; u < num_turns; ++u) {
                        if (turns[u].assigned && turns[u].speaker_id == drop) {
                            turns[u].speaker_id = keep;
                        }
                    }
                }
                merged = 1;
                break;
            }
        }
        if (!merged) {
            break;
        }
    }
}

/* ============================================================================
 * Sub-Turn Segmentation Integration Helpers
 * ============================================================================ */

static int seg_dominant_speaker_for_span(const subdat_seg_result *seg,
                                         double start_sec,
                                         double end_sec,
                                         double total_dur_sec,
                                         float *out_margin) {
    if (out_margin) *out_margin = 0.0f;
    if (!seg || !seg->probs || seg->num_frames == 0) {
        return -1;
    }

    double step = seg->step_sec;
    double s0 = start_sec < 0.0 ? 0.0 : (start_sec > total_dur_sec ? total_dur_sec : start_sec);
    double s1 = end_sec < s0 ? s0 : (end_sec > total_dur_sec ? total_dur_sec : end_sec);

    double mass[SUBDAT_SEG_NUM_SPK] = { 0.0, 0.0, 0.0 };
    double dur_acc = 0.0;

    long long f_start_ll = (long long)floor(s0 / step);
    long long f_end_ll = (long long)floor(s1 / step);
    if (f_start_ll < 0) f_start_ll = 0;
    if (f_end_ll >= (long long)seg->num_frames) f_end_ll = (long long)seg->num_frames - 1;

    if (s1 > s0 + 1e-6) {
        for (long long f = f_start_ll; f <= f_end_ll; ++f) {
            double f0 = (double)f * step;
            double f1 = f0 + step;
            double ov = (s1 < f1 ? s1 : f1) - (s0 > f0 ? s0 : f0);
            if (ov > 0.0) {
                for (int k = 0; k < (int)SUBDAT_SEG_NUM_SPK; ++k) {
                    mass[k] += ov * (double)seg->probs[f][k];
                }
                dur_acc += ov;
            }
        }
    } else if (f_start_ll < (long long)seg->num_frames) {
        for (int k = 0; k < (int)SUBDAT_SEG_NUM_SPK; ++k) {
            mass[k] = (double)seg->probs[f_start_ll][k];
        }
        dur_acc = 1.0;
    }

    double denom = dur_acc > 1e-6 ? dur_acc : 1.0;
    double mean_total = (mass[0] + mass[1] + mass[2]) / denom;

    if (mean_total >= 0.12) {
        int best_k = 0;
        if (mass[1] > mass[best_k]) best_k = 1;
        if (mass[2] > mass[best_k]) best_k = 2;
        double second_m = 0.0;
        for (int k = 0; k < (int)SUBDAT_SEG_NUM_SPK; ++k) {
            if (k != best_k && mass[k] > second_m) second_m = mass[k];
        }
        if (out_margin) {
            *out_margin = (float)((mass[best_k] - second_m) / denom);
        }
        return best_k;
    }

    /* Silent over the word/span itself: search nearest active frame within +/-0.20 s */
    double win0 = s0 - 0.20;
    double win1 = s1 + 0.20;
    if (win0 < 0.0) win0 = 0.0;
    if (win1 > total_dur_sec) win1 = total_dur_sec;

    long long sf0 = (long long)floor(win0 / step);
    long long sf1 = (long long)floor(win1 / step);
    if (sf0 < 0) sf0 = 0;
    if (sf1 >= (long long)seg->num_frames) sf1 = (long long)seg->num_frames - 1;

    int best_k = -1;
    double best_dist = 1e9;
    float best_prob = 0.0f;
    float best_second = 0.0f;
    for (long long f = sf0; f <= sf1; ++f) {
        float frame_max = 0.0f;
        int frame_k = 0;
        for (int k = 0; k < (int)SUBDAT_SEG_NUM_SPK; ++k) {
            if (seg->probs[f][k] > frame_max) {
                frame_max = seg->probs[f][k];
                frame_k = k;
            }
        }
        if (frame_max < 0.35f) {
            continue;
        }
        float frame_sec = 0.0f;
        for (int k = 0; k < (int)SUBDAT_SEG_NUM_SPK; ++k) {
            if (k != frame_k && seg->probs[f][k] > frame_sec) {
                frame_sec = seg->probs[f][k];
            }
        }
        double f_mid = ((double)f + 0.5) * step;
        double dist = 0.0;
        if (f_mid < s0) dist = s0 - f_mid;
        else if (f_mid > s1) dist = f_mid - s1;
        if (dist < best_dist - 1e-6 || (fabs(dist - best_dist) <= 1e-6 && frame_max > best_prob)) {
            best_dist = dist;
            best_prob = frame_max;
            best_second = frame_sec;
            best_k = frame_k;
        }
    }
    if (best_k >= 0 && out_margin) {
        *out_margin = best_prob - best_second;
    }
    return best_k;
}

static size_t seg_fbank_frame_idx(const subdat_seg_result *seg,
                                  size_t slice_start_sample,
                                  size_t fbank_t) {
    double center_sec = ((double)slice_start_sample +
                         (double)fbank_t * (double)SUBDAT_FRAME_SHIFT +
                         0.5 * (double)SUBDAT_FRAME_LEN) / SUBDAT_SAMPLE_RATE;
    long long sf = (long long)floor(center_sec / seg->step_sec);
    if (sf < 0) sf = 0;
    if (sf >= (long long)seg->num_frames) sf = (long long)seg->num_frames - 1;
    return (size_t)sf;
}

static int turns_in_same_window(const subdat_subturn *a, const subdat_subturn *b) {
    double min_s = a->start_sec < b->start_sec ? a->start_sec : b->start_sec;
    double max_e = a->end_sec > b->end_sec ? a->end_sec : b->end_sec;
    return (max_e - min_s) <= SUBDAT_SAME_WINDOW_SEC;
}

/* ============================================================================
 * Public C API
 * ============================================================================ */

subdat_diarizer *subdat_diarizer_create_ex(const subdat_diarizer_config *cfg) {
    subdat_diarizer *d = (subdat_diarizer *)calloc(1, sizeof(*d));
    if (!d) {
        return NULL;
    }

    if (pthread_mutex_init(&d->ort_mutex, NULL) != 0) {
        free(d);
        return NULL;
    }
    if (pthread_mutex_init(&d->seg_mutex, NULL) != 0) {
        pthread_mutex_destroy(&d->ort_mutex);
        free(d);
        return NULL;
    }

    init_dsp_tables(d);
    (void)init_ort_sessions(d, cfg);

    return d;
}

subdat_diarizer *subdat_diarizer_create(const char *model_path, const char *ort_lib_path) {
    subdat_diarizer_config cfg;
    memset(&cfg, 0, sizeof(cfg));
    cfg.embedding_model_path = model_path;
    cfg.ort_lib_path = ort_lib_path;
    return subdat_diarizer_create_ex(&cfg);
}

void subdat_diarizer_destroy(subdat_diarizer *d) {
    if (!d) {
        return;
    }
    ort_cleanup_partial(d);
    pthread_mutex_destroy(&d->seg_mutex);
    pthread_mutex_destroy(&d->ort_mutex);
    free(d);
}

const char *subdat_diarizer_backend(const subdat_diarizer *d) {
    if (!d || !d->use_ort) {
        return "acoustic-fallback";
    }
    if (d->use_seg) {
        return d->is_resnet34 ? "pyannote3+resnet34" : "pyannote3+cam++";
    }
    return d->is_resnet34 ? "wespeaker-resnet34" : "wespeaker-cam++";
}

subdat_diarizer_session *subdat_diarizer_session_create(subdat_diarizer *d,
                                                        int max_speakers,
                                                        float sim_threshold) {
    if (!d) {
        return NULL;
    }

    subdat_diarizer_session *s = (subdat_diarizer_session *)calloc(1, sizeof(*s));
    if (!s) {
        return NULL;
    }

    if (pthread_mutex_init(&s->mutex, NULL) != 0) {
        free(s);
        return NULL;
    }

    s->diarizer = d;
    if (max_speakers < 0) {
        max_speakers = 0;
    }
    if (max_speakers > SUBDAT_MAX_SPEAKERS_CAP) {
        max_speakers = SUBDAT_MAX_SPEAKERS_CAP;
    }
    s->state.max_speakers = max_speakers;
    s->state.elapsed_audio_sec = 0.0;

    if (sim_threshold <= 0.0f) {
        if (!d->use_ort) {
            s->state.sim_threshold = SUBDAT_DEFAULT_SIM_FB;
        } else {
            s->state.sim_threshold = d->is_resnet34
                                         ? SUBDAT_DEFAULT_SIM_RESNET
                                         : SUBDAT_DEFAULT_SIM_CAMPP;
        }
    } else {
        s->state.sim_threshold = sim_threshold;
    }

    s->state.emb_dim = d->use_ort
                           ? (d->emb_dim > 0 ? d->emb_dim : SUBDAT_MAX_EMB_DIM)
                           : SUBDAT_FALLBACK_DIM;
    s->state.last_speaker_id = 0;
    s->state.seq_counter = 0;

    return s;
}

void subdat_diarizer_session_reset(subdat_diarizer_session *s) {
    if (!s) {
        return;
    }
    pthread_mutex_lock(&s->mutex);
    s->state.last_speaker_id = 0;
    s->state.seq_counter = 0;
    s->state.elapsed_audio_sec = 0.0;
    memset(s->state.clusters, 0, sizeof(s->state.clusters));
    pthread_mutex_unlock(&s->mutex);
}

void subdat_diarizer_session_destroy(subdat_diarizer_session *s) {
    if (!s) {
        return;
    }
    pthread_mutex_destroy(&s->mutex);
    free(s);
}

int subdat_diarizer_diarize_words_with_context(subdat_diarizer_session *s,
                                               const float *pcm,
                                               size_t count,
                                               size_t context_samples,
                                               int context_speaker_id,
                                               subdat_word_span *words,
                                               size_t num_words,
                                               int read_only,
                                               float *out_sim) {
    if (!s || !s->diarizer || (num_words > 0 && !words)) {
        if (out_sim) *out_sim = 0.0f;
        return -1;
    }
    if (num_words == 0) {
        if (out_sim) *out_sim = 0.0f;
        return 0;
    }
    if (!pcm || count == 0) {
        pthread_mutex_lock(&s->mutex);
        int spk = s->state.last_speaker_id;
        pthread_mutex_unlock(&s->mutex);
        for (size_t i = 0; i < num_words; ++i) {
            words[i].speaker_id = spk;
        }
        if (out_sim) *out_sim = 0.0f;
        return 0;
    }

    if (context_samples >= count) {
        context_samples = 0;
    }

    subdat_diarizer *d = s->diarizer;
    double dur_sec = (double)count / SUBDAT_SAMPLE_RATE;
    double context_sec = (double)context_samples / SUBDAT_SAMPLE_RATE;
    double new_audio_sec = (double)(count - context_samples) / SUBDAT_SAMPLE_RATE;

    /* 1. Run Pyannote Segmentation 3.0 outside s->mutex */
    subdat_seg_result seg;
    memset(&seg, 0, sizeof(seg));
    int has_seg = 0;
    if (d->use_seg) {
        has_seg = run_segmentation_pyannote(d, pcm, count, &seg);
    }

    /* Dominant Pyannote local speaker in the trailing ~1.0s of lookback context */
    int context_local_k = -1;
    if (has_seg && context_samples > 0 && context_speaker_id >= 0) {
        double ctx_start = context_sec > 1.0 ? (context_sec - 1.0) : 0.0;
        float ctx_margin = 0.0f;
        int lk = seg_dominant_speaker_for_span(&seg, ctx_start, context_sec, dur_sec, &ctx_margin);
        if (lk >= 0 && ctx_margin >= 0.15f) {
            context_local_k = lk;
        }
    }

    /* 2. Per-word dominant Pyannote local speaker */
    int *word_local = (int *)malloc(num_words * sizeof(int));
    float *word_margin = (float *)calloc(num_words, sizeof(float));
    subdat_subturn *turns = (subdat_subturn *)calloc(num_words, sizeof(*turns));
    size_t *order = (size_t *)malloc(num_words * sizeof(size_t));
    if (!word_local || !word_margin || !turns || !order) {
        free(word_local);
        free(word_margin);
        free(turns);
        free(order);
        free_seg_result(&seg);
        if (out_sim) *out_sim = 0.0f;
        return -1;
    }

    for (size_t i = 0; i < num_words; ++i) {
        word_local[i] = has_seg
                            ? seg_dominant_speaker_for_span(&seg, words[i].start_sec, words[i].end_sec, dur_sec, &word_margin[i])
                            : -1;
    }

    /* 3. Partition into atomic sub-turns:
     *    1) Pyannote speaker switch (confident when no pause), OR
     *    2) sentence boundary, OR
     *    3) dialogue pause >= 0.08 s */
    size_t num_turns = 0;
    size_t t_start = 0;
    for (size_t i = 1; i <= num_words; ++i) {
        int split = (i == num_words);
        if (!split) {
            double gap = words[i].start_sec - words[i - 1].end_sec;
            int sent_end = ((words[i - 1].flags & SUBDAT_WORD_FLAG_SENTENCE_END) != 0);
            int strong_seg_switch = (word_local[i] >= 0 && word_local[i - 1] >= 0 &&
                                     word_local[i] != word_local[i - 1] &&
                                     (gap >= 0.015 || gap < -0.015 ||
                                      (word_margin[i] >= 0.25f && word_margin[i - 1] >= 0.25f)));
            int smart_gap = (gap >= 0.18 ||
                             (gap >= 0.08 &&
                              (!has_seg || word_margin[i] < 0.45f || word_margin[i - 1] < 0.45f)));
            if (strong_seg_switch || sent_end || smart_gap) {
                split = 1;
            }
        }
        if (split) {
            subdat_subturn *t = &turns[num_turns++];
            t->word_start = t_start;
            t->word_end = i;
            double mn = words[t_start].start_sec;
            double mx = words[t_start].end_sec;
            for (size_t w = t_start + 1; w < i; ++w) {
                if (words[w].start_sec < mn) mn = words[w].start_sec;
                if (words[w].end_sec > mx) mx = words[w].end_sec;
            }
            if (mn < 0.0) mn = 0.0;
            if (mn > dur_sec) mn = dur_sec;
            if (mx < mn) mx = mn;
            if (mx > dur_sec) mx = dur_sec;
            t->start_sec = mn;
            t->end_sec = mx;
            t->ends_with_sentence = ((words[i - 1].flags & SUBDAT_WORD_FLAG_SENTENCE_END) != 0);
            float t_margin = 0.0f;
            t->local_k = has_seg
                             ? seg_dominant_speaker_for_span(&seg, t->start_sec, t->end_sec, dur_sec, &t_margin)
                             : -1;
            t_start = i;
        }
    }

    /* 4. Merge tiny < 0.25 s sub-turns with adjacent compatible sub-turn (same local_k / no sentence end) */
    if (num_turns > 1) {
        size_t write_idx = 0;
        for (size_t r = 0; r < num_turns; ++r) {
            subdat_subturn cur = turns[r];
            double cur_dur = cur.end_sec - cur.start_sec;

            if (cur_dur < 0.25 && !cur.ends_with_sentence && r + 1 < num_turns) {
                subdat_subturn *nxt = &turns[r + 1];
                double gap = nxt->start_sec - cur.end_sec;
                int compat = (cur.local_k < 0 || nxt->local_k < 0 || cur.local_k == nxt->local_k);
                if (gap < 0.35 && compat) {
                    nxt->word_start = cur.word_start;
                    if (cur.start_sec < nxt->start_sec) nxt->start_sec = cur.start_sec;
                    if (cur.end_sec > nxt->end_sec) nxt->end_sec = cur.end_sec;
                    if (nxt->local_k < 0) nxt->local_k = cur.local_k;
                    continue;
                }
            }

            if (cur_dur < 0.25 && write_idx > 0) {
                subdat_subturn *prv = &turns[write_idx - 1];
                double gap = cur.start_sec - prv->end_sec;
                int compat = !prv->ends_with_sentence &&
                             (cur.local_k < 0 || prv->local_k < 0 || cur.local_k == prv->local_k);
                if (gap < 0.35 && compat) {
                    prv->word_end = cur.word_end;
                    if (cur.start_sec < prv->start_sec) prv->start_sec = cur.start_sec;
                    if (cur.end_sec > prv->end_sec) prv->end_sec = cur.end_sec;
                    prv->ends_with_sentence = cur.ends_with_sentence;
                    if (prv->local_k < 0) prv->local_k = cur.local_k;
                    continue;
                }
            }

            turns[write_idx++] = cur;
        }
        num_turns = write_idx;
    }

    /* 5. Extract clean-frame masked embedding for each sub-turn >= 0.25 s (4000 samples).
     *    In read_only live preview, bound latency to the most recent 6 sub-turns. */
    size_t emb_start_ti = (read_only && num_turns > 6u) ? (num_turns - 6u) : 0u;
    size_t num_emb = 0;
    for (size_t ti = emb_start_ti; ti < num_turns; ++ti) {
        subdat_subturn *t = &turns[ti];
        long long s0_ll = llround(t->start_sec * SUBDAT_SAMPLE_RATE);
        long long s1_ll = llround(t->end_sec * SUBDAT_SAMPLE_RATE);
        if (s0_ll < 0) s0_ll = 0;
        if (s1_ll < s0_ll) s1_ll = s0_ll;
        size_t s0 = (size_t)s0_ll;
        size_t s1 = (size_t)s1_ll;
        if (s0 > count) s0 = count;
        if (s1 > count) s1 = count;
        size_t slice_len = s1 - s0;

        if (slice_len < SUBDAT_SUBTURN_MIN_SAMPLES) {
            continue;
        }

        size_t num_fbank = (slice_len - (size_t)SUBDAT_FRAME_LEN) / (size_t)SUBDAT_FRAME_SHIFT + 1;
        uint8_t *mask = NULL;
        int use_voiced_fb = 1;
        size_t n_clean_fbank = 0;
        size_t n_prob_fbank = 0;
        size_t n_ov_fbank = 0;
        int apply_seg_mask = 0;

        if (has_seg && t->local_k >= 0 && num_fbank > 0) {
            mask = (uint8_t *)malloc(num_fbank * sizeof(uint8_t));
            if (mask) {
                for (size_t f = 0; f < num_fbank; ++f) {
                    size_t sf = seg_fbank_frame_idx(&seg, s0, f);
                    if (seg.ov_prob && seg.ov_prob[sf] >= 0.25f) {
                        n_ov_fbank++;
                    }
                    uint8_t keep = (seg.clean_spk[sf] == (int8_t)t->local_k) ? 1u : 0u;
                    mask[f] = keep;
                }

                /* Bridge tiny <= 3-frame (30 ms) internal non-overlap holes so 2D CNN doesn't splice mid-syllable */
                for (size_t f = 1; f + 1 < num_fbank; ++f) {
                    if (mask[f] == 0 && mask[f - 1] == 1) {
                        size_t gap_end = f;
                        while (gap_end < num_fbank && mask[gap_end] == 0 && gap_end - f <= 3u) {
                            size_t sf = seg_fbank_frame_idx(&seg, s0, gap_end);
                            if (seg.ov_prob && seg.ov_prob[sf] >= 0.25f) {
                                break;
                            }
                            gap_end++;
                        }
                        if (gap_end < num_fbank && mask[gap_end] == 1 && gap_end - f <= 3u) {
                            for (size_t g = f; g < gap_end; ++g) {
                                mask[g] = 1u;
                            }
                        }
                    }
                }

                for (size_t f = 0; f < num_fbank; ++f) {
                    n_clean_fbank += mask[f];
                }

                /* Only apply Pyannote clean mask when overlap/competing speech exists OR >= 75% of frames are clean */
                if ((n_ov_fbank >= 6u && n_clean_fbank >= SUBDAT_MIN_MASK_FRAMES) ||
                    (n_clean_fbank >= SUBDAT_MIN_MASK_FRAMES && n_clean_fbank * 4u >= num_fbank * 3u)) {
                    apply_seg_mask = 1;
                } else if (n_ov_fbank >= 6u) {
                    for (size_t f = 0; f < num_fbank; ++f) {
                        size_t sf = seg_fbank_frame_idx(&seg, s0, f);
                        uint8_t keep = (seg.probs[sf][t->local_k] >= 0.45f) ? 1u : 0u;
                        mask[f] = keep;
                        n_prob_fbank += keep;
                    }
                    if (n_prob_fbank >= SUBDAT_MIN_MASK_FRAMES) {
                        apply_seg_mask = 1;
                    }
                }
            }
        }

        size_t kept_frames = 0;
        int used_ext = 0;
        int ok = compute_embedding_with_mask(
            d, pcm + s0, slice_len, apply_seg_mask ? mask : NULL, use_voiced_fb,
            t->emb, &t->emb_dim, &kept_frames, &used_ext
        );
        free(mask);

        if (ok && t->emb_dim > 0) {
            t->has_emb = 1;
            float span_dur = (float)(t->end_sec - t->start_sec);
            float kept_sec = (float)kept_frames * ((float)SUBDAT_FRAME_SHIFT / (float)SUBDAT_SAMPLE_RATE);
            if (kept_sec > span_dur) kept_sec = span_dur;

            if (has_seg && t->local_k >= 0) {
                if (n_clean_fbank >= SUBDAT_MIN_MASK_FRAMES &&
                    (apply_seg_mask || n_clean_fbank * 2u >= num_fbank)) {
                    t->used_clean_mask = 1;
                    t->clean_sec = kept_sec;
                } else if (n_prob_fbank >= SUBDAT_MIN_MASK_FRAMES && apply_seg_mask) {
                    t->used_clean_mask = 0;
                    t->clean_sec = 0.75f * kept_sec;
                } else {
                    t->used_clean_mask = 0;
                    t->clean_sec = kept_sec > 0.25f ? kept_sec : span_dur;
                }
            } else {
                t->used_clean_mask = 0;
                t->clean_sec = kept_sec > 0.25f ? kept_sec : span_dur;
            }
            order[num_emb++] = ti;
        }
    }

    free_seg_result(&seg);

    /* 6. Sort embedded sub-turns by descending clean_sec (stable tie-break by chronological order) */
    for (size_t i = 1; i < num_emb; ++i) {
        size_t key = order[i];
        float key_sec = turns[key].clean_sec;
        size_t j = i;
        while (j > 0) {
            size_t prev = order[j - 1];
            float prev_sec = turns[prev].clean_sec;
            if (prev_sec > key_sec + 1e-6f ||
                (fabsf(prev_sec - key_sec) <= 1e-6f && prev < key)) {
                break;
            }
            order[j] = prev;
            j--;
        }
        order[j] = key;
    }

    /* 7. Cluster matching / registration / online merge (clone state if read_only) */
    subdat_cluster_state *scratch = NULL;
    subdat_cluster_state *state = NULL;
    int snap_last_spk = 0;

    if (read_only) {
        scratch = (subdat_cluster_state *)malloc(sizeof(*scratch));
        if (!scratch) {
            free(word_local);
            free(word_margin);
            free(turns);
            free(order);
            if (out_sim) *out_sim = 0.0f;
            return -1;
        }
        pthread_mutex_lock(&s->mutex);
        memcpy(scratch, &s->state, sizeof(*scratch));
        snap_last_spk = s->state.last_speaker_id;
        pthread_mutex_unlock(&s->mutex);
        state = scratch;
    } else {
        pthread_mutex_lock(&s->mutex);
        state = &s->state;
        snap_last_spk = state->last_speaker_id;
    }

    uint64_t base_seq = state->seq_counter;
    float sim_sum = 0.0f;
    size_t sim_count = 0;

    for (size_t p = 0; p < num_emb; ++p) {
        size_t ti = order[p];
        subdat_subturn *cur = &turns[ti];
        int dim = cur->emb_dim < state->emb_dim ? cur->emb_dim : state->emb_dim;
        if (state->emb_dim > SUBDAT_MAX_EMB_DIM || cluster_active_count(state) == 0) {
            state->emb_dim = cur->emb_dim;
            dim = cur->emb_dim;
        }

        int active_n = cluster_active_count(state);
        int best_id = -1;
        float best_sim = -2.0f;
        int raw_best_id = -1;
        float raw_best_sim = -2.0f;
        int best_was_blocked = 0;

        int eff_max = cluster_effective_max_speakers(state);
        for (int c = 0; c < eff_max; ++c) {
            if (!state->clusters[c].active) {
                continue;
            }
            float sim = cluster_score_embedding(&state->clusters[c], cur->emb, dim);
            if (sim > raw_best_sim) {
                raw_best_sim = sim;
                raw_best_id = c;
            }

            /* Same-window distinct-speaker constraint: do not collapse two different
             * Pyannote clean local speakers in the same 10 s window into one global ID
             * unless cos(emb1, emb2) >= 0.62 (require >= 0.45 s clean speech on each to avoid Pyannote smear on <0.45s turns). */
            int blocked = 0;
            if (has_seg && cur->used_clean_mask && cur->local_k >= 0 && cur->clean_sec >= 0.45f) {
                for (size_t q = 0; q < p; ++q) {
                    const subdat_subturn *other = &turns[order[q]];
                    if (!other->assigned || !other->has_emb || other->speaker_id != c) {
                        continue;
                    }
                    if (other->used_clean_mask && other->local_k >= 0 &&
                        other->clean_sec >= 0.45f &&
                        other->local_k != cur->local_k &&
                        turns_in_same_window(cur, other)) {
                        float pair_cos = dot_product(cur->emb, other->emb, dim);
                        if (pair_cos < SUBDAT_PAIR_SAME_SPK_COS) {
                            blocked = 1;
                            break;
                        }
                    }
                }
            }

            if (!blocked && sim > best_sim) {
                best_sim = sim;
                best_id = c;
            }
            if (blocked) {
                best_was_blocked = 1;
            }
        }

        /* Distinct local speaker confirmed only when cur has clean frames and best_id
         * does NOT already represent cur->local_k in this window. */
        int distinct_local_confirmed = 0;
        if (has_seg && cur->used_clean_mask && cur->local_k >= 0) {
            int same_local_exists_other = 0;
            int diff_local_exists = 0;
            int best_id_has_same_local = 0;
            for (size_t q = 0; q < p; ++q) {
                const subdat_subturn *other = &turns[order[q]];
                if (!other->assigned || !other->used_clean_mask || other->local_k < 0) continue;
                if (!turns_in_same_window(cur, other)) continue;
                if (other->local_k != cur->local_k) {
                    diff_local_exists = 1;
                } else {
                    same_local_exists_other = 1;
                    if (other->speaker_id == best_id) {
                        best_id_has_same_local = 1;
                    }
                }
            }
            if (best_was_blocked && raw_best_id >= 0 && (best_id < 0 || raw_best_id != best_id)) {
                distinct_local_confirmed = 1;
            } else if (diff_local_exists && !same_local_exists_other && !best_id_has_same_local) {
                distinct_local_confirmed = 1;
            }
        }

        float eff_thresh = compute_duration_relaxed_threshold(state->sim_threshold, cur->clean_sec);
        uint64_t turn_seq = base_seq + (uint64_t)ti + 1u;
        int assigned = state->last_speaker_id;
        float report_sim = best_id >= 0 ? best_sim : (raw_best_id >= 0 ? raw_best_sim : 0.0f);

        if (active_n == 0) {
            assigned = 0;
            cluster_init_slot(&state->clusters[0], cur->emb, dim, cur->clean_sec, turn_seq);
            report_sim = 1.0f;
        } else if (best_id >= 0 && best_sim >= eff_thresh) {
            assigned = best_id;
            if (!read_only) {
                cluster_update_matched(
                    &state->clusters[assigned], cur->emb, dim,
                    best_sim, eff_thresh, cur->clean_sec, turn_seq
                );
            }
        } else {
            int can_create_new =
                (cur->clean_sec >= 0.75f) ||
                (cur->clean_sec >= 0.35f && (best_id < 0 || best_sim < eff_thresh - 0.12f)) ||
                (cur->clean_sec >= 0.35f && distinct_local_confirmed);

            if (can_create_new) {
                int slot = cluster_first_free_slot(state);
                if (slot < 0) {
                    slot = cluster_find_lru_slot(state);
                }
                assigned = slot;
                cluster_init_slot(&state->clusters[assigned], cur->emb, dim, cur->clean_sec, turn_seq);
            } else if (best_id >= 0 && best_sim >= eff_thresh - SUBDAT_SHORT_MATCH_MARGIN) {
                assigned = best_id;
            } else if (best_id >= 0 && active_n == 1) {
                assigned = best_id;
            } else {
                assigned = snap_last_spk;
            }
        }

        cur->assigned = 1;
        cur->speaker_id = assigned;
        cur->match_sim = report_sim;
        sim_sum += report_sim;
        sim_count++;

        if (!read_only) {
            cluster_run_online_merge(state, d->use_ort, turns, num_turns);
        }
    }

    if (!read_only) {
        state->seq_counter = base_seq + (uint64_t)num_turns + 1u;
        state->elapsed_audio_sec += new_audio_sec;
    }

    /* 8. Inherit < 0.25 s (or un-embedded) sub-turns */
    for (size_t ti = 0; ti < num_turns; ++ti) {
        if (turns[ti].assigned) {
            continue;
        }
        int inherited = -1;
        /* If this is the opening sub-turn and lookback context is active, check whether
         * Pyannote links it to the trailing lookback speaker or detects a boundary switch. */
        int boundary_switched = 0;
        if (ti == 0 && context_local_k >= 0 && context_speaker_id >= 0 && turns[0].local_k >= 0) {
            if (turns[0].local_k == context_local_k) {
                inherited = context_speaker_id;
            } else {
                boundary_switched = 1;
            }
        }
        if (inherited < 0 && has_seg && turns[ti].local_k >= 0) {
            double best_dist = 1e9;
            for (size_t u = 0; u < num_turns; ++u) {
                if (!turns[u].assigned || turns[u].local_k != turns[ti].local_k) {
                    continue;
                }
                if (!turns_in_same_window(&turns[ti], &turns[u])) {
                    continue;
                }
                double d_mid = fabs(0.5 * (turns[u].start_sec + turns[u].end_sec) -
                                    0.5 * (turns[ti].start_sec + turns[ti].end_sec));
                if (d_mid < best_dist) {
                    best_dist = d_mid;
                    inherited = turns[u].speaker_id;
                }
            }
        }
        if (inherited < 0 && ti > 0 && turns[ti - 1].assigned) {
            inherited = turns[ti - 1].speaker_id;
        }
        if (inherited < 0 && ti == 0) {
            for (size_t u = 1; u < num_turns; ++u) {
                if (turns[u].assigned && (!boundary_switched || turns[u].speaker_id != context_speaker_id)) {
                    inherited = turns[u].speaker_id;
                    break;
                }
            }
        }
        if (inherited < 0) {
            inherited = snap_last_spk;
        }
        turns[ti].assigned = 1;
        turns[ti].speaker_id = inherited;
    }

    /* 9. Stamp words[i].speaker_id and finalize session state */
    for (size_t ti = 0; ti < num_turns; ++ti) {
        int spk = turns[ti].speaker_id;
        for (size_t w = turns[ti].word_start; w < turns[ti].word_end; ++w) {
            words[w].speaker_id = spk;
        }
    }

    if (!read_only) {
        state->last_speaker_id = words[num_words - 1].speaker_id;
        pthread_mutex_unlock(&s->mutex);
    } else {
        free(scratch);
    }

    free(word_local);
    free(word_margin);
    free(turns);
    free(order);

    if (out_sim) {
        *out_sim = sim_count > 0 ? (sim_sum / (float)sim_count) : 0.0f;
    }
    return 0;
}

int subdat_diarizer_diarize_words(subdat_diarizer_session *s,
                                  const float *pcm,
                                  size_t count,
                                  subdat_word_span *words,
                                  size_t num_words,
                                  int read_only,
                                  float *out_sim) {
    return subdat_diarizer_diarize_words_with_context(
        s, pcm, count, 0, -1, words, num_words, read_only, out_sim
    );
}

int subdat_diarizer_identify(subdat_diarizer_session *s,
                             const float *pcm,
                             size_t count,
                             float *out_sim) {
    if (!s || !s->diarizer) {
        if (out_sim) *out_sim = 0.0f;
        return 0;
    }

    /* Guard against tiny noisy clips (< 0.30 s) */
    if (!pcm || count < SUBDAT_MIN_SAMPLES) {
        pthread_mutex_lock(&s->mutex);
        int id = s->state.last_speaker_id;
        pthread_mutex_unlock(&s->mutex);
        if (out_sim) *out_sim = 0.0f;
        return id;
    }

    float emb[SUBDAT_MAX_EMB_DIM];
    int emb_dim = 0;
    size_t kept_frames = 0;
    int ok = compute_embedding_with_mask(
        s->diarizer, pcm, count, NULL, 1, emb, &emb_dim, &kept_frames, NULL
    );

    if (!ok || emb_dim <= 0) {
        pthread_mutex_lock(&s->mutex);
        int id = s->state.last_speaker_id;
        pthread_mutex_unlock(&s->mutex);
        if (out_sim) *out_sim = 0.0f;
        return id;
    }

    float clean_sec = (float)kept_frames * ((float)SUBDAT_FRAME_SHIFT / (float)SUBDAT_SAMPLE_RATE);
    if (clean_sec <= 0.0f) {
        clean_sec = (float)count / (float)SUBDAT_SAMPLE_RATE;
    }

    pthread_mutex_lock(&s->mutex);
    subdat_cluster_state *st = &s->state;
    uint64_t seq = ++st->seq_counter;

    int active_n = cluster_active_count(st);
    if (active_n == 0) {
        if (count < SUBDAT_MIN_NEW_SPEAKER_SAMPLES) {
            int id = st->last_speaker_id;
            pthread_mutex_unlock(&s->mutex);
            if (out_sim) *out_sim = 0.0f;
            return id;
        }
        st->emb_dim = emb_dim;
        cluster_init_slot(&st->clusters[0], emb, emb_dim, clean_sec, seq);
        st->last_speaker_id = 0;
        pthread_mutex_unlock(&s->mutex);
        if (out_sim) *out_sim = 1.0f;
        return 0;
    }

    int dim = emb_dim < st->emb_dim ? emb_dim : st->emb_dim;
    int best_id = 0;
    float best_sim = -2.0f;

    st->elapsed_audio_sec += (double)count / SUBDAT_SAMPLE_RATE;
    int eff_max = cluster_effective_max_speakers(st);
    for (int i = 0; i < eff_max; ++i) {
        if (!st->clusters[i].active) continue;
        float sim = cluster_score_embedding(&st->clusters[i], emb, dim);
        if (sim > best_sim) {
            best_sim = sim;
            best_id = i;
        }
    }

    float eff_thresh = compute_duration_relaxed_threshold(st->sim_threshold, clean_sec);
    int assigned = st->last_speaker_id;
    if (best_sim >= eff_thresh) {
        assigned = best_id;
        cluster_update_matched(
            &st->clusters[assigned], emb, dim, best_sim, eff_thresh, clean_sec, seq
        );
    } else if (count >= SUBDAT_MIN_NEW_SPEAKER_SAMPLES) {
        int slot = cluster_first_free_slot(st);
        if (slot < 0) {
            slot = cluster_find_lru_slot(st);
        }
        assigned = slot;
        cluster_init_slot(&st->clusters[assigned], emb, dim, clean_sec, seq);
    } else {
        if (best_sim >= eff_thresh - SUBDAT_SHORT_MATCH_MARGIN) {
            assigned = best_id;
        } else {
            assigned = st->last_speaker_id;
        }
    }

    st->last_speaker_id = assigned;
    cluster_run_online_merge(st, s->diarizer->use_ort, NULL, 0);
    assigned = st->last_speaker_id;
    pthread_mutex_unlock(&s->mutex);

    if (out_sim) {
        *out_sim = best_sim;
    }
    return assigned;
}

int subdat_diarizer_predict(subdat_diarizer_session *s,
                            const float *pcm,
                            size_t count,
                            int current_speaker_id,
                            float *out_sim) {
    const size_t min_predict_samples = 7200u;      /* 0.45 s at 16 kHz */
    const size_t min_preview_new_samples = 19200u; /* 1.20 s at 16 kHz */

    if (!s || !s->diarizer || !pcm || count < min_predict_samples) {
        if (out_sim) *out_sim = 0.0f;
        return current_speaker_id >= 0 ? current_speaker_id : 0;
    }

    pthread_mutex_lock(&s->mutex);
    int active_n = cluster_active_count(&s->state);
    pthread_mutex_unlock(&s->mutex);

    if (active_n <= 0) {
        if (out_sim) *out_sim = 0.0f;
        return current_speaker_id >= 0 ? current_speaker_id : 0;
    }

    float emb[SUBDAT_MAX_EMB_DIM];
    int emb_dim = 0;
    size_t kept_frames = 0;
    int ok = compute_embedding_with_mask(
        s->diarizer, pcm, count, NULL, 1, emb, &emb_dim, &kept_frames, NULL
    );

    if (!ok || emb_dim <= 0) {
        if (out_sim) *out_sim = 0.0f;
        return current_speaker_id >= 0 ? current_speaker_id : 0;
    }

    pthread_mutex_lock(&s->mutex);
    subdat_cluster_state *st = &s->state;
    if (cluster_active_count(st) <= 0) {
        pthread_mutex_unlock(&s->mutex);
        if (out_sim) *out_sim = 0.0f;
        return current_speaker_id >= 0 ? current_speaker_id : 0;
    }

    int dim = emb_dim < st->emb_dim ? emb_dim : st->emb_dim;
    int best_id = 0;
    float best_sim = -2.0f;
    float current_sim = -2.0f;

    int eff_max = cluster_effective_max_speakers(st);
    for (int i = 0; i < eff_max; ++i) {
        if (!st->clusters[i].active) continue;
        float sim = cluster_score_embedding(&st->clusters[i], emb, dim);
        if (sim > best_sim) {
            best_sim = sim;
            best_id = i;
        }
        if (i == current_speaker_id) {
            current_sim = sim;
        }
    }

    float clean_sec = (float)kept_frames * ((float)SUBDAT_FRAME_SHIFT / (float)SUBDAT_SAMPLE_RATE);
    if (clean_sec <= 0.0f) {
        clean_sec = (float)count / (float)SUBDAT_SAMPLE_RATE;
    }
    float eff_thresh = compute_duration_relaxed_threshold(st->sim_threshold, clean_sec);
    int predicted = current_speaker_id >= 0 ? current_speaker_id : st->last_speaker_id;

    if (best_id != predicted &&
        best_sim >= eff_thresh + 0.04f &&
        (current_sim < -1.5f || best_sim >= current_sim + 0.12f)) {
        predicted = best_id;
    } else if (best_id == predicted && best_sim >= eff_thresh) {
        predicted = best_id;
    } else if (count >= min_preview_new_samples &&
               best_sim < eff_thresh - 0.14f) {
        int next_slot = cluster_first_free_slot(st);
        if (next_slot >= 0) {
            predicted = next_slot;
        }
    }

    pthread_mutex_unlock(&s->mutex);

    if (out_sim) {
        *out_sim = best_sim;
    }
    return predicted;
}
