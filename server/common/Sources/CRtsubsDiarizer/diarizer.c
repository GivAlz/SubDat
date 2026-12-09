#define _POSIX_C_SOURCE 200809L
#if defined(__APPLE__) && !defined(_DARWIN_C_SOURCE)
#define _DARWIN_C_SOURCE
#endif

#include "include/diarizer.h"

#define ORT_API_MANUAL_INIT
#include "onnxruntime_c_api.h"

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

/* Audio & Kaldi FBank constants (WeSpeaker CAM++ @ 16 kHz) */
#define RTSUBS_SAMPLE_RATE      16000.0
#define RTSUBS_FRAME_LEN        400     /* 25 ms */
#define RTSUBS_FRAME_SHIFT      160     /* 10 ms */
#define RTSUBS_FFT_SIZE         512
#define RTSUBS_FFT_BITS         9
#define RTSUBS_NUM_FFT_BINS     257     /* FFT_SIZE / 2 + 1 */
#define RTSUBS_NUM_MEL_BINS     80
#define RTSUBS_MEL_LOW_FREQ     20.0
#define RTSUBS_MEL_HIGH_FREQ    7600.0
#define RTSUBS_PREEMPH_COEFF    0.97f
#define RTSUBS_PCM16_SCALE      32768.0f
#define RTSUBS_ENERGY_FLOOR     1e-10f

#define RTSUBS_MIN_SAMPLES              11200u  /* 0.70 s at 16 kHz (match existing speaker) */
#define RTSUBS_MIN_NEW_SPEAKER_SAMPLES  17600u  /* 1.10 s at 16 kHz (register new speaker cluster) */
#define RTSUBS_MAX_EMB_DIM              512
#define RTSUBS_FALLBACK_DIM             RTSUBS_NUM_MEL_BINS
#define RTSUBS_DEFAULT_MAX_SPK          6
#define RTSUBS_MAX_SPEAKERS_CAP         32
#define RTSUBS_DEFAULT_SIM_ORT          0.42f
#define RTSUBS_DEFAULT_SIM_FB           0.78f
#define RTSUBS_EMA_OLD                  0.88f
#define RTSUBS_EMA_NEW                  0.12f
#define RTSUBS_EMA_CONF_MARGIN          0.08f
#define RTSUBS_SHORT_MATCH_MARGIN       0.10f

struct rtsubs_diarizer {
    /* Precomputed DSP tables */
    float    povey_window[RTSUBS_FRAME_LEN];
    uint16_t fft_bitrev[RTSUBS_FFT_SIZE];
    float    fft_twiddle_re[RTSUBS_FFT_SIZE / 2];
    float    fft_twiddle_im[RTSUBS_FFT_SIZE / 2];
    int      mel_start[RTSUBS_NUM_MEL_BINS];
    int      mel_end[RTSUBS_NUM_MEL_BINS];
    float    mel_weights[RTSUBS_NUM_MEL_BINS][RTSUBS_NUM_FFT_BINS];

    /* ONNX Runtime state (NULL / 0 when using acoustic fallback) */
    int                 use_ort;
    void               *ort_dl;
    const OrtApi       *ort;
    OrtEnv             *env;
    OrtSessionOptions  *session_opts;
    OrtSession         *session;
    OrtMemoryInfo      *mem_info;
    pthread_mutex_t     ort_mutex;
};

struct rtsubs_diarizer_session {
    rtsubs_diarizer *diarizer;
    pthread_mutex_t  mutex;
    int              max_speakers;
    float            sim_threshold;
    int              emb_dim;
    int              num_speakers;
    int              last_speaker_id;
    float            centroids[RTSUBS_MAX_SPEAKERS_CAP][RTSUBS_MAX_EMB_DIM];
};

/* ============================================================================
 * Precomputed DSP Tables & Kaldi 80-bin Log-Mel FBank
 * ============================================================================ */

static double hz_to_mel_kaldi(double freq_hz) {
    return 1127.0 * log(1.0 + freq_hz / 700.0);
}

