/**
 * SubDat Audio & Text Language Detection Helpers (ES module, zero dependencies).
 * - Normalizes player audio track tags, ISO-639-2 codes, and display names
 *   into canonical 2-letter lowercase ISO-639-1 codes.
 * - Resolves effective cache and ASR languages when settings.language === 'auto'.
 * - Provides a lightweight Tier-2 text language detector over Cohere's 14
 *   explicit languages when no player audio track metadata is available.
 */

export const COHERE_EXPLICIT_LANGUAGES = new Set([
  'ar', 'de', 'el', 'en', 'es', 'fr', 'it', 'ja', 'ko', 'nl', 'pl', 'pt', 'vi', 'zh'
]);

const REJECTED_PLACEHOLDERS = new Set([
  '',
  'auto',
  'und',
  'zxx',
  'mul',
  'mis',
  'qaa',
  'default',
  'unknown',
  'original',
  'none',
  'off'
]);

const BCP47_PRIMARY_MAP = {
  iw: 'he',
  in: 'id',
  nb: 'no',
  nn: 'no',
  cmn: 'zh',
  yue: 'zh',
  fil: 'tl'
};

const ISO639_2_MAP = {
  deu: 'de',
  ger: 'de',
  fra: 'fr',
  fre: 'fr',
  eng: 'en',
  spa: 'es',
  ita: 'it',
  por: 'pt',
  nld: 'nl',
  dut: 'nl',
  pol: 'pl',
  ell: 'el',
  gre: 'el',
  ara: 'ar',
  jpn: 'ja',
  kor: 'ko',
  zho: 'zh',
  chi: 'zh',
  cmn: 'zh',
  yue: 'zh',
  vie: 'vi',
  rus: 'ru',
  swe: 'sv',
  tur: 'tr',
  dan: 'da',
  nor: 'no',
  nob: 'no',
  nno: 'no',
  fin: 'fi',
  ces: 'cs',
  cze: 'cs',
  hun: 'hu',
  ron: 'ro',
  rum: 'ro',
  ukr: 'uk',
  hin: 'hi',
  ind: 'id',
  tha: 'th',
  heb: 'he',
  cat: 'ca',
  hrv: 'hr',
  slk: 'sk',
  slo: 'sk',
  bul: 'bg',
  fil: 'tl',
  tgl: 'tl'
};

const DISPLAY_NAME_MAP = {
  german: 'de',
  deutsch: 'de',
  allemand: 'de',
  tedesco: 'de',
  alemán: 'de',
  aleman: 'de',
  french: 'fr',
  'français': 'fr',
  francais: 'fr',
  französisch: 'fr',
  francese: 'fr',
  francés: 'fr',
  frances: 'fr',
  english: 'en',
  anglais: 'en',
  englisch: 'en',
  inglese: 'en',
  inglés: 'en',
  ingles: 'en',
  spanish: 'es',
  'español': 'es',
  espanol: 'es',
  castilian: 'es',
  castellano: 'es',
  espagnol: 'es',
  spanisch: 'es',
  spagnolo: 'es',
  italian: 'it',
  italiano: 'it',
  italien: 'it',
  italienisch: 'it',
  portuguese: 'pt',
  'português': 'pt',
  portugues: 'pt',
  portugais: 'pt',
  portugiesisch: 'pt',
  portoghese: 'pt',
  dutch: 'nl',
  nederlands: 'nl',
  flemish: 'nl',
  vlaams: 'nl',
  néerlandais: 'nl',
  niederländisch: 'nl',
  olandese: 'nl',
  polish: 'pl',
  polski: 'pl',
  polonais: 'pl',
  polnisch: 'pl',
  polacco: 'pl',
  greek: 'el',
  'ελληνικά': 'el',
  grec: 'el',
  griechisch: 'el',
  greco: 'el',
  arabic: 'ar',
  'العربية': 'ar',
  arabe: 'ar',
  arabisch: 'ar',
  arabo: 'ar',
  japanese: 'ja',
  '日本語': 'ja',
  japonais: 'ja',
  japanisch: 'ja',
  giapponese: 'ja',
  korean: 'ko',
  '한국어': 'ko',
  coréen: 'ko',
  koreanisch: 'ko',
  coreano: 'ko',
  chinese: 'zh',
  mandarin: 'zh',
  cantonese: 'zh',
  '中文': 'zh',
  '普通话': 'zh',
  '國語': 'zh',
  '漢語': 'zh',
  chinois: 'zh',
  chinesisch: 'zh',
  cinese: 'zh',
  vietnamese: 'vi',
  'tiếng việt': 'vi',
  'tieng viet': 'vi',
  vietnamien: 'vi',
  vietnamesisch: 'vi',
  vietnamita: 'vi',
  swedish: 'sv',
  svenska: 'sv',
  russian: 'ru',
  'русский': 'ru',
  turkish: 'tr',
  'türkçe': 'tr',
  turkce: 'tr',
  danish: 'da',
  dansk: 'da',
  norwegian: 'no',
  norsk: 'no',
  finnish: 'fi',
  suomi: 'fi',
  czech: 'cs',
  'čeština': 'cs',
  cestina: 'cs',
  hungarian: 'hu',
  magyar: 'hu',
  romanian: 'ro',
  'română': 'ro',
  romana: 'ro',
  ukrainian: 'uk',
  'українська': 'uk',
  hindi: 'hi',
  'हिन्दी': 'hi',
  indonesian: 'id',
  bahasa: 'id',
  thai: 'th',
  hebrew: 'he',
  catalan: 'ca',
  'català': 'ca',
  croatian: 'hr',
  hrvatski: 'hr',
  slovak: 'sk',
  slovenčina: 'sk',
  bulgarian: 'bg',
  'български': 'bg'
};

