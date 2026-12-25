// MoneyLine v1.5.1 — Rocket Money CSV import (pure logic, no DOM, no network).
// Works in the browser (window.MLImport) and in Node unit tests (module.exports).
//
// Rocket Money CSV sign convention: POSITIVE = money out, NEGATIVE = money in.
// MoneyLine convention:            NEGATIVE = money out, POSITIVE = money in.
// So every Amount is negated on import.
//
// Imported transactions get a deterministic external_tx_id "rm:<hash>" so re-uploading the same CSV
// is idempotent, while legitimate same-day repeat purchases (identical rows) keep distinct ids via
// a per-key occurrence index computed over the whole file (before any filtering).
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.MLImport = factory();
})(globalThis, function () {
  'use strict';

  const RM_PREFIX = 'rm:';
  const ACCT_PREFIX = 'rocketmoney:';
  const BATCH_SIZE = 375;
  const COLUMNS = ['Date', 'Original Date', 'Account Type', 'Account Name', 'Account Number', 'Institution Name', 'Name', 'Custom Name', 'Amount', 'Description', 'Category', 'Note', 'Ignored From', 'Tax Deductible', 'Transaction Tags'];
  // Only these columns are ever sent when upserting imported transactions, so user-owned columns
  // (category, bucket, splits, one_off, irregular_income, transfer_override, reviewed, edited_by, deleted) are never overwritten.
  const TX_IMPORT_COLUMNS = ['household_id', 'account_id', 'external_tx_id', 'posted_on', 'merchant', 'description', 'amount', 'pending', 'plaid_category'];
  const ACCT_IMPORT_COLUMNS = ['household_id', 'external_acct_id', 'name', 'type', 'mask'];

  // ------------------------------------------------------------ RFC-4180 CSV
  function parseCsv(text) {
    text = String(text == null ? '' : text);
    if (text.charCodeAt(0) === 0xFEFF) text = text.slice(1);
    const rows = []; let row = [], field = '', inQ = false, i = 0;
    const endField = () => { row.push(field); field = ''; };
    const endRow = () => { endField(); rows.push(row); row = []; };
    while (i < text.length) {
      const c = text[i];
      if (inQ) {
        if (c === '"') {
          if (text[i + 1] === '"') { field += '"'; i += 2; continue; }
          inQ = false; i++; continue;
        }
        field += c; i++; continue;
      }
      if (c === '"' && field === '') { inQ = true; i++; continue; }
      if (c === ',') { endField(); i++; continue; }
      if (c === '\r') { endRow(); if (text[i + 1] === '\n') i++; i++; continue; }
      if (c === '\n') { endRow(); i++; continue; }
      field += c; i++;
    }
    if (field !== '' || row.length) endRow();
    return rows.filter(r => !(r.length === 1 && r[0].trim() === ''));
  }

  const hkey = h => String(h || '').replace(/^\uFEFF/, '').trim().toLowerCase().replace(/[_\s]+/g, ' ');

  // ------------------------------------------------------------ field helpers
  function parseAmount(v) {
    let s = String(v == null ? '' : v).trim();
    if (!s) return null;
    let neg = false;
    if (/^\(.*\)$/.test(s)) { neg = true; s = s.slice(1, -1); }
    s = s.replace(/[$,\s]/g, '').replace(/^USD/i, '');
    if (/^-/.test(s)) { neg = !neg; s = s.slice(1); } else if (/^\+/.test(s)) s = s.slice(1);
    if (/-$/.test(s)) { neg = !neg; s = s.slice(0, -1); }
    if (!/^\d*\.?\d*$/.test(s) || s === '' || s === '.') return null;
    const n = Number(s);
    if (!isFinite(n)) return null;
    return neg ? -n : n;
  }
  const r2 = n => Math.round((n + Number.EPSILON) * 100) / 100;
  const cents = n => Math.round(n * 100);

  const pad = n => String(n).padStart(2, '0');
  function validYmd(y, m, d) {
    if (m < 1 || m > 12 || d < 1 || d > 31) return false;
    const dt = new Date(Date.UTC(y, m - 1, d));
    return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
  }
  function parseDate(v) {
    const s = String(v == null ? '' : v).trim();
    if (!s) return null;
    let m = s.match(/^(\d{4})-(\d{1,2})-(\d{1,2})(?:[T ].*)?$/);
    if (m) { const y = +m[1], mo = +m[2], d = +m[3]; return validYmd(y, mo, d) ? y + '-' + pad(mo) + '-' + pad(d) : null; }
    m = s.match(/^(\d{1,2})\/(\d{1,2})\/(\d{2}|\d{4})$/); // US M/D/YYYY
    if (m) { let y = +m[3]; if (m[3].length === 2) y += 2000; const mo = +m[1], d = +m[2]; return validYmd(y, mo, d) ? y + '-' + pad(mo) + '-' + pad(d) : null; }
    return null;
  }

  const normText = s => String(s == null ? '' : s).toLowerCase().replace(/\s+/g, ' ').trim();
  const last4 = s => { const d = String(s == null ? '' : s).replace(/\D+/g, ''); return d ? d.slice(-4) : ''; };
  const slugify = s => String(s == null ? '' : s).toLowerCase().normalize('NFKD').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');

  function mapAccountType(csvType, name) {
    const t = normText(csvType), n = normText(name);
    if (/credit/.test(t)) return 'credit';
    if (/saving/.test(t) || (/cash|bank|depository/.test(t) && /saving|money market/.test(n))) return 'savings';
    if (/invest|brokerage|retirement/.test(t)) return 'investment';
    if (/loan|mortgage/.test(t)) return 'loan';
    if (/cash|checking|bank|depository/.test(t)) return 'checking';
    if (/saving/.test(n)) return 'savings';
    if (/checking/.test(n)) return 'checking';
    return 'other';
  }

  function accountSlug(institution, name, mask) {
    const parts = [slugify(institution), slugify(name), mask || ''].filter(Boolean);
    return parts.join('-') || 'account';
  }

  // ------------------------------------------------------------ hashing (deterministic, sync, browser + Node)
  function fnv(str, seed) {
    let h = seed >>> 0;
    for (let i = 0; i < str.length; i++) {
      const c = str.charCodeAt(i);
      h ^= c & 0xff; h = Math.imul(h, 0x01000193) >>> 0;
      h ^= c >>> 8; h = Math.imul(h, 0x01000193) >>> 0;
    }
    return h >>> 0;
  }
  const hex8 = h => h.toString(16).padStart(8, '0');
  function txHash(accountKey, postedOn, amountCents, normName, normDesc, occurrence) {
    const s = JSON.stringify([accountKey, postedOn, amountCents, normName, normDesc, occurrence]);
    return hex8(fnv(s, 0x811c9dc5)) + hex8(fnv(s, 0x9747b28c)) + hex8(fnv(s.length + '|' + s, 0x01000193 ^ 0x5bd1e995));
  }


  // ------------------------------------------------------------ v1.5.0 Rocket Money Category -> MoneyLine category/bucket
  // Keys are normalized (lowercase, "&" -> "and", punctuation collapsed). Lookup: exact normalized match, then the
  // longest key contained as whole words. Unknown -> null (left uncategorized).
  const M = (category, bucket, transferOverride) => ({ category, bucket, transferOverride: transferOverride || null });
  const RM_CATEGORY_MAP = {
    'groceries': M('groceries', 'needs'), 'grocery': M('groceries', 'needs'),
    'dining and drinks': M('dining', 'wants'), 'dining': M('dining', 'wants'), 'restaurants': M('dining', 'wants'), 'restaurant': M('dining', 'wants'),
    'coffee': M('dining', 'wants'), 'coffee shops': M('dining', 'wants'), 'fast food': M('dining', 'wants'), 'food and drink': M('dining', 'wants'),
    'bars': M('dining', 'wants'), 'alcohol and bars': M('dining', 'wants'), 'takeout': M('dining', 'wants'), 'food delivery': M('dining', 'wants'),
    'bills and utilities': M('utilities', 'needs'), 'utilities': M('utilities', 'needs'), 'phone': M('utilities', 'needs'), 'internet': M('utilities', 'needs'),
    'internet and cable': M('utilities', 'needs'), 'cable': M('utilities', 'needs'), 'electric': M('utilities', 'needs'), 'gas and electric': M('utilities', 'needs'),
    'water': M('utilities', 'needs'), 'trash': M('utilities', 'needs'), 'rent and utilities': M('utilities', 'needs'),
    'auto and transport': M('fuel', 'needs'), 'gas': M('fuel', 'needs'), 'fuel': M('fuel', 'needs'), 'gas and fuel': M('fuel', 'needs'), 'automotive': M('fuel', 'needs'),
    'car': M('fuel', 'needs'), 'transportation': M('fuel', 'needs'), 'parking': M('fuel', 'needs'), 'public transit': M('fuel', 'needs'), 'rideshare': M('fuel', 'needs'),
    'auto maintenance': M('fuel', 'needs'), 'car maintenance': M('fuel', 'needs'),
    'home': M('housing', 'needs'), 'mortgage and rent': M('housing', 'needs'), 'rent': M('housing', 'needs'), 'mortgage': M('housing', 'needs'),
    'housing': M('housing', 'needs'), 'home improvement': M('housing', 'needs'), 'home maintenance': M('housing', 'needs'),
    'health and wellness': M('medical', 'needs'), 'medical': M('medical', 'needs'), 'pharmacy': M('medical', 'needs'), 'doctor': M('medical', 'needs'),
    'health': M('medical', 'needs'), 'healthcare': M('medical', 'needs'), 'dental': M('medical', 'needs'), 'fitness': M('medical', 'needs'),
    'insurance': M('insurance', 'needs'), 'auto insurance': M('insurance', 'needs'), 'health insurance': M('insurance', 'needs'),
    'subscriptions': M('subs', 'needs'), 'software and tech': M('subs', 'needs'), 'software': M('subs', 'needs'), 'streaming': M('subs', 'needs'),
    'subscription': M('subs', 'needs'),
    'loan payments': M('loans', 'needs'), 'loan payment': M('loans', 'needs'), 'loans': M('loans', 'needs'), 'student loan': M('loans', 'needs'),
    'student loans': M('loans', 'needs'), 'personal loan': M('loans', 'needs'), 'auto loan': M('loans', 'needs'),
    'kids': M('household', 'needs'), 'baby': M('household', 'needs'), 'pets': M('household', 'needs'), 'household': M('household', 'needs'),
    'kids and baby': M('household', 'needs'), 'childcare': M('household', 'needs'), 'household and baby': M('household', 'needs'),
    'pet supplies': M('household', 'needs'), 'home supplies': M('household', 'needs'),
    'shopping': M('shopping', 'wants'), 'clothing': M('shopping', 'wants'), 'electronics': M('shopping', 'wants'), 'general merchandise': M('shopping', 'wants'),
    'online shopping': M('shopping', 'wants'), 'amazon': M('shopping', 'wants'),
    'entertainment and rec': M('hobbies', 'wants'), 'entertainment and recreation': M('hobbies', 'wants'), 'entertainment': M('hobbies', 'wants'),
    'hobbies': M('hobbies', 'wants'), 'sports': M('hobbies', 'wants'), 'recreation': M('hobbies', 'wants'), 'outdoors': M('hobbies', 'wants'),
    'travel and vacation': M('travel', 'wants'), 'travel': M('travel', 'wants'), 'vacation': M('travel', 'wants'), 'flights': M('travel', 'wants'), 'hotels': M('travel', 'wants'),
    'gifts and donations': M('gifts', 'wants'), 'gifts': M('gifts', 'wants'), 'donations': M('gifts', 'wants'), 'charity': M('gifts', 'wants'), 'giving': M('gifts', 'wants'),
    'personal care': M('shopping', 'wants'), 'beauty': M('shopping', 'wants'),
    'one offs': M('oneoffs', 'wants'), 'one off': M('oneoffs', 'wants'), 'oneoffs': M('oneoffs', 'wants'),
    'savings': M('core_savings', 'savings'), 'investments': M('core_savings', 'savings'), 'investment': M('core_savings', 'savings'),
    'savings and investments': M('core_savings', 'savings'), 'investing': M('core_savings', 'savings'), 'retirement': M('core_savings', 'savings'),
    'income': M('paycheck', 'income'), 'paycheck': M('paycheck', 'income'), 'salary': M('paycheck', 'income'), 'paychecks': M('paycheck', 'income'), 'wages': M('paycheck', 'income'),
    'other income': M('other_income', 'income'), 'interest': M('other_income', 'income'), 'refunds': M('other_income', 'income'), 'bonus': M('other_income', 'income'),
    'side hustle': M('other_income', 'income'),
    'credit card payment': M('transfer', 'transfer', 'transfer'), 'credit card payments': M('transfer', 'transfer', 'transfer'),
    'internal transfers': M('transfer', 'transfer', 'transfer'), 'internal transfer': M('transfer', 'transfer', 'transfer'),
    'transfer': M('transfer', 'transfer', 'transfer'), 'transfers': M('transfer', 'transfer', 'transfer'), 'account transfer': M('transfer', 'transfer', 'transfer'),
    'card payment': M('transfer', 'transfer', 'transfer'),
  };
  const normCat = s => String(s == null ? '' : s).toLowerCase().replace(/&/g, ' and ').replace(/[^a-z0-9]+/g, ' ').replace(/\s+/g, ' ').trim();
  const RM_KEYS_BY_LEN = Object.keys(RM_CATEGORY_MAP).sort((a, b) => b.length - a.length);
  const escapeRe = k => k.replace(/[.*+?^()|[\]\\]/g, '\\$&').split('').join('');
  // Returns { category, bucket, transferOverride } or null when unmapped.
  function mapRocketCategory(cat) {
    const n = normCat(cat);
    if (!n || n === 'uncategorized' || n === 'other') return null;
    if (RM_CATEGORY_MAP[n]) return { ...RM_CATEGORY_MAP[n] };
    const raw = String(cat || '').trim();
    if (/^food_and_drink_groceries/i.test(raw)) return M('groceries', 'needs');
    if (/^transfer_(in|out)|^loan_payments_credit_card_payment/i.test(raw)) return M('transfer', 'transfer', 'transfer');
    if (/^income/i.test(raw)) return M('paycheck', 'income');
    if (/^rent_and_utilities/i.test(raw)) return M('utilities', 'needs');
    if (/^medical/i.test(raw)) return M('medical', 'needs');
    if (/^transportation/i.test(raw)) return M('fuel', 'needs');
    if (/^loan_payments/i.test(raw)) return M('loans', 'needs');
    if (/^food_and_drink/i.test(raw)) return M('dining', 'wants');
    if (/^entertainment/i.test(raw)) return M('hobbies', 'wants');
    if (/^(general_merchandise|personal_care)/i.test(raw)) return M('shopping', 'wants');
    if (/^travel/i.test(raw)) return M('travel', 'wants');
    for (const k of RM_KEYS_BY_LEN) {
      if (k.length < 4) continue;
      const re = new RegExp('(^| )' + escapeRe(k) + '( |$)');
      if (re.test(n)) return { ...RM_CATEGORY_MAP[k] };
    }
    return null;
  }

  // ------------------------------------------------------------ parse Rocket Money export
  function parseRocketMoney(text) {
    const table = parseCsv(text);
    if (!table.length) return { ok: false, error: 'The file is empty.', rows: [], accounts: [], skippedInvalid: 0 };
    const header = table[0].map(hkey);
    const idx = {};
    for (const col of COLUMNS) { const j = header.indexOf(hkey(col)); if (j >= 0) idx[col] = j; }
    const missing = [];
    if (idx['Date'] == null && idx['Original Date'] == null) missing.push('Date');
    for (const c of ['Amount', 'Account Name']) if (idx[c] == null) missing.push(c);
    if (missing.length) return { ok: false, error: 'This does not look like a Rocket Money export (missing column' + (missing.length > 1 ? 's' : '') + ': ' + missing.join(', ') + ').', rows: [], accounts: [], skippedInvalid: 0 };
    const get = (r, c) => (idx[c] == null ? '' : String(r[idx[c]] == null ? '' : r[idx[c]]));
    const rows = [], accounts = new Map(); const occ = new Map(); let skippedInvalid = 0;
    for (let k = 1; k < table.length; k++) {
      const r = table[k];
      const posted = parseDate(get(r, 'Date')) || parseDate(get(r, 'Original Date'));
      const rmAmount = parseAmount(get(r, 'Amount'));
      if (!posted || rmAmount == null) { skippedInvalid++; continue; }
      const institution = get(r, 'Institution Name').trim();
      const acctName = get(r, 'Account Name').trim();
      const mask = last4(get(r, 'Account Number'));
      const csvType = get(r, 'Account Type').trim();
      const acctKey = [normText(institution), normText(acctName), mask, normText(csvType)].join('|');
      if (!accounts.has(acctKey)) {
        const slug = accountSlug(institution, acctName, mask);
        accounts.set(acctKey, { key: acctKey, name: acctName || institution || 'Account', institution, mask, csvType, type: mapAccountType(csvType, acctName), slug, externalAcctId: ACCT_PREFIX + slug, rowCount: 0 });
      }
      accounts.get(acctKey).rowCount++;
      const name = get(r, 'Name').trim(), custom = get(r, 'Custom Name').trim(), desc = get(r, 'Description').trim();
      const merchant = custom || name || desc || 'Unknown';
      const amount = r2(-rmAmount) || 0; // sign flip; avoid -0
      const amountCents = cents(amount);
      const occKey = JSON.stringify([acctKey, posted, amountCents, normText(name || custom), normText(desc)]);
      const occurrence = (occ.get(occKey) || 0) + 1; occ.set(occKey, occurrence);
      rows.push({
        line: k + 1, accountKey: acctKey, posted_on: posted, merchant, description: desc || name || custom,
        amount, amount_cents: amountCents, occurrence,
        plaid_category: get(r, 'Category').trim() || null,
        mapped: mapRocketCategory(get(r, 'Category').trim()),
        ignoredEverything: get(r, 'Ignored From').trim().toLowerCase() === 'everything',
        external_tx_id: RM_PREFIX + txHash(acctKey, posted, amountCents, normText(name || custom), normText(desc), occurrence),
      });
    }
    return { ok: true, rows, accounts: [...accounts.values()], skippedInvalid };
  }

  // ------------------------------------------------------------ account matching
  const tokens = s => normText(s).replace(/[^a-z0-9 ]+/g, ' ').split(' ').filter(w => w.length > 1 && !['the', 'account', 'demo'].includes(w));
  function similarity(a, b) {
    const A = new Set(tokens(a)), B = new Set(tokens(b));
    if (!A.size || !B.size) return 0;
    let n = 0; for (const w of A) if (B.has(w)) n++;
    return n / Math.min(A.size, B.size);
  }
  // v1.5.1: fuzzy name match for maskless accounts (wallets such as Venmo / PayPal / Cash App have no last-4).
  // Normalize: lowercase, strip punctuation, drop noise words (profile, account, acct, wallet, card, balance, inc, llc).
  const NAME_NOISE = new Set(['profile', 'account', 'acct', 'wallet', 'card', 'balance', 'inc', 'llc', 'the', 'demo']);
  // Generic product words never identify an institution on their own ("Chase Checking" vs "Wells Fargo Checking").
  const GENERIC_NAME_WORDS = new Set(['checking', 'savings', 'saving', 'credit', 'debit', 'bank', 'personal', 'joint', 'money', 'market', 'rewards', 'cash', 'plus', 'premier', 'total', 'everyday', 'student', 'business']);
  const nameTokens = s => normText(s).normalize('NFKD').replace(/[^a-z0-9 ]+/g, ' ').split(' ').filter(w => w && !NAME_NOISE.has(w));
  function fuzzyNameMatch(a, b) {
    const A = nameTokens(a), B = nameTokens(b);
    if (!A.length || !B.length) return false;
    const sa = A.join(' '), sb = B.join(' ');
    if (sa === sb) return true;
    const [shortT, longT] = A.length <= B.length ? [A, B] : [B, A];
    const [shortS, longS] = sa.length <= sb.length ? [sa, sb] : [sb, sa];
    const distinctive = shortT.some(w => !GENERIC_NAME_WORDS.has(w) && w.length > 1);
    if (!distinctive) return false;
    // Whole-word prefix / substring containment ("paypal" in "paypal balance", "venmo personal" in "venmo personal profile").
    if ((' ' + longS + ' ').includes(' ' + shortS + ' ')) return true;
    // High token overlap: every token of the shorter name appears in the longer one.
    const L = new Set(longT);
    return shortT.every(w => L.has(w));
  }
  // Maskless wallet-ish accounts may be typed differently across sources (other vs checking).
  const WALLETISH = new Set(['other', 'checking', 'wallet']);
  const walletTypeOk = (a, b) => a === b || (WALLETISH.has(a || 'other') && WALLETISH.has(b || 'other'));

  // Returns { account, reason } or null.
  function matchAccount(csvAcct, existing) {
    existing = (existing || []).filter(a => !a.deleted);
    const byExt = existing.find(a => a.external_acct_id && a.external_acct_id === csvAcct.externalAcctId);
    if (byExt) return { account: byExt, reason: 'previous Rocket Money import' };
    let best = null;
    for (const a of existing) {
      const am = last4(a.mask);
      let score = 0; const why = [];
      const maskEq = csvAcct.mask && am && csvAcct.mask === am;
      if (csvAcct.mask && am && !maskEq) continue; // both have masks and they differ: never the same account
      if (maskEq) { score += 10; why.push('last 4 ••' + am); }
      const typeEq = a.type === csvAcct.type;
      if (typeEq) { score += 3; why.push(a.type); }
      const nameSim = Math.max(similarity(csvAcct.name, a.name), similarity(csvAcct.institution + ' ' + csvAcct.name, a.name));
      if (nameSim >= 0.5) { score += 2; why.push('name'); }
      const instSim = csvAcct.institution ? similarity(csvAcct.institution, a.name) : 0;
      if (instSim >= 0.5) { score += 1; why.push('institution'); }
      // Accept: same mask plus at least one of type/name/institution agreeing; or (no masks) compatible type + fuzzy name match.
      let accept = maskEq && (typeEq || nameSim >= 0.5 || instSim >= 0.5);
      // v1.5.1: when either side has no last-4 (wallets such as Venmo / PayPal / Cash App), match on the normalized,
      // noise-stripped name instead of raw token overlap, so "Venmo Personal Profile" finds "Venmo Personal" even when one
      // side is typed other and the other checking, while "Chase Checking" no longer merges with "Wells Fargo Checking".
      if (!accept && !maskEq && (!csvAcct.mask || !am) && walletTypeOk(a.type, csvAcct.type)) {
        const fuzzy = fuzzyNameMatch(csvAcct.name, a.name)
          || (!!csvAcct.institution && fuzzyNameMatch(csvAcct.institution + ' ' + csvAcct.name, a.name));
        if (fuzzy) { accept = true; score += 2; if (!why.includes('name')) why.push('name'); }
      }
      if (!accept) continue;
      if (!best || score > best.score) best = { account: a, score, reason: why.join(', ') };
    }
    return best ? { account: best.account, reason: best.reason } : null;
  }

  // Earliest posted date of live (non-CSV, not deleted) transactions on an account, or null.
  function earliestLiveDate(accountId, transactions) {
    let min = null;
    for (const t of transactions || []) {
      if (t.account_id !== accountId || t.deleted) continue;
      const ext = t.external_tx_id || '';
      if (ext.startsWith(RM_PREFIX)) continue;
      const d = t.date || t.posted_on;
      if (d && (min == null || d < min)) min = d;
    }
    return min;
  }

  // ------------------------------------------------------------ import plan (preview)
  // opts: { skipIgnored = true, selected = { [accountKey]: bool } (default all selected) }
  function buildPlan(parsed, state, opts) {
    opts = opts || {};
    const skipIgnored = opts.skipIgnored !== false;
    const selected = opts.selected || {};
    const exAccts = (state && state.accounts) || [], exTx = (state && state.transactions) || [];
    const existingIds = new Set(exTx.map(t => t.external_tx_id).filter(Boolean));
    const accounts = parsed.accounts.map(ca => {
      const m = matchAccount(ca, exAccts);
      const cutoff = m ? earliestLiveDate(m.account.id, exTx) : null;
      return {
        key: ca.key, name: ca.name, institution: ca.institution, mask: ca.mask, type: ca.type, csvType: ca.csvType,
        slug: ca.slug, externalAcctId: ca.externalAcctId,
        matched: !!m, matchedAccountId: m ? m.account.id : null, matchedName: m ? m.account.name : null, matchReason: m ? m.reason : null,
        cutoff, selected: selected[ca.key] !== false,
        total: 0, toImport: 0, overlapSkipped: 0, ignoredSkipped: 0, alreadyImported: 0,
      };
    });
    const byKey = new Map(accounts.map(a => [a.key, a]));
    const txRows = [], newAccounts = [];
    for (const r of parsed.rows) {
      const a = byKey.get(r.accountKey); a.total++;
      if (!a.selected) continue;
      if (skipIgnored && r.ignoredEverything) { a.ignoredSkipped++; continue; }
      if (a.cutoff && r.posted_on >= a.cutoff) { a.overlapSkipped++; continue; }
      if (existingIds.has(r.external_tx_id)) a.alreadyImported++;
      a.toImport++;
      txRows.push({ ...r, targetAccountId: a.matchedAccountId });
    }
    for (const a of accounts) if (a.selected && !a.matched && a.toImport > 0) newAccounts.push({ external_acct_id: a.externalAcctId, name: a.institution && !normText(a.name).includes(normText(a.institution)) ? a.institution + ' ' + a.name : a.name, type: a.type, mask: a.mask || null, key: a.key });
    const sum = f => accounts.reduce((s, a) => s + a[f], 0);
    return {
      accounts, txRows, newAccounts, skipIgnored,
      totals: {
        toImport: sum('toImport'), overlapSkipped: sum('overlapSkipped'), ignoredSkipped: sum('ignoredSkipped'), alreadyImported: sum('alreadyImported'),
        accountsMatched: accounts.filter(a => a.selected && a.matched && a.toImport > 0).length,
        accountsCreated: newAccounts.length,
        invalid: parsed.skippedInvalid || 0,
        autoCategorized: txRows.filter(r => r.mapped).length,
        uncategorized: txRows.filter(r => !r.mapped).length,
      },
    };
  }

  function chunk(arr, size) {
    size = size || BATCH_SIZE;
    const out = [];
    for (let i = 0; i < arr.length; i += size) out.push(arr.slice(i, i + size));
    return out;
  }

  // DB rows for new accounts (insert-if-missing; never updates an existing account row).
  function accountDbRows(plan, hid) {
    return plan.newAccounts.map(a => ({ household_id: hid, external_acct_id: a.external_acct_id, name: a.name, type: a.type, mask: a.mask }));
  }
  // DB rows for transactions: ONLY bank/import columns (used for rows that already exist, so user edits are kept).
  function txDbRows(rows, hid, acctIdByKey, plan) {
    return rows.map(r => {
      const a = plan.accounts.find(x => x.key === r.accountKey);
      const account_id = r.targetAccountId || acctIdByKey[a.externalAcctId] || null;
      return { household_id: hid, account_id, external_tx_id: r.external_tx_id, posted_on: r.posted_on, merchant: r.merchant, description: r.description || null, amount: r.amount, pending: false, plaid_category: r.plaid_category };
    });
  }

  // v1.5.0: rows for BRAND-NEW rm: transactions: bank/import columns plus the auto-mapped category/bucket
  // (and transfer_override = 'transfer' when Rocket Money called it a transfer / card payment).
  const TX_NEW_COLUMNS = TX_IMPORT_COLUMNS.concat(['category', 'bucket', 'transfer_override']);
  function txDbRowsNew(rows, hid, acctIdByKey, plan) {
    const base = txDbRows(rows, hid, acctIdByKey, plan);
    return base.map((b, i) => {
      const m = rows[i].mapped || null;
      return { ...b, category: m ? m.category : null, bucket: m ? m.bucket : null, transfer_override: m && m.transferOverride ? m.transferOverride : null };
    });
  }

  // ------------------------------------------------------------ local / demo mode apply
  // Merges the plan into a local state object (mutates and returns it). Idempotent by external_tx_id;
  // existing rows keep their user-owned fields (category, bucket, splits, flags, reviewed, deleted).
  function applyPlanLocal(state, plan) {
    state.accounts = state.accounts || []; state.transactions = state.transactions || [];
    const acctIdByKey = {};
    let created = 0;
    for (const na of plan.newAccounts) {
      let a = state.accounts.find(x => x.external_acct_id === na.external_acct_id);
      if (!a) { a = { id: na.external_acct_id, external_acct_id: na.external_acct_id, name: na.name, type: na.type, mask: na.mask, balance: null }; state.accounts.push(a); created++; }
      acctIdByKey[na.external_acct_id] = a.id;
    }
    const byExt = new Map(state.transactions.filter(t => t.external_tx_id).map(t => [t.external_tx_id, t]));
    let inserted = 0, updated = 0;
    for (const r of txDbRows(plan.txRows, null, acctIdByKey, plan)) {
      const ex = byExt.get(r.external_tx_id);
      if (ex) {
        Object.assign(ex, { account_id: r.account_id, date: r.posted_on, merchant: r.merchant, description: r.description, amount: r.amount, pending: false, plaid_category: r.plaid_category });
        updated++;
      } else {
        const src = plan.txRows.find(x => x.external_tx_id === r.external_tx_id);
        const m = src && src.mapped;
        const t = { id: r.external_tx_id, external_tx_id: r.external_tx_id, account_id: r.account_id, date: r.posted_on, merchant: r.merchant, description: r.description, amount: r.amount, pending: false, plaid_category: r.plaid_category, category: m ? m.category : null, bucket: m ? m.bucket : null, splits: null, oneOff: false, irregular: false, reviewed: false, deleted: false };
        if (m && m.transferOverride) t.transferOverride = m.transferOverride;
        state.transactions.push(t); byExt.set(t.external_tx_id, t); inserted++;
      }
    }
    return { imported: inserted + updated, inserted, updated, serverConfirmed: false, overlapSkipped: plan.totals.overlapSkipped, ignoredSkipped: plan.totals.ignoredSkipped, accountsMatched: plan.totals.accountsMatched, accountsCreated: created, autoCategorized: plan.totals.autoCategorized, uncategorized: plan.totals.uncategorized };
  }

  return { RM_PREFIX, ACCT_PREFIX, BATCH_SIZE, COLUMNS, TX_IMPORT_COLUMNS, TX_NEW_COLUMNS, ACCT_IMPORT_COLUMNS, RM_CATEGORY_MAP, mapRocketCategory, normCat, parseCsv, parseAmount, parseDate, mapAccountType, accountSlug, last4, txHash, parseRocketMoney, matchAccount, earliestLiveDate, buildPlan, chunk, accountDbRows, txDbRows, txDbRowsNew, applyPlanLocal };
});
