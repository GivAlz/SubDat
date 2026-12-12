#define _POSIX_C_SOURCE 200809L

#include "../Sources/CRtsubsDiarizer/include/diarizer.h"

#include <ctype.h>
#include <math.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <time.h>
#include <unistd.h>

typedef struct cli_word {
    char  *text;
    double start;
    double end;
    int    speaker_id;
} cli_word;

/* ============================================================================
 * Portable Helpers
 * ============================================================================ */

static double monotonic_ms(void) {
    struct timespec ts;
    clock_gettime(CLOCK_MONOTONIC, &ts);
    return (double)ts.tv_sec * 1000.0 + (double)ts.tv_nsec / 1e6;
}

static uint16_t read_u16_le(const uint8_t *p) {
    return (uint16_t)((uint16_t)p[0] | ((uint16_t)p[1] << 8));
}

static uint32_t read_u32_le(const uint8_t *p) {
    return (uint32_t)p[0] |
           ((uint32_t)p[1] << 8) |
           ((uint32_t)p[2] << 16) |
           ((uint32_t)p[3] << 24);
}

static float read_f32_le(const uint8_t *p) {
    uint32_t u = read_u32_le(p);
    float f = 0.0f;
    memcpy(&f, &u, sizeof(f));
    return f;
}

static int16_t read_i16_le(const uint8_t *p) {
    uint16_t u = read_u16_le(p);
    int16_t s = 0;
    memcpy(&s, &u, sizeof(s));
    return s;
}

static int is_sentence_boundary(const char *text) {
    if (!text) return 0;
    size_t len = strlen(text);
    while (len > 0) {
        unsigned char c = (unsigned char)text[len - 1];
        if (c == '"' || c == '\'' || c == ')' || c == ']' || isspace(c)) {
            len--;
            continue;
        }
        if (len >= 3) {
            const unsigned char *tail = (const unsigned char *)(text + len - 3);
            if ((tail[0] == 0xE2 && tail[1] == 0x80 && (tail[2] == 0x9D || tail[2] == 0x99))) {
                len -= 3;
                continue;
            }
        }
        break;
    }
    if (len == 0) return 0;
    char last = text[len - 1];
    if (last == '.' || last == '?' || last == '!') {
        return 1;
    }
    if (len >= 3) {
        const unsigned char *tail = (const unsigned char *)(text + len - 3);
        if ((tail[0] == 0xE3 && tail[1] == 0x80 && tail[2] == 0x82) || /* 。 */
            (tail[0] == 0xEF && tail[1] == 0xBC && tail[2] == 0x9F) || /* ？ */
            (tail[0] == 0xEF && tail[1] == 0xBC && tail[2] == 0x81)) { /* ！ */
            return 1;
        }
    }
    return 0;
}

/* ============================================================================
 * WAV Loader (float32 format_tag=3 & PCM16 format_tag=1, extra chunks skipped)
 * ============================================================================ */

