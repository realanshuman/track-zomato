// ── Constants ─────────────────────────────────────────────
const STORAGE_KEY = 'zomatoAnalysis';

// Zomato URL candidates for the orders page
const ORDERS_URLS = [
  'https://www.zomato.com/orders',
  'https://www.zomato.com/profile/orders'
];

// ── Boot ──────────────────────────────────────────────────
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

function showLanding() { showView('landing'); }

async function clearData() {
  await chrome.storage.local.remove(STORAGE_KEY);
  showLanding();
}

// ── Main analysis flow ────────────────────────────────────
//
// 1. Open zomato.com/orders in a background tab.
// 2. Wait until the content script is responsive (ping/pong).
// 3. Ask the content script to read __NEXT_DATA__ from the DOM.
// 4. If page 1 found, paginate via /_next/data/{buildId}/orders.json.
// 5. If __NEXT_DATA__ has no orders, use interceptor data from injected.js
//    (read indirectly through a MAIN-world execute script call with timeout).
// 6. Analyse and display.

async function startAnalysis() {
  showView('loading');
  setLoading('Opening your Zomato orders page…', 5);

  let helperTabId = null;
  let step = 'init';

  // Global kill switch: setTimeout fires even if a Promise is stuck forever.
  // It closes the tab and shows a useful error within 40 s no matter what.
  const killSignal = new Promise((_, reject) => {
    setTimeout(() => {
      if (helperTabId) chrome.tabs.remove(helperTabId).catch(() => {});
      reject(new Error(
        `Analysis timed out after 40 s (stuck at: ${step}).\n\n` +
        'Make sure you are logged in to zomato.com, then try again. ' +
        'If the problem persists, open zomato.com/orders in a normal tab first.'
      ));
    }, 40_000);
  });

  try {
    await Promise.race([_runAnalysis(), killSignal]);
  } catch (err) {
    if (helperTabId) chrome.tabs.remove(helperTabId).catch(() => {});
    showError(err.message || 'An unexpected error occurred. Please try again.');
  }

  async function _runAnalysis() {
  try {
    // ── Step 1: open a background tab ────────────────────
    step = 'opening tab';
    const helperTab = await chrome.tabs.create({ url: ORDERS_URLS[0], active: false });
    helperTabId = helperTab.id;
    setLoading('Waiting for Zomato to load…', 10);

    // ── Step 2: wait for the tab to finish loading ────────
    step = 'waiting for page load';
    await waitForTabLoad(helperTabId, 20_000);
    await sleep(2000); // brief wait for JS hydration
    setLoading('Reading your order history…', 30);

    // ── Step 3: ensure content script is responsive ───────
    step = 'connecting to content script';
    await ensureContentScript(helperTabId);

    // ── Step 4: read __NEXT_DATA__ from the page DOM ──────
    step = 'reading page data';
    const pageResult = await msgWithTimeout(helperTabId, { action: 'getOrdersFromPage' }, 8_000);

    let allOrders = [];
    let totalCount = null;

    if (pageResult.success && pageResult.orders.length > 0) {
      allOrders  = pageResult.orders;
      totalCount = pageResult.totalCount;
      setLoading(`Found ${allOrders.length} orders, fetching rest…`, 40);

      // ── Step 5a: paginate via /_next/data/ ───────────────
      if (pageResult.buildId && totalCount && allOrders.length < totalCount) {
        let page = 2;

        while (allOrders.length < totalCount) {
          const pct = 40 + Math.round((allOrders.length / totalCount) * 50);
          setLoading(`Fetching orders ${allOrders.length} / ${totalCount}…`, pct);

          const r = await msgWithTimeout(
            helperTabId,
            { action: 'fetchNextPage', buildId: pageResult.buildId, page },
            12_000
          );

          if (!r.success || !r.orders || r.orders.length === 0) break;
          allOrders = allOrders.concat(r.orders);
          page++;
          await sleep(350);
        }
      }

    } else {
      // ── Step 5b: __NEXT_DATA__ had no orders ─────────────
      // Try reading interceptor data captured by injected.js.
      // Use executeScript with a generous timeout to avoid hanging.
      step = 'reading interceptor data';
      setLoading('No embedded data — reading live API captures…', 50);

      const intercepted = await readInterceptorData(helperTabId);

      if (intercepted.pages.length > 0 && intercepted.endpoint) {
        allOrders = extractFromPages(intercepted.pages);
        totalCount = getTotalFromPages(intercepted.pages);

        let page = 2;
        while (totalCount && allOrders.length < totalCount) {
          const pct = 50 + Math.round((allOrders.length / (totalCount || 1)) * 40);
          setLoading(`Fetching orders ${allOrders.length} / ${totalCount}…`, pct);

          const r = await msgWithTimeout(
            helperTabId,
            { action: 'fetchPage', endpoint: intercepted.endpoint, page },
            12_000
          );

          if (!r.success || !r.orders || r.orders.length === 0) break;
          allOrders = allOrders.concat(r.orders);
          page++;
          await sleep(350);
        }

      } else {
        // ── Step 5c: nothing worked — run diagnostics ─────
        const diag = await msgWithTimeout(helperTabId, { action: 'diagnose' }, 8_000).catch(() => null);
        const diagStr = diag ? JSON.stringify(diag, null, 2) : 'Could not retrieve diagnostics.';

        throw new Error(
          (pageResult.error || 'No orders found on this page.') + '\n\n' +
          'Are you logged in at zomato.com? Open zomato.com/orders in your browser ' +
          'and confirm you can see your orders there, then try again.\n\n' +
          '─── Debug info ───\n' + diagStr.slice(0, 500)
        );
      }
    }

    // ── Step 6: close helper tab ──────────────────────────
    chrome.tabs.remove(helperTabId).catch(() => {});
    helperTabId = null;

    if (allOrders.length === 0) {
      throw new Error('No orders were found in your Zomato account.');
    }

    setLoading('Analysing your spending…', 97);
    await sleep(200);

    step = 'analysing';
    const stats = analyzeOrders(allOrders);
    const lastUpdated = new Date().toISOString();
    await chrome.storage.local.set({ [STORAGE_KEY]: { stats, lastUpdated } });
    showResults(stats, lastUpdated);
    helperTabId = null; // prevent double-remove in outer catch

  } catch (err) {
    if (helperTabId) chrome.tabs.remove(helperTabId).catch(() => {});
    helperTabId = null;
    throw err; // re-throw so outer Promise.race catch handles it
  }
  } // end _runAnalysis
}

