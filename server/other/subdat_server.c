/*
 * subdat_server.c — Real-time local subtitle WebSocket server powered by
 * antirez/cohere-asr.c (OpenBLAS CPU, CUDA, ROCm, or Metal).
 *
 * Zero external dependencies beyond libc, pthreads, and libcohere_asr*.a.
 * Implements the exact same /health HTTP endpoint and /ws binary PCM16 +
 * JSON control protocol as the macOS cohere-metal server:
 *   - 10 ms word timestamps via cohere_load_timed() with untimed fallback
 *   - Two-tier streaming ASR (fast short-chunk tail + long-context refinement
 *     with LocalAgreement-2 and word-boundary sliding window commits)
 *   - Adaptive 50-frame 20th-percentile noise-floor VAD
 *   - Media timeline sync (mediaSync / seek), cache-skip (muteAsr), and flush
 *   - Local speaker diarization via Pyannote Segmentation 3.0 + WeSpeaker
 *     ResNet34-LM (with CAM++ / acoustic fallback)
 */

#define _POSIX_C_SOURCE 200809L
#define _DARWIN_C_SOURCE /* _SC_NPROCESSORS_ONLN on macOS */

#include <arpa/inet.h>
#include <ctype.h>
#include <errno.h>
#include <limits.h>
#include <math.h>
#include <netinet/in.h>
#include <pthread.h>
#include <signal.h>
#include <stdarg.h>
#include <stdbool.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <strings.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <sys/types.h>
#include <time.h>
#include <unistd.h>

#include "cohere_asr.h"
#include "diarizer.h"

#ifndef PATH_MAX
#define PATH_MAX 4096
#endif

#define SAMPLE_RATE 16000
#define MAX_WS_FRAME (4 * 1024 * 1024)
#define MAX_AUDIO_SAMPLES (35 * SAMPLE_RATE)
#define VAD_RING_SIZE 50
#define COMMITTED_TAIL_MAX 6
#define ECHO_SLACK_SEC 0.1
#define LIVE_DIAR_MIN_SAMPLES 7200U          /* 0.45 s at 16 kHz */
#define LIVE_DIAR_STEP_SAMPLES 6400U         /* 0.40 s throttle between live predictions */
#define LIVE_DIAR_TAIL_SAMPLES 32000U        /* 2.00 s max active tail window */
#define LIVE_DIAR_IMMED_MIN_SAMPLES 24000U   /* 1.50 s for immediate high-sim switch */
#define LIVE_DIAR_IMMED_SIM 0.58f
#define LIVE_DIAR_MAX_WINDOW_SAMPLES 160000U /* 10.0 s single Pyannote window at 16 kHz */

/* ---------- Monotonic clock & math helpers ---------- */

static double now_ms(void) {
    struct timespec ts;
    clock_gettime(CLOCK_MONOTONIC, &ts);
    return (double)ts.tv_sec * 1000.0 + (double)ts.tv_nsec / 1e6;
}

static double round_ms(double sec) {
    if (!isfinite(sec) || sec <= 0.0) return 0.0;
    double r = round(sec * 1000.0) / 1000.0;
    return r == 0.0 ? 0.0 : r;
}

/* ---------- Minimal RFC 3174 SHA-1 + Base64 for WebSocket handshake ---------- */

static uint32_t rol32(uint32_t v, int bits) {
    return (v << bits) | (v >> (32 - bits));
}

static void sha1_digest(const uint8_t *msg, size_t len, uint8_t out[20]) {
    uint32_t h0 = 0x67452301U;
    uint32_t h1 = 0xEFCDAB89U;
    uint32_t h2 = 0x98BADCFEU;
    uint32_t h3 = 0x10325476U;
    uint32_t h4 = 0xC3D2E1F0U;

    size_t padded_len = ((len + 9 + 63) / 64) * 64;
    uint8_t *buf = calloc(1, padded_len);
    if (!buf) return;
    memcpy(buf, msg, len);
    buf[len] = 0x80;
    uint64_t bit_len = (uint64_t)len * 8ULL;
    for (int i = 0; i < 8; i++) {
        buf[padded_len - 1 - i] = (uint8_t)((bit_len >> (i * 8)) & 0xFF);
    }

    for (size_t off = 0; off < padded_len; off += 64) {
        uint32_t w[80];
        for (int i = 0; i < 16; i++) {
            w[i] = ((uint32_t)buf[off + i * 4] << 24) |
                   ((uint32_t)buf[off + i * 4 + 1] << 16) |
                   ((uint32_t)buf[off + i * 4 + 2] << 8) |
                   ((uint32_t)buf[off + i * 4 + 3]);
        }
        for (int i = 16; i < 80; i++) {
            w[i] = rol32(w[i - 3] ^ w[i - 8] ^ w[i - 14] ^ w[i - 16], 1);
        }
        uint32_t a = h0, b = h1, c = h2, d = h3, e = h4;
        for (int i = 0; i < 80; i++) {
            uint32_t f, k;
            if (i < 20) {
                f = (b & c) | ((~b) & d);
                k = 0x5A827999U;
            } else if (i < 40) {
                f = b ^ c ^ d;
                k = 0x6ED9EBA1U;
            } else if (i < 60) {
                f = (b & c) | (b & d) | (c & d);
                k = 0x8F1BBCDCU;
            } else {
                f = b ^ c ^ d;
                k = 0xCA62C1D6U;
            }
            uint32_t temp = rol32(a, 5) + f + e + k + w[i];
            e = d;
            d = c;
            c = rol32(b, 30);
            b = a;
            a = temp;
        }
        h0 += a;
        h1 += b;
        h2 += c;
        h3 += d;
        h4 += e;
    }
    free(buf);

    uint32_t hs[5] = {h0, h1, h2, h3, h4};
    for (int i = 0; i < 5; i++) {
        out[i * 4] = (uint8_t)(hs[i] >> 24);
        out[i * 4 + 1] = (uint8_t)(hs[i] >> 16);
        out[i * 4 + 2] = (uint8_t)(hs[i] >> 8);
        out[i * 4 + 3] = (uint8_t)(hs[i]);
    }
}

static void base64_encode(const uint8_t *in, size_t len, char *out) {
    static const char tbl[] =
        "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    size_t j = 0;
    for (size_t i = 0; i < len; i += 3) {
        uint32_t v = (uint32_t)in[i] << 16;
        if (i + 1 < len) v |= (uint32_t)in[i + 1] << 8;
        if (i + 2 < len) v |= (uint32_t)in[i + 2];
        out[j++] = tbl[(v >> 18) & 0x3F];
        out[j++] = tbl[(v >> 12) & 0x3F];
        out[j++] = (i + 1 < len) ? tbl[(v >> 6) & 0x3F] : '=';
        out[j++] = (i + 2 < len) ? tbl[v & 0x3F] : '=';
    }
    out[j] = '\0';
}

/* ---------- Socket & WebSocket framing helpers ---------- */

static bool write_all(int fd, const void *data, size_t len) {
    const uint8_t *p = (const uint8_t *)data;
    size_t sent = 0;
    while (sent < len) {
        ssize_t n = send(fd, p + sent, len - sent, 0);
        if (n < 0) {
            if (errno == EINTR) continue;
            return false;
        }
        if (n == 0) return false;
        sent += (size_t)n;
    }
    return true;
}

typedef struct {
    int fd;
    uint8_t *buf;
    size_t cap;
    size_t pos;
    size_t len;
} sock_reader;

static bool reader_pull(sock_reader *r, uint8_t *dst, size_t n) {
    size_t got = 0;
    if (r->pos < r->len) {
        size_t avail = r->len - r->pos;
        size_t take = avail < n ? avail : n;
        memcpy(dst, r->buf + r->pos, take);
        r->pos += take;
        got += take;
    }
    while (got < n) {
        ssize_t k = recv(r->fd, dst + got, n - got, 0);
        if (k < 0) {
            if (errno == EINTR) continue;
            return false;
        }
        if (k == 0) return false;
        got += (size_t)k;
    }
    return true;
}

static bool ws_send_frame(int fd, uint8_t opcode, const uint8_t *payload, size_t len) {
    uint8_t hdr[10];
    size_t hdr_len = 2;
    hdr[0] = (uint8_t)(0x80 | (opcode & 0x0F));
    if (len < 126) {
        hdr[1] = (uint8_t)len;
    } else if (len <= 0xFFFF) {
        hdr[1] = 126;
        hdr[2] = (uint8_t)((len >> 8) & 0xFF);
        hdr[3] = (uint8_t)(len & 0xFF);
        hdr_len = 4;
    } else {
        hdr[1] = 127;
        uint64_t l64 = (uint64_t)len;
        for (int i = 0; i < 8; i++) {
            hdr[2 + i] = (uint8_t)((l64 >> (56 - i * 8)) & 0xFF);
        }
        hdr_len = 10;
    }
    if (!write_all(fd, hdr, hdr_len)) return false;
    if (len > 0 && !write_all(fd, payload, len)) return false;
    return true;
}

static bool ws_send_text(int fd, const char *text) {
    return ws_send_frame(fd, 0x1, (const uint8_t *)text, strlen(text));
}

/* ---------- Dynamic string buffer & safe UTF-8 JSON helpers ---------- */

typedef struct {
    char *data;
    size_t len;
    size_t cap;
    bool oom;
} strbuf;

static void sb_init(strbuf *sb) {
    sb->data = NULL;
    sb->len = 0;
    sb->cap = 0;
    sb->oom = false;
}

static void sb_free(strbuf *sb) {
    free(sb->data);
    sb->data = NULL;
    sb->len = 0;
    sb->cap = 0;
    sb->oom = false;
}

static bool sb_reserve(strbuf *sb, size_t extra) {
    if (sb->oom) return false;
    size_t needed = sb->len + extra + 1;
    if (needed <= sb->cap) return true;
    size_t new_cap = sb->cap ? sb->cap * 2 : 256;
    while (new_cap < needed) {
        if (new_cap > SIZE_MAX / 2) {
            sb->oom = true;
            return false;
        }
        new_cap *= 2;
    }
    char *grown = realloc(sb->data, new_cap);
    if (!grown) {
        sb->oom = true;
        return false;
    }
    sb->data = grown;
    sb->cap = new_cap;
    return true;
}

static void sb_append_n(strbuf *sb, const char *s, size_t n) {
    if (!sb_reserve(sb, n)) return;
    if (n > 0) memcpy(sb->data + sb->len, s, n);
    sb->len += n;
    sb->data[sb->len] = '\0';
}

static void sb_append(strbuf *sb, const char *s) {
    sb_append_n(sb, s, strlen(s));
}

static void sb_append_char(strbuf *sb, char c) {
    if (!sb_reserve(sb, 1)) return;
    sb->data[sb->len++] = c;
    sb->data[sb->len] = '\0';
}

static void sb_appendf(strbuf *sb, const char *fmt, ...) {
    if (sb->oom) return;
    va_list ap;
    va_start(ap, fmt);
    int needed = vsnprintf(NULL, 0, fmt, ap);
    va_end(ap);
    if (needed < 0) return;
    if (!sb_reserve(sb, (size_t)needed)) return;
    va_start(ap, fmt);
    vsnprintf(sb->data + sb->len, (size_t)needed + 1, fmt, ap);
    va_end(ap);
    sb->len += (size_t)needed;
}

/* Decode one UTF-8 scalar at p[0..rem-1]; returns byte length (1..4) if valid, else 0. */
static size_t utf8_decode_valid(const unsigned char *p, size_t rem, uint32_t *cp_out) {
    if (rem == 0) return 0;
    unsigned char b0 = p[0];
    if (b0 < 0x80) {
        if (cp_out) *cp_out = b0;
        return 1;
    }
    if ((b0 & 0xE0) == 0xC0 && rem >= 2) {
        unsigned char b1 = p[1];
        if ((b1 & 0xC0) != 0x80) return 0;
        uint32_t cp = ((uint32_t)(b0 & 0x1F) << 6) | (uint32_t)(b1 & 0x3F);
        if (cp < 0x80) return 0;
        if (cp_out) *cp_out = cp;
        return 2;
    }
    if ((b0 & 0xF0) == 0xE0 && rem >= 3) {
        unsigned char b1 = p[1], b2 = p[2];
        if ((b1 & 0xC0) != 0x80 || (b2 & 0xC0) != 0x80) return 0;
        uint32_t cp = ((uint32_t)(b0 & 0x0F) << 12) | ((uint32_t)(b1 & 0x3F) << 6) |
                      (uint32_t)(b2 & 0x3F);
        if (cp < 0x800 || (cp >= 0xD800 && cp <= 0xDFFF)) return 0;
        if (cp_out) *cp_out = cp;
        return 3;
    }
    if ((b0 & 0xF8) == 0xF0 && rem >= 4) {
        unsigned char b1 = p[1], b2 = p[2], b3 = p[3];
        if ((b1 & 0xC0) != 0x80 || (b2 & 0xC0) != 0x80 || (b3 & 0xC0) != 0x80) return 0;
        uint32_t cp = ((uint32_t)(b0 & 0x07) << 18) | ((uint32_t)(b1 & 0x3F) << 12) |
                      ((uint32_t)(b2 & 0x3F) << 6) | (uint32_t)(b3 & 0x3F);
        if (cp < 0x10000 || cp > 0x10FFFF) return 0;
        if (cp_out) *cp_out = cp;
        return 4;
    }
    return 0;
}

/* Advance *p by one UTF-8 codepoint from a NUL-terminated string.
 * Returns false at end-of-string; emits U+FFFD for invalid byte sequences. */
static bool utf8_next_cp(const char **p, uint32_t *cp_out) {
    const unsigned char *s = (const unsigned char *)*p;
    if (!s || *s == '\0') return false;
    size_t rem = 1;
    while (rem < 4 && s[rem] != '\0') rem++;
    uint32_t cp = 0;
    size_t n = utf8_decode_valid(s, rem, &cp);
    if (n > 0) {
        *p += n;
        if (cp_out) *cp_out = cp;
        return true;
    }
    *p += 1;
    if (cp_out) *cp_out = 0xFFFD;
    return true;
}

static void sb_append_json_str(strbuf *sb, const char *s) {
    sb_append_char(sb, '"');
    if (s) {
        size_t len = strlen(s);
        const unsigned char *p = (const unsigned char *)s;
        size_t i = 0;
        while (i < len) {
            unsigned char c = p[i];
            if (c == '"') {
                sb_append_n(sb, "\\\"", 2);
                i++;
            } else if (c == '\\') {
                sb_append_n(sb, "\\\\", 2);
                i++;
            } else if (c == '\b') {
                sb_append_n(sb, "\\b", 2);
                i++;
            } else if (c == '\f') {
                sb_append_n(sb, "\\f", 2);
                i++;
            } else if (c == '\n') {
                sb_append_n(sb, "\\n", 2);
                i++;
            } else if (c == '\r') {
                sb_append_n(sb, "\\r", 2);
                i++;
            } else if (c == '\t') {
                sb_append_n(sb, "\\t", 2);
                i++;
            } else if (c < 0x20) {
                sb_appendf(sb, "\\u%04x", (unsigned int)c);
                i++;
            } else if (c < 0x80) {
                sb_append_char(sb, (char)c);
                i++;
            } else {
                size_t n = utf8_decode_valid(p + i, len - i, NULL);
                if (n > 0) {
                    sb_append_n(sb, (const char *)(p + i), n);
                    i += n;
                } else {
                    sb_append_n(sb, "\\uFFFD", 6);
                    i++;
                }
            }
        }
    }
    sb_append_char(sb, '"');
}

static const char *json_find_value(const char *json, const char *key) {
    char pat[128];
    int plen = snprintf(pat, sizeof(pat), "\"%s\"", key);
    if (plen <= 0 || (size_t)plen >= sizeof(pat)) return NULL;
    const char *p = json;
    while ((p = strstr(p, pat)) != NULL) {
        p += plen;
        while (*p == ' ' || *p == '\t' || *p == '\n' || *p == '\r') p++;
        if (*p == ':') {
            p++;
            while (*p == ' ' || *p == '\t' || *p == '\n' || *p == '\r') p++;
            return p;
        }
    }
    return NULL;
}

static bool json_get_string(const char *json, const char *key, char *out, size_t out_sz) {
    if (out_sz == 0) return false;
    const char *p = json_find_value(json, key);
    if (!p || *p != '"') return false;
    p++;
    size_t i = 0;
    while (*p && *p != '"' && i + 1 < out_sz) {
        if (*p == '\\' && p[1]) p++;
        out[i++] = *p++;
    }
    out[i] = '\0';
    return true;
}

static bool json_get_double(const char *json, const char *key, double *out) {
    const char *p = json_find_value(json, key);
    if (!p) return false;
    char *end = NULL;
    double v = strtod(p, &end);
    if (end == p || !isfinite(v)) return false;
    *out = v;
    return true;
}

static bool json_get_bool(const char *json, const char *key, bool *out) {
    const char *p = json_find_value(json, key);
    if (!p) return false;
    if (strncmp(p, "true", 4) == 0 && !isalnum((unsigned char)p[4])) {
        *out = true;
        return true;
    }
    if (strncmp(p, "false", 5) == 0 && !isalnum((unsigned char)p[5])) {
        *out = false;
        return true;
    }
    return false;
}

/* ---------- Word list & string list containers ---------- */

typedef struct {
    char *text;
    double start;
    double end;
    int speaker_id;
} timed_word;

typedef struct {
    timed_word *items;
    size_t len;
    size_t cap;
} word_list;

static void wl_init(word_list *wl) {
    wl->items = NULL;
    wl->len = 0;
    wl->cap = 0;
}

static void wl_clear(word_list *wl) {
    for (size_t i = 0; i < wl->len; i++) {
        free(wl->items[i].text);
    }
    wl->len = 0;
}

static void wl_free(word_list *wl) {
    wl_clear(wl);
    free(wl->items);
    wl->items = NULL;
    wl->cap = 0;
}

static bool wl_push(word_list *wl, const char *text, double start, double end, int speaker_id) {
    if (!text) return false;
    if (wl->len == wl->cap) {
        size_t new_cap = wl->cap ? wl->cap * 2 : 32;
        timed_word *grown = realloc(wl->items, new_cap * sizeof(timed_word));
        if (!grown) return false;
        wl->items = grown;
        wl->cap = new_cap;
    }
    char *copy = strdup(text);
    if (!copy) return false;
    wl->items[wl->len].text = copy;
    wl->items[wl->len].start = start;
    wl->items[wl->len].end = end;
    wl->items[wl->len].speaker_id = speaker_id;
    wl->len++;
    return true;
}

static bool wl_clone_slice(const word_list *src, size_t from, size_t to, word_list *dst) {
    word_list tmp;
    wl_init(&tmp);
    if (to > src->len) to = src->len;
    if (from < to) {
        tmp.items = malloc((to - from) * sizeof(timed_word));
        if (!tmp.items) return false;
        tmp.cap = to - from;
        for (size_t i = from; i < to; i++) {
            char *copy = strdup(src->items[i].text);
            if (!copy) {
                wl_free(&tmp);
                return false;
            }
            tmp.items[tmp.len].text = copy;
            tmp.items[tmp.len].start = src->items[i].start;
            tmp.items[tmp.len].end = src->items[i].end;
            tmp.items[tmp.len].speaker_id = src->items[i].speaker_id;
            tmp.len++;
        }
    }
    wl_free(dst);
    *dst = tmp;
    return true;
}

typedef struct {
    char **items;
    size_t len;
    size_t cap;
} str_list;

static void sl_init(str_list *sl) {
    sl->items = NULL;
    sl->len = 0;
    sl->cap = 0;
}

static void sl_free(str_list *sl) {
    for (size_t i = 0; i < sl->len; i++) {
        free(sl->items[i]);
    }
    free(sl->items);
    sl->items = NULL;
    sl->len = 0;
    sl->cap = 0;
}

static bool sl_push_n(str_list *sl, const char *s, size_t n) {
    if (sl->len == sl->cap) {
        size_t new_cap = sl->cap ? sl->cap * 2 : 32;
        char **grown = realloc(sl->items, new_cap * sizeof(char *));
        if (!grown) return false;
        sl->items = grown;
        sl->cap = new_cap;
    }
    char *copy = malloc(n + 1);
    if (!copy) return false;
    if (n > 0) memcpy(copy, s, n);
    copy[n] = '\0';
    sl->items[sl->len++] = copy;
    return true;
}

static bool sl_push(str_list *sl, const char *s) {
    return sl_push_n(sl, s, strlen(s));
}

/* ---------- Text normalization, tokenization, CJK & loop detection ---------- */

static char *trim_whitespace(char *str) {
    while (*str && isspace((unsigned char)*str)) str++;
    size_t n = strlen(str);
    while (n > 0 && isspace((unsigned char)str[n - 1])) {
        str[--n] = '\0';
    }
    return str;
}