static int load_wav_file(const char *path, float **out_pcm, size_t *out_count) {
    *out_pcm = NULL;
    *out_count = 0;

    FILE *fp = fopen(path, "rb");
    if (!fp) {
        fprintf(stderr, "error: cannot open WAV file: %s\n", path);
        return -1;
    }

    uint8_t riff_hdr[12];
    if (fread(riff_hdr, 1, 12, fp) != 12 ||
        memcmp(riff_hdr, "RIFF", 4) != 0 ||
        memcmp(riff_hdr + 8, "WAVE", 4) != 0) {
        fprintf(stderr, "error: invalid RIFF/WAVE header in %s\n", path);
        fclose(fp);
        return -1;
    }

    int has_fmt = 0;
    int has_data = 0;
    uint16_t audio_fmt = 0;
    uint16_t channels = 0;
    uint32_t sample_rate = 0;
    uint16_t bits_per_sample = 0;
    long data_offset = 0;
    uint32_t data_bytes = 0;

    for (;;) {
        uint8_t chdr[8];
        if (fread(chdr, 1, 8, fp) != 8) {
            break;
        }
        uint32_t csize = read_u32_le(chdr + 4);
        long cpayload = ftell(fp);
        if (cpayload < 0) {
            fclose(fp);
            return -1;
        }

        if (memcmp(chdr, "fmt ", 4) == 0 && csize >= 16) {
            uint8_t *fbuf = (uint8_t *)malloc(csize);
            if (!fbuf || fread(fbuf, 1, csize, fp) != csize) {
                free(fbuf);
                fclose(fp);
                return -1;
            }
            audio_fmt = read_u16_le(fbuf + 0);
            channels = read_u16_le(fbuf + 2);
            sample_rate = read_u32_le(fbuf + 4);
            bits_per_sample = read_u16_le(fbuf + 14);
            if (audio_fmt == 0xFFFEu && csize >= 40) {
                audio_fmt = read_u16_le(fbuf + 24);
            }
            has_fmt = 1;
            free(fbuf);
        } else if (memcmp(chdr, "data", 4) == 0) {
            has_data = 1;
            data_offset = cpayload;
            data_bytes = csize;
            if (fseek(fp, (long)(csize + (csize & 1u)), SEEK_CUR) != 0) {
                break;
            }
            continue;
        } else {
            if (fseek(fp, (long)(csize + (csize & 1u)), SEEK_CUR) != 0) {
                break;
            }
            continue;
        }

        if ((csize & 1u) != 0) {
            (void)fseek(fp, 1, SEEK_CUR);
        }
        if (has_fmt && has_data) {
            break;
        }
    }

    if (!has_fmt || !has_data || channels == 0) {
        fprintf(stderr, "error: missing fmt or data chunk in %s\n", path);
        fclose(fp);
        return -1;
    }

    if (sample_rate != 16000u) {
        fprintf(stderr, "warning: expected 16000 Hz WAV, got %u Hz (%s)\n", sample_rate, path);
    }

    size_t bytes_per_sample = (size_t)bits_per_sample / 8u;
    size_t frame_bytes = bytes_per_sample * (size_t)channels;
    if (frame_bytes == 0 ||
        !((audio_fmt == 3u && bits_per_sample == 32u) ||
          (audio_fmt == 1u && bits_per_sample == 16u))) {
        fprintf(stderr, "error: unsupported WAV format=%u bits=%u in %s\n",
                audio_fmt, bits_per_sample, path);
        fclose(fp);
        return -1;
    }

    size_t num_frames = (size_t)data_bytes / frame_bytes;
    uint8_t *raw = (uint8_t *)malloc((size_t)data_bytes > 0 ? (size_t)data_bytes : 1u);
    float *pcm = (float *)malloc((num_frames > 0 ? num_frames : 1u) * sizeof(float));
    if (!raw || !pcm) {
        free(raw);
        free(pcm);
        fclose(fp);
        return -1;
    }

    if (num_frames > 0) {
        if (fseek(fp, data_offset, SEEK_SET) != 0 ||
            fread(raw, 1, (size_t)data_bytes, fp) != (size_t)data_bytes) {
            free(raw);
            free(pcm);
            fclose(fp);
            return -1;
        }
        for (size_t i = 0; i < num_frames; ++i) {
            double acc = 0.0;
            const uint8_t *frame_ptr = raw + i * frame_bytes;
            for (uint16_t ch = 0; ch < channels; ++ch) {
                const uint8_t *sptr = frame_ptr + (size_t)ch * bytes_per_sample;
                if (audio_fmt == 3u) {
                    acc += (double)read_f32_le(sptr);
                } else {
                    acc += (double)read_i16_le(sptr) / 32768.0;
                }
            }
            pcm[i] = (float)(acc / (double)channels);
        }
    }

    free(raw);
    fclose(fp);
    *out_pcm = pcm;
    *out_count = num_frames;
    return 0;
}

/* ============================================================================
 * Minimal Robust JSON Reader (handles {"words":[...]} and bare [...])
 * ============================================================================ */

