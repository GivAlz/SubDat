// Did a tab navigation leave the page being transcribed? Hash and query changes on the
// same page (time params, tracking params) keep it; on YouTube only the video id counts,
// so SPA navigation to another video is a change. Pure: tested by scripts/test_media_nav.mjs.

function youtubeVideoId(url) {
  const host = url.hostname.replace(/^www\.|^m\./, '');
  if (host === 'youtu.be') return url.pathname.split('/')[1] || null;
  if (host !== 'youtube.com' && !host.endsWith('.youtube.com')) return null;
  if (url.pathname === '/watch' || url.pathname.startsWith('/watch/')) return url.searchParams.get('v');
  const shorts = url.pathname.match(/^\/(?:shorts|live|embed)\/([^/?#]+)/);
  return shorts ? shorts[1] : null;
}

export function mediaPageChanged(prevUrl, nextUrl) {
  if (!prevUrl || !nextUrl) return false; // nothing to compare against
  let prev;
  let next;
  try {
    prev = new URL(prevUrl);
    next = new URL(nextUrl);
  } catch {
    return prevUrl !== nextUrl;
  }
  const prevId = youtubeVideoId(prev);
  const nextId = youtubeVideoId(next);
  if (prevId || nextId) return prevId !== nextId;
  const host = (u) => u.hostname.replace(/^www\./, '');
  const path = (u) => u.pathname.replace(/\/+$/, '');
  return host(prev) !== host(next) || path(prev) !== path(next);
}
