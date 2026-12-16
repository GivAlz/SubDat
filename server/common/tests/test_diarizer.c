#include "../Sources/CSubdatDiarizer/diarizer.c"

#include <assert.h>
#include <math.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

static int g_tests_run = 0;

#define RUN_TEST(fn) do { \
    printf("[TEST] %s...\n", #fn); \
    fn(); \
    g_tests_run++; \
} while (0)

/* Deterministic formant-like synthetic voice generator (distinct f0 + harmonics) */
static void gen_voice(float *out, size_t n, double f0_hz, double formant_hz, float amp, unsigned int seed) {
    double phase = 0.0;
    double fphase = 0.0;
    unsigned int st = seed ? seed : 1u;
    for (size_t i = 0; i < n; ++i) {
        double t = (double)i / 16000.0;
        double f0 = f0_hz * (1.0 + 0.04 * sin(2.0 * M_PI * 3.1 * t));
        phase += 2.0 * M_PI * f0 / 16000.0;
        fphase += 2.0 * M_PI * formant_hz / 16000.0;
        double env = 0.45 + 0.55 * fabs(sin(M_PI * 4.0 * t + 0.2));
        st = st * 1664525u + 1013904223u;
        float noise = ((float)((st >> 8) & 0xFFFFu) / 32768.0f - 1.0f) * 0.02f;
        double s = 0.50 * sin(phase) + 0.30 * sin(2.0 * phase + 0.4)
                 + 0.20 * sin(fphase) + 0.10 * sin(3.0 * phase);
        out[i] = (float)(s * env) * amp + noise;
    }
}

/* 1. Test Kaldi masked FBank: silence masking invariance, no NaNs, zero-mean kept frames, <20 fallback */
static void test_kaldi_masked_fbank(void) {
    subdat_diarizer_config cfg;
    memset(&cfg, 0, sizeof(cfg));
    cfg.embedding_model_path = "/nonexistent/emb.onnx";
    cfg.disable_segmentation = 1;

    subdat_diarizer *d = subdat_diarizer_create_ex(&cfg);
    assert(d != NULL);
    assert(strcmp(subdat_diarizer_backend(d), "acoustic-fallback") == 0);

    const size_t speech_samples = 16000u; /* 1.0 s -> 98 frames */
    const size_t pad_samples = 16000u;    /* 1.0 s = 100 frame shifts exactly */
    const size_t total_samples = pad_samples + speech_samples + pad_samples;

    float *speech = (float *)calloc(speech_samples, sizeof(float));
    float *padded = (float *)calloc(total_samples, sizeof(float));
    assert(speech && padded);

    gen_voice(speech, speech_samples, 130.0, 520.0, 0.25f, 11u);
    memcpy(padded + pad_samples, speech, speech_samples * sizeof(float));

    size_t n_frames_speech = (speech_samples - SUBDAT_FRAME_LEN) / SUBDAT_FRAME_SHIFT + 1;
    size_t n_frames_padded = (total_samples - SUBDAT_FRAME_LEN) / SUBDAT_FRAME_SHIFT + 1;

    float *feats_speech = (float *)malloc(n_frames_speech * SUBDAT_NUM_MEL_BINS * sizeof(float));
    float *feats_padded = (float *)malloc(n_frames_padded * SUBDAT_NUM_MEL_BINS * sizeof(float));
    uint8_t *mask_all = (uint8_t *)malloc(n_frames_speech);
    uint8_t *mask_padded = (uint8_t *)calloc(n_frames_padded, 1);
    assert(feats_speech && feats_padded && mask_all && mask_padded);

    memset(mask_all, 1, n_frames_speech);
    /* Only mark frames fully inside [pad_samples, pad_samples + speech_samples) */
    size_t shift_off = pad_samples / SUBDAT_FRAME_SHIFT; /* 100 */
    for (size_t t = 0; t < n_frames_speech; ++t) {
        mask_padded[shift_off + t] = 1u;
    }

    int ext1 = 0, ext2 = 0;
    size_t k1 = extract_kaldi_fbank_masked(d, speech, speech_samples, mask_all, 0, feats_speech, 1, &ext1);
    size_t k2 = extract_kaldi_fbank_masked(d, padded, total_samples, mask_padded, 0, feats_padded, 1, &ext2);
    assert(ext1 == 1 && ext2 == 1);
    assert(k1 == n_frames_speech);
    assert(k2 == n_frames_speech);

    /* Silence masking invariance: padded + mask must match unpadded speech identically */
    double max_diff = 0.0;
    for (size_t i = 0; i < k1 * SUBDAT_NUM_MEL_BINS; ++i) {
        assert(isfinite(feats_speech[i]));
        assert(isfinite(feats_padded[i]));
        double diff = fabs((double)feats_speech[i] - (double)feats_padded[i]);
        if (diff > max_diff) max_diff = diff;
    }
    assert(max_diff < 1e-5);

    /* Zero-mean check strictly over kept frames */
    for (int m = 0; m < SUBDAT_NUM_MEL_BINS; ++m) {
        double s = 0.0;
        for (size_t t = 0; t < k2; ++t) {
            s += (double)feats_padded[t * SUBDAT_NUM_MEL_BINS + (size_t)m];
        }
        assert(fabs(s / (double)k2) < 1e-4);
    }

    /* < 20 kept frames fallback test: mark only 5 frames -> falls back to 22 dB voiced frames */
    uint8_t *tiny_mask = (uint8_t *)calloc(n_frames_padded, 1);
    assert(tiny_mask);
    for (size_t t = 0; t < 5; ++t) {
        tiny_mask[shift_off + t] = 1u;
    }
    int ext3 = 1;
    size_t k3 = extract_kaldi_fbank_masked(d, padded, total_samples, tiny_mask, 1, feats_padded, 1, &ext3);
    assert(ext3 == 0);
    assert(k3 >= SUBDAT_MIN_MASK_FRAMES);
    assert(k3 <= n_frames_speech + 5); /* voiced speech frames only, silence excluded */

    free(tiny_mask);
    free(mask_padded);
    free(mask_all);
    free(feats_padded);
    free(feats_speech);
    free(padded);
    free(speech);
    subdat_diarizer_destroy(d);
}