static bool is_unicode_punct(uint32_t cp) {
    if (cp >= 0x2000 && cp <= 0x206F) return true; /* General Punctuation */
    if (cp >= 0x3000 && cp <= 0x303F) return true; /* CJK Symbols and Punctuation */
    if (cp >= 0xFF00 && cp <= 0xFF0F) return true; /* Fullwidth punctuation */
    if (cp >= 0xFF1A && cp <= 0xFF20) return true;
    if (cp >= 0xFF3B && cp <= 0xFF40) return true;
    if (cp >= 0xFF5B && cp <= 0xFF65) return true;
    if (cp == 0x00A1 || cp == 0x00BF || cp == 0x00AB || cp == 0x00BB) return true;
    return false;
}

static char *normalize_word_alloc(const char *word) {
    size_t len = strlen(word);
    char *out = malloc(len + 1);
    if (!out) return NULL;
    size_t j = 0;
    const unsigned char *p = (const unsigned char *)word;
    size_t i = 0;
    while (i < len) {
        if (p[i] < 0x80) {
            if (isalnum(p[i])) {
                out[j++] = (char)tolower(p[i]);
            }
            i++;
        } else {
            uint32_t cp = 0;
            size_t n = utf8_decode_valid(p + i, len - i, &cp);
            if (n > 0) {
                if (!is_unicode_punct(cp)) {
                    memcpy(out + j, p + i, n);
                    j += n;
                }
                i += n;
            } else {
                i++;
            }
        }
    }
    out[j] = '\0';
    return out;
}

static void tokenize_words(const char *text, str_list *out) {
    const char *p = text;
    while (*p) {
        while (*p && isspace((unsigned char)*p)) p++;
        if (!*p) break;
        const char *start = p;
        while (*p && !isspace((unsigned char)*p)) p++;
        sl_push_n(out, start, (size_t)(p - start));
    }
}

static bool is_cjk_codepoint(uint32_t cp) {
    return (cp >= 0x3040 && cp <= 0x30FF) || /* Hiragana / Katakana */
           (cp >= 0x3400 && cp <= 0x4DBF) || /* CJK Extension A */
           (cp >= 0x4E00 && cp <= 0x9FFF) || /* CJK Unified Ideographs */
           (cp >= 0xF900 && cp <= 0xFAFF);
}

static bool words_mostly_cjk(const word_list *a, const word_list *b) {
    size_t cjk = 0, total = 0;
    const word_list *lists[2] = {a, b};
    for (int k = 0; k < 2; k++) {
        if (!lists[k]) continue;
        for (size_t w = 0; w < lists[k]->len; w++) {
            const unsigned char *p = (const unsigned char *)lists[k]->items[w].text;
            size_t len = strlen((const char *)p);
            size_t i = 0;
            while (i < len) {
                uint32_t cp = 0;
                size_t n = utf8_decode_valid(p + i, len - i, &cp);
                if (n == 0) {
                    i++;
                    continue;
                }
                if (cp > 0x20 && !is_unicode_punct(cp)) {
                    total++;
                    if (is_cjk_codepoint(cp)) cjk++;
                }
                i += n;
            }
        }
    }
    return total > 0 && cjk * 2 >= total;
}

static bool text_is_unspaced(const char *language, const char *text) {
    if (strcmp(language, "zh") == 0 || strcmp(language, "ja") == 0) return true;
    timed_word whole = {.text = (char *)text};
    word_list one = {.items = &whole, .len = 1};
    return strcmp(language, "auto") == 0 && words_mostly_cjk(&one, NULL);
}

static bool is_opening_punct(uint32_t cp) {
    switch (cp) {
    case '(': case '[': case '{': case 0x2018: case 0x201C: case 0x3008: case 0x300A: case 0x300C:
    case 0x300E: case 0x3010: case 0x3014: case 0x3016: case 0xFF08: case 0xFF3B: case 0xFF5B:
        return true;
    default:
        return false;
    }
}

/* Chinese and Japanese words are pieces of `text`, and the engine leaves out those it has no time for:
 * punctuation, and characters outside its vocabulary. Give every word the text around it, so that joined
 * they are the whole text again: spaces and opening brackets go to the word after them, the rest to the
 * word before. Characters without a time lie between their neighbors: the word before lasts until the
 * next one starts, so that a cut after it does not leave their audio to be heard again.
 * Same as restorePunctuation() in server/mac (whose engine times every character). */
static void restore_untimed_text(word_list *words, const char *text, double end_sec) {
    const char *pos = text;
    for (size_t i = 0; i < words->len; i++) { /* all or nothing */
        const char *at = strstr(pos, words->items[i].text);
        if (!at) return;
        pos = at + strlen(words->items[i].text);
    }
    pos = text;
    const char *from = text; /* where the current word's piece starts */
    for (size_t i = 0; i < words->len; i++) {
        timed_word *w = &words->items[i];
        const char *word_end = strstr(pos, w->text) + strlen(w->text);
        const char *next = i + 1 < words->len ? strstr(word_end, words->items[i + 1].text)
                                              : text + strlen(text);
        const char *to = word_end; /* end of the last character that belongs to this word */
        size_t untimed = 0;
        for (const char *p = word_end; p < next;) {
            uint32_t cp = 0;
            size_t n = utf8_decode_valid((const unsigned char *)p, (size_t)(next - p), &cp);
            if (n == 0) n = 1;
            p += n;
            if (cp == ' ' || is_opening_punct(cp)) continue;
            to = p;
            if (cp >= 0x80 ? !is_unicode_punct(cp) : isalnum((int)cp)) untimed++;
        }
        if (i + 1 == words->len) to = next;
        char *piece = strndup(from, (size_t)(to - from));
        if (!piece) return;
        free(w->text);
        w->text = piece;
        if (untimed > 0) {
            /* the last word: about a quarter of a second per character */
            double until = i + 1 < words->len ? words->items[i + 1].start
                                              : fmin(end_sec, w->end + 0.25 * (double)untimed);
            if (until > w->end) w->end = round_ms(until);
        }
        pos = next;
        from = to;
    }
}

static bool is_sentence_boundary(const char *text) {
    size_t len = strlen(text);
    if (len == 0) return false;
    char last = text[len - 1];
    if (last == '.' || last == '?' || last == '!') return true;
    /* Check UTF-8 CJK sentence-ending punctuation (。 ？ ！) */
    if (len >= 3) {
        const unsigned char *tail = (const unsigned char *)(text + len - 3);
        if ((tail[0] == 0xE3 && tail[1] == 0x80 && tail[2] == 0x82) || /* 。 */
            (tail[0] == 0xEF && tail[1] == 0xBC && tail[2] == 0x9F) || /* ？ */
            (tail[0] == 0xEF && tail[1] == 0xBC && tail[2] == 0x81)) { /* ！ */
            return true;
        }
    }
    return false;
}

static bool is_clause_boundary(const char *text) {
    size_t len = strlen(text);
    if (len == 0) return false;
    char last = text[len - 1];
    if (last == ',' || last == ';' || last == ':') return true;
    /* Check UTF-8 CJK clause punctuation (， 、 ； ：) and em-dash (—) */
    if (len >= 3) {
        const unsigned char *tail = (const unsigned char *)(text + len - 3);
        if ((tail[0] == 0xEF && tail[1] == 0xBC && tail[2] == 0x8C) || /* ， */
            (tail[0] == 0xE3 && tail[1] == 0x80 && tail[2] == 0x81) || /* 、 */
            (tail[0] == 0xEF && tail[1] == 0xBC && tail[2] == 0x9B) || /* ； */
            (tail[0] == 0xEF && tail[1] == 0xBC && tail[2] == 0x9A) || /* ： */
            (tail[0] == 0xE2 && tail[1] == 0x80 && tail[2] == 0x94)) { /* — */
            return true;
        }
    }
    return false;
}

/* Repetition loop detector matching CohereMetal Engine.hasLoop(). */
static bool has_repetition_loop(const char *text) {
    str_list words;
    sl_init(&words);

    const unsigned char *p = (const unsigned char *)text;
    size_t len = strlen(text);
    size_t i = 0;
    strbuf cur;
    sb_init(&cur);

    while (i < len) {
        if (p[i] < 0x80) {
            if (isalnum(p[i]) || p[i] == '\'') {
                sb_append_char(&cur, (char)tolower(p[i]));
            } else if (cur.len > 0) {
                sl_push_n(&words, cur.data, cur.len);
                cur.len = 0;
            }
            i++;
        } else {
            uint32_t cp = 0;
            size_t n = utf8_decode_valid(p + i, len - i, &cp);
            if (n > 0 && !is_unicode_punct(cp)) {
                sb_append_n(&cur, (const char *)(p + i), n);
                i += n;
            } else {
                if (cur.len > 0) {
                    sl_push_n(&words, cur.data, cur.len);
                    cur.len = 0;
                }
                i += (n > 0 ? n : 1);
            }
        }
    }
    if (cur.len > 0) {
        sl_push_n(&words, cur.data, cur.len);
    }
    sb_free(&cur);

    bool loop = false;
    if (words.len >= 10) {
        for (size_t span = 1; span <= 4 && words.len >= span * 5 && !loop; span++) {
            size_t run = 1;
            size_t idx = span;
            while (idx + span <= words.len) {
                bool eq = true;
                for (size_t k = 0; k < span; k++) {
                    if (strcmp(words.items[idx + k], words.items[idx - span + k]) != 0) {
                        eq = false;
                        break;
                    }
                }
                if (eq) {
                    run++;
                    if (run >= 5) {
                        loop = true;
                        break;
                    }
                    idx += span;
                } else {
                    run = 1;
                    idx++;
                }
            }
        }

        size_t max_span = words.len / 3;
        if (max_span > 8) max_span = 8;
        for (size_t span = 2; span <= max_span && !loop; span++) {
            size_t limit = words.len - span + 1;
            size_t max_count = 0;
            for (size_t a = 0; a < limit; a++) {
                size_t count = 1;
                for (size_t b = a + 1; b < limit; b++) {
                    bool eq = true;
                    for (size_t k = 0; k < span; k++) {
                        if (strcmp(words.items[a + k], words.items[b + k]) != 0) {
                            eq = false;
                            break;
                        }
                    }
                    if (eq) count++;
                }
                if (count > max_count) max_count = count;
            }
            if (max_count >= 4 && max_count * span * 2 >= words.len) {
                loop = true;
            }
        }
    }

    sl_free(&words);
    return loop;
}

static size_t longest_common_normalized_prefix(const word_list *a, const word_list *b) {
    size_t limit = a->len < b->len ? a->len : b->len;
    size_t i = 0;
    while (i < limit) {
        char *na = normalize_word_alloc(a->items[i].text);
        char *nb = normalize_word_alloc(b->items[i].text);
        bool match = na && nb && na[0] != '\0' && nb[0] != '\0' && strcmp(na, nb) == 0;
        free(na);
        free(nb);
        if (!match) break;
        i++;
    }
    return i;
}

static void synthesize_timed_words_append(const str_list *tokens, size_t from, size_t to,
                                          double start_sec, double end_sec, int speaker_id,
                                          word_list *out) {
    if (to > tokens->len) to = tokens->len;
    if (from >= to) return;
    size_t count = to - from;
    double dur = end_sec - start_sec;
    if (dur < 0.1) dur = 0.1;
    double step = dur / (double)count;
    for (size_t idx = 0; idx < count; idx++) {
        double s = round_ms(start_sec + (double)idx * step);
        double e = round_ms(start_sec + (double)(idx + 1) * step);
        if (e < s + 0.01) e = round_ms(s + 0.01);
        wl_push(out, tokens->items[from + idx], s, e, speaker_id);
    }
}

static void synthesize_timed_words_from_text(const char *text, double start_sec, double end_sec,
                                             int speaker_id, word_list *out) {
    wl_clear(out);
    if (!text || !text[0]) return;
    str_list tokens;
    sl_init(&tokens);
    tokenize_words(text, &tokens);
    if (tokens.len == 0) {
        double s = round_ms(start_sec);
        double e = round_ms(end_sec > start_sec + 0.1 ? end_sec : start_sec + 0.1);
        wl_push(out, text, s, e, speaker_id);
    } else {
        synthesize_timed_words_append(&tokens, 0, tokens.len, start_sec, end_sec, speaker_id, out);
    }
    sl_free(&tokens);
}

/* Append tail[from..], never starting before the last word already in out ends. */
static void append_tail_words(const word_list *tail, size_t from, word_list *out) {
    double floor_sec = out->len > 0 ? out->items[out->len - 1].end : 0.0;
    for (size_t i = from; i < tail->len; i++) {
        const timed_word *w = &tail->items[i];
        double start = w->start > floor_sec ? w->start : floor_sec;
        double end = w->end > start + 0.01 ? w->end : round_ms(start + 0.01);
        wl_push(out, w->text, start, end, w->speaker_id);
        floor_sec = end;
    }
}

/* Classic suffix/prefix word-overlap merger: anchors the fast short-chunk tail onto
 * the high-accuracy long-context transcript while allowing edge words to be refined. */
static void merge_long_and_fast_tail(const word_list *long_words, const word_list *tail,
                                     double tail_start_sec, word_list *out) {
    wl_clear(out);

    str_list norm_long, norm_tail;
    sl_init(&norm_long);
    sl_init(&norm_tail);
    for (size_t i = 0; i < long_words->len; i++) {
        char *nw = normalize_word_alloc(long_words->items[i].text);
        sl_push(&norm_long, nw ? nw : "");
        free(nw);
    }
    for (size_t i = 0; i < tail->len; i++) {
        char *nw = normalize_word_alloc(tail->items[i].text);
        sl_push(&norm_tail, nw ? nw : "");
        free(nw);
    }

    size_t search_start = long_words->len > 16 ? long_words->len - 16 : 0;
    for (size_t i = 0; i < long_words->len; i++) {
        if (long_words->items[i].end >= tail_start_sec - 1.5) {
            search_start = i;
            break;
        }
    }

    /* 1. Longest contiguous overlap (>= 2 words) */
    bool found = false;
    size_t best_li = 0, best_ti = 0, best_len = 0;
    size_t ti_limit = norm_tail.len < 10 ? norm_tail.len : 10;

    for (size_t li = search_start; li < norm_long.len; li++) {
        for (size_t ti = 0; ti < ti_limit; ti++) {
            size_t k = 0;
            while (li + k < norm_long.len && ti + k < norm_tail.len) {
                const char *a = norm_long.items[li + k];
                const char *b = norm_tail.items[ti + k];
                if (!a[0] || !b[0] || strcmp(a, b) != 0) break;
                k++;
            }
            if (k >= 2 && (!found || k > best_len || (k == best_len && li > best_li))) {
                found = true;
                best_len = k;
                best_li = li;
                best_ti = ti;
            }
        }
    }

    if (found) {
        wl_clone_slice(long_words, 0, best_li + best_len, out);
        append_tail_words(tail, best_ti + best_len, out);
        sl_free(&norm_long);
        sl_free(&norm_tail);
        return;
    }

    /* 2. Single-word fallback within last 3 words of long_words */
    size_t tail3 = long_words->len > 3 ? long_words->len - 3 : 0;
    size_t single_start = search_start > tail3 ? search_start : tail3;
    size_t ti_limit6 = norm_tail.len < 6 ? norm_tail.len : 6;

    for (size_t li = long_words->len; li-- > single_start;) {
        if (!norm_long.items[li][0]) continue;
        for (size_t ti = 0; ti < ti_limit6; ti++) {
            if (strcmp(norm_long.items[li], norm_tail.items[ti]) == 0) {
                wl_clone_slice(long_words, 0, li + 1, out);
                append_tail_words(tail, ti + 1, out);
                sl_free(&norm_long);
                sl_free(&norm_tail);
                return;
            }
        }
    }

    /* 3. Timestamp-based fallback */
    for (size_t i = 0; i < long_words->len; i++) {
        if (long_words->items[i].end <= tail_start_sec + 0.15) {
            wl_push(out, long_words->items[i].text, long_words->items[i].start,
                    long_words->items[i].end, long_words->items[i].speaker_id);
        }
    }
    append_tail_words(tail, 0, out);

    sl_free(&norm_long);
    sl_free(&norm_tail);
}

/* ---------- Shared ASR context ---------- */

enum {
    QUALITY_NANO   = 0,
    QUALITY_HYBRID = 1,
    QUALITY_2B     = 2,
};

static const char *quality_mode_name(int qm) {
    if (qm == QUALITY_HYBRID) return "hybrid";
    if (qm == QUALITY_2B) return "2b";
    return "nano";
}

/* cohere_variant() returns "Transcribe 2 Nano" (nenc==24) or "Transcribe 2" (2B). */
static const char *normalize_cohere_variant(const cohere_ctx *ctx) {
    const char *raw = ctx ? cohere_variant(ctx) : NULL;
    if (!raw) return "nano";
    for (const char *p = raw; *p; p++) {
        if ((p[0] == 'n' || p[0] == 'N') &&
            (p[1] == 'a' || p[1] == 'A') &&
            (p[2] == 'n' || p[2] == 'N') &&
            (p[3] == 'o' || p[3] == 'O')) {
            return "nano";
        }
    }
    return "2b";
}

static bool dir_has_config_json(const char *dir) {
    if (!dir || !dir[0]) return false;
    size_t dlen = strlen(dir);
    if (dlen + sizeof("/config.json") > PATH_MAX) return false;
    char path[PATH_MAX];
    memcpy(path, dir, dlen);
    memcpy(path + dlen, "/config.json", sizeof("/config.json"));
    struct stat st;
    return stat(path, &st) == 0 && S_ISREG(st.st_mode);
}

typedef struct {
    cohere_ctx *ctx;
    bool has_timed;
    cohere_ctx *ctx_2b;
    bool has_timed_2b;
    char model_2b_dir[PATH_MAX];
    int has_2b_available;
    int is_2b_loaded;
    int load_2b_failed;
    int nano_only;
    int threads;
    pthread_mutex_t mu;
    const char *backend;
    const char *variant;
    const char *variant_2b;
    subdat_diarizer *diarizer;
    const char *diarization_backend;
    char auth_token[128];
    char web_root[PATH_MAX];
    char bind_host[64];
    int listen_port;
    int verbose;
} shared_asr;

static shared_asr g_asr;

static void shared_asr_cleanup(void) {
    subdat_diarizer_destroy(g_asr.diarizer);
    g_asr.diarizer = NULL;
    if (g_asr.ctx_2b && g_asr.ctx_2b != g_asr.ctx) {
        cohere_free(g_asr.ctx_2b);
    }
    g_asr.ctx_2b = NULL;
    if (g_asr.ctx) {
        cohere_free(g_asr.ctx);
        g_asr.ctx = NULL;
    }
}

static void asr_snapshot_models(bool *out_nano, bool *out_2b_avail, bool *out_2b_loaded) {
    pthread_mutex_lock(&g_asr.mu);
    bool has_nano = g_asr.variant && strcmp(g_asr.variant, "nano") == 0;
    bool avail = g_asr.has_2b_available != 0;
    bool loaded = g_asr.is_2b_loaded != 0;
    pthread_mutex_unlock(&g_asr.mu);
    if (out_nano) *out_nano = has_nano;
    if (out_2b_avail) *out_2b_avail = avail;
    if (out_2b_loaded) *out_2b_loaded = loaded;
}

static bool asr_can_use_2b(void) {
    pthread_mutex_lock(&g_asr.mu);
    bool ok = !g_asr.nano_only &&
              (g_asr.ctx_2b != NULL || (g_asr.has_2b_available && !g_asr.load_2b_failed));
    pthread_mutex_unlock(&g_asr.mu);
    return ok;
}

static bool asr_ensure_2b_loaded(bool is_preload) {
    pthread_mutex_lock(&g_asr.mu);
    if (g_asr.ctx_2b != NULL) {
        pthread_mutex_unlock(&g_asr.mu);
        return true;
    }
    if (g_asr.nano_only || !g_asr.has_2b_available || g_asr.load_2b_failed ||
        !g_asr.model_2b_dir[0]) {
        pthread_mutex_unlock(&g_asr.mu);
        return false;
    }

    fprintf(stderr, "[subdat-server] %s Cohere 2B model from %s...\n",
            is_preload ? "Preloading" : "Lazy-loading", g_asr.model_2b_dir);
    double t0 = now_ms();
    bool timed = true;
    cohere_ctx *ctx2b = cohere_load_timed(g_asr.model_2b_dir, g_asr.threads);
    if (!ctx2b) {
        fprintf(stderr,
                "[subdat-server] cohere_load_timed unavailable for 2B; falling back to cohere_load\n");
        ctx2b = cohere_load(g_asr.model_2b_dir, g_asr.threads);
        timed = false;
    }

    if (ctx2b) {
        g_asr.ctx_2b = ctx2b;
        g_asr.has_timed_2b = timed;
        g_asr.variant_2b = normalize_cohere_variant(ctx2b);
        g_asr.is_2b_loaded = 1;
        fprintf(stderr, "[subdat-server] Cohere 2B ready (%s / %s) in %.0f ms\n",
                g_asr.variant_2b, timed ? "timed" : "untimed", now_ms() - t0);
    } else {
        g_asr.load_2b_failed = 1;
        g_asr.has_2b_available = 0;
        g_asr.is_2b_loaded = 0;
        fprintf(stderr,
                "[subdat-server] ERROR: Failed to load Cohere 2B from %s; falling back to %s\n",
                g_asr.model_2b_dir, g_asr.variant ? g_asr.variant : "nano");
    }

    bool ok = g_asr.ctx_2b != NULL;
    pthread_mutex_unlock(&g_asr.mu);
    return ok;
}