static const char *skip_ws(const char *p) {
    while (*p && (*p == ' ' || *p == '\t' || *p == '\n' || *p == '\r')) {
        p++;
    }
    return p;
}

static int hex_val(char c) {
    if (c >= '0' && c <= '9') return c - '0';
    if (c >= 'a' && c <= 'f') return 10 + (c - 'a');
    if (c >= 'A' && c <= 'F') return 10 + (c - 'A');
    return -1;
}

static int parse_hex4(const char *p, uint32_t *out) {
    uint32_t v = 0;
    for (int i = 0; i < 4; ++i) {
        int h = hex_val(p[i]);
        if (h < 0) return 0;
        v = (v << 4) | (uint32_t)h;
    }
    *out = v;
    return 1;
}

static size_t append_utf8(char *dst, uint32_t cp) {
    if (cp <= 0x7Fu) {
        dst[0] = (char)cp;
        return 1;
    } else if (cp <= 0x7FFu) {
        dst[0] = (char)(0xC0u | (cp >> 6));
        dst[1] = (char)(0x80u | (cp & 0x3Fu));
        return 2;
    } else if (cp <= 0xFFFFu) {
        dst[0] = (char)(0xE0u | (cp >> 12));
        dst[1] = (char)(0x80u | ((cp >> 6) & 0x3Fu));
        dst[2] = (char)(0x80u | (cp & 0x3Fu));
        return 3;
    } else {
        dst[0] = (char)(0xF0u | (cp >> 18));
        dst[1] = (char)(0x80u | ((cp >> 12) & 0x3Fu));
        dst[2] = (char)(0x80u | ((cp >> 6) & 0x3Fu));
        dst[3] = (char)(0x80u | (cp & 0x3Fu));
        return 4;
    }
}

static const char *parse_json_string(const char *p, char **out_str) {
    p = skip_ws(p);
    if (*p != '"') return NULL;
    p++;

    size_t cap = 32;
    size_t len = 0;
    char *buf = (char *)malloc(cap);
    if (!buf) return NULL;

    while (*p && *p != '"') {
        if (len + 8 >= cap) {
            cap *= 2;
            char *nb = (char *)realloc(buf, cap);
            if (!nb) {
                free(buf);
                return NULL;
            }
            buf = nb;
        }
        if (*p == '\\') {
            p++;
            if (!*p) {
                free(buf);
                return NULL;
            }
            switch (*p) {
                case '"':  buf[len++] = '"'; p++; break;
                case '\\': buf[len++] = '\\'; p++; break;
                case '/':  buf[len++] = '/'; p++; break;
                case 'b':  buf[len++] = '\b'; p++; break;
                case 'f':  buf[len++] = '\f'; p++; break;
                case 'n':  buf[len++] = '\n'; p++; break;
                case 'r':  buf[len++] = '\r'; p++; break;
                case 't':  buf[len++] = '\t'; p++; break;
                case 'u': {
                    p++;
                    uint32_t cp = 0;
                    if (!parse_hex4(p, &cp)) {
                        free(buf);
                        return NULL;
                    }
                    p += 4;
                    if (cp >= 0xD800u && cp <= 0xDBFFu && p[0] == '\\' && p[1] == 'u') {
                        uint32_t lo = 0;
                        if (parse_hex4(p + 2, &lo) && lo >= 0xDC00u && lo <= 0xDFFFu) {
                            cp = 0x10000u + (((cp - 0xD800u) << 10) | (lo - 0xDC00u));
                            p += 6;
                        }
                    }
                    len += append_utf8(buf + len, cp);
                    break;
                }
                default:
                    buf[len++] = *p++;
                    break;
            }
        } else {
            buf[len++] = *p++;
        }
    }
    if (*p != '"') {
        free(buf);
        return NULL;
    }
    p++;
    buf[len] = '\0';
    *out_str = buf;
    return p;
}

