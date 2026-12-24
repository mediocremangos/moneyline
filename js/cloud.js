// MoneyLine cloud sync: Supabase email+password auth (same account as Snacktime) + shared household data in moneyline_* tables.
// Local-first: the phone keeps a cached copy per household and pushes only rows that changed.
(function () {
  'use strict';
  const TABLES = ['settings', 'accounts', 'transactions', 'rules', 'goals', 'recurring'];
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
      from: r => ({ id: r.id, external_tx_id: r.external_tx_id, account_id: r.account_id, date: r.posted_on, merchant: r.merchant || r.description || 'Unknown', description: r.description, amount: num(r.amount), pending: !!r.pending, category: r.category, bucket: r.bucket, splits: r.splits || null, oneOff: !!r.one_off, irregular: !!r.irregular_income, transferOverride: r.transfer_override || undefined, reviewed: !!r.reviewed, deleted: !!r.deleted }),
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

    async pull(state) {
      const hid = this.hid;
      const res = await Promise.all([
        this.client.from('moneyline_settings').select('*').eq('household_id', hid).maybeSingle(),
        ...['accounts', 'transactions', 'rules', 'goals', 'recurring'].map(t => this.client.from('moneyline_' + t).select('*').eq('household_id', hid)),
      ]);
      for (const r of res) if (r.error) throw r.error;
      const dirty = this.meta.dirty || {};
      const s = state;
      // settings
      if (!(dirty.settings || []).length) {
        s.settings = settingsFrom(res[0].data, s.settings);
        s.peelApplied = (res[0].data && res[0].data.app_state && res[0].data.app_state.peelApplied) || {};
      }
      ['accounts', 'transactions', 'rules', 'goals', 'recurring'].forEach((t, i) => {
        const d = new Set(dirty[t] || []);
        const remote = res[i + 1].data.map(M[t].from);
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
        if (rows.length) {
          const { error } = await this.client.from('moneyline_' + t).upsert(rows, { onConflict: 'id' });
          if (error) throw error;
        }
        dirty[t] = [];
      }
      this.saveMeta();
    }

    // v1.4.0 Rocket Money CSV import: writes straight from the browser to Supabase with the signed-in user's client.
    // Accounts first (insert new rocketmoney:* accounts only, never touching existing account rows), then transactions
    // in batches, upserting on (household_id, external_tx_id) with ONLY bank/import columns so user edits are kept.
    async importRocketMoney(plan, onProgress) {
      const I = globalThis.MLImport, hid = this.hid;
      if (!hid) throw new Error('Not signed in to a household');
      const acctRows = I.accountDbRows(plan, hid);
      if (acctRows.length) {
        const { error } = await this.client.from('moneyline_accounts').upsert(acctRows, { onConflict: 'household_id,external_acct_id', ignoreDuplicates: true });
        if (error) throw error;
      }
      const { data: accts, error: aerr } = await this.client.from('moneyline_accounts').select('id, external_acct_id').eq('household_id', hid);
      if (aerr) throw aerr;
      const acctIdByExt = Object.fromEntries((accts || []).map(a => [a.external_acct_id, a.id]));
      const rows = I.txDbRows(plan.txRows, hid, acctIdByExt, plan);
      const missing = rows.filter(r => !r.account_id).length;
      if (missing) throw new Error(missing + ' imported rows could not be linked to an account');
      const batches = I.chunk(rows, I.BATCH_SIZE);
      let done = 0;
      if (onProgress) onProgress(0, rows.length);
      for (const b of batches) {
        const { error } = await this.client.from('moneyline_transactions').upsert(b, { onConflict: 'household_id,external_tx_id' });
        if (error) throw error;
        done += b.length;
        if (onProgress) onProgress(done, rows.length);
      }
      return { imported: rows.length, batches: batches.length, accountsCreated: acctRows.length };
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

  window.MLCloud = { Cloud, emptyLiveState, uuid, isUuid };
})();