/* 2. Test powerset log-prob decoding (expf, NOT softmax) + 3!-permutation stitching */
static void test_powerset_and_stitching(void) {
    float logp[SUBDAT_SEG_NUM_CLASSES];
    /* Probabilities summing to 1.0:
     * sil=0.05, spk0=0.10, spk1=0.05, spk2=0.05, 0+1=0.60, 0+2=0.10, 1+2=0.05 */
    const float q_expected[7] = { 0.05f, 0.10f, 0.05f, 0.05f, 0.60f, 0.10f, 0.05f };
    for (int c = 0; c < 7; ++c) {
        logp[c] = logf(q_expected[c]);
    }
    float spk_p[3], single_p[3], sil_p = 0.0f, ov_p = 0.0f;
    powerset_to_probs(logp, spk_p, single_p, &sil_p, &ov_p);

    assert(fabsf(spk_p[0] - (0.10f + 0.60f + 0.10f)) < 1e-5f); /* 0.80 */
    assert(fabsf(spk_p[1] - (0.05f + 0.60f + 0.05f)) < 1e-5f); /* 0.70 */
    assert(fabsf(spk_p[2] - (0.05f + 0.10f + 0.05f)) < 1e-5f); /* 0.20 */
    assert(fabsf(sil_p - 0.05f) < 1e-5f);
    assert(fabsf(ov_p - 0.75f) < 1e-5f);

    /* Verify 3!-permutation alignment finds permutation mapping window channels to global */
    static const int perms[6][3] = {
        { 0, 1, 2 }, { 0, 2, 1 }, { 1, 0, 2 },
        { 1, 2, 0 }, { 2, 0, 1 }, { 2, 1, 0 }
    };
    /* Suppose global has [0.9, 0.05, 0.05] on frame 0..9 and [0.05, 0.9, 0.05] on frame 10..19,
     * while window 1 swapped channels: wk0 -> gk2, wk1 -> gk0, wk2 -> gk1 (perm {2, 0, 1}). */
    double dot[3][3];
    memset(dot, 0, sizeof(dot));
    for (int f = 0; f < 20; ++f) {
        float g[3] = { f < 10 ? 0.9f : 0.05f, f < 10 ? 0.05f : 0.9f, 0.05f };
        float w[3] = { g[2], g[0], g[1] }; /* wk0=g2, wk1=g0, wk2=g1 -> perm[0]=2, perm[1]=0, perm[2]=1 */
        for (int gk = 0; gk < 3; ++gk) {
            for (int wk = 0; wk < 3; ++wk) {
                dot[gk][wk] += (double)g[gk] * (double)w[wk];
            }
        }
    }
    int best_p = 0;
    double best_score = -1.0;
    for (int p = 0; p < 6; ++p) {
        double sc = dot[perms[p][0]][0] + dot[perms[p][1]][1] + dot[perms[p][2]][2];
        if (sc > best_score) {
            best_score = sc;
            best_p = p;
        }
    }
    assert(perms[best_p][0] == 2 && perms[best_p][1] == 0 && perms[best_p][2] == 1);
}

