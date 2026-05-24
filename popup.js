// ── State ───────────────────────────────────────────────
const STORAGE_KEY = 'zomatoAnalysis';

let progressListener = null;

// ── Boot ─────────────────────────────────────────────────
document.addEventListener('DOMContentLoaded', async () => {
  wireBtns();

  const stored = await chrome.storage.local.get(STORAGE_KEY);
  if (stored[STORAGE_KEY]) {
    const { stats, lastUpdated } = stored[STORAGE_KEY];
    showResults(stats, lastUpdated);
  } else {
    await showLanding();
  }
});

// ── Wire buttons ─────────────────────────────────────────
function wireBtns() {
  document.getElementById('analyze-btn').addEventListener('click', startAnalysis);
  document.getElementById('retry-btn').addEventListener('click', () => showLanding());
  document.getElementById('refresh-btn').addEventListener('click', startAnalysis);
  document.getElementById('clear-btn').addEventListener('click', clearData);
}

// ── Landing ───────────────────────────────────────────────
async function showLanding() {
  showView('landing');
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  const onZomato = tab?.url?.includes('zomato.com');
  const note = document.getElementById('site-note');
  const btn  = document.getElementById('analyze-btn');

  if (!onZomato) {
    note.textContent = 'Navigate to www.zomato.com (and make sure you\'re logged in) before clicking Analyze.';
    note.classList.remove('hidden');
    btn.disabled = true;
  } else {
    note.classList.add('hidden');
    btn.disabled = false;
  }
}

// ── Analysis ──────────────────────────────────────────────
async function startAnalysis() {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });

  if (!tab?.url?.includes('zomato.com')) {
    showError(
      'Please open www.zomato.com in this tab and make sure you are logged in, then try again.'
    );
    return;
  }

  showView('loading');
  setLoading('Connecting to Zomato…', 0);

  // Listen for incremental progress from content script
  progressListener = (msg) => {
    if (msg.action === 'fetchProgress') {
      const pct = msg.total ? Math.min(95, Math.round((msg.found / msg.total) * 100)) : null;
      setLoading(`Fetching orders… ${msg.found} found (page ${msg.page})`, pct);
    }
  };
  chrome.runtime.onMessage.addListener(progressListener);

  try {
    // Ensure content script is alive in the tab
    let alive = false;
    try {
      const pong = await chrome.tabs.sendMessage(tab.id, { action: 'ping' });
      alive = pong?.alive === true;
    } catch (_) {}

    if (!alive) {
      await chrome.scripting.executeScript({ target: { tabId: tab.id }, files: ['content.js'] });
      await sleep(600);
    }

    setLoading('Fetching your order history…', 5);
    const result = await chrome.tabs.sendMessage(tab.id, { action: 'fetchOrders' });

    removeProgressListener();

    if (!result.success) {
      showError(result.error ?? 'Failed to fetch orders. Please refresh Zomato and try again.');
      return;
    }

    setLoading('Analyzing your data…', 98);
    await sleep(200);

    const stats = analyzeOrders(result.orders);
    const lastUpdated = new Date().toISOString();
    await chrome.storage.local.set({ [STORAGE_KEY]: { stats, lastUpdated } });
    showResults(stats, lastUpdated);

  } catch (err) {
    removeProgressListener();
    showError(err.message || 'Something went wrong. Refresh Zomato and try again.');
  }
}

function removeProgressListener() {
  if (progressListener) {
    chrome.runtime.onMessage.removeListener(progressListener);
    progressListener = null;
  }
}

async function clearData() {
  await chrome.storage.local.remove(STORAGE_KEY);
  showLanding();
}

// ── Analysis Engine ───────────────────────────────────────
function analyzeOrders(orders) {
  const delivered  = orders.filter(o => !o.cancelled && o.amount > 0);
  const cancelled  = orders.filter(o => o.cancelled);

  const totalSpend = sum(delivered, o => o.amount);
  const totalOrders = delivered.length;
  const avgOrder   = totalOrders > 0 ? totalSpend / totalOrders : 0;

  // Per-restaurant maps
  const bySpend  = {};
  const byOrders = {};

  delivered.forEach(o => {
    const n = o.restaurant;
    bySpend[n]  = bySpend[n]  ?? { name: n, spend: 0, orders: 0 };
    byOrders[n] = byOrders[n] ?? { name: n, spend: 0, orders: 0 };
    bySpend[n].spend  += o.amount;  bySpend[n].orders++;
    byOrders[n].orders++;           byOrders[n].spend += o.amount;
  });

  const topBySpend  = Object.values(bySpend).sort((a, b) => b.spend - a.spend).slice(0, 5);
  const topByOrders = Object.values(byOrders).sort((a, b) => b.orders - a.orders).slice(0, 5);

  // Dates
  const dates = delivered
    .map(o => (o.date ? new Date(o.date) : null))
    .filter(d => d && !isNaN(d.getTime()));

  const firstOrder = dates.length ? new Date(Math.min(...dates.map(d => d.getTime()))) : null;
  const lastOrder  = dates.length ? new Date(Math.max(...dates.map(d => d.getTime()))) : null;

  const now = new Date();

  const thisYearSpend = delivered
    .filter(o => o.date && new Date(o.date).getFullYear() === now.getFullYear())
    .reduce((acc, o) => acc + o.amount, 0);

  const thisMonthSpend = delivered
    .filter(o => {
      if (!o.date) return false;
      const d = new Date(o.date);
      return d.getFullYear() === now.getFullYear() && d.getMonth() === now.getMonth();
    })
    .reduce((acc, o) => acc + o.amount, 0);

  const recentOrders = [...delivered]
    .sort((a, b) => {
      const ta = a.date ? new Date(a.date).getTime() : 0;
      const tb = b.date ? new Date(b.date).getTime() : 0;
      return tb - ta;
    })
    .slice(0, 5);

  return {
    totalSpend,
    totalOrders,
    avgOrder,
    thisYearSpend,
    thisMonthSpend,
    topBySpend,
    topByOrders,
    firstOrder,
    lastOrder,
    recentOrders,
    cancelledCount: cancelled.length,
    restaurantCount: Object.keys(bySpend).length
  };
}

