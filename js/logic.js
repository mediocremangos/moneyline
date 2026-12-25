// MoneyLine — pure budgeting logic (no DOM). Works in the browser (window.ML) and in Node tests (module.exports).
// Amount sign convention (MoneyLine internal): NEGATIVE = money out of the account, POSITIVE = money in.
// Grok Bot's Finance connector already returns negative = money out and positive = money in across every
// account type (checking, savings, credit, wallet), so NO sign flip is needed when syncing from the
// Finance connector. Raw Plaid APIs use the opposite sign and would need negation, only if ever used directly.
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.ML = factory();
})(globalThis, function () {
  'use strict';

  // ---------------------------------------------------------------- categories
  const CATEGORIES = [
    { id: 'housing',    name: 'Housing',                 bucket: 'needs',   group: 'Fixed Bills' },
    { id: 'utilities',  name: 'Utilities',               bucket: 'needs',   group: 'Fixed Bills' },
    { id: 'insurance',  name: 'Insurance',               bucket: 'needs',   group: 'Fixed Bills' },
    { id: 'loans',      name: 'Loan Payments',           bucket: 'needs',   group: 'Fixed Bills' },
    { id: 'subs',       name: 'Core Subscriptions',      bucket: 'needs',   group: 'Fixed Bills' },
    { id: 'groceries',  name: 'Groceries',               bucket: 'needs',   group: 'Flexible Essentials' },
    { id: 'fuel',       name: 'Fuel',                    bucket: 'needs',   group: 'Flexible Essentials' },
    { id: 'household',  name: 'Household & Baby',        bucket: 'needs',   group: 'Flexible Essentials' },
    { id: 'medical',    name: 'Medical',                 bucket: 'needs',   group: 'Flexible Essentials' },
    { id: 'dining',     name: 'Dining & Coffee',         bucket: 'wants',   group: 'Discretionary' },
    { id: 'shopping',   name: 'Shopping',                bucket: 'wants',   group: 'Discretionary' },
    { id: 'hobbies',    name: 'Hobbies & Outdoors',      bucket: 'wants',   group: 'Discretionary' },
    { id: 'travel',     name: 'Travel',                  bucket: 'wants',   group: 'Discretionary' },
    { id: 'gifts',      name: 'Gifts & Giving',          bucket: 'wants',   group: 'Discretionary' },
    { id: 'oneoffs',    name: 'One-Offs',                bucket: 'wants',   group: 'One-Offs' },
    { id: 'core_savings', name: 'Core Savings & Investing', bucket: 'savings', group: 'Savings' },
    { id: 'goal_contrib', name: 'Level Goals / Sinking Funds', bucket: 'savings', group: 'Savings' },
    { id: 'paycheck',   name: 'Paycheck',                bucket: 'income',  group: 'Income' },
    { id: 'other_income', name: 'Other / Irregular Income', bucket: 'income', group: 'Income' },
    { id: 'transfer',   name: 'Transfer / Card Payment', bucket: 'transfer', group: 'Transfers' },
  ];
  const CAT = Object.fromEntries(CATEGORIES.map(c => [c.id, c]));
  const BUCKETS = ['needs', 'wants', 'savings'];
  const catName = id => (CAT[id] ? CAT[id].name : 'Uncategorized');

  // ---------------------------------------------------------------- dates (plain YYYY-MM-DD strings, no TZ drift)
  const pad = n => String(n).padStart(2, '0');
  const ymd = (y, m, d) => y + '-' + pad(m) + '-' + pad(d);
  function parseYMD(s) { const [y, m, d] = s.split('-').map(Number); return Date.UTC(y, m - 1, d); }
  function addDays(s, n) { const t = new Date(parseYMD(s) + n * 864e5); return ymd(t.getUTCFullYear(), t.getUTCMonth() + 1, t.getUTCDate()); }
  function daysBetween(a, b) { return Math.round((parseYMD(b) - parseYMD(a)) / 864e5); }
  function daysInMonth(ym) { const [y, m] = ym.split('-').map(Number); return new Date(Date.UTC(y, m, 0)).getUTCDate(); }
  function addMonths(ym, n) { const [y, m] = ym.split('-').map(Number); const t = new Date(Date.UTC(y, m - 1 + n, 1)); return t.getUTCFullYear() + '-' + pad(t.getUTCMonth() + 1); }
  const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  function monthLabel(ym, withYear) { const [y, m] = ym.split('-').map(Number); return MONTHS[m - 1] + (withYear ? ' ' + y : ''); }
  function monthOf(dateStr) { return dateStr.slice(0, 7); }

  // ---------------------------------------------------------------- money helpers
  const r2 = n => Math.round((n + Number.EPSILON) * 100) / 100;
  function fmtMoney(n, opts) {
    opts = opts || {};
    const v = Math.abs(n), digits = opts.cents ? 2 : 0;
    const s = '$' + v.toLocaleString('en-US', { minimumFractionDigits: digits, maximumFractionDigits: digits });
    if (opts.sign) return (n > 0 ? '+' : n < 0 ? '−' : '') + s;
    return (n < 0 ? '−' : '') + s;
  }

  // ---------------------------------------------------------------- paychecks
  // settings.pay = { frequency: 'monthly'|'semimonthly'|'biweekly', amount (net per paycheck), anchorDate (a known biweekly payday) }
  function steadyMonthlyIncome(pay) {
    if (!pay || !pay.amount) return 0;
    if (pay.frequency === 'biweekly') return r2(pay.amount * 26 / 12);
    if (pay.frequency === 'semimonthly') return r2(pay.amount * 2);
    return r2(pay.amount);
  }
  function paydaysInMonth(pay, ym) {
    if (!pay) return [];
    const dim = daysInMonth(ym);
    if (pay.frequency === 'monthly') return [ym + '-' + pad(Math.min(pay.day || 1, dim))];
    if (pay.frequency === 'semimonthly') return [ym + '-' + pad(pay.day1 || 1), ym + '-' + pad(Math.min(pay.day2 || 15, dim))];
    if (pay.frequency === 'biweekly' && pay.anchorDate) {
      const out = [];
      for (let d = 1; d <= dim; d++) { const ds = ym + '-' + pad(d); if (Math.abs(daysBetween(pay.anchorDate, ds)) % 14 === 0) out.push(ds); }
      return out;
    }
    return [];
  }
  // Biweekly: a 3rd paycheck in a month is a windfall, kept out of the steady baseline. (2-paycheck months run slightly under the average baseline.)
  function paycheckPlan(pay, ym) {
    const days = paydaysInMonth(pay, ym), steady = steadyMonthlyIncome(pay);
    const three = pay && pay.frequency === 'biweekly' && days.length >= 3;
    return { steady, paydays: days, count: days.length, threePaycheckMonth: !!three, windfall: three ? r2(pay.amount * (days.length - 2)) : 0,
      expectedThisMonth: pay && pay.frequency === 'biweekly' ? r2(pay.amount * days.length) : steady };
  }

  // ---------------------------------------------------------------- transfers & card payments
  // Keep aligned with public.moneyline_monthly_rollup (supabase/schema.sql). Postgres spells word boundaries \y; JS uses \b.
  const TRANSFER_KEYWORDS = /(transfer|xfer|funds transfer cr|funds transfer db|auto[- ]?pay|autopay|mobile pymt|online payment|internet payment|web pymt|ach payment|online pmt|epayment|e-payment|payment[^a-z0-9]*thank ?you|thank ?you[^a-z0-9]*payment|credit crd|card ?payment|crd (auto)?pay|cardmember serv|venmo.*(payment|transfer|cash ?out|add funds|card)|(payment|transfer).*venmo|payment to chase card|applecard|to savings|from savings|to checking|from checking|brokerage|vanguard|fidelity|schwab|robinhood|\bhsa\b|zelle to self)/i;
  // Positive inflow on a credit-card account whose label looks like a card payment (incl. Venmo-to-card). Genuine merchant refunds do not match.
  const CREDIT_CARD_PAYMENT_KEYWORDS = /(\bpayment\b|\bpymt\b|\bpmt\b|thank ?you|autopay|auto[- ]?pay|\bvenmo\b|transfer|xfer)/i;
  const SAVINGS_KEYWORDS = /(to savings|from savings|brokerage|vanguard|fidelity|schwab|robinhood|\bhsa\b|401k|roth|ally bank|high yield)/i;

  // Returns { ids:Set auto-detected, pairs:[{a,b}] }. Opposite-sign, same-amount matches across two accounts within ±windowDays,
  // plus keyword matches on a single side. User overrides (tx.transferOverride = 'transfer' | 'not_transfer') win.
  function detectTransfers(txs, opts) {
    opts = opts || {};
    const win = opts.windowDays == null ? 5 : opts.windowDays;
    const ids = new Set(), pairs = [], used = new Set(), reasons = {};
    const live = txs.filter(t => !t.deleted);
    const outs = live.filter(t => t.amount < 0), ins = live.filter(t => t.amount > 0);
    for (const o of outs) {
      let best = null, bestGap = Infinity;
      for (const i of ins) {
        if (used.has(i.id) || i.account_id === o.account_id) continue;
        if (Math.abs(Math.abs(i.amount) - Math.abs(o.amount)) > 0.005) continue;
        const gap = Math.abs(daysBetween(o.date, i.date));
        if (gap <= win && gap < bestGap) { best = i; bestGap = gap; }
      }
      // A pair only counts as a transfer if at least one side looks like a transfer/payment OR it moves between own accounts.
      if (best) {
        const kw = TRANSFER_KEYWORDS.test(text(o)) || TRANSFER_KEYWORDS.test(text(best));
        // Without a keyword, only pair moves that land on a card / savings / investment account (card payments, savings moves),
        // never e.g. a loan payment that happens to equal a deposit.
        const inAcct = (opts.accountsById || {})[best.account_id];
        const landing = inAcct ? inAcct.type === 'credit' : false;   // card payments: money landing on a credit card
        const bothKw = TRANSFER_KEYWORDS.test(text(o)) && TRANSFER_KEYWORDS.test(text(best));
        const savingsLanding = inAcct && ['savings', 'investment'].includes(inAcct.type) && TRANSFER_KEYWORDS.test(text(o));
        if (bothKw || landing || savingsLanding) { used.add(best.id); ids.add(o.id); ids.add(best.id); pairs.push({ a: o.id, b: best.id }); reasons[o.id] = reasons[best.id] = 'matched'; }
      }
    }
    for (const t of live) {
      if (ids.has(t.id)) continue;
      if (TRANSFER_KEYWORDS.test(text(t))) { ids.add(t.id); reasons[t.id] = 'keyword'; continue; }
      // v1.5.0: rows the bank/Rocket Money already tagged as a transfer or card payment (e.g. incoming TRANSFER_IN_*).
      if (isTransferCategory(plaidCat(t))) { ids.add(t.id); reasons[t.id] = 'category'; continue; }
      if (t.category === 'transfer' || t.bucket === 'transfer') { ids.add(t.id); reasons[t.id] = 'category'; continue; }
      // Single-sided credit-card payments (the checking side may not be synced) must not count as income.
      const acct = (opts.accountsById || {})[t.account_id];
      if (acct && acct.type === 'credit' && t.amount > 0 && CREDIT_CARD_PAYMENT_KEYWORDS.test(text(t))) { ids.add(t.id); reasons[t.id] = 'card_payment'; }
    }
    return { ids, pairs, reasons };
  }
  const text = t => ((t.merchant || '') + ' ' + (t.description || ''));

  // v1.5.0: bank/connector category tags that mean a transfer or credit-card payment (Plaid-style TRANSFER_IN_* / TRANSFER_OUT_* /
  // LOAN_PAYMENTS_CREDIT_CARD_PAYMENT, plus Rocket Money labels stored in plaid_category such as "Internal Transfers",
  // "Credit Card Payment", "Transfer"). Keep aligned with public.moneyline_monthly_rollup.
  const PLAID_TRANSFER_CATEGORY = /^(transfer_in|transfer_out|loan_payments_credit_card_payment)/i;
  const PLAID_TRANSFER_CATEGORY_WORD = /(^|[_ ])transfer(_in|_out)?($|[_ ])/i;
  const RM_TRANSFER_CATEGORY = /^\s*(internal transfers?|transfers?|credit card payments?|card payments?|account transfers?)\s*$/i;
  function isTransferCategory(cat) {
    const c = String(cat == null ? '' : cat).trim();
    if (!c) return false;
    return PLAID_TRANSFER_CATEGORY.test(c) || PLAID_TRANSFER_CATEGORY_WORD.test(c) || RM_TRANSFER_CATEGORY.test(c);
  }
  const plaidCat = t => t.plaid_category != null ? t.plaid_category : t.plaidCategory;

  // v1.5.1: a row the user explicitly categorized as savings (bucket 'savings' or category core_savings / goal_contrib)
  // is a savings contribution even when it looks like a transfer (TRANSFER_OUT_* tag, "transfer" keyword, matched pair).
  // Only an explicit transferOverride = 'transfer' turns it back into a transfer. Keep aligned with moneyline_monthly_rollup.
  const isExplicitSavings = tx => tx.bucket === 'savings' || tx.category === 'core_savings' || tx.category === 'goal_contrib';

  function isTransfer(tx, det) {
    if (tx.transferOverride === 'transfer') return true;
    if (tx.transferOverride === 'not_transfer') return false;
    if (isExplicitSavings(tx)) return false;
    if (det && det.ids.has(tx.id)) return true;
    return isTransferCategory(plaidCat(tx)) || tx.category === 'transfer' || tx.bucket === 'transfer';
  }

  // ---------------------------------------------------------------- bulk review (v1.5.0)
  // Unreviewed, non-deleted transactions posted before "date" (YYYY-MM-DD). Used by "Mark older reviewed".
  function unreviewedBefore(transactions, date) {
    if (!date) return [];
    return (transactions || []).filter(t => !t.deleted && !t.reviewed && (t.date || t.posted_on) < date);
  }
  function markReviewedBefore(transactions, date) {
    const list = unreviewedBefore(transactions, date);
    for (const t of list) t.reviewed = true;
    return list.length;
  }
  const firstOfMonth = today => String(today || '').slice(0, 7) + '-01';

  // v1.5.4: money leaving checking for investing / HSA (e.g. "USAA TO FIDELITY", "FIDELITY HSA", Plaid TRANSFER_OUT_INVESTMENT*)
  // is a savings contribution even when the investment account itself is not synced.
  const INVEST_OUT_KEYWORDS = /(fidelity|vanguard|schwab|robinhood|betterment|wealthfront|brokerage|\bhsa\b|\bira\b|\broth\b|401\s?k)/i;
  function isInvestmentOutflow(tx) {
    if (!(tx.amount < 0)) return false;
    if (/^\s*TRANSFER_OUT_INVESTMENT/i.test(String(plaidCat(tx) || ''))) return true;
    return INVEST_OUT_KEYWORDS.test(text(tx));
  }
  // The user explicitly put this row somewhere other than savings (category, bucket, or a merchant rule).
  function explicitNonSavings(tx, rule) {
    const cat = tx.category || null;
    if (cat && CAT[cat] && CAT[cat].bucket !== 'savings') return true;
    if (tx.bucket && tx.bucket !== 'savings') return true;
    if (!cat && !tx.bucket && rule) {
      const rc = rule.category || null;
      const rb = rc && CAT[rc] ? CAT[rc].bucket : rule.bucket;
      if (rb && rb !== 'savings') return true;
    }
    return false;
  }

  // Savings-account side of a transfer = money moved to savings/investing (counted in the Savings bucket, not spending).
  function isSavingsMove(tx, accountsById) {
    const acct = accountsById[tx.account_id];
    if (acct && (acct.type === 'savings' || acct.type === 'investment')) return true;
    return SAVINGS_KEYWORDS.test(text(tx)) && tx.amount < 0;
  }

  // ---------------------------------------------------------------- merchant rules
  const normMerchant = s => (s || '').toLowerCase().replace(/[^a-z0-9&' ]+/g, ' ').replace(/\s+/g, ' ').trim();
  function ruleMatches(rule, tx) {
    const m = normMerchant(tx.merchant || tx.description);
    const p = normMerchant(rule.pattern);
    if (!p) return false;
    if (rule.account_id && rule.account_id !== tx.account_id) return false;
    if (rule.match === 'equals') return m === p;
    if (rule.match === 'starts') return m.startsWith(p);
    return m.includes(p);
  }
  function findRule(rules, tx) { return (rules || []).find(r => !r.deleted && ruleMatches(r, tx)) || null; }

  // ---------------------------------------------------------------- effective transaction view
  // Produces one "row" per transaction (or per split part): { tx, category, bucket, kind, amount (positive spend), oneOff, ... }
  // kind: 'income' | 'spending' | 'savings' | 'transfer'
  // v1.5.4: within one render pass, compute the effective rows once and reuse them (monthSummary, reviewQueue,
  // trends and rollingByCategory all need them). Outside a pass nothing is cached, so results are never stale.
  let passCache = null;
  function beginPass() { passCache = new Map(); }
  function endPass() { passCache = null; }
  function effectiveRows(state) {
    if (passCache && passCache.has(state)) return passCache.get(state);
    const res = computeEffectiveRows(state);
    if (passCache) passCache.set(state, res);
    return res;
  }
  function computeEffectiveRows(state) {
    const accountsById = Object.fromEntries(state.accounts.map(a => [a.id, a]));
    const det = detectTransfers(state.transactions, { windowDays: state.settings.transferWindowDays || 5, accountsById });
    const rows = [];
    const txById = Object.fromEntries(state.transactions.map(t => [t.id, t]));
    const partnerOf = {};
    for (const p of det.pairs) { partnerOf[p.a] = txById[p.b]; partnerOf[p.b] = txById[p.a]; }
    // v1.5.1: the savings/investment landing side of a matched pair is normally the side counted as savings. If the OTHER side
    // is explicitly categorized as savings (and so counted as savings itself), the landing side is excluded instead, so the
    // move is counted once.
    const partnerCountedAsSavings = tx => { const o = partnerOf[tx.id]; return !!o && !o.deleted && o.transferOverride !== 'transfer' && isExplicitSavings(o); };
    for (const tx of state.transactions) {
      if (tx.deleted) continue;
      const rule = findRule(state.rules, tx);
      const base = { tx, id: tx.id, date: tx.date, month: monthOf(tx.date), merchant: tx.merchant || tx.description || 'Unknown', account_id: tx.account_id, pending: !!tx.pending };
      if (tx.transferOverride !== 'transfer' && isExplicitSavings(tx)) {
        const category = (tx.category === 'core_savings' || tx.category === 'goal_contrib') ? tx.category : 'core_savings';
        rows.push({ ...base, kind: 'savings', bucket: 'savings', category, amount: Math.abs(tx.amount), oneOff: !!tx.oneOff });
        continue;
      }
      {
        // v1.5.4: checking outflow to investing / HSA counts as core savings, unless the user marked it a transfer or
        // categorized it elsewhere, or it is paired with the inflow on a synced savings/investment account (that side counts).
        const acct0 = accountsById[tx.account_id];
        const fromChecking = !acct0 || acct0.type === 'checking';
        if (fromChecking && tx.amount < 0 && !(tx.splits && tx.splits.length) && tx.transferOverride !== 'transfer' && isInvestmentOutflow(tx) && !explicitNonSavings(tx, rule)) {
          const partner = partnerOf[tx.id];
          const pAcct = partner && accountsById[partner.account_id];
          const pairedWithLanding = !!partner && !partner.deleted && partner.amount > 0 && !!pAcct && (pAcct.type === 'savings' || pAcct.type === 'investment');
          if (!pairedWithLanding) {
            rows.push({ ...base, kind: 'savings', bucket: 'savings', category: 'core_savings', amount: -tx.amount, oneOff: !!tx.oneOff, auto: true });
            continue;
          }
        }
      }
      if (isTransfer(tx, det)) {
        // Money arriving in a savings/investment account from checking is a savings contribution.
        const acct = accountsById[tx.account_id];
        if (tx.amount > 0 && acct && (acct.type === 'savings' || acct.type === 'investment') && tx.transferOverride !== 'not_transfer' && !partnerCountedAsSavings(tx)) {
          rows.push({ ...base, kind: 'savings', bucket: 'savings', category: tx.category || 'core_savings', amount: tx.amount, transfer: true, auto: det.ids.has(tx.id), reason: det.reasons[tx.id] });
        } else if (tx.amount < 0 && isSavingsMove(tx, accountsById) && acct && acct.type !== 'checking' && acct.type !== 'credit' && !partnerCountedAsSavings(tx)) {
          rows.push({ ...base, kind: 'savings', bucket: 'savings', category: tx.category || 'core_savings', amount: tx.amount, transfer: true });
        } else {
          rows.push({ ...base, kind: 'transfer', bucket: 'transfer', category: 'transfer', amount: tx.amount, auto: det.ids.has(tx.id), reason: det.reasons[tx.id], overridden: !!tx.transferOverride });
        }
        continue;
      }
      if (tx.amount > 0) {
        // v1.5.0: a store refund / return is money back on a purchase. When the positive row is categorized (explicit bucket,
        // category, or merchant rule) into needs or wants, it offsets that spending instead of counting as income.
        const rCat = tx.category || (rule ? rule.category : null);
        const rBucket = tx.bucket || (rCat && CAT[rCat] ? CAT[rCat].bucket : null) || (!tx.category && rule ? rule.bucket : null) || null;
        if (rBucket === 'needs' || rBucket === 'wants') {
          rows.push({ ...base, kind: 'spending', bucket: rBucket, category: rCat, amount: -tx.amount, oneOff: !!tx.oneOff || rCat === 'oneoffs', refund: true, ruled: !tx.category && !!rule, uncategorized: false });
          continue;
        }
        const cat = tx.category || (rule && rule.category === 'paycheck' ? 'paycheck' : null) || (/payroll|salary|direct dep|gusto|adp/i.test(text(tx)) ? 'paycheck' : 'other_income');
        rows.push({ ...base, kind: 'income', bucket: 'income', category: cat, amount: tx.amount, irregular: cat === 'other_income' || !!tx.irregular });
        continue;
      }
      const spend = -tx.amount; // positive number; refunds (negative spend) reduce the category
      if (tx.splits && tx.splits.length) {
        tx.splits.forEach((s, i) => rows.push({ ...base, id: tx.id + '#' + i, kind: s.bucket === 'savings' ? 'savings' : 'spending', bucket: s.bucket || (CAT[s.category] || {}).bucket, category: s.category, amount: s.amount, oneOff: !!(s.oneOff || tx.oneOff), split: true, splitIndex: i }));
        continue;
      }
      let category = tx.category || (rule ? rule.category : null);
      let bucket = category && CAT[category] ? CAT[category].bucket : null;
      if (bucket === 'savings') { rows.push({ ...base, kind: 'savings', bucket: 'savings', category, amount: spend, oneOff: !!tx.oneOff, ruled: !tx.category && !!rule }); continue; }
      rows.push({ ...base, kind: 'spending', bucket, category, amount: spend, oneOff: !!tx.oneOff || category === 'oneoffs', ruled: !tx.category && !!rule, uncategorized: !category });
    }
    return { rows, det };
  }

  // ---------------------------------------------------------------- budgets
  function bucketTargets(settings, steady) {
    const t = settings.targets || { needs: 50, wants: 30, savings: 20 };
    return { needs: r2(steady * t.needs / 100), wants: r2(steady * t.wants / 100), savings: r2(steady * t.savings / 100) };
  }
  function coreFloor(settings, steady) { return r2(steady * (settings.coreSavingsFloorPct == null ? 20 : settings.coreSavingsFloorPct) / 100); }
  const sumCaps = (caps, pred) => r2(Object.entries(caps || {}).filter(([id]) => CAT[id] && pred(CAT[id])).reduce((s, [, v]) => s + (Number(v) || 0), 0));

  // ---------------------------------------------------------------- pacing
  function monthProgress(ym, today) {
    const dim = daysInMonth(ym);
    if (monthOf(today) > ym) return { day: dim, days: dim, frac: 1, complete: true };
    if (monthOf(today) < ym) return { day: 0, days: dim, frac: 0, complete: false };
    const day = Number(today.slice(8, 10));
    return { day, days: dim, frac: day / dim, complete: day >= dim };
  }
  // Spending pace: compares actual to the pro-rated budget. Positive diff = under pace (good).
  function pacing(actual, budget, prog, kind) {
    const expected = r2(budget * prog.frac);
    const diff = r2(expected - actual);
    const projected = prog.frac > 0 ? r2(actual / prog.frac) : 0;
    let status = 'on';
    if (kind === 'savings') status = actual >= expected - budget * 0.02 ? 'on' : 'behind';
    else if (actual > budget) status = 'over';
    else if (diff < -budget * 0.03) status = 'fast';
    return { expected, diff, projected, status };
  }

  // ---------------------------------------------------------------- monthly summary
  function monthSummary(state, ym, today, pre) {
    today = today || state.today;
    const { rows, det } = pre || effectiveRows(state);
    const mr = rows.filter(r => r.month === ym);
    const steady = steadyMonthlyIncome(state.settings.pay);
    const caps = state.settings.caps || {};
    const prog = monthProgress(ym, today);
    const sum = (arr, f) => r2(arr.reduce((s, x) => s + f(x), 0));

    const incomeRows = mr.filter(r => r.kind === 'income');
    const incomeRegular = sum(incomeRows.filter(r => !r.irregular), r => r.amount);
    const incomeIrregular = sum(incomeRows.filter(r => r.irregular), r => r.amount);
    const income = r2(incomeRegular + incomeIrregular);

    const spendRows = mr.filter(r => r.kind === 'spending');
    const byBucket = {};
    for (const b of ['needs', 'wants']) {
      const actual = sum(spendRows.filter(r => r.bucket === b), r => r.amount);
      const oneOff = sum(spendRows.filter(r => r.bucket === b && r.oneOff), r => r.amount);
      byBucket[b] = { actual, oneOff, baseline: r2(actual - oneOff) };
    }
    const uncategorized = sum(spendRows.filter(r => !r.bucket), r => r.amount);
    const trueSpending = sum(spendRows, r => r.amount);
    const savRows = mr.filter(r => r.kind === 'savings');
    const savings = sum(savRows, r => r.amount);
    const transfersExcluded = mr.filter(r => r.kind === 'transfer').length;

    const targets = bucketTargets(state.settings, steady);
    const floor = coreFloor(state.settings, steady);
    const buckets = {
      needs: { ...byBucket.needs, target: targets.needs, pct: targets.needs ? byBucket.needs.actual / targets.needs : 0 },
      wants: { ...byBucket.wants, target: targets.wants, pct: targets.wants ? byBucket.wants.actual / targets.wants : 0 },
      savings: { actual: savings, target: targets.savings, pct: targets.savings ? savings / targets.savings : 0 },
    };
    // Needs pacing: fixed bills land up front, so count them in full and pro-rate only the flexible essentials.
    const needsFixedActual = sum(spendRows.filter(r => r.bucket === 'needs' && CAT[r.category] && CAT[r.category].group === 'Fixed Bills'), r => r.amount);
    buckets.needs.pace = pacing(buckets.needs.actual - needsFixedActual, Math.max(0, targets.needs - needsFixedActual), prog, 'spend');
    buckets.needs.pace.expected = r2(buckets.needs.pace.expected + needsFixedActual);
    buckets.wants.pace = pacing(buckets.wants.actual, targets.wants, prog, 'spend');
    buckets.savings.pace = pacing(savings, targets.savings, prog, 'savings');

    // categories
    const cats = {};
    for (const c of CATEGORIES) if (BUCKETS.includes(c.bucket)) cats[c.id] = { ...c, actual: 0, cap: Number(caps[c.id]) || 0, count: 0, oneOff: 0 };
    for (const r of mr) if (r.category && cats[r.category] && (r.kind === 'spending' || r.kind === 'savings')) { cats[r.category].actual = r2(cats[r.category].actual + r.amount); cats[r.category].count++; if (r.oneOff) cats[r.category].oneOff = r2(cats[r.category].oneOff + r.amount); }
    for (const c of Object.values(cats)) c.pace = pacing(c.actual, c.cap, prog, c.bucket === 'savings' ? 'savings' : 'spend');

    const fixedBills = sumCaps(caps, c => c.group === 'Fixed Bills');
    const flexCaps = sumCaps(caps, c => c.group === 'Flexible Essentials');
    const wantsCaps = sumCaps(caps, c => c.bucket === 'wants');
    const projectedSurplus = r2(steady - fixedBills - floor - flexCaps - wantsCaps);

    // Safe to spend: what is left of this month's fun money (Wants target) — protected: fixed bills & core savings are never included.
    const wantsLeft = r2(Math.max(0, targets.wants - buckets.wants.actual));
    const wantsOver = r2(Math.max(0, buckets.wants.actual - targets.wants));
    // End-of-month projection (complete months: actuals)
    const projWants = prog.complete ? buckets.wants.actual : Math.max(buckets.wants.actual, buckets.wants.pace.projected);
    const leftoverFun = r2(Math.max(0, targets.wants - projWants));
    const netBeforeInvesting = r2(income - trueSpending);
    const netAfterInvesting = r2(income - trueSpending - savings);
    const savingsRate = income > 0 ? savings / income : 0;

    return { ym, rows: mr, allRows: rows, det, prog, steady, income, incomeRegular, incomeIrregular, trueSpending, uncategorized, savings, transfersExcluded,
      buckets, cats, targets, floor, fixedBills, flexCaps, wantsCaps, projectedSurplus, wantsLeft, wantsOver, leftoverFun, projWants,
      netBeforeInvesting, netAfterInvesting, savingsRate, paycheck: paycheckPlan(state.settings.pay, ym) };
  }

  function bucketDrilldown(state, bucket, ym, today) {
    const s = monthSummary(state, ym, today);
    const cats = Object.values(s.cats).filter(c => c.bucket === bucket).sort((a, b) => (a.group > b.group ? 1 : a.group < b.group ? -1 : 0));
    const txs = s.rows.filter(r => r.bucket === bucket && (r.kind === 'spending' || r.kind === 'savings')).sort((a, b) => (a.date < b.date ? 1 : a.date > b.date ? -1 : 0));
    const total = r2(cats.reduce((t, c) => t + c.actual, 0));
    return { bucket, cats, txs, total, target: s.buckets[bucket].target, summary: s };
  }

  // ---------------------------------------------------------------- levels / peel-off engine
  // Protect the core savings floor first. Then peel: surplus savings above the floor + leftover fun money (Wants) -> active level.
  function peelOff(state, summary) {
    const s = summary || monthSummary(state, monthOf(state.today));
    const src = state.settings.peel || { surplusSavings: true, funMoney: true };
    const surplusSavings = r2(Math.max(0, s.projectedSurplus));
    const funMoney = s.leftoverFun;
    const fromSurplus = src.surplusSavings ? surplusSavings : 0;
    const fromFun = src.funMoney ? funMoney : 0;
    return { coreFloor: s.floor, surplusSavings, funMoney, fromSurplus, fromFun, monthly: r2(fromSurplus + fromFun), sources: src };
  }

  function sortGoals(goals) { return goals.filter(g => !g.deleted).slice().sort((a, b) => a.position - b.position); }

  function levelGoals(state, monthlyPeel) {
    const goals = sortGoals(state.goals);
    const peel = monthlyPeel == null ? peelOff(state).monthly : monthlyPeel;
    const cur = monthOf(state.today);
    let cum = 0, activeFound = false;
    return goals.map((g, i) => {
      const saved = r2((g.saved || 0) + (g.boosts || []).reduce((s, b) => s + b.amount, 0));
      const remaining = r2(Math.max(0, g.target - saved));
      const unlocked = remaining <= 0 || !!g.completed;
      let status = unlocked ? 'UNLOCKED' : (!activeFound ? 'ACTIVE LEVEL' : 'LOCKED');
      if (!unlocked) activeFound = true;
      let unlockMonth = null, monthsLeft = null;
      if (!unlocked) {
        cum += remaining;
        if (peel > 0) { monthsLeft = Math.ceil(cum / peel - 1e-9); unlockMonth = addMonths(cur, monthsLeft); }
      }
      return { ...g, level: i + 1, savedTotal: saved, remaining, pct: g.target ? Math.min(1, saved / g.target) : 0, status, unlockMonth, monthsLeft };
    });
  }

  // Apply this month's peel-off to the active level (overflow rolls to the next). Returns new goals array.
  function applyPeel(goals, amount) {
    const list = sortGoals(goals).map(g => ({ ...g }));
    let left = amount;
    for (const g of list) {
      if (left <= 0) break;
      const saved = (g.saved || 0) + (g.boosts || []).reduce((s, b) => s + b.amount, 0);
      const need = Math.max(0, g.target - saved);
      if (need <= 0) continue;
      const add = Math.min(need, left);
      g.saved = r2((g.saved || 0) + add); left = r2(left - add);
    }
    return list;
  }

  // ---------------------------------------------------------------- review queue
  function merchantHistory(state) {
    const seen = {};
    for (const t of state.transactions) { if (t.deleted) continue; const m = normMerchant(t.merchant); (seen[m] = seen[m] || []).push(t); }
    return seen;
  }
  // v1.5.4: Review only shows transactions from the 1st of the previous month forward (last 2 calendar months).
  function reviewWindowStart(today) { return addMonths(monthOf(today), -1) + '-01'; }
  function reviewQueue(state, opts) {
    opts = opts || {};
    const since = opts.since === undefined ? reviewWindowStart(state.today) : opts.since;
    const { rows } = effectiveRows(state);
    const threshold = state.settings.largeThreshold || 250;
    const hist = merchantHistory(state);
    const byTx = {};
    for (const r of rows) (byTx[r.tx.id] = byTx[r.tx.id] || []).push(r);
    const out = [];
    for (const tx of state.transactions) {
      if (tx.deleted || tx.reviewed) continue;
      if (since && tx.date < since) continue;
      const rs = byTx[tx.id] || [];
      if (!rs.length || rs.every(r => r.kind === 'transfer')) continue;
      const reasons = [];
      if (rs.some(r => r.kind === 'spending' && !r.category)) reasons.push('Uncategorized');
      const m = normMerchant(tx.merchant);
      const prior = (hist[m] || []).filter(t => t.date < tx.date || (t.date === tx.date && t.id !== tx.id && t.reviewed));
      if (!prior.length && tx.amount < 0 && !findRule(state.rules, tx) && !tx.category) reasons.push('New merchant');
      else if (!prior.length && tx.amount < 0 && !findRule(state.rules, tx)) reasons.push('New merchant');
      if (Math.abs(tx.amount) >= threshold && tx.amount < 0) reasons.push('Large');
      if (tx.splits && tx.splits.length) reasons.push('Split');
      if (reasons.length) out.push({ tx, rows: rs, reasons });
    }
    return out.sort((a, b) => (a.tx.date < b.tx.date ? 1 : -1));
  }

  // ---------------------------------------------------------------- trends
  function trends(state, monthsBack) {
    const cur = monthOf(state.today), out = [];
    const pre = effectiveRows(state);
    for (let i = monthsBack - 1; i >= 0; i--) { const ym = addMonths(cur, -i); const s = monthSummary(state, ym, undefined, pre); out.push({ ym, income: s.income, spending: s.trueSpending, savings: s.savings, savingsRate: s.savingsRate, before: s.netBeforeInvesting, after: s.netAfterInvesting, cats: s.cats, complete: s.prog.complete }); }
    return out;
  }
  // Rolling averages by category over the last n COMPLETE months, compared with the n months before (creep).
  function rollingByCategory(state, n) {
    const cur = monthOf(state.today);
    const complete = [];
    for (let i = 1; complete.length < 2 * n && i < 30; i++) { const ym = addMonths(cur, -i); complete.push(ym); }
    const hasData = ym => state.transactions.some(t => !t.deleted && monthOf(t.date) === ym);
    const withData = complete.filter(hasData);   // ignore months before the history starts
    const recent = withData.slice(0, n), prior = withData.slice(n, 2 * n);
    // v1.5.4: compute each month's summary once and reuse it for every category.
    const pre = effectiveRows(state);
    const summaries = new Map();
    const summaryOf = ym => { if (!summaries.has(ym)) summaries.set(ym, monthSummary(state, ym, undefined, pre)); return summaries.get(ym); };
    const avg = (months, id) => months.length ? r2(months.reduce((s, ym) => s + (summaryOf(ym).cats[id] || { actual: 0 }).actual, 0) / months.length) : 0;
    return CATEGORIES.filter(c => c.bucket === 'needs' || c.bucket === 'wants').map(c => {
      const a = avg(recent, c.id), p = prior.length ? avg(prior, c.id) : null;
      const cap = Number((state.settings.caps || {})[c.id]) || 0;
      const change = p ? (a - p) / p : 0;
      return { ...c, avg: a, prior: p, cap, vsCap: r2(a - cap), creep: p != null && a - p > 15 && change > 0.1 };
    });
  }

  return { CATEGORIES, CAT, BUCKETS, catName, ymd, addDays, daysBetween, daysInMonth, addMonths, monthLabel, monthOf, r2, fmtMoney,
    steadyMonthlyIncome, paydaysInMonth, paycheckPlan, TRANSFER_KEYWORDS, detectTransfers, isTransfer, isTransferCategory, unreviewedBefore, markReviewedBefore, firstOfMonth, ruleMatches, findRule, normMerchant,
    effectiveRows, bucketTargets, coreFloor, monthProgress, pacing, monthSummary, bucketDrilldown, peelOff, levelGoals, sortGoals, applyPeel, reviewQueue, reviewWindowStart, beginPass, endPass,
    trends, rollingByCategory };
});