function stripAudioTrackDecorations(raw) {
  let s = raw.trim();
  // Remove parenthetical/bracketed qualifiers such as (Original), [CC], (Audio Description), (5.1)
  s = s.replace(/\s*\([^)]*\)/g, ' ').replace(/\s*\[[^\]]*\]/g, ' ');
  // Remove trailing " - Descriptive Audio", " - Original", " – CC", etc. (requires whitespace around dash)
  s = s.replace(/\s+[-–—]\s+.*$/g, ' ');
  // Remove trailing channel/descriptor tokens
  s = s.replace(/\s+(?:audio\s+description|descriptive\s+audio|original\s+audio|original|stereo|mono|dolby(?:\s+atmos)?|atmos|surround|dubbed|dub|cc|sdh|ad)\b.*$/i, '');
  s = s.replace(/\s+(?:5\.1|2\.0|7\.1)\b.*$/i, '');
  return s.replace(/\s+/g, ' ').trim().toLowerCase();
}

export function normalizeAudioLanguage(raw) {
  if (typeof raw !== 'string') return null;
  const cleaned = stripAudioTrackDecorations(raw);
  if (!cleaned || REJECTED_PLACEHOLDERS.has(cleaned)) {
    return null;
  }

  if (DISPLAY_NAME_MAP[cleaned]) {
    return DISPLAY_NAME_MAP[cleaned];
  }

  if (ISO639_2_MAP[cleaned]) {
    return ISO639_2_MAP[cleaned];
  }

  // BCP-47 / locale tags: de-DE, fr-CA, pt-BR, es-419, zh-Hant, en_US, cmn-Hans-CN
  if (/^[a-z]{2,3}(?:[-_][a-z0-9]{2,8})*$/.test(cleaned)) {
    const primary = cleaned.split(/[-_]/)[0];
    if (REJECTED_PLACEHOLDERS.has(primary)) {
      return null;
    }
    const mapped = BCP47_PRIMARY_MAP[primary] || ISO639_2_MAP[primary] || primary;
    if (REJECTED_PLACEHOLDERS.has(mapped)) {
      return null;
    }
    if (/^[a-z]{2}$/.test(mapped)) {
      return mapped;
    }
  }

  return null;
}

