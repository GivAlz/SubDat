/**
 * SubDat interface strings, exposed as globalThis.__subdatI18n. Every user-visible text lives in
 * _locales/<lang>/messages.json (Chrome's format; "$1".."$9" are substitutions, "$$" a literal $).
 * A classic script without import/export, so the same file loads in extension pages (<script>),
 * content scripts (executeScript files) and the service worker (`import '../i18n.js'`).
 *
 * settings.uiLang: 'auto' (default) follows the browser through chrome.i18n, synchronously. A
 * language code loads that messages.json (`ready`); a key missing there falls back to chrome.i18n.
 * Content scripts can't fetch extension files, so they ask the service worker (I18N_MESSAGES).
 *
 * Pages: data-i18n="key" (text), data-i18n-title / -placeholder / -aria-label (attributes),
 * data-i18n-rich="key" (a message whose $1, $2... are the element's own child elements: a <b>, a <code>),
 * <select data-i18n-langs> (option values are language codes; "native" names each in its own
 * language), then apply(). onChange(fn) runs after the interface language changes.
 */
(() => {
  if (globalThis.__subdatI18n) return;

  const UI_LANGS = ['en', 'de', 'fr', 'it', 'es'];
  const hasChrome = typeof chrome !== 'undefined' && Boolean(chrome.i18n);
  const listeners = new Set();
  let lang = 'en';
  let dict = null; // messages.json of an explicit uiLang (or set by tests); null: chrome.i18n

  const resolve = (pref) => {
    const code = pref && pref !== 'auto'
      ? pref
      : hasChrome
        ? chrome.i18n.getUILanguage()
        : (globalThis.navigator?.language || 'en');
    const base = String(code).slice(0, 2).toLowerCase();
    return UI_LANGS.includes(base) ? base : 'en';
  };
  lang = resolve('auto');

  const fill = (msg, subs) => msg.replace(/\$(\$|[1-9])/g, (_, c) => (c === '$' ? '$' : subs[c - 1] ?? ''));

  function lookup(key, subs) {
    const own = dict?.[key]?.message;
    if (own != null) return fill(own, subs);
    return hasChrome ? chrome.i18n.getMessage(key, subs) : '';
  }

  // The text for key; a missing key shows as itself, so it is easy to spot.
  function t(key, ...subs) {
    const s = subs.flat().map(String);
    return lookup(key, s) || key;
  }

  // Counted text: key_one, key_other... by the interface language's plural rules; _other when a form is missing.
  function tn(key, n, ...subs) {
    const s = [n, ...subs].flat().map(String);
    const form = new Intl.PluralRules(lang).select(Number(n));
    return lookup(`${key}_${form}`, s) || lookup(`${key}_other`, s) || key;
  }

  // A message whose $1, $2... are elements (a <b>, a <code>): strings and those nodes, for append().
  function rich(key, ...els) {
    return t(key, ...els.map((_, i) => `\u0001${i}\u0001`)).split(/\u0001(\d)\u0001/).map((x, i) => (i % 2 ? els[x] : x));
  }

  // A language's name in the interface language (or in inLang), first letter capitalised.
  function langName(code, inLang = lang) {
    let name = code;
    try {
      name = new Intl.DisplayNames([inLang], { type: 'language' }).of(code) || code;
    } catch {}
    return name.charAt(0).toLocaleUpperCase(inLang) + name.slice(1);
  }

  function apply(root = document) {
    if (root === document) document.documentElement.lang = lang;
    for (const el of root.querySelectorAll('[data-i18n],[data-i18n-title],[data-i18n-placeholder],[data-i18n-aria-label]')) {
      const d = el.dataset;
      if (d.i18n) el.textContent = t(d.i18n);
      if (d.i18nTitle) el.title = t(d.i18nTitle);
      if (d.i18nPlaceholder) el.placeholder = t(d.i18nPlaceholder);
      if (d.i18nAriaLabel) el.setAttribute('aria-label', t(d.i18nAriaLabel));
    }
    for (const el of root.querySelectorAll('[data-i18n-rich]')) el.replaceChildren(...rich(el.dataset.i18nRich, ...el.children));
    for (const select of root.querySelectorAll('select[data-i18n-langs]')) {
      const native = select.dataset.i18nLangs === 'native';
      for (const o of select.options) {
        if (o.dataset.i18n) continue;
        o.textContent = native ? langName(o.value, o.value) : `${langName(o.value)} (${o.value})`;
      }
    }
  }

  const isHttpPage = () => /^https?:$/.test(globalThis.location?.protocol || '');

  const fetchMessages = (code) => {
    if (globalThis.location?.protocol === 'chrome-extension:') {
      return fetch(chrome.runtime.getURL(`_locales/${code}/messages.json`)).then((r) => r.json());
    }
    if (isHttpPage()) {
      return fetch(`/_locales/${code}/messages.json`).then((r) => r.json());
    }
    return chrome.runtime.sendMessage({ type: 'I18N_MESSAGES', lang: code });
  };

  async function load(pref) {
    const next = resolve(pref);
    const explicit = Boolean(pref) && pref !== 'auto';
    dict = (explicit || (!hasChrome && isHttpPage())) ? await fetchMessages(next).catch(() => null) : null;
    lang = next;
    for (const fn of listeners) {
      try {
        fn(lang);
      } catch {}
    }
  }

  let ready = Promise.resolve();
  if (hasChrome && chrome.storage?.local) {
    ready = chrome.storage.local.get('settings').then((s) => load(s.settings?.uiLang)).catch(() => {});
    chrome.storage.onChanged.addListener((changes, area) => {
      if (area !== 'local' || !changes.settings) return;
      const next = changes.settings.newValue?.uiLang;
      if (next !== changes.settings.oldValue?.uiLang) load(next);
    });
  } else if (!hasChrome && isHttpPage()) {
    const saved = (() => {
      try { return globalThis.localStorage?.getItem('subdat.uiLang') || 'auto'; } catch { return 'auto'; }
    })();
    ready = load(saved);
  }

  globalThis.__subdatI18n = {
    UI_LANGS,
    t,
    tn,
    rich,
    langName,
    apply,
    ready,
    lang: () => lang,
    setLang: (pref) => {
      if (!hasChrome) {
        try { globalThis.localStorage?.setItem('subdat.uiLang', pref); } catch {}
      }
      return load(pref);
    },
    onChange: (fn) => listeners.add(fn),
    // Node tests: serve strings from a parsed messages.json.
    useMessages: (messages, code = 'en') => {
      dict = messages;
      lang = code;
    }
  };
})();