static const char *skip_json_value(const char *p) {
    p = skip_ws(p);
    if (!*p) return NULL;
    if (*p == '"') {
        char *tmp = NULL;
        const char *next = parse_json_string(p, &tmp);
        free(tmp);
        return next;
    }
    if (*p == '{' || *p == '[') {
        char close_ch = (*p == '{') ? '}' : ']';
        p++;
        p = skip_ws(p);
        if (*p == close_ch) return p + 1;
        while (*p) {
            if (close_ch == '}') {
                char *k = NULL;
                p = parse_json_string(p, &k);
                free(k);
                if (!p) return NULL;
                p = skip_ws(p);
                if (*p != ':') return NULL;
                p++;
            }
            p = skip_json_value(p);
            if (!p) return NULL;
            p = skip_ws(p);
            if (*p == ',') {
                p++;
                continue;
            }
            if (*p == close_ch) return p + 1;
            return NULL;
        }
        return NULL;
    }
    while (*p && *p != ',' && *p != '}' && *p != ']' &&
           *p != ' ' && *p != '\t' && *p != '\n' && *p != '\r') {
        p++;
    }
    return p;
}

static int load_words_json(const char *path, cli_word **out_words, size_t *out_count) {
    *out_words = NULL;
    *out_count = 0;

    FILE *fp = fopen(path, "rb");
    if (!fp) {
        fprintf(stderr, "error: cannot open words JSON: %s\n", path);
        return -1;
    }
    if (fseek(fp, 0, SEEK_END) != 0) {
        fclose(fp);
        return -1;
    }
    long fsz = ftell(fp);
    if (fsz < 0) {
        fclose(fp);
        return -1;
    }
    rewind(fp);
    char *json = (char *)malloc((size_t)fsz + 1u);
    if (!json) {
        fclose(fp);
        return -1;
    }
    if (fsz > 0 && fread(json, 1, (size_t)fsz, fp) != (size_t)fsz) {
        free(json);
        fclose(fp);
        return -1;
    }
    json[fsz] = '\0';
    fclose(fp);

    const char *p = skip_ws(json);
    if (*p == '{') {
        p++;
        p = skip_ws(p);
        int found = 0;
        while (*p && *p != '}') {
            char *key = NULL;
            p = parse_json_string(p, &key);
            if (!p) { free(json); return -1; }
            p = skip_ws(p);
            if (*p != ':') { free(key); free(json); return -1; }
            p = skip_ws(p + 1);
            if (strcmp(key, "words") == 0 && *p == '[') {
                free(key);
                found = 1;
                break;
            }
            free(key);
            p = skip_json_value(p);
            if (!p) { free(json); return -1; }
            p = skip_ws(p);
            if (*p == ',') p = skip_ws(p + 1);
        }
        if (!found) {
            fprintf(stderr, "error: JSON object missing 'words' array in %s\n", path);
            free(json);
            return -1;
        }
    }

    if (*p != '[') {
        fprintf(stderr, "error: expected JSON array in %s\n", path);
        free(json);
        return -1;
    }
    p = skip_ws(p + 1);

    size_t cap = 64;
    size_t n = 0;
    cli_word *words = (cli_word *)calloc(cap, sizeof(*words));
    if (!words) {
        free(json);
        return -1;
    }

    while (*p && *p != ']') {
        p = skip_ws(p);
        if (*p != '{') {
            fprintf(stderr, "error: malformed word object in %s\n", path);
            goto fail;
        }
        p = skip_ws(p + 1);

        cli_word w;
        memset(&w, 0, sizeof(w));

        while (*p && *p != '}') {
            char *key = NULL;
            p = parse_json_string(p, &key);
            if (!p) goto fail;
            p = skip_ws(p);
            if (*p != ':') { free(key); goto fail; }
            p = skip_ws(p + 1);

            if (strcmp(key, "text") == 0) {
                free(w.text);
                p = parse_json_string(p, &w.text);
            } else if (strcmp(key, "start") == 0) {
                char *endp = NULL;
                w.start = strtod(p, &endp);
                p = (endp != p) ? endp : NULL;
            } else if (strcmp(key, "end") == 0) {
                char *endp = NULL;
                w.end = strtod(p, &endp);
                p = (endp != p) ? endp : NULL;
            } else {
                p = skip_json_value(p);
            }
            free(key);
            if (!p) goto fail;
            p = skip_ws(p);
            if (*p == ',') {
                p = skip_ws(p + 1);
            }
        }
        if (*p != '}') goto fail;
        p = skip_ws(p + 1);
        if (!w.text) {
            w.text = (char *)calloc(1, 1);
            if (!w.text) goto fail;
        }

        if (n >= cap) {
            cap *= 2;
            cli_word *nw = (cli_word *)realloc(words, cap * sizeof(*words));
            if (!nw) {
                free(w.text);
                goto fail;
            }
            words = nw;
        }
        words[n++] = w;

        if (*p == ',') {
            p = skip_ws(p + 1);
        }
    }

    free(json);
    *out_words = words;
    *out_count = n;
    return 0;

fail:
    for (size_t i = 0; i < n; ++i) {
        free(words[i].text);
    }
    free(words);
    free(json);
    return -1;
}

