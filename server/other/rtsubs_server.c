/*
 * rtsubs_server.c — Real-time local subtitle WebSocket server powered by
 * antirez/cohere-asr.c (OpenBLAS CPU, CUDA, ROCm, or Metal).
 *
 * Zero external dependencies beyond libc, pthreads, and libcohere_asr*.a.
 * Implements the exact same /health HTTP endpoint and /ws binary PCM16 protocol
 * as the macOS cohere-metal server so the Chrome extension works seamlessly
 * across macOS, Linux, and Windows (WSL2).
 */

#define _POSIX_C_SOURCE 200809L

#include <arpa/inet.h>
#include <ctype.h>
#include <errno.h>
#include <math.h>
#include <netinet/in.h>
#include <pthread.h>
#include <signal.h>
#include <stdbool.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <strings.h>
#include <sys/socket.h>
#include <sys/types.h>
#include <time.h>
#include <unistd.h>

#include "cohere_asr.h"

#define SAMPLE_RATE 16000
#define MAX_WS_FRAME (4 * 1024 * 1024)
#define MAX_AUDIO_SAMPLES (32 * SAMPLE_RATE)

/* ---------- Monotonic clock helper ---------- */

static double now_ms(void) {
    struct timespec ts;
    clock_gettime(CLOCK_MONOTONIC, &ts);
    return (double)ts.tv_sec * 1000.0 + (double)ts.tv_nsec / 1e6;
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

/* ---------- Socket helpers ---------- */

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

/* ---------- JSON helpers (escaping + lightweight config parser) ---------- */

static char *json_escape_alloc(const char *s) {
    size_t len = strlen(s);
    char *out = malloc(len * 6 + 1);
    if (!out) return NULL;
    size_t j = 0;
    for (size_t i = 0; i < len; i++) {
        unsigned char c = (unsigned char)s[i];
        if (c == '"') {
            out[j++] = '\\';
            out[j++] = '"';
        } else if (c == '\\') {
            out[j++] = '\\';
            out[j++] = '\\';
        } else if (c == '\n') {
            out[j++] = '\\';
            out[j++] = 'n';
        } else if (c == '\r') {
            out[j++] = '\\';
            out[j++] = 'r';
        } else if (c == '\t') {
            out[j++] = '\\';
            out[j++] = 't';
        } else if (c < 0x20) {
            j += (size_t)snprintf(out + j, 7, "\\u%04x", c);
        } else {
            out[j++] = (char)c;
        }
    }
    out[j] = '\0';
    return out;
}

static bool json_get_string(const char *json, const char *key, char *out, size_t out_sz) {
    char pat[128];
    snprintf(pat, sizeof(pat), "\"%s\"", key);
    const char *p = strstr(json, pat);
    if (!p) return false;
    p += strlen(pat);
    while (*p && (*p == ' ' || *p == '\t' || *p == ':')) p++;
    if (*p != '"') return false;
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
    char pat[128];
    snprintf(pat, sizeof(pat), "\"%s\"", key);
    const char *p = strstr(json, pat);
    if (!p) return false;
    p += strlen(pat);
    while (*p && (*p == ' ' || *p == '\t' || *p == ':')) p++;
    char *end = NULL;
    double v = strtod(p, &end);
    if (end == p) return false;
    *out = v;
    return true;
}

/* ---------- Shared ASR context ---------- */

typedef struct {
    cohere_ctx *ctx;
    pthread_mutex_t mu;
    const char *backend;
    const char *variant;
    char health_json[1024];
} shared_asr;

static shared_asr g_asr;

/* ---------- Per-connection streaming session ---------- */

typedef struct {
    int fd;
    char language[32];
    int clean;
    int step_ms;
    int silence_commit_ms;
    double max_window_sec;
    float silence_threshold;

    float *audio;
    size_t audio_len;
    size_t audio_cap;
    size_t trailing_silent;
    size_t samples_since_infer;
    size_t last_transcribed_len;
    char *last_emitted_text;
    int utterance_id;
} ws_session;

static void session_init(ws_session *s, int fd) {
    memset(s, 0, sizeof(*s));
    s->fd = fd;
    snprintf(s->language, sizeof(s->language), "auto");
    s->clean = 1;
    s->step_ms = 500;
    s->silence_commit_ms = 650;
    s->max_window_sec = 12.0;
    s->silence_threshold = 0.008f;
    s->audio_cap = SAMPLE_RATE * 16;
    s->audio = malloc(s->audio_cap * sizeof(float));
    s->utterance_id = 1;
}

static void session_reset(ws_session *s, bool inc_id) {
    s->audio_len = 0;
    s->trailing_silent = 0;
    s->samples_since_infer = 0;
    s->last_transcribed_len = 0;
    free(s->last_emitted_text);
    s->last_emitted_text = NULL;
    if (inc_id) s->utterance_id++;
}

static void session_free(ws_session *s) {
    free(s->audio);
    free(s->last_emitted_text);
    s->audio = NULL;
    s->last_emitted_text = NULL;
}

static bool session_append_audio(ws_session *s, const float *samples, size_t count) {
    if (s->audio_len + count > MAX_AUDIO_SAMPLES) {
        count = MAX_AUDIO_SAMPLES > s->audio_len ? MAX_AUDIO_SAMPLES - s->audio_len : 0;
    }
    if (count == 0) return true;
    if (s->audio_len + count > s->audio_cap) {
        size_t new_cap = s->audio_cap ? s->audio_cap * 2 : SAMPLE_RATE * 16;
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

static char *trim_whitespace(char *str) {
    while (*str && isspace((unsigned char)*str)) str++;
    size_t n = strlen(str);
    while (n > 0 && isspace((unsigned char)str[n - 1])) {
        str[--n] = '\0';
    }
    return str;
}

static size_t find_quietest_split(const float *samples, size_t count) {
    size_t search = (size_t)(2.5 * SAMPLE_RATE);
    if (search > count / 2) search = count / 2;
    size_t win = SAMPLE_RATE / 10; /* 100 ms */
    size_t start = count > search ? count - search : SAMPLE_RATE;
    if (start < SAMPLE_RATE && count > SAMPLE_RATE) start = SAMPLE_RATE;
    size_t end = count > win ? count - win : start;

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
    return best_pos;
}

static void session_run_inference(ws_session *s, const float *samples, size_t count, bool is_final) {
    if (!is_final && count == s->last_transcribed_len) return;
    if (count < SAMPLE_RATE / 5) return;

    cohere_options opts;
    memset(&opts, 0, sizeof(opts));
    opts.language = s->language;
    opts.clean = s->clean;

    cohere_stats stats;
    memset(&stats, 0, sizeof(stats));

    double t0 = now_ms();
    pthread_mutex_lock(&g_asr.mu);
    char *raw = cohere_transcribe(g_asr.ctx, samples, count, &opts, &stats);
    pthread_mutex_unlock(&g_asr.mu);
    double wall_ms = now_ms() - t0;

    s->last_transcribed_len = count;

    if (!raw) {
        ws_send_text(s->fd, "{\"type\":\"error\",\"message\":\"cohere-asr.c inference failed\"}");
        return;
    }

    char *trimmed = trim_whitespace(raw);
    if (trimmed[0] == '\0') {
        free(raw);
        return;
    }

    if (!is_final && s->last_emitted_text && strcmp(s->last_emitted_text, trimmed) == 0) {
        free(raw);
        return;
    }

    free(s->last_emitted_text);
    s->last_emitted_text = strdup(trimmed);

    char *escaped = json_escape_alloc(trimmed);
    free(raw);
    if (!escaped) return;

    double audio_sec = (double)count / (double)SAMPLE_RATE;
    size_t msg_cap = strlen(escaped) + 256;
    char *msg = malloc(msg_cap);
    if (msg) {
        snprintf(
            msg, msg_cap,
            "{\"type\":\"subtitle\",\"id\":%d,\"text\":\"%s\",\"isFinal\":%s,\"latencyMs\":%.1f,\"audioSec\":%.2f}",
            s->utterance_id, escaped, is_final ? "true" : "false", wall_ms, audio_sec
        );
        ws_send_text(s->fd, msg);
        free(msg);
    }
    free(escaped);
}

static void session_handle_text(ws_session *s, const char *text) {
    char type[64] = {0};
    if (!json_get_string(text, "type", type, sizeof(type))) return;

    if (strcmp(type, "config") == 0) {
        char val[64];
        double num = 0;
        if (json_get_string(text, "language", val, sizeof(val))) {
            if (cohere_language_id(val) >= 0) {
                snprintf(s->language, sizeof(s->language), "%s", val);
            }
        }
        if (json_get_string(text, "mode", val, sizeof(val))) {
            s->clean = (strcmp(val, "verbatim") == 0) ? 0 : 1;
        }
        if (json_get_double(text, "stepMs", &num)) {
            int v = (int)num;
            if (v < 150) v = 150;
            if (v > 3000) v = 3000;
            s->step_ms = v;
        }
        if (json_get_double(text, "silenceCommitMs", &num)) {
            int v = (int)num;
            if (v < 250) v = 250;
            if (v > 4000) v = 4000;
            s->silence_commit_ms = v;
        }
        if (json_get_double(text, "maxWindowSec", &num)) {
            if (num < 4.0) num = 4.0;
            if (num > 30.0) num = 30.0;
            s->max_window_sec = num;
        }
        if (json_get_double(text, "silenceThreshold", &num)) {
            if (num < 0.001) num = 0.001;
            if (num > 0.1) num = 0.1;
            s->silence_threshold = (float)num;
        }
    } else if (strcmp(type, "reset") == 0) {
        session_reset(s, s->audio_len > 0);
    } else if (strcmp(type, "flush") == 0) {
        if (s->audio_len >= SAMPLE_RATE / 4) {
            session_run_inference(s, s->audio, s->audio_len, true);
        }
        session_reset(s, true);
    }
}

static void session_handle_pcm16(ws_session *s, const uint8_t *data, size_t len) {
    size_t count = len / 2;
    if (count == 0) return;

    float *chunk = malloc(count * sizeof(float));
    if (!chunk) return;

    double sum_sq = 0.0;
    for (size_t i = 0; i < count; i++) {
        int16_t v = (int16_t)((uint16_t)data[i * 2] | ((uint16_t)data[i * 2 + 1] << 8));
        float f = (float)v / 32768.0f;
        chunk[i] = f;
        sum_sq += (double)f * (double)f;
    }
    float rms = (float)sqrt(sum_sq / (double)count);
    bool is_silent = rms < s->silence_threshold;

    if (s->audio_len == 0 && is_silent) {
        free(chunk);
        return;
    }

    session_append_audio(s, chunk, count);
    free(chunk);
    s->samples_since_infer += count;

    if (is_silent) {
        s->trailing_silent += count;
    } else {
        s->trailing_silent = 0;
    }

    size_t commit_samples = (size_t)((s->silence_commit_ms * (long long)SAMPLE_RATE) / 1000LL);
    size_t min_utt = (SAMPLE_RATE * 4) / 10; /* 0.4 s */
    size_t max_win = (size_t)(s->max_window_sec * SAMPLE_RATE);

    /* 1. Natural pause commit */
    if (s->trailing_silent >= commit_samples && s->audio_len >= min_utt) {
        size_t keep_pad = SAMPLE_RATE / 5;
        size_t trim = s->trailing_silent > keep_pad ? s->trailing_silent - keep_pad : 0;
        size_t slice_len = s->audio_len > trim ? s->audio_len - trim : min_utt;
        if (slice_len < min_utt) slice_len = min_utt;
        session_run_inference(s, s->audio, slice_len, true);
        session_reset(s, true);
        return;
    }

    /* 2. Max-window split at quietest 100 ms frame */
    if (s->audio_len >= max_win) {
        size_t split = find_quietest_split(s->audio, s->audio_len);
        session_run_inference(s, s->audio, split, true);
        size_t tail_len = s->audio_len - split;
        if (tail_len > 0) {
            memmove(s->audio, s->audio + split, tail_len * sizeof(float));
        }
        s->audio_len = tail_len;
        s->trailing_silent = 0;
        s->samples_since_infer = 0;
        s->last_transcribed_len = 0;
        free(s->last_emitted_text);
        s->last_emitted_text = NULL;
        s->utterance_id++;
        return;
    }

    /* 3. Periodic live partial hypothesis */
    size_t step_samples = (size_t)((s->step_ms * (long long)SAMPLE_RATE) / 1000LL);
    if (!is_silent && s->samples_since_infer >= step_samples && s->audio_len >= min_utt) {
        session_run_inference(s, s->audio, s->audio_len, false);
        s->samples_since_infer = 0;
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
        const char *resp =
            "HTTP/1.1 204 No Content\r\n"
            "Access-Control-Allow-Origin: *\r\n"
            "Access-Control-Allow-Methods: GET, OPTIONS\r\n"
            "Access-Control-Allow-Headers: *\r\n"
            "Connection: close\r\n\r\n";
        write_all(fd, resp, strlen(resp));
        close(fd);
        return NULL;
    }

    char upgrade[64] = {0};
    char ws_key[128] = {0};
    if (find_header_value((const char *)req_buf, "Upgrade", upgrade, sizeof(upgrade)) &&
        strcasecmp(upgrade, "websocket") == 0 &&
        find_header_value((const char *)req_buf, "Sec-WebSocket-Key", ws_key, sizeof(ws_key))) {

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

        fprintf(stderr, "[rtsubs-server] Client connected\n");

        ws_session session;
        session_init(&session, fd);

        char ready_msg[512];
        snprintf(
            ready_msg, sizeof(ready_msg),
            "{\"type\":\"ready\",\"backend\":\"cohere-asr.c\",\"platform\":\"other\",\"engine\":\"%s\",\"model\":\"cohere-transcribe-2.0-%s\"}",
            g_asr.backend, g_asr.variant
        );
        ws_send_text(fd, ready_msg);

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
        fprintf(stderr, "[rtsubs-server] Client disconnected\n");
        close(fd);
        return NULL;
    }

    if (strcmp(method, "GET") == 0 && (strcmp(path, "/health") == 0 || strcmp(path, "/") == 0)) {
        size_t body_len = strlen(g_asr.health_json);
        char hdr[512];
        int hlen = snprintf(
            hdr, sizeof(hdr),
            "HTTP/1.1 200 OK\r\n"
            "Content-Type: application/json; charset=utf-8\r\n"
            "Access-Control-Allow-Origin: *\r\n"
            "Content-Length: %zu\r\n"
            "Connection: close\r\n\r\n",
            body_len
        );
        write_all(fd, hdr, (size_t)hlen);
        write_all(fd, g_asr.health_json, body_len);
        close(fd);
        return NULL;
    }

    const char *nf = "HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n";
    write_all(fd, nf, strlen(nf));
    close(fd);
    return NULL;
}

static void print_usage(const char *prog) {
    printf(
        "rtsubs-server: Real-time local subtitle WebSocket server powered by antirez/cohere-asr.c.\n\n"
        "Usage:\n"
        "  %s -d MODEL_DIR [--host 127.0.0.1] [--port 8765] [-t THREADS]\n\n"
        "Options:\n"
        "  -d, --model-dir PATH   Path to Cohere Transcribe 2.0 model directory (required)\n"
        "  --host IP              Bind IPv4 address (default: 127.0.0.1)\n"
        "  --port PORT            TCP port (default: 8765)\n"
        "  -t, --threads N        CPU worker threads for OpenBLAS backend (default: 8)\n",
        prog
    );
}

int main(int argc, char **argv) {
    const char *model_dir = NULL;
    const char *host = "127.0.0.1";
    int port = 8765;
    int threads = 8;

    for (int i = 1; i < argc; i++) {
        if (strcmp(argv[i], "-h") == 0 || strcmp(argv[i], "--help") == 0) {
            print_usage(argv[0]);
            return 0;
        } else if ((strcmp(argv[i], "-d") == 0 || strcmp(argv[i], "--model-dir") == 0) && i + 1 < argc) {
            model_dir = argv[++i];
        } else if (strcmp(argv[i], "--host") == 0 && i + 1 < argc) {
            host = argv[++i];
        } else if (strcmp(argv[i], "--port") == 0 && i + 1 < argc) {
            port = atoi(argv[++i]);
        } else if ((strcmp(argv[i], "-t") == 0 || strcmp(argv[i], "--threads") == 0) && i + 1 < argc) {
            threads = atoi(argv[++i]);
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

    signal(SIGPIPE, SIG_IGN);

    fprintf(stderr, "[rtsubs-server] Loading cohere-asr.c (%s) model from %s...\n", cohere_backend(), model_dir);
    double t0 = now_ms();
    g_asr.ctx = cohere_load(model_dir, threads);
    if (!g_asr.ctx) {
        fprintf(stderr, "[rtsubs-server] ERROR: Failed to load model from %s\n", model_dir);
        return 1;
    }
    pthread_mutex_init(&g_asr.mu, NULL);
    g_asr.backend = cohere_backend();
    g_asr.variant = cohere_variant(g_asr.ctx);

    snprintf(
        g_asr.health_json, sizeof(g_asr.health_json),
        "{\"ok\":true,\"backend\":\"cohere-asr.c\",\"platform\":\"other\",\"engine\":\"%s\","
        "\"model\":\"cohere-transcribe-2.0-%s\","
        "\"languages\":[\"auto\",\"ar\",\"de\",\"el\",\"en\",\"es\",\"fr\",\"it\",\"ja\",\"ko\",\"nl\",\"pl\",\"pt\",\"vi\",\"zh\"]}",
        g_asr.backend, g_asr.variant
    );

    fprintf(stderr, "[rtsubs-server] Ready (%s / %s) in %.0f ms. Listening on http://%s:%d (ws://%s:%d/ws)\n",
            g_asr.backend, g_asr.variant, now_ms() - t0, host, port, host, port);

    int listen_fd = socket(AF_INET, SOCK_STREAM, 0);
    if (listen_fd < 0) {
        perror("socket");
        cohere_free(g_asr.ctx);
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
        fprintf(stderr, "[rtsubs-server] Invalid IPv4 host: %s\n", host);
        close(listen_fd);
        cohere_free(g_asr.ctx);
        return 1;
    }

    if (bind(listen_fd, (struct sockaddr *)&addr, sizeof(addr)) != 0) {
        perror("bind");
        close(listen_fd);
        cohere_free(g_asr.ctx);
        return 1;
    }

    if (listen(listen_fd, 16) != 0) {
        perror("listen");
        close(listen_fd);
        cohere_free(g_asr.ctx);
        return 1;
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
