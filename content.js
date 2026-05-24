// Runs on zomato.com — fetches all order history via Zomato's internal API

const ENDPOINTS = [
  'https://www.zomato.com/webroutes/user/orders',
  'https://www.zomato.com/api/v1/user/orders'
];

chrome.runtime.onMessage.addListener((request, sender, sendResponse) => {
  if (request.action === 'ping') {
    sendResponse({ alive: true });
    return true;
  }

  if (request.action === 'fetchOrders') {
    fetchAllOrders((progress) => {
      try {
        chrome.runtime.sendMessage({ action: 'fetchProgress', ...progress });
      } catch (_) {}
    })
      .then(result => sendResponse({ success: true, ...result }))
      .catch(err => sendResponse({ success: false, error: err.message }));
    return true;
  }
});

async function fetchAllOrders(onProgress) {
  const allOrders = [];
  let page = 1;
  let totalCount = null;
  let endpoint = null;

  // Find a working endpoint
  for (const ep of ENDPOINTS) {
    try {
      const resp = await fetchPage(ep, 1);
      if (resp.orders.length > 0 || resp.total === 0) {
        endpoint = ep;
        if (resp.total != null) totalCount = resp.total;
        allOrders.push(...resp.orders);
        page = 2;
        onProgress({ page: 1, found: allOrders.length, total: totalCount });
        break;
      }
    } catch (e) {
      if (e.message.includes('logged in')) throw e;
      continue;
    }
  }

  if (endpoint === null) {
    throw new Error(
      'Unable to fetch order data. Make sure you are logged in to Zomato and try again.'
    );
  }

  // Fetch remaining pages
  while (true) {
    if (totalCount != null && allOrders.length >= totalCount) break;

    try {
      const resp = await fetchPage(endpoint, page);
      if (!resp.orders || resp.orders.length === 0) break;

      allOrders.push(...resp.orders);
      if (resp.total != null) totalCount = resp.total;
      onProgress({ page, found: allOrders.length, total: totalCount });
      page++;

      await sleep(350);
    } catch (_) {
      break;
    }
  }

  return { orders: allOrders, total: totalCount ?? allOrders.length };
}

async function fetchPage(endpoint, page) {
  const url = `${endpoint}?page=${page}`;

  const resp = await fetch(url, {
    method: 'GET',
    credentials: 'include',
    headers: {
      Accept: 'application/json, text/plain, */*',
      'x-zomato-csrft': getCsrfToken()
    }
  });

  if (resp.status === 401 || resp.status === 403) {
    throw new Error('Not logged in to Zomato. Please log in and try again.');
  }

  if (!resp.ok) throw new Error(`API error ${resp.status}`);

  const data = await resp.json();
  return parseResponseSchema(data);
}

function parseResponseSchema(data) {
  // Schema 1 — { sections: { SECTION_USER_ORDER_HISTORY: { records, count } } }
  const hist = data?.sections?.SECTION_USER_ORDER_HISTORY;
  if (hist) {
    return { orders: normalizeOrders(hist.records ?? []), total: hist.count ?? null };
  }

  // Schema 2 — { orders: [], count: N }
  if (Array.isArray(data?.orders)) {
    return { orders: normalizeOrders(data.orders), total: data.count ?? data.total ?? null };
  }

  // Schema 3 — { data: { orders: [] } }
  if (Array.isArray(data?.data?.orders)) {
    return {
      orders: normalizeOrders(data.data.orders),
      total: data.data.count ?? null
    };
  }

  // Schema 4 — direct array
  if (Array.isArray(data)) {
    return { orders: normalizeOrders(data), total: data.length };
  }

  return { orders: [], total: 0 };
}

function normalizeOrders(raw) {
  return raw.map(o => ({
    id: o.order_id ?? o.orderId ?? o.id ?? null,
    restaurant: extractRestaurantName(o),
    amount: extractAmount(o),
    date: extractDate(o),
    cancelled: extractCancelled(o),
    items: extractItems(o)
  }));
}

function extractRestaurantName(o) {
  return (
    o?.resInfo?.name ??
    o?.restaurant?.name ??
    o?.res_name ??
    o?.restaurantName ??
    o?.restaurant_name ??
    'Unknown Restaurant'
  );
}

function extractAmount(o) {
  const raw =
    o?.paymentInfo?.totalAmount ??
    o?.paymentInfo?.payableAmount ??
    o?.payment_info?.total_amount ??
    o?.totalCost ??
    o?.total_amount ??
    o?.bill_total ??
    o?.amount ??
    0;
  return parseFloat(String(raw).replace(/[^0-9.]/g, '')) || 0;
}

function extractDate(o) {
  return (
    o?.order_time ??
    o?.created_at ??
    o?.orderDate ??
    o?.order_date ??
    o?.placed_at ??
    o?.timestamp ??
    null
  );
}

function extractCancelled(o) {
  if (o?.isOrderCancelled === true) return true;
  const s = (
    o?.orderStatusString ??
    o?.status?.title ??
    o?.order_status ??
    o?.state ??
    ''
  ).toLowerCase();
  return s.includes('cancel');
}

function extractItems(o) {
  const it = o?.items ?? o?.order_items ?? o?.itemString ?? [];
  if (typeof it === 'string') return it;
  if (Array.isArray(it)) {
    return it
      .map(i => i?.name ?? i?.item_name ?? i?.title ?? '')
      .filter(Boolean)
      .join(', ');
  }
  return '';
}

function getCsrfToken() {
  const m = document.cookie.match(/(?:^|;\s*)csrft=([^;]+)/);
  if (m) return decodeURIComponent(m[1]);

  const meta = document.querySelector('meta[name="csrf-token"]');
  if (meta) return meta.getAttribute('content') ?? '';

  try {
    if (window.__CSRF_TOKEN__) return window.__CSRF_TOKEN__;
    if (window.pageData?.csrft) return window.pageData.csrft;
  } catch (_) {}

  return '';
}

function sleep(ms) {
  return new Promise(r => setTimeout(r, ms));
}