// ── Tab helpers ───────────────────────────────────────────

// Event-based tab-load wait. Uses a real setTimeout (not Promise.race)
// for the timeout so it always fires even if the Chrome API hangs.
function waitForTabLoad(tabId, timeoutMs) {
  return new Promise((resolve, reject) => {
    let done = false;

    const finish = (err) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      chrome.tabs.onUpdated.removeListener(onUpdated);
      err ? reject(err) : resolve();
    };

    const timer = setTimeout(
      () => finish(new Error('Zomato took too long to load (20 s). Check your connection and try again.')),
      timeoutMs
    );

    function onUpdated(id, info) {
      if (id === tabId && info.status === 'complete') finish(null);
    }

    chrome.tabs.onUpdated.addListener(onUpdated);

    // Race: tab may already be complete by the time this runs
    chrome.tabs.get(tabId).then(tab => {
      if (tab && tab.status === 'complete') finish(null);
    }).catch(() => finish(new Error('Helper tab disappeared.')));
  });
}

// Ensure content script is alive; inject manually if not
async function ensureContentScript(tabId) {
  for (let i = 0; i < 6; i++) {
    const pong = await msgWithTimeout(tabId, { action: 'ping' }, 1500).catch(() => null);
    if (pong?.alive) return;
    await sleep(600);
  }
  // Last resort: inject manually
  await chrome.scripting.executeScript({ target: { tabId }, files: ['content.js'] });
  await sleep(800);
}

// Send a message to the content script with a timeout
function msgWithTimeout(tabId, msg, ms = 8000) {
  return Promise.race([
    chrome.tabs.sendMessage(tabId, msg),
    sleep(ms).then(() => { throw new Error(`Request timed out (${msg.action})`); })
  ]);
}

// Read intercepted API data from injected.js via MAIN-world script
// Uses a short timeout so it never hangs the UI
async function readInterceptorData(tabId) {
  const TIMEOUT = Symbol('timeout');
  try {
    const race = await Promise.race([
      chrome.scripting.executeScript({
        target: { tabId },
        world: 'MAIN',
        func: () => JSON.stringify({
          pages:    window.__TZ_PAGES__    || [],
          endpoint: window.__TZ_ENDPOINT__ || null
        })
      }),
      sleep(6000).then(() => TIMEOUT)
    ]);

    if (race === TIMEOUT || !Array.isArray(race)) return { pages: [], endpoint: null };
    return JSON.parse(race[0].result || '{}');
  } catch (_) {
    return { pages: [], endpoint: null };
  }
}

// ── Order extraction from interceptor pages ───────────────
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
    const p = parseSchema(data);
    if (p.total != null) return p.total;
  }
  return null;
}

function parseSchema(data) {
  const hist = data?.sections?.SECTION_USER_ORDER_HISTORY;
  if (hist) return { orders: normalize(hist.records ?? []), total: hist.count ?? null };
  if (Array.isArray(data?.orders)) return { orders: normalize(data.orders), total: data.count ?? data.total ?? null };
  if (Array.isArray(data?.data?.orders)) return { orders: normalize(data.data.orders), total: data.data.count ?? null };
  if (Array.isArray(data)) return { orders: normalize(data), total: data.length };
  return { orders: [], total: null };
}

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

  const dates = delivered.map(o => o.date ? new Date(o.date) : null).filter(d => d && !isNaN(d));
  const firstOrder = dates.length ? new Date(Math.min(...dates.map(d => d.getTime()))) : null;
  const lastOrder  = dates.length ? new Date(Math.max(...dates.map(d => d.getTime()))) : null;

  const now = new Date();
  const thisYearSpend  = delivered.filter(o => o.date && new Date(o.date).getFullYear() === now.getFullYear()).reduce((a, o) => a + o.amount, 0);
  const thisMonthSpend = delivered.filter(o => {
    if (!o.date) return false;
    const d = new Date(o.date);
    return d.getFullYear() === now.getFullYear() && d.getMonth() === now.getMonth();
  }).reduce((a, o) => a + o.amount, 0);

  const recentOrders = [...delivered]
    .sort((a, b) => (b.date ? new Date(b.date).getTime() : 0) - (a.date ? new Date(a.date).getTime() : 0))
    .slice(0, 5);

  return {
    totalSpend, totalOrders, avgOrder, thisYearSpend, thisMonthSpend,
    topBySpend, topByOrders, firstOrder, lastOrder, recentOrders,
    cancelledCount: cancelled.length, restaurantCount: Object.keys(bySpend).length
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

function setText(id, val) { const el = document.getElementById(id); if (el) el.textContent = val; }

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