static void format_health_json(strbuf *sb) {
    bool has_nano = false, avail_2b = false, loaded_2b = false;
    asr_snapshot_models(&has_nano, &avail_2b, &loaded_2b);
    sb_appendf(
        sb,
        "{\"ok\":true,\"backend\":\"cohere-asr.c\",\"platform\":\"other\",\"engine\":\"%s\","
        "\"model\":\"cohere-transcribe-2.0-%s\",\"wordTimestamps\":%s,\"diarization\":\"%s\","
        "\"qualityMode\":\"nano\","
        "\"models\":{\"nano\":%s,\"2bAvailable\":%s,\"2bLoaded\":%s},"
        "\"languages\":[\"auto\",\"ar\",\"de\",\"el\",\"en\",\"es\",\"fr\",\"it\",\"ja\",\"ko\",\"nl\",\"pl\",\"pt\",\"vi\",\"zh\"]}",
        g_asr.backend, g_asr.variant, g_asr.has_timed ? "true" : "false",
        g_asr.diarization_backend,
        has_nano ? "true" : "false",
        avail_2b ? "true" : "false",
        loaded_2b ? "true" : "false"
    );
}

/* ---------- Per-connection two-tier streaming session ---------- */

typedef struct {
    int fd;

    /* Configuration */
    char language[32];
    int clean;
    int script_filter;       /* Language-aware UTF-8 script/noise filter (default 1) */
    int diarization;         /* Per-session diarization toggle (default 1) */
    int quality_mode;        /* 0 = nano, 1 = hybrid, 2 = 2b */
    int studio_mode;         /* Long-chunk studio mode: zero partials, commit on pause/chunk (default 0) */
    double studio_chunk_sec; /* Studio chunk duration in seconds (default 10.0, clamped 5.0..30.0) */
    bool has_playhead;       /* Buffer mode (MSE preload): extension reports the video playback position */
    double playhead_sec;     /* ...which the buffered audio runs ahead of; drives adaptive studio chunks */
    int drm;                 /* DRM log redaction: never log recognized text when non-zero (default 0) */
    int step_ms;             /* Fast short-chunk tail cadence (default 300 ms) */
    int long_step_ms;       /* Long-context refinement cadence (default 1200 ms) */
    double tail_window_sec; /* Short-chunk window (default 3.5 s) */
    int silence_commit_ms;  /* Natural pause commit threshold (default 650 ms) */
    double slide_trigger_sec;
    double max_window_sec;  /* Hard window cap (default 22.0 s) */
    float silence_threshold;

    /* Timeline & media sync state */
    int64_t total_samples_received;
    double window_start_sec;
    bool has_media_time;
    double media_anchor_time;
    int64_t media_anchor_sample;
    double media_playback_rate;
    double last_long_ms;    /* cost of the latest live passes, see session_step_samples() */
    double last_fast_ms;
    bool media_paused;
    bool asr_muted;

    /* Adaptive noise-floor VAD (50-frame rolling 20th-percentile) */
    float rms_ring[VAD_RING_SIZE];
    size_t rms_count;
    size_t rms_idx;
    float hp_prev_x;
    float hp_prev_y;
    float smoothed_noise_floor;
    bool has_noise_floor;
    float last_effective_thresh;
    int consecutive_speech_frames;
    float pre_roll[4800];
    size_t pre_roll_len;

    /* Long-context audio buffer & counters */
    float *audio;
    size_t audio_len;
    size_t audio_cap;
    size_t trailing_silent;
    size_t samples_since_fast;
    size_t samples_since_long;

    /* Long-context LocalAgreement-2 & deduplication state */
    word_list prev_long_words;
    word_list last_long_words;
    size_t confirmed_word_count;
    char *committed_tail[COMMITTED_TAIL_MAX];
    size_t committed_tail_len;
    double committed_end_sec;

    /* Speaker diarization session */
    subdat_diarizer_session *diarizer_session;
    int last_speaker_id;
    int live_speaker_id;
    int pending_live_speaker_id;
    int pending_live_speaker_votes;
    size_t last_live_diar_samples;
    float diar_lookback_pcm[24000]; /* Up to 1.5 s trailing audio for cross-chunk context */
    size_t diar_lookback_len;
    double diar_lookback_end_sec;
    int diar_lookback_speaker_id;
    bool has_diar_lookback;

    char *last_emitted_sig;
    int utterance_id;
} ws_session;

static void session_clear_diar_lookback(ws_session *s) {
    s->diar_lookback_len = 0;
    s->diar_lookback_end_sec = 0.0;
    s->diar_lookback_speaker_id = -1;
    s->has_diar_lookback = false;
}

static void session_clear_committed_tail(ws_session *s) {
    for (size_t i = 0; i < s->committed_tail_len; i++) {
        free(s->committed_tail[i]);
        s->committed_tail[i] = NULL;
    }
    s->committed_tail_len = 0;
}

static void session_sync_live_speaker(ws_session *s) {
    s->live_speaker_id = s->last_speaker_id;
    s->pending_live_speaker_id = -1;
    s->pending_live_speaker_votes = 0;
    s->last_live_diar_samples = 0;
}

static void session_init(ws_session *s, int fd) {
    memset(s, 0, sizeof(*s));
    s->fd = fd;
    snprintf(s->language, sizeof(s->language), "auto");
    s->clean = 1;
    s->script_filter = 1;
    s->diarization = 1;
    s->quality_mode =
        (g_asr.variant && strcmp(g_asr.variant, "2b") == 0) ? QUALITY_2B : QUALITY_NANO;
    s->studio_mode = 0;
    s->studio_chunk_sec = 10.0;
    s->drm = 0;
    s->step_ms = 300;
    s->long_step_ms = 1200;
    s->tail_window_sec = 3.5;
    s->silence_commit_ms = 650;
    s->slide_trigger_sec = 16.0;
    s->max_window_sec = 22.0;
    s->silence_threshold = 0.008f;
    s->last_effective_thresh = s->silence_threshold;
    s->media_playback_rate = 1.0;

    s->audio_cap = SAMPLE_RATE * 24;
    s->audio = malloc(s->audio_cap * sizeof(float));
    if (!s->audio) s->audio_cap = 0;
    wl_init(&s->prev_long_words);
    wl_init(&s->last_long_words);
    if (g_asr.diarizer) {
        s->diarizer_session = subdat_diarizer_session_create(g_asr.diarizer, 0, 0.0f);
    }
    s->last_speaker_id = 0;
    session_sync_live_speaker(s);
    s->utterance_id = 1;
}

static void session_reset_window(ws_session *s, bool inc_id, bool reset_timeline, bool reset_speakers) {
    s->audio_len = 0;
    s->trailing_silent = 0;
    s->consecutive_speech_frames = 0;
    s->pre_roll_len = 0;
    s->samples_since_fast = 0;
    s->samples_since_long = 0;
    wl_clear(&s->prev_long_words);
    wl_clear(&s->last_long_words);
    s->confirmed_word_count = 0;
    free(s->last_emitted_sig);
    s->last_emitted_sig = NULL;
    if (inc_id) s->utterance_id++;
    if (reset_timeline) {
        s->total_samples_received = 0;
        s->window_start_sec = 0.0;
        s->has_media_time = false;
        s->media_anchor_time = 0.0;
        s->media_anchor_sample = 0;
        s->media_playback_rate = 1.0;
        s->media_paused = false;
        s->asr_muted = false;
        s->rms_count = 0;
        s->rms_idx = 0;
        s->hp_prev_x = 0.0f;
        s->hp_prev_y = 0.0f;
        s->smoothed_noise_floor = 0.0f;
        s->has_noise_floor = false;
        s->last_effective_thresh = s->silence_threshold;
        session_clear_committed_tail(s);
        session_clear_diar_lookback(s);
        if (reset_speakers) {
            subdat_diarizer_session_reset(s->diarizer_session);
            s->last_speaker_id = 0;
        }
    }
    session_sync_live_speaker(s);
}

static void session_free(ws_session *s) {
    free(s->audio);
    s->audio = NULL;
    wl_free(&s->prev_long_words);
    wl_free(&s->last_long_words);
    session_clear_committed_tail(s);
    subdat_diarizer_session_destroy(s->diarizer_session);
    s->diarizer_session = NULL;
    free(s->last_emitted_sig);
    s->last_emitted_sig = NULL;
}

static double session_sample_to_sec(const ws_session *s, int64_t sample_pos) {
    if (s->has_media_time) {
        double dt = (double)(sample_pos - s->media_anchor_sample) / (double)SAMPLE_RATE;
        double rate = s->media_paused ? 0.0 : s->media_playback_rate;
        double t = s->media_anchor_time + dt * rate;
        return t < 0.0 ? 0.0 : t;
    }
    return (double)sample_pos / (double)SAMPLE_RATE;
}

static int cmp_float_asc(const void *a, const void *b) {
    float fa = *(const float *)a;
    float fb = *(const float *)b;
    return (fa > fb) - (fa < fb);
}

static float session_update_vad_threshold(ws_session *s, float rms) {
    s->rms_ring[s->rms_idx] = rms;
    s->rms_idx = (s->rms_idx + 1) % VAD_RING_SIZE;
    if (s->rms_count < VAD_RING_SIZE) s->rms_count++;

    float noise_floor = 0.0f;
    if (s->rms_count >= 8) {
        float sorted[VAD_RING_SIZE];
        memcpy(sorted, s->rms_ring, s->rms_count * sizeof(float));
        qsort(sorted, s->rms_count, sizeof(float), cmp_float_asc);
        size_t p20_idx = (size_t)((float)(s->rms_count - 1) * 0.20f);
        if (p20_idx >= s->rms_count) p20_idx = s->rms_count - 1;
        float p20 = sorted[p20_idx];
        if (s->has_noise_floor) {
            float alpha = (p20 < s->smoothed_noise_floor) ? 0.35f : 0.15f;
            s->smoothed_noise_floor += alpha * (p20 - s->smoothed_noise_floor);
        } else {
            s->smoothed_noise_floor = p20;
            s->has_noise_floor = true;
        }
        noise_floor = s->smoothed_noise_floor;
    }

    float adaptive = noise_floor * 1.6f + 0.002f;
    if (adaptive > 0.025f) adaptive = 0.025f;
    return adaptive > s->silence_threshold ? adaptive : s->silence_threshold;
}

/* Studio chunk length to wait for. In buffer mode it is as long as the received audio runs
 * ahead of playback, minus a margin, clamped to 8..28 s: right after a seek the first chunk is
 * short, once well ahead chunks are long, and a machine that falls behind gets shorter chunks.
 * Without a playhead (lookahead) it is studio_chunk_sec. */
#define STUDIO_BUFFER_PAUSE_MS 2000
static double session_studio_target_sec(const ws_session *s) {
    if (!s->has_playhead) return s->studio_chunk_sec;
    double target = session_sample_to_sec(s, s->total_samples_received) - s->playhead_sec - 3.0;
    return target < 8.0 ? 8.0 : (target > 28.0 ? 28.0 : target);
}

static bool session_append_audio(ws_session *s, const float *samples, size_t count) {
    if (s->audio_len + count > MAX_AUDIO_SAMPLES) {
        count = MAX_AUDIO_SAMPLES > s->audio_len ? MAX_AUDIO_SAMPLES - s->audio_len : 0;
    }
    if (count == 0) return true;
    if (s->audio_len + count > s->audio_cap) {
        size_t new_cap = s->audio_cap ? s->audio_cap * 2 : SAMPLE_RATE * 24;
        while (new_cap < s->audio_len + count) new_cap *= 2;
        if (new_cap > MAX_AUDIO_SAMPLES) new_cap = MAX_AUDIO_SAMPLES;
        float *grown = realloc(s->audio, new_cap * sizeof(float));
        if (!grown) return false;
        s->audio = grown;
        s->audio_cap = new_cap;
    }
    memcpy(s->audio + s->audio_len, samples, count * sizeof(float));
    s->audio_len += count;
    return true;
}

static void session_remember_committed_tail(ws_session *s, const word_list *words) {
    str_list norms;
    sl_init(&norms);
    for (size_t i = 0; i < words->len; i++) {
        char *nw = normalize_word_alloc(words->items[i].text);
        if (nw && nw[0] != '\0') {
            sl_push(&norms, nw);
        }
        free(nw);
    }
    session_clear_committed_tail(s);
    size_t start = norms.len > COMMITTED_TAIL_MAX ? norms.len - COMMITTED_TAIL_MAX : 0;
    for (size_t i = start; i < norms.len; i++) {
        char *copy = strdup(norms.items[i]);
        if (copy) {
            s->committed_tail[s->committed_tail_len++] = copy;
        }
    }
    sl_free(&norms);
    s->committed_end_sec = words->len > 0 ? words->items[words->len - 1].end : 0.0;
}

/* Drops leading words that repeat the last committed ones because the end of their audio was heard
 * again. The middle of such an echo lies at the committed word's end; a word really said twice ("he sat
 * down, down on the ground") takes time. Same rule: server/mac/Sources/SubdatVad/CommittedOverlap.swift */
static void session_strip_committed_overlap_words(const ws_session *s, const word_list *in,
                                                  word_list *out) {
    if (s->committed_tail_len == 0 || in->len == 0) {
        wl_clone_slice(in, 0, in->len, out);
        return;
    }
    str_list norms;
    sl_init(&norms);
    for (size_t i = 0; i < in->len; i++) {
        char *nw = normalize_word_alloc(in->items[i].text);
        sl_push(&norms, nw ? nw : "");
        free(nw);
    }

    size_t max_ov = s->committed_tail_len < norms.len ? s->committed_tail_len : norms.len;
    size_t cut = 0;
    for (size_t k = max_ov; k >= 1; k--) {
        const timed_word *last = &in->items[k - 1];
        bool match = (last->start + last->end) / 2 <= s->committed_end_sec + ECHO_SLACK_SEC;
        size_t tail_off = s->committed_tail_len - k;
        for (size_t j = 0; match && j < k; j++) {
            if (strcmp(s->committed_tail[tail_off + j], norms.items[j]) != 0) {
                match = false;
                break;
            }
        }
        if (match) {
            cut = k;
            break;
        }
    }
    sl_free(&norms);
    wl_clone_slice(in, cut, in->len, out);
}

static size_t find_quietest_split(const float *samples, size_t count) {
    size_t search = (size_t)(2.5 * SAMPLE_RATE);
    if (search > count / 2) search = count / 2;
    size_t win = SAMPLE_RATE / 10; /* 100 ms */
    size_t start = count > search ? count - search : SAMPLE_RATE;
    if (start < SAMPLE_RATE && count > SAMPLE_RATE) start = SAMPLE_RATE;
    size_t end = count > win ? count - win : start;
    if (end < start) end = start;

    size_t best_pos = end;
    double best_energy = 1e30;
    for (size_t pos = start; pos <= end; pos += win / 2) {
        double energy = 0.0;
        for (size_t i = pos; i < pos + win && i < count; i++) {
            double v = samples[i];
            energy += v * v;
        }
        if (energy < best_energy) {
            best_energy = energy;
            best_pos = pos + win / 2;
        }
    }
    if (best_pos >= count) best_pos = count / 2;
    return best_pos;
}

static size_t choose_slide_commit_count(const word_list *words, size_t confirmed_count,
                                        double window_end_sec, double rate, bool unspaced) {
    if (words->len <= 1) return 0;
    size_t cap = confirmed_count < words->len - 1 ? confirmed_count : words->len - 1;
    if (cap > 0) {
        /* Chinese and Japanese words are only a character or a few, so look further back */
        size_t lookback = unspaced ? 30 : 10;
        size_t lower = cap > lookback ? cap - lookback : 0;
        for (size_t i = cap; i-- > lower;) {
            if (is_sentence_boundary(words->items[i].text)) {
                return i + 1;
            }
        }
        return cap;
    }
    /* Fallback when speaker never paused and agreement didn't lock: commit words older than 4 s */
    double cutoff_sec = window_end_sec - 4.0 * rate;
    size_t count = 0;
    while (count < words->len - 1 && words->items[count].end <= cutoff_sec) {
        count++;
    }
    return count;
}

static bool words_unspaced(const ws_session *s, const word_list *a, const word_list *b) {
    return strcmp(s->language, "zh") == 0 || strcmp(s->language, "ja") == 0 ||
           (strcmp(s->language, "auto") == 0 && words_mostly_cjk(a, b));
}

/* ---------- UTF-8 script & noise filter ---------- */

enum {
    SF_NONE        = 0u,
    SF_LATIN       = 1u << 0,
    SF_HIRAGANA    = 1u << 1,
    SF_KATAKANA    = 1u << 2,
    SF_CJK         = 1u << 3,
    SF_HANGUL      = 1u << 4,
    SF_ARABIC      = 1u << 5,
    SF_GREEK       = 1u << 6,
    SF_CYRILLIC    = 1u << 7,
    SF_HEBREW      = 1u << 8,
    SF_THAI        = 1u << 9,
    SF_DEVANAGARI  = 1u << 10,
    SF_DIGIT       = 1u << 11,
    SF_OTHER_ALNUM = 1u << 12,
};

typedef struct {
    bool filter_scripts;
    uint32_t allowed_letters;
    uint32_t disallowed_letters;
} script_policy;

typedef struct {
    size_t dropped_tokens;
    bool dropped_hypothesis;
} script_filter_stats;

static uint32_t classify_cp_script(uint32_t cp) {
    if (cp < 0x80) {
        if ((cp >= 'A' && cp <= 'Z') || (cp >= 'a' && cp <= 'z')) return SF_LATIN;
        if (cp >= '0' && cp <= '9') return SF_DIGIT;
        return SF_NONE;
    }
    if ((cp >= 0x00C0 && cp <= 0x024F && cp != 0x00D7 && cp != 0x00F7) ||
        (cp >= 0x1E00 && cp <= 0x1EFF) ||
        (cp >= 0xFF21 && cp <= 0xFF3A) || (cp >= 0xFF41 && cp <= 0xFF5A)) {
        return SF_LATIN;
    }
    if (cp >= 0xFF10 && cp <= 0xFF19) return SF_DIGIT;
    if (cp >= 0x3040 && cp <= 0x309F) return SF_HIRAGANA;
    if ((cp >= 0x30A0 && cp <= 0x30FF) || (cp >= 0x31F0 && cp <= 0x31FF) ||
        (cp >= 0xFF65 && cp <= 0xFF9F)) {
        return SF_KATAKANA;
    }
    if ((cp >= 0x4E00 && cp <= 0x9FFF) || (cp >= 0x3400 && cp <= 0x4DBF) ||
        (cp >= 0xF900 && cp <= 0xFAFF) || (cp >= 0x20000 && cp <= 0x2EBEF)) {
        return SF_CJK;
    }
    if ((cp >= 0xAC00 && cp <= 0xD7AF) || (cp >= 0x1100 && cp <= 0x11FF) ||
        (cp >= 0x3130 && cp <= 0x318F)) {
        return SF_HANGUL;
    }
    if ((cp >= 0x0600 && cp <= 0x06FF) || (cp >= 0x0750 && cp <= 0x077F) ||
        (cp >= 0x08A0 && cp <= 0x08FF) || (cp >= 0xFB50 && cp <= 0xFDFF) ||
        (cp >= 0xFE70 && cp <= 0xFEFF)) {
        return SF_ARABIC;
    }
    if ((cp >= 0x0370 && cp <= 0x03FF) || (cp >= 0x1F00 && cp <= 0x1FFF)) return SF_GREEK;
    if ((cp >= 0x0400 && cp <= 0x04FF) || (cp >= 0x0500 && cp <= 0x052F)) return SF_CYRILLIC;
    if (cp >= 0x0590 && cp <= 0x05FF) return SF_HEBREW;
    if (cp >= 0x0E00 && cp <= 0x0E7F) return SF_THAI;
    if (cp >= 0x0900 && cp <= 0x097F) return SF_DEVANAGARI;

    /* Exclude common non-letter Unicode blocks (punctuation, symbols, marks, emoji, U+FFFD). */
    if (cp <= 0x00BF || cp == 0x00D7 || cp == 0x00F7) return SF_NONE;
    if (cp >= 0x02B0 && cp <= 0x036F) return SF_NONE;
    if (cp >= 0x2000 && cp <= 0x2BFF) return SF_NONE;
    if (cp >= 0x3000 && cp <= 0x303F) return SF_NONE;
    if (cp >= 0xFE00 && cp <= 0xFE6F) return SF_NONE;
    if ((cp >= 0xFF00 && cp <= 0xFF0F) || (cp >= 0xFF1A && cp <= 0xFF20) ||
        (cp >= 0xFF3B && cp <= 0xFF40) || (cp >= 0xFF5B && cp <= 0xFF64) ||
        (cp >= 0xFFE0 && cp <= 0xFFFF)) {
        return SF_NONE;
    }
    if (cp >= 0x1F000 && cp <= 0x1FFFF) return SF_NONE;
    return SF_OTHER_ALNUM;
}

