#include "../../../../vendor/cohere-asr.c/cohere_asr.h"
#include "cohere_asr_shim.h"

#include <stdlib.h>
#include <string.h>

typedef struct {
    subdat_c_word *words;
    size_t count;
    size_t capacity;
    int oom;
} word_collector;

static char *dup_cstr(const char *s) {
    if (!s) return NULL;
    size_t len = strlen(s);
    char *copy = (char *)malloc(len + 1);
    if (!copy) return NULL;
    memcpy(copy, s, len + 1);
    return copy;
}

static void on_word(const char *word, double start, double end, void *userdata) {
    word_collector *c = (word_collector *)userdata;
    if (!c || c->oom || !word) return;

    if (c->count == c->capacity) {
        size_t new_cap = c->capacity ? c->capacity * 2 : 32;
        subdat_c_word *grown = (subdat_c_word *)realloc(c->words, new_cap * sizeof(subdat_c_word));
        if (!grown) {
            c->oom = 1;
            return;
        }
        c->words = grown;
        c->capacity = new_cap;
    }

    char *copy = dup_cstr(word);
    if (!copy) {
        c->oom = 1;
        return;
    }

    c->words[c->count].text = copy;
    c->words[c->count].start = start;
    c->words[c->count].end = end;
    c->count += 1;
}

static void collector_free(word_collector *c) {
    if (!c) return;
    for (size_t i = 0; i < c->count; i++) {
        free(c->words[i].text);
    }
    free(c->words);
    c->words = NULL;
    c->count = 0;
    c->capacity = 0;
}

int subdat_cohere_transcribe(
    cohere_ctx *ctx,
    const float *pcm,
    size_t count,
    const char *language,
    int clean,
    int want_words,
    subdat_c_result *out
) {
    if (!out) return 0;
    out->text = NULL;
    out->words = NULL;
    out->word_count = 0;

    if (!ctx || !pcm || count == 0) return 0;

    word_collector collector = {0};
    cohere_options opts = {0};
    opts.language = language;
    opts.clean = clean ? 1 : 0;
    opts.segment_sec = 0.0;
    opts.search_sec = 0.0;
    opts.emit = NULL;
    opts.userdata = want_words ? &collector : NULL;
    opts.word = want_words ? on_word : NULL;

    char *text = cohere_transcribe(ctx, pcm, count, &opts, NULL);
    if (!text || collector.oom) {
        free(text);
        collector_free(&collector);
        return 0;
    }

    out->text = text;
    out->words = collector.words;
    out->word_count = collector.count;
    return 1;
}

void subdat_cohere_result_free(subdat_c_result *res) {
    if (!res) return;
    free(res->text);
    if (res->words) {
        for (size_t i = 0; i < res->word_count; i++) {
            free(res->words[i].text);
        }
        free(res->words);
    }
    res->text = NULL;
    res->words = NULL;
    res->word_count = 0;
}
