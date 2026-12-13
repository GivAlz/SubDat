/**
 * Embedded players keep the <video> in a cross-origin iframe (e.g. iene.mediaset.it
 * embeds static3.mediasetplay.mediaset.it). The MSE hook runs inside that frame and
 * relays audio segments and video state to the overlay in the top frame, so the
 * extension needs host access to the player's site as well.
 */

// Origin patterns of embedded cross-origin player iframes in the top frame, so the popup
// can request access to them too. Needs host access to the top frame.
// ponytail: "large + allowfullscreen" heuristic; ad iframes rarely allow fullscreen.
export async function findPlayerFrameOrigins(tabId) {
  try {
    const [res] = await chrome.scripting.executeScript({
      target: { tabId },
      func: () => {
        const origins = new Set();
        for (const f of document.querySelectorAll('iframe')) {
          const r = f.getBoundingClientRect();
          // closest(): <amp-iframe allowfullscreen> wraps the real iframe
          const allowsFullscreen = Boolean(f.closest('[allowfullscreen]')) || /fullscreen/.test(f.allow || '');
          if (r.width < 320 || r.height < 180 || !allowsFullscreen) continue;
          try {
            const u = new URL(f.src, location.href);
            if (/^https?:$/.test(u.protocol) && u.origin !== location.origin) {
              origins.add(`${u.protocol}//${u.hostname}/*`);
            }
          } catch {
            // Ignore unparsable src
          }
        }
        return [...origins];
      }
    });
    return Array.isArray(res?.result) ? res.result : [];
  } catch {
    return [];
  }
}