static script_policy get_script_policy(const ws_session *s) {
    script_policy pol = {false, 0u, 0u};
    if (!s->script_filter || strcmp(s->language, "auto") == 0) {
        return pol;
    }

    const uint32_t non_latin_common =
        SF_HEBREW | SF_THAI | SF_DEVANAGARI;

    if (strcmp(s->language, "en") == 0 || strcmp(s->language, "de") == 0 ||
        strcmp(s->language, "es") == 0 || strcmp(s->language, "fr") == 0 ||
        strcmp(s->language, "it") == 0 || strcmp(s->language, "nl") == 0 ||
        strcmp(s->language, "pl") == 0 || strcmp(s->language, "pt") == 0 ||
        strcmp(s->language, "vi") == 0) {
        pol.filter_scripts = true;
        pol.allowed_letters = SF_LATIN;
        pol.disallowed_letters = SF_HIRAGANA | SF_KATAKANA | SF_CJK | SF_HANGUL |
                                 SF_ARABIC | SF_GREEK | SF_CYRILLIC | non_latin_common;
    } else if (strcmp(s->language, "el") == 0) {
        pol.filter_scripts = true;
        pol.allowed_letters = SF_GREEK | SF_LATIN;
        pol.disallowed_letters = SF_HIRAGANA | SF_KATAKANA | SF_CJK | SF_HANGUL |
                                 SF_ARABIC | SF_CYRILLIC | non_latin_common;
    } else if (strcmp(s->language, "ar") == 0) {
        pol.filter_scripts = true;
        pol.allowed_letters = SF_ARABIC | SF_LATIN;
        pol.disallowed_letters = SF_HIRAGANA | SF_KATAKANA | SF_CJK | SF_HANGUL |
                                 SF_GREEK | SF_CYRILLIC | non_latin_common;
    } else if (strcmp(s->language, "ja") == 0) {
        pol.filter_scripts = true;
        pol.allowed_letters = SF_HIRAGANA | SF_KATAKANA | SF_CJK | SF_LATIN;
        pol.disallowed_letters = SF_HANGUL | SF_ARABIC | SF_GREEK | SF_CYRILLIC | non_latin_common;
    } else if (strcmp(s->language, "zh") == 0) {
        pol.filter_scripts = true;
        pol.allowed_letters = SF_CJK | SF_LATIN;
        pol.disallowed_letters = SF_HIRAGANA | SF_KATAKANA | SF_HANGUL |
                                 SF_ARABIC | SF_GREEK | SF_CYRILLIC | non_latin_common;
    } else if (strcmp(s->language, "ko") == 0) {
        pol.filter_scripts = true;
        pol.allowed_letters = SF_HANGUL | SF_LATIN;
        pol.disallowed_letters = SF_HIRAGANA | SF_KATAKANA | SF_ARABIC |
                                 SF_GREEK | SF_CYRILLIC | non_latin_common;
    }
    return pol;
}

static bool eval_token_script(const char *token, const script_policy *pol,
                              size_t *out_allowed, size_t *out_disallowed, size_t *out_alnum) {
    size_t allowed = 0;
    size_t disallowed = 0;
    size_t alnum = 0;
    const char *p = token;
    uint32_t cp = 0;
    while (utf8_next_cp(&p, &cp)) {
        uint32_t cls = classify_cp_script(cp);
        if (cls == SF_NONE) continue;
        alnum++;
        if (pol->filter_scripts) {
            if (cls & pol->allowed_letters) {
                allowed++;
            } else if (cls & pol->disallowed_letters) {
                disallowed++;
            }
        }
    }
    if (out_allowed) *out_allowed = allowed;
    if (out_disallowed) *out_disallowed = disallowed;
    if (out_alnum) *out_alnum = alnum;

    if (alnum == 0) return false;
    if (pol->filter_scripts && disallowed > 0 && disallowed >= allowed) return false;
    return true;
}

static void filter_words_by_script(const ws_session *s, word_list *words,
                                   script_filter_stats *stats) {
    if (stats) {
        stats->dropped_tokens = 0;
        stats->dropped_hypothesis = false;
    }
    if (!words || words->len == 0) return;

    script_policy pol = get_script_policy(s);
    size_t orig_len = words->len;
    size_t total_allowed = 0;
    size_t total_disallowed = 0;
    size_t kept_alnum = 0;
    size_t write_idx = 0;

    for (size_t i = 0; i < orig_len; i++) {
        size_t a = 0, d = 0, n = 0;
        bool keep = eval_token_script(words->items[i].text, &pol, &a, &d, &n);
        total_allowed += a;
        total_disallowed += d;
        if (keep) {
            kept_alnum += n;
            if (write_idx != i) {
                words->items[write_idx] = words->items[i];
            }
            write_idx++;
        } else {
            free(words->items[i].text);
            if (stats) stats->dropped_tokens++;
        }
    }
    words->len = write_idx;

    if ((pol.filter_scripts && total_disallowed > total_allowed) || kept_alnum == 0) {
        wl_clear(words);
        if (stats) {
            stats->dropped_tokens = orig_len;
            stats->dropped_hypothesis = true;
        }
    }
}

/* ---------- Word timestamp callback & long-context transcription ---------- */

typedef struct {
    word_list *words;
    double base_sec;
    double rate;
} word_collect_ctx;

static void on_cohere_word(const char *word, double start, double end, void *userdata) {
    word_collect_ctx *ctx = (word_collect_ctx *)userdata;
    if (!word || !word[0]) return;
    double s = round_ms(ctx->base_sec + start * ctx->rate);
    double e = round_ms(ctx->base_sec + end * ctx->rate);
    if (e < s + 0.01) e = round_ms(s + 0.01);
    wl_push(ctx->words, word, s, e, 0);
}

static void session_send_error(ws_session *s, const char *message) {
    strbuf msg;
    sb_init(&msg);
    sb_append(&msg, "{\"type\":\"error\",\"message\":");
    sb_append_json_str(&msg, message);
    sb_append_char(&msg, '}');
    if (!msg.oom && msg.data) {
        ws_send_text(s->fd, msg.data);
    }
    sb_free(&msg);
}

static void session_send_ready(ws_session *s) {
    bool has_nano = false, avail_2b = false, loaded_2b = false;
    asr_snapshot_models(&has_nano, &avail_2b, &loaded_2b);

    strbuf msg;
    sb_init(&msg);
    sb_appendf(
        &msg,
        "{\"type\":\"ready\",\"backend\":\"cohere-asr.c\",\"platform\":\"other\","
        "\"engine\":\"%s\",\"model\":\"cohere-transcribe-2.0-%s\",\"wordTimestamps\":%s,"
        "\"diarization\":\"%s\",\"qualityMode\":\"%s\","
        "\"models\":{\"nano\":%s,\"2bAvailable\":%s,\"2bLoaded\":%s}}",
        g_asr.backend, g_asr.variant, g_asr.has_timed ? "true" : "false",
        g_asr.diarization_backend, quality_mode_name(s->quality_mode),
        has_nano ? "true" : "false",
        avail_2b ? "true" : "false",
        loaded_2b ? "true" : "false"
    );
    if (!msg.oom && msg.data) {
        ws_send_text(s->fd, msg.data);
    }
    sb_free(&msg);
}

/* A decode that loops or hits the engine's 512-token limit yields nothing: decode the block again
 * as two halves, cut at the quietest point near the middle (cohere-metal does the same). */
static bool session_transcribe_long(ws_session *s, const float *samples, size_t count,
                                    double start_sec, bool use_2b, word_list *out_words,
                                    double *out_wall_ms, const char **out_model_tier);

static bool session_transcribe_halves(ws_session *s, const float *samples, size_t count,
                                      double start_sec, bool use_2b, word_list *out_words,
                                      double *out_wall_ms, const char **out_model_tier) {
    size_t mid = find_quietest_split(samples, count / 2 + (size_t)(1.25 * SAMPLE_RATE));
    double mid_sec = start_sec + ((double)mid / (double)SAMPLE_RATE) * s->media_playback_rate;
    double ms1 = 0.0, ms2 = 0.0;
    word_list second;
    wl_init(&second);
    bool ok = session_transcribe_long(s, samples, mid, start_sec, use_2b, out_words, &ms1,
                                      out_model_tier);
    ok = session_transcribe_long(s, samples + mid, count - mid, mid_sec, use_2b, &second, &ms2,
                                 out_model_tier) || ok;
    for (size_t i = 0; i < second.len; i++) {
        const timed_word *w = &second.items[i];
        wl_push(out_words, w->text, w->start, w->end, w->speaker_id);
    }
    wl_free(&second);
    if (out_wall_ms) *out_wall_ms += ms1 + ms2;
    return ok;
}

static bool session_transcribe_long(ws_session *s, const float *samples, size_t count,
                                    double start_sec, bool use_2b, word_list *out_words,
                                    double *out_wall_ms, const char **out_model_tier) {
    wl_clear(out_words);
    if (out_wall_ms) *out_wall_ms = 0.0;
    if (out_model_tier) *out_model_tier = g_asr.variant ? g_asr.variant : "nano";
    if (count < SAMPLE_RATE / 5) return true;

    if (use_2b) {
        asr_ensure_2b_loaded(false);
    }

    double rate = s->media_playback_rate;
    double duration = ((double)count / (double)SAMPLE_RATE) * rate;

    cohere_options opts;
    memset(&opts, 0, sizeof(opts));
    opts.language = s->language;
    opts.clean = s->clean;

    cohere_stats stats;
    memset(&stats, 0, sizeof(stats));

    word_collect_ctx wctx = {
        .words = out_words,
        .base_sec = start_sec,
        .rate = rate,
    };

    double t0 = now_ms();
    char *raw = NULL;

    pthread_mutex_lock(&g_asr.mu);
    cohere_ctx *active_ctx = g_asr.ctx;
    bool active_timed = g_asr.has_timed;
    const char *tier_label = g_asr.variant ? g_asr.variant : "nano";
    if (use_2b && g_asr.ctx_2b) {
        active_ctx = g_asr.ctx_2b;
        active_timed = g_asr.has_timed_2b;
        tier_label = g_asr.variant_2b ? g_asr.variant_2b : "2b";
    }
    if (active_timed) {
        opts.word = on_cohere_word;
        opts.userdata = &wctx;
        raw = cohere_transcribe(active_ctx, samples, count, &opts, &stats);
        if (!raw) {
            /* Fall back to untimed transcription if alignment failed on this segment */
            wl_clear(out_words);
            opts.word = NULL;
            opts.userdata = NULL;
            raw = cohere_transcribe(active_ctx, samples, count, &opts, &stats);
        }
    } else {
        raw = cohere_transcribe(active_ctx, samples, count, &opts, &stats);
    }
    pthread_mutex_unlock(&g_asr.mu);

    if (out_model_tier) *out_model_tier = tier_label;

    double wall_ms = now_ms() - t0;
    if (out_wall_ms) *out_wall_ms = wall_ms;

    char *trimmed = raw ? trim_whitespace(raw) : NULL;
    if (!raw || has_repetition_loop(trimmed)) {
        wl_clear(out_words);
        bool failed = !raw;
        free(raw);
        if (count >= 8 * SAMPLE_RATE) {
            return session_transcribe_halves(s, samples, count, start_sec, use_2b, out_words,
                                             out_wall_ms, out_model_tier);
        }
        if (failed) session_send_error(s, "cohere-asr.c inference failed");
        return !failed;
    }
    if (trimmed[0] == '\0') {
        wl_clear(out_words);
        free(raw);
        return true;
    }

    if (out_words->len == 0) {
        synthesize_timed_words_from_text(trimmed, start_sec, start_sec + duration,
                                         s->live_speaker_id, out_words);
    } else if (text_is_unspaced(s->language, trimmed)) {
        restore_untimed_text(out_words, trimmed, start_sec + duration);
    }

    free(raw);
    return true;
}

static void stamp_words_speaker(word_list *words, int speaker_id) {
    if (!words) return;
    for (size_t i = 0; i < words->len; i++) {
        words->items[i].speaker_id = speaker_id;
    }
}

/* Read-only debounced live speaker prediction on the active audio tail (no centroid mutation). */
static int session_update_live_speaker(ws_session *s) {
    if (!s->diarization || !s->diarizer_session || !s->audio || s->audio_len < LIVE_DIAR_MIN_SAMPLES) {
        return s->live_speaker_id;
    }
    if (s->last_live_diar_samples != 0 &&
        s->audio_len < s->last_live_diar_samples + LIVE_DIAR_STEP_SAMPLES) {
        return s->live_speaker_id;
    }
    s->last_live_diar_samples = s->audio_len;

    size_t tail_len =
        s->audio_len < LIVE_DIAR_TAIL_SAMPLES ? s->audio_len : LIVE_DIAR_TAIL_SAMPLES;
    const float *tail_ptr = s->audio + (s->audio_len - tail_len);

    float sim = 0.0f;
    int prev_spk = s->live_speaker_id;
    int predicted = subdat_diarizer_predict(s->diarizer_session, tail_ptr, tail_len,
                                            s->live_speaker_id, &sim);

    if (predicted == s->live_speaker_id) {
        s->pending_live_speaker_id = -1;
        s->pending_live_speaker_votes = 0;
    } else if (s->audio_len >= LIVE_DIAR_IMMED_MIN_SAMPLES && sim >= LIVE_DIAR_IMMED_SIM) {
        s->live_speaker_id = predicted;
        s->pending_live_speaker_id = -1;
        s->pending_live_speaker_votes = 0;
    } else if (s->pending_live_speaker_id == predicted) {
        s->pending_live_speaker_votes++;
        if (s->pending_live_speaker_votes >= 2) {
            s->live_speaker_id = predicted;
            s->pending_live_speaker_id = -1;
            s->pending_live_speaker_votes = 0;
        }
    } else {
        s->pending_live_speaker_id = predicted;
        s->pending_live_speaker_votes = 1;
    }

    if (g_asr.verbose && s->live_speaker_id != prev_spk) {
        fprintf(stderr,
                "[subdat-server] [live-diar] utt=%d spk=%d->%d sim=%.3f audio=%.2fs\n",
                s->utterance_id, prev_spk, s->live_speaker_id, (double)sim,
                (double)s->audio_len / (double)SAMPLE_RATE);
    }

    return s->live_speaker_id;
}

static void init_word_span(subdat_word_span *span, const timed_word *word,
                           double window_start_sec, double max_audio_sec, double rate,
                           int default_speaker_id) {
    double rel_start = (word->start - window_start_sec) / rate;
    double rel_end = (word->end - window_start_sec) / rate;
    if (rel_start < 0.0) rel_start = 0.0;
    if (rel_start > max_audio_sec) rel_start = max_audio_sec;
    if (rel_end < rel_start) rel_end = rel_start;
    if (rel_end > max_audio_sec) rel_end = max_audio_sec;

    span->start_sec = rel_start;
    span->end_sec = rel_end;
    span->flags = is_sentence_boundary(word->text) ? SUBDAT_WORD_FLAG_SENTENCE_END : 0;
    span->speaker_id = default_speaker_id;
}

static int preserved_earlier_speaker(const ws_session *s, const timed_word *word,
                                     size_t idx, int fallback) {
    if (s->last_long_words.len == 0) return fallback;
    char *norm = normalize_word_alloc(word->text);
    int result = fallback;
    bool matched = false;

    if (idx < s->last_long_words.len) {
        const timed_word *prev = &s->last_long_words.items[idx];
        char *pnorm = normalize_word_alloc(prev->text);
        if (norm && norm[0] != '\0' && pnorm && strcmp(norm, pnorm) == 0) {
            result = prev->speaker_id;
            matched = true;
        } else if (fabs(prev->start - word->start) <= 0.35) {
            result = prev->speaker_id;
            matched = true;
        }
        free(pnorm);
    }

    if (!matched) {
        double best_dist = 0.5;
        for (size_t j = 0; j < s->last_long_words.len; j++) {
            const timed_word *prev = &s->last_long_words.items[j];
            double dist = fabs(prev->start - word->start);
            if (dist <= best_dist) {
                if (!norm || norm[0] == '\0') {
                    best_dist = dist;
                    result = prev->speaker_id;
                } else {
                    char *pnorm = normalize_word_alloc(prev->text);
                    if (pnorm && strcmp(norm, pnorm) == 0) {
                        best_dist = dist;
                        result = prev->speaker_id;
                    }
                    free(pnorm);
                }
            }
        }
    }

    free(norm);
    return result;
}

/* Read-only live sub-turn speaker prediction for non-sliding long passes:
 * Runs subdat_diarizer_diarize_words(..., read_only=1) on at most the trailing 10.0 s window
 * without mutating confirmed speaker clusters, preserving earlier speaker IDs before the slice. */
static void session_predict_live_speakers(ws_session *s, word_list *words, const float *audio,
                                          size_t audio_len, double window_start_sec) {
    if (!words || words->len == 0) return;
    if (!s->diarization || !s->diarizer_session) {
        stamp_words_speaker(words, 0);
        return;
    }
    if (!audio || audio_len < LIVE_DIAR_MIN_SAMPLES) {
        stamp_words_speaker(words, s->live_speaker_id);
        return;
    }

    double rate = s->media_playback_rate > 0.0 ? s->media_playback_rate : 1.0;
    if (rate < 0.25) rate = 0.25;

    bool sliced = audio_len > LIVE_DIAR_MAX_WINDOW_SAMPLES;
    size_t tail_start = sliced ? (audio_len - LIVE_DIAR_MAX_WINDOW_SAMPLES) : 0;
    size_t tail_len = audio_len - tail_start;
    double tail_start_sec =
        window_start_sec + ((double)tail_start / (double)SAMPLE_RATE) * rate;
    double tail_audio_sec = (double)tail_len / (double)SAMPLE_RATE;

    subdat_word_span *spans = malloc(words->len * sizeof(*spans));
    size_t *tail_indices = malloc(words->len * sizeof(*tail_indices));
    if (!spans || !tail_indices) {
        free(spans);
        free(tail_indices);
        stamp_words_speaker(words, s->live_speaker_id);
        return;
    }

    size_t num_tail = 0;
    int prev_prefix_spk = s->last_speaker_id;
    for (size_t i = 0; i < words->len; i++) {
        if (sliced && words->items[i].end <= tail_start_sec) {
            int spk = preserved_earlier_speaker(s, &words->items[i], i, prev_prefix_spk);
            prev_prefix_spk = spk;
            words->items[i].speaker_id = spk;
        } else {
            init_word_span(&spans[num_tail], &words->items[i], tail_start_sec,
                           tail_audio_sec, rate, s->last_speaker_id);
            tail_indices[num_tail] = i;
            words->items[i].speaker_id = s->last_speaker_id;
            num_tail++;
        }
    }

    float sim = 0.0f;
    if (num_tail > 0) {
        int rc = subdat_diarizer_diarize_words(s->diarizer_session, audio + tail_start, tail_len,
                                               spans, num_tail, 1, &sim);
        if (rc == 0) {
            for (size_t k = 0; k < num_tail; k++) {
                words->items[tail_indices[k]].speaker_id = spans[k].speaker_id;
            }
        }
    }

    free(spans);
    free(tail_indices);

    int prev_spk = s->live_speaker_id;
    s->live_speaker_id = words->items[words->len - 1].speaker_id;
    s->pending_live_speaker_id = -1;
    s->pending_live_speaker_votes = 0;
    s->last_live_diar_samples = audio_len;
    if (g_asr.verbose && s->live_speaker_id != prev_spk) {
        fprintf(stderr,
                "[subdat-server] [live-diar] utt=%d spk=%d->%d sim=%.3f audio=%.2fs\n",
                s->utterance_id, prev_spk, s->live_speaker_id, (double)sim,
                (double)audio_len / (double)SAMPLE_RATE);
    }
}

/* Finalized-review-only speaker diarization:
 * Delegates timed words to subdat_diarizer_diarize_words(..., read_only=0) for hybrid
 * Pyannote Segmentation 3.0 + WeSpeaker clean-frame sub-turn clustering, stamps per-word
 * speaker_id, and updates s->last_speaker_id for subsequent live/fast words. */
