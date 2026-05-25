// MAIN-world script (document_start). Intercepts fetch + XHR so that
// even if __NEXT_DATA__ has no orders, any client-side API call is captured.
(function () {
  if (window.__TZ_INSTALLED__) return;
  window.__TZ_INSTALLED__ = true;
  window.__TZ_PAGES__     = [];
  window.__TZ_ENDPOINT__  = null;

  function capture(url, json) {
    if (!json || typeof json !== 'object') return;
    if (!/order/i.test(url) || /\.(png|jpg|svg|css|woff)/i.test(url)) return;
    window.__TZ_PAGES__.push({ url, data: json });
    if (!window.__TZ_ENDPOINT__) window.__TZ_ENDPOINT__ = url;
  }

  // ── Patch fetch ─────────────────────────────────────────
  const _fetch = window.fetch.bind(window);
  window.fetch = async function (...args) {
    const url = typeof args[0] === 'string' ? args[0] : (args[0]?.url ?? '');
    const res = await _fetch(...args);
    try { capture(url, await res.clone().json()); } catch (_) {}
    return res;
  };

  // ── Patch XHR ───────────────────────────────────────────
  const _XHR  = window.XMLHttpRequest;
  function PatchedXHR() {
    const xhr = new _XHR();
    let _url  = '';
    const origOpen = xhr.open.bind(xhr);
    xhr.open = function (m, u, ...rest) { _url = u; return origOpen(m, u, ...rest); };
    xhr.addEventListener('load', function () {
      try { capture(_url, JSON.parse(this.responseText)); } catch (_) {}
    });
    return xhr;
  }
  PatchedXHR.prototype = _XHR.prototype;
  window.XMLHttpRequest = PatchedXHR;
})();
