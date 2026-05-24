// Isolated-world content script — handles messages from popup.js

chrome.runtime.onMessage.addListener((request, sender, sendResponse) => {
  if (request.action === 'ping') {
    sendResponse({ alive: true });
    return true;
  }

  // Fetch a specific page of orders once we know the real endpoint
  if (request.action === 'fetchPage') {
    fetchOnePage(request.endpoint, request.page)
      .then(r => sendResponse({ success: true, ...r }))
      .catch(e => sendResponse({ success: false, error: e.message }));
    return true;
  }
});

async function fetchOnePage(endpoint, page) {
  // Build URL: replace page param if present, otherwise append
  let url;
  if (/[?&]page=\d+/.test(endpoint)) {
    url = endpoint.replace(/([?&]page=)\d+/, `$1${page}`);
  } else {
    const sep = endpoint.includes('?') ? '&' : '?';
    url = `${endpoint}${sep}page=${page}`;
  }

  const resp = await fetch(url, {
    credentials: 'include',
    headers: {
      Accept: 'application/json, text/plain, */*',
      'x-zomato-csrft': getCsrfToken(),
      'x-requested-with': 'XMLHttpRequest',
      Referer: 'https://www.zomato.com/orders'
    }
  });

  if (resp.status === 401 || resp.status === 403) {
    throw new Error('Session expired — please log in to Zomato again.');
  }
  if (!resp.ok) {
    throw new Error(`HTTP ${resp.status}`);
  }

  const data = await resp.json();
  return parseSchema(data);
}

function parseSchema(data) {
  const hist = data?.sections?.SECTION_USER_ORDER_HISTORY;
  if (hist) return { orders: normalize(hist.records ?? []), total: hist.count ?? null };

  if (Array.isArray(data?.orders))
    return { orders: normalize(data.orders), total: data.count ?? data.total ?? null };

  if (Array.isArray(data?.data?.orders))
    return { orders: normalize(data.data.orders), total: data.data.count ?? null };

  if (Array.isArray(data)) return { orders: normalize(data), total: data.length };

  return { orders: [], total: null };
}

function normalize(raw) {
  return raw.map(o => ({
    id:         o.order_id ?? o.orderId ?? o.id ?? null,
    restaurant: o?.resInfo?.name ?? o?.restaurant?.name ?? o?.res_name ?? o?.restaurantName ?? 'Unknown Restaurant',
    amount:     extractAmt(o),
    date:       o?.order_time ?? o?.created_at ?? o?.orderDate ?? o?.order_date ?? o?.placed_at ?? null,
    cancelled:  isCancelled(o),
    items:      extractItems(o)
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

function extractItems(o) {
  const it = o?.items ?? o?.order_items ?? o?.itemString ?? [];
  if (typeof it === 'string') return it;
  if (Array.isArray(it)) return it.map(i => i?.name ?? i?.item_name ?? '').filter(Boolean).join(', ');
  return '';
}

function getCsrfToken() {
  const m = document.cookie.match(/(?:^|;\s*)csrft=([^;]+)/);
  if (m) return decodeURIComponent(m[1]);
  const meta = document.querySelector('meta[name="csrf-token"]');
  if (meta) return meta.getAttribute('content') ?? '';
  try { if (window.__CSRF_TOKEN__) return window.__CSRF_TOKEN__; } catch (_) {}
  return '';
}