static void session_assign_speakers(ws_session *s, word_list *words, const float *audio,
                                    size_t audio_len, double window_start_sec,
                                    float *out_sim, bool *out_has_sim) {
    if (out_sim) *out_sim = 0.0f;
    if (out_has_sim) *out_has_sim = false;
    if (!words || words->len == 0) return;
    if (!s->diarization || !s->diarizer_session) {
        stamp_words_speaker(words, 0);
        s->last_speaker_id = 0;
        return;
    }
    if (!audio || audio_len == 0) {
        stamp_words_speaker(words, s->last_speaker_id);
        return;
    }

    double rate = s->media_playback_rate > 0.0 ? s->media_playback_rate : 1.0;
    if (rate < 0.25) rate = 0.25;
    double audio_sec = (double)audio_len / (double)SAMPLE_RATE;

    subdat_word_span *spans = malloc(words->len * sizeof(*spans));
    if (!spans) {
        stamp_words_speaker(words, s->last_speaker_id);
        return;
    }

    for (size_t i = 0; i < words->len; i++) {
        init_word_span(&spans[i], &words->items[i], window_start_sec,
                       audio_sec, rate, s->last_speaker_id);
    }

    bool use_lookback = s->has_diar_lookback &&
                        s->diar_lookback_len > 0 &&
                        s->diar_lookback_speaker_id >= 0 &&
                        fabs(window_start_sec - s->diar_lookback_end_sec) <= 3.5;

    float sim = 0.0f;
    int rc = -1;
    if (use_lookback) {
        size_t ctx_len = s->diar_lookback_len;
        double ctx_sec = (double)ctx_len / (double)SAMPLE_RATE;
        float *combined = malloc((ctx_len + audio_len) * sizeof(float));
        if (combined) {
            memcpy(combined, s->diar_lookback_pcm, ctx_len * sizeof(float));
            memcpy(combined + ctx_len, audio, audio_len * sizeof(float));
            for (size_t i = 0; i < words->len; i++) {
                spans[i].start_sec += ctx_sec;
                spans[i].end_sec += ctx_sec;
            }
            rc = subdat_diarizer_diarize_words_with_context(
                s->diarizer_session, combined, ctx_len + audio_len,
                ctx_len, s->diar_lookback_speaker_id,
                spans, words->len, 0, &sim);
            free(combined);
        } else {
            rc = subdat_diarizer_diarize_words(s->diarizer_session, audio, audio_len,
                                               spans, words->len, 0, &sim);
        }
    } else {
        rc = subdat_diarizer_diarize_words(s->diarizer_session, audio, audio_len,
                                           spans, words->len, 0, &sim);
    }

    if (rc == 0) {
        for (size_t i = 0; i < words->len; i++) {
            words->items[i].speaker_id = spans[i].speaker_id;
        }
        s->last_speaker_id = words->items[words->len - 1].speaker_id;
        size_t keep = audio_len < 24000u ? audio_len : 24000u;
        if (keep > 0) {
            memcpy(s->diar_lookback_pcm, audio + (audio_len - keep), keep * sizeof(float));
            s->diar_lookback_len = keep;
            s->diar_lookback_end_sec = window_start_sec + audio_sec * rate;
            s->diar_lookback_speaker_id = s->last_speaker_id;
            s->has_diar_lookback = true;
        }
        session_sync_live_speaker(s);
        if (out_sim) *out_sim = sim;
        if (out_has_sim) *out_has_sim = true;
    } else {
        stamp_words_speaker(words, s->last_speaker_id);
    }

    free(spans);
}

/* ---------- Subtitle JSON emitter ---------- */

static void join_word_list(const word_list *wl, const char *sep, strbuf *out) {
    size_t sep_len = strlen(sep);
    for (size_t i = 0; i < wl->len; i++) {
        if (i > 0 && sep_len > 0) sb_append_n(out, sep, sep_len);
        sb_append(out, wl->items[i].text);
    }
}

static void session_log_verbose(const ws_session *s, const char *tag, const char *model_tier,
                                int spk, bool has_sim, float sim, double latency_ms,
                                double audio_sec, const script_filter_stats *sf,
                                const word_list *words) {
    if (!g_asr.verbose) return;

    char sf_buf[48];
    bool sf_active = s->script_filter && strcmp(s->language, "auto") != 0;
    if (!sf) {
        snprintf(sf_buf, sizeof(sf_buf), "%s", sf_active ? "ok" : "noise-only");
    } else if (sf->dropped_hypothesis) {
        snprintf(sf_buf, sizeof(sf_buf), "dropped_hyp(%zu)", sf->dropped_tokens);
    } else if (sf->dropped_tokens > 0) {
        snprintf(sf_buf, sizeof(sf_buf), "filtered(%zu)", sf->dropped_tokens);
    } else {
        snprintf(sf_buf, sizeof(sf_buf), "%s", sf_active ? "ok" : "noise-only");
    }

    char sim_buf[24];
    if (has_sim) {
        snprintf(sim_buf, sizeof(sim_buf), "%.3f", (double)sim);
    } else {
        snprintf(sim_buf, sizeof(sim_buf), "n/a");
    }

    strbuf preview;
    sb_init(&preview);
    if (s->drm) {
        sb_append(&preview, "[redacted:drm]");
    } else if (words && words->len > 0) {
        bool cjk = words_unspaced(s, words, NULL);
        join_word_list(words, cjk ? "" : " ", &preview);
        if (preview.len > 96) {
            size_t cut = 96;
            while (cut > 0 && ((unsigned char)preview.data[cut] & 0xC0) == 0x80) cut--;
            preview.len = cut;
            preview.data[cut] = '\0';
            sb_append(&preview, "...");
        }
    }

    fprintf(stderr,
            "[subdat-server] [%s] utt=%d model=%s lang=%s spk=%d sim=%s latency_ms=%.1f "
            "audio=%.2fs scriptFilter=%s text=\"%s\"\n",
            tag, s->utterance_id, model_tier ? model_tier : "nano", s->language, spk, sim_buf,
            latency_ms, audio_sec, sf_buf, preview.data ? preview.data : "");
    sb_free(&preview);
}

static void session_emit_subtitle(ws_session *s, const word_list *confirmed_words,
                                  const word_list *live_words, const char *tier,
                                  const char *model_tier, bool is_final,
                                  double latency_ms, double audio_sec) {
    const char *m_tier = (model_tier && model_tier[0]) ? model_tier : "nano";
    bool cjk = words_unspaced(s, confirmed_words, live_words);
    const char *sep = cjk ? "" : " ";

    strbuf confirmed_sb, live_sb, full_sb, sig_sb, msg;
    sb_init(&confirmed_sb);
    sb_init(&live_sb);
    sb_init(&full_sb);
    sb_init(&sig_sb);
    sb_init(&msg);

    if (confirmed_words) join_word_list(confirmed_words, sep, &confirmed_sb);
    if (live_words) join_word_list(live_words, sep, &live_sb);

    const char *confirmed_str = confirmed_sb.data ? confirmed_sb.data : "";
    const char *live_str = live_sb.data ? live_sb.data : "";

    if (confirmed_str[0] && live_str[0]) {
        sb_append(&full_sb, confirmed_str);
        if (sep[0]) sb_append(&full_sb, sep);
        sb_append(&full_sb, live_str);
    } else if (confirmed_str[0]) {
        sb_append(&full_sb, confirmed_str);
    } else if (live_str[0]) {
        sb_append(&full_sb, live_str);
    }

    if (confirmed_sb.oom || live_sb.oom || full_sb.oom || full_sb.len == 0) {
        goto cleanup;
    }

    bool include_words = is_final || strcmp(tier, "long") == 0;
    int top_speaker_id = s->live_speaker_id;
    if (live_words && live_words->len > 0) {
        top_speaker_id = live_words->items[live_words->len - 1].speaker_id;
    } else if (confirmed_words && confirmed_words->len > 0) {
        top_speaker_id = confirmed_words->items[confirmed_words->len - 1].speaker_id;
    }

    uint32_t spk_sig = 0;
    if (include_words) {
        const word_list *sig_parts[2] = {confirmed_words, live_words};
        for (int p = 0; p < 2; p++) {
            if (!sig_parts[p]) continue;
            for (size_t i = 0; i < sig_parts[p]->len; i++) {
                spk_sig = spk_sig * 31U + (uint32_t)(sig_parts[p]->items[i].speaker_id + 1);
            }
        }
    }

    sb_appendf(&sig_sb, "%d|%d|%s|%s|%d|%u|%s|%s", s->utterance_id, is_final ? 1 : 0, tier,
               m_tier, top_speaker_id, spk_sig, confirmed_str, live_str);
    if (sig_sb.oom || !sig_sb.data) goto cleanup;

    if (!is_final && s->last_emitted_sig && strcmp(s->last_emitted_sig, sig_sb.data) == 0) {
        goto cleanup;
    }

    free(s->last_emitted_sig);
    s->last_emitted_sig = strdup(sig_sb.data);

    double start_sec = s->window_start_sec;
    double end_sec = start_sec + audio_sec * s->media_playback_rate;
    if (confirmed_words && confirmed_words->len > 0) {
        start_sec = confirmed_words->items[0].start;
    } else if (live_words && live_words->len > 0) {
        start_sec = live_words->items[0].start;
    }
    if (live_words && live_words->len > 0) {
        end_sec = live_words->items[live_words->len - 1].end;
    } else if (confirmed_words && confirmed_words->len > 0) {
        end_sec = confirmed_words->items[confirmed_words->len - 1].end;
    }

    double r_start = round_ms(start_sec);
    double r_end = round_ms(end_sec > start_sec ? end_sec : start_sec);
    double r_latency = round(latency_ms * 10.0) / 10.0;
    double r_audio = round(audio_sec * 100.0) / 100.0;

    sb_appendf(&msg, "{\"type\":\"subtitle\",\"id\":%d,\"confirmedText\":", s->utterance_id);
    sb_append_json_str(&msg, confirmed_str);
    sb_append(&msg, ",\"liveText\":");
    sb_append_json_str(&msg, live_str);
    sb_append(&msg, ",\"text\":");
    sb_append_json_str(&msg, full_sb.data);
    sb_appendf(&msg,
               ",\"tier\":\"%s\",\"modelTier\":\"%s\",\"isFinal\":%s,\"startSec\":%.3f,"
               "\"endSec\":%.3f,\"speakerId\":%d,\"latencyMs\":%.1f,\"audioSec\":%.2f",
               tier, m_tier, is_final ? "true" : "false", r_start, r_end, top_speaker_id,
               r_latency, r_audio);

    if (include_words) {
        sb_append(&msg, ",\"words\":[");
        bool first = true;
        const word_list *parts[2] = {confirmed_words, live_words};
        for (int p = 0; p < 2; p++) {
            if (!parts[p]) continue;
            for (size_t i = 0; i < parts[p]->len; i++) {
                if (!first) sb_append_char(&msg, ',');
                first = false;
                const timed_word *w = &parts[p]->items[i];
                sb_append(&msg, "{\"text\":");
                sb_append_json_str(&msg, w->text + strspn(w->text, " "));
                sb_appendf(&msg, ",\"start\":%.3f,\"end\":%.3f,\"speakerId\":%d}",
                           round_ms(w->start), round_ms(w->end), w->speaker_id);
            }
        }
        sb_append_char(&msg, ']');
    }

    sb_append_char(&msg, '}');

    if (!msg.oom && msg.data) {
        ws_send_text(s->fd, msg.data);
    }

cleanup:
    sb_free(&confirmed_sb);
    sb_free(&live_sb);
    sb_free(&full_sb);
    sb_free(&sig_sb);
    sb_free(&msg);
}

/* ---------- Two-tier streaming passes ---------- */

static void session_run_long_pass(ws_session *s, bool force_slide) {
    double start_sec = s->window_start_sec;
    double rate = s->media_playback_rate;
    double audio_sec = (double)s->audio_len / (double)SAMPLE_RATE;
    double end_sec = start_sec + audio_sec * rate;

    word_list raw_words, words;
    wl_init(&raw_words);
    wl_init(&words);

    bool use_2b_live = (s->quality_mode == QUALITY_2B);
    const char *long_model_tier = g_asr.variant ? g_asr.variant : "nano";
    double wall_ms = 0.0;
    if (!session_transcribe_long(s, s->audio, s->audio_len, start_sec, use_2b_live,
                                 &raw_words, &wall_ms, &long_model_tier)) {
        wl_free(&raw_words);
        return;
    }
    s->last_long_ms = wall_ms;
    if (raw_words.len == 0) {
        wl_free(&raw_words);
        return;
    }

    script_filter_stats sf_stats;
    filter_words_by_script(s, &raw_words, &sf_stats);
    if (raw_words.len == 0) {
        if (sf_stats.dropped_hypothesis || sf_stats.dropped_tokens > 0) {
            session_log_verbose(s, "long", long_model_tier, s->live_speaker_id, false, 0.0f,
                                wall_ms, audio_sec, &sf_stats, NULL);
        }
        wl_free(&raw_words);
        return;
    }

    session_strip_committed_overlap_words(s, &raw_words, &words);
    wl_free(&raw_words);
    if (words.len == 0) {
        wl_free(&words);
        return;
    }

    /* LocalAgreement-2: lock prefix words matching previous long pass behind 1.0 s live margin */
    size_t lcp = longest_common_normalized_prefix(&s->prev_long_words, &words);
    double stable_horizon = end_sec - 1.0 * rate;
    size_t new_confirmed = 0;
    while (new_confirmed < lcp && words.items[new_confirmed].end <= stable_horizon) {
        new_confirmed++;
    }

    bool should_slide = force_slide || (audio_sec >= s->slide_trigger_sec && new_confirmed >= 4);
    if (should_slide) {
        size_t commit_count = choose_slide_commit_count(&words, new_confirmed, end_sec, rate, words_unspaced(s, &words, NULL));
        if (commit_count > 0 && commit_count < words.len && s->audio_len > 2 * SAMPLE_RATE) {
            word_list committed, remaining, empty;
            wl_init(&committed);
            wl_init(&remaining);
            wl_init(&empty);
            wl_clone_slice(&words, 0, commit_count, &committed);
            wl_clone_slice(&words, commit_count, words.len, &remaining);

            /* Compute audio buffer cut boundary right at the committed word's end timestamp */
            double cut_sec = committed.items[committed.len - 1].end;
            double cut_audio_sec = (cut_sec - start_sec) / rate;
            long long raw_cut = llround(cut_audio_sec * (double)SAMPLE_RATE);
            size_t min_cut = SAMPLE_RATE;
            size_t max_cut = s->audio_len - SAMPLE_RATE;
            size_t cut_offset;
            if (raw_cut < (long long)min_cut) {
                cut_offset = min_cut;
            } else if ((size_t)raw_cut > max_cut) {
                cut_offset = max_cut;
            } else {
                cut_offset = (size_t)raw_cut;
            }

            const char *commit_model_tier = long_model_tier;
            double commit_wall_ms = wall_ms;
            script_filter_stats commit_sf = sf_stats;

            /* Hybrid mode: refine finalized committed slice with 2B model (lazy-loaded). */
            if (s->quality_mode == QUALITY_HYBRID && asr_can_use_2b()) {
                word_list review_raw, review_deduped;
                wl_init(&review_raw);
                wl_init(&review_deduped);
                double review_ms = 0.0;
                const char *review_tier = long_model_tier;
                if (session_transcribe_long(s, s->audio, cut_offset, start_sec, true,
                                            &review_raw, &review_ms, &review_tier)) {
                    script_filter_stats review_sf;
                    filter_words_by_script(s, &review_raw, &review_sf);
                    session_strip_committed_overlap_words(s, &review_raw, &review_deduped);
                    if (review_deduped.len > 0) {
                        wl_clone_slice(&review_deduped, 0, review_deduped.len, &committed);
                        commit_wall_ms = review_ms;
                        commit_model_tier = review_tier;
                        commit_sf = review_sf;
                    } else if (review_sf.dropped_hypothesis || review_sf.dropped_tokens > 0) {
                        wl_clear(&committed);
                        commit_wall_ms = review_ms;
                        commit_model_tier = review_tier;
                        commit_sf = review_sf;
                    }
                }
                wl_free(&review_raw);
                wl_free(&review_deduped);
            }

            if (committed.len > 0) {
                /* Diarize ONLY the finalized committed prefix, then carry updated speaker to remainder. */
                float spk_sim = 0.0f;
                bool has_sim = false;
                session_assign_speakers(s, &committed, s->audio, s->audio_len, start_sec,
                                        &spk_sim, &has_sim);
                stamp_words_speaker(&remaining, s->last_speaker_id);

                double commit_span =
                    committed.items[committed.len - 1].end - committed.items[0].start;
                double commit_audio_sec = commit_span > 0.0 ? (commit_span / rate) : 0.1;

                session_emit_subtitle(s, &committed, &empty, "long", commit_model_tier, true,
                                      commit_wall_ms, commit_audio_sec);
                session_log_verbose(s, "final", commit_model_tier,
                                    committed.items[committed.len - 1].speaker_id,
                                    has_sim, spk_sim, commit_wall_ms, commit_audio_sec, &commit_sf,
                                    &committed);
                session_remember_committed_tail(s, &committed);
            } else {
                stamp_words_speaker(&remaining, s->last_speaker_id);
                if (commit_sf.dropped_hypothesis || commit_sf.dropped_tokens > 0) {
                    session_log_verbose(s, "final", commit_model_tier, s->last_speaker_id, false,
                                        0.0f, commit_wall_ms,
                                        (double)cut_offset / (double)SAMPLE_RATE, &commit_sf, NULL);
                }
            }

            size_t tail_len = s->audio_len - cut_offset;
            if (tail_len > 0) {
                memmove(s->audio, s->audio + cut_offset, tail_len * sizeof(float));
            }
            s->audio_len = tail_len;
            s->window_start_sec += ((double)cut_offset / (double)SAMPLE_RATE) * rate;
            s->utterance_id++;
            wl_clone_slice(&remaining, 0, remaining.len, &s->prev_long_words);
            wl_clone_slice(&remaining, 0, remaining.len, &s->last_long_words);
            s->confirmed_word_count = 0;
            free(s->last_emitted_sig);
            s->last_emitted_sig = NULL;
            session_sync_live_speaker(s);

            if (remaining.len > 0) {
                session_emit_subtitle(s, &empty, &remaining, "long", long_model_tier, false,
                                      wall_ms, (double)s->audio_len / (double)SAMPLE_RATE);
            }

            wl_free(&committed);
            wl_free(&remaining);
            wl_free(&words);
            return;
        } else if (force_slide) {
            /* Fallback quiet-cut commit if no interior word boundary was found */
            size_t split_idx = find_quietest_split(s->audio, s->audio_len);
            word_list head_raw, deduped, empty;
            wl_init(&head_raw);
            wl_init(&deduped);
            wl_init(&empty);
            double head_ms = 0.0;
            double head_audio_sec = (double)split_idx / (double)SAMPLE_RATE;
            bool use_2b_commit =
                (s->quality_mode == QUALITY_HYBRID || s->quality_mode == QUALITY_2B);
            const char *head_model_tier = g_asr.variant ? g_asr.variant : "nano";
            if (session_transcribe_long(s, s->audio, split_idx, start_sec, use_2b_commit,
                                        &head_raw, &head_ms, &head_model_tier)) {
                script_filter_stats head_sf;
                filter_words_by_script(s, &head_raw, &head_sf);
                session_strip_committed_overlap_words(s, &head_raw, &deduped);
                if (deduped.len > 0) {
                    float spk_sim = 0.0f;
                    bool has_sim = false;
                    session_assign_speakers(s, &deduped, s->audio, split_idx, start_sec,
                                            &spk_sim, &has_sim);
                    session_emit_subtitle(s, &deduped, &empty, "long", head_model_tier, true,
                                          head_ms, head_audio_sec);
                    session_log_verbose(s, "final", head_model_tier,
                                        deduped.items[deduped.len - 1].speaker_id,
                                        has_sim, spk_sim, head_ms, head_audio_sec, &head_sf,
                                        &deduped);
                    session_remember_committed_tail(s, &deduped);
                } else if (head_sf.dropped_hypothesis || head_sf.dropped_tokens > 0) {
                    session_log_verbose(s, "final", head_model_tier, s->last_speaker_id, false,
                                        0.0f, head_ms, head_audio_sec, &head_sf, NULL);
                }
            }
            wl_free(&head_raw);
            wl_free(&deduped);

            size_t tail_len = s->audio_len - split_idx;
            if (tail_len > 0) {
                memmove(s->audio, s->audio + split_idx, tail_len * sizeof(float));
            }
            s->audio_len = tail_len;
            s->window_start_sec += ((double)split_idx / (double)SAMPLE_RATE) * rate;
            s->utterance_id++;
            wl_clear(&s->prev_long_words);
            wl_clear(&s->last_long_words);
            s->confirmed_word_count = 0;
            free(s->last_emitted_sig);
            s->last_emitted_sig = NULL;
            session_sync_live_speaker(s);

            wl_free(&words);
            return;
        }
    }

    session_predict_live_speakers(s, &words, s->audio, s->audio_len, start_sec);

    size_t next_confirmed =
        s->confirmed_word_count > new_confirmed ? s->confirmed_word_count : new_confirmed;
    if (next_confirmed > words.len) next_confirmed = words.len;
    s->confirmed_word_count = next_confirmed;

    wl_clone_slice(&words, 0, words.len, &s->prev_long_words);
    wl_clone_slice(&words, 0, words.len, &s->last_long_words);

    word_list confirmed_slice, live_slice;
    wl_init(&confirmed_slice);
    wl_init(&live_slice);
    wl_clone_slice(&words, 0, s->confirmed_word_count, &confirmed_slice);
    wl_clone_slice(&words, s->confirmed_word_count, words.len, &live_slice);

    session_emit_subtitle(s, &confirmed_slice, &live_slice, "long", long_model_tier, false,
                          wall_ms, audio_sec);
    session_log_verbose(s, "long", long_model_tier, words.items[words.len - 1].speaker_id, false,
                        0.0f, wall_ms, audio_sec, &sf_stats, &words);

    wl_free(&confirmed_slice);
    wl_free(&live_slice);
    wl_free(&words);
}

