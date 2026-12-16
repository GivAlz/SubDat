#ifndef SUBDAT_DIARIZER_H
#define SUBDAT_DIARIZER_H

#include <stddef.h>

#ifdef __cplusplus
extern "C" {
#endif

typedef struct subdat_diarizer subdat_diarizer;
typedef struct subdat_diarizer_session subdat_diarizer_session;

#define SUBDAT_WORD_FLAG_SENTENCE_END (1 << 0)

typedef struct subdat_diarizer_config {
    const char *embedding_model_path; /* NULL -> auto-discover resnet34_lm then campp */
    const char *seg_model_path;       /* NULL -> auto-discover pyannote_segmentation_3_0.onnx */
    const char *ort_lib_path;         /* NULL -> auto-discover libonnxruntime */
    int disable_segmentation;         /* 1 to skip Pyannote 3.0 even if file exists */
} subdat_diarizer_config;

typedef struct subdat_word_span {
    double start_sec;   /* relative to pcm[0] in audio seconds */
    double end_sec;     /* relative to pcm[0] in audio seconds */
    int    flags;       /* bitmask: SUBDAT_WORD_FLAG_SENTENCE_END */
    int    speaker_id;  /* output: assigned global speaker ID */
} subdat_word_span;

/* Loads Pyannote Segmentation 3.0 + WeSpeaker ONNX via dlopen(libonnxruntime) if
 * available, otherwise falls back gracefully to embedding-only or lightweight
 * acoustic speaker clustering. Any field in cfg (or cfg itself) may be NULL. */
subdat_diarizer *subdat_diarizer_create_ex(const subdat_diarizer_config *cfg);

/* Convenience wrapper around subdat_diarizer_create_ex with embedding model_path
 * and ort_lib_path (NULL auto-discovers defaults including Pyannote Segmentation 3.0). */
subdat_diarizer *subdat_diarizer_create(const char *model_path, const char *ort_lib_path);
void subdat_diarizer_destroy(subdat_diarizer *d);

/* Returns "pyannote3+resnet34", "pyannote3+cam++", "wespeaker-resnet34",
 * "wespeaker-cam++", or "acoustic-fallback". */
const char *subdat_diarizer_backend(const subdat_diarizer *d);

/* Per-connection speaker cluster state (thread-safe per session; ORT calls serialize internally). */
subdat_diarizer_session *subdat_diarizer_session_create(subdat_diarizer *d, int max_speakers, float sim_threshold);
void subdat_diarizer_session_reset(subdat_diarizer_session *s);
void subdat_diarizer_session_destroy(subdat_diarizer_session *s);

/* Hybrid Pyannote Segmentation 3.0 + WeSpeaker sub-turn diarization for timed words.
 * Partitions words into atomic sub-turns using Pyannote speaker switches, sentence ends,
 * and >= 80 ms dialogue pauses, extracts clean-frame masked speaker embeddings, and
 * updates/matches global session speaker clusters (unless read_only != 0).
 * Stamps words[i].speaker_id for all words; updates s->last_speaker_id when read_only == 0.
 * Optional out_sim receives representative cosine similarity (may be NULL).
 * Returns 0 on success, or -1 on invalid arguments / allocation failure. */
int subdat_diarizer_diarize_words(
    subdat_diarizer_session *s,
    const float *pcm,
    size_t count,
    subdat_word_span *words,
    size_t num_words,
    int read_only,
    float *out_sim
);

/* Variant of subdat_diarizer_diarize_words that accepts leading lookback context audio
 * (context_samples from the end of the previous contiguous chunk, whose final speaker was
 * context_speaker_id). words[i].start_sec / end_sec must already be offset by
 * (context_samples / 16000.0). The lookback audio gives Pyannote Segmentation 3.0 boundary
 * context without re-emitting words, updating centroids, or double-counting elapsed time. */
int subdat_diarizer_diarize_words_with_context(
    subdat_diarizer_session *s,
    const float *pcm,
    size_t count,
    size_t context_samples,
    int context_speaker_id,
    subdat_word_span *words,
    size_t num_words,
    int read_only,
    float *out_sim
);

/* Identifies speaker ID (0..max_speakers-1) for 16 kHz mono float PCM in [-1, 1].
 * Returns last_speaker_id (or 0) if audio is shorter than 0.30s (4800 samples).
 * Brand-new speaker clusters are only registered for clips >= 1.10s (17600 samples).
 * Optional out_sim receives best cosine similarity (may be NULL). */
int subdat_diarizer_identify(subdat_diarizer_session *s, const float *pcm, size_t count, float *out_sim);

/* Read-only speaker prediction for live/partial audio.
 * Compares against confirmed centroids/exemplars WITHOUT mutating clusters,
 * keeping live colors coherent with the finalized review pass.
 * Returns current_speaker_id unless another confirmed speaker clearly wins by
 * hysteresis margin, or an unmistakably new voice (>= 1.20s, far below threshold)
 * previews the next ID that identify() will assign on commit. */
int subdat_diarizer_predict(subdat_diarizer_session *s,
                            const float *pcm,
                            size_t count,
                            int current_speaker_id,
                            float *out_sim);

#ifdef __cplusplus
}
#endif

#endif /* SUBDAT_DIARIZER_H */