// ── Render Results ────────────────────────────────────────
function showResults(s, lastUpdated) {
  showView('results');

  setText('stat-total',       inr(s.totalSpend));
  setText('stat-orders',      s.totalOrders.toLocaleString('en-IN'));
  setText('stat-avg',         inr(s.avgOrder));
  setText('stat-month',       inr(s.thisMonthSpend));
  setText('stat-year',        inr(s.thisYearSpend));
  setText('first-order',      fmtDate(s.firstOrder));
  setText('last-order',       fmtDate(s.lastOrder));
  setText('rest-count',       s.restaurantCount.toString());
  setText('cancelled-count',  s.cancelledCount.toString());

  renderRestaurantBars('top-by-spend',  s.topBySpend,  o => inr(o.spend),
                        o => `${o.orders} order${o.orders !== 1 ? 's' : ''}`,
                        s.topBySpend[0]?.spend ?? 1);

  renderRestaurantBars('top-by-orders', s.topByOrders, o => `${o.orders} orders`,
                        o => inr(o.spend),
                        s.topByOrders[0]?.orders ?? 1,
                        true);

  renderRecentOrders(s.recentOrders);

  if (lastUpdated) {
    setText('last-updated', 'Updated ' + timeAgo(new Date(lastUpdated)));
  }
}

function renderRestaurantBars(containerId, list, primaryFn, subFn, maxVal, isCount = false) {
  const el = document.getElementById(containerId);
  el.innerHTML = '';

  if (!list.length) {
    el.innerHTML = '<p style="color:#aaa;font-size:12px">No data yet</p>';
    return;
  }

  list.forEach((r, i) => {
    const pct = Math.max(4, Math.round(((isCount ? r.orders : r.spend) / maxVal) * 100));
    const row = document.createElement('div');
    row.className = 'rest-item';
    row.innerHTML = `
      <div class="rest-rank">${i + 1}</div>
      <div class="rest-info">
        <div class="rest-name" title="${esc(r.name)}">${esc(r.name)}</div>
        <div class="rest-bar-wrap"><div class="rest-bar" style="width:${pct}%"></div></div>
      </div>
      <div class="rest-meta">
        <div class="rest-amount">${primaryFn(r)}</div>
        <div class="rest-count">${subFn(r)}</div>
      </div>`;
    el.appendChild(row);
  });
}

function renderRecentOrders(orders) {
  const el = document.getElementById('recent-orders');
  el.innerHTML = '';

  if (!orders.length) {
    el.innerHTML = '<p style="color:#aaa;font-size:12px">No orders found</p>';
    return;
  }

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
  if (pct != null) {
    document.getElementById('progress-fill').style.width = `${pct}%`;
  }
}

function setText(id, val) {
  const el = document.getElementById(id);
  if (el) el.textContent = val;
}

// ── Formatters ────────────────────────────────────────────
function inr(amount) {
  return new Intl.NumberFormat('en-IN', {
    style: 'currency',
    currency: 'INR',
    minimumFractionDigits: 0,
    maximumFractionDigits: 0
  }).format(Math.round(amount));
}

function fmtDate(d) {
  if (!d) return '—';
  const dt = d instanceof Date ? d : new Date(d);
  if (isNaN(dt.getTime())) return '—';
  return dt.toLocaleDateString('en-IN', { day: 'numeric', month: 'short', year: 'numeric' });
}

function timeAgo(date) {
  const secs = Math.floor((Date.now() - date.getTime()) / 1000);
  if (secs < 60) return 'just now';
  if (secs < 3600) return `${Math.floor(secs / 60)}m ago`;
  if (secs < 86400) return `${Math.floor(secs / 3600)}h ago`;
  return `${Math.floor(secs / 86400)}d ago`;
}

function esc(str) {
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function sum(arr, fn) {
  return arr.reduce((acc, x) => acc + fn(x), 0);
}

function sleep(ms) {
  return new Promise(r => setTimeout(r, ms));
}