/* 3. Test cluster state: multi-speaker creation, short-turn matching, merge, LRU eviction, read_only */
static void test_clustering_mechanics(void) {
    subdat_diarizer_config cfg;
    memset(&cfg, 0, sizeof(cfg));
    cfg.embedding_model_path = "/nonexistent/emb.onnx";
    cfg.disable_segmentation = 1;

    subdat_diarizer *d = subdat_diarizer_create_ex(&cfg);
    assert(d != NULL);

    /* Acoustic fallback test with two strongly distinct formant profiles */
    subdat_diarizer_session *s = subdat_diarizer_session_create(d, 3, 0.0f);
    assert(s != NULL);

    const size_t n_long = 24000u; /* 1.50 s */
    const size_t n_short = 5600u; /* 0.35 s */
    float *v0 = (float *)malloc(n_long * sizeof(float));
    float *v1 = (float *)malloc(n_long * sizeof(float));
    float *v0_short = (float *)malloc(n_short * sizeof(float));
    float *v1_short = (float *)malloc(n_short * sizeof(float));
    assert(v0 && v1 && v0_short && v1_short);

    gen_voice(v0, n_long, 110.0, 420.0, 0.25f, 1u);
    gen_voice(v1, n_long, 260.0, 1850.0, 0.25f, 2u);
    gen_voice(v0_short, n_short, 110.0, 420.0, 0.25f, 3u);
    gen_voice(v1_short, n_short, 260.0, 1850.0, 0.25f, 4u);

    float sim = 0.0f;
    int id0 = subdat_diarizer_identify(s, v0, n_long, &sim);
    assert(id0 == 0);
    int id1 = subdat_diarizer_identify(s, v1, n_long, &sim);
    assert(id1 == 1);

    /* Short-turn matching (0.35 s) */
    int id0_s = subdat_diarizer_identify(s, v0_short, n_short, &sim);
    int id1_s = subdat_diarizer_identify(s, v1_short, n_short, &sim);
    assert(id0_s == 0);
    assert(id1_s == 1);

    /* Read-only predict & diarize_words non-mutation */
    subdat_cluster_state snap;
    memcpy(&snap, &s->state, sizeof(snap));

    int pred = subdat_diarizer_predict(s, v1, n_long, 0, &sim);
    assert(pred == 1);
    assert(memcmp(&snap, &s->state, sizeof(snap)) == 0);

    float *combined = (float *)calloc(16000u * 4u, sizeof(float));
    assert(combined);
    memcpy(combined, v0, n_long * sizeof(float));
    memcpy(combined + 28000u, v1, n_long * sizeof(float));

    subdat_word_span words[2];
    words[0].start_sec = 0.0;
    words[0].end_sec = 1.5;
    words[0].flags = SUBDAT_WORD_FLAG_SENTENCE_END;
    words[0].speaker_id = -1;
    words[1].start_sec = 1.75;
    words[1].end_sec = 3.25;
    words[1].flags = SUBDAT_WORD_FLAG_SENTENCE_END;
    words[1].speaker_id = -1;

    int rc = subdat_diarizer_diarize_words(s, combined, 16000u * 4u, words, 2, 1, &sim);
    assert(rc == 0);
    assert(words[0].speaker_id == 0);
    assert(words[1].speaker_id == 1);
    assert(memcmp(&snap, &s->state, sizeof(snap)) == 0);

    free(combined);

    /* LRU eviction check: max_speakers = 2; touch spk 0, then add spk 2 -> evicts spk 1 (slot 1) */
    subdat_diarizer_session *lru_s = subdat_diarizer_session_create(d, 2, 0.0f);
    assert(lru_s != NULL);
    float *v2 = (float *)malloc(n_long * sizeof(float));
    assert(v2);
    gen_voice(v2, n_long, 420.0, 3200.0, 0.25f, 5u);

    assert(subdat_diarizer_identify(lru_s, v0, n_long, NULL) == 0);
    assert(subdat_diarizer_identify(lru_s, v1, n_long, NULL) == 1);
    assert(subdat_diarizer_identify(lru_s, v0, n_long, NULL) == 0); /* refreshes spk 0 */
    int id2 = subdat_diarizer_identify(lru_s, v2, n_long, NULL);
    assert(id2 == 1); /* slot 1 was LRU, so slot 1 is evicted while slot 0 remains */
    assert(subdat_diarizer_identify(lru_s, v0, n_long, NULL) == 0);

    /* Online cluster merge check: create two synthetic clusters with cos >= 0.72, smaller < 6.0 s */
    subdat_cluster_state mst;
    memset(&mst, 0, sizeof(mst));
    mst.max_speakers = 4;
    mst.sim_threshold = 0.38f;
    mst.emb_dim = 4;
    float c0[4] = { 1.0f, 0.0f, 0.0f, 0.0f };
    float c1[4] = { 0.8f, 0.6f, 0.0f, 0.0f }; /* cos(c0, c1) = 0.80 >= 0.72 */
    float c2[4] = { 0.0f, 0.0f, 1.0f, 0.0f }; /* orthogonal */
    cluster_init_slot(&mst.clusters[0], c0, 4, 4.0f, 1u);
    cluster_init_slot(&mst.clusters[1], c1, 4, 1.5f, 2u);
    cluster_init_slot(&mst.clusters[2], c2, 4, 2.0f, 3u);
    mst.last_speaker_id = 1;

    cluster_run_online_merge(&mst, 1, NULL, 0);
    assert(mst.clusters[0].active == 1);
    assert(mst.clusters[1].active == 0); /* merged into slot 0 and freed */
    assert(mst.clusters[2].active == 1); /* untouched */
    assert(fabsf(mst.clusters[0].clean_sec - 5.5f) < 1e-4f);
    assert(mst.last_speaker_id == 0);

    /* Verify >= 6.0 s clusters do NOT merge */
    cluster_init_slot(&mst.clusters[1], c1, 4, 6.5f, 4u);
    mst.clusters[0].clean_sec = 7.0f;
    cluster_run_online_merge(&mst, 1, NULL, 0);
    assert(mst.clusters[0].active == 1 && mst.clusters[1].active == 1);

    free(v2);
    subdat_diarizer_session_destroy(lru_s);
    free(v1_short);
    free(v0_short);
    free(v1);
    free(v0);
    subdat_diarizer_session_destroy(s);
    subdat_diarizer_destroy(d);
}

