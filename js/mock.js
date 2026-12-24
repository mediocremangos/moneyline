// MoneyLine — DEMO / MOCK DATA ONLY. Every name, amount and account below is invented for the prototype.
// None of it comes from Jake's real accounts. Buffett owns the real Finance-connector sync.
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory(require('./logic.js'));
  else root.MLMock = factory(root.ML);
})(globalThis, function (ML) {
  'use strict';
  const DEMO_TODAY = '2026-12-24';

  function mulberry(seed) { return function () { seed |= 0; seed = seed + 0x6D2B79F5 | 0; let t = Math.imul(seed ^ seed >>> 15, 1 | seed); t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t; return ((t ^ t >>> 14) >>> 0) / 4294967296; }; }

  function build() {
    const rnd = mulberry(1224);
    const pick = arr => arr[Math.floor(rnd() * arr.length)];
    const between = (a, b) => a + rnd() * (b - a);
    const accounts = [
      { id: 'chk',  name: 'Joint Checking (demo)',  type: 'checking',   mask: '0001', balance: 4820.55 },
      { id: 'cc',   name: 'Rewards Card (demo)',    type: 'credit',     mask: '0002', balance: -1284.10 },
      { id: 'sav',  name: 'High-Yield Savings (demo)', type: 'savings', mask: '0003', balance: 12450.00 },
      { id: 'brk',  name: 'Brokerage (demo)',       type: 'investment', mask: '0004', balance: 8120.40 },
    ];
    const txs = []; let n = 0;
    const add = (date, account_id, merchant, amount, category, extra) => { const t = { id: 'demo-' + String(++n).padStart(4, '0'), external_tx_id: 'mock-' + n, date, account_id, merchant, description: merchant, amount: ML.r2(amount), category: category || null, pending: false, reviewed: true, ...(extra || {}) }; txs.push(t); return t; };
    const months = ['2026-07', '2026-08', '2026-09', '2026-10', '2026-11', '2026-12'];
    const pay = { frequency: 'biweekly', amount: 3000, anchorDate: '2026-01-02' };

    for (const ym of months) {
      const isCur = ym === '2026-12', lastDay = isCur ? 24 : ML.daysInMonth(ym);
      const d = day => ym + '-' + String(day).padStart(2, '0');
      const ok = day => day <= lastDay;
      // paychecks (biweekly) — 3-paycheck months (Jul) carry a windfall flag
      for (const pd of ML.paydaysInMonth(pay, ym)) if (pd.slice(8) <= String(lastDay).padStart(2, '0')) add(pd, 'chk', 'ACME CO PAYROLL', 3000, 'paycheck');
      // fixed bills
      if (ok(1)) add(d(1), 'chk', 'SUMMIT PROPERTY MGMT RENT', -1650, 'housing');
      if (ok(6)) add(d(6), 'chk', 'IDAHO POWER', -ML.r2(between(95, 150)), 'utilities');
      if (ok(9)) add(d(9), 'chk', 'CITY OF IF UTILITIES', -ML.r2(between(70, 95)), 'utilities');
      if (ok(12)) add(d(12), 'chk', 'STATE FARM INSURANCE', -186.40, 'insurance');
      if (ok(15)) add(d(15), 'chk', 'AUTO LOAN PMT ALLY', -300, 'loans');
      if (ok(3)) add(d(3), 'cc', 'NETFLIX.COM', -15.49, 'subs');
      if (ok(8)) add(d(8), 'cc', 'SPOTIFY USA', -11.99, 'subs');
      if (ok(17)) add(d(17), 'cc', 'VERIZON WIRELESS', -128.00, 'subs');
      if (ok(21)) add(d(21), 'cc', 'ICLOUD STORAGE', -2.99, 'subs');
      // flexible essentials
      for (let k = 0; k < 5; k++) { const day = 2 + k * 6 + Math.floor(rnd() * 3); if (ok(day)) add(d(day), 'cc', pick(['WINCO FOODS', 'COSTCO WHSE', 'ALBERTSONS', 'FRED MEYER']), -ML.r2(between(70, 190)), 'groceries'); }
      for (let k = 0; k < 4; k++) { const day = 3 + k * 7; if (ok(day)) add(d(day), 'cc', pick(['MAVERIK', 'CHEVRON', 'SINCLAIR']), -ML.r2(between(48, 78)), 'fuel'); }
      for (let k = 0; k < 2; k++) { const day = 5 + k * 12; if (ok(day)) add(d(day), 'cc', pick(['TARGET', 'WALMART', "SMITH'S"]), -ML.r2(between(30, 95)), 'household'); }
      if (ym === '2026-10') add(d(19), 'cc', 'IDAHO FALLS PEDIATRICS', -145.00, 'medical');
      if (ym === '2026-12' && ok(10)) add(d(10), 'cc', 'CVS PHARMACY', -38.20, 'medical');
      // wants
      const diningN = ym === '2026-11' ? 7 : 5;
      for (let k = 0; k < diningN; k++) { const day = 2 + k * 4; if (ok(day)) add(d(day), 'cc', pick(['DUTCH BROS', 'HUMAN BEAN COFFEE', 'CHIPOTLE', 'TEXAS ROADHOUSE', 'SNAKE RIVER GRILL', 'DOORDASH']), -ML.r2(between(9, 68)), 'dining'); }
      for (let k = 0; k < 3; k++) { const day = 6 + k * 8; if (ok(day)) add(d(day), 'cc', pick(['AMAZON MKTPLACE', 'REI', 'SCHELL SPORTS', 'BASS PRO STORE']), -ML.r2(between(22, 110)), 'shopping'); }
      for (let k = 0; k < 2; k++) { const day = 9 + k * 11; if (ok(day)) add(d(day), 'cc', pick(['SCHEELS OUTDOORS', 'ROCKY MOUNTAIN ATV', 'IDAHO STATE PARKS PASS', 'SPORTSMANS WAREHOUSE']), -ML.r2(between(25, 120)), 'hobbies'); }
      if (ym === '2026-08') add(d(14), 'cc', 'YELLOWSTONE LODGE', -420.00, 'travel');
      if (ym === '2026-12' && ok(14)) add(d(14), 'cc', 'AMAZON MKTPLACE', -212.35, 'gifts');
      // one-off lumpy purchases
      if (ym === '2026-09') add(d(20), 'cc', 'DENNIS DILLON KTM SERVICE', -640.00, 'oneoffs', { oneOff: true });
      if (ym === '2026-11') add(d(22), 'cc', 'DISCOUNT TIRE', -890.00, 'hobbies', { oneOff: true });
      // savings: checking -> HYSA (paired transfer) ; checking -> brokerage
      if (ok(5)) { add(d(5), 'chk', 'ONLINE TRANSFER TO SAVINGS', -1000, null); add(d(5), 'sav', 'ONLINE TRANSFER FROM CHECKING', 1000, null); }
      if (ok(20)) { add(d(20), 'chk', 'VANGUARD BUY INVESTMENT', -300, null); add(d(20), 'brk', 'VANGUARD CONTRIBUTION', 300, null); }
      // credit card payment: checking -> card (paired, must be excluded)
      if (ok(26) || (!isCur)) { const day = 26; if (ok(day)) { const amt = ML.r2(between(1500, 2100)); add(d(day), 'chk', 'CHASE CREDIT CRD AUTOPAY', -amt, null); add(ML.addDays(d(day), 1) <= d(lastDay) ? ML.addDays(d(day), 1) : d(day), 'cc', 'AUTOMATIC PAYMENT - THANK YOU', amt, null); } }
    }
    // irregular income kept separate from baseline
    add('2026-10-15', 'chk', 'IRS TREAS 310 TAX REF', 0, null, { deleted: true });
    add('2026-11-12', 'chk', 'VENMO CASHOUT (TRAILER PART SALE)', 260.00, 'other_income', { irregular: true });

    // ---- current month review-queue items (unreviewed) ----
    add('2026-12-23', 'cc', 'COSTCO WHSE', -248.12, null, { reviewed: false, splits: [{ category: 'groceries', bucket: 'needs', amount: 171.40 }, { category: 'shopping', bucket: 'wants', amount: 76.72 }] });
    add('2026-12-22', 'cc', 'RIDGELINE COFFEE ROASTERS', -7.25, null, { reviewed: false });
    add('2026-12-21', 'cc', 'MOUNTAIN WEST MOTORSPORTS', -389.99, null, { reviewed: false });
    add('2026-12-19', 'cc', 'SQ *TRAILHEAD BAKERY', -14.80, null, { reviewed: false });
    add('2026-12-18', 'chk', 'TRANSFER TO CHASE CARD ENDING 0002', -420.00, null, { reviewed: false });
    add('2026-12-17', 'cc', 'WINCO FOODS', -96.10, null, { reviewed: false, pending: true });
    add('2026-12-24', 'cc', 'TARGET', -54.33, null, { reviewed: false, pending: true });

    const rules = [
      { id: 'rule-1', pattern: 'winco', match: 'contains', category: 'groceries', bucket: 'needs' },
      { id: 'rule-2', pattern: 'dutch bros', match: 'contains', category: 'dining', bucket: 'wants' },
      { id: 'rule-3', pattern: 'maverik', match: 'contains', category: 'fuel', bucket: 'needs' },
    ];
    const goals = [
      { id: 'g1', position: 1, name: 'Camp Stove Upgrade', emoji: '🔥', target: 280, saved: 280, boosts: [] },
      { id: 'g2', position: 2, name: 'Dirt Bike Gear', emoji: '🏍️', target: 900, saved: 415, boosts: [{ amount: 60, note: 'Marketplace flip profit', date: '2026-12-06' }] },
      { id: 'g3', position: 3, name: 'Truck Bed Drawers', emoji: '🛻', target: 1450, saved: 0, boosts: [] },
      { id: 'g4', position: 4, name: 'Summer Trip Fund', emoji: '🏕️', target: 2500, saved: 0, boosts: [] },
    ];
    const recurring = [
      { id: 'r1', name: 'Rent — Summit Property Mgmt', amount: 1650, day: 1, category: 'housing', flagged: false },
      { id: 'r2', name: 'Auto Loan — Ally', amount: 300, day: 15, category: 'loans', flagged: false },
      { id: 'r3', name: 'State Farm Insurance', amount: 186.40, day: 12, category: 'insurance', flagged: false },
      { id: 'r4', name: 'Verizon Wireless', amount: 128.00, day: 17, category: 'subs', flagged: false },
      { id: 'r5', name: 'Idaho Power', amount: 118.00, day: 6, category: 'utilities', flagged: false, varies: true },
      { id: 'r6', name: 'Netflix', amount: 17.99, day: 3, category: 'subs', flagged: false, priceHike: { from: 15.49 } },
      { id: 'r7', name: 'Spotify', amount: 11.99, day: 8, category: 'subs', flagged: false },
      { id: 'r8', name: 'iCloud Storage', amount: 2.99, day: 21, category: 'subs', flagged: false },
    ];
    const settings = {
      theme: 'crepe',
      pay: { ...pay },
      targets: { needs: 50, wants: 30, savings: 20 },
      coreSavingsFloorPct: 20,
      caps: { housing: 1650, utilities: 240, insurance: 190, loans: 300, subs: 160, groceries: 680, fuel: 260, household: 170, medical: 60,
        dining: 260, shopping: 220, hobbies: 240, travel: 120, gifts: 60, oneoffs: 50 },
      peel: { surplusSavings: true, funMoney: true },
      largeThreshold: 250,
      transferWindowDays: 5,
    };
    return { version: 1, demo: true, today: DEMO_TODAY, accounts, transactions: txs, rules, goals, recurring, settings, household: { name: 'Jake & Ashley', members: ['Jake', 'Ashley'], mode: 'demo' } };
  }
  return { build, DEMO_TODAY };
});
