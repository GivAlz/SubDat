#ifndef RTSUBS_DIARIZER_H
#define RTSUBS_DIARIZER_H

#include <stddef.h>

#ifdef __cplusplus
extern "C" {
#endif

typedef struct rtsubs_diarizer rtsubs_diarizer;
typedef struct rtsubs_diarizer_session rtsubs_diarizer_session;

/* Loads WeSpeaker CAM++ ONNX via dlopen(libonnxruntime) if available,
 * otherwise falls back gracefully to lightweight acoustic speaker clustering.
 * model_path and ort_lib_path may be NULL to auto-discover defaults. */
rtsubs_diarizer *rtsubs_diarizer_create(const char *model_path, const char *ort_lib_path);
void rtsubs_diarizer_destroy(rtsubs_diarizer *d);

/* Returns "wespeaker-cam++" or "acoustic-fallback". */
const char *rtsubs_diarizer_backend(const rtsubs_diarizer *d);

/* Per-connection speaker cluster state (thread-safe per session; embedding calls serialize internally). */
rtsubs_diarizer_session *rtsubs_diarizer_session_create(rtsubs_diarizer *d, int max_speakers, float sim_threshold);
void rtsubs_diarizer_session_reset(rtsubs_diarizer_session *s);
void rtsubs_diarizer_session_destroy(rtsubs_diarizer_session *s);

/* Identifies speaker ID (0..max_speakers-1) for 16 kHz mono float PCM in [-1, 1].
 * Returns last_speaker_id (or 0) if audio is shorter than 0.70s (11200 samples).
 * Brand-new speaker clusters are only registered for clips >= 1.10s (17600 samples).
 * Optional out_sim receives best cosine similarity (may be NULL). */
int rtsubs_diarizer_identify(rtsubs_diarizer_session *s, const float *pcm, size_t count, float *out_sim);

/* Read-only speaker prediction for live/partial audio.
 * Compares against confirmed centroids WITHOUT mutating centroids or registering
 * new clusters, keeping live colors coherent with the finalized review pass.
 * Returns current_speaker_id unless another confirmed speaker clearly wins by
 * hysteresis margin, or an unmistakably new voice (>= 1.20s, far below threshold)
 * previews the next ID (num_speakers) that identify() will assign on commit. */
int rtsubs_diarizer_predict(rtsubs_diarizer_session *s,
                            const float *pcm,
                            size_t count,
                            int current_speaker_id,
                            float *out_sim);

#ifdef __cplusplus
}
#endif

#endif /* RTSUBS_DIARIZER_H */