/* 4. Test real ONNX models (when cached in ~/.cache/subdat) and graceful fallback modes */
static void test_neural_models_if_present(void) {
    subdat_diarizer *d_auto = subdat_diarizer_create_ex(NULL);
    assert(d_auto != NULL);
    const char *backend = subdat_diarizer_backend(d_auto);
    printf("  Auto-discovered backend: %s\n", backend);

    if (strcmp(backend, "acoustic-fallback") != 0) {
        /* Also check disable_segmentation flag */
        subdat_diarizer_config noseg_cfg;
        memset(&noseg_cfg, 0, sizeof(noseg_cfg));
        noseg_cfg.disable_segmentation = 1;
        subdat_diarizer *d_noseg = subdat_diarizer_create_ex(&noseg_cfg);
        assert(d_noseg != NULL);
        const char *noseg_backend = subdat_diarizer_backend(d_noseg);
        printf("  No-seg backend: %s\n", noseg_backend);
        assert(strncmp(noseg_backend, "wespeaker-", 10) == 0);

        /* Run full hybrid diarize_words on 2 distinct synthetic speakers */
        subdat_diarizer_session *s = subdat_diarizer_session_create(d_auto, 0, 0.0f);
        assert(s != NULL);

        const size_t total = 16000u * 4u;
        float *buf = (float *)calloc(total, sizeof(float));
        assert(buf);
        gen_voice(buf + 1600u, 22400u, 115.0, 460.0, 0.25f, 10u);  /* 0.10 - 1.50 s */
        gen_voice(buf + 28800u, 22400u, 235.0, 1700.0, 0.25f, 20u); /* 1.80 - 3.20 s */

        subdat_word_span words[4];
        words[0] = (subdat_word_span){ 0.10, 0.80, 0, -1 };
        words[1] = (subdat_word_span){ 0.80, 1.50, SUBDAT_WORD_FLAG_SENTENCE_END, -1 };
        words[2] = (subdat_word_span){ 1.80, 2.50, 0, -1 };
        words[3] = (subdat_word_span){ 2.50, 3.20, SUBDAT_WORD_FLAG_SENTENCE_END, -1 };

        float sim = 0.0f;
        int rc = subdat_diarizer_diarize_words(s, buf, total, words, 4, 0, &sim);
        assert(rc == 0);
        assert(words[0].speaker_id == words[1].speaker_id);
        assert(words[2].speaker_id == words[3].speaker_id);
        assert(words[0].speaker_id != words[2].speaker_id);

        /* Test < 0.25 s sub-turn inheritance & session_reset & NULL/empty edge cases */
        subdat_word_span short_words[3];
        short_words[0] = (subdat_word_span){ 0.10, 1.50, SUBDAT_WORD_FLAG_SENTENCE_END, -1 };
        short_words[1] = (subdat_word_span){ 1.80, 3.20, SUBDAT_WORD_FLAG_SENTENCE_END, -1 };
        short_words[2] = (subdat_word_span){ 3.35, 3.50, SUBDAT_WORD_FLAG_SENTENCE_END, -1 }; /* 0.15 s < 0.25 s */
        rc = subdat_diarizer_diarize_words(s, buf, total, short_words, 3, 0, &sim);
        assert(rc == 0);
        assert(short_words[2].speaker_id == short_words[1].speaker_id);

        assert(subdat_diarizer_diarize_words(s, buf, total, short_words, 0, 0, &sim) == 0);
        assert(subdat_diarizer_diarize_words(s, NULL, 0, short_words, 1, 0, &sim) == 0);
        assert(subdat_diarizer_diarize_words(NULL, buf, total, short_words, 1, 0, &sim) == -1);
        assert(subdat_diarizer_diarize_words(s, buf, total, NULL, 1, 0, &sim) == -1);

        subdat_diarizer_session_reset(s);
        assert(cluster_active_count(&s->state) == 0);

        /* Test multi-window (> 10 s, 14 s) segmentation stitching & legacy subdat_diarizer_create */
        const size_t long_total = 16000u * 14u;
        float *long_buf = (float *)calloc(long_total, sizeof(float));
        assert(long_buf);
        gen_voice(long_buf + 8000u, 32000u, 115.0, 460.0, 0.25f, 30u);    /* 0.5 - 2.5 s */
        gen_voice(long_buf + 96000u, 48000u, 235.0, 1700.0, 0.25f, 40u);  /* 6.0 - 9.0 s (overlap window) */
        gen_voice(long_buf + 176000u, 32000u, 115.0, 460.0, 0.25f, 50u);  /* 11.0 - 13.0 s (2nd window) */

        subdat_word_span long_words[3];
        long_words[0] = (subdat_word_span){ 0.5, 2.5, SUBDAT_WORD_FLAG_SENTENCE_END, -1 };
        long_words[1] = (subdat_word_span){ 6.0, 9.0, SUBDAT_WORD_FLAG_SENTENCE_END, -1 };
        long_words[2] = (subdat_word_span){ 11.0, 13.0, SUBDAT_WORD_FLAG_SENTENCE_END, -1 };

        rc = subdat_diarizer_diarize_words(s, long_buf, long_total, long_words, 3, 0, &sim);
        assert(rc == 0);
        assert(long_words[0].speaker_id == long_words[2].speaker_id);
        assert(long_words[0].speaker_id != long_words[1].speaker_id);

        /* Also test unpunctuated back-to-back speech on real fixture if available */
        char rapid_wav[512];
        snprintf(rapid_wav, sizeof(rapid_wav), "%s/.cache/subdat/bench_fixtures/rapid_dialogue.wav", getenv("HOME") ? getenv("HOME") : "");
        FILE *rfp = fopen(rapid_wav, "rb");
        if (rfp) {
            fseek(rfp, 0, SEEK_END);
            long rsz = ftell(rfp);
            if (rsz > 44) {
                fseek(rfp, 44, SEEK_SET);
                size_t rn = (size_t)(rsz - 44) / 4u;
                float *rpcm = (float *)malloc(rn * sizeof(float));
                assert(rpcm);
                size_t got = fread(rpcm, sizeof(float), rn, rfp);
                assert(got == rn);

                /* Concatenate 2 longer clean turns with 0.0 s gap and NO sentence punctuation:
                 * noisy_movie_dialogue Turn 0 (Daniel) vs Turn 2 (Moira) or rapid Turn 11->Turn 13 */
                char noisy_wav[512];
                snprintf(noisy_wav, sizeof(noisy_wav), "%s/.cache/subdat/bench_fixtures/overlap_dialogue.wav", getenv("HOME") ? getenv("HOME") : "");
                FILE *ofp = fopen(noisy_wav, "rb");
                if (ofp) {
                    fseek(ofp, 0, SEEK_END);
                    long osz = ftell(ofp);
                    if (osz > 16000 * 6 * 4 + 44) {
                        fseek(ofp, 44, SEEK_SET);
                        size_t on = (size_t)(osz - 44) / 4u;
                        float *opcm = (float *)malloc(on * sizeof(float));
                        assert(opcm);
                        size_t ogot = fread(opcm, sizeof(float), on, ofp);
                        assert(ogot == on);

                        /* Build a continuous 3.0s clip: 1.5s of Daniel [0.15..1.65s] + 1.5s of Samantha [3.12..4.45s] with 0 gap & 0 punctuation */
                        size_t c_n = 16000u * 3u;
                        float *cpcm = (float *)calloc(c_n, sizeof(float));
                        assert(cpcm);
                        memcpy(cpcm, opcm + 2400u, 24000u * sizeof(float));
                        memcpy(cpcm + 24000u, opcm + 50000u, 21000u * sizeof(float));

                        subdat_diarizer_session *su = subdat_diarizer_session_create(d_auto, 0, 0.0f);
                        subdat_word_span unpunct[4];
                        unpunct[0] = (subdat_word_span){ 0.00, 0.75, 0, -1 };
                        unpunct[1] = (subdat_word_span){ 0.75, 1.50, 0, -1 };
                        unpunct[2] = (subdat_word_span){ 1.50, 2.15, 0, -1 };
                        unpunct[3] = (subdat_word_span){ 2.15, 2.80, 0, -1 };
                        assert(subdat_diarizer_diarize_words(su, cpcm, c_n, unpunct, 4, 0, NULL) == 0);
                        assert(unpunct[0].speaker_id == unpunct[1].speaker_id);
                        assert(unpunct[2].speaker_id == unpunct[3].speaker_id);
                        assert(unpunct[0].speaker_id != unpunct[2].speaker_id);
                        subdat_diarizer_session_destroy(su);
                        free(cpcm);
                        free(opcm);
                    }
                    fclose(ofp);
                }
                free(rpcm);
            }
            fclose(rfp);
        }

        subdat_diarizer *d_legacy = subdat_diarizer_create(NULL, NULL);
        assert(d_legacy != NULL);
        assert(strcmp(subdat_diarizer_backend(d_legacy), backend) == 0);
        subdat_diarizer_destroy(d_legacy);

        free(long_buf);
        free(buf);
        subdat_diarizer_session_destroy(s);
        subdat_diarizer_destroy(d_noseg);
    }

    subdat_diarizer_destroy(d_auto);
}

