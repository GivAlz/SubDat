#ifndef RTSUBS_COHERE_ASR_SHIM_H
#define RTSUBS_COHERE_ASR_SHIM_H

#include <stddef.h>
#include <stdint.h>

#ifdef __cplusplus
extern "C" {
#endif

#ifndef COHERE_ASR_H
typedef struct cohere_ctx cohere_ctx;
typedef void (*cohere_callback)(const char *utf8, void *userdata);
typedef void (*cohere_word_callback)(const char *word, double start, double end, void *userdata);

typedef struct {
    const char *language;
    int clean;
    double segment_sec;
    double search_sec;
    cohere_callback emit;
    void *userdata;
    cohere_word_callback word;
} cohere_options;

typedef struct {
    double audio_sec, encode_ms, decode_ms;
    int tokens, segments;
} cohere_stats;

cohere_ctx *cohere_load(const char *model_dir, int threads);
cohere_ctx *cohere_load_timed(const char *model_dir, int threads);
void cohere_free(cohere_ctx *ctx);
const char *cohere_backend(void);
const char *cohere_variant(const cohere_ctx *ctx);
char *cohere_transcribe(cohere_ctx *ctx, const float *pcm, size_t count, const cohere_options *opts,
                        cohere_stats *stats);
#endif

typedef struct {
    char *text;
    double start;
    double end;
} rtsubs_c_word;

typedef struct {
    char *text;
    rtsubs_c_word *words;
    size_t word_count;
} rtsubs_c_result;

/* Transcribes 16 kHz mono float PCM with optional word timestamps collected via callback.
 * Returns 1 on success, 0 on failure. Free with rtsubs_cohere_result_free(). */
int rtsubs_cohere_transcribe(
    cohere_ctx *ctx,
    const float *pcm,
    size_t count,
    const char *language,
    int clean,
    int want_words,
    rtsubs_c_result *out
);

void rtsubs_cohere_result_free(rtsubs_c_result *res);

#ifdef __cplusplus
}
#endif

#endif /* RTSUBS_COHERE_ASR_SHIM_H */
