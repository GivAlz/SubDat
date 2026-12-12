#ifndef RTSUBS_DIARIZER_H
#define RTSUBS_DIARIZER_H

#include <stddef.h>

#ifdef __cplusplus
extern "C" {
#endif

typedef struct rtsubs_diarizer rtsubs_diarizer;
typedef struct rtsubs_diarizer_session rtsubs_diarizer_session;

#define RTSUBS_WORD_FLAG_SENTENCE_END (1 << 0)

typedef struct rtsubs_diarizer_config {
    const char *embedding_model_path; /* NULL -> auto-discover resnet34_lm then campp */
    const char *seg_model_path;       /* NULL -> auto-discover pyannote_segmentation_3_0.onnx */
    const char *ort_lib_path;         /* NULL -> auto-discover libonnxruntime */
    int disable_segmentation;         /* 1 to skip Pyannote 3.0 even if file exists */
} rtsubs_diarizer_config;

typedef struct rtsubs_word_span {
    double start_sec;   /* relative to pcm[0] in audio seconds */
    double end_sec;     /* relative to pcm[0] in audio seconds */
    int    flags;       /* bitmask: RTSUBS_WORD_FLAG_SENTENCE_END */
    int    speaker_id;  /* output: assigned global speaker ID */
} rtsubs_word_span;

/* Loads Pyannote Segmentation 3.0 + WeSpeaker ONNX via dlopen(libonnxruntime) if
 * available, otherwise falls back gracefully to embedding-only or lightweight
 * acoustic speaker clustering. Any field in cfg (or cfg itself) may be NULL. */
rtsubs_diarizer *rtsubs_diarizer_create_ex(const rtsubs_diarizer_config *cfg);

/* Convenience wrapper around rtsubs_diarizer_create_ex with embedding model_path
 * and ort_lib_path (NULL auto-discovers defaults including Pyannote Segmentation 3.0). */
rtsubs_diarizer *rtsubs_diarizer_create(const char *model_path, const char *ort_lib_path);
void rtsubs_diarizer_destroy(rtsubs_diarizer *d);

/* Returns "pyannote3+resnet34", "pyannote3+cam++", "wespeaker-resnet34",
 * "wespeaker-cam++", or "acoustic-fallback". */
const char *rtsubs_diarizer_backend(const rtsubs_diarizer *d);

/* Per-connection speaker cluster state (thread-safe per session; ORT calls serialize internally). */
rtsubs_diarizer_session *rtsubs_diarizer_session_create(rtsubs_diarizer *d, int max_speakers, float sim_threshold);
void rtsubs_diarizer_session_reset(rtsubs_diarizer_session *s);
void rtsubs_diarizer_session_destroy(rtsubs_diarizer_session *s);

/* Hybrid Pyannote Segmentation 3.0 + WeSpeaker sub-turn diarization for timed words.
 * Partitions words into atomic sub-turns using Pyannote speaker switches, sentence ends,
 * and >= 80 ms dialogue pauses, extracts clean-frame masked speaker embeddings, and
 * updates/matches global session speaker clusters (unless read_only != 0).
 * Stamps words[i].speaker_id for all words; updates s->last_speaker_id when read_only == 0.
 * Optional out_sim receives representative cosine similarity (may be NULL).
 * Returns 0 on success, or -1 on invalid arguments / allocation failure. */
int rtsubs_diarizer_diarize_words(
    rtsubs_diarizer_session *s,
    const float *pcm,
    size_t count,
    rtsubs_word_span *words,
    size_t num_words,
    int read_only,
    float *out_sim
);

/* Identifies speaker ID (0..max_speakers-1) for 16 kHz mono float PCM in [-1, 1].
 * Returns last_speaker_id (or 0) if audio is shorter than 0.30s (4800 samples).
 * Brand-new speaker clusters are only registered for clips >= 1.10s (17600 samples).
 * Optional out_sim receives best cosine similarity (may be NULL). */
int rtsubs_diarizer_identify(rtsubs_diarizer_session *s, const float *pcm, size_t count, float *out_sim);

/* Read-only speaker prediction for live/partial audio.
 * Compares against confirmed centroids/exemplars WITHOUT mutating clusters,
 * keeping live colors coherent with the finalized review pass.
 * Returns current_speaker_id unless another confirmed speaker clearly wins by
 * hysteresis margin, or an unmistakably new voice (>= 1.20s, far below threshold)
 * previews the next ID that identify() will assign on commit. */
int rtsubs_diarizer_predict(rtsubs_diarizer_session *s,
                            const float *pcm,
                            size_t count,
                            int current_speaker_id,
                            float *out_sim);

#ifdef __cplusplus
}
#endif

#endif /* RTSUBS_DIARIZER_H */