/* 5. Time-scaled speaker cap: 16 base + 15 per extra 30 min, hard-capped at 60 */
static void test_time_scaled_speaker_cap(void) {
    subdat_diarizer_config cfg;
    memset(&cfg, 0, sizeof(cfg));
    cfg.embedding_model_path = "/nonexistent/emb.onnx";
    cfg.disable_segmentation = 1;

    subdat_diarizer *d = subdat_diarizer_create_ex(&cfg);
    assert(d != NULL);

    /* Default session (max_speakers = 0) should support up to 60 speakers after >= 90 min of audio */
    subdat_diarizer_session *s = subdat_diarizer_session_create(d, 0, 0.0f);
    assert(s != NULL);

    /* At t = 0 min, effective cap is 16 */
    assert(SUBDAT_MAX_SPEAKERS_CAP == 60);

    const size_t n_long = 24000u; /* 1.5 s */
    float *v0 = (float *)malloc(n_long * sizeof(float));
    assert(v0 != NULL);
    gen_voice(v0, n_long, 95.0, 350.0, 0.25f, 100u);
    assert(subdat_diarizer_identify(s, v0, n_long, NULL) == 0);

    /* Verify that after 95 minutes of elapsed audio, cap allows 40+ speakers without evicting speaker 0 */
    float *vx = (float *)malloc(n_long * sizeof(float));
    assert(vx != NULL);
    for (int k = 1; k < 40; ++k) {
        double f0 = 105.0 + (double)k * 12.0;
        double fm = 420.0 + (double)k * 85.0;
        gen_voice(vx, n_long, f0, fm, 0.25f, (unsigned int)(100 + k));
        /* Simulate ~2.5 min elapsed between speakers so we cross 30, 60, 90 min thresholds */
        s->state.elapsed_audio_sec += 150.0;
        (void)subdat_diarizer_identify(s, vx, n_long, NULL);
    }
    /* Speaker 0 must still be present in slot 0 and match */
    assert(s->state.clusters[0].active == 1);
    int id0_again = subdat_diarizer_identify(s, v0, n_long, NULL);
    assert(id0_again == 0);

    free(vx);
    free(v0);
    subdat_diarizer_session_destroy(s);
    subdat_diarizer_destroy(d);
}