static void print_json_escaped(const char *s) {
    putchar('"');
    for (const unsigned char *p = (const unsigned char *)s; *p; ++p) {
        unsigned char c = *p;
        switch (c) {
            case '"':  fputs("\\\"", stdout); break;
            case '\\': fputs("\\\\", stdout); break;
            case '\b': fputs("\\b", stdout); break;
            case '\f': fputs("\\f", stdout); break;
            case '\n': fputs("\\n", stdout); break;
            case '\r': fputs("\\r", stdout); break;
            case '\t': fputs("\\t", stdout); break;
            default:
                if (c < 0x20u) {
                    printf("\\u%04x", (unsigned int)c);
                } else {
                    putchar((int)c);
                }
                break;
        }
    }
    putchar('"');
}

/* ============================================================================
 * Baseline Heuristic Mode (old 0.35 s gap / >= 0.85 s sentence end + >= 0.70 s)
 * ============================================================================ */

static void run_baseline_heuristic(rtsubs_diarizer_session *s,
                                   const float *pcm,
                                   size_t count,
                                   cli_word *words,
                                   size_t num_words) {
    if (num_words == 0) return;

    double max_audio_sec = (double)count / 16000.0;
    int current_spk = 0;
    size_t turn_start = 0;

    while (turn_start < num_words) {
        size_t turn_end = turn_start + 1;
        while (turn_end < num_words) {
            double gap = words[turn_end].start - words[turn_end - 1].end;
            double turn_dur = words[turn_end - 1].end - words[turn_start].start;
            if (gap >= 0.35 ||
                (is_sentence_boundary(words[turn_end - 1].text) && turn_dur >= 0.85)) {
                break;
            }
            turn_end++;
        }

        double t0 = words[turn_start].start;
        double t1 = words[turn_end - 1].end;
        if (t0 < 0.0) t0 = 0.0;
        if (t0 > max_audio_sec) t0 = max_audio_sec;
        if (t1 < t0) t1 = t0;
        if (t1 > max_audio_sec) t1 = max_audio_sec;

        size_t s0 = (size_t)llround(t0 * 16000.0);
        size_t s1 = (size_t)llround(t1 * 16000.0);
        if (s0 > count) s0 = count;
        if (s1 > count) s1 = count;
        if (s1 < s0) s1 = s0;

        size_t slice_len = s1 - s0;
        if (slice_len >= 11200u) {
            float sim = 0.0f;
            current_spk = rtsubs_diarizer_identify(s, pcm + s0, slice_len, &sim);
        }

        for (size_t i = turn_start; i < turn_end; ++i) {
            words[i].speaker_id = current_spk;
        }
        turn_start = turn_end;
    }
}

