// Isolated-world content script — handles messages from popup.js

chrome.runtime.onMessage.addListener((request, sender, sendResponse) => {
  if (request.action === 'ping') {
    sendResponse({ alive: true });
    return true;
  }

  // Primary: read __NEXT_DATA__ embedded in the page HTML
  if (request.action === 'getOrdersFromPage') {
    try {
      sendResponse(getOrdersFromPage());
    } catch (e) {
      sendResponse({ success: false, error: e.message });
    }
    return true;
  }

  // Fetch a Next.js server-side-data URL for subsequent pages
  if (request.action === 'fetchNextPage') {
    fetchNextPage(request.buildId, request.page)
      .then(r => sendResponse({ success: true, ...r }))
      .catch(e => sendResponse({ success: false, error: e.message }));
    return true;
  }

  // Generic page fetch using a known endpoint URL
  if (request.action === 'fetchPage') {
    fetchEndpointPage(request.endpoint, request.page)
      .then(r => sendResponse({ success: true, ...r }))
      .catch(e => sendResponse({ success: false, error: e.message }));
    return true;
  }

  // Return raw debug diagnostics
  if (request.action === 'diagnose') {
    runDiagnostics()
      .then(r => sendResponse(r))
      .catch(e => sendResponse({ error: e.message }));
    return true;
  }
});

// ── Read embedded Next.js data from the DOM ───────────────
function getOrdersFromPage() {
  const el = document.getElementById('__NEXT_DATA__');
  if (!el) {
    return { success: false, error: 'No __NEXT_DATA__ script tag found on this page. Make sure you are on zomato.com.' };
  }

  let nd;
  try { nd = JSON.parse(el.textContent); }
  catch (e) { return { success: false, error: 'Failed to parse page data: ' + e.message }; }

  const buildId = nd.buildId ?? null;
  const page    = nd.page   ?? null;
  const result  = searchForOrders(nd.props ?? {});

  return { success: true, buildId, page, orders: result.orders, totalCount: result.total };
}

function searchForOrders(root) {
  if (!root || typeof root !== 'object') return { orders: [], total: null };

  // Known shallow paths
  const candidateFns = [
    () => [root.pageProps?.orders, root.pageProps?.count],
    () => [root.pageProps?.data?.orders, root.pageProps?.data?.count],
    () => {
      const s = root.pageProps?.sections?.SECTION_USER_ORDER_HISTORY;
      return [s?.records, s?.count];
    },
    () => {
      const s = root.pageProps?.initialState?.orders;
      return [s, null];
    }
  ];

  for (const fn of candidateFns) {
    try {
      const [orders, total] = fn();
      if (Array.isArray(orders) && orders.length > 0) {
        return { orders: normalize(orders), total: total ?? null };
      }
    } catch (_) {}
  }

  // Deep recursive search (max depth 6)
  function deep(obj, depth) {
    if (depth > 6 || !obj || typeof obj !== 'object') return null;

    if (obj.SECTION_USER_ORDER_HISTORY?.records?.length > 0) {
      const h = obj.SECTION_USER_ORDER_HISTORY;
      return { orders: normalize(h.records), total: h.count ?? null };
    }

    if (Array.isArray(obj) && obj.length > 0) {
      const first = obj[0];
      if (first && (first.resInfo || first.restaurant || first.order_id || first.orderId)) {
        return { orders: normalize(obj), total: obj.length };
      }
    }

    for (const val of Object.values(obj)) {
      const found = deep(val, depth + 1);
      if (found) return found;
    }
    return null;
  }

  return deep(root, 0) ?? { orders: [], total: null };
}

// ── Fetch a Next.js data URL ──────────────────────────────
async function fetchNextPage(buildId, page) {
  const patterns = [
    `/orders.json`,
    `/profile.json`,
    `/user/orders.json`
  ].map(p => `https://www.zomato.com/_next/data/${buildId}${p}?page=${page}`);

  for (const url of patterns) {
    try {
      const resp = await fetch(url, { credentials: 'include', headers: { Accept: 'application/json' } });
      if (!resp.ok) continue;
      const data = await resp.json();
      const result = searchForOrders(data.pageProps ?? data);
      if (result.orders.length > 0 || result.total === 0) return result;
    } catch (_) {}
  }
  throw new Error('Next.js data fetch failed for page ' + page);
}

