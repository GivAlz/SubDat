/**
 * Option (Alt) + double-click a word on any web page: asks the service worker to look up the
 * selection (PAGE_LOOKUP_REQUEST -> the card, overlay.js PAGE_WORD_LOOKUP). Registered on every site
 * only while the popup's "Option + double-click" setting is on (it needs access to all websites).
 */
(() => {
  if (window.__subdatPageDblclick) return;
  window.__subdatPageDblclick = true;
  addEventListener('dblclick', (e) => {
    if (!e.altKey || e.ctrlKey || e.metaKey) return;
    // Option may keep the browser from selecting: a caret under the pointer then (overlay.js takes its word).
    const sel = getSelection();
    if (sel && !sel.toString().trim()) {
      const caret = document.caretRangeFromPoint?.(e.clientX, e.clientY);
      if (!caret) return;
      sel.removeAllRanges();
      sel.addRange(caret);
    }
    try {
      chrome.runtime.sendMessage({ type: 'PAGE_LOOKUP_REQUEST' }).catch(() => {});
    } catch {
      // Extension reloaded: this copy is orphaned until the page reloads
    }
  }, true);
})();