export function resolveEffectiveLanguages(settingsLanguage, detectedAudioLanguage) {
  const rawSettings = typeof settingsLanguage === 'string' ? settingsLanguage.trim().toLowerCase() : '';
  const normSettings = !rawSettings || rawSettings === 'auto'
    ? 'auto'
    : (normalizeAudioLanguage(rawSettings) || rawSettings);

  if (normSettings !== 'auto') {
    return {
      cacheLanguage: normSettings,
      asrLanguage: COHERE_EXPLICIT_LANGUAGES.has(normSettings) ? normSettings : 'auto',
      source: 'manual'
    };
  }

  const det = normalizeAudioLanguage(detectedAudioLanguage);
  if (det) {
    return {
      cacheLanguage: det,
      asrLanguage: COHERE_EXPLICIT_LANGUAGES.has(det) ? det : 'auto',
      source: 'detected'
    };
  }

  return {
    cacheLanguage: 'auto',
    asrLanguage: 'auto',
    source: 'auto'
  };
}

// Tier-2 Latin-script stopwords & distinctive markers for Cohere's 8 Latin languages
const LATIN_STOPWORDS = {
  de: new Map([
    ['der', 1.1], ['die', 1.0], ['das', 1.3], ['und', 1.4], ['ist', 1.3],
    ['nicht', 1.4], ['ich', 1.4], ['ein', 1.3], ['eine', 1.4], ['einen', 1.4],
    ['einem', 1.4], ['einer', 1.4], ['mit', 1.3], ['für', 1.4], ['auf', 1.3],
    ['wir', 1.3], ['sie', 1.3], ['es', 1.0], ['auch', 1.4], ['aber', 1.3],
    ['sind', 1.4], ['war', 1.2], ['haben', 1.4], ['wird', 1.4], ['noch', 1.4],
    ['wie', 1.2], ['oder', 1.4], ['wenn', 1.4], ['doch', 1.4], ['hier', 1.1],
    ['mich', 1.4], ['dich', 1.4], ['sich', 1.4], ['von', 1.2], ['zu', 1.1],
    ['dem', 1.3], ['den', 1.1], ['was', 1.0], ['das', 1.3], ['dass', 1.5],
    ['nur', 1.4], ['schon', 1.4], ['kann', 1.4], ['muss', 1.4], ['sehr', 1.4],
    ['kein', 1.4], ['keine', 1.4], ['aus', 1.3], ['bei', 1.3], ['nach', 1.4]
  ]),
  en: new Map([
    ['the', 1.4], ['and', 1.4], ['that', 1.3], ['this', 1.4], ['with', 1.4],
    ['you', 1.4], ['for', 1.3], ['are', 1.3], ['was', 1.2], ['have', 1.4],
    ['from', 1.4], ['they', 1.4], ['not', 1.3], ['what', 1.3], ['but', 1.3],
    ['his', 1.3], ['her', 1.3], ['she', 1.4], ['will', 1.3], ['there', 1.4],
    ['their', 1.4], ['would', 1.4], ['about', 1.4], ['which', 1.4], ['when', 1.4],
    ['your', 1.4], ['just', 1.3], ['know', 1.4], ['can', 1.2], ['were', 1.4],
    ['been', 1.4], ['who', 1.4], ['out', 1.2], ['into', 1.4], ['could', 1.4],
    ['them', 1.4], ['than', 1.3], ['then', 1.3], ['now', 1.3], ['only', 1.3],
    ['going', 1.4], ['don\'t', 1.5], ['i\'m', 1.5], ['it\'s', 1.5], ['didn\'t', 1.5],
    ['we', 1.1], ['is', 0.9], ['it', 1.0], ['to', 1.0], ['of', 1.0]
  ]),
  es: new Map([
    ['que', 0.9], ['los', 1.4], ['las', 1.4], ['una', 0.8], ['pero', 1.4],
    ['como', 0.9], ['para', 0.9], ['por', 0.9], ['está', 1.2], ['están', 1.5],
    ['más', 1.4], ['muy', 1.4], ['con', 0.8], ['todo', 1.1], ['todos', 1.2],
    ['tiene', 1.4], ['tengo', 1.4], ['porque', 1.4], ['cuando', 1.4], ['donde', 1.4],
    ['este', 1.1], ['esta', 1.2], ['esto', 1.4], ['eso', 1.4], ['aquí', 1.4],
    ['del', 1.0], ['al', 0.9], ['el', 1.1], ['la', 0.7], ['yo', 1.3],
    ['tú', 1.4], ['nosotros', 1.5], ['ellos', 1.5], ['hay', 1.4], ['sin', 1.3],
    ['sobre', 1.1], ['también', 1.5], ['bien', 1.3], ['ahora', 1.4], ['puede', 1.4],
    ['quiero', 1.4], ['hacer', 1.4], ['tiempo', 1.4], ['nada', 1.1], ['siempre', 1.4]
  ]),
  fr: new Map([
    ['les', 1.4], ['des', 1.3], ['est', 1.2], ['dans', 1.4], ['pour', 1.4],
    ['pas', 1.4], ['une', 1.3], ['vous', 1.4], ['nous', 1.4], ['avec', 1.4],
    ['mais', 1.4], ['tout', 1.4], ['cette', 1.4], ['qui', 1.2], ['sur', 1.3],
    ['très', 1.5], ['sont', 1.4], ['être', 1.5], ['avoir', 1.4], ['fait', 1.4],
    ['elle', 1.4], ['ils', 1.4], ['elles', 1.4], ['mon', 1.2], ['ton', 1.2],
    ['son', 1.0], ['aux', 1.4], ['ces', 1.4], ['même', 1.5], ['aussi', 1.4],
    ['comme', 1.4], ['quand', 1.4], ['rien', 1.4], ['bien', 1.2], ['encore', 1.4],
    ['chez', 1.4], ['alors', 1.4], ['donc', 1.4], ['quoi', 1.4], ['pourquoi', 1.5],
    ['je', 1.3], ['tu', 1.1], ['il', 1.0], ['ce', 1.2], ['c\'est', 1.5], ['j\'ai', 1.5],
    ['n\'est', 1.5], ['qu\'il', 1.5], ['d\'un', 1.5], ['l\'on', 1.4]
  ]),
  it: new Map([
    ['che', 1.4], ['non', 1.1], ['per', 1.2], ['una', 0.8], ['sono', 1.4],
    ['con', 0.8], ['della', 1.4], ['dello', 1.4], ['degli', 1.5], ['delle', 1.5],
    ['questo', 1.4], ['questa', 1.4], ['quello', 1.4], ['quella', 1.4], ['anche', 1.5],
    ['più', 1.5], ['tutto', 1.4], ['essere', 1.4], ['fatto', 1.4], ['molto', 1.4],
    ['quando', 1.4], ['dove', 1.4], ['perché', 1.5], ['perche', 1.4], ['sempre', 1.4],
    ['cosa', 1.3], ['bene', 1.3], ['allora', 1.4], ['così', 1.5], ['qui', 1.2],
    ['loro', 1.4], ['noi', 1.3], ['voi', 1.3], ['mio', 1.3], ['tuo', 1.3],
    ['suo', 1.3], ['gli', 1.4], ['nel', 1.3], ['nella', 1.4], ['sul', 1.4],
    ['sulla', 1.4], ['alla', 1.4], ['dal', 1.3], ['dalla', 1.4], ['abbiamo', 1.5],
    ['hanno', 1.5], ['stato', 1.4], ['stata', 1.4], ['può', 1.5]
  ]),
  nl: new Map([
    ['het', 1.4], ['een', 1.4], ['van', 1.4], ['dat', 1.3], ['niet', 1.5],
    ['voor', 1.4], ['met', 1.3], ['zijn', 1.4], ['maar', 1.4], ['ook', 1.4],
    ['aan', 1.4], ['naar', 1.4], ['deze', 1.4], ['wij', 1.4], ['ik', 1.3],
    ['hebben', 1.5], ['wordt', 1.4], ['worden', 1.5], ['geen', 1.4], ['nog', 1.4],
    ['wel', 1.4], ['dan', 1.1], ['als', 1.1], ['bij', 1.4], ['uit', 1.4],
    ['over', 1.1], ['door', 1.4], ['mijn', 1.4], ['jouw', 1.4], ['hun', 1.4],
    ['wat', 1.1], ['waar', 1.4], ['hoe', 1.4], ['hier', 1.1], ['daar', 1.4],
    ['nu', 1.1], ['toen', 1.4], ['omdat', 1.5], ['altijd', 1.5], ['heel', 1.4],
    ['kan', 1.2], ['moet', 1.4], ['gaan', 1.4], ['komt', 1.4], ['zegt', 1.4],
    ['die', 0.8], ['is', 0.8], ['de', 0.7]
  ]),
  pl: new Map([
    ['nie', 1.5], ['się', 1.5], ['sie', 1.2], ['jest', 1.5], ['jak', 1.4],
    ['tak', 1.4], ['ale', 1.3], ['czy', 1.5], ['dla', 1.5], ['tego', 1.5],
    ['tylko', 1.5], ['bardzo', 1.5], ['przez', 1.5], ['może', 1.5], ['już', 1.5],
    ['coś', 1.5], ['kto', 1.4], ['gdzie', 1.5], ['kiedy', 1.5], ['wszystko', 1.5],
    ['mam', 1.3], ['masz', 1.5], ['będzie', 1.5], ['był', 1.5], ['była', 1.5],
    ['było', 1.5], ['proszę', 1.5], ['dobrze', 1.5], ['teraz', 1.5], ['tutaj', 1.5],
    ['jeszcze', 1.5], ['zawsze', 1.5], ['nigdy', 1.5], ['można', 1.5], ['trzeba', 1.5],
    ['wiem', 1.5], ['chcę', 1.5], ['mamy', 1.4], ['który', 1.5], ['która', 1.5],
    ['ponieważ', 1.5], ['dlaczego', 1.5], ['przepraszam', 1.5], ['dziękuję', 1.5]
  ]),
  pt: new Map([
    ['não', 1.5], ['nao', 1.3], ['com', 1.3], ['uma', 1.3], ['para', 0.9],
    ['mais', 1.3], ['como', 0.9], ['isso', 1.5], ['muito', 1.5], ['está', 1.2],
    ['estão', 1.5], ['você', 1.5], ['voce', 1.4], ['pelo', 1.4], ['pela', 1.4],
    ['tem', 1.3], ['também', 1.5], ['fazer', 1.4], ['aqui', 1.3], ['onde', 1.3],
    ['quando', 1.4], ['porque', 1.3], ['tudo', 1.4], ['então', 1.5], ['agora', 1.4],
    ['ainda', 1.5], ['sempre', 1.3], ['nunca', 1.3], ['bem', 1.3], ['bom', 1.4],
    ['boa', 1.4], ['pode', 1.4], ['quero', 1.4], ['tenho', 1.4], ['esse', 1.4],
    ['essa', 1.4], ['este', 1.1], ['esta', 1.1], ['isto', 1.5], ['nos', 1.1],
    ['nós', 1.5], ['eles', 1.5], ['elas', 1.5], ['dos', 1.4], ['das', 1.4],
    ['num', 1.4], ['numa', 1.4], ['já', 1.5], ['só', 1.4], ['mas', 1.3]
  ])
};