static void session_run_fast_tail(ws_session *s) {
    double start_sec = s->window_start_sec;
    double rate = s->media_playback_rate;
    size_t tail_samples = (size_t)(s->tail_window_sec * SAMPLE_RATE);
    size_t short_threshold = (size_t)((s->tail_window_sec + 1.0) * SAMPLE_RATE);

    size_t tail_start_offset = 0;
    if (s->audio_len > short_threshold && s->last_long_words.len > 0) {
        tail_start_offset = s->audio_len > tail_samples ? s->audio_len - tail_samples : 0;
    }

    const float *slice = s->audio + tail_start_offset;
    size_t slice_len = s->audio_len - tail_start_offset;
    if (slice_len < SAMPLE_RATE / 5) return;

    double slice_start_sec = start_sec + ((double)tail_start_offset / (double)SAMPLE_RATE) * rate;
    double slice_audio_sec = (double)slice_len / (double)SAMPLE_RATE;
    double wall_ms = 0.0;
    const char *fast_model_tier = NULL;
    word_list tail;
    wl_init(&tail);
    if (!session_transcribe_long(s, slice, slice_len, slice_start_sec, s->quality_mode == QUALITY_2B,
                                 &tail, &wall_ms, &fast_model_tier) || tail.len == 0) {
        wl_free(&tail);
        return;
    }

    s->last_fast_ms = wall_ms;

    script_filter_stats sf_stats;
    filter_words_by_script(s, &tail, &sf_stats);
    if (tail.len == 0) {
        if (sf_stats.dropped_hypothesis || sf_stats.dropped_tokens > 0) {
            session_log_verbose(s, "fast", fast_model_tier, s->live_speaker_id, false, 0.0f,
                                wall_ms, slice_audio_sec, &sf_stats, NULL);
        }
        wl_free(&tail);
        return;
    }

    int spk = session_update_live_speaker(s);
    stamp_words_speaker(&tail, spk);

    if (tail_start_offset == 0 || s->last_long_words.len == 0) {
        word_list timed;
        wl_init(&timed);
        session_strip_committed_overlap_words(s, &tail, &timed);
        if (timed.len > 0) {
            word_list confirmed_slice, live_slice;
            wl_init(&confirmed_slice);
            wl_init(&live_slice);
            size_t lcp = longest_common_normalized_prefix(&s->last_long_words, &timed);
            size_t lock_count = s->confirmed_word_count < lcp ? s->confirmed_word_count : lcp;
            if (lock_count > timed.len) lock_count = timed.len;

            wl_clone_slice(&timed, 0, lock_count, &confirmed_slice);
            wl_clone_slice(&timed, lock_count, timed.len, &live_slice);
            session_emit_subtitle(s, &confirmed_slice, &live_slice, "fast", fast_model_tier, false,
                                  wall_ms, slice_audio_sec);
            session_log_verbose(s, "fast", fast_model_tier, spk, false, 0.0f,
                                wall_ms, slice_audio_sec, &sf_stats, &timed);

            wl_free(&confirmed_slice);
            wl_free(&live_slice);
        }
        wl_free(&timed);
    } else {
        word_list merged, confirmed_slice, live_slice;
        wl_init(&merged);
        wl_init(&confirmed_slice);
        wl_init(&live_slice);

        merge_long_and_fast_tail(&s->last_long_words, &tail, slice_start_sec, &merged);
        if (merged.len > 0) {
            size_t lock_count =
                s->confirmed_word_count < merged.len ? s->confirmed_word_count : merged.len;
            wl_clone_slice(&merged, 0, lock_count, &confirmed_slice);
            wl_clone_slice(&merged, lock_count, merged.len, &live_slice);
            stamp_words_speaker(&live_slice, spk);
            if (live_slice.len == 0 && confirmed_slice.len > 0) {
                confirmed_slice.items[confirmed_slice.len - 1].speaker_id = spk;
            }
            session_emit_subtitle(s, &confirmed_slice, &live_slice, "fast", fast_model_tier, false,
                                  wall_ms, slice_audio_sec);
            session_log_verbose(s, "fast", fast_model_tier, spk, false, 0.0f,
                                wall_ms, slice_audio_sec, &sf_stats, &merged);
        }

        wl_free(&merged);
        wl_free(&confirmed_slice);
        wl_free(&live_slice);
    }

    wl_free(&tail);
}

static size_t choose_studio_commit_count(const word_list *words, double start_sec,
                                         double end_sec, double rate, bool short_tail) {
    if (!words || words->len == 0) return 0;
    double min_cut_sec = start_sec + 1.0 * rate;
    double max_cut_sec = end_sec - 1.5 * rate;
    double pref_min_sec = end_sec - 3.0 * rate;
    if (pref_min_sec < min_cut_sec) pref_min_sec = min_cut_sec;
    if (max_cut_sec <= min_cut_sec) return 0;

    /* 1. Prefer a sentence boundary leaving 1.5..3.0 s of tail context */
    for (size_t i = words->len; i-- > 0;) {
        double w_end = words->items[i].end;
        if (w_end <= max_cut_sec && w_end >= pref_min_sec &&
            is_sentence_boundary(words->items[i].text)) {
            return i + 1;
        }
    }

    /* 1b. Else the latest sentence boundary leaving any tail >= 1.5 s: a mid-sentence cut
     * leaves a lone fragment that recognizes badly (e.g. "...un po' di" | "più" -> "Ciao!")
     * (short_tail: the fragment is continued by the next top-up, and a long tail would
     * still be uncommitted when playback reaches it) */
    for (size_t i = words->len; !short_tail && i-- > 0;) {
        double w_end = words->items[i].end;
        if (w_end <= max_cut_sec && w_end >= min_cut_sec && is_sentence_boundary(words->items[i].text)) {
            return i + 1;
        }
    }

    /* 2. Prefer a clause boundary or >= 0.20 s inter-word pause leaving 1.5..3.0 s tail */
    for (size_t i = words->len; i-- > 0;) {
        double w_end = words->items[i].end;
        if (w_end <= max_cut_sec && w_end >= pref_min_sec) {
            bool has_gap = (i + 1 < words->len) &&
                           ((words->items[i + 1].start - w_end) / rate >= 0.20);
            if (has_gap || is_clause_boundary(words->items[i].text)) {
                return i + 1;
            }
        }
    }

    /* 3. Fall back to latest clean word boundary leaving >= 1.5 s tail */
    for (size_t i = words->len; i-- > 0;) {
        double w_end = words->items[i].end;
        if (w_end <= max_cut_sec && w_end >= min_cut_sec) {
            return i + 1;
        }
    }

    return 0;
}

static void session_slide_studio_tail(ws_session *s, size_t cut_offset, double rate) {
    if (cut_offset > s->audio_len) cut_offset = s->audio_len;
    size_t tail_len = s->audio_len - cut_offset;
    if (tail_len > 0 && cut_offset > 0) {
        memmove(s->audio, s->audio + cut_offset, tail_len * sizeof(float));
    }
    s->audio_len = tail_len;
    if (s->trailing_silent > s->audio_len) {
        s->trailing_silent = s->audio_len;
    }
    s->window_start_sec += ((double)cut_offset / (double)SAMPLE_RATE) * rate;
    s->utterance_id++;
    s->samples_since_fast = 0;
    s->samples_since_long = 0;
    wl_clear(&s->prev_long_words);
    wl_clear(&s->last_long_words);
    s->confirmed_word_count = 0;
    free(s->last_emitted_sig);
    s->last_emitted_sig = NULL;
    session_sync_live_speaker(s);
}

/* short_tail: never leave more than ~3 s uncommitted (no fallback to an earlier sentence end). */
static void session_commit_studio_chunk(ws_session *s, bool short_tail) {
    double start_sec = s->window_start_sec;
    double rate = s->media_playback_rate > 0.0 ? s->media_playback_rate : 1.0;
    double audio_sec = (double)s->audio_len / (double)SAMPLE_RATE;
    double end_sec = start_sec + audio_sec * rate;
    bool use_2b = (s->quality_mode >= QUALITY_HYBRID) && asr_can_use_2b();

    word_list raw_words, words, empty;
    wl_init(&raw_words);
    wl_init(&words);
    wl_init(&empty);

    double wall_ms = 0.0;
    const char *model_tier = g_asr.variant ? g_asr.variant : "nano";
    if (!session_transcribe_long(s, s->audio, s->audio_len, start_sec, use_2b,
                                 &raw_words, &wall_ms, &model_tier)) {
        if (s->audio_len > 2 * SAMPLE_RATE) {
            size_t split_idx = find_quietest_split(s->audio, s->audio_len);
            session_slide_studio_tail(s, split_idx, rate);
        }
        wl_free(&raw_words);
        return;
    }

    if (raw_words.len == 0) {
        if (s->audio_len > 2 * SAMPLE_RATE) {
            size_t split_idx = find_quietest_split(s->audio, s->audio_len);
            session_slide_studio_tail(s, split_idx, rate);
        }
        wl_free(&raw_words);
        return;
    }

    script_filter_stats sf_stats;
    filter_words_by_script(s, &raw_words, &sf_stats);
    if (raw_words.len == 0) {
        if (sf_stats.dropped_hypothesis || sf_stats.dropped_tokens > 0) {
            session_log_verbose(s, "studio", model_tier, s->last_speaker_id, false, 0.0f,
                                wall_ms, audio_sec, &sf_stats, NULL);
        }
        if (s->audio_len > 2 * SAMPLE_RATE) {
            size_t split_idx = find_quietest_split(s->audio, s->audio_len);
            session_slide_studio_tail(s, split_idx, rate);
        }
        wl_free(&raw_words);
        return;
    }

    session_strip_committed_overlap_words(s, &raw_words, &words);
    wl_free(&raw_words);
    if (words.len == 0) {
        if (s->audio_len > 2 * SAMPLE_RATE) {
            size_t split_idx = find_quietest_split(s->audio, s->audio_len);
            session_slide_studio_tail(s, split_idx, rate);
        }
        wl_free(&words);
        return;
    }

    size_t commit_count = choose_studio_commit_count(&words, start_sec, end_sec, rate, short_tail);
    if (commit_count > 0 && s->audio_len > 2 * SAMPLE_RATE) {
        word_list committed;
        wl_init(&committed);
        wl_clone_slice(&words, 0, commit_count, &committed);

        if (committed.len > 0) {
            double cut_sec = committed.items[committed.len - 1].end;
            double cut_audio_sec = (cut_sec - start_sec) / rate;
            long long raw_cut = llround(cut_audio_sec * (double)SAMPLE_RATE);
            size_t min_cut = SAMPLE_RATE;
            size_t max_cut = s->audio_len - SAMPLE_RATE;
            size_t cut_offset;
            if (raw_cut < (long long)min_cut) {
                cut_offset = min_cut;
            } else if ((size_t)raw_cut > max_cut) {
                cut_offset = max_cut;
            } else {
                cut_offset = (size_t)raw_cut;
            }

            float spk_sim = 0.0f;
            bool has_sim = false;
            session_assign_speakers(s, &committed, s->audio, s->audio_len, start_sec,
                                    &spk_sim, &has_sim);

            double commit_span =
                committed.items[committed.len - 1].end - committed.items[0].start;
            double commit_audio_sec = commit_span > 0.0
                                          ? (commit_span / rate)
                                          : ((double)cut_offset / (double)SAMPLE_RATE);

            session_emit_subtitle(s, &committed, &empty, "studio", model_tier, true,
                                  wall_ms, commit_audio_sec);
            session_log_verbose(s, "studio", model_tier,
                                committed.items[committed.len - 1].speaker_id,
                                has_sim, spk_sim, wall_ms, commit_audio_sec, &sf_stats,
                                &committed);
            /* Cut at the committed words' end, so the tail shares no audio with them:
             * stripping its first words against them only deletes real repeats at the
             * sentence ends cuts prefer ("...for a change." / "Change is good" lost "Change"). */
            session_clear_committed_tail(s);

            session_slide_studio_tail(s, cut_offset, rate);

            wl_free(&committed);
            wl_free(&words);
            return;
        }
        wl_free(&committed);
    }

    /* Fallback quiet-cut commit if no clean word boundary was found in the tail window */
    if (s->audio_len > 2 * SAMPLE_RATE) {
        size_t split_idx = find_quietest_split(s->audio, s->audio_len);
        word_list head_raw, deduped;
        wl_init(&head_raw);
        wl_init(&deduped);
        double head_ms = 0.0;
        double head_audio_sec = (double)split_idx / (double)SAMPLE_RATE;
        const char *head_model_tier = g_asr.variant ? g_asr.variant : "nano";
        if (session_transcribe_long(s, s->audio, split_idx, start_sec, use_2b,
                                    &head_raw, &head_ms, &head_model_tier)) {
            script_filter_stats head_sf;
            filter_words_by_script(s, &head_raw, &head_sf);
            session_strip_committed_overlap_words(s, &head_raw, &deduped);
            if (deduped.len > 0) {
                float spk_sim = 0.0f;
                bool has_sim = false;
                session_assign_speakers(s, &deduped, s->audio, split_idx, start_sec,
                                        &spk_sim, &has_sim);
                session_emit_subtitle(s, &deduped, &empty, "studio", head_model_tier, true,
                                      head_ms, head_audio_sec);
                session_log_verbose(s, "studio", head_model_tier,
                                    deduped.items[deduped.len - 1].speaker_id,
                                    has_sim, spk_sim, head_ms, head_audio_sec, &head_sf,
                                    &deduped);
                session_remember_committed_tail(s, &deduped);
            } else if (head_sf.dropped_hypothesis || head_sf.dropped_tokens > 0) {
                session_log_verbose(s, "studio", head_model_tier, s->last_speaker_id, false,
                                    0.0f, head_ms, head_audio_sec, &head_sf, NULL);
            }
        }
        wl_free(&head_raw);
        wl_free(&deduped);

        session_slide_studio_tail(s, split_idx, rate);
    }

    wl_free(&words);
}

static void session_commit_pause(ws_session *s, bool trim_trailing_silence) {
    double start_sec = s->window_start_sec;
    size_t min_utt = (SAMPLE_RATE * 3) / 10;
    size_t slice_len = s->audio_len;

    if (trim_trailing_silence) {
        size_t keep_pad = (!s->studio_mode && s->last_effective_thresh > s->silence_threshold)
                              ? (SAMPLE_RATE / 2)
                              : (SAMPLE_RATE / 6);
        size_t trim = s->trailing_silent > keep_pad ? s->trailing_silent - keep_pad : 0;
        slice_len = s->audio_len > trim ? s->audio_len - trim : min_utt;
        if (slice_len < min_utt) slice_len = min_utt;
        if (slice_len > s->audio_len) slice_len = s->audio_len;
    }

    word_list raw_words, words, empty;
    wl_init(&raw_words);
    wl_init(&words);
    wl_init(&empty);

    double wall_ms = 0.0;
    double slice_audio_sec = (double)slice_len / (double)SAMPLE_RATE;
    bool use_2b_commit = (s->quality_mode >= QUALITY_HYBRID) && asr_can_use_2b();
    const char *commit_model_tier = g_asr.variant ? g_asr.variant : "nano";
    const char *emit_tier = s->studio_mode ? "studio" : "long";
    const char *log_tag = s->studio_mode ? "studio" : "final";
    if (session_transcribe_long(s, s->audio, slice_len, start_sec, use_2b_commit,
                                &raw_words, &wall_ms, &commit_model_tier)) {
        script_filter_stats sf_stats;
        filter_words_by_script(s, &raw_words, &sf_stats);
        session_strip_committed_overlap_words(s, &raw_words, &words);
        if (words.len > 0) {
            float spk_sim = 0.0f;
            bool has_sim = false;
            session_assign_speakers(s, &words, s->audio, slice_len, start_sec, &spk_sim, &has_sim);
            session_emit_subtitle(s, &words, &empty, emit_tier, commit_model_tier, true, wall_ms,
                                  slice_audio_sec);
            session_log_verbose(s, log_tag, commit_model_tier,
                                words.items[words.len - 1].speaker_id, has_sim, spk_sim, wall_ms,
                                slice_audio_sec, &sf_stats, &words);
        } else if (sf_stats.dropped_hypothesis || sf_stats.dropped_tokens > 0) {
            session_log_verbose(s, log_tag, commit_model_tier, s->last_speaker_id, false, 0.0f,
                                wall_ms, slice_audio_sec, &sf_stats, NULL);
        }
    }

    wl_free(&raw_words);
    wl_free(&words);
    session_reset_window(s, true, false, false);
    /* The whole window was committed, so the next one shares no audio with it:
     * stripping its first words against this tail only deletes real repeats. */
    session_clear_committed_tail(s);
}

/* ---------- WebSocket control & PCM16 handlers ---------- */

