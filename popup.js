// ── Constants ────────────────────────────────────────────
const STORAGE_KEY = 'zomatoAnalysis';
const ORDERS_URL  = 'https://www.zomato.com/orders';

// ── Boot ─────────────────────────────────────────────────
document.addEventListener('DOMContentLoaded', async () => {
  wireBtns();
  const stored = await chrome.storage.local.get(STORAGE_KEY);
  if (stored[STORAGE_KEY]) {
    showResults(stored[STORAGE_KEY].stats, stored[STORAGE_KEY].lastUpdated);
  } else {
    showLanding();
  }
});

function wireBtns() {
  document.getElementById('analyze-btn').addEventListener('click', startAnalysis);
  document.getElementById('retry-btn').addEventListener('click', showLanding);
  document.getElementById('refresh-btn').addEventListener('click', startAnalysis);
  document.getElementById('clear-btn').addEventListener('click', clearData);
}

function showLanding() {
  showView('landing');
}

async function clearData() {
  await chrome.storage.local.remove(STORAGE_KEY);
  showLanding();
}

// ── Analysis flow ─────────────────────────────────────────
//
// 1. Open https://www.zomato.com/orders in a background tab.
// 2. injected.js (MAIN world, document_start) has already patched window.fetch
//    so every API call Zomato makes is silently captured into window.__TZ_PAGES__.
// 3. After the page settles we read __TZ_PAGES__ and __TZ_ENDPOINT__ via
//    chrome.scripting.executeScript (world: MAIN).
// 4. If Zomato loaded page 1, we use the captured endpoint to fetch the
//    remaining pages from the content script (same-origin, no CORS).
// 5. Normalise → analyse → display.

async function startAnalysis() {
  showView('loading');
  setLoading('Opening your Zomato orders page…', 5);

  let helperTabId = null;

  try {
    // ── Step 1: open background tab ───────────────────────
    const helperTab = await chrome.tabs.create({ url: ORDERS_URL, active: false });
    helperTabId = helperTab.id;

    setLoading('Loading order history — please wait…', 10);

    // ── Step 2: wait for page to finish loading ───────────
    await waitForTabLoad(helperTabId, 30_000);

    // Extra settle time for Zomato's React/Next.js to fire its API calls
    await sleep(3000);

    setLoading('Reading captured data…', 35);

    // ── Step 3: read what injected.js captured ─────────────
    const { pages, endpoint, installed } = await readPageContext(helperTabId);

    if (!installed) {
      throw new Error(
        'The page interceptor did not load.\n\n' +
        'Make sure you loaded the extension with Developer Mode enabled, then reload the extension and try again.'
      );
    }

    if (!pages.length || !endpoint) {
      throw new Error(
        'No order data was captured.\n\n' +
        'Please make sure you are logged in to Zomato. ' +
        'If you just logged in, wait a few seconds and try again.'
      );
    }

    // ── Step 4: extract page-1 orders ─────────────────────
    let allOrders = extractFromPages(pages);
    const totalCount = getTotalFromPages(pages);

    setLoading(`Found ${allOrders.length} orders…`, 45);

    // ── Step 5: fetch remaining pages via content script ──
    if (totalCount && allOrders.length < totalCount) {
      let page = 2;
      while (allOrders.length < totalCount) {
        const pct = 45 + Math.round((allOrders.length / totalCount) * 45);
        setLoading(`Fetching orders… ${allOrders.length} / ${totalCount}`, pct);

        const resp = await chrome.tabs.sendMessage(helperTabId, {
          action: 'fetchPage',
          endpoint,
          page
        });

        if (!resp.success || !resp.orders || resp.orders.length === 0) break;

        allOrders = allOrders.concat(resp.orders);
        page++;
        await sleep(350);
      }
    }

    // ── Step 6: close helper tab ───────────────────────────
    chrome.tabs.remove(helperTabId).catch(() => {});
    helperTabId = null;

    if (!allOrders.length) {
      throw new Error(
        'No orders found in your account, or they could not be parsed.\n\n' +
        'If you have orders on Zomato, please try again. ' +
        'If the issue persists, use the Web App fallback (webapp/index.html).'
      );
    }

    setLoading('Analysing your spending…', 96);
    await sleep(300);

    const stats = analyzeOrders(allOrders);
    const lastUpdated = new Date().toISOString();
    await chrome.storage.local.set({ [STORAGE_KEY]: { stats, lastUpdated } });
    showResults(stats, lastUpdated);

  } catch (err) {
    if (helperTabId) chrome.tabs.remove(helperTabId).catch(() => {});
    showError(err.message || 'An unexpected error occurred.');
  }
}