const LATIN_DISTINCTIVE_RE = {
  de: /[äöüß]/g,
  es: /[ñ¿¡]/g,
  fr: /[œçàâêéèëîïôùûüÿ]/g,
  it: /[àèéìíîòóùú]/g,
  nl: /ij/g,
  pl: /[ąćęłńóśźż]/g,
  pt: /[ãõçáéíóúâêôà]/g
};

const LATIN_EXCLUSIVE_CHAR_BONUS = {
  de: /ß/g,
  es: /[ñ¿¡]/g,
  fr: /œ/g,
  pl: /[ąćęłńśźż]/g,
  pt: /[ãõ]/g
};

export function detectTextLanguage(text) {
  if (typeof text !== 'string') return null;
  const trimmed = text.trim();
  if (!trimmed) return null;

  // 1. Non-Latin script checks first (require >= 4 script chars)
  const arCount = (trimmed.match(/[\u0600-\u06FF]/g) || []).length;
  if (arCount >= 4) {
    return { language: 'ar', confidence: Math.min(1, 0.7 + arCount * 0.03), wordCount: arCount, scriptChars: arCount, isNonLatin: true };
  }

  const elCount = (trimmed.match(/[\u0370-\u03FF]/g) || []).length;
  if (elCount >= 4) {
    return { language: 'el', confidence: Math.min(1, 0.7 + elCount * 0.03), wordCount: elCount, scriptChars: elCount, isNonLatin: true };
  }

  const koCount = (trimmed.match(/[\uAC00-\uD7AF]/g) || []).length;
  if (koCount >= 4) {
    return { language: 'ko', confidence: Math.min(1, 0.7 + koCount * 0.03), wordCount: koCount, scriptChars: koCount, isNonLatin: true };
  }

  const kanaCount = (trimmed.match(/[\u3040-\u30FF]/g) || []).length;
  const hanCount = (trimmed.match(/[\u4E00-\u9FFF]/g) || []).length;
  if (kanaCount >= 4 || (kanaCount >= 1 && kanaCount + hanCount >= 4)) {
    const jaCount = kanaCount + hanCount;
    return { language: 'ja', confidence: Math.min(1, 0.7 + jaCount * 0.03), wordCount: jaCount, scriptChars: jaCount, isNonLatin: true };
  }
  if (hanCount >= 4) {
    return { language: 'zh', confidence: Math.min(1, 0.7 + hanCount * 0.03), wordCount: hanCount, scriptChars: hanCount, isNonLatin: true };
  }

  const viUniqueCount = (trimmed.match(/[ăđơưĂĐƠƯ\u1EA0-\u1EF9]/g) || []).length;
  const viScriptCount = (trimmed.match(/[ăâđêôơưĂÂĐÊÔƠƯ\u1EA0-\u1EF9]/g) || []).length;
  if (viUniqueCount >= 2 && viScriptCount >= 4) {
    return { language: 'vi', confidence: Math.min(1, 0.7 + viScriptCount * 0.03), wordCount: viScriptCount, scriptChars: viScriptCount, isNonLatin: true };
  }

  // 2. Latin-script stopword + distinctive character scoring
  const words = trimmed.toLowerCase().match(/[\p{L}]+(?:'[\p{L}]+)*/gu) || [];
  const alphaWords = words.filter((w) => /[\p{L}]/u.test(w));
  if (alphaWords.length < 4) {
    return null;
  }

  const scores = {};
  for (const lang of Object.keys(LATIN_STOPWORDS)) {
    let score = 0;
    const stopMap = LATIN_STOPWORDS[lang];
    for (const w of alphaWords) {
      const weight = stopMap.get(w);
      if (weight) {
        score += weight;
      }
    }

    const distRe = LATIN_DISTINCTIVE_RE[lang];
    if (distRe) {
      const hits = (trimmed.toLowerCase().match(distRe) || []).length;
      if (hits > 0) {
        score += Math.min(2.0, hits * 0.45);
      }
    }

    const exclRe = LATIN_EXCLUSIVE_CHAR_BONUS[lang];
    if (exclRe) {
      const exclHits = (trimmed.toLowerCase().match(exclRe) || []).length;
      if (exclHits > 0) {
        score += Math.min(3.0, exclHits * 1.1);
      }
    }

    scores[lang] = score;
  }

  let topLang = null;
  let topScore = 0;
  let secondScore = 0;

  for (const [lang, score] of Object.entries(scores)) {
    if (score > topScore) {
      secondScore = topScore;
      topScore = score;
      topLang = lang;
    } else if (score > secondScore) {
      secondScore = score;
    }
  }

  if (
    !topLang ||
    topScore < 2.5 ||
    topScore < secondScore * 1.45 ||
    topScore - secondScore < 1.5
  ) {
    return null;
  }

  const margin = topScore - secondScore;
  const confidence = Math.min(1, margin / Math.max(4, topScore));
  return {
    language: topLang,
    confidence,
    wordCount: alphaWords.length,
    isNonLatin: false
  };
}

// On an empty dictionary lookup, guess a different supported language from the surrounding text
// (zero-network: fast stopword detector first, then an optional fallback such as chrome.i18n.detectLanguage).
export async function detectLookupLanguage(text, currentLang, detectFallback = null) {
  const sample = String(text || '').trim();
  if (!sample) return '';
  const pick = (raw) => {
    const code = normalizeAudioLanguage(raw);
    return code && code !== currentLang && COHERE_EXPLICIT_LANGUAGES.has(code) ? code : '';
  };
  const fast = pick(detectTextLanguage(sample)?.language);
  if (fast) return fast;
  if (typeof detectFallback !== 'function') return '';
  try {
    const res = await detectFallback(sample);
    for (const item of res?.languages || []) {
      const code = pick(item?.language);
      if (code && (res.isReliable || (item?.percentage || 0) >= 50)) return code;
    }
  } catch {
    // Ignore detector errors on short/unusual strings
  }
  return '';
}
