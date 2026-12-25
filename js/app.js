// MoneyLine v1.5.4 — demo mode (mock data, signed out or ?demo=1) + live shared household sync via Supabase when signed in.
(function () {
  'use strict';
  const KEY = 'moneyline.demo.v1';
  const THEMES = {
    timberline: { id: 'timberline', name: 'Timberline', bg: '#26231e', primary: '#49946b', accent: '#c8a46e' },
    ledger:     { id: 'ledger',     name: 'Field Ledger', bg: '#332f29', primary: '#4a8a69', accent: '#c08d60' },
    saddle:     { id: 'saddle',     name: 'Pine & Saddle', bg: '#1f1c18', primary: '#4a9468', accent: '#d4b483' },
    crepe:      { id: 'crepe',      name: 'Crepe & Timber', bg: '#f4efe6', primary: '#49946b', accent: '#c8a46e', logo: 'crepe' },
  };
  const LEGACY = { alpine: 'timberline', ember: 'saddle', river: 'ledger' }; // v1 dark themes map onto the new earthy ones
  const $ = (s, el) => (el || document).querySelector(s);
  const esc = s => String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const money = (n, o) => ML.fmtMoney(n, o);
  const clone = o => JSON.parse(JSON.stringify(o));

  const THEME_KEY = 'moneyline.theme.v1';
  const params = new URLSearchParams(location.search);
  const forceDemo = params.get('demo') === '1';
  const cfg = window.MONEYLINE_CONFIG || {};
  const cloudReady = !!(cfg.supabaseUrl && cfg.supabaseAnonKey && window.supabase && window.MLCloud);
  let cloud = null;          // MLCloud.Cloud instance when configured
  let booting = false;       // v1.5.0: true until the saved sign-in session has been checked (prevents imports landing in demo data)
  let live = false;          // true = signed in, showing shared household data
  let authUser = null, household = null, bootError = '', authMsg = '';
  let pullTimer = null;
  const todayLocal = () => new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Boise' }).format(new Date());
  const savedTheme = () => { try { return localStorage.getItem(THEME_KEY) || null; } catch (e) { return null; } };

  let state = load();
  let tab = (new URLSearchParams(location.search).get('tab')) || 'home';
  let actFilter = 'all', actSearch = '', trendRange = 6, rollN = 3;
  let undoSnap = null;

  function load() {
    try { const raw = localStorage.getItem(KEY); if (raw) { const s = JSON.parse(raw); if (s && s.version === 1) return s; } } catch (e) {}
    return MLMock.build();
  }
  let lastSnap = null;
  // v1.5.4: skip all save work (dirty diff, clone, localStorage write) when nothing changed.
  let lastSavedJson = null, pendingWrite = null, writeTimer = null;
  function flushWrites() {
    clearTimeout(writeTimer); writeTimer = null;
    if (!pendingWrite) return;
    const [key, json] = pendingWrite; pendingWrite = null;
    try { localStorage.setItem(key, json); } catch (e) {}
  }
  function queueWrite(key, json) {
    // Written synchronously so a reload right after a tap never loses the change.
    pendingWrite = [key, json];
    flushWrites();
  }
  window.addEventListener('pagehide', flushWrites);
  document.addEventListener('visibilitychange', () => { if (document.hidden) flushWrites(); });
  function save() {
    const json = JSON.stringify(state);
    if (json === lastSavedJson) return;
    lastSavedJson = json;
    if (live && cloud) {
      cloud.markDirty(lastSnap || state, state);
      queueWrite(cloud.cacheKey(), json);
      lastSnap = JSON.parse(json);
      cloud.schedulePush(state, updateSyncBadge);
      return;
    }
    queueWrite(KEY, json);
  }
  function updateSyncBadge() { const b = document.querySelector('[data-testid=sync-badge]'); if (b) b.outerHTML = syncBadge(); }
  function syncBadge() {
    if (!live) return '<span class="demo" data-testid="sync-badge">DEMO DATA</span>';
    const st = cloud ? cloud.status : 'idle';
    const label = st === 'syncing' ? 'SYNCING' : st === 'offline' ? 'OFFLINE' : st === 'error' ? 'SYNC ERROR' : cloud && cloud.hasDirty() ? 'SAVING' : 'LIVE';
    return `<span class="demo live ${st === 'error' ? 'err' : ''}" data-testid="sync-badge" title="Shared household data">${label}</span>`;
  }
  const newId = () => (live ? MLCloud.uuid() : null);
  const curMonth = () => ML.monthOf(state.today);
  const summary = () => ML.monthSummary(state, curMonth());

  function applyTheme(t) {
    t = LEGACY[t] || t;
    if (!THEMES[t]) t = 'crepe';
    document.documentElement.setAttribute('data-theme', t);
    const mc = document.querySelector('meta[name=theme-color]'); if (mc) mc.content = THEMES[t].bg;
    document.querySelectorAll('link[rel~="icon"]').forEach(l => { l.href = 'icons/logo-ml2.svg'; });
  }
  const qTheme = params.get('theme');
  applyTheme(qTheme || savedTheme() || state.settings.theme || 'crepe');

  // ------------------------------------------------------------------ helpers
  function paceBadge(p, kind) {
    if (kind === 'savings') {
      if (p.status === 'behind') return `<span class="badge behind">Behind: ${money(-p.diff)} short</span>`;
      return `<span class="badge on">On track${p.diff < 0 ? ': ' + money(-p.diff) + ' ahead' : ''}</span>`;
    }
    if (p.status === 'over') return `<span class="badge over">Over budget</span>`;
    if (p.status === 'fast') return `<span class="badge fast">Pace: ${money(-p.diff)} over</span>`;
    return `<span class="badge on">On pace: ${money(Math.max(0, p.diff))} under</span>`;
  }
  const bucketColor = b => b === 'needs' ? 'var(--needs)' : b === 'wants' ? 'var(--wants)' : b === 'savings' ? 'var(--savings)' : 'var(--muted)';
  const bucketName = b => ({ needs: 'Needs', wants: 'Wants', savings: 'Savings', income: 'Income', transfer: 'Transfer' }[b] || 'Uncategorized');
  function bar(pct, color, marker) {
    const w = Math.max(0, Math.min(1, pct)) * 100;
    return `<div class="bar"><i style="width:${w}%;background:${pct > 1 ? 'var(--danger)' : color}"></i>${marker != null ? `<u style="left:${Math.min(100, marker * 100)}%"></u>` : ''}</div>`;
  }
  const fmtDate = d => { const [, m, dd] = d.split('-').map(Number); return ML.monthLabel('2000-' + String(m).padStart(2, '0')) + ' ' + dd; };
  const acctName = id => (state.accounts.find(a => a.id === id) || {}).name || id;
  const catIcon = r => r.kind === 'transfer' ? '⇄' : r.kind === 'income' ? '↓' : r.kind === 'savings' ? '🏦' : ({ groceries: '🛒', fuel: '⛽', dining: '☕', housing: '🏠', utilities: '💡', insurance: '🛡️', loans: '🚗', subs: '📺', household: '🍼', medical: '💊', shopping: '🛍️', hobbies: '🏔️', travel: '✈️', gifts: '🎁', oneoffs: '📦' }[r.category] || '•');

  function txRow(r, opts) {
    opts = opts || {};
    const tx = r.tx;
    const excluded = r.kind === 'transfer';
    const label = r.kind === 'transfer' ? 'Transfer / card payment · excluded' : r.kind === 'income' ? (r.irregular ? 'Irregular income' : 'Paycheck') : r.kind === 'savings' ? ML.catName(r.category) : (r.category ? ML.catName(r.category) : 'Uncategorized') + (r.split ? ' · split' : '') + (r.oneOff ? ' · one-off' : '') + (r.refund ? ' · refund' : '');
    const amt = r.kind === 'income' || (r.kind === 'savings' && tx.amount > 0) ? '+' + money(Math.abs(r.amount), { cents: true }) : (excluded ? money(Math.abs(r.amount), { cents: true }) : r.amount < 0 ? '+' + money(Math.abs(r.amount), { cents: true }) : '−' + money(r.amount, { cents: true }));
    return `<div class="tx ${excluded ? 'excluded' : ''}" data-tx="${esc(tx.id)}">
      <div class="ico">${catIcon(r)}</div>
      <div class="grow"><div class="m">${esc(r.merchant)}</div><div class="s">${fmtDate(r.date)} · ${esc(label)}${tx.pending ? ' · pending' : ''}</div></div>
      <div class="a ${r.kind === 'income' ? 'in' : ''}">${amt}</div>
      ${opts.override && (excluded || tx.transferOverride) ? `<button class="btn sec small" data-act="toggle-transfer" data-id="${esc(tx.id)}">${excluded ? 'Count it' : 'Exclude'}</button>` : ''}
    </div>`;
  }

  function ridgeSVG() {
    return `<svg class="ridge" viewBox="0 0 240 70" preserveAspectRatio="none" aria-hidden="true"><path d="M0 70 L60 30 L90 48 L140 8 L240 70" fill="none" stroke="var(--primary)" stroke-width="3" stroke-linejoin="round"/><path d="M0 70 L60 30 L90 48 L140 8 L240 70 Z" fill="var(--primary)" opacity=".08"/></svg>`;
  }

  // Income tracker: regular paychecks received vs steady monthly estimate.
  function incomeTracker(s) {
    const pc = s.paycheck, pay = state.settings.pay;
    const received = s.rows.filter(r => r.kind === 'income' && !r.irregular).length;
    const mon = ML.monthLabel(s.ym);
    let note;
    if (pay.frequency === 'biweekly') note = `${Math.min(received, pc.count)} of ${pc.count} ${mon} paychecks · steady avg ${money(s.steady)}/mo`;
    else if (pay.frequency === 'semimonthly') note = `${Math.min(received, 2)} of 2 ${mon} paychecks · steady ${money(s.steady)}/mo`;
    else note = `${Math.min(received, 1)} of 1 ${mon} paycheck · steady ${money(s.steady)}/mo`;
    if (s.incomeIrregular) note += ` · +${money(s.incomeIrregular)} irregular`;
    let badge;
    if (pc.threePaycheckMonth) badge = `<span class="badge on">3-paycheck month · +${money(pc.windfall)} windfall</span>`;
    else if (received >= pc.count && pc.count > 0) badge = `<span class="badge on">All received</span>`;
    else badge = `<span class="badge">${Math.max(0, pc.count - received)} to come</span>`;
    return { note, badge };
  }

  function openIncomeDrill() {
    const s = summary(), pay = state.settings.pay, pc = s.paycheck;
    const rows = s.rows.filter(r => r.kind === 'income').sort((a, b) => (a.date < b.date ? 1 : -1));
    const regular = rows.filter(r => !r.irregular), irregular = rows.filter(r => r.irregular);
    const freq = { monthly: 'Monthly', semimonthly: 'Semi-monthly', biweekly: 'Biweekly' }[pay.frequency] || pay.frequency;
    const line = (name, val, note) => `<div class="cat"><div class="row"><b style="font-weight:600">${name}</b><b class="num">${val}</b></div>${note ? `<div class="meta"><span>${note}</span></div>` : ''}</div>`;
    let html = `<h2><span class="dot" style="background:var(--income)"></span>Est. Income <span class="num" style="margin-left:auto;font-size:16px">${money(s.incomeRegular)} <span style="color:var(--muted);font-weight:500">/ ${money(s.steady)} est.</span></span><button class="close" data-act="close-sheet">✕</button></h2>
      <div class="note">Paychecks received so far in ${ML.monthLabel(s.ym, true)} vs. your steady monthly income estimate.</div>
      ${bar(s.steady ? s.incomeRegular / s.steady : 0, 'var(--income)')}
      <div class="group">Baseline</div>`;
    html += line('Steady monthly income', money(s.steady), `${freq} · ${money(pay.amount)} net per paycheck${pay.frequency === 'biweekly' ? ' × 26 ÷ 12' : pay.frequency === 'semimonthly' ? ' × 2' : ''}`);
    html += line(`${ML.monthLabel(s.ym)} paydays`, pc.paydays.map(d => fmtDate(d)).join(', ') || '—', `${pc.count} scheduled${pc.threePaycheckMonth ? ' · 3-paycheck month' : ''}`);
    if (pc.threePaycheckMonth) html += line('Windfall (3rd paycheck)', '+' + money(pc.windfall), 'Kept separate from the steady baseline and available as a Level Goal boost');
    html += `<div class="group">Paychecks received</div>` + (regular.length ? regular.map(r => txRow(r)).join('') : '<div class="empty">No paychecks received yet this month.</div>');
    html += `<div class="group">Irregular / windfall income</div>` + (irregular.length ? irregular.map(r => txRow(r)).join('') : '<div class="empty">None this month. Refunds, sales and bonuses show here, separate from the baseline.</div>');
    if (s.incomeIrregular) html += `<div class="note" style="margin-top:8px">Total received including irregular: ${money(s.income)}</div>`;
    openSheet(html, 'drill-income');
  }

  // ------------------------------------------------------------------ HOME
  function renderHome() {
    const s = summary();
    const peel = ML.peelOff(state, s);
    const levels = ML.levelGoals(state, peel.monthly);
    const active = levels.find(l => l.status === 'ACTIVE LEVEL');
    const dim = s.prog.days, day = s.prog.day;
    const safe = s.wantsLeft;
    const daysLeft = Math.max(1, dim - day + 1);
    const inc = incomeTracker(s);
    const incomeCard = `<button class="bucket" data-act="drill" data-bucket="income" data-testid="bucket-income">
        <div class="row"><span class="dot" style="background:var(--income)"></span><span class="name">Est. Income</span>
          <span class="amt num">${money(s.incomeRegular)} <span>/ ${money(s.steady)} est.</span></span><span class="chev">›</span></div>
        ${bar(s.steady ? s.incomeRegular / s.steady : 0, 'var(--income)')}
        <div class="meta"><span>${esc(inc.note)}</span>${inc.badge}</div>
      </button>`;
    const bucketCard = b => {
      const x = s.buckets[b];
      return `<button class="bucket" data-act="drill" data-bucket="${b}" data-testid="bucket-${b}">
        <div class="row"><span class="dot" style="background:${bucketColor(b)}"></span><span class="name">${bucketName(b)}</span>
          <span class="amt num">${money(x.actual)} <span>/ ${money(x.target)}</span></span><span class="chev">›</span></div>
        ${bar(x.pct, bucketColor(b), s.prog.frac)}
        <div class="meta"><span>${Math.round(x.pct * 100)}% of target${b !== 'savings' && x.oneOff ? ' · ' + money(x.oneOff) + ' one-off' : ''}</span>${paceBadge(x.pace, b === 'savings' ? 'savings' : 'spend')}</div>
      </button>`;
    };
    return `
      <section class="card hero" data-testid="safe-to-spend">
        ${ridgeSVG()}
        <div class="label">Safe to Spend</div>
        <div class="big num">${money(safe)}<small>fun money left</small></div>
        <div class="desc">${s.wantsOver ? 'Wants are ' + money(s.wantsOver) + ' over target. ' : ''}${money(safe / daysLeft)}/day for the ${daysLeft} days left in ${ML.monthLabel(s.ym)}. Fixed bills and your core ${state.settings.coreSavingsFloorPct}% savings are protected.</div>
        <div class="chips">
          <span class="chip">Wants left <b>${money(s.wantsLeft)}</b></span>
          <span class="chip">Projected surplus <b>${money(s.projectedSurplus)}</b></span>
          ${active ? `<span class="chip">→ Lvl ${active.level} ${esc(active.name)}</span>` : ''}
        </div>
      </section>
      <div class="group" style="margin-top:4px">${ML.monthLabel(s.ym, true)} · day ${day} of ${dim} · tap to drill down</div>
      <div class="buckets">${incomeCard}${bucketCard('needs')}${bucketCard('wants')}${bucketCard('savings')}</div>
      ${s.uncategorized ? `<div class="demo-banner" style="margin-top:10px">${money(s.uncategorized)} in uncategorized charges is not counted in any bucket yet — clear it in <a href="#" data-act="tab" data-tab="activity" style="color:var(--primary)">Review</a>.</div>` : ''}
      <section class="card proj" style="margin-top:12px" data-testid="projection">
        <h2>Monthly Projection <span class="hint">steady paycheck baseline</span></h2>
        <div class="formula">
          <div class="line"><span>Steady net income</span><span>${money(s.steady)}</span></div>
          <div class="line minus"><span>− Fixed bills</span><span>${money(s.fixedBills)}</span></div>
          <div class="line minus"><span>− Core ${state.settings.coreSavingsFloorPct}% savings</span><span>${money(s.floor)}</span></div>
          <div class="line minus"><span>− Flexible essentials caps</span><span>${money(s.flexCaps)}</span></div>
          <div class="line minus"><span>− Wants (fun money) caps</span><span>${money(s.wantsCaps)}</span></div>
          <div class="line total"><span>= Projected surplus</span><span>${money(s.projectedSurplus)}</span></div>
        </div>
        <div class="peel">Peels into Level Goals this month: <b>${money(peel.monthly)}</b> (${money(peel.fromSurplus)} surplus savings + ${money(peel.fromFun)} projected leftover fun money)${active ? ' → Level ' + active.level + ' ' + esc(active.name) : ''}.</div>
        ${s.paycheck.threePaycheckMonth ? `<div class="peel">3-paycheck month: extra ${money(s.paycheck.windfall)} is a windfall, kept out of the baseline.</div>` : ''}
      </section>`;
  }

  function openDrill(bucket) {
    const d = ML.bucketDrilldown(state, bucket, curMonth());
    const s = d.summary;
    let html = `<h2><span class="dot" style="background:${bucketColor(bucket)}"></span>${bucketName(bucket)} <span class="num" style="margin-left:auto;font-size:16px">${money(d.total)} <span style="color:var(--muted);font-weight:500">/ ${money(d.target)}</span></span><button class="close" data-act="close-sheet">✕</button></h2>
      <div class="note">${Math.round(s.buckets[bucket].pct * 100)}% of the ${bucketName(bucket)} target · ${paceBadge(s.buckets[bucket].pace, bucket === 'savings' ? 'savings' : 'spend').replace(/<[^>]+>/g, '')}</div>`;
    let group = null;
    for (const c of d.cats) {
      if (bucket === 'savings') {
        // savings shown as three lines below
      }
      if (c.group !== group && bucket === 'needs') { group = c.group; html += `<div class="group">${esc(group)}</div>`; }
      if (bucket === 'wants' && c.group !== group) { group = c.group; html += `<div class="group">${esc(group === 'Discretionary' ? 'Normal monthly wants' : group)}</div>`; }
      if (bucket === 'savings') continue;
      const pct = c.cap ? c.actual / c.cap : 0;
      html += `<div class="cat" data-cat="${c.id}"><div class="row"><b style="font-weight:600">${esc(c.name)}${c.oneOff ? ' <span class="c">· ' + money(c.oneOff) + ' one-off</span>' : ''}</b><b class="num">${money(c.actual)} <span class="c">/ ${money(c.cap)}</span></b></div>${bar(pct, bucketColor(bucket), s.prog.frac)}<div class="meta"><span>${c.count} transaction${c.count === 1 ? '' : 's'}</span>${c.group === 'Fixed Bills' ? `<span class="badge ${c.actual > c.cap ? 'over' : c.actual > 0 ? 'on' : ''}">${c.actual > c.cap ? 'Over' : c.actual > 0 ? 'Paid' : 'Upcoming'}</span>` : c.cap ? paceBadge(c.pace, 'spend') : ''}</div></div>`;
    }
    if (bucket === 'savings') {
      const peel = ML.peelOff(state, s);
      const core = s.cats.core_savings.actual, goalsC = s.cats.goal_contrib.actual;
      const surplusSaved = Math.max(0, s.savings - s.floor);
      const line = (name, val, target, note) => `<div class="cat"><div class="row"><b style="font-weight:600">${name}</b><b class="num">${money(val)}${target != null ? ' <span class="c">/ ' + money(target) + '</span>' : ''}</b></div>${target ? bar(val / target, 'var(--savings)') : ''}<div class="meta"><span>${note}</span></div></div>`;
      html += `<div class="group">Savings</div>`;
      html += line('Core ' + state.settings.coreSavingsFloorPct + '% Savings/Investing', Math.min(core, s.floor), s.floor, 'Protected floor — never peeled off');
      html += line('Surplus Savings &gt;' + state.settings.coreSavingsFloorPct + '%', surplusSaved, null, 'Planned surplus this month: ' + money(peel.surplusSavings) + (state.settings.peel.surplusSavings ? ' → Level Goals' : ' (peel-off off)'));
      const lv = ML.levelGoals(state);
      const act = lv.find(l => l.status === 'ACTIVE LEVEL');
      html += line('Level Goals / Sinking Funds', goalsC + lv.reduce((t, l) => t + l.savedTotal, 0), lv.reduce((t, l) => t + l.target, 0), act ? 'Active: Level ' + act.level + ' ' + esc(act.name) : 'All levels unlocked');
    }
    html += `<div class="group">Transactions</div>` + (d.txs.length ? d.txs.map(r => txRow(r)).join('') : '<div class="empty">No transactions yet.</div>');
    openSheet(html, 'drill-' + bucket);
  }

  // ------------------------------------------------------------------ LEVELS
  function renderLevels() {
    const s = summary();
    const peel = ML.peelOff(state, s);
    const lv = ML.levelGoals(state, peel.monthly);
    const p = state.settings.peel;
    const applied = state.peelApplied && state.peelApplied[s.ym];
    return `
      <section class="card" data-testid="peel-engine">
        <h2>Peel-off Engine <span class="hint">core ${state.settings.coreSavingsFloorPct}% protected first</span></h2>
        <div class="toggle"><div><div>Surplus savings above ${state.settings.coreSavingsFloorPct}%</div><div class="d">Projected surplus after bills, floor & caps: ${money(peel.surplusSavings)}</div></div><button class="switch ${p.surplusSavings ? 'on' : ''}" data-act="peel-toggle" data-src="surplusSavings" aria-label="Peel surplus savings"></button></div>
        <div class="toggle"><div><div>Leftover fun money (Wants)</div><div class="d">Projected unused Wants by month end: ${money(peel.funMoney)}</div></div><button class="switch ${p.funMoney ? 'on' : ''}" data-act="peel-toggle" data-src="funMoney" aria-label="Peel fun money"></button></div>
        <div class="stats" style="margin-top:12px">
          <div class="stat"><div class="k">Core floor</div><div class="v">${money(peel.coreFloor)}</div></div>
          <div class="stat"><div class="k">Peel / month</div><div class="v" style="color:var(--primary)">${money(peel.monthly)}</div></div>
          <div class="stat"><div class="k">From</div><div class="v" style="font-size:13px;line-height:1.3">${money(peel.fromSurplus)} + ${money(peel.fromFun)}</div></div>
        </div>
        <div style="margin-top:12px;display:flex;gap:8px"><button class="btn" data-act="apply-peel" ${applied ? 'disabled' : ''}>${applied ? '✓ Applied for ' + ML.monthLabel(s.ym) : 'Apply ' + ML.monthLabel(s.ym) + ' peel-off'}</button><button class="btn sec" data-act="add-level">+ Add level</button></div>
      </section>
      <div class="group">Level Goals</div>
      <div data-testid="levels">${lv.map((g, i) => `
        <div class="lvl ${g.status === 'UNLOCKED' ? 'unlocked' : g.status === 'ACTIVE LEVEL' ? 'active' : 'locked'}" data-level="${g.level}">
          <div class="rail"><div class="node">${g.status === 'UNLOCKED' ? '✓' : g.level}</div>${i < lv.length - 1 ? '<div class="stem"></div>' : ''}</div>
          <div class="body">
            <div class="title"><span>${esc(g.emoji || '')} ${esc(g.name)}</span><span class="st">${g.status}</span></div>
            <div class="xp"><i style="width:${g.pct * 100}%"></i></div>
            <div class="foot"><span><b>${money(g.savedTotal)}</b> / ${money(g.target)}</span><span>${g.status === 'UNLOCKED' ? 'Unlocked' : g.unlockMonth ? 'Unlocks ~' + ML.monthLabel(g.unlockMonth, true) : 'No peel-off yet'}</span></div>
            ${(g.boosts || []).length ? `<div class="note" style="margin-top:4px">Boosts: ${g.boosts.map(b => '+' + money(b.amount) + ' ' + esc(b.note || '')).join(', ')}</div>` : ''}
            <div class="acts">
              <button class="btn sec small" data-act="boost" data-id="${g.id}">+ Boost</button>
              <button class="btn sec small" data-act="edit-level" data-id="${g.id}">Edit</button>
              <button class="btn sec small" data-act="move-level" data-id="${g.id}" data-dir="-1" ${i === 0 ? 'disabled' : ''}>↑</button>
              <button class="btn sec small" data-act="move-level" data-id="${g.id}" data-dir="1" ${i === lv.length - 1 ? 'disabled' : ''}>↓</button>
            </div>
          </div>
        </div>`).join('')}</div>`;
  }

  function levelForm(g) {
    const isNew = !g;
    g = g || { name: '', emoji: '🎯', target: '', saved: 0 };
    openSheet(`<h2>${isNew ? 'New Level Goal' : 'Edit Level'}<button class="close" data-act="close-sheet">✕</button></h2>
      <div class="field"><label>Name</label><input type="text" id="lvName" value="${esc(g.name)}" placeholder="e.g. Roof Top Tent"></div>
      <div class="field"><label>Icon</label><input type="text" id="lvEmoji" value="${esc(g.emoji || '')}" maxlength="4"></div>
      <div class="field"><label>Target ($)</label><input type="number" id="lvTarget" value="${esc(g.target)}" min="1"></div>
      <div class="field"><label>Saved so far ($)</label><input type="number" id="lvSaved" value="${esc(g.saved || 0)}" min="0"></div>
      <div style="display:flex;gap:8px;margin-top:14px"><button class="btn" data-act="save-level" data-id="${g.id || ''}">Save</button>${isNew ? '' : `<button class="btn danger" data-act="delete-level" data-id="${g.id}">Delete</button>`}</div>`, 'level-form');
  }

  // ------------------------------------------------------------------ ACTIVITY
  const REVIEW_PAGE = 30;
  let reviewShown = REVIEW_PAGE;
  function txListHtml() {
    const { rows } = ML.effectiveRows(state);
    const q = actSearch.trim().toLowerCase();
    let list = rows.filter(r => {
      if (actFilter === 'transfers') return r.kind === 'transfer';
      if (actFilter === 'all') return true;
      return r.bucket === actFilter;
    }).filter(r => !q || (r.merchant + ' ' + ML.catName(r.category)).toLowerCase().includes(q));
    list.sort((a, b) => (a.date < b.date ? 1 : a.date > b.date ? -1 : 0));
    const excludedCount = rows.filter(r => r.kind === 'transfer').length;
    return list.length ? list.slice(0, 120).map(r => txRow(r, { override: true })).join('') : live && !state.transactions.some(t => !t.deleted) ? '<div class="empty" data-testid="tx-empty-live">Connected—waiting for @Buffett\'s first Finance sync</div>' : '<div class="empty">No transactions match.</div>';
  }

  function renderActivity() {
    const queue = ML.reviewQueue(state);
    const shown = queue.slice(0, reviewShown);
    const remaining = queue.length - shown.length;
    const excludedCount = ML.effectiveRows(state).rows.filter(r => r.kind === 'transfer').length;
    return `
      <section class="card" data-testid="review-queue">
        <h2>Review Queue <span class="hint">${queue.length} to review</span></h2>
        <div class="note" data-testid="review-window" style="margin:-4px 0 10px">Showing the last 2 months (older history stays saved)</div>
        ${queue.length ? shown.map(reviewCard).join('') : '<div class="empty">All caught up ✓</div>'}
        ${remaining > 0 ? `<button class="btn sec small" data-act="review-more" data-testid="review-more" style="width:100%;margin-bottom:8px">Show more (${remaining} remaining)</button>` : ''}
        <div style="margin-top:10px"><button class="btn sec small" data-act="bulk-review-open" data-testid="bulk-review-open">Mark older reviewed…</button></div>
      </section>
      <section class="card">
        <h2>Transactions <span class="hint">${excludedCount} transfers excluded</span></h2>
        <input type="search" id="txSearch" placeholder="Search merchant or category" value="${esc(actSearch)}" style="margin-bottom:10px">
        <div class="pills">${[['all', 'All'], ['needs', 'Needs'], ['wants', 'Wants'], ['savings', 'Savings'], ['transfers', 'Transfers (Excluded)']].map(([k, n]) => `<button class="pill ${actFilter === k ? 'on' : ''}" data-act="filter" data-filter="${k}">${n}</button>`).join('')}</div>
        <div data-testid="tx-list">${txListHtml()}</div>
      </section>`;
  }

  function reviewCard(q) {
    const tx = q.tx, r = q.rows[0];
    const split = tx.splits && tx.splits.length;
    return `<div class="rq" data-rq="${esc(tx.id)}">
      <div class="head"><div class="ico" style="width:36px;height:36px;border-radius:11px;background:var(--surface2);display:flex;align-items:center;justify-content:center">${catIcon(r)}</div>
        <div class="grow" style="min-width:0"><div class="m" style="font-weight:650">${esc(tx.merchant)}</div><div class="s note">${fmtDate(tx.date)} · ${esc(acctName(tx.account_id))}${tx.pending ? ' · pending' : ''}</div></div>
        <div class="a num" style="margin-left:auto;font-weight:700">−${money(-tx.amount, { cents: true })}</div></div>
      <div class="reasons">${q.reasons.map(x => `<span class="tag ${x === 'Large' ? 'warn' : ''}">${x}</span>`).join('')}${split ? '<span class="tag">Split ' + tx.splits.map(s => ML.catName(s.category)).join(' + ') + '</span>' : ''}${tx.category ? '<span class="tag">Suggested: ' + esc(ML.catName(tx.category)) + '</span>' : ''}${r.ruled ? '<span class="tag">Rule: ' + esc(ML.catName(r.category)) + '</span>' : ''}</div>
      <select class="rq-cat" data-rq-cat="${esc(tx.id)}" data-testid="rq-cat" aria-label="Category for ${esc(tx.merchant)}">${reviewCategoryOptions(tx, r)}</select>
      ${split ? '' : `<label class="check"><input type="checkbox" data-always="${esc(tx.id)}" checked> Always apply to “${esc(tx.merchant)}”</label>`}
      <div class="actions">
        ${split ? `<button class="btn small" data-act="rq-confirm-split" data-id="${esc(tx.id)}">✓ Keep split</button>` : ''}
        <button class="btn sec small" data-act="rq-split" data-id="${esc(tx.id)}">Split</button>
        <button class="btn sec small ${tx.oneOff ? 'on' : ''}" data-act="rq-oneoff" data-id="${esc(tx.id)}">${tx.oneOff ? '✓ One-off' : 'One-off'}</button>
        <button class="btn sec small" data-act="rq-transfer" data-id="${esc(tx.id)}">Mark as transfer</button>
        <button class="btn sec small" data-act="rq-ok" data-id="${esc(tx.id)}">Looks right</button>
      </div>
    </div>`;
  }

  // v1.5.2: one compact grouped dropdown per Review item (Needs / Wants / Savings / Income / Transfer).
  // The current category (explicit, or from a merchant rule) is preselected; picking any option assigns it.
  function reviewCategoryOptions(tx, r) {
    const cur = tx.category || (r && r.ruled ? r.category : null) || '';
    const groups = [['needs', 'Needs'], ['wants', 'Wants'], ['savings', 'Savings'], ['income', 'Income'], ['transfer', 'Transfer']];
    return `<option value="" ${cur ? '' : 'selected'} disabled>Choose category…</option>` + groups.map(([b, label]) =>
      `<optgroup label="${label}">${ML.CATEGORIES.filter(c => c.bucket === b).map(c => `<option value="${c.id}" ${c.id === cur ? 'selected' : ''}>${esc(c.name)}</option>`).join('')}</optgroup>`).join('');
  }

  function splitForm(tx) {
    const total = Math.abs(tx.amount);
    const parts = tx._splitDraft || (tx.splits ? clone(tx.splits) : [{ category: 'groceries', amount: ML.r2(total / 2) }, { category: 'shopping', amount: ML.r2(total - ML.r2(total / 2)) }]);
    tx._splitDraft = parts;
    const opts = sel => ML.CATEGORIES.filter(c => ['needs', 'wants', 'savings'].includes(c.bucket)).map(c => `<option value="${c.id}" ${c.id === sel ? 'selected' : ''}>${esc(c.name)}</option>`).join('');
    const sum = ML.r2(parts.reduce((s, p) => s + (Number(p.amount) || 0), 0));
    openSheet(`<h2>Split Transaction<button class="close" data-act="close-sheet">✕</button></h2>
      <div class="note">${esc(tx.merchant)} · ${money(total, { cents: true })} total. Split big-box runs between e.g. Groceries and Shopping.</div>
      <div id="splitParts">${parts.map((p, i) => `<div class="splitrow"><select data-split-cat="${i}">${opts(p.category)}</select><input type="number" step="0.01" data-split-amt="${i}" value="${p.amount}"><button class="btn sec small" data-act="split-remove" data-i="${i}" ${parts.length <= 2 ? 'disabled' : ''}>✕</button></div>`).join('')}</div>
      <div class="meta" style="margin-top:8px"><span>Split total ${money(sum, { cents: true })} of ${money(total, { cents: true })}</span><span>${Math.abs(sum - total) < 0.005 ? '✓ balanced' : 'off by ' + money(total - sum, { cents: true })}</span></div>
      <div style="display:flex;gap:8px;margin-top:12px"><button class="btn sec" data-act="split-add" data-id="${esc(tx.id)}">+ Add part</button><button class="btn" data-act="split-save" data-id="${esc(tx.id)}" ${Math.abs(sum - total) < 0.005 ? '' : 'disabled'}>Save split</button></div>`, 'split-form');
  }

  // ------------------------------------------------------------------ TRENDS
  function momChart(data) {
    const W = 340, H = 190, pl = 34, pb = 24, pt = 10;
    const max = Math.max(...data.map(d => Math.max(d.income, d.spending, d.savings)), 1) * 1.1;
    const gw = (W - pl - 6) / data.length, bw = Math.min(14, gw / 4);
    const y = v => pt + (H - pt - pb) * (1 - v / max);
    let g = '';
    for (let i = 0; i <= 3; i++) { const v = max * i / 3; g += `<line x1="${pl}" x2="${W}" y1="${y(v)}" y2="${y(v)}" stroke="var(--line)"/><text x="${pl - 5}" y="${y(v) + 3}" text-anchor="end" font-size="9" fill="var(--muted)">${v >= 1000 ? (v / 1000).toFixed(1) + 'k' : Math.round(v)}</text>`; }
    data.forEach((d, i) => {
      const x0 = pl + gw * i + gw / 2 - bw * 1.6;
      [['income', 'var(--income)'], ['spending', 'var(--accent)'], ['savings', 'var(--primary)']].forEach(([k, c], j) => {
        g += `<rect x="${x0 + j * bw * 1.1}" y="${y(d[k])}" width="${bw}" height="${Math.max(0, H - pb - y(d[k]))}" rx="2" fill="${c}" ${d.complete ? '' : 'opacity=".55"'}/>`;
      });
      g += `<text x="${pl + gw * i + gw / 2}" y="${H - 7}" text-anchor="middle" font-size="10" fill="var(--muted)">${ML.monthLabel(d.ym)}${d.complete ? '' : '*'}</text>`;
    });
    return `<svg viewBox="0 0 ${W} ${H}" width="100%" role="img" aria-label="Month over month chart" data-testid="mom-chart">${g}</svg>`;
  }

  function renderTrends() {
    const data = ML.trends(state, trendRange);
    const s = summary();
    const last = data.filter(d => d.complete).slice(-1)[0] || data[data.length - 1];
    const roll = ML.rollingByCategory(state, rollN).filter(c => c.avg > 0 || c.cap > 0).sort((a, b) => b.avg - a.avg);
    const rec = state.recurring.filter(r => !r.deleted);
    const today = Number(state.today.slice(8, 10));
    const nextDate = r => r.day >= today ? ML.monthLabel(s.ym) + ' ' + r.day : ML.monthLabel(ML.addMonths(s.ym, 1)) + ' ' + r.day;
    const recTotal = rec.reduce((t, r) => t + r.amount, 0);
    return `
      <section class="card">
        <h2>Month over Month <span class="hint">* = month to date</span></h2>
        <div class="pills">${[3, 6].map(n => `<button class="pill ${trendRange === n ? 'on' : ''}" data-act="range" data-n="${n}">${n} months</button>`).join('')}</div>
        ${momChart(data)}
        <div class="legend"><span><i style="background:var(--income)"></i>Income</span><span><i style="background:var(--accent)"></i>True spending</span><span><i style="background:var(--primary)"></i>Savings</span></div>
        <div class="stats" style="margin-top:12px" data-testid="trend-stats">
          <div class="stat"><div class="k">Savings rate (${ML.monthLabel(s.ym)})</div><div class="v">${Math.round(s.savingsRate * 100)}%</div></div>
          <div class="stat"><div class="k">Net before investing</div><div class="v">${money(s.netBeforeInvesting)}</div></div>
          <div class="stat"><div class="k">Net after investing</div><div class="v">${money(s.netAfterInvesting)}</div></div>
        </div>
        <div class="note" style="margin-top:8px">Last full month (${ML.monthLabel(last.ym)}): savings rate ${Math.round(last.savingsRate * 100)}%, net after investing ${money(last.after)}. Transfers and card payments are excluded; irregular income is included in income but kept out of the baseline.</div>
      </section>
      <section class="card" data-testid="rolling">
        <h2>Rolling Averages by Category</h2>
        <div class="pills">${[3, 6].map(n => `<button class="pill ${rollN === n ? 'on' : ''}" data-act="roll" data-n="${n}">${n}-month</button>`).join('')}</div>
        ${roll.map(c => `<div class="cat"><div class="row"><b style="font-weight:600"><span class="dot" style="display:inline-block;background:${bucketColor(c.bucket)};margin-right:6px"></span>${esc(c.name)}</b><b class="num">${money(c.avg)}<span class="c"> / mo · cap ${money(c.cap)}</span></b></div>
          <div class="meta" style="margin-top:4px"><span>${c.vsCap > 0.5 ? money(c.vsCap) + ' over cap' : c.vsCap < -0.5 ? money(-c.vsCap) + ' under cap' : 'at cap'}${c.prior != null ? ' · prior ' + money(c.prior) : ''}</span>${c.creep ? '<span class="badge fast">Creeping up</span>' : c.vsCap > 0 ? '<span class="badge over">Above cap</span>' : '<span class="badge on">OK</span>'}</div></div>`).join('')}
      </section>
      <section class="card" data-testid="recurring">
        <h2>Recurring Bills & Subscriptions <span class="hint num">${money(recTotal)}/mo</span></h2>
        ${rec.length ? '' : '<div class="empty">No recurring bills yet.</div>'}${rec.slice().sort((a, b) => a.day - b.day).map(r => `<div class="tx"><div class="ico">${r.priceHike ? '📈' : '🔁'}</div><div class="grow"><div class="m">${esc(r.name)}</div><div class="s">Next ${nextDate(r)}${r.varies ? ' · varies' : ''}${r.priceHike ? ' · price up from ' + money(r.priceHike.from, { cents: true }) : ''}</div></div><div class="a num">${money(r.amount, { cents: true })}</div><button class="btn ${r.flagged ? '' : 'sec'} small" data-act="flag" data-id="${r.id}">${r.flagged ? '⚑ Flagged' : 'Flag for Buffett'}</button></div>`).join('')}
      </section>`;
  }

  // ------------------------------------------------------------------ ROCKET MONEY CSV IMPORT (v1.4.0)
  // The CSV is read and parsed in the browser only; in live mode rows go straight from the browser to Supabase.
  let imp = null; // { parsed, fileName, skipIgnored, selected, busy, progress, summary, error }
  const fmtN = n => Number(n || 0).toLocaleString('en-US');
  const typeLabel = t => ({ checking: 'Checking', savings: 'Savings', credit: 'Credit card', investment: 'Investment', loan: 'Loan', other: 'Other' }[t] || t);
  const shortDate = d => { const [y, m, dd] = d.split('-').map(Number); return new Date(Date.UTC(y, m - 1, dd)).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric', timeZone: 'UTC' }); };

  // v1.5.0: where would an import be written right now?
  function importDestination() {
    if (live && cloud && cloud.hid) return 'cloud';
    if (booting) return 'checking';
    return 'local';
  }
  function destinationBanner() {
    const d = importDestination();
    if (d === 'cloud') return '<div class="dest-banner cloud" data-testid="rm-destination" data-dest="cloud"><b>Destination: Shared Cloud Budget (Supabase)</b><span>Saved to your household budget and visible on both phones.</span></div>';
    if (d === 'checking') return '<div class="dest-banner warn" data-testid="rm-destination" data-dest="checking"><b>Checking sign-in…</b><span>Please wait a moment before importing.</span></div>';
    const why = forceDemo && authUser ? 'You are previewing demo data while signed in.' : (authUser ? 'You are signed in, but not connected to your household budget.' : 'You are not signed in.');
    return '<div class="dest-banner warn" data-testid="rm-destination" data-dest="local"><b>Destination: Local Demo Mode (this device only — sign in first to sync to your shared budget)</b><span>' + esc(why) + ' Nothing imported here reaches Supabase.</span>' + (cloudReady && !forceDemo ? ' <button class="btn small" data-act="signin" data-testid="rm-dest-signin">Sign in</button>' : '') + (forceDemo && authUser ? ' <a class="btn small" href="./" data-testid="rm-dest-live">Back to live</a>' : '') + '</div>';
  }

  function importSection() {
    return `
      <section class="card" data-testid="rm-import">
        <h2>Import Rocket Money CSV</h2>
        ${destinationBanner()}
        <div class="note">Upload a Rocket Money transaction export. You'll see a preview of every account before anything is imported. Rows that overlap transactions already synced from your bank are skipped automatically, and re-uploading the same file won't create duplicates.${live ? '' : ' In demo mode the import stays in this browser.'} The file never leaves your device except to save into ${live ? 'your household budget' : 'demo data'}.</div>
        <input type="file" id="rmCsvFile" accept=".csv,text/csv,text/plain,*/*" hidden data-testid="rm-file">
        <div style="margin-top:10px"><button class="btn" data-act="rm-pick" data-testid="rm-pick">Choose CSV file</button></div>
        <div style="margin-top:10px"><button class="btn sec small" data-act="bulk-review-open" data-testid="bulk-review-settings">Mark older transactions reviewed…</button></div>
      </section>`;
  }

  // v1.5.4: the phone only holds the last 12 months, so in live mode overlap cutoffs use the full server history index.
  const currentPlan = () => MLImport.buildPlan(imp.parsed, imp.overlapTx ? { accounts: state.accounts, transactions: imp.overlapTx } : state, { skipIgnored: imp.skipIgnored, selected: imp.selected });
  async function loadOverlapIndex() {
    if (!live || !cloud || importDestination() !== 'cloud') return;
    try { imp.overlapTx = await cloud.overlapIndex(); imp.overlapError = ''; }
    catch (e) { imp.overlapTx = null; imp.overlapError = 'Could not check older history for overlap: ' + (e.message || e); }
  }

  function renderImportSheet() {
    if (!imp) return;
    if (imp.summary) {
      const s = imp.summary;
      const cloudSaved = !!s.serverConfirmed;
      openSheet(`<h2>Import complete<button class="close" data-act="rm-cancel">✕</button></h2>
        ${destinationBanner()}
        <div class="imp-summary" data-testid="rm-summary">
          <div class="stat"><div class="k">${cloudSaved ? 'Saved (server-confirmed)' : 'Imported (this device)'}</div><div class="v" data-testid="rm-sum-imported">${fmtN(s.imported)}</div></div>
          <div class="stat"><div class="k">Newly inserted</div><div class="v" data-testid="rm-sum-inserted">${fmtN(s.inserted)}</div></div>
          <div class="stat"><div class="k">Already present (updated)</div><div class="v" data-testid="rm-sum-updated">${fmtN(s.updated)}</div></div>
          <div class="stat"><div class="k">Overlap skipped</div><div class="v" data-testid="rm-sum-overlap">${fmtN(s.overlapSkipped)}</div></div>
          <div class="stat"><div class="k">Ignored skipped</div><div class="v" data-testid="rm-sum-ignored">${fmtN(s.ignoredSkipped)}</div></div>
          <div class="stat"><div class="k">Accounts matched</div><div class="v" data-testid="rm-sum-matched">${fmtN(s.accountsMatched)}</div></div>
          <div class="stat"><div class="k">Accounts created${cloudSaved ? ' (server-confirmed)' : ''}</div><div class="v" data-testid="rm-sum-created">${fmtN(s.accountsCreated)}</div></div>
          <div class="stat"><div class="k">Auto-categorized (new rows)</div><div class="v" data-testid="rm-sum-auto">${fmtN(s.autoCategorized)}</div></div>
        </div>
        ${s.updated ? `<div class="note" style="margin-top:8px">${fmtN(s.updated)} row${s.updated === 1 ? ' was' : 's were'} already imported before and ${s.updated === 1 ? 'was' : 'were'} refreshed (your categories and edits were kept).</div>` : ''}
        <div class="note" style="margin-top:8px" data-testid="rm-sum-dest">${cloudSaved ? 'Supabase confirmed these rows are saved in your shared household budget.' : 'Saved to demo data on this device only — not in your shared budget.'}</div>
        <div style="margin-top:14px"><button class="btn" data-act="rm-cancel" data-testid="rm-done">Done</button></div>`, 'rm-import');
      return;
    }
    const plan = currentPlan();
    const t = plan.totals;
    const rows = plan.accounts.map(a => `
      <label class="imp-acct ${a.selected ? '' : 'off'}" data-testid="rm-acct" data-key="${esc(a.key)}">
        <input type="checkbox" data-rm-acct="${esc(a.key)}" ${a.selected ? 'checked' : ''} ${imp.busy ? 'disabled' : ''} aria-label="Import ${esc(a.name)}">
        <div class="grow">
          <div class="m">${esc(a.name)}${a.mask ? ' <span class="c">••' + esc(a.mask) + '</span>' : ''}</div>
          <div class="s">${esc(typeLabel(a.type))}${a.institution ? ' · ' + esc(a.institution) : ''}</div>
          <div class="s">${a.matched ? `<span class="badge on" data-testid="rm-match">Matched: ${esc(a.matchedName)}</span>` : '<span class="badge" data-testid="rm-new">New account</span>'}${a.matched && a.cutoff ? ` <span data-testid="rm-cutoff">Live history starts ${esc(shortDate(a.cutoff))} — CSV rows on/after skipped</span>` : ''}</div>
          <div class="s num" data-testid="rm-counts">${fmtN(a.toImport)} to import · ${fmtN(a.overlapSkipped)} overlap skipped${a.ignoredSkipped ? ' · ' + fmtN(a.ignoredSkipped) + ' ignored skipped' : ''}</div>
        </div>
      </label>`).join('');
    const pct = imp.progress && imp.progress.total ? Math.round(100 * imp.progress.done / imp.progress.total) : 0;
    openSheet(`<h2>Import Rocket Money CSV<button class="close" data-act="rm-cancel" ${imp.busy ? 'disabled' : ''}>✕</button></h2>
      ${destinationBanner()}
      <div class="note" data-testid="rm-file-name">${esc(imp.fileName)} · ${fmtN(imp.parsed.rows.length)} rows · ${plan.accounts.length} account${plan.accounts.length === 1 ? '' : 's'}${t.invalid ? ' · ' + fmtN(t.invalid) + ' unreadable row' + (t.invalid === 1 ? '' : 's') + ' skipped' : ''}</div>
      <div class="toggle" style="margin-top:8px"><div><div>Skip rows marked Ignored From = everything</div><div class="d">Rows you hid in Rocket Money stay out of MoneyLine.</div></div><button class="switch ${imp.skipIgnored ? 'on' : ''}" data-act="rm-toggle-ignored" data-testid="rm-skip-ignored" role="switch" aria-checked="${imp.skipIgnored}" aria-label="Skip rows marked Ignored From = everything" ${imp.busy ? 'disabled' : ''}></button></div>
      <div class="note" data-testid="rm-autocat" style="margin-top:8px"><b>${fmtN(t.autoCategorized)}</b> row${t.autoCategorized === 1 ? '' : 's'} will be auto-categorized from Rocket Money's Category · <b>${fmtN(t.uncategorized)}</b> left uncategorized for Review. Rows already imported keep your edits.</div>
      <div class="group">Accounts in this file</div>
      <div class="imp-list">${rows}</div>
      ${imp.error ? `<div class="demo-banner" data-testid="rm-error" style="margin-top:10px">Import failed: ${esc(imp.error)}</div>` : ''}
      ${imp.busy ? `<div class="imp-progress" data-testid="rm-progress"><div class="bar"><i style="width:${pct}%"></i></div><div class="note" data-testid="rm-progress-text">Importing ${fmtN(imp.progress ? imp.progress.done : 0)} / ${fmtN(imp.progress ? imp.progress.total : t.toImport)}...</div></div>` : ''}
      <div style="display:flex;gap:8px;margin-top:14px"><button class="btn" data-act="rm-import" data-testid="rm-import-btn" ${imp.busy || !t.toImport || importDestination() === 'checking' || (importDestination() === 'cloud' && !imp.overlapTx) ? 'disabled' : ''}>${importDestination() === 'cloud' ? 'Import' : 'Import to this device only:'} ${fmtN(t.toImport)} transaction${t.toImport === 1 ? '' : 's'}</button><button class="btn sec" data-act="rm-cancel" data-testid="rm-cancel" ${imp.busy ? 'disabled' : ''}>Cancel</button></div>`, 'rm-import');
  }

  async function onCsvPicked(file) {
    if (!file) return;
    try {
      const text = await file.text();
      const parsed = MLImport.parseRocketMoney(text);
      if (!parsed.ok) { toast(parsed.error); return; }
      if (!parsed.rows.length) { toast('No transactions found in that CSV.'); return; }
      imp = { parsed, fileName: file.name || 'export.csv', skipIgnored: true, selected: {}, busy: false, progress: null, summary: null, error: '' };
      renderImportSheet();
      if (live && cloud) { await loadOverlapIndex(); renderImportSheet(); }
    } catch (e) { toast('Could not read that file: ' + (e.message || e)); }
  }

  async function runImport() {
    if (!imp || imp.busy) return;
    const dest = importDestination();
    if (dest === 'cloud' && !imp.overlapTx) {
      await loadOverlapIndex();
      if (!imp.overlapTx) { imp.error = (imp.overlapError || 'Could not check older history for overlap.') + ' Nothing was imported.'; renderImportSheet(); return; }
    }
    const plan = currentPlan();
    if (!plan.totals.toImport) return;
    if (dest === 'checking') { imp.error = 'Still checking your sign-in. Please wait a moment and try again.'; renderImportSheet(); return; }
    imp.busy = true; imp.error = ''; imp.progress = { done: 0, total: plan.totals.toImport };
    renderImportSheet();
    try {
      let summary;
      if (dest === 'cloud') {
        if (cloud.hasDirty()) await cloud.push(state); // save pending edits first so the refresh below can't lose them
        const res = await cloud.importRocketMoney(plan, (done, total) => { imp.progress = { done, total }; renderImportSheet(); });
        const next = await cloud.pull(clone(state));
        next.today = todayLocal(); next.settings.theme = state.settings.theme;
        state = next; lastSnap = clone(state); cloud.saveCache(state);
        summary = { imported: res.confirmed, inserted: res.inserted, updated: res.updated, serverConfirmed: true, overlapSkipped: plan.totals.overlapSkipped, ignoredSkipped: plan.totals.ignoredSkipped, accountsMatched: plan.totals.accountsMatched, accountsCreated: res.accountsCreated, autoCategorized: plan.totals.autoCategorized, uncategorized: plan.totals.uncategorized };
      } else {
        // Safety: never silently write to demo data if a sign-in session exists and we are not deliberately in demo preview.
        if (cloud && !forceDemo) {
          let u = null; try { u = await cloud.session(); } catch (e) {}
          if (u) throw new Error('You are signed in, but MoneyLine is not connected to your shared budget right now. Nothing was imported. Reload the app (or sign in again) and retry.');
        }
        const batches = MLImport.chunk(plan.txRows, MLImport.BATCH_SIZE);
        let done = 0;
        for (const b of batches) { done += b.length; imp.progress = { done, total: plan.txRows.length }; renderImportSheet(); await new Promise(r => setTimeout(r, 120)); }
        const res = MLImport.applyPlanLocal(state, plan);
        try { localStorage.setItem(KEY, JSON.stringify(state)); } catch (e) {}
        summary = { ...res, serverConfirmed: false };
      }
      imp.busy = false; imp.summary = summary;
      render(); renderImportSheet();
    } catch (e) {
      imp.busy = false; imp.error = (e && e.message) || String(e);
      renderImportSheet();
    }
  }


  // ------------------------------------------------------------------ BULK MARK REVIEWED (v1.5.0)
  let bulk = null; // { date, busy, error, done }
  function bulkCount() { return ML.unreviewedBefore(state.transactions, bulk && bulk.date).length; }
  function renderBulkSheet() {
    if (!bulk) return;
    const n = bulkCount();
    const dest = live && cloud ? 'Shared Cloud Budget (Supabase)' : 'Local Demo Mode (this device only)';
    openSheet(`<h2>Mark older reviewed<button class="close" data-act="bulk-review-cancel" ${bulk.busy ? 'disabled' : ''}>✕</button></h2>
      <div class="note">Marks every unreviewed transaction dated before the chosen date as reviewed, so your Review queue stays focused on recent or unclear transactions. Categories are not changed.</div>
      <div class="field" style="margin-top:10px"><label>Mark reviewed before</label><input type="date" id="bulkDate" data-testid="bulk-date" value="${esc(bulk.date)}" ${bulk.busy ? 'disabled' : ''}></div>
      <div class="note" data-testid="bulk-count" style="margin-top:8px"><b>${fmtN(n)}</b> unreviewed transaction${n === 1 ? '' : 's'} before ${esc(bulk.date || '—')} · Destination: ${dest}</div>
      ${bulk.error ? `<div class="demo-banner" data-testid="bulk-error" style="margin-top:10px">Could not update: ${esc(bulk.error)}</div>` : ''}
      ${bulk.done != null ? `<div class="demo-banner" data-testid="bulk-done" style="margin-top:10px">Marked ${fmtN(bulk.done)} transaction${bulk.done === 1 ? '' : 's'} reviewed${live && cloud ? ' (confirmed by Supabase)' : ''}.</div>` : ''}
      <div style="display:flex;gap:8px;margin-top:14px"><button class="btn" data-act="bulk-review-confirm" data-testid="bulk-confirm" ${bulk.busy || !n || !bulk.date ? 'disabled' : ''}>Mark ${fmtN(n)} transaction${n === 1 ? '' : 's'} reviewed</button><button class="btn sec" data-act="bulk-review-cancel" ${bulk.busy ? 'disabled' : ''}>Close</button></div>`, 'bulk-review');
  }
  async function confirmBulkReview() {
    if (!bulk || bulk.busy || !bulk.date) return;
    const date = bulk.date;
    bulk.busy = true; bulk.error = ''; bulk.done = null; renderBulkSheet();
    try {
      let confirmed;
      if (live && cloud) {
        if (cloud.hasDirty()) await cloud.push(state);
        const res = await cloud.markReviewedBefore(date);
        confirmed = res.updated;
        const ids = new Set(res.ids);
        for (const t of state.transactions) if (ids.has(t.id) || (!t.deleted && !t.reviewed && t.date < date)) t.reviewed = true;
        lastSnap = clone(state); cloud.saveCache(state);
        try { const next = await cloud.pull(clone(state)); next.today = todayLocal(); next.settings.theme = state.settings.theme; state = next; lastSnap = clone(state); cloud.saveCache(state); } catch (e) {}
      } else {
        confirmed = ML.markReviewedBefore(state.transactions, date);
        try { localStorage.setItem(KEY, JSON.stringify(state)); } catch (e) {}
      }
      bulk.busy = false; bulk.done = confirmed;
      render(); renderBulkSheet();
    } catch (e) {
      bulk.busy = false; bulk.error = (e && e.message) || String(e);
      renderBulkSheet();
    }
  }

  // ------------------------------------------------------------------ SETTINGS
  function renderSettings() {
    const st = state.settings, pay = st.pay, plan = ML.paycheckPlan(pay, curMonth());
    const t = st.targets;
    return `
      <section class="card" data-testid="pay-settings">
        <h2>Steady Paycheck Baseline</h2>
        <div class="field"><label>Pay schedule</label><select data-set="pay.frequency">${[['monthly', 'Monthly'], ['semimonthly', 'Semi-monthly (2×/mo)'], ['biweekly', 'Biweekly (every 2 weeks)']].map(([k, n]) => `<option value="${k}" ${pay.frequency === k ? 'selected' : ''}>${n}</option>`).join('')}</select></div>
        <div class="field"><label>Net per paycheck ($)</label><input type="number" data-set="pay.amount" value="${pay.amount}"></div>
        ${pay.frequency === 'biweekly' ? `<div class="field"><label>A known payday</label><input type="date" data-set="pay.anchorDate" value="${esc(pay.anchorDate || '')}"></div>` : ''}
        <div class="note" style="margin-top:8px">Steady monthly income: <b class="num" style="color:var(--text)">${money(plan.steady)}</b>${pay.frequency === 'biweekly' ? ' (paycheck × 26 ÷ 12)' : ''}. ${ML.monthLabel(curMonth())} has ${plan.count} payday${plan.count === 1 ? '' : 's'}${plan.threePaycheckMonth ? ` — 3-paycheck month, extra ${money(plan.windfall)} treated as a windfall` : ''}. Irregular income (refunds, sales, bonuses) is tracked separately.</div>
      </section>
      <section class="card">
        <h2>Needs / Wants / Savings Targets</h2>
        ${['needs', 'wants', 'savings'].map(b => `<div class="field"><label><span class="dot" style="display:inline-block;background:${bucketColor(b)};margin-right:6px"></span>${bucketName(b)} %</label><input type="number" data-set="targets.${b}" value="${t[b]}" min="0" max="100"></div>`).join('')}
        <div class="field"><label>Core savings floor %</label><input type="number" data-set="coreSavingsFloorPct" value="${st.coreSavingsFloorPct}" min="0" max="100"></div>
        <div class="field"><label>Large-transaction review ($)</label><input type="number" data-set="largeThreshold" value="${st.largeThreshold}"></div>
        <div class="note" style="margin-top:8px">${t.needs + t.wants + t.savings === 100 ? 'Targets add up to 100%.' : '<span style="color:var(--accent)">Targets add up to ' + (t.needs + t.wants + t.savings) + '% (should be 100%).</span>'}</div>
      </section>
      <section class="card" data-testid="caps-settings">
        <h2>Category Caps <span class="hint">monthly budget per category</span></h2>
        ${['needs', 'wants'].map(bk => `<div class="group">${bucketName(bk)}</div>` + ML.CATEGORIES.filter(c => c.bucket === bk).map(c => `<div class="field"><label><span class="dot" style="display:inline-block;background:${bucketColor(bk)};margin-right:6px"></span>${esc(c.name)}${c.group === 'Fixed Bills' ? ' <span style="color:var(--muted)">· fixed</span>' : ''}</label><input type="number" inputmode="decimal" data-cap="${c.id}" value="${Number(st.caps[c.id]) || 0}" min="0"></div>`).join('')).join('')}
        <div class="note" style="margin-top:8px">Caps total: <b class="num" style="color:var(--text)">${money(Object.values(st.caps || {}).reduce((a, v) => a + (Number(v) || 0), 0))}</b>. They drive the Monthly Projection and the peel-off into Level Goals.</div>
      </section>
      ${importSection()}
      <section class="card" data-testid="theme-settings">
        <h2>Theme <span class="hint">Crepe &amp; Timber is the default</span></h2>
        <div class="themes">${Object.values(THEMES).map(th => `<button class="theme ${document.documentElement.getAttribute('data-theme') === th.id ? 'on' : ''}" data-act="theme" data-theme-id="${th.id}"><img src="icons/logo-ml2.svg" alt="${th.name} logo"><div>${th.name}</div><div class="sw"><i style="background:${th.bg};border:1px solid #8a7d6a"></i><i style="background:${th.primary}"></i><i style="background:${th.accent}"></i></div></button>`).join('')}</div>
      </section>
      <section class="card">
        <h2>Merchant Rules <span class="hint">${state.rules.filter(r => !r.deleted).length}</span></h2>
        ${state.rules.filter(r => !r.deleted).map(r => `<div class="tx"><div class="ico">⚙️</div><div class="grow"><div class="m">“${esc(r.pattern)}”</div><div class="s">→ ${esc(ML.catName(r.category))} · ${bucketName(r.bucket)}</div></div><button class="btn sec small" data-act="del-rule" data-id="${r.id}">Remove</button></div>`).join('') || '<div class="empty">No rules yet.</div>'}
      </section>
      <section class="card" data-testid="sync-status">
        <h2>Shared Household <span class="hint">Jake &amp; Ashley</span></h2>
        ${live ? `
        <div class="tx"><div class="ico">☁️</div><div class="grow"><div class="m">Connected · ${esc((household && household.name) || 'Household')}</div><div class="s">Signed in as ${esc(authUser && authUser.email || '')}${(household && household.members || []).length ? ' · members: ' + esc(household.members.join(', ')) : ''}. Changes sync to both phones in real time.</div></div></div>
        <div class="tx"><div class="ico">🔒</div><div class="grow"><div class="m">Bank sync: owned by Buffett</div><div class="s">Read-only Finance connector → moneyline_* tables. ${state.transactions.filter(t => !t.deleted).length} transaction${state.transactions.filter(t => !t.deleted).length === 1 ? '' : 's'} synced so far.</div></div></div>
        <div style="display:flex;gap:8px;margin-top:10px"><button class="btn sec" data-act="sync-now">Sync now</button><button class="btn sec" data-act="signout">Sign out</button><a class="btn sec" href="?demo=1" style="text-decoration:none">Preview demo</a></div>`
        : `
        <div class="tx"><div class="ico">🧪</div><div class="grow"><div class="m">Demo mode (local)</div><div class="s">All numbers are mock DEMO DATA. Nothing is synced or saved to the cloud.</div></div></div>
        <div class="tx"><div class="ico">🔒</div><div class="grow"><div class="m">Bank sync: owned by Buffett</div><div class="s">Read-only Finance connector → MoneyLine's moneyline_* tables in your household.</div></div></div>
        ${cloudReady ? `<div style="display:flex;gap:8px;margin-top:10px"><button class="btn" data-act="signin">Sign in to shared budget</button>${forceDemo && authUser ? '<a class="btn sec" href="./" style="text-decoration:none">Back to live</a>' : ''}</div>` : ''}`}
      </section>
      ${live ? `<section class="card"><div class="note">MoneyLine v1.5.4 · shared household sync</div></section>` : `<section class="card"><button class="btn sec" data-act="reset">Reset demo data</button><div class="note" style="margin-top:8px">MoneyLine v1.5.4 · demo data</div></section>`}`;
  }

  // ------------------------------------------------------------------ shell
  const ICONS = {
    home: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round"><path d="M3 11 L12 3 L21 11 V21 H3 Z"/></svg>',
    levels: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round"><path d="M4 20 L9 14 L13 17 L20 6"/><path d="M15 6 H20 V11"/></svg>',
    activity: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"><path d="M4 6 H20 M4 12 H20 M4 18 H14"/></svg>',
    trends: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"><path d="M4 20 V12 M10 20 V6 M16 20 V14 M22 20 V9" transform="translate(-1 0)"/></svg>',
    settings: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><circle cx="12" cy="12" r="3"/><path d="M12 2 V5 M12 19 V22 M2 12 H5 M19 12 H22 M4.9 4.9 L7 7 M17 17 L19.1 19.1 M4.9 19.1 L7 17 M17 7 L19.1 4.9"/></svg>',
  };
  const TABS = [['home', 'Home'], ['levels', 'Levels'], ['activity', 'Review'], ['trends', 'Trends'], ['settings', 'Settings']];

  function render() {
    ML.beginPass();
    try { renderNow(); } finally { ML.endPass(); }
  }
  function renderNow() {
    const themeId = document.documentElement.getAttribute('data-theme');
    const theme = (THEMES[themeId] && THEMES[themeId].logo) || themeId;
    const body = { home: renderHome, levels: renderLevels, activity: renderActivity, trends: renderTrends, settings: renderSettings }[tab] || renderHome;
    const qn = ML.reviewQueue(state).length;
    $('#app').innerHTML = `
      <header class="top"><img class="logo" src="icons/logo-ml2.svg" alt="MoneyLine logo"><div><h1>MoneyLine</h1><div class="sub">Jake & Ashley · ${ML.monthLabel(curMonth(), true)}</div></div><div class="spacer"></div>${syncBadge()}</header>
      ${!live && tab === 'home' ? `<div class="demo-banner" data-testid="demo-banner">Demo / mock data only — not your real accounts.${cloudReady ? ' <a href="#" data-act="signin" style="color:var(--primary);font-weight:600">Sign in for your shared budget ›</a>' : ''}</div>` : ''}
      ${!live && !forceDemo && authMsg ? `<div class="demo-banner">${esc(authMsg)}</div>` : ''}
      ${live && tab === 'home' && !(state.settings.pay.amount > 0) ? '<div class="demo-banner" data-testid="setup-banner">Set up your budget: enter your steady paycheck in <a href="#" data-act="tab" data-tab="settings" style="color:var(--primary);font-weight:600">Settings</a> and add Level Goals.</div>' : ''}
      <main data-tab="${tab}">${body()}</main>`;
    let nav = $('nav.tabs');
    if (!nav) { nav = document.createElement('nav'); nav.className = 'tabs'; document.body.appendChild(nav); }
    nav.innerHTML = `<div class="inner">${TABS.map(([k, n]) => `<button data-act="tab" data-tab="${k}" class="${tab === k ? 'on' : ''}" data-testid="tab-${k}">${ICONS[k]}<span>${n}</span>${k === 'activity' && qn ? `<span class="count">${qn}</span>` : ''}</button>`).join('')}</div>`;
  }

  function openSheet(html, id) {
    $('#sheet-root').innerHTML = `<div class="sheet-back" data-act="sheet-back"><div class="sheet" data-sheet="${id || ''}"><div class="grab"></div>${html}</div></div>`;
  }
  const closeSheet = () => { $('#sheet-root').innerHTML = ''; };
  let toastTimer;
  function toast(msg, undo) {
    $('#toast-root').innerHTML = `<div class="toast"><span>${esc(msg)}</span>${undo ? '<button data-act="undo">Undo</button>' : ''}</div>`;
    clearTimeout(toastTimer); toastTimer = setTimeout(() => { $('#toast-root').innerHTML = ''; undoSnap = null; }, 4500);
  }
  function snapshot() { undoSnap = JSON.stringify(state); }
  const txById = id => state.transactions.find(t => t.id === id);

  document.addEventListener('click', e => {
    const el = e.target.closest('[data-act]');
    if (!el) return;
    const act = el.dataset.act;
    if (act === 'sheet-back' && e.target !== el) return;
    if (el.tagName === 'A') e.preventDefault();
    const id = el.dataset.id;
    switch (act) {
      case 'tab': tab = el.dataset.tab; if (tab === 'activity') reviewShown = REVIEW_PAGE; window.scrollTo(0, 0); render(); return;
      case 'review-more': reviewShown += REVIEW_PAGE; render(); return;
      case 'drill': if (el.dataset.bucket === 'income') openIncomeDrill(); else openDrill(el.dataset.bucket); return;
      case 'close-sheet': case 'sheet-back': if (imp && imp.busy) return; imp = null; closeSheet(); return;
      case 'peel-toggle': { const s = el.dataset.src; state.settings.peel[s] = !state.settings.peel[s]; break; }
      case 'apply-peel': {
        snapshot(); const s = summary(); const peel = ML.peelOff(state, s);
        const updated = ML.applyPeel(state.goals, peel.monthly);
        state.goals = state.goals.map(g => updated.find(u => u.id === g.id) || g);
        state.peelApplied = { ...(state.peelApplied || {}), [s.ym]: peel.monthly };
        save(); render(); toast('Peeled ' + money(peel.monthly) + ' into Level Goals', true); return;
      }
      case 'add-level': levelForm(null); return;
      case 'edit-level': levelForm(state.goals.find(g => g.id === id)); return;
      case 'boost': {
        const g = state.goals.find(x => x.id === id);
        openSheet(`<h2>Boost ${esc(g.name)}<button class="close" data-act="close-sheet">✕</button></h2><div class="note">Add a manual or windfall boost (e.g. tax refund, Marketplace sale, 3rd paycheck).</div>
          <div class="field"><label>Amount ($)</label><input type="number" id="boostAmt" placeholder="100"></div>
          <div class="field"><label>Note</label><input type="text" id="boostNote" placeholder="Windfall"></div>
          <div style="margin-top:14px"><button class="btn" data-act="save-boost" data-id="${g.id}">Add boost</button></div>`, 'boost'); return;
      }
      case 'save-boost': {
        const g = state.goals.find(x => x.id === id), amt = Number($('#boostAmt').value);
        if (!(amt > 0)) return;
        g.boosts = [...(g.boosts || []), { amount: ML.r2(amt), note: $('#boostNote').value || 'Boost', date: state.today }];
        closeSheet(); toast('Boosted ' + g.name + ' by ' + money(amt)); break;
      }
      case 'save-level': {
        const name = $('#lvName').value.trim(), target = Number($('#lvTarget').value), saved = Number($('#lvSaved').value) || 0;
        if (!name || !(target > 0)) { toast('Enter a name and a target above $0'); return; }
        if (id) { const g = state.goals.find(x => x.id === id); Object.assign(g, { name, emoji: $('#lvEmoji').value, target, saved }); }
        else { const pos = Math.max(0, ...state.goals.map(g => g.position)) + 1; state.goals.push({ id: newId() || 'g' + Date.now(), position: pos, name, emoji: $('#lvEmoji').value || '🎯', target, saved, boosts: [] }); }
        closeSheet(); break;
      }
      case 'delete-level': { snapshot(); if (live) { const g = state.goals.find(x => x.id === id); if (g) g.deleted = true; } else state.goals = state.goals.filter(g => g.id !== id); closeSheet(); save(); render(); toast('Level deleted', true); return; }
      case 'move-level': {
        const list = ML.sortGoals(state.goals), i = list.findIndex(g => g.id === id), j = i + Number(el.dataset.dir);
        if (j < 0 || j >= list.length) return;
        const a = list[i].position; list[i].position = list[j].position; list[j].position = a; break;
      }
      case 'filter': actFilter = el.dataset.filter; render(); return;
      case 'rq-cat': {
        snapshot(); const tx = txById(id), cat = el.dataset.cat, c = ML.CAT[cat];
        if (!tx || !c) return;
        if (cat === 'transfer') { tx.transferOverride = 'transfer'; tx.reviewed = true; tx._pickBucket = null; save(); render(); toast('Marked as transfer — excluded from totals', true); return; }
        tx.category = cat; tx.bucket = c.bucket; tx.splits = null; tx.reviewed = true; tx._pickBucket = null;
        if (tx.transferOverride === 'transfer') tx.transferOverride = 'not_transfer';
        if (c.bucket === 'income') tx.irregular = cat === 'other_income';
        const always = document.querySelector(`[data-always="${CSS.escape(id)}"]`);
        let msg = tx.merchant + ' → ' + c.name;
        if (always && always.checked) {
          const pattern = ML.normMerchant(tx.merchant);
          if (!state.rules.some(r => !r.deleted && r.pattern === pattern)) { const old = state.rules.find(r => r.deleted && r.pattern === pattern); if (old) Object.assign(old, { deleted: false, category: cat, bucket: c.bucket }); else state.rules.push({ id: newId() || 'rule-' + Date.now(), pattern, match: 'contains', category: cat, bucket: c.bucket }); }
          // apply to other unreviewed charges from the same merchant
          for (const t of state.transactions) if (t.id !== tx.id && !t.reviewed && ML.normMerchant(t.merchant).includes(pattern)) { t.category = cat; t.bucket = c.bucket; t.reviewed = true; }
          msg += ' · rule saved';
        }
        save(); render(); toast(msg, true); return;
      }
      case 'rq-oneoff': { const tx = txById(id); tx.oneOff = !tx.oneOff; break; }
      case 'rq-transfer': { snapshot(); const tx = txById(id); tx.transferOverride = 'transfer'; tx.reviewed = true; save(); render(); toast('Marked as transfer — excluded from totals', true); return; }
      case 'rq-ok': { const tx = txById(id); tx.reviewed = true; break; }
      case 'rq-confirm-split': { const tx = txById(id); tx.reviewed = true; break; }
      case 'rq-split': splitForm(txById(id)); return;
      case 'split-add': { const tx = txById(id); readSplitDraft(tx); tx._splitDraft.push({ category: 'shopping', amount: 0 }); splitForm(tx); return; }
      case 'split-remove': { const tx = state.transactions.find(t => t._splitDraft); readSplitDraft(tx); tx._splitDraft.splice(Number(el.dataset.i), 1); splitForm(tx); return; }
      case 'split-save': {
        const tx = txById(id); readSplitDraft(tx);
        tx.splits = tx._splitDraft.map(p => ({ category: p.category, bucket: ML.CAT[p.category].bucket, amount: ML.r2(Number(p.amount) || 0) }));
        tx._splitDraft = null; tx.category = null; tx.reviewed = true; closeSheet(); toast('Split saved'); break;
      }
      case 'toggle-transfer': {
        snapshot(); const tx = txById(id);
        const { det } = ML.effectiveRows(state);
        const currently = ML.isTransfer(tx, det) && tx.transferOverride !== 'not_transfer';
        tx.transferOverride = currently ? 'not_transfer' : 'transfer';
        // keep a matched pair in sync
        const pair = det.pairs.find(p => p.a === id || p.b === id);
        if (pair) { const other = txById(pair.a === id ? pair.b : pair.a); if (other) other.transferOverride = tx.transferOverride; }
        save(); render(); toast(currently ? 'Now counted in totals' : 'Excluded as transfer', true); return;
      }
      case 'range': trendRange = Number(el.dataset.n); render(); return;
      case 'roll': rollN = Number(el.dataset.n); render(); return;
      case 'flag': { const r = state.recurring.find(x => x.id === id); r.flagged = !r.flagged; break; }
      case 'theme': { state.settings.theme = el.dataset.themeId; try { localStorage.setItem(THEME_KEY, el.dataset.themeId); } catch (e) {} if (qTheme) history.replaceState(null, '', location.pathname + location.search.replace(/([?&])theme=[^&]*&?/, '$1').replace(/[?&]$/, '')); applyTheme(state.settings.theme); break; }
      case 'del-rule': { if (live) { const r = state.rules.find(x => x.id === id); if (r) r.deleted = true; } else state.rules = state.rules.filter(r => r.id !== id); break; }
      case 'reset': { localStorage.removeItem(KEY); state = MLMock.build(); applyTheme(state.settings.theme); toast('Demo data reset'); break; }
      case 'signin': signInSheet(); return;
      case 'signin-submit': doSignIn(); return;
      case 'signout': doSignOut(); return;
      case 'sync-now': refreshLive(true); return;
      case 'rm-pick': { const f = $('#rmCsvFile'); if (f) { f.value = ''; f.click(); } return; }
      case 'rm-toggle-ignored': { if (imp && !imp.busy) { imp.skipIgnored = !imp.skipIgnored; renderImportSheet(); } return; }
      case 'rm-import': { runImport(); return; }
      case 'bulk-review-open': { bulk = { date: ML.firstOfMonth(state.today || todayLocal()), busy: false, error: '', done: null }; renderBulkSheet(); return; }
      case 'bulk-review-cancel': { if (bulk && bulk.busy) return; bulk = null; closeSheet(); return; }
      case 'bulk-review-confirm': { confirmBulkReview(); return; }
      case 'rm-cancel': { if (imp && imp.busy) return; imp = null; closeSheet(); return; }
      case 'undo': { if (undoSnap) { state = JSON.parse(undoSnap); undoSnap = null; } $('#toast-root').innerHTML = ''; break; }
    }
    save(); render();
  });

  function updateSplitMeta(tx) {
    const total = Math.abs(tx.amount), sum = ML.r2(tx._splitDraft.reduce((a, p) => a + (Number(p.amount) || 0), 0)), okBal = Math.abs(sum - total) < 0.005;
    const meta = $('[data-sheet=split-form] .meta'); if (meta) meta.innerHTML = `<span>Split total ${money(sum, { cents: true })} of ${money(total, { cents: true })}</span><span>${okBal ? '✓ balanced' : 'off by ' + money(total - sum, { cents: true })}</span>`;
    const btn = $('[data-act=split-save]'); if (btn) btn.disabled = !okBal;
  }
  function readSplitDraft(tx) {
    if (!tx || !tx._splitDraft) return;
    document.querySelectorAll('[data-split-cat]').forEach(s => { tx._splitDraft[Number(s.dataset.splitCat)].category = s.value; });
    document.querySelectorAll('[data-split-amt]').forEach(s => { tx._splitDraft[Number(s.dataset.splitAmt)].amount = Number(s.value) || 0; });
  }

  document.addEventListener('input', e => {
    if (e.target.id === 'txSearch') {
      // v1.5.4: typing only updates the transactions list, not the whole Review queue.
      actSearch = e.target.value;
      const list = $('[data-testid=tx-list]');
      if (list) { ML.beginPass(); try { list.innerHTML = txListHtml(); } finally { ML.endPass(); } }
      return;
    }
    if (e.target.matches('[data-split-amt]')) { const tx = state.transactions.find(t => t._splitDraft); if (!tx) return; readSplitDraft(tx); updateSplitMeta(tx); }
  });
  document.addEventListener('change', e => {
    if (e.target.matches('[data-rq-cat]')) {
      const cat = e.target.value; if (!cat) return;
      const b = document.createElement('button'); b.hidden = true; b.dataset.act = 'rq-cat'; b.dataset.id = e.target.dataset.rqCat; b.dataset.cat = cat;
      document.body.appendChild(b); b.click(); b.remove(); return;
    }
    if (e.target.id === 'bulkDate') { if (bulk && !bulk.busy) { bulk.date = e.target.value; bulk.done = null; bulk.error = ''; renderBulkSheet(); } return; }
    if (e.target.id === 'rmCsvFile') { const f = e.target.files && e.target.files[0]; onCsvPicked(f); return; }
    if (e.target.matches('[data-rm-acct]')) { if (imp && !imp.busy) { imp.selected[e.target.dataset.rmAcct] = e.target.checked; renderImportSheet(); } return; }
    if (e.target.matches('[data-split-cat]')) { const tx = state.transactions.find(t => t._splitDraft); if (tx) readSplitDraft(tx); return; }
    const cap = e.target.dataset.cap;
    if (cap) { state.settings.caps = { ...(state.settings.caps || {}), [cap]: Math.max(0, Number(e.target.value) || 0) }; save(); render(); return; }
    const k = e.target.dataset.set; if (!k) return;
    const [a, b] = k.split('.');
    let v = e.target.value;
    if (e.target.type === 'number') v = Number(v) || 0;
    if (b) state.settings[a][b] = v; else state.settings[a] = v;
    save(); render();
  });


  // ------------------------------------------------------------------ auth + live sync
  function signInSheet() {
    openSheet(`<h2>Sign in to MoneyLine<button class="close" data-act="close-sheet">✕</button></h2>
      <div class="note">Use the same email and password as Snacktime. You and Ashley share one household budget.</div>
      <form id="signinForm" onsubmit="return false">
        <div class="field"><label>Email</label><input type="email" id="siEmail" autocomplete="username" autocapitalize="none"></div>
        <div class="field"><label>Password</label><input type="password" id="siPassword" autocomplete="current-password"></div>
        <div id="siError" class="note" style="color:var(--danger)"></div>
        <div style="margin-top:14px"><button class="btn" data-act="signin-submit" type="submit">Sign in</button></div>
      </form>`, 'signin');
  }
  async function doSignIn() {
    const email = ($('#siEmail') || {}).value || '', pw = ($('#siPassword') || {}).value || '';
    const errEl = $('#siError');
    if (!email.trim() || !pw) { if (errEl) errEl.textContent = 'Enter your email and password.'; return; }
    if (errEl) errEl.textContent = 'Signing in…';
    try {
      const user = await cloud.signIn(email.trim(), pw);
      closeSheet();
      if (forceDemo) { location.href = location.pathname; return; }
      await enterLive(user);
    } catch (e) { if (errEl) errEl.textContent = /invalid/i.test(e.message || '') ? 'Wrong email or password.' : (e.message || 'Sign-in failed.'); }
  }
  async function doSignOut() {
    try { if (cloud && cloud.hasDirty()) await cloud.push(state); } catch (e) {}
    try { await cloud.signOut(); } catch (e) {}
    leaveLive();
  }
  function leaveLive() {
    live = false; authUser = null; household = null;
    if (cloud) cloud.unsubscribe();
    state = load();
    applyTheme(qTheme || savedTheme() || state.settings.theme || 'crepe');
    render();
  }
  async function enterLive(user) {
    authUser = user;
    try {
      const hh = await cloud.myHousehold(user);
      if (!hh) { authMsg = 'Signed in, but this account is not in a household yet. Showing demo data.'; leaveLive(); authUser = user; render(); return; }
      household = hh; cloud.hid = hh.id; cloud.user = user;
      const cached = cloud.loadCache();
      state = cached || MLCloud.emptyLiveState(todayLocal());
      state.today = todayLocal(); state.demo = false;
      live = true; lastSnap = clone(state);
      applyTheme(qTheme || savedTheme() || 'crepe');
      render();
      await refreshLive(false);
      cloud.subscribe(() => { clearTimeout(pullTimer); pullTimer = setTimeout(() => refreshLive(false), 400); });
    } catch (e) {
      bootError = e.message || String(e);
      if (!live) { leaveLive(); }
      else { cloud.status = 'error'; updateSyncBadge(); }
    }
  }
  async function refreshLive(manual) {
    if (!live || !cloud) return;
    if (!navigator.onLine) { cloud.status = 'offline'; updateSyncBadge(); return; }
    try {
      cloud.status = 'syncing'; updateSyncBadge();
      if (cloud.hasDirty()) await cloud.push(state);
      const next = await cloud.pull(clone(state));
      next.today = todayLocal();
      const keepTheme = state.settings.theme;
      const changed = JSON.stringify(next) !== JSON.stringify(state);
      state = next; state.settings.theme = keepTheme;
      lastSnap = clone(state);
      cloud.saveCache(state);
      cloud.status = 'synced';
      const busy = $('#sheet-root').children.length || document.activeElement && /INPUT|SELECT|TEXTAREA/.test(document.activeElement.tagName);
      if (changed && !busy) render(); else updateSyncBadge();
      if (manual) toast('Synced');
    } catch (e) { cloud.status = 'error'; cloud.error = e.message; updateSyncBadge(); if (manual) toast('Sync failed: ' + e.message); }
  }
  async function boot() {
    if (!cloudReady) return;
    booting = true;
    try { cloud = new MLCloud.Cloud(cfg); } catch (e) { booting = false; return; }
    cloud.onAuth((ev, user) => { if (ev === 'SIGNED_OUT' && live) leaveLive(); });
    if (forceDemo) { try { authUser = await cloud.session(); } catch (e) {} booting = false; render(); return; }
    let user = null;
    try { user = await cloud.session(); } catch (e) {}
    if (user) await enterLive(user);
    booting = false; if (imp && !imp.busy) renderImportSheet();
    document.addEventListener('visibilitychange', () => { if (!document.hidden) refreshLive(false); });
    window.addEventListener('online', () => refreshLive(false));
    window.addEventListener('focus', () => refreshLive(false));
  }
  render();
  boot();
  if ('serviceWorker' in navigator && location.protocol.startsWith('http')) {
    // If an older version was controlling this page, reload once when the new service worker takes over.
    const hadController = !!navigator.serviceWorker.controller;
    let refreshing = false;
    navigator.serviceWorker.addEventListener('controllerchange', () => {
      if (!hadController || refreshing) return;
      refreshing = true;
      location.reload();
    });
    navigator.serviceWorker.register('sw.js').then(reg => reg.update()).catch(() => {});
  }
  window.MoneyLine = { get state() { return state; }, render, get live() { return live; } };
})();