static void session_handle_text(ws_session *s, const char *text) {
    char type[64] = {0};
    if (!json_get_string(text, "type", type, sizeof(type))) return;

    if (strcmp(type, "config") == 0) {
        char val[64];
        double num = 0.0;
        bool flag = false;
        if (json_get_string(text, "language", val, sizeof(val))) {
            if (cohere_language_id(val) >= 0) {
                snprintf(s->language, sizeof(s->language), "%s", val);
            }
        }
        if (json_get_string(text, "mode", val, sizeof(val))) {
            s->clean = (strcmp(val, "verbatim") == 0) ? 0 : 1;
        }
        if (json_get_bool(text, "scriptFilter", &flag)) {
            s->script_filter = flag ? 1 : 0;
        }
        bool quality_changed = false;
        if (json_get_string(text, "qualityMode", val, sizeof(val))) {
            int next_qm = s->quality_mode;
            if (strcmp(val, "nano") == 0) {
                next_qm = QUALITY_NANO;
            } else if (strcmp(val, "hybrid") == 0) {
                next_qm = QUALITY_HYBRID;
            } else if (strcmp(val, "2b") == 0) {
                next_qm = QUALITY_2B;
            }
            if (next_qm != s->quality_mode) {
                s->quality_mode = next_qm;
                quality_changed = true;
                if (next_qm == QUALITY_HYBRID || next_qm == QUALITY_2B) {
                    asr_ensure_2b_loaded(false);
                }
                if (g_asr.verbose) {
                    bool loaded_2b = false;
                    asr_snapshot_models(NULL, NULL, &loaded_2b);
                    fprintf(stderr,
                            "[subdat-server] Quality mode switched to %s (2bLoaded=%s)\n",
                            quality_mode_name(s->quality_mode),
                            loaded_2b ? "true" : "false");
                }
            }
        }
        if (json_get_double(text, "stepMs", &num)) {
            int v = (int)num;
            if (v < 150) v = 150;
            if (v > 2000) v = 2000;
            s->step_ms = v;
        }
        if (json_get_double(text, "longStepMs", &num)) {
            int v = (int)num;
            if (v < 600) v = 600;
            if (v > 5000) v = 5000;
            s->long_step_ms = v;
        }
        if (json_get_double(text, "tailWindowSec", &num)) {
            if (num < 1.5) num = 1.5;
            if (num > 6.0) num = 6.0;
            s->tail_window_sec = num;
        }
        if (json_get_double(text, "silenceCommitMs", &num)) {
            int v = (int)num;
            if (v < 250) v = 250;
            if (v > 4000) v = 4000;
            s->silence_commit_ms = v;
        }
        if (json_get_double(text, "maxWindowSec", &num)) {
            if (num < 8.0) num = 8.0;
            if (num > 30.0) num = 30.0;
            s->max_window_sec = num;
            double slide = num - 4.0;
            s->slide_trigger_sec = slide > 6.0 ? slide : 6.0;
        }
        if (json_get_double(text, "studioChunkSec", &num)) {
            if (num < 5.0) num = 5.0;
            if (num > 30.0) num = 30.0;
            s->studio_chunk_sec = num;
        }
        if (json_get_bool(text, "studioMode", &flag)) {
            s->studio_mode = flag ? 1 : 0;
            if (g_asr.verbose) {
                fprintf(stderr, "[subdat-server] Studio mode %s (chunk=%.1fs)\n",
                        s->studio_mode ? "enabled" : "disabled", s->studio_chunk_sec);
            }
        }
        if (json_get_bool(text, "diarization", &flag)) {
            s->diarization = flag ? 1 : 0;
        }
        if (json_get_bool(text, "drm", &flag)) {
            s->drm = flag ? 1 : 0;
            if (g_asr.verbose) {
                fprintf(stderr, "[subdat-server] DRM log redaction %s\n",
                        s->drm ? "enabled" : "disabled");
            }
        }
        if (json_get_double(text, "silenceThreshold", &num)) {
            if (num < 0.001) num = 0.001;
            if (num > 0.1) num = 0.1;
            s->silence_threshold = (float)num;
        }
        if (quality_changed) {
            session_send_ready(s);
        }
    } else if (strcmp(type, "mediaSync") == 0 && json_get_double(text, "playheadSec", &s->playhead_sec)) {
        s->has_playhead = true; /* buffer mode: playback position only, no timeline change */
        /* The chunk target shrinks as playback nears the received audio, but between the
         * player's top-ups no audio arrives to re-check it: check on each playhead (~1 Hz). */
        if (s->studio_mode && !s->asr_muted &&
            s->audio_len >= (size_t)(session_studio_target_sec(s) * SAMPLE_RATE)) {
            session_commit_studio_chunk(s, false);
        }
    } else if (strcmp(type, "mediaSync") == 0) {
        double cur_time = 0.0;
        double rate = s->media_playback_rate;
        bool was_paused = s->media_paused;
        bool paused = was_paused;
        bool has_time = json_get_double(text, "currentTime", &cur_time) && isfinite(cur_time);
        if (cur_time < 0.0) cur_time = 0.0;
        if (json_get_double(text, "playbackRate", &rate)) {
            rate = rate < 0.25 ? 0.25 : (rate > 4.0 ? 4.0 : rate);
        }
        (void)json_get_bool(text, "paused", &paused);

        if (paused && !was_paused) {
            /* The viewer paused: finish the open sentence now (audio is ignored until resume). */
            if (!s->asr_muted && s->audio_len >= (SAMPLE_RATE * 3) / 10) {
                session_commit_pause(s, true);
            } else {
                session_reset_window(s, s->audio_len > 0, false, false);
            }
        }
        /* The video element's clock wobbles by a few hundred ms: following every message would
         * move the word times with it. Re-anchor only on a real jump. */
        bool reanchor = has_time &&
                        (!s->has_media_time || paused || was_paused ||
                         fabs(rate - s->media_playback_rate) > 0.01 ||
                         fabs(session_sample_to_sec(s, s->total_samples_received) - cur_time) > 0.6);
        s->media_paused = paused;
        s->media_playback_rate = rate;
        if (reanchor) {
            s->has_media_time = true;
            s->media_anchor_time = cur_time;
            s->media_anchor_sample = s->total_samples_received;
            if (s->audio_len > 0) {
                double aligned = cur_time - ((double)s->audio_len / (double)SAMPLE_RATE) * rate;
                s->window_start_sec = aligned > 0.0 ? aligned : 0.0;
            }
        }
    } else if (strcmp(type, "seek") == 0) {
        double cur_time = 0.0;
        bool had_audio = s->audio_len > 0;
        session_reset_window(s, had_audio, false, false);
        session_clear_committed_tail(s);
        session_clear_diar_lookback(s);
        s->rms_count = 0;
        s->rms_idx = 0;
        s->hp_prev_x = 0.0f;
        s->hp_prev_y = 0.0f;
        s->smoothed_noise_floor = 0.0f;
        s->has_noise_floor = false;
        s->last_effective_thresh = s->silence_threshold;
        s->consecutive_speech_frames = 0;
        s->pre_roll_len = 0;
        if (json_get_double(text, "currentTime", &cur_time) && cur_time >= 0.0) {
            s->has_media_time = true;
            s->media_anchor_time = cur_time;
            s->media_anchor_sample = s->total_samples_received;
            s->window_start_sec = cur_time;
        }
    } else if (strcmp(type, "muteAsr") == 0) {
        bool muted = false;
        if (json_get_bool(text, "muted", &muted)) {
            if (muted && !s->asr_muted) {
                session_reset_window(s, s->audio_len > 0, false, false);
                session_clear_committed_tail(s);
                session_clear_diar_lookback(s);
            } else if (!muted && s->asr_muted) {
                session_reset_window(s, false, false, false);
                session_clear_diar_lookback(s);
            }
            s->asr_muted = muted;
        }
    } else if (strcmp(type, "reset") == 0) {
        bool keep_speakers = false;
        (void)json_get_bool(text, "keepSpeakers", &keep_speakers);
        s->has_playhead = false;
        session_reset_window(s, s->audio_len > 0, true, !keep_speakers);
    } else if (strcmp(type, "flush") == 0) {
        bool keep_tail = false;
        if (json_get_bool(text, "keepTail", &keep_tail) && keep_tail) {
            /* Buffer mode, the player paused appending: commit up to a word boundary and keep
             * the last 1.5-3 s open, so the next contiguous top-up continues the window instead
             * of starting mid-word. A short window is simply kept. */
            if (!s->asr_muted && s->audio_len >= 4 * SAMPLE_RATE) {
                session_commit_studio_chunk(s, true);
            }
        } else if (!s->asr_muted && s->audio_len >= SAMPLE_RATE / 4) {
            session_commit_pause(s, false);
        } else {
            session_reset_window(s, false, false, false);
        }
        ws_send_text(s->fd, "{\"type\":\"flushed\"}");
    }
}

/* How long a silence must last to close the open block. Every cut costs words at its edges, so a
 * short block waits for a long pause; the longer it gets, the shorter the pause it accepts, so it
 * closes at a natural point before the window limit. Same rule as pauseCommitMs in AudioGate.swift. */
static int session_pause_commit_ms(const ws_session *s) {
    if (s->studio_mode) return s->has_playhead ? STUDIO_BUFFER_PAUSE_MS : s->silence_commit_ms;
    size_t spoken = s->audio_len > s->trailing_silent ? s->audio_len - s->trailing_silent : 0;
    int ms = spoken < 10 * SAMPLE_RATE ? 2000 : (spoken < 20 * SAMPLE_RATE ? 1200 : 0);
    return ms > s->silence_commit_ms ? ms : s->silence_commit_ms;
}

/* Samples between live passes: step_ms, or longer when a pass is slow (CPU only, a busy GPU), so
 * that passes never fill the time and subtitles do not fall ever further behind. */
static size_t session_step_samples(int step_ms, double min_ms) {
    double ms = step_ms > min_ms ? step_ms : min_ms;
    return (size_t)(ms * SAMPLE_RATE / 1000.0);
}

static void session_handle_pcm16(ws_session *s, const uint8_t *data, size_t len) {
    size_t count = len / 2;
    if (count == 0) return;

    int64_t frame_start_sample = s->total_samples_received;
    s->total_samples_received += (int64_t)count;

    if (s->asr_muted || s->media_paused) return;

    float *chunk = malloc(count * sizeof(float));
    if (!chunk) return;

    double sum_sq = 0.0;
    double hp_sum_sq = 0.0;
    const float rc = 1.0f / (2.0f * 3.14159265f * 300.0f);
    const float dt = 1.0f / (float)SAMPLE_RATE;
    const float hp_alpha = rc / (rc + dt);
    for (size_t i = 0; i < count; i++) {
        int16_t v = (int16_t)((uint16_t)data[i * 2] | ((uint16_t)data[i * 2 + 1] << 8));
        float f = (float)v / 32768.0f;
        chunk[i] = f;
        sum_sq += (double)f * (double)f;
        float y = hp_alpha * (s->hp_prev_y + f - s->hp_prev_x);
        s->hp_prev_x = f;
        s->hp_prev_y = y;
        hp_sum_sq += (double)y * (double)y;
    }
    float rms = (float)sqrt(sum_sq / (double)count);
    float vad_rms = (float)sqrt(hp_sum_sq / (double)count);

    float effective_thresh;
    bool is_silent;
    if (s->studio_mode) {
        effective_thresh = s->silence_threshold;
        is_silent = (rms < effective_thresh);
    } else {
        effective_thresh = session_update_vad_threshold(s, vad_rms);
        is_silent = (vad_rms < effective_thresh);
    }
    s->last_effective_thresh = effective_thresh;

    if (s->audio_len == 0 && is_silent) {
        s->consecutive_speech_frames = 0;
        if (!s->studio_mode) {
            const size_t cap = sizeof(s->pre_roll) / sizeof(s->pre_roll[0]);
            if (count >= cap) {
                memcpy(s->pre_roll, chunk + (count - cap), cap * sizeof(float));
                s->pre_roll_len = cap;
            } else {
                if (s->pre_roll_len + count > cap) {
                    size_t drop = s->pre_roll_len + count - cap;
                    memmove(s->pre_roll, s->pre_roll + drop, (s->pre_roll_len - drop) * sizeof(float));
                    s->pre_roll_len -= drop;
                }
                memcpy(s->pre_roll + s->pre_roll_len, chunk, count * sizeof(float));
                s->pre_roll_len += count;
            }
        }
        free(chunk);
        return;
    }

    if (s->audio_len == 0) {
        if (!s->studio_mode && s->pre_roll_len > 0) {
            int64_t start_sample = frame_start_sample - (int64_t)s->pre_roll_len;
            if (start_sample < 0) start_sample = 0;
            s->window_start_sec = session_sample_to_sec(s, start_sample);
            if (!session_append_audio(s, s->pre_roll, s->pre_roll_len)) {
                s->pre_roll_len = 0;
                free(chunk);
                return;
            }
            s->pre_roll_len = 0;
        } else {
            s->window_start_sec = session_sample_to_sec(s, frame_start_sample);
        }
    }

    if (!session_append_audio(s, chunk, count)) {
        free(chunk);
        return;
    }
    free(chunk);

    s->samples_since_fast += count;
    s->samples_since_long += count;

    if (is_silent) {
        s->consecutive_speech_frames = 0;
        s->trailing_silent += count;
    } else {
        s->consecutive_speech_frames++;
        if (s->studio_mode) {
            s->trailing_silent = 0;
        } else if (s->trailing_silent == 0 || vad_rms >= effective_thresh * 1.15f ||
                   s->consecutive_speech_frames >= 2) {
            s->trailing_silent = 0;
        }
    }

    size_t commit_samples = (size_t)((session_pause_commit_ms(s) * (long long)SAMPLE_RATE) / 1000LL);
    size_t min_utt = (SAMPLE_RATE * (s->studio_mode ? 4 : 3)) / 10; /* as in AudioGate.swift */
    size_t slide_trigger = (size_t)(s->slide_trigger_sec * SAMPLE_RATE);
    size_t max_win = (size_t)(s->max_window_sec * SAMPLE_RATE);
    size_t long_step = session_step_samples(s->long_step_ms, 4.0 * s->last_long_ms);
    size_t fast_step = session_step_samples(s->step_ms, 3.0 * s->last_fast_ms);

    /* 1. Natural pause commit -> full long-context pass with word timestamps */
    if (s->trailing_silent >= commit_samples && s->audio_len >= min_utt) {
        session_commit_pause(s, true);
        return;
    }

    /* Studio mode: zero partials and zero fast-tail; commit cleanly in long chunks */
    if (s->studio_mode) {
        size_t studio_chunk_samples = (size_t)(session_studio_target_sec(s) * SAMPLE_RATE);
        if (s->audio_len >= studio_chunk_samples) {
            session_commit_studio_chunk(s, false);
        }
        return;
    }

    /* 2. Long continuous speech -> slide window cleanly on word boundaries */
    if (s->audio_len >= max_win ||
        (s->audio_len >= slide_trigger && s->samples_since_long >= long_step)) {
        bool force = s->audio_len >= max_win;
        session_run_long_pass(s, force);
        if (force && s->audio_len >= max_win) {
            /* Nothing usable in the window (music, filtered or failed pass): drop it at a quiet
             * point, or it would grow until MAX_AUDIO_SAMPLES and lose new audio. */
            session_slide_studio_tail(s, find_quietest_split(s->audio, s->audio_len),
                                      s->media_playback_rate);
        }
        s->samples_since_long = 0;
        s->samples_since_fast = 0;
        return;
    }

    /* 3. Periodic high-accuracy long-context refinement pass */
    if (!is_silent && s->samples_since_long >= long_step &&
        s->audio_len >= (SAMPLE_RATE * 8) / 10) {
        session_run_long_pass(s, false);
        s->samples_since_long = 0;
        s->samples_since_fast = 0;
        return;
    }

    /* 4. Fast short-chunk tail pass for instant edge words */
    if (!is_silent && s->samples_since_fast >= fast_step && s->audio_len >= min_utt) {
        session_run_fast_tail(s);
        s->samples_since_fast = 0;
    }
}

/* ---------- HTTP + WebSocket client handler thread ---------- */

static const char *find_header_value(const char *headers, const char *name, char *out, size_t out_sz) {
    size_t name_len = strlen(name);
    const char *p = headers;
    while (*p) {
        const char *eol = strstr(p, "\r\n");
        size_t line_len = eol ? (size_t)(eol - p) : strlen(p);
        if (line_len > name_len + 1 && strncasecmp(p, name, name_len) == 0 && p[name_len] == ':') {
            const char *v = p + name_len + 1;
            while (v < p + line_len && (*v == ' ' || *v == '\t')) v++;
            size_t vlen = (size_t)((p + line_len) - v);
            while (vlen > 0 && (v[vlen - 1] == ' ' || v[vlen - 1] == '\t')) vlen--;
            if (vlen >= out_sz) vlen = out_sz - 1;
            memcpy(out, v, vlen);
            out[vlen] = '\0';
            return out;
        }
        if (!eol) break;
        p = eol + 2;
    }
    return NULL;
}

static bool is_allowed_ws_origin(const char *origin) {
    if (strncmp(origin, "chrome-extension://", 19) == 0) return true;
    if (!g_asr.web_root[0]) return false;
    char allowed[128];
    snprintf(allowed, sizeof(allowed), "http://127.0.0.1:%d", g_asr.listen_port);
    if (strcmp(origin, allowed) == 0) return true;
    snprintf(allowed, sizeof(allowed), "http://localhost:%d", g_asr.listen_port);
    if (strcmp(origin, allowed) == 0) return true;
    if (g_asr.bind_host[0]) {
        snprintf(allowed, sizeof(allowed), "http://%s:%d", g_asr.bind_host, g_asr.listen_port);
        if (strcmp(origin, allowed) == 0) return true;
    }
    return false;
}

static const char *mime_type_for_path(const char *p) {
    const char *dot = strrchr(p, '.');
    if (!dot) return "application/octet-stream";
    if (strcasecmp(dot, ".html") == 0 || strcasecmp(dot, ".htm") == 0) return "text/html; charset=utf-8";
    if (strcasecmp(dot, ".js") == 0 || strcasecmp(dot, ".mjs") == 0) return "text/javascript; charset=utf-8";
    if (strcasecmp(dot, ".css") == 0) return "text/css; charset=utf-8";
    if (strcasecmp(dot, ".json") == 0) return "application/json; charset=utf-8";
    if (strcasecmp(dot, ".png") == 0) return "image/png";
    if (strcasecmp(dot, ".svg") == 0) return "image/svg+xml";
    if (strcasecmp(dot, ".ico") == 0) return "image/x-icon";
    if (strcasecmp(dot, ".wasm") == 0) return "application/wasm";
    return "application/octet-stream";
}

static bool serve_static_file(int fd, const char *req_path) {
    if (!g_asr.web_root[0] || !req_path || req_path[0] != '/') return false;
    const char *rel = req_path + 1;
    if (!rel[0] || strstr(rel, "..") != NULL) return false;
    char joined[PATH_MAX];
    int jn = snprintf(joined, sizeof(joined), "%s/%s", g_asr.web_root, rel);
    if (jn <= 0 || (size_t)jn >= sizeof(joined)) return false;
    char resolved[PATH_MAX];
    if (!realpath(joined, resolved)) return false;
    size_t rlen = strlen(g_asr.web_root);
    if (strncmp(resolved, g_asr.web_root, rlen) != 0 || resolved[rlen] != '/') return false;
    struct stat st;
    if (stat(resolved, &st) != 0 || !S_ISREG(st.st_mode)) return false;
    FILE *fp = fopen(resolved, "rb");
    if (!fp) return false;
    size_t fsize = (size_t)st.st_size;
    uint8_t *buf = fsize > 0 ? malloc(fsize) : NULL;
    if (fsize > 0 && (!buf || fread(buf, 1, fsize, fp) != fsize)) {
        free(buf);
        fclose(fp);
        return false;
    }
    fclose(fp);
    char hdr[512];
    int hlen = snprintf(
        hdr, sizeof(hdr),
        "HTTP/1.1 200 OK\r\n"
        "Content-Type: %s\r\n"
        "Content-Length: %zu\r\n"
        "Cache-Control: no-cache\r\n"
        "Connection: close\r\n\r\n",
        mime_type_for_path(resolved), fsize
    );
    write_all(fd, hdr, (size_t)hlen);
    if (fsize > 0) write_all(fd, buf, fsize);
    free(buf);
    return true;
}