// ── Helper-tab utilities ──────────────────────────────────

function waitForTabLoad(tabId, timeoutMs) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      chrome.tabs.onUpdated.removeListener(listener);
      reject(new Error('Zomato took too long to load. Check your internet connection and try again.'));
    }, timeoutMs);

    const listener = (id, info) => {
      if (id === tabId && info.status === 'complete') {
        clearTimeout(timer);
        chrome.tabs.onUpdated.removeListener(listener);
        resolve();
      }
    };

    chrome.tabs.onUpdated.addListener(listener);

    // Race: tab might already be complete
    chrome.tabs.get(tabId, tab => {
      if (tab?.status === 'complete') {
        clearTimeout(timer);
        chrome.tabs.onUpdated.removeListener(listener);
        resolve();
      }
    });
  });
}

async function readPageContext(tabId) {
  try {
    const [res] = await chrome.scripting.executeScript({
      target: { tabId },
      world: 'MAIN',
      func: () => JSON.stringify({
        pages:     window.__TZ_PAGES__    || [],
        endpoint:  window.__TZ_ENDPOINT__ || null,
        installed: !!window.__TZ_INSTALLED__
      })
    });
    return JSON.parse(res.result || '{}');
  } catch (e) {
    return { pages: [], endpoint: null, installed: false };
  }
}

// ── Order extraction ──────────────────────────────────────

function extractFromPages(pages) {
  const orders = [];
  for (const { data } of pages) {
    const parsed = parseSchema(data);
    orders.push(...parsed.orders);
  }
  return orders;
}

