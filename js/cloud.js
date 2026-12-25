// MoneyLine cloud sync: Supabase email+password auth (same account as Snacktime) + shared household data in moneyline_* tables.
// Local-first: the phone keeps a cached copy per household and pushes only rows that changed.
(function () {
  'use strict';
  const TABLES = ['settings', 'accounts', 'transactions', 'rules', 'goals', 'recurring'];
  const PAGE_SIZE = 1000, MAX_PAGES = 50, PUSH_CHUNK = 500; // v1.5.3 pagination (PostgREST default max-rows is 1,000)
  // v1.5.4: the phone only loads the last 12 calendar months of transactions (1st of the month 11 months before today).
  // Older raw history stays untouched in Supabase for Buffett.
  function historyCutoff(today) {
    const d = today || new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Boise' }).format(new Date());
    let y = Number(d.slice(0, 4)), m = Number(d.slice(5, 7)) - 11;
    while (m <= 0) { m += 12; y -= 1; }
    return y + '-' + String(m).padStart(2, '0') + '-01';
  }
  const PULL_ORDER = {
    transactions: [['posted_on', false], ['id', true]],
    accounts: [['id', true]], rules: [['id', true]], goals: [['id', true]], recurring: [['id', true]],
  };
  const num = v => (v == null ? null : Number(v));
  const uuid = () => (crypto.randomUUID ? crypto.randomUUID() : 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, c => { const r = Math.random() * 16 | 0; return (c === 'x' ? r : (r & 3 | 8)).toString(16); }));
  const stable = o => JSON.stringify(Object.keys(o).filter(k => !k.startsWith('_')).sort().map(k => [k, o[k]]));
  const isUuid = s => /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(s || '');

  function emptyLiveState(today) {
    return {
      version: 1, demo: false, today,
      accounts: [], transactions: [], rules: [], goals: [], recurring: [],
      settings: {
        pay: { frequency: 'biweekly', amount: 0, anchorDate: '' },
        targets: { needs: 50, wants: 30, savings: 20 },
        coreSavingsFloorPct: 20, caps: {}, peel: { surplusSavings: true, funMoney: true },
        largeThreshold: 250, transferWindowDays: 5,
      },
      household: { name: 'Jake & Ashley', members: [], mode: 'cloud' },
    };
  }

  // ---------- row <-> app mapping ----------
  const M = {
    accounts: {
      from: r => ({ id: r.id, external_acct_id: r.external_acct_id, name: r.name, type: r.type, mask: r.mask, balance: num(r.current_balance) }),
      to: (a, hid) => ({ id: a.id, household_id: hid, external_acct_id: a.external_acct_id || ('manual-' + a.id), name: a.name, type: a.type, mask: a.mask || null, current_balance: a.balance }),
    },
    transactions: {
      from: r => ({ id: r.id, external_tx_id: r.external_tx_id, account_id: r.account_id, date: r.posted_on, merchant: r.merchant || r.description || 'Unknown', description: r.description, amount: num(r.amount), pending: !!r.pending, plaid_category: r.plaid_category || null, category: r.category, bucket: r.bucket, splits: r.splits || null, oneOff: !!r.one_off, irregular: !!r.irregular_income, transferOverride: r.transfer_override || undefined, reviewed: !!r.reviewed, deleted: !!r.deleted }),
      to: (t, hid) => ({ id: t.id, household_id: hid, account_id: t.account_id || null, external_tx_id: t.external_tx_id || ('manual-' + t.id), posted_on: t.date, merchant: t.merchant || null, description: t.description || null, amount: t.amount, pending: !!t.pending, category: t.category || null, bucket: (t.splits && t.splits.length) ? null : (t.category && ML.CAT[t.category] ? ML.CAT[t.category].bucket : (t.bucket || null)), splits: t.splits && t.splits.length ? t.splits : null, one_off: !!t.oneOff, irregular_income: !!t.irregular, transfer_override: t.transferOverride || null, reviewed: !!t.reviewed, deleted: !!t.deleted }),
    },
    rules: {
      from: r => ({ id: r.id, pattern: r.pattern, match: r.match_type, account_id: r.account_id || undefined, category: r.category, bucket: r.bucket, deleted: !!r.deleted }),
      to: (r, hid) => ({ id: r.id, household_id: hid, pattern: r.pattern, match_type: r.match || 'contains', account_id: r.account_id || null, category: r.category, bucket: r.bucket || (ML.CAT[r.category] || {}).bucket || 'needs', deleted: !!r.deleted }),
    },
    goals: {
      from: r => ({ id: r.id, position: r.position, name: r.name, emoji: r.emoji || '', target: num(r.target_amount), saved: num(r.saved_amount) || 0, boosts: r.boosts || [], completed: !!r.completed, deleted: !!r.deleted }),
      to: (g, hid) => ({ id: g.id, household_id: hid, position: g.position, name: g.name, emoji: g.emoji || null, target_amount: g.target, saved_amount: g.saved || 0, boosts: g.boosts || [], completed: !!g.completed, deleted: !!g.deleted }),
    },
    recurring: {
      from: r => ({ id: r.id, name: r.name, amount: num(r.amount), day: r.due_day, category: r.category, flagged: !!r.flagged_for_buffett, varies: !!r.varies, priceHike: r.previous_amount != null ? { from: num(r.previous_amount) } : undefined, deleted: !!r.deleted || r.active === false }),
      to: (r, hid) => ({ id: r.id, household_id: hid, name: r.name, amount: r.amount, due_day: r.day || null, category: r.category || null, previous_amount: r.priceHike ? r.priceHike.from : null, flagged_for_buffett: !!r.flagged, deleted: !!r.deleted }),
    },
  };
  const settingsFrom = (r, base) => r ? {
    ...base,
    pay: { frequency: r.pay_frequency, amount: num(r.pay_amount) || 0, anchorDate: r.pay_anchor_date || '' },
    targets: { needs: num(r.target_needs_pct), wants: num(r.target_wants_pct), savings: num(r.target_savings_pct) },
    coreSavingsFloorPct: num(r.core_savings_floor_pct), caps: r.category_caps || {},
    peel: { surplusSavings: !!r.peel_surplus_savings, funMoney: !!r.peel_fun_money },
    largeThreshold: num(r.large_threshold) || 250, transferWindowDays: r.transfer_window_days || 5,
  } : base;
  const settingsTo = (st, hid, appState) => ({
    household_id: hid, pay_frequency: st.pay.frequency, pay_amount: st.pay.amount || 0, pay_anchor_date: st.pay.anchorDate || null,
    target_needs_pct: st.targets.needs, target_wants_pct: st.targets.wants, target_savings_pct: st.targets.savings,
    core_savings_floor_pct: st.coreSavingsFloorPct, category_caps: st.caps || {},
    peel_surplus_savings: !!st.peel.surplusSavings, peel_fun_money: !!st.peel.funMoney,
    large_threshold: st.largeThreshold || 250, transfer_window_days: st.transferWindowDays || 5, app_state: appState || {},
  });

  class Cloud {
    constructor(cfg) {
      this.cfg = cfg;
      this.client = globalThis.supabase.createClient(cfg.supabaseUrl, cfg.supabaseAnonKey, { auth: { persistSession: true, autoRefreshToken: true, detectSessionInUrl: false, storageKey: 'moneyline.auth' } });
      this.hid = null; this.user = null; this.status = 'idle'; this.channel = null; this.timer = null; this.pending = false;
      this.meta = this.loadMeta();
    }
    loadMeta() { try { return JSON.parse(localStorage.getItem('moneyline.cloud.meta') || '{}'); } catch (e) { return {}; } }
    saveMeta() { try { localStorage.setItem('moneyline.cloud.meta', JSON.stringify(this.meta)); } catch (e) {} }
    cacheKey() { return 'moneyline.cloud.' + this.hid; }
    loadCache() { try { const s = JSON.parse(localStorage.getItem(this.cacheKey()) || 'null'); return s && s.version === 1 ? s : null; } catch (e) { return null; } }
    saveCache(state) { try { localStorage.setItem(this.cacheKey(), JSON.stringify(state)); } catch (e) {} }

    async session() { const { data } = await this.client.auth.getSession(); return data.session ? data.session.user : null; }
    onAuth(fn) { this.client.auth.onAuthStateChange((ev, s) => fn(ev, s ? s.user : null)); }
    async signIn(email, password) { const { data, error } = await this.client.auth.signInWithPassword({ email, password }); if (error) throw error; return data.user; }
    async signOut() { this.unsubscribe(); await this.client.auth.signOut(); }

    async myHousehold(user) {
      const { data, error } = await this.client.from('household_members').select('household_id, display_name, households(id, name)').eq('user_id', user.id).limit(1);
      if (error) throw error;
      if (!data.length) return null;
      const { data: mem } = await this.client.from('household_members').select('display_name').eq('household_id', data[0].household_id);
      return { id: data[0].household_id, name: data[0].households && data[0].households.name, displayName: data[0].display_name, members: (mem || []).map(m => m.display_name) };
    }

    // v1.5.3: Supabase/PostgREST silently caps an unpaginated select at 1,000 rows. Fetch every page of PAGE_SIZE rows
    // with a deterministic order until a short page arrives (safety cap MAX_PAGES pages).
    async fetchAll(table, hid, orders, since) {
      const out = [];
      for (let page = 0; page < MAX_PAGES; page++) {
        const from = page * PAGE_SIZE;
        let q = this.client.from(table).select('*').eq('household_id', hid);
        if (since) q = q.gte(since.col, since.value);
        for (const [col, asc] of orders) q = q.order(col, { ascending: asc });
        const { data, error } = await q.range(from, from + PAGE_SIZE - 1);
        if (error) throw error;
        const rows = data || [];
        out.push(...rows);
        if (rows.length < PAGE_SIZE) return out;
      }
      throw new Error('Loading ' + table + ' stopped after ' + MAX_PAGES + ' pages (' + out.length + ' rows). Please contact support.');
    }

    async pull(state) {
      const hid = this.hid;
      const res = await Promise.all([
        this.client.from('moneyline_settings').select('*').eq('household_id', hid).maybeSingle(),
        ...['accounts', 'transactions', 'rules', 'goals', 'recurring'].map(t => this.fetchAll('moneyline_' + t, hid, PULL_ORDER[t], t === 'transactions' ? { col: 'posted_on', value: historyCutoff(state && state.today) } : null)),
      ]);
      if (res[0].error) throw res[0].error;
      const dirty = this.meta.dirty || {};
      const s = state;
      // settings
      if (!(dirty.settings || []).length) {
        s.settings = settingsFrom(res[0].data, s.settings);
        s.peelApplied = (res[0].data && res[0].data.app_state && res[0].data.app_state.peelApplied) || {};
      }
      ['accounts', 'transactions', 'rules', 'goals', 'recurring'].forEach((t, i) => {
        const d = new Set(dirty[t] || []);
        const remote = res[i + 1].map(M[t].from);
        const keepLocal = (s[t] || []).filter(x => d.has(x.id));
        const ids = new Set(keepLocal.map(x => x.id));
        s[t] = remote.filter(x => !ids.has(x.id)).concat(keepLocal);
      });
      this.meta.settingsExists = !!res[0].data;
      this.saveMeta();
      return s;
    }

    markDirty(before, after) {
      const dirty = this.meta.dirty || (this.meta.dirty = {});
      for (const t of ['accounts', 'transactions', 'rules', 'goals', 'recurring']) {
        const prev = new Map((before[t] || []).map(x => [x.id, stable(x)]));
        const set = new Set(dirty[t] || []);
        for (const x of after[t] || []) if (prev.get(x.id) !== stable(x)) set.add(x.id);
        dirty[t] = [...set];
      }
      const bs = JSON.stringify([before.settings, before.peelApplied || {}]), as = JSON.stringify([after.settings, after.peelApplied || {}]);
      if (bs !== as) dirty.settings = ['settings'];
    }

    hasDirty() { const d = this.meta.dirty || {}; return TABLES.some(t => (d[t] || []).length); }

    async push(state) {
      const dirty = this.meta.dirty || {}, hid = this.hid;
      if ((dirty.settings || []).length) {
        const { error } = await this.client.from('moneyline_settings').upsert(settingsTo(state.settings, hid, { peelApplied: state.peelApplied || {} }), { onConflict: 'household_id' });
        if (error) throw error;
        dirty.settings = [];
      }
      for (const t of ['accounts', 'rules', 'recurring', 'transactions', 'goals']) {
        const ids = dirty[t] || [];
        if (!ids.length) continue;
        const rows = (state[t] || []).filter(x => ids.includes(x.id)).map(x => M[t].to(x, hid));
        // v1.5.3: send large dirty batches in chunks so one huge upsert can't fail or time out.
        for (let i = 0; i < rows.length; i += PUSH_CHUNK) {
          const { error } = await this.client.from('moneyline_' + t).upsert(rows.slice(i, i + PUSH_CHUNK), { onConflict: 'id' });
          if (error) throw error;
        }
        dirty[t] = [];
      }
      this.saveMeta();
    }

    // v1.5.4: overlap detection needs the earliest live (non-CSV) date per account across ALL history, including rows
    // older than the 12-month window the phone loads. Read-only, paginated; never writes or deletes anything.
    async overlapIndex() {
      const hid = this.hid;
      if (!hid) throw new Error('Not signed in to a household');
      const out = [];
      for (let page = 0; page < MAX_PAGES; page++) {
        const from = page * PAGE_SIZE;
        const { data, error } = await this.client.from('moneyline_transactions').select('account_id, posted_on, external_tx_id, deleted')
          .eq('household_id', hid).order('id', { ascending: true }).range(from, from + PAGE_SIZE - 1);
        if (error) throw error;
        const rows = data || [];
        for (const r of rows) out.push({ account_id: r.account_id, date: r.posted_on, external_tx_id: r.external_tx_id, deleted: !!r.deleted });
        if (rows.length < PAGE_SIZE) return out;
      }
      throw new Error('Reading transaction history for overlap check stopped after ' + MAX_PAGES + ' pages.');
    }

    // v1.5.0 Rocket Money CSV import: writes straight from the browser to Supabase with the signed-in user's client.
    // Every request checks "error"; every write asks the server to return the rows it saved (.select) and the returned
    // rows are counted, so the summary reports SERVER-CONFIRMED counts, never the planned count.
    // Accounts first (insert new rocketmoney:* accounts only, never touching existing account rows), then transactions:
    //   - already-existing rm: rows -> upsert ONLY bank/import columns (user edits are never overwritten)
    //   - brand-new rm: rows       -> insert with the auto-mapped category/bucket (+ transfer_override for transfers),
    //                                 ignoreDuplicates so a concurrent insert can never clobber edits.
    async importRocketMoney(plan, onProgress) {
      const I = globalThis.MLImport, hid = this.hid;
      if (!hid) throw new Error('Not signed in to a household (no household id). Nothing was uploaded.');
      const { data: sess } = await this.client.auth.getSession();
      if (!sess || !sess.session) throw new Error('Your sign-in session has expired. Sign in again, then retry the import. Nothing was uploaded.');
      const fail = (step, error) => { const e = new Error(step + ': ' + (error.message || String(error)) + (error.code ? ' [' + error.code + ']' : '') + (error.details ? ' - ' + error.details : '') + (error.hint ? ' (' + error.hint + ')' : '')); e.cause = error; return e; };

      // accounts
      let before;
      try { before = await this.fetchAll('moneyline_accounts', hid, PULL_ORDER.accounts); } catch (berr) { throw fail('Reading accounts failed', berr); }
      const hadExt = new Set((before || []).map(a => a.external_acct_id));
      const acctRows = I.accountDbRows(plan, hid);
      if (acctRows.length) {
        const { error } = await this.client.from('moneyline_accounts').upsert(acctRows, { onConflict: 'household_id,external_acct_id', ignoreDuplicates: true });
        if (error) throw fail('Saving new accounts failed', error);
      }
      let accts;
      try { accts = await this.fetchAll('moneyline_accounts', hid, PULL_ORDER.accounts); } catch (aerr) { throw fail('Reading accounts failed', aerr); }
      const acctIdByExt = Object.fromEntries((accts || []).map(a => [a.external_acct_id, a.id]));
      const accountsCreated = acctRows.filter(a => !hadExt.has(a.external_acct_id) && acctIdByExt[a.external_acct_id]).length;
      const accountsMissing = acctRows.filter(a => !acctIdByExt[a.external_acct_id]).length;
      if (accountsMissing) throw new Error(accountsMissing + ' new account(s) were not saved by the server. Nothing else was imported.');

      const rows = I.txDbRows(plan.txRows, hid, acctIdByExt, plan);
      const missing = rows.filter(r => !r.account_id).length;
      if (missing) throw new Error(missing + ' imported rows could not be linked to an account');

      // which rm: ids already exist on the server (batched lookups)
      const existing = new Set();
      for (const ids of I.chunk(rows.map(r => r.external_tx_id), 150)) {
        const { data, error } = await this.client.from('moneyline_transactions').select('external_tx_id').eq('household_id', hid).in('external_tx_id', ids);
        if (error) throw fail('Checking existing imported rows failed', error);
        for (const r of data || []) existing.add(r.external_tx_id);
      }
      const newSrc = [], oldSrc = [];
      plan.txRows.forEach((src, i) => (existing.has(rows[i].external_tx_id) ? oldSrc : newSrc).push(i));
      const newRows = I.txDbRowsNew(newSrc.map(i => plan.txRows[i]), hid, acctIdByExt, plan);
      const oldRows = oldSrc.map(i => rows[i]);

      const total = rows.length; let done = 0, inserted = 0, updated = 0, batches = 0;
      if (onProgress) onProgress(0, total);
      for (const b of I.chunk(oldRows, I.BATCH_SIZE)) {
        const { data, error } = await this.client.from('moneyline_transactions').upsert(b, { onConflict: 'household_id,external_tx_id' }).select('id, external_tx_id');
        if (error) throw fail('Updating existing imported transactions failed (batch ' + (batches + 1) + ')', error);
        const n = (data || []).length;
        if (n !== b.length) throw new Error('Server confirmed only ' + n + ' of ' + b.length + ' updated rows in batch ' + (batches + 1) + '. Import stopped.');
        updated += n; done += b.length; batches++;
        if (onProgress) onProgress(done, total);
      }
      for (const b of I.chunk(newRows, I.BATCH_SIZE)) {
        const { data, error } = await this.client.from('moneyline_transactions').upsert(b, { onConflict: 'household_id,external_tx_id', ignoreDuplicates: true }).select('id, external_tx_id');
        if (error) throw fail('Saving new imported transactions failed (batch ' + (batches + 1) + ')', error);
        inserted += (data || []).length; done += b.length; batches++;
        if (onProgress) onProgress(done, total);
      }
      // final server-side confirmation: count how many of this import's ids exist now
      let confirmed = 0;
      for (const ids of I.chunk(rows.map(r => r.external_tx_id), 150)) {
        const { data, error } = await this.client.from('moneyline_transactions').select('external_tx_id').eq('household_id', hid).in('external_tx_id', ids);
        if (error) throw fail('Confirming saved rows failed', error);
        confirmed += (data || []).length;
      }
      if (confirmed < rows.length) throw new Error('Server confirmed only ' + confirmed + ' of ' + rows.length + ' imported transactions. Please retry the import (re-uploading is safe and never duplicates).');
      const racedExisting = newRows.length - inserted;
      return {
        imported: confirmed, confirmed, inserted, updated: updated + Math.max(0, racedExisting), batches,
        accountsCreated, accountsMatched: plan.totals.accountsMatched, serverConfirmed: true,
        autoCategorized: newSrc.filter(i => plan.txRows[i].mapped).length,
      };
    }

    // v1.5.0 bulk "mark older reviewed": returns the server-confirmed updated rows.
    async markReviewedBefore(date) {
      const hid = this.hid;
      if (!hid) throw new Error('Not signed in to a household');
      const { data, error, count } = await this.client.from('moneyline_transactions').update({ reviewed: true }, { count: 'exact' })
        .eq('household_id', hid).lt('posted_on', date).eq('reviewed', false).eq('deleted', false).select('id');
      if (error) throw error;
      // v1.5.3: the returned rows are capped at 1,000 by PostgREST; the exact count is the true number updated.
      return { updated: typeof count === 'number' ? count : (data || []).length, ids: (data || []).map(r => r.id) };
    }

    schedulePush(state, onDone) {
      clearTimeout(this.timer);
      this.timer = setTimeout(async () => {
        if (!navigator.onLine) { this.status = 'offline'; onDone && onDone(); return; }
        try { this.status = 'syncing'; onDone && onDone(); await this.push(state); this.status = 'synced'; this.lastSync = Date.now(); }
        catch (e) { this.status = 'error'; this.error = e.message; }
        onDone && onDone();
      }, 600);
    }

    subscribe(onChange) {
      this.unsubscribe();
      let ch = this.client.channel('moneyline-' + this.hid);
      for (const t of TABLES) ch = ch.on('postgres_changes', { event: '*', schema: 'public', table: 'moneyline_' + t, filter: 'household_id=eq.' + this.hid }, () => onChange());
      this.channel = ch.subscribe();
    }
    unsubscribe() { if (this.channel) { this.client.removeChannel(this.channel); this.channel = null; } }
  }

  window.MLCloud = { Cloud, emptyLiveState, uuid, isUuid, historyCutoff };
})();