static void *client_thread(void *arg) {
    int fd = *(int *)arg;
    free(arg);

    uint8_t req_buf[16384];
    size_t req_len = 0;
    const char *hdr_end = NULL;

    while (req_len < sizeof(req_buf) - 1) {
        ssize_t n = recv(fd, req_buf + req_len, sizeof(req_buf) - 1 - req_len, 0);
        if (n <= 0) {
            close(fd);
            return NULL;
        }
        req_len += (size_t)n;
        req_buf[req_len] = '\0';
        hdr_end = strstr((const char *)req_buf, "\r\n\r\n");
        if (hdr_end) break;
    }

    if (!hdr_end) {
        close(fd);
        return NULL;
    }

    char method[16] = {0};
    char path[256] = {0};
    if (sscanf((const char *)req_buf, "%15s %255s", method, path) != 2) {
        close(fd);
        return NULL;
    }

    if (strcmp(method, "OPTIONS") == 0) {
        const char *resp = "HTTP/1.1 204 No Content\r\nConnection: close\r\n\r\n";
        write_all(fd, resp, strlen(resp));
        close(fd);
        return NULL;
    }

    char upgrade[64] = {0};
    char ws_key[128] = {0};
    if (find_header_value((const char *)req_buf, "Upgrade", upgrade, sizeof(upgrade)) &&
        strcasecmp(upgrade, "websocket") == 0 &&
        find_header_value((const char *)req_buf, "Sec-WebSocket-Key", ws_key, sizeof(ws_key))) {

        char origin[256] = {0};
        bool bad_origin = find_header_value((const char *)req_buf, "Origin", origin, sizeof(origin)) &&
                          !is_allowed_ws_origin(origin);
        bool bad_token = false;
        if (g_asr.auth_token[0] != '\0') {
            const char *q = strchr(path, '?');
            const char *tok = NULL;
            while (q && *(q + 1)) {
                const char *p = q + 1;
                if (strncmp(p, "token=", 6) == 0) {
                    tok = p + 6;
                    break;
                }
                q = strchr(p, '&');
            }
            size_t tlen = tok ? strcspn(tok, "&") : 0;
            size_t elen = strlen(g_asr.auth_token);
            if (!tok || tlen != elen) {
                bad_token = true;
            } else {
                unsigned char diff = 0;
                for (size_t i = 0; i < elen; i++) diff |= (unsigned char)(tok[i] ^ g_asr.auth_token[i]);
                bad_token = (diff != 0);
            }
        }
        if (bad_origin || bad_token) {
            const char *fb = "HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\nConnection: close\r\n\r\n";
            write_all(fd, fb, strlen(fb));
            close(fd);
            return NULL;
        }

        char accept_src[256];
        snprintf(accept_src, sizeof(accept_src), "%s258EAFA5-E914-47DA-95CA-C5AB0DC85B11", ws_key);
        uint8_t sha[20];
        sha1_digest((const uint8_t *)accept_src, strlen(accept_src), sha);
        char accept_b64[64];
        base64_encode(sha, 20, accept_b64);

        char resp[512];
        int rlen = snprintf(
            resp, sizeof(resp),
            "HTTP/1.1 101 Switching Protocols\r\n"
            "Upgrade: websocket\r\n"
            "Connection: Upgrade\r\n"
            "Sec-WebSocket-Accept: %s\r\n\r\n",
            accept_b64
        );
        if (!write_all(fd, resp, (size_t)rlen)) {
            close(fd);
            return NULL;
        }

        fprintf(stderr, "[subdat-server] Client connected\n");

        ws_session session;
        session_init(&session, fd);
        session_send_ready(&session);

        size_t consumed = (size_t)((const uint8_t *)(hdr_end + 4) - req_buf);
        sock_reader reader = {
            .fd = fd,
            .buf = req_buf,
            .cap = sizeof(req_buf),
            .pos = consumed,
            .len = req_len,
        };

        uint8_t frag_opcode = 0;
        uint8_t *frag_buf = NULL;
        size_t frag_len = 0;

        for (;;) {
            uint8_t h[2];
            if (!reader_pull(&reader, h, 2)) break;

            bool fin = (h[0] & 0x80) != 0;
            uint8_t opcode = h[0] & 0x0F;
            bool masked = (h[1] & 0x80) != 0;
            uint64_t plen = h[1] & 0x7F;

            if (plen == 126) {
                uint8_t ext[2];
                if (!reader_pull(&reader, ext, 2)) break;
                plen = ((uint64_t)ext[0] << 8) | ext[1];
            } else if (plen == 127) {
                uint8_t ext[8];
                if (!reader_pull(&reader, ext, 8)) break;
                plen = 0;
                for (int i = 0; i < 8; i++) plen = (plen << 8) | ext[i];
            }

            if (plen > MAX_WS_FRAME) break;

            uint8_t mask_key[4] = {0};
            if (masked && !reader_pull(&reader, mask_key, 4)) break;

            uint8_t *payload = malloc((size_t)plen + 1);
            if (!payload) break;
            if (plen > 0 && !reader_pull(&reader, payload, (size_t)plen)) {
                free(payload);
                break;
            }
            if (masked) {
                for (size_t i = 0; i < (size_t)plen; i++) {
                    payload[i] ^= mask_key[i & 3];
                }
            }
            payload[plen] = '\0';

            if (opcode == 0x8) {
                free(payload);
                break;
            } else if (opcode == 0x9) {
                ws_send_frame(fd, 0xA, payload, (size_t)plen);
            } else if (opcode == 0x1 || opcode == 0x2) {
                if (fin) {
                    if (opcode == 0x1) session_handle_text(&session, (const char *)payload);
                    else session_handle_pcm16(&session, payload, (size_t)plen);
                } else {
                    free(frag_buf);
                    frag_opcode = opcode;
                    frag_len = (size_t)plen;
                    frag_buf = malloc(frag_len + 1);
                    if (frag_buf) {
                        memcpy(frag_buf, payload, frag_len + 1);
                    }
                }
            } else if (opcode == 0x0 && frag_buf) {
                uint8_t *grown = realloc(frag_buf, frag_len + (size_t)plen + 1);
                if (grown) {
                    frag_buf = grown;
                    memcpy(frag_buf + frag_len, payload, (size_t)plen);
                    frag_len += (size_t)plen;
                    frag_buf[frag_len] = '\0';
                    if (fin) {
                        if (frag_opcode == 0x1) session_handle_text(&session, (const char *)frag_buf);
                        else session_handle_pcm16(&session, frag_buf, frag_len);
                        free(frag_buf);
                        frag_buf = NULL;
                        frag_len = 0;
                        frag_opcode = 0;
                    }
                }
            }

            free(payload);
        }

        free(frag_buf);
        session_free(&session);
        fprintf(stderr, "[subdat-server] Client disconnected\n");
        close(fd);
        return NULL;
    }

    char clean_path[256];
    snprintf(clean_path, sizeof(clean_path), "%s", path);
    char *qmark = strchr(clean_path, '?');
    if (qmark) *qmark = '\0';

    if (strcmp(method, "GET") == 0 && (strcmp(clean_path, "/health") == 0 || (!g_asr.web_root[0] && strcmp(clean_path, "/") == 0))) {
        strbuf health_sb;
        sb_init(&health_sb);
        format_health_json(&health_sb);
        const char *body = (!health_sb.oom && health_sb.data) ? health_sb.data : "{\"ok\":true}";
        size_t body_len = strlen(body);
        char hdr[512];
        int hlen = snprintf(
            hdr, sizeof(hdr),
            "HTTP/1.1 200 OK\r\n"
            "Content-Type: application/json; charset=utf-8\r\n"
            "Content-Length: %zu\r\n"
            "Connection: close\r\n\r\n",
            body_len
        );
        write_all(fd, hdr, (size_t)hlen);
        write_all(fd, body, body_len);
        sb_free(&health_sb);
        close(fd);
        return NULL;
    }

    if (strcmp(method, "GET") == 0 && g_asr.web_root[0]) {
        if (strcmp(clean_path, "/") == 0) {
            const char *redir =
                "HTTP/1.1 302 Found\r\n"
                "Location: /transcribe/transcribe.html\r\n"
                "Content-Length: 0\r\n"
                "Connection: close\r\n\r\n";
            write_all(fd, redir, strlen(redir));
            close(fd);
            return NULL;
        }
        if (serve_static_file(fd, clean_path)) {
            close(fd);
            return NULL;
        }
    }

    const char *nf = "HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n";
    write_all(fd, nf, strlen(nf));
    close(fd);
    return NULL;
}

static void print_usage(const char *prog) {
    printf(
        "subdat-server: Real-time local subtitle WebSocket server powered by antirez/cohere-asr.c.\n\n"
        "Usage:\n"
        "  %s -d MODEL_DIR [--model-2b PATH] [--nano-only] [--preload-2b]\n"
        "     [--host 127.0.0.1] [--port 8765] [-t THREADS]\n"
        "     [--diarizer-model PATH] [--diarizer-seg-model PATH] [--ort-lib PATH]\n"
        "     [--no-segmentation] [--no-diarization] [--transcribe] [--web-dir PATH] [-v|--verbose]\n\n"
        "Options:\n"
        "  -d, --model-dir PATH       Path to primary Cohere Transcribe 2.0 model directory (required)\n"
        "  --model-2b PATH            Path to Cohere Transcribe 2.0 2B directory for hybrid/2b modes\n"
        "                             (fallback: $COHERE_2B_DIR or models/cohere-transcribe-2.0)\n"
        "  --nano-only                Disable optional 2B model even if present on disk\n"
        "  --preload-2b               Load the 2B model at startup instead of lazily on first switch\n"
        "  --host IP                  Bind IPv4 address (default: 127.0.0.1)\n"
        "  --port PORT                TCP port (default: 8765)\n"
        "  -t, --threads N            CPU worker threads for OpenBLAS backend (default: one per CPU core, up to 8)\n"
        "  --diarizer-model PATH      Path to WeSpeaker .onnx embedding model (default: auto-discover)\n"
        "  --diarizer-seg-model PATH  Path to Pyannote Segmentation 3.0 .onnx model (default: auto-discover)\n"
        "  --ort-lib PATH             Path to libonnxruntime shared library (default: auto-discover)\n"
        "  --no-segmentation          Disable Pyannote Segmentation 3.0 (embedding-only mode)\n"
        "  --no-diarization           Disable local speaker diarization\n"
        "  --transcribe               Serve the standalone file transcription web UI on http://HOST:PORT/\n"
        "  --web-dir PATH             Path to extension/ directory for --transcribe (default: auto-discover)\n"
        "  -v, --verbose              Enable verbose ASR/diarizer/filter diagnostics (or SUBDAT_VERBOSE=1)\n",
        prog
    );
}

int main(int argc, char **argv) {
    const char *model_dir = NULL;
    const char *model_2b_arg = NULL;
    const char *host = "127.0.0.1";
    const char *diarizer_model = NULL;
    const char *diarizer_seg_model = NULL;
    const char *ort_lib = NULL;
    const char *web_dir = NULL;
    bool transcribe_ui = false;
    bool disable_segmentation = false;
    bool disable_diarization = false;
    bool nano_only = false;
    bool preload_2b = false;
    int port = 8765;
    /* Two threads per core only compete for it, and stall when anything else runs.
     * ponytail: assumes SMT, as nearly all x86 has; --threads overrides it. */
    int threads = (int)sysconf(_SC_NPROCESSORS_ONLN);
#if defined(__x86_64__) || defined(__i386__)
    threads /= 2;
#endif
    if (threads < 1) threads = 1;
    if (threads > 8) threads = 8;

    const char *verbose_env = getenv("SUBDAT_VERBOSE");
    if (verbose_env && (strcmp(verbose_env, "1") == 0 ||
                        strcasecmp(verbose_env, "true") == 0 ||
                        strcasecmp(verbose_env, "yes") == 0)) {
        g_asr.verbose = 1;
    }

    for (int i = 1; i < argc; i++) {
        if (strcmp(argv[i], "-h") == 0 || strcmp(argv[i], "--help") == 0) {
            print_usage(argv[0]);
            return 0;
        } else if ((strcmp(argv[i], "-d") == 0 || strcmp(argv[i], "--model-dir") == 0) && i + 1 < argc) {
            model_dir = argv[++i];
        } else if (strcmp(argv[i], "--model-2b") == 0 && i + 1 < argc) {
            model_2b_arg = argv[++i];
        } else if (strcmp(argv[i], "--nano-only") == 0) {
            nano_only = true;
        } else if (strcmp(argv[i], "--preload-2b") == 0) {
            preload_2b = true;
        } else if (strcmp(argv[i], "--host") == 0 && i + 1 < argc) {
            host = argv[++i];
        } else if (strcmp(argv[i], "--port") == 0 && i + 1 < argc) {
            port = atoi(argv[++i]);
        } else if ((strcmp(argv[i], "-t") == 0 || strcmp(argv[i], "--threads") == 0) && i + 1 < argc) {
            threads = atoi(argv[++i]);
        } else if (strcmp(argv[i], "--diarizer-model") == 0 && i + 1 < argc) {
            diarizer_model = argv[++i];
        } else if (strcmp(argv[i], "--diarizer-seg-model") == 0 && i + 1 < argc) {
            diarizer_seg_model = argv[++i];
        } else if (strcmp(argv[i], "--ort-lib") == 0 && i + 1 < argc) {
            ort_lib = argv[++i];
        } else if (strcmp(argv[i], "--no-segmentation") == 0) {
            disable_segmentation = true;
        } else if (strcmp(argv[i], "--no-diarization") == 0) {
            disable_diarization = true;
        } else if (strcmp(argv[i], "--transcribe") == 0) {
            transcribe_ui = true;
        } else if (strcmp(argv[i], "--web-dir") == 0 && i + 1 < argc) {
            web_dir = argv[++i];
            transcribe_ui = true;
        } else if (strcmp(argv[i], "-v") == 0 || strcmp(argv[i], "--verbose") == 0) {
            g_asr.verbose = 1;
        }
    }

    if (!model_dir) {
        model_dir = getenv("COHERE_ASR_MODEL_DIR");
    }
    if (!model_dir || !model_dir[0]) {
        fprintf(stderr, "Error: -d MODEL_DIR (or COHERE_ASR_MODEL_DIR) is required.\n\n");
        print_usage(argv[0]);
        return 1;
    }

    if (transcribe_ui) {
        const char *candidates[4];
        int nc = 0;
        char bin_ext[PATH_MAX];
        if (web_dir && web_dir[0]) {
            candidates[nc++] = web_dir;
        } else {
            candidates[nc++] = "extension";
            char bin_real[PATH_MAX];
            if (realpath(argv[0], bin_real)) {
                char *slash = strrchr(bin_real, '/');
                if (slash) {
                    *slash = '\0';
                    if (snprintf(bin_ext, sizeof(bin_ext), "%s/../../extension", bin_real) < (int)sizeof(bin_ext)) {
                        candidates[nc++] = bin_ext;
                    }
                }
            }
        }
        bool found = false;
        for (int c = 0; c < nc; c++) {
            char resolved[PATH_MAX];
            if (!realpath(candidates[c], resolved)) continue;
            char probe[PATH_MAX];
            if (snprintf(probe, sizeof(probe), "%s/transcribe/transcribe.html", resolved) >= (int)sizeof(probe)) continue;
            struct stat st;
            if (stat(probe, &st) == 0 && S_ISREG(st.st_mode)) {
                snprintf(g_asr.web_root, sizeof(g_asr.web_root), "%s", resolved);
                found = true;
                break;
            }
        }
        if (!found) {
            fprintf(stderr, "[subdat-server] ERROR: --transcribe could not find extension/transcribe/transcribe.html (pass --web-dir PATH)\n");
            return 1;
        }
    }

    signal(SIGPIPE, SIG_IGN);

    fprintf(stderr, "[subdat-server] Loading cohere-asr.c (%s) model from %s...\n", cohere_backend(), model_dir);
    double t0 = now_ms();
    g_asr.ctx = cohere_load_timed(model_dir, threads);
    if (g_asr.ctx) {
        g_asr.has_timed = true;
    } else {
        fprintf(stderr,
                "[subdat-server] cohere_load_timed unavailable; falling back to cohere_load (untimed)\n");
        g_asr.ctx = cohere_load(model_dir, threads);
        g_asr.has_timed = false;
    }
    if (!g_asr.ctx) {
        fprintf(stderr, "[subdat-server] ERROR: Failed to load model from %s\n", model_dir);
        return 1;
    }
    pthread_mutex_init(&g_asr.mu, NULL);
    g_asr.backend = cohere_backend();
    g_asr.variant = normalize_cohere_variant(g_asr.ctx);
    g_asr.threads = threads;
    g_asr.nano_only = nano_only ? 1 : 0;

    if (strcmp(g_asr.variant, "2b") == 0) {
        g_asr.ctx_2b = g_asr.ctx;
        g_asr.has_timed_2b = g_asr.has_timed;
        g_asr.variant_2b = g_asr.variant;
        g_asr.has_2b_available = 1;
        g_asr.is_2b_loaded = 1;
        snprintf(g_asr.model_2b_dir, sizeof(g_asr.model_2b_dir), "%s", model_dir);
    } else if (!g_asr.nano_only) {
        const char *resolved_2b = NULL;
        char sibling_2b[PATH_MAX];
        sibling_2b[0] = '\0';

        if (model_2b_arg && model_2b_arg[0]) {
            if (dir_has_config_json(model_2b_arg)) {
                resolved_2b = model_2b_arg;
            } else {
                fprintf(stderr,
                        "[subdat-server] WARNING: --model-2b path has no config.json: %s\n",
                        model_2b_arg);
            }
        } else {
            const char *env_2b = getenv("COHERE_2B_DIR");
            if (env_2b && env_2b[0] && dir_has_config_json(env_2b)) {
                resolved_2b = env_2b;
            } else if (dir_has_config_json("models/cohere-transcribe-2.0")) {
                resolved_2b = "models/cohere-transcribe-2.0";
            } else {
                const char *slash = strrchr(model_dir, '/');
                if (slash && slash > model_dir) {
                    size_t dir_len = (size_t)(slash - model_dir);
                    if (dir_len + sizeof("/cohere-transcribe-2.0") <= sizeof(sibling_2b)) {
                        memcpy(sibling_2b, model_dir, dir_len);
                        memcpy(sibling_2b + dir_len, "/cohere-transcribe-2.0",
                               sizeof("/cohere-transcribe-2.0"));
                        if (strcmp(sibling_2b, model_dir) != 0 &&
                            dir_has_config_json(sibling_2b)) {
                            resolved_2b = sibling_2b;
                        }
                    }
                }
            }
        }

        if (resolved_2b) {
            snprintf(g_asr.model_2b_dir, sizeof(g_asr.model_2b_dir), "%s", resolved_2b);
            g_asr.has_2b_available = 1;
            if (preload_2b) {
                asr_ensure_2b_loaded(true);
            } else {
                fprintf(stderr,
                        "[subdat-server] Cohere 2B model available at %s (lazy-load on hybrid/2b)\n",
                        g_asr.model_2b_dir);
            }
        }
    }

    if (!disable_diarization) {
        subdat_diarizer_config dcfg;
        memset(&dcfg, 0, sizeof(dcfg));
        dcfg.embedding_model_path = diarizer_model;
        dcfg.seg_model_path = diarizer_seg_model;
        dcfg.ort_lib_path = ort_lib;
        dcfg.disable_segmentation = disable_segmentation ? 1 : 0;
        g_asr.diarizer = subdat_diarizer_create_ex(&dcfg);
        g_asr.diarization_backend =
            g_asr.diarizer ? subdat_diarizer_backend(g_asr.diarizer) : "disabled";
    } else {
        g_asr.diarizer = NULL;
        g_asr.diarization_backend = "disabled";
    }

    const char *status_2b = "none";
    if (g_asr.is_2b_loaded) status_2b = "loaded";
    else if (g_asr.has_2b_available) status_2b = "lazy";
    else if (g_asr.nano_only) status_2b = "disabled";

    const char *port_file = getenv("SUBDAT_PORT_FILE");
    if (port_file && !port_file[0]) port_file = NULL;

    const char *token_file = getenv("SUBDAT_TOKEN_FILE");
    if (token_file && token_file[0]) {
        FILE *tf = fopen(token_file, "r");
        if (tf) {
            if (fgets(g_asr.auth_token, sizeof(g_asr.auth_token), tf)) {
                size_t n = strlen(g_asr.auth_token);
                while (n > 0 && (g_asr.auth_token[n - 1] == '\n' || g_asr.auth_token[n - 1] == '\r' || g_asr.auth_token[n - 1] == ' ')) {
                    g_asr.auth_token[--n] = '\0';
                }
            }
            fclose(tf);
        }
    }

    int listen_fd = socket(AF_INET, SOCK_STREAM, 0);
    if (listen_fd < 0) {
        perror("socket");
        shared_asr_cleanup();
        return 1;
    }

    int yes = 1;
    setsockopt(listen_fd, SOL_SOCKET, SO_REUSEADDR, &yes, sizeof(yes));

    struct sockaddr_in addr;
    memset(&addr, 0, sizeof(addr));
    addr.sin_family = AF_INET;
    addr.sin_port = htons((uint16_t)port);
    if (strcmp(host, "0.0.0.0") == 0) {
        addr.sin_addr.s_addr = INADDR_ANY;
    } else if (inet_pton(AF_INET, host, &addr.sin_addr) != 1) {
        fprintf(stderr, "[subdat-server] Invalid IPv4 host: %s\n", host);
        close(listen_fd);
        shared_asr_cleanup();
        return 1;
    }

    if (bind(listen_fd, (struct sockaddr *)&addr, sizeof(addr)) != 0) {
        if (errno == EADDRINUSE && port_file && port != 0) {
            addr.sin_port = 0;
            if (bind(listen_fd, (struct sockaddr *)&addr, sizeof(addr)) != 0) {
                perror("bind");
                close(listen_fd);
                shared_asr_cleanup();
                return 1;
            }
        } else {
            perror("bind");
            close(listen_fd);
            shared_asr_cleanup();
            return 1;
        }
    }

    if (listen(listen_fd, 16) != 0) {
        perror("listen");
        close(listen_fd);
        shared_asr_cleanup();
        return 1;
    }

    struct sockaddr_in bound;
    socklen_t bound_len = sizeof(bound);
    int actual_port = (getsockname(listen_fd, (struct sockaddr *)&bound, &bound_len) == 0)
        ? (int)ntohs(bound.sin_port)
        : port;
    g_asr.listen_port = actual_port;
    snprintf(g_asr.bind_host, sizeof(g_asr.bind_host), "%s", host);

    if (actual_port != port) {
        fprintf(stderr, "[subdat-server] Port %d unavailable; bound ephemeral port %d\n", port, actual_port);
    }
    fprintf(stderr,
            "[subdat-server] Ready (%s / %s / %s / 2b: %s / diarization: %s) in %.0f ms. Listening on http://%s:%d (ws://%s:%d/ws)\n",
            g_asr.backend, g_asr.variant, g_asr.has_timed ? "timed" : "untimed",
            status_2b, g_asr.diarization_backend,
            now_ms() - t0, host, actual_port, host, actual_port);
    if (g_asr.web_root[0]) {
        fprintf(stderr, "[subdat-server] Transcribe UI: http://%s:%d/\n", host, actual_port);
    }

    if (port_file) {
        char tmp_path[PATH_MAX];
        int n = snprintf(tmp_path, sizeof(tmp_path), "%s.tmp", port_file);
        const char *target = (n > 0 && (size_t)n < sizeof(tmp_path)) ? tmp_path : port_file;
        FILE *pf = fopen(target, "w");
        if (pf) {
            fprintf(pf, "%d\n", actual_port);
            fclose(pf);
            if (target == tmp_path) rename(tmp_path, port_file);
        }
    }

    for (;;) {
        int client_fd = accept(listen_fd, NULL, NULL);
        if (client_fd < 0) {
            if (errno == EINTR) continue;
            continue;
        }
        int *fd_ptr = malloc(sizeof(int));
        if (!fd_ptr) {
            close(client_fd);
            continue;
        }
        *fd_ptr = client_fd;
        pthread_t tid;
        if (pthread_create(&tid, NULL, client_thread, fd_ptr) == 0) {
            pthread_detach(tid);
        } else {
            free(fd_ptr);
            close(client_fd);
        }
    }
}