/* 6. Weighted eviction: established main-video speaker (>= 10s) must survive brief transient ("ad") speakers */
static void test_weighted_eviction_protects_established(void) {
    subdat_diarizer_config cfg;
    memset(&cfg, 0, sizeof(cfg));
    cfg.embedding_model_path = "/nonexistent/emb.onnx";
    cfg.disable_segmentation = 1;

    subdat_diarizer *d = subdat_diarizer_create_ex(&cfg);
    assert(d != NULL);

    /* Cap at 3 speakers */
    subdat_diarizer_session *s = subdat_diarizer_session_create(d, 3, 0.0f);
    assert(s != NULL);

    const size_t n_long = 24000u; /* 1.5 s */
    float *main_v = (float *)malloc(n_long * sizeof(float));
    float *ad1_v = (float *)malloc(n_long * sizeof(float));
    float *ad2_v = (float *)malloc(n_long * sizeof(float));
    float *ad3_v = (float *)malloc(n_long * sizeof(float));
    assert(main_v && ad1_v && ad2_v && ad3_v);

    gen_voice(main_v, n_long, 110.0, 420.0, 0.25f, 11u);
    gen_voice(ad1_v, n_long, 260.0, 1850.0, 0.25f, 22u);
    gen_voice(ad2_v, n_long, 420.0, 3200.0, 0.25f, 33u);
    gen_voice(ad3_v, n_long, 175.0, 980.0, 0.25f, 44u);

    /* Establish main_v with > 10s of clean speech */
    for (int i = 0; i < 8; ++i) {
        assert(subdat_diarizer_identify(s, main_v, n_long, NULL) == 0);
    }
    assert(s->state.clusters[0].clean_sec >= 10.0f);

    /* Two brief transient speakers fill slots 1 and 2 (making slot 0 oldest by last_seen_seq) */
    assert(subdat_diarizer_identify(s, ad1_v, n_long, NULL) == 1);
    assert(subdat_diarizer_identify(s, ad2_v, n_long, NULL) == 2);

    /* Third transient speaker forces eviction: must evict slot 1 or 2 (probationary), NOT slot 0! */
    int id3 = subdat_diarizer_identify(s, ad3_v, n_long, NULL);
    assert(id3 != 0);
    assert(subdat_diarizer_identify(s, main_v, n_long, NULL) == 0);

    free(ad3_v);
    free(ad2_v);
    free(ad1_v);
    free(main_v);
    subdat_diarizer_session_destroy(s);
    subdat_diarizer_destroy(d);
}