function getTotalFromPages(pages) {
  for (const { data } of pages) {
    const parsed = parseSchema(data);
    if (parsed.total != null) return parsed.total;
  }
  return null;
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
    id:        o.order_id ?? o.orderId ?? o.id ?? null,
    restaurant: o?.resInfo?.name ?? o?.restaurant?.name ?? o?.res_name ?? o?.restaurantName ?? 'Unknown Restaurant',
    amount:    extractAmt(o),
    date:      o?.order_time ?? o?.created_at ?? o?.orderDate ?? o?.order_date ?? o?.placed_at ?? null,
    cancelled: isCancelled(o)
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

// ── Analysis engine ───────────────────────────────────────
function analyzeOrders(orders) {
  const delivered = orders.filter(o => !o.cancelled && o.amount > 0);
  const cancelled = orders.filter(o => o.cancelled);

  const totalSpend  = sum(delivered, o => o.amount);
  const totalOrders = delivered.length;
  const avgOrder    = totalOrders > 0 ? totalSpend / totalOrders : 0;

  const bySpend = {}, byOrders = {};
  delivered.forEach(o => {
    const n = o.restaurant;
    bySpend[n]  = bySpend[n]  ?? { name: n, spend: 0, orders: 0 };
    byOrders[n] = byOrders[n] ?? { name: n, spend: 0, orders: 0 };
    bySpend[n].spend += o.amount;  bySpend[n].orders++;
    byOrders[n].orders++;          byOrders[n].spend += o.amount;
  });

  const topBySpend  = Object.values(bySpend).sort((a, b) => b.spend - a.spend).slice(0, 5);
  const topByOrders = Object.values(byOrders).sort((a, b) => b.orders - a.orders).slice(0, 5);

  const dates = delivered.map(o => o.date ? new Date(o.date) : null).filter(d => d && !isNaN(d.getTime()));
  const firstOrder = dates.length ? new Date(Math.min(...dates.map(d => d.getTime()))) : null;
  const lastOrder  = dates.length ? new Date(Math.max(...dates.map(d => d.getTime()))) : null;

  const now = new Date();
  const thisYearSpend  = delivered.filter(o => o.date && new Date(o.date).getFullYear() === now.getFullYear()).reduce((a, o) => a + o.amount, 0);
  const thisMonthSpend = delivered.filter(o => { if (!o.date) return false; const d = new Date(o.date); return d.getFullYear() === now.getFullYear() && d.getMonth() === now.getMonth(); }).reduce((a, o) => a + o.amount, 0);

  const recentOrders = [...delivered].sort((a, b) => (b.date ? new Date(b.date).getTime() : 0) - (a.date ? new Date(a.date).getTime() : 0)).slice(0, 5);

  return {
    totalSpend, totalOrders, avgOrder, thisYearSpend, thisMonthSpend,
    topBySpend, topByOrders, firstOrder, lastOrder, recentOrders,
    cancelledCount: cancelled.length,
    restaurantCount: Object.keys(bySpend).length
  };
}

// ── Render results ────────────────────────────────────────
function showResults(s, lastUpdated) {
  showView('results');

  setText('stat-total',      inr(s.totalSpend));
  setText('stat-orders',     s.totalOrders.toLocaleString('en-IN'));
  setText('stat-avg',        inr(s.avgOrder));
  setText('stat-month',      inr(s.thisMonthSpend));
  setText('stat-year',       inr(s.thisYearSpend));
  setText('first-order',     fmtDate(s.firstOrder));
  setText('last-order',      fmtDate(s.lastOrder));
  setText('rest-count',      s.restaurantCount.toString());
  setText('cancelled-count', s.cancelledCount.toString());

  renderBars('top-by-spend',  s.topBySpend,  r => inr(r.spend),   r => `${r.orders} orders`, r => r.spend,  s.topBySpend[0]?.spend   ?? 1);
  renderBars('top-by-orders', s.topByOrders, r => `${r.orders}×`, r => inr(r.spend),         r => r.orders, s.topByOrders[0]?.orders ?? 1);
  renderRecent(s.recentOrders);

  if (lastUpdated) setText('last-updated', 'Updated ' + timeAgo(new Date(lastUpdated)));
}

function renderBars(id, list, primaryFn, subFn, metricFn, maxVal) {
  const el = document.getElementById(id);
  el.innerHTML = '';
  if (!list.length) { el.innerHTML = '<p style="color:#aaa;font-size:12px">No data</p>'; return; }
  list.forEach((r, i) => {
    const pct = Math.max(4, Math.round((metricFn(r) / maxVal) * 100));
    const d = document.createElement('div');
    d.className = 'rest-item';
    d.innerHTML = `
      <div class="rest-rank">${i + 1}</div>
      <div class="rest-info">
        <div class="rest-name" title="${esc(r.name)}">${esc(r.name)}</div>
        <div class="rest-bar-wrap"><div class="rest-bar" style="width:${pct}%"></div></div>
      </div>
      <div class="rest-meta">
        <div class="rest-amount">${primaryFn(r)}</div>
        <div class="rest-count">${subFn(r)}</div>
      </div>`;
    el.appendChild(d);
  });
}

function renderRecent(orders) {
  const el = document.getElementById('recent-orders');
  el.innerHTML = '';
  if (!orders.length) { el.innerHTML = '<p style="color:#aaa;font-size:12px">No orders found</p>'; return; }
  orders.forEach(o => {
    const row = document.createElement('div');
    row.className = 'order-row';
    row.innerHTML = `
      <div>
        <div class="order-rest">${esc(o.restaurant)}</div>
        <div class="order-date">${fmtDate(o.date ? new Date(o.date) : null)}</div>
      </div>
      <div class="order-amount">${inr(o.amount)}</div>`;
    el.appendChild(row);
  });
}

// ── View helpers ──────────────────────────────────────────
function showView(name) {
  document.querySelectorAll('.view').forEach(v => v.classList.remove('active'));
  document.getElementById(`view-${name}`).classList.add('active');
}

function showError(msg) {
  showView('error');
  document.getElementById('error-text').textContent = msg;
}

function setLoading(text, pct) {
  document.getElementById('loading-text').textContent = text;
  if (pct != null) document.getElementById('progress-fill').style.width = `${pct}%`;
}

function setText(id, val) {
  const el = document.getElementById(id);
  if (el) el.textContent = val;
}

// ── Formatters ────────────────────────────────────────────
function inr(n) {
  return new Intl.NumberFormat('en-IN', { style: 'currency', currency: 'INR', minimumFractionDigits: 0, maximumFractionDigits: 0 }).format(Math.round(n));
}

function fmtDate(d) {
  if (!d) return '—';
  const dt = d instanceof Date ? d : new Date(d);
  if (isNaN(dt.getTime())) return '—';
  return dt.toLocaleDateString('en-IN', { day: 'numeric', month: 'short', year: 'numeric' });
}

function timeAgo(date) {
  const s = Math.floor((Date.now() - date.getTime()) / 1000);
  if (s < 60) return 'just now';
  if (s < 3600) return `${Math.floor(s / 60)}m ago`;
  if (s < 86400) return `${Math.floor(s / 3600)}h ago`;
  return `${Math.floor(s / 86400)}d ago`;
}

function esc(str) {
  return String(str).replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;');
}

function sum(arr, fn) { return arr.reduce((a, x) => a + fn(x), 0); }
function sleep(ms)    { return new Promise(r => setTimeout(r, ms)); }