// ── Generic endpoint page fetch ───────────────────────────
async function fetchEndpointPage(endpoint, page) {
  const url = endpoint.includes('?')
    ? endpoint.replace(/([?&]page=)\d+/, `$1${page}`) + (endpoint.includes('page=') ? '' : `&page=${page}`)
    : `${endpoint}?page=${page}`;

  const resp = await fetch(url, {
    credentials: 'include',
    headers: {
      Accept: 'application/json, text/plain, */*',
      'x-zomato-csrft': getCsrfToken(),
      'x-requested-with': 'XMLHttpRequest',
      Referer: 'https://www.zomato.com/orders'
    }
  });

  if (resp.status === 401 || resp.status === 403) throw new Error('Session expired — please log in to Zomato.');
  if (!resp.ok) throw new Error(`HTTP ${resp.status}`);

  const data = await resp.json();
  return parseSchema(data);
}

function parseSchema(data) {
  const hist = data?.sections?.SECTION_USER_ORDER_HISTORY;
  if (hist) return { orders: normalize(hist.records ?? []), total: hist.count ?? null };
  if (Array.isArray(data?.orders)) return { orders: normalize(data.orders), total: data.count ?? data.total ?? null };
  if (Array.isArray(data?.data?.orders)) return { orders: normalize(data.data.orders), total: data.data.count ?? null };
  if (Array.isArray(data)) return { orders: normalize(data), total: data.length };
  return { orders: [], total: null };
}

// ── Diagnostics ───────────────────────────────────────────
async function runDiagnostics() {
  const info = {
    url:        location.href,
    loggedIn:   !!document.cookie.match(/zomato_uid|user_id|at=|csrft=/),
    hasNextData: !!document.getElementById('__NEXT_DATA__'),
    nextDataPreview: null,
    fetchTest: null
  };

  try {
    const el = document.getElementById('__NEXT_DATA__');
    if (el) info.nextDataPreview = el.textContent.slice(0, 300);
  } catch (_) {}

  try {
    const resp = await fetch('/webroutes/user/orders?page=1', { credentials: 'include' });
    info.fetchTest = { status: resp.status, ok: resp.ok };
  } catch (e) {
    info.fetchTest = { error: e.message };
  }

  return info;
}

// ── Normalise raw order objects ───────────────────────────
function normalize(raw) {
  return raw.map(o => ({
    id:         o.order_id ?? o.orderId ?? o.id ?? null,
    restaurant: o?.resInfo?.name ?? o?.restaurant?.name ?? o?.res_name ?? o?.restaurantName ?? 'Unknown Restaurant',
    amount:     extractAmt(o),
    date:       o?.order_time ?? o?.created_at ?? o?.orderDate ?? o?.order_date ?? o?.placed_at ?? null,
    cancelled:  isCancelled(o)
  }));
}

function extractAmt(o) {
  const r = o?.paymentInfo?.totalAmount ?? o?.paymentInfo?.payableAmount
         ?? o?.payment_info?.total_amount ?? o?.totalCost ?? o?.total_amount
         ?? o?.bill_total ?? o?.amount ?? 0;
  return parseFloat(String(r).replace(/[^0-9.]/g, '')) || 0;
}

function isCancelled(o) {
  if (o?.isOrderCancelled === true) return true;
  const s = (o?.orderStatusString ?? o?.status?.title ?? o?.order_status ?? '').toLowerCase();
  return s.includes('cancel');
}

function getCsrfToken() {
  const m = document.cookie.match(/(?:^|;\s*)csrft=([^;]+)/);
  if (m) return decodeURIComponent(m[1]);
  const meta = document.querySelector('meta[name="csrf-token"]');
  return meta?.getAttribute('content') ?? '';
}
