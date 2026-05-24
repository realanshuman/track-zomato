// Runs in the page's MAIN JS context (document_start).
// Patches window.fetch to silently capture Zomato's own order API responses.
(function () {
  if (window.__TZ_INSTALLED__) return;
  window.__TZ_INSTALLED__ = true;
  window.__TZ_PAGES__     = [];   // raw JSON from each captured response
  window.__TZ_ENDPOINT__  = null; // first order-related URL seen
  window.__TZ_DONE__      = false;

  const _fetch = window.fetch.bind(window);

  window.fetch = async function (...args) {
    const url = typeof args[0] === 'string' ? args[0] : (args[0]?.url ?? '');
    const res = await _fetch(...args);

    // Only intercept calls that look like order-history endpoints
    if (/order/i.test(url) && !/\.(png|jpg|svg|css|woff)/i.test(url)) {
      try {
        const clone = res.clone();
        const text  = await clone.text();
        const json  = JSON.parse(text);
        window.__TZ_PAGES__.push({ url, data: json });
        if (!window.__TZ_ENDPOINT__) window.__TZ_ENDPOINT__ = url;
      } catch (_) { /* not JSON or not useful */ }
    }

    return res;
  };
})();