static void init_dsp_tables(rtsubs_diarizer *d) {
    /* Povey window: (0.5 - 0.5 * cos(2*pi*n / (N - 1)))^0.85 */
    for (int n = 0; n < RTSUBS_FRAME_LEN; ++n) {
        double hann = 0.5 - 0.5 * cos((2.0 * M_PI * (double)n) / (double)(RTSUBS_FRAME_LEN - 1));
        if (hann < 0.0) hann = 0.0;
        d->povey_window[n] = (float)pow(hann, 0.85);
    }

    /* Bit-reversal permutation for 512-point radix-2 FFT */
    for (int i = 0; i < RTSUBS_FFT_SIZE; ++i) {
        uint16_t rev = 0;
        int x = i;
        for (int b = 0; b < RTSUBS_FFT_BITS; ++b) {
            rev = (uint16_t)((rev << 1) | (x & 1));
            x >>= 1;
        }
        d->fft_bitrev[i] = rev;
    }

    /* Twiddle factors exp(-j * 2*pi*k / N) for k = 0..N/2-1 */
    for (int k = 0; k < RTSUBS_FFT_SIZE / 2; ++k) {
        double angle = -2.0 * M_PI * (double)k / (double)RTSUBS_FFT_SIZE;
        d->fft_twiddle_re[k] = (float)cos(angle);
        d->fft_twiddle_im[k] = (float)sin(angle);
    }

    /* Kaldi triangular Mel filterbank: 80 bins from 20 Hz to 7600 Hz */
    double mel_low = hz_to_mel_kaldi(RTSUBS_MEL_LOW_FREQ);
    double mel_high = hz_to_mel_kaldi(RTSUBS_MEL_HIGH_FREQ);
    double mel_delta = (mel_high - mel_low) / (double)(RTSUBS_NUM_MEL_BINS + 1);
    double fft_bin_width = RTSUBS_SAMPLE_RATE / (double)RTSUBS_FFT_SIZE;

    memset(d->mel_weights, 0, sizeof(d->mel_weights));
    for (int m = 0; m < RTSUBS_NUM_MEL_BINS; ++m) {
        double left_mel   = mel_low + (double)m * mel_delta;
        double center_mel = mel_low + (double)(m + 1) * mel_delta;
        double right_mel  = mel_low + (double)(m + 2) * mel_delta;

        int start_bin = RTSUBS_NUM_FFT_BINS;
        int end_bin = -1;

        for (int k = 0; k < RTSUBS_NUM_FFT_BINS; ++k) {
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

static void fft512_real(const rtsubs_diarizer *d,
                        const float *input_padded,
                        float *out_re,
                        float *out_im) {
    for (int i = 0; i < RTSUBS_FFT_SIZE; ++i) {
        out_re[d->fft_bitrev[i]] = input_padded[i];
        out_im[i] = 0.0f;
    }

    for (int len = 2; len <= RTSUBS_FFT_SIZE; len <<= 1) {
        int half = len >> 1;
        int step = RTSUBS_FFT_SIZE / len;
        for (int i = 0; i < RTSUBS_FFT_SIZE; i += len) {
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
 * If `subtract_global_mean` is non-zero, subtracts per-bin global mean across frames.
 * Returns number of frames extracted (0 if count < RTSUBS_FRAME_LEN). */
static size_t extract_kaldi_fbank(const rtsubs_diarizer *d,
                                  const float *pcm,
                                  size_t count,
                                  float *out_feats,
                                  int subtract_global_mean) {
    if (count < (size_t)RTSUBS_FRAME_LEN) {
        return 0;
    }

    size_t num_frames = (count - (size_t)RTSUBS_FRAME_LEN) / (size_t)RTSUBS_FRAME_SHIFT + 1;
    double bin_sums[RTSUBS_NUM_MEL_BINS];
    if (subtract_global_mean) {
        memset(bin_sums, 0, sizeof(bin_sums));
    }

    float frame[RTSUBS_FFT_SIZE];
    float fft_re[RTSUBS_FFT_SIZE];
    float fft_im[RTSUBS_FFT_SIZE];
    float power_spec[RTSUBS_NUM_FFT_BINS];

    for (size_t t = 0; t < num_frames; ++t) {
        const float *src = pcm + t * (size_t)RTSUBS_FRAME_SHIFT;

        /* 1. Scale to Kaldi unnormalized PCM16 range and compute frame mean */
        double sum = 0.0;
        for (int n = 0; n < RTSUBS_FRAME_LEN; ++n) {
            float v = src[n] * RTSUBS_PCM16_SCALE;
            frame[n] = v;
            sum += (double)v;
        }

        /* 2. Remove DC offset per frame */
        float mean = (float)(sum / (double)RTSUBS_FRAME_LEN);
        for (int n = 0; n < RTSUBS_FRAME_LEN; ++n) {
            frame[n] -= mean;
        }

        /* 3. Kaldi preemphasis (in-place backward pass; sample 0 scaled by 1 - coeff) */
        for (int n = RTSUBS_FRAME_LEN - 1; n > 0; --n) {
            frame[n] -= RTSUBS_PREEMPH_COEFF * frame[n - 1];
        }
        frame[0] *= (1.0f - RTSUBS_PREEMPH_COEFF);

        /* 4. Apply Povey window and zero-pad to 512 */
        for (int n = 0; n < RTSUBS_FRAME_LEN; ++n) {
            frame[n] *= d->povey_window[n];
        }
        memset(frame + RTSUBS_FRAME_LEN, 0,
               (size_t)(RTSUBS_FFT_SIZE - RTSUBS_FRAME_LEN) * sizeof(float));

        /* 5. 512-point FFT -> power spectrum */
        fft512_real(d, frame, fft_re, fft_im);
        for (int k = 0; k < RTSUBS_NUM_FFT_BINS; ++k) {
            power_spec[k] = fft_re[k] * fft_re[k] + fft_im[k] * fft_im[k];
        }

        /* 6. Apply 80 triangular Mel filters and log energy */
        float *dst = out_feats + t * (size_t)RTSUBS_NUM_MEL_BINS;
        for (int m = 0; m < RTSUBS_NUM_MEL_BINS; ++m) {
            float energy = 0.0f;
            int k0 = d->mel_start[m];
            int k1 = d->mel_end[m];
            const float *w = d->mel_weights[m];
            for (int k = k0; k <= k1; ++k) {
                energy += power_spec[k] * w[k];
            }
            if (energy < RTSUBS_ENERGY_FLOOR) {
                energy = RTSUBS_ENERGY_FLOOR;
            }
            float log_e = logf(energy);
            dst[m] = log_e;
            if (subtract_global_mean) {
                bin_sums[m] += (double)log_e;
            }
        }
    }

    /* 7. Global mean normalization per Mel bin across all T frames */
    if (subtract_global_mean && num_frames > 0) {
        float inv_t = 1.0f / (float)num_frames;
        float bin_means[RTSUBS_NUM_MEL_BINS];
        for (int m = 0; m < RTSUBS_NUM_MEL_BINS; ++m) {
            bin_means[m] = (float)(bin_sums[m] * (double)inv_t);
        }
        for (size_t t = 0; t < num_frames; ++t) {
            float *row = out_feats + t * (size_t)RTSUBS_NUM_MEL_BINS;
            for (int m = 0; m < RTSUBS_NUM_MEL_BINS; ++m) {
                row[m] -= bin_means[m];
            }
        }
    }

    return num_frames;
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
        /* Strip trailing slashes except root */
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
    /* 1. Explicit path argument */
    if (explicit_path && explicit_path[0]) {
        if (try_open_ort_lib(explicit_path, out_dl, out_api)) {
            return 1;
        }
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

static int discover_model_path(const char *explicit_path, char *out_path, size_t out_size) {
    /* 1. Explicit model_path argument */
    if (explicit_path && explicit_path[0] && access(explicit_path, R_OK) == 0) {
        size_t len = strlen(explicit_path);
        if (len < out_size) {
            memcpy(out_path, explicit_path, len + 1);
            return 1;
        }
    }

    /* 2. $RTSUBS_DIARIZER_MODEL environment variable */
    const char *env_model = getenv("RTSUBS_DIARIZER_MODEL");
    if (env_model && env_model[0] && access(env_model, R_OK) == 0) {
        size_t len = strlen(env_model);
        if (len < out_size) {
            memcpy(out_path, env_model, len + 1);
            return 1;
        }
    }

    /* 3. $HOME/.cache/rtsubs/wespeaker_campp.onnx */
    const char *home = getenv("HOME");
    if (home && home[0]) {
        int n = snprintf(out_path, out_size, "%s/.cache/rtsubs/wespeaker_campp.onnx", home);
        if (n > 0 && (size_t)n < out_size && access(out_path, R_OK) == 0) {
            return 1;
        }
    }

    return 0;
}

static void ort_cleanup_partial(rtsubs_diarizer *d) {
    if (d->ort) {
        if (d->session) {
            d->ort->ReleaseSession(d->session);
            d->session = NULL;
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
}

static int init_ort_session(rtsubs_diarizer *d, const char *model_path, const char *ort_lib_path) {
    char resolved_model[PATH_MAX];
    if (!discover_model_path(model_path, resolved_model, sizeof(resolved_model))) {
        return 0;
    }

    if (!discover_ort_lib(ort_lib_path, &d->ort_dl, &d->ort)) {
        return 0;
    }

    OrtStatus *st = d->ort->CreateEnv(ORT_LOGGING_LEVEL_ERROR, "rtsubs_diarizer", &d->env);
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

    st = d->ort->SetIntraOpNumThreads(d->session_opts, 2);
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

    st = d->ort->CreateSession(d->env, resolved_model, d->session_opts, &d->session);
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

    d->use_ort = 1;
    return 1;
}

/* ============================================================================
 * Embedding Extraction & Vector Math
 * ============================================================================ */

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

static int compute_embedding_ort(rtsubs_diarizer *d,
                                 const float *pcm,
                                 size_t count,
                                 float *out_emb,
                                 int *out_dim) {
    if (count < (size_t)RTSUBS_FRAME_LEN) {
        return 0;
    }

    size_t num_frames = (count - (size_t)RTSUBS_FRAME_LEN) / (size_t)RTSUBS_FRAME_SHIFT + 1;
    size_t feat_elems = num_frames * (size_t)RTSUBS_NUM_MEL_BINS;
    float *feats = (float *)malloc(feat_elems * sizeof(float));
    if (!feats) {
        return 0;
    }

    size_t extracted = extract_kaldi_fbank(d, pcm, count, feats, 1);
    if (extracted == 0) {
        free(feats);
        return 0;
    }

    int64_t input_shape[3] = { 1, (int64_t)extracted, RTSUBS_NUM_MEL_BINS };
    const char *input_names[1] = { "feats" };
    const char *output_names[1] = { "embs" };
    OrtValue *input_tensor = NULL;
    OrtValue *output_tensor = NULL;
    OrtTensorTypeAndShapeInfo *shape_info = NULL;
    int ok = 0;

    pthread_mutex_lock(&d->ort_mutex);

    OrtStatus *st = d->ort->CreateTensorWithDataAsOrtValue(
        d->mem_info,
        feats,
        extracted * (size_t)RTSUBS_NUM_MEL_BINS * sizeof(float),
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
    st = d->ort->Run(d->session, NULL, input_names, inputs, 1, output_names, 1, outputs);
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

    if (elem_count > 0 && elem_count <= (size_t)RTSUBS_MAX_EMB_DIM) {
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

static int compute_embedding_fallback(const rtsubs_diarizer *d,
                                      const float *pcm,
                                      size_t count,
                                      float *out_emb,
                                      int *out_dim) {
    if (count < (size_t)RTSUBS_FRAME_LEN) {
        return 0;
    }

    size_t num_frames = (count - (size_t)RTSUBS_FRAME_LEN) / (size_t)RTSUBS_FRAME_SHIFT + 1;
    size_t feat_elems = num_frames * (size_t)RTSUBS_NUM_MEL_BINS;
    float *feats = (float *)malloc(feat_elems * sizeof(float));
    if (!feats) {
        return 0;
    }

    size_t extracted = extract_kaldi_fbank(d, pcm, count, feats, 0);
    if (extracted == 0) {
        free(feats);
        return 0;
    }

    /* Compute per-frame average log-energy to focus on active speech frames */
    float *frame_e = (float *)malloc(extracted * sizeof(float));
    if (!frame_e) {
        free(feats);
        return 0;
    }

    float max_e = -1e30f;
    for (size_t t = 0; t < extracted; ++t) {
        const float *row = feats + t * (size_t)RTSUBS_NUM_MEL_BINS;
        float s = 0.0f;
        for (int m = 0; m < RTSUBS_NUM_MEL_BINS; ++m) {
            s += row[m];
        }
        float avg = s / (float)RTSUBS_NUM_MEL_BINS;
        frame_e[t] = avg;
        if (avg > max_e) {
            max_e = avg;
        }
    }

    /* Average mean-centered spectral shape over voiced frames (within ~25 dB of peak) */
    float threshold_e = max_e - 5.5f;
    double acc[RTSUBS_FALLBACK_DIM];
    memset(acc, 0, sizeof(acc));
    size_t used = 0;

    for (size_t t = 0; t < extracted; ++t) {
        if (frame_e[t] < threshold_e) {
            continue;
        }
        const float *row = feats + t * (size_t)RTSUBS_NUM_MEL_BINS;
        float frame_mean = frame_e[t];
        for (int m = 0; m < RTSUBS_FALLBACK_DIM; ++m) {
            acc[m] += (double)(row[m] - frame_mean);
        }
        used++;
    }

    free(frame_e);
    free(feats);

    if (used == 0) {
        return 0;
    }

    for (int m = 0; m < RTSUBS_FALLBACK_DIM; ++m) {
        out_emb[m] = (float)(acc[m] / (double)used);
    }

    *out_dim = RTSUBS_FALLBACK_DIM;
    float norm = l2_normalize(out_emb, *out_dim);
    return norm > 1e-8f ? 1 : 0;
}

/* ============================================================================
 * Public C API
 * ============================================================================ */

rtsubs_diarizer *rtsubs_diarizer_create(const char *model_path, const char *ort_lib_path) {
    rtsubs_diarizer *d = (rtsubs_diarizer *)calloc(1, sizeof(*d));
    if (!d) {
        return NULL;
    }

    if (pthread_mutex_init(&d->ort_mutex, NULL) != 0) {
        free(d);
        return NULL;
    }

    init_dsp_tables(d);
    (void)init_ort_session(d, model_path, ort_lib_path);

    return d;
}

void rtsubs_diarizer_destroy(rtsubs_diarizer *d) {
    if (!d) {
        return;
    }
    ort_cleanup_partial(d);
    pthread_mutex_destroy(&d->ort_mutex);
    free(d);
}

const char *rtsubs_diarizer_backend(const rtsubs_diarizer *d) {
    if (d && d->use_ort) {
        return "wespeaker-cam++";
    }
    return "acoustic-fallback";
}

rtsubs_diarizer_session *rtsubs_diarizer_session_create(rtsubs_diarizer *d,
                                                        int max_speakers,
                                                        float sim_threshold) {
    if (!d) {
        return NULL;
    }

    rtsubs_diarizer_session *s = (rtsubs_diarizer_session *)calloc(1, sizeof(*s));
    if (!s) {
        return NULL;
    }

    if (pthread_mutex_init(&s->mutex, NULL) != 0) {
        free(s);
        return NULL;
    }

    s->diarizer = d;
    if (max_speakers <= 0) {
        max_speakers = RTSUBS_DEFAULT_MAX_SPK;
    }
    if (max_speakers > RTSUBS_MAX_SPEAKERS_CAP) {
        max_speakers = RTSUBS_MAX_SPEAKERS_CAP;
    }
    s->max_speakers = max_speakers;

    if (sim_threshold <= 0.0f) {
        s->sim_threshold = d->use_ort ? RTSUBS_DEFAULT_SIM_ORT : RTSUBS_DEFAULT_SIM_FB;
    } else {
        s->sim_threshold = sim_threshold;
    }

    s->emb_dim = d->use_ort ? RTSUBS_MAX_EMB_DIM : RTSUBS_FALLBACK_DIM;
    s->num_speakers = 0;
    s->last_speaker_id = 0;

    return s;
}

void rtsubs_diarizer_session_reset(rtsubs_diarizer_session *s) {
    if (!s) {
        return;
    }
    pthread_mutex_lock(&s->mutex);
    s->num_speakers = 0;
    s->last_speaker_id = 0;
    memset(s->centroids, 0, sizeof(s->centroids));
    pthread_mutex_unlock(&s->mutex);
}

void rtsubs_diarizer_session_destroy(rtsubs_diarizer_session *s) {
    if (!s) {
        return;
    }
    pthread_mutex_destroy(&s->mutex);
    free(s);
}

int rtsubs_diarizer_identify(rtsubs_diarizer_session *s,
                             const float *pcm,
                             size_t count,
                             float *out_sim) {
    if (!s || !s->diarizer) {
        if (out_sim) *out_sim = 0.0f;
        return 0;
    }

    /* Guard against tiny noisy clips (< 0.70 s) */
    if (!pcm || count < RTSUBS_MIN_SAMPLES) {
        pthread_mutex_lock(&s->mutex);
        int id = s->last_speaker_id;
        pthread_mutex_unlock(&s->mutex);
        if (out_sim) *out_sim = 0.0f;
        return id;
    }

    float emb[RTSUBS_MAX_EMB_DIM];
    int emb_dim = 0;
    int ok = 0;

    if (s->diarizer->use_ort) {
        ok = compute_embedding_ort(s->diarizer, pcm, count, emb, &emb_dim);
    } else {
        ok = compute_embedding_fallback(s->diarizer, pcm, count, emb, &emb_dim);
    }

    if (!ok || emb_dim <= 0) {
        pthread_mutex_lock(&s->mutex);
        int id = s->last_speaker_id;
        pthread_mutex_unlock(&s->mutex);
        if (out_sim) *out_sim = 0.0f;
        return id;
    }

    pthread_mutex_lock(&s->mutex);

    if (s->num_speakers == 0) {
        if (count < RTSUBS_MIN_NEW_SPEAKER_SAMPLES) {
            int id = s->last_speaker_id;
            pthread_mutex_unlock(&s->mutex);
            if (out_sim) *out_sim = 0.0f;
            return id;
        }
        s->emb_dim = emb_dim;
        memcpy(s->centroids[0], emb, (size_t)emb_dim * sizeof(float));
        s->num_speakers = 1;
        s->last_speaker_id = 0;
        pthread_mutex_unlock(&s->mutex);
        if (out_sim) *out_sim = 1.0f;
        return 0;
    }

    int dim = emb_dim < s->emb_dim ? emb_dim : s->emb_dim;
    int best_id = 0;
    float best_sim = -2.0f;

    for (int i = 0; i < s->num_speakers; ++i) {
        float sim = dot_product(s->centroids[i], emb, dim);
        if (sim > best_sim) {
            best_sim = sim;
            best_id = i;
        }
    }

    int assigned = s->last_speaker_id;
    if (best_sim >= s->sim_threshold) {
        assigned = best_id;
        /* Only update centroid on high-confidence matches so noisy segments never cause drift */
        if (best_sim >= s->sim_threshold + RTSUBS_EMA_CONF_MARGIN) {
            float *c = s->centroids[assigned];
            for (int j = 0; j < dim; ++j) {
                c[j] = RTSUBS_EMA_OLD * c[j] + RTSUBS_EMA_NEW * emb[j];
            }
            (void)l2_normalize(c, dim);
        }
    } else if (count >= RTSUBS_MIN_NEW_SPEAKER_SAMPLES && s->num_speakers < s->max_speakers) {
        assigned = s->num_speakers++;
        memcpy(s->centroids[assigned], emb, (size_t)dim * sizeof(float));
    } else if (count < RTSUBS_MIN_NEW_SPEAKER_SAMPLES) {
        /* Clip is 0.70–1.10 s: match softly or hold last speaker without spawning a noisy cluster */
        if (best_sim >= s->sim_threshold - RTSUBS_SHORT_MATCH_MARGIN) {
            assigned = best_id;
        } else {
            assigned = s->last_speaker_id;
        }
    } else {
        assigned = best_id;
    }

    s->last_speaker_id = assigned;
    pthread_mutex_unlock(&s->mutex);

    if (out_sim) {
        *out_sim = best_sim;
    }
    return assigned;
}

int rtsubs_diarizer_predict(rtsubs_diarizer_session *s,
                            const float *pcm,
                            size_t count,
                            int current_speaker_id,
                            float *out_sim) {
    const size_t min_predict_samples = 12800u;     /* 0.80 s at 16 kHz */
    const size_t min_preview_new_samples = 19200u; /* 1.20 s at 16 kHz */

    if (!s || !s->diarizer || !pcm || count < min_predict_samples) {
        if (out_sim) *out_sim = 0.0f;
        return current_speaker_id >= 0 ? current_speaker_id : 0;
    }

    pthread_mutex_lock(&s->mutex);
    int n_spk = s->num_speakers;
    pthread_mutex_unlock(&s->mutex);

    if (n_spk <= 0) {
        if (out_sim) *out_sim = 0.0f;
        return current_speaker_id >= 0 ? current_speaker_id : 0;
    }

    float emb[RTSUBS_MAX_EMB_DIM];
    int emb_dim = 0;
    int ok = 0;

    if (s->diarizer->use_ort) {
        ok = compute_embedding_ort(s->diarizer, pcm, count, emb, &emb_dim);
    } else {
        ok = compute_embedding_fallback(s->diarizer, pcm, count, emb, &emb_dim);
    }

    if (!ok || emb_dim <= 0) {
        if (out_sim) *out_sim = 0.0f;
        return current_speaker_id >= 0 ? current_speaker_id : 0;
    }

    pthread_mutex_lock(&s->mutex);
    if (s->num_speakers <= 0) {
        pthread_mutex_unlock(&s->mutex);
        if (out_sim) *out_sim = 0.0f;
        return current_speaker_id >= 0 ? current_speaker_id : 0;
    }

    int dim = emb_dim < s->emb_dim ? emb_dim : s->emb_dim;
    int best_id = 0;
    float best_sim = -2.0f;
    float current_sim = -2.0f;

    for (int i = 0; i < s->num_speakers; ++i) {
        float sim = dot_product(s->centroids[i], emb, dim);
        if (sim > best_sim) {
            best_sim = sim;
            best_id = i;
        }
        if (i == current_speaker_id) {
            current_sim = sim;
        }
    }

    int predicted = current_speaker_id >= 0 ? current_speaker_id : s->last_speaker_id;

    /* 1. Clear switch to another confirmed speaker (hysteresis prevents flicker) */
    if (best_id != predicted &&
        best_sim >= s->sim_threshold + 0.04f &&
        (current_sim < -1.5f || best_sim >= current_sim + 0.12f)) {
        predicted = best_id;
    } else if (best_id == predicted && best_sim >= s->sim_threshold) {
        predicted = best_id;
    } else if (count >= min_preview_new_samples &&
               s->num_speakers < s->max_speakers &&
               best_sim < s->sim_threshold - 0.14f) {
        /* 2. Unmistakably new unseen speaker: preview the exact next ID (num_speakers)
         *    that identify() will register on commit, without mutating centroids yet. */
        predicted = s->num_speakers;
    }

    pthread_mutex_unlock(&s->mutex);

    if (out_sim) {
        *out_sim = best_sim;
    }
    return predicted;
}