static void print_help(const char *prog) {
    printf(
        "Usage: %s [OPTIONS]\n"
        "Options:\n"
        "  --wav FILE             16 kHz WAV input (float32 or PCM16)\n"
        "  --words JSON           Words JSON ({words:[...]} or [...])\n"
        "  --emb-model PATH       Speaker embedding ONNX model\n"
        "  --seg-model PATH       Pyannote Segmentation 3.0 ONNX model\n"
        "  --ort-lib PATH         Path to libonnxruntime shared library\n"
        "  --models-dir DIR       Directory containing ONNX models\n"
        "  --no-seg               Disable Pyannote Segmentation 3.0\n"
        "  --heuristic-turns      Run legacy heuristic-turn baseline\n"
        "  --baseline-heuristic   Alias for --heuristic-turns\n"
        "  --info                 Print backend JSON and exit\n"
        "  --help                 Show this help\n",
        prog
    );
}

int main(int argc, char **argv) {
    const char *wav_path = NULL;
    const char *words_path = NULL;
    const char *emb_model = NULL;
    const char *seg_model = NULL;
    const char *ort_lib = NULL;
    const char *models_dir = NULL;
    int no_seg = 0;
    int heuristic_turns = 0;
    int info_only = 0;

    for (int i = 1; i < argc; ++i) {
        const char *arg = argv[i];
        if (strcmp(arg, "--help") == 0 || strcmp(arg, "-h") == 0) {
            print_help(argv[0]);
            return 0;
        } else if (strcmp(arg, "--info") == 0) {
            info_only = 1;
        } else if (strcmp(arg, "--no-seg") == 0) {
            no_seg = 1;
        } else if (strcmp(arg, "--heuristic-turns") == 0 ||
                   strcmp(arg, "--baseline-heuristic") == 0) {
            heuristic_turns = 1;
        } else if (strcmp(arg, "--wav") == 0 && i + 1 < argc) {
            wav_path = argv[++i];
        } else if (strcmp(arg, "--words") == 0 && i + 1 < argc) {
            words_path = argv[++i];
        } else if (strcmp(arg, "--emb-model") == 0 && i + 1 < argc) {
            emb_model = argv[++i];
        } else if (strcmp(arg, "--seg-model") == 0 && i + 1 < argc) {
            seg_model = argv[++i];
        } else if (strcmp(arg, "--ort-lib") == 0 && i + 1 < argc) {
            ort_lib = argv[++i];
        } else if (strcmp(arg, "--models-dir") == 0 && i + 1 < argc) {
            models_dir = argv[++i];
        } else {
            fprintf(stderr, "error: unknown or incomplete argument: %s\n", arg);
            return 1;
        }
    }

    char dir_emb_buf[4096];
    char dir_seg_buf[4096];
    if (models_dir && models_dir[0]) {
        if (!emb_model) {
            snprintf(dir_emb_buf, sizeof(dir_emb_buf), "%s/wespeaker_resnet34_lm.onnx", models_dir);
            if (access(dir_emb_buf, R_OK) == 0) {
                emb_model = dir_emb_buf;
            } else {
                snprintf(dir_emb_buf, sizeof(dir_emb_buf), "%s/wespeaker_campp.onnx", models_dir);
                if (access(dir_emb_buf, R_OK) == 0) {
                    emb_model = dir_emb_buf;
                }
            }
        }
        if (!seg_model && !no_seg) {
            snprintf(dir_seg_buf, sizeof(dir_seg_buf), "%s/pyannote_segmentation_3_0.onnx", models_dir);
            if (access(dir_seg_buf, R_OK) == 0) {
                seg_model = dir_seg_buf;
            }
        }
    }

    rtsubs_diarizer_config cfg;
    memset(&cfg, 0, sizeof(cfg));
    cfg.embedding_model_path = emb_model;
    cfg.seg_model_path = seg_model;
    cfg.ort_lib_path = ort_lib;
    cfg.disable_segmentation = no_seg;

    rtsubs_diarizer *diarizer = rtsubs_diarizer_create_ex(&cfg);
    if (!diarizer) {
        fprintf(stderr, "error: failed to create diarizer\n");
        return 1;
    }

    const char *backend = rtsubs_diarizer_backend(diarizer);
    if (info_only) {
        printf("{\"backend\":");
        print_json_escaped(backend);
        printf("}\n");
        rtsubs_diarizer_destroy(diarizer);
        return 0;
    }

    if (!wav_path || !words_path) {
        fprintf(stderr, "error: --wav and --words are required\n");
        rtsubs_diarizer_destroy(diarizer);
        return 1;
    }

    float *pcm = NULL;
    size_t pcm_count = 0;
    if (load_wav_file(wav_path, &pcm, &pcm_count) != 0) {
        rtsubs_diarizer_destroy(diarizer);
        return 1;
    }

    cli_word *words = NULL;
    size_t num_words = 0;
    if (load_words_json(words_path, &words, &num_words) != 0) {
        free(pcm);
        rtsubs_diarizer_destroy(diarizer);
        return 1;
    }

    rtsubs_diarizer_session *session = rtsubs_diarizer_session_create(
        diarizer, heuristic_turns ? 6 : 0, 0.0f
    );
    if (!session) {
        free(pcm);
        for (size_t i = 0; i < num_words; ++i) free(words[i].text);
        free(words);
        rtsubs_diarizer_destroy(diarizer);
        return 1;
    }

    rtsubs_word_span *spans = NULL;
    if (!heuristic_turns && num_words > 0) {
        spans = (rtsubs_word_span *)calloc(num_words, sizeof(*spans));
        if (!spans) {
            rtsubs_diarizer_session_destroy(session);
            free(pcm);
            for (size_t i = 0; i < num_words; ++i) free(words[i].text);
            free(words);
            rtsubs_diarizer_destroy(diarizer);
            return 1;
        }
        for (size_t i = 0; i < num_words; ++i) {
            spans[i].start_sec = words[i].start;
            spans[i].end_sec = words[i].end;
            spans[i].flags = is_sentence_boundary(words[i].text)
                                 ? RTSUBS_WORD_FLAG_SENTENCE_END
                                 : 0;
            spans[i].speaker_id = 0;
        }
    }

    double t0 = monotonic_ms();
    if (heuristic_turns) {
        run_baseline_heuristic(session, pcm, pcm_count, words, num_words);
    } else if (num_words > 0) {
        float sim = 0.0f;
        if (rtsubs_diarizer_diarize_words(session, pcm, pcm_count, spans, num_words, 0, &sim) != 0) {
            fprintf(stderr, "error: rtsubs_diarizer_diarize_words failed\n");
            free(spans);
            rtsubs_diarizer_session_destroy(session);
            free(pcm);
            for (size_t i = 0; i < num_words; ++i) free(words[i].text);
            free(words);
            rtsubs_diarizer_destroy(diarizer);
            return 1;
        }
        for (size_t i = 0; i < num_words; ++i) {
            words[i].speaker_id = spans[i].speaker_id;
        }
    }
    double t1 = monotonic_ms();

    double latency_ms = t1 - t0;
    double audio_sec = (double)pcm_count / 16000.0;
    double latency_per_10s = latency_ms * (10.0 / (audio_sec > 0.001 ? audio_sec : 0.001));

    printf("{\"backend\":");
    print_json_escaped(backend);
    printf(",\"latencyMs\":%.3f,\"latencyMsPer10s\":%.3f,\"words\":[",
           latency_ms, latency_per_10s);
    for (size_t i = 0; i < num_words; ++i) {
        if (i > 0) putchar(',');
        printf("{\"text\":");
        print_json_escaped(words[i].text);
        printf(",\"start\":%.3f,\"end\":%.3f,\"speakerId\":%d}",
               words[i].start, words[i].end, words[i].speaker_id);
    }
    printf("]}\n");

    free(spans);
    rtsubs_diarizer_session_destroy(session);
    free(pcm);
    for (size_t i = 0; i < num_words; ++i) {
        free(words[i].text);
    }
    free(words);
    rtsubs_diarizer_destroy(diarizer);
    return 0;
}