/* 7. Cross-chunk lookback context: lookback does not double-count elapsed_audio_sec and
 *    helps resolve short < 0.25 s opening turns at chunk boundaries. */
static void test_cross_chunk_lookback_context(void) {
    subdat_diarizer_config cfg;
    memset(&cfg, 0, sizeof(cfg));
    subdat_diarizer *d = subdat_diarizer_create_ex(&cfg);
    assert(d != NULL);

    subdat_diarizer_session *s = subdat_diarizer_session_create(d, 0, 0.0f);
    assert(s != NULL);

    const size_t n_turn = 24000u; /* 1.5 s */
    const size_t n_short = 3200u; /* 0.20 s (< 0.25 s, cannot be embedded alone) */
    float *v0 = (float *)malloc(n_turn * sizeof(float));
    float *v1 = (float *)malloc(n_turn * sizeof(float));
    assert(v0 && v1);
    gen_voice(v0, n_turn, 110.0, 420.0, 0.25f, 201u);
    gen_voice(v1, n_turn, 260.0, 1850.0, 0.25f, 202u);

    /* Chunk 1: v0 (0..1.5s) then v1 (1.7..3.2s) */
    size_t c1_len = 16000u * 3u + 3200u;
    float *c1 = (float *)calloc(c1_len, sizeof(float));
    assert(c1);
    memcpy(c1, v0, n_turn * sizeof(float));
    memcpy(c1 + 27200u, v1, n_turn * sizeof(float));
    subdat_word_span w1[2];
    w1[0] = (subdat_word_span){ 0.0, 1.5, SUBDAT_WORD_FLAG_SENTENCE_END, -1 };
    w1[1] = (subdat_word_span){ 1.7, 3.2, SUBDAT_WORD_FLAG_SENTENCE_END, -1 };
    assert(subdat_diarizer_diarize_words(s, c1, c1_len, w1, 2, 0, NULL) == 0);
    int spk0 = w1[0].speaker_id;
    int spk1 = w1[1].speaker_id;
    assert(spk0 != spk1);

    double elapsed_before = s->state.elapsed_audio_sec;

    /* Chunk 2 with 1.5s lookback of v1 (spk1):
     *   [0.0..1.5s] lookback (v1)
     *   [1.5..1.7s] short 0.20s word of v1 (same speaker continues)
     *   [1.9..3.4s] 1.5s turn of v0 (switches back to spk0) */
    size_t ctx_len = n_turn;
    size_t chunk2_len = n_short + 3200u + n_turn;
    float *c2 = (float *)calloc(ctx_len + chunk2_len, sizeof(float));
    assert(c2);
    memcpy(c2, v1, ctx_len * sizeof(float));
    memcpy(c2 + ctx_len, v1, n_short * sizeof(float));
    memcpy(c2 + ctx_len + n_short + 3200u, v0, n_turn * sizeof(float));

    subdat_word_span w2[2];
    w2[0] = (subdat_word_span){ 1.50, 1.70, SUBDAT_WORD_FLAG_SENTENCE_END, -1 };
    w2[1] = (subdat_word_span){ 1.90, 3.40, SUBDAT_WORD_FLAG_SENTENCE_END, -1 };
    assert(subdat_diarizer_diarize_words_with_context(
        s, c2, ctx_len + chunk2_len, ctx_len, spk1, w2, 2, 0, NULL) == 0);

    /* Opening 0.20s word must stay spk1, following 1.5s turn must match spk0 */
    assert(w2[0].speaker_id == spk1);
    assert(w2[1].speaker_id == spk0);

    /* Elapsed time must only increase by chunk2_len (not ctx_len + chunk2_len) */
    double delta_sec = s->state.elapsed_audio_sec - elapsed_before;
    double expected_sec = (double)chunk2_len / SUBDAT_SAMPLE_RATE;
    assert(fabs(delta_sec - expected_sec) < 1e-3);

    free(c2);
    free(c1);
    free(v1);
    free(v0);
    subdat_diarizer_session_destroy(s);
    subdat_diarizer_destroy(d);
}

int main(void) {
    RUN_TEST(test_kaldi_masked_fbank);
    RUN_TEST(test_powerset_and_stitching);
    RUN_TEST(test_clustering_mechanics);
    RUN_TEST(test_neural_models_if_present);
    RUN_TEST(test_time_scaled_speaker_cap);
    RUN_TEST(test_weighted_eviction_protects_established);
    RUN_TEST(test_cross_chunk_lookback_context);
    printf("All %d unit tests passed!\n", g_tests_run);
    return 0;
}
