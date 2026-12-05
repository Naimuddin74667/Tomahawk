// TomahawkTools — Cloudflare Worker
// Returns Manager + Stock Taking App + Scanner App + Label Generator + Blinkit Invoice
// Worker: tomahawk-returns.naimuddin.workers.dev
// D1 binding: DB → tomahawk-returns

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, X-Tomahawk-Session, X-Customer-Session',
  'Content-Type': 'application/json'
};

const GSHEET_CSV_URL = 'https://docs.google.com/spreadsheets/d/e/2PACX-1vQ6Rf-UNZQV6mN-NjbbX8YPJf-B0lEoPRWsozKmfoDTB5KpXXthHfGH_qnJDEhR_uB38gy_0n3N7fwv/pub?gid=997578035&single=true&output=csv';

// UC / Amazon data (stock, bundles, gate passes, Amazon listings and
// inbound shipments) comes ONLY from the Supabase API mirror — the old
// UC_Inventory_API Apps Script bridge was cut off in Oct 2026.

// Amazon FC Appointment Email Watcher — manually paused (temporary, while
// the shipment-tracking logic is being reworked). Blocks both the 15-min
// cron tick AND the manual "Check Gmail Now" button, so nothing repopulates
// amazon_fc_log / amazon_shipments while this is true. Flip back to false
// to resume — no other change needed.
const AMAZON_FC_WATCHER_PAUSED = false;

function json(data, status = 200) {
  return new Response(JSON.stringify(data), { status, headers: CORS });
}

// ══════════════════════════════════════════════════════════════════
// STOCK ALERT — WhatsApp out-of-stock alerts (Meta WhatsApp Cloud API)
//
// Runs only at 3 daily slots — 9:00 AM, 12:00 PM, 4:00 PM IST (on the first
// 15-min cron tick of that hour). Reads live stock from the Supabase mirror and finds
// SKUs with E3 = 0 AND G4 > 0 (enabled, not archived) — the same rule as the
// Stock Alert app's "No Stock in E3" card. When a NEW SKU entered that list
// since the previous slot,
// send the approved template "stock_alert" to every recipient with:
//   {{1}} = how many SKUs are in the list
//   {{2}} = "1. SKU (G4: qty), 2. ..." (one line — WhatsApp forbids newlines
//           inside a template variable)
// SKUs that recover just drop off silently. The very first run only records
// the current list (no message), so enabling this never floods anyone.
//
// Sender: Meta's free WhatsApp TEST number (+1 555 645 8822) in the
// "Tomahawk Tools" business portfolio — max 5 verified recipient numbers.
// Token: Worker secret META_WA_TOKEN (System User "Tomahawk_Alert", never
// expires). Recipients + on/off switch live in D1 sa_settings and are edited
// from the admin-only "WhatsApp Alerts" section in Stock Alert ⚙ Settings.
// ══════════════════════════════════════════════════════════════════
const META_GRAPH_URL = 'https://graph.facebook.com/v25.0';
const META_WA_PHONE_NUMBER_ID = '1322615387611501'; // test number +1 555 645 8822
const META_WA_TEMPLATE = 'stock_alert';
const META_WA_LANG = 'en';
const WA_LIST_MAX_CHARS = 800;   // keeps the whole message under WhatsApp's 1024-char body limit
const WA_MAX_RECIPIENTS = 5;     // Meta test-number limit
const WA_SLOT_HOURS_IST = [9, 12, 16]; // alert slots: 9 AM, 12 PM, 4 PM IST

// Returns a slot key like "2026-10-13@9" if this cron tick is the first tick
// (minute 0–14) of an alert hour in IST, else null.
function waSlotForTick(ms) {
  const ist = new Date(ms + 330 * 60000); // UTC → IST (+5:30)
  const h = ist.getUTCHours(), m = ist.getUTCMinutes();
  if (!WA_SLOT_HOURS_IST.includes(h) || m >= 15) return null;
  return ist.toISOString().slice(0, 10) + '@' + h;
}

async function ensureWaAlertTables(DB) {
  await ensureSaTables(DB); // sa_settings + sa_archived_skus live there
  await DB.prepare(`CREATE TABLE IF NOT EXISTS sa_oos_state (
    sku_code TEXT PRIMARY KEY,
    g4_qty   INTEGER DEFAULT 0,
    since    TEXT DEFAULT (datetime('now'))
  )`).run();
  await DB.prepare(`CREATE TABLE IF NOT EXISTS sa_low_state (
    sku_code TEXT PRIMARY KEY,
    g4_qty   INTEGER DEFAULT 0,
    since    TEXT DEFAULT (datetime('now'))
  )`).run();
  // One row per alert check (scheduled slot, manual test, or crash) —
  // shown as "Alert history" in Stock Alert ⚙ Settings. Last 60 kept.
  await DB.prepare(`CREATE TABLE IF NOT EXISTS sa_wa_history (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    at         TEXT DEFAULT (datetime('now')),
    kind       TEXT,
    count      INTEGER,
    reason     TEXT,
    sent_ok    INTEGER,
    sent_total INTEGER,
    errors     TEXT
  )`).run();
}

// Adds one Alert history row and trims the table to the newest 60.
async function addWaHistory(DB, h) {
  await DB.prepare(`INSERT INTO sa_wa_history (at, kind, count, reason, sent_ok, sent_total, errors) VALUES (?, ?, ?, ?, ?, ?, ?)`)
    .bind(new Date().toISOString(), h.kind, h.count == null ? null : h.count, h.reason || '',
      h.sentOk == null ? null : h.sentOk, h.sentTotal == null ? null : h.sentTotal, h.errors || '').run();
  await DB.prepare(`DELETE FROM sa_wa_history WHERE id NOT IN (SELECT id FROM sa_wa_history ORDER BY id DESC LIMIT 60)`).run();
}
async function saGetSetting(DB, key) {
  const row = await DB.prepare('SELECT value FROM sa_settings WHERE key = ?').bind(key).first();
  return row ? row.value : null;
}
async function saSetSetting(DB, key, value) {
  await DB.prepare(`INSERT INTO sa_settings (key, value, updated_at) VALUES (?, ?, datetime('now'))
    ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`)
    .bind(key, value == null ? '' : String(value)).run();
}

// Recipient list: digits only, 10-digit Indian numbers get the 91 prefix.
function parseWaRecipients(raw) {
  return String(raw || '').split(/[\s,;]+/)
    .map(x => x.replace(/\D/g, ''))
    .map(x => (x.length === 10 ? '91' + x : x))
    .filter(x => x.length >= 11 && x.length <= 15)
    .filter((x, i, a) => a.indexOf(x) === i)
    .slice(0, WA_MAX_RECIPIENTS);
}

// Current out-of-stock list: [{ sku, g4 }] sorted by G4 qty (highest first).
async function computeOosList(env) {
  if (!env.SUPABASE_URL || !env.SUPABASE_SECRET_KEY) throw new Error('Supabase not configured on Worker');
  const res = await fetch(env.SUPABASE_URL.replace(/\/$/, '') + '/rest/v1/rpc/stock_alert_inventory', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'apikey': env.SUPABASE_SECRET_KEY, 'Authorization': 'Bearer ' + env.SUPABASE_SECRET_KEY },
    body: '{}'
  });
  if (!res.ok) throw new Error('Supabase stock_alert_inventory failed: ' + res.status);
  const data = await res.json();
  const archived = await env.DB.prepare('SELECT sku_code FROM sa_archived_skus').all();
  const archivedSet = new Set((archived.results || []).map(r => r.sku_code));
  return (data.rows || [])
    .filter(r => r.enabled !== false && !archivedSet.has(r.skuCode))
    .filter(r => Number(r.E3_stock) === 0 && Number(r.G4_stock) > 0)
    .map(r => ({ sku: r.skuCode, g4: Number(r.G4_stock) }))
    .sort((a, b) => b.g4 - a.g4 || a.sku.localeCompare(b.sku));
}

// Low-stock list: 0 < E3 < Rec. Qty and G4 > 0 — same rule as the app's
// "Low Stock in E3" card. Rec. Qty = SKU override (sa_recqty_overrides),
// else the Settings default (sa_settings.default_rec_qty), else 10.
// Rec. Qty can be in pcs or boxes (rec_unit / default_rec_unit). Box values
// are converted with UC Pieces Per Carton; if that's missing, 5 pcs is used.
const SA_BOX_FALLBACK_PCS = 5;
function saRecLimitPcs(qty, unit, piecesPerCarton) {
  if (unit !== 'box') return qty;
  const ppc = Number(piecesPerCarton);
  return ppc > 0 ? qty * ppc : SA_BOX_FALLBACK_PCS;
}
async function computeLowList(env) {
  if (!env.SUPABASE_URL || !env.SUPABASE_SECRET_KEY) throw new Error('Supabase not configured on Worker');
  const res = await fetch(env.SUPABASE_URL.replace(/\/$/, '') + '/rest/v1/rpc/stock_alert_inventory', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'apikey': env.SUPABASE_SECRET_KEY, 'Authorization': 'Bearer ' + env.SUPABASE_SECRET_KEY },
    body: '{}'
  });
  if (!res.ok) throw new Error('Supabase stock_alert_inventory failed: ' + res.status);
  const data = await res.json();
  const archived = await env.DB.prepare('SELECT sku_code FROM sa_archived_skus').all();
  const archivedSet = new Set((archived.results || []).map(r => r.sku_code));
  let overrides = {};
  try {
    const o = await env.DB.prepare('SELECT * FROM sa_recqty_overrides').all();
    (o.results || []).forEach(r => { if (r.rec_qty !== null && r.rec_qty !== '') overrides[r.sku_code] = { qty: Number(r.rec_qty), unit: r.rec_unit === 'box' ? 'box' : 'pcs' }; });
  } catch (e) { overrides = {}; /* table not created yet */ }
  const defRaw = await saGetSetting(env.DB, 'default_rec_qty');
  const defSet = defRaw !== null && defRaw !== '' && !isNaN(Number(defRaw));
  const def = defSet ? Number(defRaw) : 10;
  const defUnit = defSet && (await saGetSetting(env.DB, 'default_rec_unit')) === 'box' ? 'box' : 'pcs';
  return (data.rows || [])
    .filter(r => r.enabled !== false && !archivedSet.has(r.skuCode))
    .filter(r => {
      const e3 = Number(r.E3_stock), g4 = Number(r.G4_stock);
      const o = overrides.hasOwnProperty(r.skuCode) && !isNaN(overrides[r.skuCode].qty) ? overrides[r.skuCode] : { qty: def, unit: defUnit };
      const limit = saRecLimitPcs(o.qty, o.unit, r.piecesPerCarton);
      return e3 > 0 && e3 < limit && g4 > 0;
    })
    .map(r => ({ sku: r.skuCode, g4: Number(r.G4_stock), e3: Number(r.E3_stock) }))
    .sort((a, b) => b.g4 - a.g4 || a.sku.localeCompare(b.sku));
}

// "1. SKU (G4: 80), 2. ..." — trimmed with "+N more" to stay inside limits.
function formatOosList(list) {
  if (!list.length) return 'None right now';
  const parts = [];
  let len = 0;
  for (let i = 0; i < list.length; i++) {
    const item = (i + 1) + '. ' + list[i].sku + ' (G4: ' + list[i].g4 + ')';
    const rest = list.length - i;
    if (len + item.length + 2 > WA_LIST_MAX_CHARS - 40) {
      parts.push('+' + rest + ' more, see Stock Alert app');
      break;
    }
    parts.push(item);
    len += item.length + 2;
  }
  return parts.join(', ').replace(/[\r\n\t]+/g, ' ').replace(/ {4,}/g, '   ');
}

// Sends the stock_alert template to one number. Returns Meta's response.
async function sendWaStockAlert(env, to, count, listText) {
  if (!env.META_WA_TOKEN) throw new Error('META_WA_TOKEN Worker secret missing');
  const res = await fetch(META_GRAPH_URL + '/' + META_WA_PHONE_NUMBER_ID + '/messages', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer ' + env.META_WA_TOKEN },
    body: JSON.stringify({
      messaging_product: 'whatsapp',
      to,
      type: 'template',
      template: {
        name: META_WA_TEMPLATE,
        language: { code: META_WA_LANG },
        components: [{ type: 'body', parameters: [
          { type: 'text', text: String(count) },
          { type: 'text', text: listText }
        ] }]
      }
    })
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || data.error) {
    const e = data.error || {};
    throw new Error('Meta ' + res.status + ': ' + (e.message || 'send failed') + (e.error_data && e.error_data.details ? ' — ' + e.error_data.details : ''));
  }
  return data;
}

// ── Line-by-line templates ─────────────────────────────────────────
// WhatsApp forbids newlines inside a variable, so to show one SKU per line
// we use a family of templates stock_alert_l1 … stock_alert_l10, where
// template N has N numbered lines ("1. {{2}}", "2. {{3}}", …) and {{1}} is
// the total count. The Worker picks the one matching the list size (10+ →
// l10 with "+N more" on line 10). Any size not yet APPROVED by Meta falls
// back to the original one-line "stock_alert" template, so alerts never stop.
// Templates are created once via the admin action waCreateTemplates.
const META_WA_WABA_ID = '1484177466864671';   // "Test WhatsApp Business Account"
const WA_MULTI_PREFIX = 'stock_alert_l';
// Two alert families share all the send/check code below and differ only here:
//   oos = No Stock in E3 (E3 = 0, G4 > 0)        — 9:00 / 12:00 / 4:00 PM IST
//   low = Low Stock in E3 (0 < E3 < Rec. Qty, G4 > 0) — 5 min later (9:05 / 12:05 / 4:05)
// Each family has its own template set, saved state table and settings keys.
const WA_KINDS = {
  // everySlot: true = send the full list at every slot whenever it isn't
  // empty (user's choice for both out-of-stock and low-stock, Oct 2026);
  // false = only when a NEW SKU joined the list since the previous slot.
  oos: { prefix: 'stock_alert_l', emoji: '🔴', phrase: 'are out of stock in E3 warehouse', label: 'out-of-stock',
         state: 'sa_oos_state', key: 'wa_', hist: '', oneLineFallback: true, everySlot: true },
  low: { prefix: 'stock_low_l',   emoji: '🟠', phrase: 'are low stock in E3 warehouse',    label: 'low-stock',
         state: 'sa_low_state', key: 'wa_low_', hist: 'low-', oneLineFallback: false, everySlot: true }
};
function waKind(k) { return WA_KINDS[k] ? k : 'oos'; }
const WA_MULTI_MAX = 10;
const WA_HEADER_TEXT = 'Alert : SKUs need Attention.';
const WA_FOOTER_TEXT = 'Do not reply to this message.';

function waLine(x) { return x.sku + ' ...... (G4: ' + x.g4 + ')'; }

// Body text for template with n lines.
function waMultiBody(n, kind) {
  const K = WA_KINDS[waKind(kind)];
  const lines = [];
  for (let i = 1; i <= n; i++) lines.push(i + '. {{' + (i + 1) + '}}');
  return K.emoji + ' Alert: {{1}} SKU(s) ' + K.phrase + '.\n\nSKU list (G4 qty):\n' +
    lines.join('\n') + '\n\nPlease check the Stock Alert app.';
}

// { name: STATUS } for all templates on the WABA.
async function getWaTemplateStatuses(env) {
  if (!env.META_WA_TOKEN) throw new Error('META_WA_TOKEN Worker secret missing');
  const res = await fetch(META_GRAPH_URL + '/' + META_WA_WABA_ID + '/message_templates?fields=name,status,language&limit=200', {
    headers: { 'Authorization': 'Bearer ' + env.META_WA_TOKEN }
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || data.error) throw new Error('Meta templates ' + res.status + ': ' + ((data.error && data.error.message) || 'list failed'));
  const out = {};
  (data.data || []).forEach(t => { out[t.name] = t.status; });
  return out;
}

// Creates any missing templates of one family (stock_alert_l1…l10 or
// stock_low_l1…l10). Returns per-name result.
async function createWaMultiTemplates(env, kind) {
  kind = waKind(kind);
  const existing = await getWaTemplateStatuses(env);
  const results = [];
  for (let n = 1; n <= WA_MULTI_MAX; n++) {
    const name = WA_KINDS[kind].prefix + n;
    if (existing[name]) { results.push({ name, status: existing[name], created: false }); continue; }
    const sample = ['TCD-12K-Bare', 'ARC-2001-Welding-Machine', 'TPW-A', 'TCHG-20A', 'TLL-2C',
      'PRU-5222-Pruner-CL-02', 'TLL-16-16-Line-Level-LT', 'TCD-21K-DBK', 'TID-3628-Impact-Drill-CL', 'TLB041-Leaf-Blower-CL']
      .slice(0, n).map((sku, i) => sku + ' ...... (G4: ' + (300 - i * 25) + ')');
    const res = await fetch(META_GRAPH_URL + '/' + META_WA_WABA_ID + '/message_templates', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer ' + env.META_WA_TOKEN },
      body: JSON.stringify({
        name, language: META_WA_LANG, category: 'UTILITY', parameter_format: 'POSITIONAL',
        components: [
          { type: 'HEADER', format: 'TEXT', text: WA_HEADER_TEXT },
          { type: 'BODY', text: waMultiBody(n, kind), example: { body_text: [[String(n)].concat(sample)] } },
          { type: 'FOOTER', text: WA_FOOTER_TEXT }
        ]
      })
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || data.error) {
      const e = data.error || {};
      results.push({ name, created: false, error: (e.error_user_msg || e.message || ('HTTP ' + res.status)) });
    } else {
      results.push({ name, created: true, status: data.status || 'PENDING' });
    }
  }
  return results;
}

// Sends one message using the line-by-line template for this list size.
async function sendWaMulti(env, to, list, kind) {
  const n = Math.min(list.length, WA_MULTI_MAX);
  const lines = list.length > WA_MULTI_MAX
    ? list.slice(0, WA_MULTI_MAX - 1).map(waLine).concat(['+' + (list.length - (WA_MULTI_MAX - 1)) + ' more, see Stock Alert app'])
    : list.map(waLine);
  const params = [String(list.length)].concat(lines)
    .map(t => ({ type: 'text', text: t.replace(/[\r\n\t]+/g, ' ').replace(/ {4,}/g, '   ') }));
  const res = await fetch(META_GRAPH_URL + '/' + META_WA_PHONE_NUMBER_ID + '/messages', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer ' + env.META_WA_TOKEN },
    body: JSON.stringify({
      messaging_product: 'whatsapp', to, type: 'template',
      template: { name: WA_KINDS[waKind(kind)].prefix + n, language: { code: META_WA_LANG },
        components: [{ type: 'body', parameters: params }] }
    })
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || data.error) {
    const e = data.error || {};
    throw new Error('Meta ' + res.status + ': ' + (e.message || 'send failed') + (e.error_data && e.error_data.details ? ' — ' + e.error_data.details : ''));
  }
  return data;
}

// Sends the current list to every recipient; returns per-number results.
// Uses the line-by-line template when approved, else the one-line one.
async function sendWaToAll(env, list, kind) {
  kind = waKind(kind);
  const K = WA_KINDS[kind];
  const recipients = parseWaRecipients(await saGetSetting(env.DB, 'wa_recipients'));
  if (!recipients.length) throw new Error('No recipients set — add numbers in Stock Alert ⚙ Settings');
  const listText = formatOosList(list);
  let multiName = null;
  const want = K.prefix + Math.min(Math.max(list.length, 1), WA_MULTI_MAX);
  // Low-stock has no one-line fallback (that template says "out of stock"),
  // so its line-by-line template must be approved before it can send.
  if (!K.oneLineFallback) {
    let st = '';
    try { st = String((await getWaTemplateStatuses(env))[want] || ''); } catch (e) { st = 'unknown (' + e.message + ')'; }
    if (st.toUpperCase() !== 'APPROVED') {
      return { recipients: recipients.map(to => ({ to, ok: false, error: 'Template ' + want + ' not approved yet (' + (st || 'not created') + ')' })), listText, count: list.length };
    }
    multiName = want;
  } else if (list.length) {
    try {
      const statuses = await getWaTemplateStatuses(env);
      if (String(statuses[want] || '').toUpperCase() === 'APPROVED') multiName = want;
    } catch (e) { /* status lookup failed — use one-line template */ }
  }
  const results = [];
  for (const to of recipients) {
    let usedTemplate = META_WA_TEMPLATE;
    try {
      if (multiName) {
        if (!K.oneLineFallback) { await sendWaMulti(env, to, list, kind); usedTemplate = multiName; }
        else {
          try { await sendWaMulti(env, to, list, kind); usedTemplate = multiName; }
          catch (e) { await sendWaStockAlert(env, to, list.length, listText); usedTemplate = META_WA_TEMPLATE + ' (fallback: ' + e.message + ')'; }
        }
      } else {
        await sendWaStockAlert(env, to, list.length, listText);
      }
      results.push({ to, ok: true, template: usedTemplate });
    } catch (err) { results.push({ to, ok: false, error: err.message }); }
  }
  return { recipients: results, listText, count: list.length };
}

// One alert check. opts.kind = 'oos' (default) or 'low'.
// opts.force = send even if nothing is new (test button).
async function runStockAlertCheck(env, opts) {
  opts = opts || {};
  const kind = waKind(opts.kind);
  const K = WA_KINDS[kind];
  await ensureWaAlertTables(env.DB);
  const list = kind === 'low' ? await computeLowList(env) : await computeOosList(env);
  const prevRows = await env.DB.prepare('SELECT sku_code FROM ' + K.state).all();
  const prev = new Set((prevRows.results || []).map(r => r.sku_code));
  const seeded = (await saGetSetting(env.DB, K.key + 'seeded')) === '1';
  const enabled = (await saGetSetting(env.DB, 'wa_alerts_enabled')) !== '0';
  const newOnes = list.filter(x => !prev.has(x.sku));
  const nowIso = new Date().toISOString();

  let sent = null, reason;
  if (opts.force) {
    sent = await sendWaToAll(env, list, kind); reason = 'manual test';
  } else if (!seeded) {
    reason = 'first run — saved current list, no message';
  } else if (!enabled) {
    reason = 'alerts switched off';
  } else if (K.everySlot && list.length) {
    sent = await sendWaToAll(env, list, kind);
    reason = 'every-slot alert' + (newOnes.length ? ' — ' + newOnes.length + ' new: ' + newOnes.map(x => x.sku).join(', ') : ' — no change since last slot');
  } else if (K.everySlot) {
    reason = 'no ' + K.label + ' SKUs right now — nothing to send';
  } else if (!newOnes.length) {
    reason = 'no new ' + K.label + ' SKUs since last slot — skipped';
  } else {
    sent = await sendWaToAll(env, list, kind); reason = newOnes.length + ' new: ' + newOnes.map(x => x.sku).join(', ');
  }

  // If a scheduled send reached NOBODY (e.g. Meta blocked the token), keep
  // the old saved state so the new SKUs still count as "new" and are retried
  // at the next slot, instead of being silently marked as already alerted.
  const allFailed = !opts.force && sent && !(sent.recipients || []).some(r => r.ok);
  if (allFailed) {
    reason += ' — SEND FAILED for all recipients, will retry next slot';
  } else {
    // Replace the saved state with the current list (recovered SKUs drop off).
    const stmts = [env.DB.prepare('DELETE FROM ' + K.state)];
    for (const x of list) stmts.push(env.DB.prepare('INSERT INTO ' + K.state + ' (sku_code, g4_qty) VALUES (?, ?)').bind(x.sku, x.g4));
    await env.DB.batch(stmts);
  }
  if (!seeded) await saSetSetting(env.DB, K.key + 'seeded', '1');

  await saSetSetting(env.DB, K.key + 'last_check', JSON.stringify({ at: nowIso, count: list.length, reason }));
  if (sent) await saSetSetting(env.DB, K.key + 'last_sent', JSON.stringify({ at: nowIso, count: sent.count, recipients: sent.recipients, reason }));
  try {
    const rs = sent ? (sent.recipients || []) : [];
    const errs = Array.from(new Set(rs.filter(r => !r.ok).map(r => r.error)));
    await addWaHistory(env.DB, { kind: K.hist + (opts.force ? 'test' : 'slot'), count: list.length, reason,
      sentOk: sent ? rs.filter(r => r.ok).length : null, sentTotal: sent ? rs.length : null, errors: errs.join(' | ') });
  } catch (e) { console.warn('sa_wa_history write failed:', e.message); }
  return { count: list.length, newCount: newOnes.length, reason, sent };
}

// ── Supabase API mirror — shared read helpers (SK's sync, ~15 min) ──
// Calls a read-only SQL function in the mirror and returns its JSON.
async function supabaseRpcJson(env, fnName, args) {
  if (!env.SUPABASE_URL || !env.SUPABASE_SECRET_KEY) throw new Error('Supabase not configured on Worker');
  const r = await fetch(env.SUPABASE_URL.replace(/\/$/, '') + '/rest/v1/rpc/' + fnName, {
    method: 'POST', headers: supabaseHeaders(env), body: JSON.stringify(args || {})
  });
  if (!r.ok) throw new Error('Supabase ' + fnName + ' failed: ' + r.status + ' ' + (await r.text()).slice(0, 200));
  return r.json();
}

// UC gate passes addressed to one party (toPartyCode: 'Blinkit', 'Instamart',
// 'Amazon-FBA', 'FK-FBF' …), live from uc_gatepass (one row per gate pass ×
// SKU). Returns one entry per gate pass, newest first:
//   { gatepass_code, status, type, facility, reference, created, quantity, items:[{sku, qty}] }
async function ucGatepassesLive(env, partyCode) {
  if (!env.SUPABASE_URL || !env.SUPABASE_SECRET_KEY) throw new Error('Supabase not configured on Worker');
  const base = env.SUPABASE_URL.replace(/\/$/, '') + '/rest/v1/uc_gatepass'
    + '?select=gatepass_code,facility,status,gp_type,sku,quantity,created_at,ref:raw->gatepass->>reference'
    + '&raw->gatepass->>toPartyCode=eq.' + encodeURIComponent(partyCode)
    + '&order=created_at.desc,gatepass_code.asc';
  const byCode = new Map();
  const PAGE = 1000;
  for (let from = 0; ; from += PAGE) {
    const r = await fetch(base + '&limit=' + PAGE + '&offset=' + from, { headers: supabaseHeaders(env) });
    if (!r.ok) throw new Error('Supabase uc_gatepass ' + r.status);
    const rows = await r.json();
    rows.forEach(row => {
      let gp = byCode.get(row.gatepass_code);
      if (!gp) {
        gp = { gatepass_code: row.gatepass_code, status: row.status, type: row.gp_type, facility: row.facility,
               reference: String(row.ref || '').trim(), created: row.created_at, quantity: 0, items: [] };
        byCode.set(row.gatepass_code, gp);
      }
      const q = Number(row.quantity) || 0;
      gp.quantity += q;
      if (row.sku) gp.items.push({ sku: row.sku, qty: q });
    });
    if (rows.length < PAGE) break;
  }
  return [...byCode.values()];
}

// First run of 6+ digits in a gate-pass reference — the RO / PO / consignment
// number ("RO 43886110058068", "50033210036310.0", " 204685953").
function gpRefNumber(ref) {
  const m = String(ref || '').match(/\d{6,}/);
  return m ? m[0] : null;
}

// Amazon gate-pass references are FBA shipment IDs, sometimes with a hand-typed
// suffix ("FBA15M8YWFT5-760qty"). Shipment IDs never contain "-", so keep
// everything before the first one.
function gpAmazonRef(ref) {
  return String(ref || '').split('-')[0].trim();
}

// ═══════════════════════════════════════════════════════════════════
// FBA TRACKER (Marketplace-Shipments → Amazon → FBA Tracker tab)
// Every FBA inbound shipment straight from Amazon's API — SK's sync
// mirrors amz_inbound_shipments + amz_inbound_shipment_items into
// Supabase every ~15 min, so a shipment made in Seller Central shows up
// here within ~15 min, even at WORKING status (before any appointment
// email — that's the difference vs the FC Appointments tab).
// Joined in: UC SKU (amz_uc_sku_map), G4/E3 stock, bundle children,
// UC gatepasses (any FBA shipment ID inside the gatepass reference) and
// the FC appointment / FBA-stage emails already tracked in D1.
// D1 table fba_tracker keeps our own copy of every shipment + its lines,
// because Supabase drops CLOSED shipments after its retention period —
// we need shipped-vs-received history for shortage claims.
// ═══════════════════════════════════════════════════════════════════

// GET every row of a Supabase table / view / set-returning function,
// paging past PostgREST's 1000-row cap. `path` is everything after
// /rest/v1/ (e.g. 'amz_inbound_shipments?select=a,b' or 'rpc/fn?select=x').
async function supabaseGetAll(env, path) {
  if (!env.SUPABASE_URL || !env.SUPABASE_SECRET_KEY) throw new Error('Supabase not configured on Worker');
  const base = env.SUPABASE_URL.replace(/\/$/, '') + '/rest/v1/' + path + (path.includes('?') ? '&' : '?');
  const out = [];
  const PAGE = 1000;
  for (let from = 0; ; from += PAGE) {
    const r = await fetch(base + 'limit=' + PAGE + '&offset=' + from, { headers: supabaseHeaders(env) });
    if (!r.ok) throw new Error('Supabase ' + path.split('?')[0] + ' ' + r.status);
    const rows = await r.json();
    out.push(...rows);
    if (rows.length < PAGE) break;
  }
  return out;
}

// FBA shipment IDs look like FBA + 9 letters/digits ("FBA15MV78H7G").
// Gatepass references hold one (or a few) of them, sometimes with extra
// hand-typed text around them ("FBA15M8YWFT5-760qty").
function fbaIdsInText(text) {
  return String(text || '').toUpperCase().match(/FBA[0-9A-Z]{9}/g) || [];
}

async function ensureFbaTrackerTable(DB) {
  await DB.prepare(`CREATE TABLE IF NOT EXISTS fba_tracker (
    shipment_id     TEXT PRIMARY KEY,
    shipment_name   TEXT,
    destination_fc  TEXT,
    status          TEXT,
    items_json      TEXT,
    first_seen_at   TEXT DEFAULT (datetime('now')),
    status_since    TEXT DEFAULT (datetime('now')),
    updated_at      TEXT DEFAULT (datetime('now'))
  )`).run();
}

// Manually entered FC appointment (ID + date) per FBA shipment — used only
// when Amazon's appointment email hasn't been picked up yet. Kept in its own
// table so the email sync (amazon_shipments upsert) can never overwrite it.
async function ensureFbaApptManualTable(DB) {
  await DB.prepare(`CREATE TABLE IF NOT EXISTS fba_appt_manual (
    shipment_id    TEXT PRIMARY KEY,
    appointment_id TEXT,
    appt_date      TEXT,
    updated_by     TEXT,
    updated_at     TEXT DEFAULT (datetime('now'))
  )`).run();
}

// Gatepass mismatch confirmed by a manager (agreed 3 Dec 2026): when the UC
// gatepasses don't match the shipment (other UC SKU, extra units, Hold), a
// manager confirms the gatepasses are right. Saved with the gatepass total at
// that moment — if the total changes later in UC, the confirmation lapses.
async function ensureFbaGpConfirmTable(DB) {
  await DB.prepare(`CREATE TABLE IF NOT EXISTS fba_gp_confirm (
    shipment_id  TEXT PRIMARY KEY,
    gp_qty       INTEGER,
    confirmed_by TEXT,
    confirmed_at TEXT DEFAULT (datetime('now'))
  )`).run();
}

// Shipment marked cancelled by an admin (5 Dec 2026) — for shipments that are
// dead on our side while Amazon still shows them open. Moves it to "cancelled"
// (only visible under All). Undo deletes the row.
async function ensureFbaCancelTable(DB) {
  await DB.prepare(`CREATE TABLE IF NOT EXISTS fba_manual_cancel (
    shipment_id  TEXT PRIMARY KEY,
    cancelled_by TEXT,
    cancelled_at TEXT DEFAULT (datetime('now'))
  )`).run();
}

// Per-shipment UC SKU swap (5 Dec 2026): send a different UC SKU for one
// Amazon SKU line of one shipment (e.g. TCS-8A_1.5Ah-2B instead of TCS-8A_2B-2Ah).
// Applies to that shipment only — gatepass plan, stock, GP checks, pack sheet.
async function ensureFbaSkuSwapTable(DB) {
  await DB.prepare(`CREATE TABLE IF NOT EXISTS fba_sku_swap (
    shipment_id TEXT NOT NULL,
    seller_sku  TEXT NOT NULL,
    uc_sku      TEXT NOT NULL,
    orig_uc_sku TEXT,
    swapped_by  TEXT,
    swapped_at  TEXT DEFAULT (datetime('now')),
    PRIMARY KEY (shipment_id, seller_sku)
  )`).run();
}
async function fbaSkuSwaps(DB, shipmentId) {
  await ensureFbaSkuSwapTable(DB);
  const q = shipmentId
    ? DB.prepare('SELECT * FROM fba_sku_swap WHERE shipment_id = ?').bind(shipmentId)
    : DB.prepare('SELECT * FROM fba_sku_swap');
  return (await q.all()).results || [];
}

// Shipment ⚙ Settings (admin, 5 Dec 2026): hand-picked gatepass list per shipment.
// Once a shipment has a row in fba_gp_manual_on, ONLY the codes in fba_gp_manual
// count as its gatepasses (Reference matching and our auto-gatepass record are ignored).
async function ensureFbaSettingsTables(DB) {
  await DB.batch([
    DB.prepare(`CREATE TABLE IF NOT EXISTS fba_gp_manual_on (shipment_id TEXT PRIMARY KEY, set_by TEXT, set_at TEXT DEFAULT (datetime('now')))`),
    DB.prepare(`CREATE TABLE IF NOT EXISTS fba_gp_manual (shipment_id TEXT NOT NULL, gatepass_code TEXT NOT NULL, added_by TEXT,
      added_at TEXT DEFAULT (datetime('now')), PRIMARY KEY (shipment_id, gatepass_code))`),
    DB.prepare(`CREATE TABLE IF NOT EXISTS fba_settings_log (id INTEGER PRIMARY KEY AUTOINCREMENT, shipment_id TEXT, action TEXT,
      detail TEXT, done_by TEXT, done_at TEXT DEFAULT (datetime('now')))`)
  ]);
}
async function fbaSettingsLog(DB, sid, action, detail, who) {
  try {
    await ensureFbaSettingsTables(DB);
    await DB.prepare('INSERT INTO fba_settings_log (shipment_id, action, detail, done_by) VALUES (?, ?, ?, ?)').bind(sid, action, String(detail || '').slice(0, 300), who || '').run();
  } catch (e) { /* log only — never block the change */ }
}

async function fbaTrackerData(env, opts) {
  opts = opts || {};
  await ensureFbaTrackerTable(env.DB);
  await ensureFbaApptManualTable(env.DB);
  await ensureAmazonShipmentsTable(env.DB);

  // All Supabase reads in parallel.
  const [ships, lines, skuMap, invData, bundleRows, gatepasses, lastSync] = await Promise.all([
    supabaseGetAll(env, 'amz_inbound_shipments?select=shipment_id,shipment_name,shipment_status,destination_fc,appointment_id,appointment_status,appointment_start,appointment_end,appointment_source'),
    supabaseGetAll(env, 'amz_inbound_shipment_items?select=shipment_id,seller_sku,fnsku,quantity_shipped,quantity_received'),
    supabaseGetAll(env, 'rpc/amz_uc_sku_map?select=seller_sku,uniware_sku'),
    supabaseRpcJson(env, 'stock_alert_inventory'),
    supabaseGetAll(env, 'uc_bundle_composition?select=parent_sku,child_sku,quantity_per_unit'),
    ucGatepassesLive(env, 'Amazon-FBA'),
    // Latest sync run only (sync_runs is huge — never page through it).
    fetch(env.SUPABASE_URL.replace(/\/$/, '') + '/rest/v1/sync_runs?select=finished_at,status&source=eq.amz_inbound_shipments&order=id.desc&limit=1',
      { headers: supabaseHeaders(env) })
      .then(r => r.ok ? r.json() : [])
      .catch(() => [])  // freshness label only — never block the page on it
  ]);

  await ensureFbaSettingsTables(env.DB);
  const gpManualOn = new Set(((await env.DB.prepare('SELECT shipment_id FROM fba_gp_manual_on').all()).results || []).map(r => r.shipment_id));
  const gpManual = new Map();
  ((await env.DB.prepare('SELECT * FROM fba_gp_manual ORDER BY added_at').all()).results || []).forEach(r => {
    if (!gpManual.has(r.shipment_id)) gpManual.set(r.shipment_id, []);
    gpManual.get(r.shipment_id).push(String(r.gatepass_code).toUpperCase());
  });
  const manualCodes = new Set([].concat(...[...gpManual.values()]));

  // Refresh button (&live=1): Supabase gets UC gatepasses only hourly, so
  // ask UC live (SK's lookup) for every not-yet-CLOSED gatepass of an open
  // shipment and use that status. Any failure keeps the Supabase status.
  let liveChecked = 0, liveUpdated = 0;
  if (opts.live) {
    const openSids = new Set(ships.filter(s => !/^(CLOSED|CANCELLED|DELETED|ERROR)$/.test(s.shipment_status || '')).map(s => s.shipment_id));
    const todo = gatepasses.filter(gp => !/^(CLOSED|DISCARDED|CANCELLED)$/i.test(gp.status || '')
      && (fbaIdsInText(gp.reference).some(sid => openSids.has(sid)) || manualCodes.has(String(gp.gatepass_code).toUpperCase()))).slice(0, 40);
    await Promise.all(todo.map(async gp => {
      try {
        const d = await g4gpSkFetch(env, gp.gatepass_code);
        const hit = d && (d.gatepasses || []).find(g => String(g.code).toUpperCase() === String(gp.gatepass_code).toUpperCase());
        liveChecked++;
        if (hit && hit.status && hit.status !== gp.status) { gp.status = hit.status; gp.live = true; liveUpdated++; }
      } catch (e) { /* keep Supabase status */ }
    }));
  }

  const ucSkuOf = new Map(skuMap.map(m => [m.seller_sku, m.uniware_sku]));
  const stockOf = new Map(((invData && invData.rows) || []).map(r => [r.skuCode, { g4: Number(r.G4_stock) || 0, e3: Number(r.E3_stock) || 0 }]));
  const invRowOf = new Map(((invData && invData.rows) || []).map(r => [r.skuCode, r]));
  const bundleOf = new Map(); // parent UC SKU -> [{ sku, qty }]
  bundleRows.forEach(b => {
    if (!bundleOf.has(b.parent_sku)) bundleOf.set(b.parent_sku, []);
    bundleOf.get(b.parent_sku).push({ sku: b.child_sku, qty: Number(b.quantity_per_unit) || 1 });
  });

  // Gatepasses grouped by every FBA ID found in their reference.
  const gpBySid = new Map();
  const gpEntry = gp => ({ code: gp.gatepass_code, facility: gp.facility, status: gp.status, live: !!gp.live, type: gp.type, qty: gp.quantity, created: gp.created,
    // SKU lines with name + Qty/Box — used by the Pack Sheet print
    items: (gp.items || []).map(it => {
      const r = invRowOf.get(it.sku) || {};
      return { sku: it.sku, qty: it.qty, name: r.name || '', ppc: /^\d+$/.test(String(r.piecesPerCarton || '')) ? Number(r.piecesPerCarton) : null };
    }) });
  gatepasses.forEach(gp => {
    new Set(fbaIdsInText(gp.reference)).forEach(sid => {
      if (!gpBySid.has(sid)) gpBySid.set(sid, []);
      gpBySid.get(sid).push(gpEntry(gp));
    });
  });
  // ⚙ Settings: hand-picked list replaces whatever Reference matching found.
  const gpByCode = new Map(gatepasses.map(gp => [String(gp.gatepass_code).toUpperCase(), gp]));
  gpManualOn.forEach(sid => {
    gpBySid.set(sid, (gpManual.get(sid) || []).map(code => {
      const gp = gpByCode.get(code);
      if (gp) return gpEntry(gp);
      // Not in the mirror yet (sync ~15 min) — show the code, facility guessed from it
      return { code, facility: /TOMAHAWKHUB/i.test(code) || /-G4$/i.test(code) ? 'G4' : 'E3', status: 'NOT SYNCED', qty: 0, items: [], pending: true };
    }));
  });

  // Lines grouped by shipment, reduced to what we store.
  const linesBySid = new Map();
  lines.forEach(l => {
    if (!linesBySid.has(l.shipment_id)) linesBySid.set(l.shipment_id, []);
    linesBySid.get(l.shipment_id).push({
      seller_sku: l.seller_sku, fnsku: l.fnsku || '', uc_sku: ucSkuOf.get(l.seller_sku) || '',
      shipped: Number(l.quantity_shipped) || 0, received: Number(l.quantity_received) || 0
    });
  });
  linesBySid.forEach(arr => arr.sort((a, b) => String(a.seller_sku).localeCompare(String(b.seller_sku))));

  // ── D1 history: upsert only shipments whose status or lines changed ──
  const existing = new Map(((await env.DB.prepare('SELECT * FROM fba_tracker').all()).results || []).map(r => [r.shipment_id, r]));
  const stmts = [];
  const liveIds = new Set();
  ships.forEach(s => {
    liveIds.add(s.shipment_id);
    const itemsJson = JSON.stringify(linesBySid.get(s.shipment_id) || []);
    const old = existing.get(s.shipment_id);
    if (!old) {
      stmts.push(env.DB.prepare(
        'INSERT INTO fba_tracker (shipment_id, shipment_name, destination_fc, status, items_json) VALUES (?, ?, ?, ?, ?)'
      ).bind(s.shipment_id, s.shipment_name || '', s.destination_fc || '', s.shipment_status || '', itemsJson));
    } else if (old.status !== s.shipment_status || old.items_json !== itemsJson || old.shipment_name !== (s.shipment_name || '')) {
      stmts.push(env.DB.prepare(
        `UPDATE fba_tracker SET shipment_name = ?, destination_fc = ?, items_json = ?, updated_at = datetime('now'),
           status_since = CASE WHEN status = ? THEN status_since ELSE datetime('now') END, status = ?
         WHERE shipment_id = ?`
      ).bind(s.shipment_name || '', s.destination_fc || '', itemsJson, s.shipment_status || '', s.shipment_status || '', s.shipment_id));
    }
  });
  for (let i = 0; i < stmts.length; i += 50) await env.DB.batch(stmts.slice(i, i + 50));
  const saved = new Map(((await env.DB.prepare('SELECT * FROM fba_tracker').all()).results || []).map(r => [r.shipment_id, r]));

  // FC appointment + FBA-stage info already tracked from Amazon's emails.
  const apptRows = ((await env.DB.prepare(
    'SELECT shipment_id, appointment_id, confirmed_slot, appointment_status FROM amazon_shipments'
  ).all()).results || []);
  const apptOf = new Map(apptRows.map(a => [a.shipment_id, a]));
  // FC appointment from SK's Supabase sync (Amazon API first, then email) —
  // the first choice; D1 email rows / manual entry are only the fallback.
  const supaAppt = new Map(ships.filter(s => s.appointment_id || s.appointment_start).map(s => [s.shipment_id, s]));
  await ensureFbaGpConfirmTable(env.DB);
  const gpConfirm = new Map(((await env.DB.prepare('SELECT * FROM fba_gp_confirm').all()).results || []).map(a => [a.shipment_id, a]));
  await ensureFbaCancelTable(env.DB);
  const manCancel = new Map(((await env.DB.prepare('SELECT * FROM fba_manual_cancel').all()).results || []).map(a => [a.shipment_id, a]));
  const stageMap = await loadAmazonFbaStageMap(env.DB);
  const swapOf = new Map((await fbaSkuSwaps(env.DB)).map(w => [w.shipment_id + '|' + w.seller_sku, w]));

  // Bundle stock = how many full bundles the children allow, per warehouse.
  function stockFor(ucSku) {
    const kids = bundleOf.get(ucSku);
    if (!kids) { const s = stockOf.get(ucSku); return s ? { g4: s.g4, e3: s.e3, bundle: false } : null; }
    let g4 = Infinity, e3 = Infinity;
    kids.forEach(k => {
      const s = stockOf.get(k.sku) || { g4: 0, e3: 0 };
      g4 = Math.min(g4, Math.floor(s.g4 / k.qty));
      e3 = Math.min(e3, Math.floor(s.e3 / k.qty));
    });
    return { g4, e3, bundle: true, children: kids };
  }

  // Output = every saved shipment (live ones + history-only ones).
  const shipments = [...saved.values()].map(r => {
    let items = [];
    try { items = JSON.parse(r.items_json || '[]'); } catch (e) {}
    items = items.map(it => {
      const sw = swapOf.get(r.shipment_id + '|' + it.seller_sku);
      const uc = sw ? sw.uc_sku : it.uc_sku;
      return Object.assign({}, it, { uc_sku: uc, stock: uc ? stockFor(uc) : null },
        sw ? { swap: { from: it.uc_sku || sw.orig_uc_sku || '', by: sw.swapped_by || '', at: sw.swapped_at || '' } } : {});
    });
    const appt = apptOf.get(r.shipment_id) || null;
    const st = stageMap.get(r.shipment_id) || null;
    return {
      shipment_id: r.shipment_id, shipment_name: r.shipment_name, destination_fc: r.destination_fc,
      status: r.status, status_since: r.status_since, first_seen_at: r.first_seen_at,
      from_history: !liveIds.has(r.shipment_id), // dropped from Supabase, shown from our D1 copy
      items, gatepasses: gpBySid.get(r.shipment_id) || [],
      // Amazon API (Supabase) first, then the D1 email row. Manual entry removed 5 Dec 2026.
      appointment: (function () {
        const sa = supaAppt.get(r.shipment_id);
        if (sa) return { id: sa.appointment_id || '', slot: sa.appointment_start || '', start: sa.appointment_start || '', end: sa.appointment_end || '',
          status: sa.appointment_status || '', source: sa.appointment_source || '' };
        if (appt && appt.appointment_id && appt.confirmed_slot) return { id: appt.appointment_id, slot: appt.confirmed_slot, status: appt.appointment_status };
        return null;
      })(),
      fba_stage: st ? st.stage : null, fba_stage_date: st ? st.date : null,
      gp_confirm: (function () {
        const c = gpConfirm.get(r.shipment_id);
        return c ? { qty: Number(c.gp_qty), by: c.confirmed_by || '', at: c.confirmed_at || '' } : null;
      })(),
      manual_cancel: (function () {
        const c = manCancel.get(r.shipment_id);
        return c ? { by: c.cancelled_by || '', at: c.cancelled_at || '' } : null;
      })()
    };
  });

  // Our own auto-gatepass records (codes + Hold list) per shipment.
  await ensureFbaGpTable(env.DB);
  const gpRuns = new Map(((await env.DB.prepare('SELECT * FROM fba_gp_push').all()).results || []).map(r => [r.shipment_id, r]));
  shipments.forEach(s => {
    if (gpManualOn.has(s.shipment_id)) { s.gp_manual = true; return; }  // hand-picked list → ignore our auto record
    const run = gpRuns.get(s.shipment_id);
    if (!run) return;
    let hold = [];
    try { hold = JSON.parse(run.hold_json || '[]'); } catch (e) {}
    let plan = [];
    try { plan = JSON.parse(run.plan_json || '[]'); } catch (e) {}
    // Approved split (with product names) — the Pack Sheet uses it until
    // the new gatepasses show up in the mirror (~15 min).
    plan = plan.map(x => Object.assign({}, x, { name: (invRowOf.get(x.sku) || {}).name || '' }));
    s.auto_gp = { status: run.status, g4_code: run.g4_code, e3_code: run.e3_code, hold, plan, by: run.created_by,
                  at: run.updated_at, error: run.last_error };
  });

  const last = lastSync && lastSync[0];
  return { shipments, syncedAt: last ? last.finished_at : null, syncStatus: last ? last.status : null, changed: stmts.length, liveChecked, liveUpdated };
}

// ═══════════════════════════════════════════════════════════════════
// FBA TRACKER — AUTO GATEPASS (Create Gatepass button)
// Rule (agreed with Santosh, 12 Nov 2026), per UC simple SKU:
//   1. G4 gives FULL CARTONS only (Qty/Box = UC PiecesPerCarton), as many
//      as the shipment needs and G4 has free.
//   2. E3 gives the remaining loose qty, up to what E3 has free.
//   3. Whatever E3 can't cover → HOLD (no carton is opened).
//   4. Anything not found in UC (unmapped / Block / Unlinked / unknown /
//      disabled SKU, or no Qty/Box) → whole SKU on HOLD.
//   Hold lines are added to the same gatepass manually in UC by the team.
// Bundles are exploded into child SKUs first (UC gatepasses = simple SKUs).
// "Free" stock = UC available (UC already takes stock on open gatepasses
// out of available) minus our own pushes still in flight / not yet
// visible in the mirror — same convention as the G4 Stock module.
// Push: SK's UC API (Worker secrets SK_UC_API_URL + SK_UC_API_KEY), one
// gatepass per facility, party Amazon-FBA, NON_RETURNABLE, reference =
// FBA shipment ID. Without the secrets, Create answers notConfigured and
// the page offers a UC CSV per facility instead.
// ═══════════════════════════════════════════════════════════════════
const FBA_GP_FACILITY = { G4: 'TomahawkHub', E3: 'industrialtoolsandhardware' };

// SK's UC gatepass push URL. Lives in wrangler.toml [vars] as SK_UC_PUSH_URL
// (not secret, survives every deploy); a Dashboard SK_UC_API_URL still wins
// if set. The key SK_UC_API_KEY must be a Worker *Secret*.
function skPushUrl(env) { return env.SK_UC_API_URL || env.SK_UC_PUSH_URL || ''; }

async function ensureFbaGpTable(DB) {
  await DB.prepare(`CREATE TABLE IF NOT EXISTS fba_gp_push (
    shipment_id  TEXT PRIMARY KEY,
    status       TEXT,          -- pushing | done | partial
    g4_code      TEXT,
    e3_code      TEXT,
    plan_json    TEXT,          -- the approved split, per SKU
    hold_json    TEXT,          -- lines to add manually in UC
    created_by   TEXT,
    created_at   TEXT DEFAULT (datetime('now')),
    updated_at   TEXT DEFAULT (datetime('now')),
    last_error   TEXT
  )`).run();
}

// Qty per facility+SKU from our own recent pushes that UC/the mirror may
// not reflect yet (in flight, or pushed in the last 30 min).
async function fbaGpRecentReserved(DB, excludeShipment) {
  const rows = ((await DB.prepare(
    `SELECT shipment_id, status, g4_code, e3_code, plan_json FROM fba_gp_push
     WHERE shipment_id != ? AND (status = 'pushing' OR updated_at > datetime('now', '-30 minutes'))`
  ).bind(excludeShipment || '').all()).results || []);
  const res = { G4: {}, E3: {} };
  rows.forEach(r => {
    let plan = [];
    try { plan = JSON.parse(r.plan_json || '[]'); } catch (e) {}
    plan.forEach(p => {
      if (p.g4 && (r.status === 'pushing' || r.g4_code)) res.G4[p.sku] = (res.G4[p.sku] || 0) + p.g4;
      if (p.e3 && (r.status === 'pushing' || r.e3_code)) res.E3[p.sku] = (res.E3[p.sku] || 0) + p.e3;
    });
  });
  return res;
}

// Pure split for one SKU — kept separate so it's easy to read and test.
//   need = qty wanted, ppc = Qty/Box, g4Free / e3Free = free stock
function fbaGpSplit(need, ppc, g4Free, e3Free) {
  const cartons = Math.min(Math.floor(need / ppc), Math.floor(Math.max(g4Free, 0) / ppc));
  const g4 = cartons * ppc;
  const e3 = Math.min(need - g4, Math.max(e3Free, 0));
  return { cartons, g4, e3, hold: need - g4 - e3 };
}

// Builds the G4 / E3 / Hold plan for one FBA shipment from live data.
async function fbaGpBuildPlan(env, shipmentId) {
  const sid = encodeURIComponent(shipmentId);
  const [shipRows, lines, invData, bundleRows] = await Promise.all([
    supabaseGetAll(env, 'amz_inbound_shipments?select=shipment_id,shipment_name,shipment_status,destination_fc&shipment_id=eq.' + sid),
    supabaseGetAll(env, 'amz_inbound_shipment_items?select=seller_sku,quantity_shipped&shipment_id=eq.' + sid),
    supabaseRpcJson(env, 'stock_alert_inventory'),
    supabaseGetAll(env, 'uc_bundle_composition?select=parent_sku,child_sku,quantity_per_unit')
  ]);
  const ship = shipRows[0];
  if (!ship) throw new Error('Shipment ' + shipmentId + ' not found in the Amazon mirror');
  const sellerSkus = [...new Set(lines.map(l => l.seller_sku).filter(Boolean))];
  const mapRows = sellerSkus.length
    ? await supabaseGetAll(env, 'rpc/amz_uc_sku_map?select=seller_sku,uniware_sku&seller_sku=in.(' +
        sellerSkus.map(s => '"' + encodeURIComponent(s.replace(/"/g, '\\"')) + '"').join(',') + ')')
    : [];
  const ucOf = new Map(mapRows.map(m => [m.seller_sku, m.uniware_sku]));
  (await fbaSkuSwaps(env.DB, shipmentId)).forEach(w => ucOf.set(w.seller_sku, w.uc_sku));  // per-shipment swaps win
  const stockOf = new Map(((invData && invData.rows) || []).map(r => [r.skuCode, r]));
  const bundleOf = new Map();
  bundleRows.forEach(b => {
    if (!bundleOf.has(b.parent_sku)) bundleOf.set(b.parent_sku, []);
    bundleOf.get(b.parent_sku).push({ sku: b.child_sku, qty: Number(b.quantity_per_unit) || 1 });
  });
  const reserved = await fbaGpRecentReserved(env.DB, shipmentId);

  const need = new Map();   // UC simple SKU -> { qty, from: [Amazon SKUs] }
  const hold = [];          // { amazon_sku, sku, qty, reason }
  const blockers = [];      // SKUs with G4 stock but no Qty/Box in UC — must be fixed first
  lines.forEach(l => {
    const qty = Number(l.quantity_shipped) || 0;
    if (!qty) return;
    const uc = ucOf.get(l.seller_sku) || '';
    if (!uc) return hold.push({ amazon_sku: l.seller_sku, sku: '', qty, reason: 'Not mapped to a UC SKU' });
    if (/^(block|unlinked)/i.test(uc)) return hold.push({ amazon_sku: l.seller_sku, sku: uc, qty, reason: 'Linked to placeholder ' + uc + ' in UC' });
    const parts = bundleOf.get(uc) ? bundleOf.get(uc).map(k => ({ sku: k.sku, qty: qty * k.qty })) : [{ sku: uc, qty }];
    parts.forEach(p => {
      const n = need.get(p.sku) || { qty: 0, from: [] };
      n.qty += p.qty;
      if (!n.from.includes(l.seller_sku)) n.from.push(l.seller_sku + (bundleOf.get(uc) ? ' (bundle ' + uc + ')' : ''));
      need.set(p.sku, n);
    });
  });

  const plan = [];          // one row per UC simple SKU
  need.forEach((n, sku) => {
    const st = stockOf.get(sku);
    const from = n.from.join(', ');
    if (!st) return hold.push({ amazon_sku: from, sku, qty: n.qty, reason: 'SKU not found in UC' });
    if (st.enabled === false) return hold.push({ amazon_sku: from, sku, qty: n.qty, reason: 'SKU disabled in UC' });
    const ppc = /^\d+$/.test(String(st.piecesPerCarton || '')) ? Number(st.piecesPerCarton) : 0;
    const g4Free = (Number(st.G4_stock) || 0) - (reserved.G4[sku] || 0);
    const e3Free = (Number(st.E3_stock) || 0) - (reserved.E3[sku] || 0);
    // No Qty/Box in UC:
    //   • G4 has stock → BLOCK: add Qty/Box in UC first (else we'd skip usable cartons)
    //   • G4 has none  → go straight to E3 for loose pieces (rest on Hold)
    if (!ppc && g4Free > 0) return blockers.push({ sku, from, need: n.qty, g4_free: g4Free, e3_free: e3Free });
    const sp = ppc ? fbaGpSplit(n.qty, ppc, g4Free, e3Free)
                   : { cartons: 0, g4: 0, e3: Math.min(n.qty, Math.max(e3Free, 0)), hold: n.qty - Math.min(n.qty, Math.max(e3Free, 0)) };
    plan.push({ sku, from, need: n.qty, ppc: ppc || null, g4_free: g4Free, e3_free: e3Free, cartons: sp.cartons, g4: sp.g4, e3: sp.e3, hold: sp.hold });
    if (sp.hold) hold.push({ amazon_sku: from, sku, qty: sp.hold,
      reason: 'E3 short (free ' + Math.max(e3Free, 0) + ')' + (ppc ? '' : ' · no Qty/Box in UC, so G4 not used') });
  });
  plan.sort((a, b) => a.sku.localeCompare(b.sku));

  const sum = k => plan.reduce((t, p) => t + p[k], 0);
  return {
    shipment: { id: ship.shipment_id, name: ship.shipment_name, status: ship.shipment_status, fc: ship.destination_fc },
    plan, hold, blockers,
    totals: { need: sum('need') + hold.filter(h => !plan.some(p => p.sku === h.sku)).reduce((t, h) => t + h.qty, 0),
              g4: sum('g4'), e3: sum('e3'), hold: hold.reduce((t, h) => t + h.qty, 0) },
    // Compared on Create so the push matches exactly what was reviewed.
    signature: plan.map(p => p.sku + ':' + p.g4 + ':' + p.e3).join('|')
  };
}

// One gatepass push through SK's UC API (team.tomahawk.tools/uc/g4-gatepasses/push,
// same contract as g4gpPush, plus facility for E3). SK's side (12 Nov 2026):
//   • checks live stock first — short/unknown item → ok:false, nothing created
//   • same externalRef twice → returns the existing gatepass, no duplicate
//   • rare UC refusal part-way → ok:false, gatepass half-filled in UC; sending
//     the same externalRef again adds only the missing items.
// Returns { code } on success; throws with .halfFilled = true when SK's
// reply shows a gatepass exists in UC (so we keep the plan and retry).
async function fbaGpPushOne(env, facKey, shipmentId, items) {
  let res;
  try {
    res = await fetch(skPushUrl(env), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer ' + env.SK_UC_API_KEY },
    body: JSON.stringify({
      facility: FBA_GP_FACILITY[facKey], type: 'NON_RETURNABLE', toPartyCode: 'Amazon-FBA',
      reference: shipmentId, purpose: shipmentId, externalRef: 'FBA-' + shipmentId + '-' + facKey,
      items: items.map(i => ({ skuCode: i.sku, quantity: i.qty, inventoryType: 'GOOD_INVENTORY', unitPrice: 100 }))
    })
    });
  } catch (e) {
    // Request may have reached SK/UC before the connection dropped → outcome unknown.
    const err = new Error(facKey + ': could not reach SK\'s API (' + e.message + ') — check UC before retrying');
    err.uncertain = true;
    throw err;
  }
  const data = await res.json().catch(() => ({}));
  const code = data && (data.gatepassCode || data.gatePassCode || data.code);
  if (res.ok && data.ok !== false && code) return String(code);
  const msg = String((data && (data.error || data.message)) || ('HTTP ' + res.status));
  const err = new Error(facKey + ': ' + msg + (code ? ' (gatepass ' + code + ' is half-filled in UC)' : ''));
  err.halfFilled = !!code;
  // Timeout / 5xx: UC may have created the gatepass without SK seeing the reply.
  // Treat as "maybe exists" so the retry reuses the same plan + externalRef (SK dedupes on it).
  err.uncertain = !code && (/timeout|timed out/i.test(msg) || res.status >= 500);
  throw err;
}

async function handleFbaGatepass(act, body, url, env, user) {
  if (act !== 'fbaGpPlan' && act !== 'fbaGpCreate') return null;
  await ensureFbaGpTable(env.DB);
  const pushReady = !!(skPushUrl(env) && env.SK_UC_API_KEY);
  const shipmentId = String((body && body.shipment_id) || url.searchParams.get('shipment_id') || '').trim().toUpperCase();
  if (!/^FBA[0-9A-Z]{9}$/.test(shipmentId)) return json({ ok: false, error: 'Valid FBA shipment_id required' }, 400);

  // A 'pushing' lock older than 5 min means the Worker died mid-push → retryable.
  await env.DB.prepare(`UPDATE fba_gp_push SET status='partial', last_error=COALESCE(last_error,'Push interrupted — press Retry')
    WHERE shipment_id=? AND status='pushing' AND updated_at < datetime('now','-5 minutes')`).bind(shipmentId).run();
  const existing = await env.DB.prepare('SELECT * FROM fba_gp_push WHERE shipment_id = ?').bind(shipmentId).first();
  // Gatepasses already in UC for this shipment (made by hand or by us).
  const ucGps = (await ucGatepassesLive(env, 'Amazon-FBA'))
    .filter(g => fbaIdsInText(g.reference).includes(shipmentId))
    .map(g => ({ code: g.gatepass_code, facility: g.facility, status: g.status, qty: g.quantity }));

  if (act === 'fbaGpPlan') {
    try {
      const p = await fbaGpBuildPlan(env, shipmentId);
      return json(Object.assign({ ok: true, pushReady, existing: existing || null, ucGatepasses: ucGps }, p));
    } catch (e) { return json({ ok: false, error: e.message }, 502); }
  }

  // ── fbaGpCreate ──
  if (!pushReady) return json({ ok: false, notConfigured: true,
    error: 'UC push not set up yet — waiting for SK\'s API (Worker secrets SK_UC_API_URL / SK_UC_API_KEY). Use the UC CSV download for now.' });
  if (existing && existing.status === 'done') return json({ ok: false, error: 'Gatepasses already created: ' + [existing.g4_code, existing.e3_code].filter(Boolean).join(', ') });
  if (existing && existing.status === 'pushing') return json({ ok: false, error: 'A push for this shipment is already in progress' });
  // Hand-made gatepasses in UC block a fresh push (a retry of our own partial push is fine).
  // On a retry of our own partial push, gatepasses with this shipment ID are
  // ours (possibly half-filled) — SK's externalRef dedupe handles them.
  const foreign = existing && existing.status === 'partial' ? [] : ucGps;
  if (foreign.length) return json({ ok: false, error: 'UC already has gatepass(es) for this shipment: ' + foreign.map(g => g.code).join(', ') });

  let p;
  try { p = await fbaGpBuildPlan(env, shipmentId); }
  catch (e) { return json({ ok: false, error: e.message }, 502); }
  if (!existing && p.blockers.length) {
    return json({ ok: false, error: 'Add Qty/Box (Pieces Per Carton) in UC first for: ' + p.blockers.map(b => b.sku).join(', ') });
  }
  if (!existing && body && body.signature !== undefined && body.signature !== p.signature) {
    return json(Object.assign({ ok: false, changed: true, error: 'Stock changed since you reviewed — check the new split and approve again.' }, p));
  }
  // On a retry, reuse the plan that was approved the first time.
  let plan = p.plan, hold = p.hold;
  if (existing && existing.status === 'partial') {
    try { plan = JSON.parse(existing.plan_json || '[]'); hold = JSON.parse(existing.hold_json || '[]'); } catch (e) {}
  }
  const g4Items = plan.filter(x => x.g4 > 0).map(x => ({ sku: x.sku, qty: x.g4 }));
  const e3Items = plan.filter(x => x.e3 > 0).map(x => ({ sku: x.sku, qty: x.e3 }));
  if (!g4Items.length && !e3Items.length) return json({ ok: false, error: 'Nothing to put on a gatepass — every line is on Hold.' });

  // Lock (a double click must not create two UC gatepasses).
  const who = (user && (user.display_name || user.username)) || 'unknown';
  if (existing) {
    const lock = await env.DB.prepare(`UPDATE fba_gp_push SET status='pushing', updated_at=datetime('now') WHERE shipment_id=? AND status='partial'`).bind(shipmentId).run();
    if (!lock.meta || !lock.meta.changes) return json({ ok: false, error: 'A push for this shipment is already in progress' });
  } else {
    try {
      await env.DB.prepare(`INSERT INTO fba_gp_push (shipment_id, status, plan_json, hold_json, created_by) VALUES (?, 'pushing', ?, ?, ?)`)
        .bind(shipmentId, JSON.stringify(plan), JSON.stringify(hold), who).run();
    } catch (e) { return json({ ok: false, error: 'A push for this shipment is already in progress' }); }
  }

  let g4Code = existing && existing.g4_code, e3Code = existing && existing.e3_code;
  const errors = [];
  let halfFilled = false, uncertain = false;
  if (g4Items.length && !g4Code) { try { g4Code = await fbaGpPushOne(env, 'G4', shipmentId, g4Items); } catch (e) { errors.push(e.message); halfFilled = halfFilled || e.halfFilled; uncertain = uncertain || !!e.uncertain; } }
  if (e3Items.length && !e3Code) { try { e3Code = await fbaGpPushOne(env, 'E3', shipmentId, e3Items); } catch (e) { errors.push(e.message); halfFilled = halfFilled || e.halfFilled; uncertain = uncertain || !!e.uncertain; } }
  const done = Boolean((!g4Items.length || g4Code) && (!e3Items.length || e3Code));
  const status = done ? 'done' : 'partial';
  // Nothing exists in UC at all (SK echoes the code of any half-filled one) → forget the
  // attempt so the next try rebuilds the split from fresh stock.
  // A timeout keeps the record (status 'partial') so a retry reuses the approved plan and
  // the same externalRef — SK returns the existing gatepass instead of making a second one.
  if (!done && !g4Code && !e3Code && !halfFilled && !uncertain) {
    // Nothing created at all — drop the record so the shipment goes back to "no gatepass".
    await env.DB.prepare('DELETE FROM fba_gp_push WHERE shipment_id = ?').bind(shipmentId).run();
    return json({ ok: false, error: 'UC push failed: ' + errors.join(' · ') });
  }
  await env.DB.prepare(`UPDATE fba_gp_push SET status=?, g4_code=?, e3_code=?, last_error=?, updated_at=datetime('now') WHERE shipment_id=?`)
    .bind(status, g4Code || null, e3Code || null, errors.length ? errors.join(' · ').slice(0, 500) : null, shipmentId).run();
  return json({ ok: done, partial: !done, g4Code: g4Code || null, e3Code: e3Code || null, hold,
    error: done ? null : (uncertain && !halfFilled
      ? 'UC did not reply in time — ' + errors.join(' · ') + '. Check UC for this shipment, then press Create again (it will not make a duplicate).'
      : 'Only part was created — ' + errors.join(' · ') + '. Press Create again to retry the rest.') });
}

// Bundle (parent) SKU codes from uc_bundle_composition.
async function ucBundleParentSkus(env) {
  if (!env.SUPABASE_URL || !env.SUPABASE_SECRET_KEY) throw new Error('Supabase not configured on Worker');
  const base = env.SUPABASE_URL.replace(/\/$/, '') + '/rest/v1/uc_bundle_composition?select=parent_sku';
  const set = new Set();
  for (let from = 0; ; from += 1000) {
    const r = await fetch(base + '&limit=1000&offset=' + from, { headers: supabaseHeaders(env) });
    if (!r.ok) throw new Error('Supabase uc_bundle_composition ' + r.status);
    const rows = await r.json();
    rows.forEach(x => { if (x.parent_sku) set.add(x.parent_sku); });
    if (rows.length < 1000) break;
  }
  return [...set].sort();
}

// ── OPS CHATBOT data — read LIVE from the Supabase API mirror on every
// question (no Google Sheet / Apps Script, no cache). SK's sync refreshes
// the mirror from Unicommerce every ~15 min. ──
// Stock: stock_alert_inventory() — the same function Stock Alert uses —
// rows { skuCode, name, E3_stock, G4_stock, … } for every UC item type.
async function chatInventoryLive(env) {
  if (!env.SUPABASE_URL || !env.SUPABASE_SECRET_KEY) throw new Error('Supabase not configured on Worker');
  const r = await fetch(env.SUPABASE_URL.replace(/\/$/, '') + '/rest/v1/rpc/stock_alert_inventory', {
    method: 'POST', headers: supabaseHeaders(env), body: '{}'
  });
  if (!r.ok) throw new Error('Supabase stock_alert_inventory ' + r.status);
  const data = await r.json();
  return { rows: (data && data.rows) || [], syncedAt: (data && data.syncedAt) || null };
}
// Gate-pass reserved: qty per SKU on UC gate passes not yet CLOSED (CREATED /
// RETURN_AWAITED) — stock committed out but not shipped.
async function chatGatepassPendingLive(env) {
  const base = env.SUPABASE_URL.replace(/\/$/, '') + '/rest/v1/uc_gatepass?select=sku,quantity&status=not.in.(CLOSED,CANCELLED)';
  const pending = {};
  const PAGE = 1000;
  for (let from = 0; ; from += PAGE) {
    const r = await fetch(base + '&limit=' + PAGE + '&offset=' + from, { headers: supabaseHeaders(env) });
    if (!r.ok) throw new Error('Supabase uc_gatepass ' + r.status);
    const rows = await r.json();
    rows.forEach(g => { if (g.sku) pending[g.sku] = (pending[g.sku] || 0) + (Number(g.quantity) || 0); });
    if (rows.length < PAGE) break;
  }
  return pending;
}

// ── Loose SKU matcher for the chatbot — exact code match first, then
// "contains" on code or product name. Not real NLU, just enough for
// "stock for TCD-20A" / "TCD-20A stock" / partial product names to work. ──
function findSkuMatches(query, invRows) {
  const q = String(query || '').toLowerCase().trim();
  if (!q) return [];
  const exact = invRows.filter(r => String(r.skuCode || '').toLowerCase() === q);
  if (exact.length) return exact;
  return invRows.filter(r =>
    String(r.skuCode || '').toLowerCase().includes(q) ||
    String(r.name || '').toLowerCase().includes(q)
  ).slice(0, 8);
}

// ── Enabled UC SKUs — LIVE from the Supabase API mirror ──
// Source: uc_item_types (SK's sync writes it from UC every ~15 min). This
// replaced the old UC_ItemMaster Google Sheet read (Oct 2026) — no sheet
// is involved any more. Returns:
//   { skus:[...], piecesPerCarton:{sku:n}, categories:{sku:cat}, syncedAt }
// Edge-cached 10 min; fresh=true skips the cache (hub "Refresh SKU List").
// Every real Supabase read is also written to D1 uc_sku_cache, so if
// Supabase is ever down, ucsku_getList can still serve the last good list.
const UC_SKUS_CACHE_KEY = 'https://cache.internal/uc-enabled-skus-v1';
async function ucEnabledSkusLive(env, fresh) {
  if (!env.SUPABASE_URL || !env.SUPABASE_SECRET_KEY) throw new Error('Supabase not configured on Worker');
  const cache = caches.default;
  const key = new Request(UC_SKUS_CACHE_KEY);
  if (!fresh) { const hit = await cache.match(key); if (hit) return hit.json(); }

  // Page through until an empty page — Supabase caps rows per request.
  const base = env.SUPABASE_URL.replace(/\/$/, '') + '/rest/v1/uc_item_types'
    + '?select=sku,category_code,synced_at,cf:raw->customFieldValues&enabled=is.true&order=sku.asc';
  const PAGE = 500, rows = [];
  for (let from = 0; from < 20000; from += PAGE) {
    const r = await fetch(base + '&limit=' + PAGE + '&offset=' + from, { headers: supabaseHeaders(env) });
    if (!r.ok) throw new Error('Supabase uc_item_types read failed: HTTP ' + r.status);
    const page = await r.json();
    if (!page.length) break;
    rows.push(...page);
  }

  const seen = new Set(), skus = [], piecesPerCarton = {}, categories = {};
  let syncedAt = null;
  rows.forEach(function (r) {
    const sku = String(r.sku || '').trim();
    if (!sku || seen.has(sku)) return;
    seen.add(sku); skus.push(sku);
    if (r.category_code && r.category_code !== 'Default') categories[sku] = r.category_code;
    // "Pieces Per Carton" is a UC custom field — sparse, only set for some SKUs
    const f = Array.isArray(r.cf) ? r.cf.find(x => x && x.fieldName === 'PiecesPerCarton') : null;
    const v = f && f.fieldValue != null ? String(f.fieldValue).trim() : '';
    if (/^\d+$/.test(v) && +v > 0) piecesPerCarton[sku] = parseInt(v, 10);
    if (r.synced_at && (!syncedAt || r.synced_at > syncedAt)) syncedAt = r.synced_at;
  });
  if (!skus.length) throw new Error('Supabase uc_item_types returned 0 enabled SKUs');

  const out = { skus, piecesPerCarton, categories, syncedAt };
  await cache.put(key, new Response(JSON.stringify(out), { headers: { 'Content-Type': 'application/json', 'Cache-Control': 'public, max-age=600' } }));
  // Fallback copy in D1 — best effort, never blocks the live answer.
  try { await saveUcSkuSnapshot(env.DB, skus, piecesPerCarton); } catch (e) { console.warn('uc_sku_cache write failed:', e.message); }
  return out;
}

// Saves the enabled-SKU list (+ carton sizes) to D1 uc_sku_cache — the
// fallback ucsku_getList serves when Supabase can't be reached.
async function saveUcSkuSnapshot(DB, skus, piecesPerCarton) {
  await ensureUcSkuCacheTable(DB);
  await DB.prepare(`
    INSERT INTO uc_sku_cache (key, value, updated_at) VALUES ('enabled_skus', ?, datetime('now'))
    ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
  `).bind(JSON.stringify(skus)).run();
  await DB.prepare(`
    INSERT INTO uc_sku_cache (key, value, updated_at) VALUES ('pieces_per_carton', ?, datetime('now'))
    ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
  `).bind(JSON.stringify(piecesPerCarton || {})).run();
}

// ── Returns Verifier: LIVE enabled SIMPLE UC SKUs ──
// Enabled SKUs from Supabase (ucEnabledSkusLive above) minus bundles
// (Supabase uc_bundle_composition parent SKUs) and Block-*/Unlinked-*/
// Bundle-* placeholders. Edge-cached 10 min. Throws if Supabase can't be read.
async function rsvLiveSimpleSkus(env) {
  const cache = caches.default;
  const key = new Request('https://cache.internal/rsv-live-simple-skus-v3');
  const hit = await cache.match(key);
  if (hit) return hit.json();
  const live = await ucEnabledSkusLive(env);
  let bundles = new Set();
  try {
    const base = env.SUPABASE_URL.replace(/\/$/, '') + '/rest/v1/uc_bundle_composition?select=parent_sku';
    for (let from = 0; from < 20000; from += 500) {
      const r = await fetch(base + '&limit=500&offset=' + from, { headers: supabaseHeaders(env) });
      if (!r.ok) throw new Error('HTTP ' + r.status);
      const page = await r.json();
      if (!page.length) break;
      page.forEach(b => { if (b.parent_sku) bundles.add(String(b.parent_sku).trim()); });
    }
  } catch (e) { bundles = new Set(); /* fall back to naming rule below */ }
  const useNamingRule = bundles.size === 0;
  const skus = live.skus.filter(function (sku) {
    if (/^(block|unlinked|bundle)-/i.test(sku)) return false;
    if (bundles.has(sku)) return false;
    if (useNamingRule && sku.indexOf('_') !== -1 && !/_Bare-Tool$/i.test(sku)) return false;
    return true;
  });
  if (!skus.length) throw new Error('No enabled simple SKUs found in Supabase');
  // SKUs E3 holds an inventory record for (30-Nov-2026). A return can only be received
  // into E3 against one of these — UC rejects the rest ("no inventory record in facility
  // industrialtoolsandhardware"). null = couldn't read it; the page then skips the check.
  let e3Skus = null;
  try {
    const base = env.SUPABASE_URL.replace(/\/$/, '') + '/rest/v1/uc_inventory_current?select=sku&facility=eq.E3';
    const set = new Set();
    for (let from = 0; from < 20000; from += 1000) {
      const r = await fetch(base + '&limit=1000&offset=' + from, { headers: supabaseHeaders(env) });
      if (!r.ok) throw new Error('HTTP ' + r.status);
      const page = await r.json();
      page.forEach(x => { if (x.sku) set.add(String(x.sku).trim()); });
      if (page.length < 1000) break;
    }
    if (set.size) e3Skus = [...set];
  } catch (e) { e3Skus = null; }
  const out = { skus, e3Skus, bundleSource: useNamingRule ? 'naming-rule' : 'uc_bundle_composition', fetchedAt: new Date().toISOString() };
  await cache.put(key, new Response(JSON.stringify(out), { headers: { 'Content-Type': 'application/json', 'Cache-Control': 'public, max-age=600' } }));
  return out;
}

// ── CSV row parser (handles quoted fields with commas inside) ──
function parseCSVRow(row) {
  if (!row || !row.trim()) return null;
  const result = [];
  let current = '';
  let inQuotes = false;
  for (let i = 0; i < row.length; i++) {
    const ch = row[i];
    if (ch === '"') {
      if (inQuotes && row[i + 1] === '"') { current += '"'; i++; }
      else inQuotes = !inQuotes;
    } else if (ch === ',' && !inQuotes) {
      result.push(current); current = '';
    } else {
      current += ch;
    }
  }
  result.push(current);
  return result;
}

// ══════════════════════════════════════════════════════════════════
// AUTH — Portal-wide login, sessions, and role-based permissions
// ══════════════════════════════════════════════════════════════════
//
// Roles, in increasing order of access — each includes everything the
// one before it can do, plus more:
//   picker_packer  →  Scanner App only (phone scanning)
//   viewer         →  picker_packer's access, PLUS read-only view of
//                      Returns Manager, Stock Alert, Stock-Taking,
//                      Scanner Dashboard, and Marketplace-Shipments
//                      (Flipkart/Blinkit label + ledger tools). NOT
//                      Inward Label Generator — viewer has no access
//                      there at all, not even read.
//   manager        →  viewer's access, PLUS full edit/write on every
//                      app above, PLUS Inward Label Generator entirely,
//                      PLUS Scanner Dashboard's session lifecycle and
//                      team-roster management.
//   admin          →  everything, PLUS portal user management and the
//                      handful of "wipe everything" dev/temp actions.
//
// Every action maps to exactly one tier below. Unmapped actions fall
// back to 'manager_up' (fail-closed — safer to accidentally block a
// viewer on something new than to accidentally expose it).
//
//   'public'      — no session needed
//   'viewer_read' — admin, manager, or viewer
//   'manager_up'  — admin or manager only
//   'scanner_app' — admin, manager, or picker_packer (phone scanning)
//   'admin_only'  — admin only, ALWAYS enforced regardless of the
//                    soft-launch flag below
//
// SOFT-LAUNCH FLAG (tm_settings.enforce_auth):
//   None of the app frontends send a session token yet except the hub
//   and Scanner Dashboard, so 'viewer_read'/'manager_up'/'scanner_app'
//   tiers only actually block anyone once an admin flips
//   tm_settings.enforce_auth to '1' (via adminSetEnforcement) — which
//   should happen only after every app below has been updated to send
//   the X-Tomahawk-Session header. admin_only is exempt from this flag
//   and is always gated.
// ══════════════════════════════════════════════════════════════════

const ACTION_TIERS = {
  // — Public: no session needed —
  ping: 'public', login: 'public', logout: 'public', authStatus: 'public',
  isOpen: 'public', // WhatsApp bot (Zoho GC webhook) — is customer care open right now? No data, just true/false
  scannerLogin: 'public', // legacy phone-app login, not yet migrated to portal auth
  scannerListPickers: 'public', // phone app's name-picker list — read-only, usernames only
  scannerPickSession: 'public', // phone app "tap your name" login — locked to picker_packer role only, see handler
  validateSession: 'viewer_read', // any authenticated role may confirm their own session
  warrantyLookup: 'public', // public Warranty Check page — non-personal order facts only, rate-limited
  warrantyClaimSubmit: 'public', // public warranty claim form — rate-limited, emails support
  requestTrack: 'public', // public 'track your request' page — request ID/order ID + mobile, steps only, rate-limited
  orderTrack: 'public', // public 'Track my order' (Shopify) — order no. + mobile, status/items/courier only, rate-limited
  drnLookup: 'public', // public 'Report a delivery issue' (DRN) — order no. + mobile/email must match, item list only, rate-limited
  walimaSave: 'public', walimaList: 'public', walimaDelete: 'public', // Test/walima invitation guest list — own password check inside handler (18-Nov-2026)
  ccDrnToWrn: 'manager_up', // Customer Care: delivery issue → warranty request
  otpSend: 'public', otpVerify: 'public', custSession: 'public', custLogout: 'public', custOrders: 'public', // website customer login (19-Nov-2026) — own OTP/session checks + rate limits inside handleCustomerLogin
  orderCancel: 'public', // public 'Cancel order' on Track Order — order no. + mobile/email must match, only before courier pickup, rate-limited
  invoiceUploadInfo: 'public', invoiceUploadSubmit: 'public', // customer re-uploads the invoice — single-use link token, rate-limited
  ccAnalyticsData: 'viewer_read',  // Customer Care Analysis page (04-Nov-2026)
  shopShipList: 'viewer_read', shopShipRefresh: 'manager_up', shopShipReceived: 'manager_up', // Customer Care → Shopify Orders (16-Nov-2026)
  ccCloseRequest: 'manager_up',   // Customer Care: close a request with a reason (+ WhatsApp request_closed)
  ccMediaRequest: 'manager_up',   // Customer Care: ask for photos / video again (WhatsApp + upload link)
  ccInvoiceRequest: 'manager_up', // Customer Care: ask the customer to upload the invoice again (makes the link)
  ccClaimsList: 'viewer_read', ccClaimGet: 'viewer_read', ccClaimFiles: 'viewer_read', // Customer Care: New requests
  ccClaimAction: 'manager_up',
  ccPaymentInfo: 'manager_up', ccPaymentCreate: 'manager_up', ccPaymentVoid: 'manager_up', ccPaymentGet: 'viewer_read', ccPaymentFinal: 'manager_up', ccPaymentSkipRepair: 'manager_up', ccPaymentWaive: 'manager_up',
  ccVersion: 'viewer_read', // Customer Care Dashboard: tiny "anything changed?" check (every 15 s) // Repair payments (Zoho Books)
  ccLogisticsQuote: 'manager_up', // Out-of-warranty pickup + delivery quote (Delhivery + Ekart rates, Amazon dimensions)
  // Shikhar's Care Desk server — checked by the X-Care-Key header (env.CARE_KEY) inside the handler
  externalPickupRecord: 'public', warrantyRegistrations: 'public',
  warrantyRegister: 'public', // public product-registration form (tomahawk.tools) — rate-limited

  // — Admin only: portal user management + "wipe everything" dev actions —
  adminListUsers: 'admin_only', adminCreateUser: 'admin_only', adminUpdateUser: 'admin_only',
  adminResetPassword: 'admin_only', adminDeleteUser: 'admin_only', adminSetEnforcement: 'admin_only',
  wipeAllReturns: 'admin_only', blinkitDeleteAllInvoices: 'admin_only',
  fkLedgerDeleteAll: 'admin_only', resetBoxCounters: 'admin_only', sm_migrateLegacy: 'admin_only',
  blinkitWipeRoLog: 'admin_only',

  // — Returns Manager: viewer can view, strictly no edits or logs —
  load: 'viewer_read',
  saveReturn: 'manager_up', saveReturns: 'manager_up', saveFba: 'manager_up',
  setMeta: 'manager_up', setMetaBatch: 'manager_up', saveAll: 'manager_up',

  // — Stock Alert: viewer can view, no edits —
  sa_getQtyOverrides: 'viewer_read', sa_getArchivedSkus: 'viewer_read',
  sa_getRecQtyOverrides: 'viewer_read', sa_getSettings: 'viewer_read',
  sa_getG4BoxCounts: 'viewer_read',
  sa_loadAll: 'viewer_read',
  // G4 Stock — own gatepass module (Nov 2026)
  g4gpLoad: 'viewer_read', g4gpGet: 'viewer_read', g4gpUcRecent: 'viewer_read', g4gpUcGet: 'viewer_read', g4gpUcLive: 'viewer_read',
  g4gpSave: 'manager_up', g4gpDiscard: 'manager_up', g4gpPush: 'manager_up',
  g4gpLinkList: 'viewer_read', g4gpLinkSave: 'manager_up',
  sa_saveQtyOverride: 'manager_up', sa_deleteQtyOverride: 'manager_up',
  sa_bulkImportQtyOverrides: 'manager_up', sa_archiveSku: 'manager_up',
  sa_unarchiveSku: 'manager_up', sa_saveRecQtyOverride: 'manager_up',
  sa_deleteRecQtyOverride: 'manager_up', sa_saveSettings: 'manager_up',
  sa_saveG4BoxCount: 'manager_up',

  // — Stock-Taking: not one of the 6 named apps, defaulted to match Stock Alert —
  loadStock: 'viewer_read',
  saveBox: 'manager_up', deleteBox: 'manager_up', deleteSKU: 'manager_up',
  saveLoose: 'manager_up', deleteLoose: 'manager_up',
  saveUCDisable: 'manager_up', deleteUCDisable: 'manager_up',
  saveStockSettings: 'manager_up', saveBinAllotment: 'manager_up', deleteBinAllotment: 'manager_up',

  // — Marketplace-Shipments / "Label Generator" (Flipkart labels, Blinkit,
  //   Flipkart ledger): viewer can view across all of it, no edits anywhere —
  gsheetLookup: 'viewer_read', loadLibrary: 'viewer_read',
  saveLibModel: 'manager_up', deleteLibModel: 'manager_up',
  blinkitGetInvSeq: 'viewer_read', blinkitCheckInv: 'viewer_read', blinkitListInv: 'viewer_read',
  blinkitGetInvHtml: 'viewer_read', blinkitGetInvItems: 'viewer_read', blinkitGetCnSeq: 'viewer_read',
  blinkitListCN: 'viewer_read', blinkitGetCnHtml: 'viewer_read', blinkitCheckCN: 'viewer_read',
  blinkitListDN: 'viewer_read', blinkitCheckDN: 'viewer_read',
  bk_libLoad: 'viewer_read',
  blinkitSaveInv: 'manager_up', blinkitSaveReceivedQty: 'manager_up',
  blinkitSaveCreditNote: 'manager_up', blinkitSaveStatusNote: 'manager_up', blinkitSaveDN: 'manager_up', blinkitDeleteCreditNote: 'manager_up',
  bk_libSave: 'manager_up', blinkitDeleteInvoiceByRO: 'manager_up',
  fkLedgerLoad: 'viewer_read', fkWarehouseMapLoad: 'viewer_read', fkLibLoad: 'viewer_read',
  fkLedgerSave: 'manager_up', fkLibSave: 'manager_up',
  fkWarehouseMapSave: 'manager_up', fkWarehouseMapDelete: 'manager_up',

  // — Amazon Label Generator: started as a copy of the Flipkart Label
  //   Generator's UI template, but reads/writes its OWN D1 tables
  //   (az_ledger / az_meta), never fk_ledger/fk_meta — otherwise both
  //   apps would silently share (and corrupt) the same live data. —
  azLedgerLoad: 'viewer_read', azLibLoad: 'viewer_read',
  azLedgerSave: 'manager_up', azLibSave: 'manager_up',
  azWarehouseMapSave: 'manager_up', azWarehouseMapDelete: 'manager_up',
  azLedgerDeleteAll: 'admin_only',

  // — Blinkit RO email watcher (Gmail integration) — logging is read-only
  //   in effect, but touches D1 + calls Gmail, so gate it manager_up like
  //   every other Blinkit write. List is viewer_read to match the rest
  //   of Marketplace-Shipments' read tier. —
  blinkitCheckRoEmails: 'manager_up', blinkitListRoLog: 'viewer_read',
  blinkitGetGatepass: 'viewer_read',
  blinkitGetRoAttachment: 'manager_up', blinkitSaveRoItems: 'manager_up', blinkitDeleteRoLog: 'manager_up',
  blinkitSetRoStatus: 'manager_up',
  blinkitBulkSetAppointments: 'manager_up',

  // — Instamart (Marketplace-Shipments/Instamart/) — PO upload-based, own
  //   instamart_* tables. Same tiers as Blinkit: viewer reads, manager edits. —
  imLoadAll: 'viewer_read', imGetInvSeq: 'viewer_read', imGetInvHtml: 'viewer_read',
  imGetCnHtml: 'viewer_read', imLibLoad: 'viewer_read', imGetGatepass: 'viewer_read',
  imSavePO: 'manager_up', imUpdatePO: 'manager_up', imDeletePO: 'manager_up',
  imSaveInv: 'manager_up', imSaveCN: 'manager_up', imLibSave: 'manager_up',

  // — Amazon FC Appointment Confirmation email watcher (Gmail
  //   integration) — same mailbox/creds as Blinkit's watcher, filtered
  //   to the "Amazon" Gmail label instead. Same manager_up/viewer_read
  //   split as blinkitCheckRoEmails/blinkitListRoLog above. —
  amazonCheckFcEmails: 'manager_up', amazonListFcLog: 'viewer_read',
  amazonSetFcStatus: 'manager_up', amazonDeleteFcLog: 'manager_up',

  // — amazon_shipments: one row per FBA shipment ID (exploded out of
  //   amazon_fc_log.shipment_ids, which can list several per appointment).
  //   Rebuilt from amazon_fc_log on every checkNewAmazonFcEmails run —
  //   see the note above ensureAmazonShipmentsTable in worker.js.
  amazonListShipments: 'viewer_read',
  // — Amazon shipment line-item detail (Product/ASIN/Total/Barcode per
  //   shipment), persisted once from BOM7 — powers the FC Appointments
  //   tab's row-click detail view.
  amazonListShipmentItems: 'viewer_read',
  // — Amazon gatepass lookup (Gatepass column, matches UC_Gatepass
  //   reference to a shipment ID) — same viewer_read tier as the
  //   Blinkit/Flipkart gatepass proxies.
  amazonGetGatepass: 'viewer_read',
  // — FBA Tracker tab: every FBA inbound shipment straight from Amazon's
  //   API (Supabase mirror), with UC SKU, stock, gatepass + appointment
  //   joined in. Read-only for the user; also refreshes the D1 history
  //   copy (fba_tracker) as a side effect.
  fbaTrackerList: 'viewer_read',
  // — Listing Control (/Listing-Control/) — VLDD tracker (30-Nov-2026) —
  lcVlddLoad: 'viewer_read', lcVlddTag: 'manager_up', lcVlddGpMark: 'manager_up', lcVlddGpCreate: 'manager_up',
  // Linkings review (01-Dec-2026): Amazon XDQP seller SKU ↔ UC SKU, battery check + confirm
  lcLinkLoad: 'viewer_read', lcLinkConfirm: 'manager_up',
  fbaSkuSwap: 'admin_only',
  fbaGpLink: 'admin_only', fbaGpUnlink: 'admin_only', fbaGpManualReset: 'admin_only', fbaSettingsLog: 'admin_only', // ⚙ Settings // per-shipment UC SKU swap for one Amazon SKU line
  fbaSetCancelled: 'admin_only', // admin marks an FBA shipment cancelled (or undo)
  fbaGpConfirm: 'manager_up', // confirm UC gatepasses are right despite a qty/SKU mismatch
  // — FBA Tracker auto gatepass: plan = read-only preview of the G4/E3/Hold
  //   split; create = pushes the gatepasses into UC via SK's API.
  fbaGpPlan: 'viewer_read',
  fbaGpCreate: 'manager_up',

  // — Flipkart "Successfully Received" email watcher (Gmail integration):
  //   auto-fills fk_ledger.received_qty by matching Consignment No. Same
  //   manager_up gating as the Blinkit watcher above, for the same reason
  //   (touches D1 + calls Gmail). No separate read action — the existing
  //   fkLedgerLoad already surfaces whatever this watcher fills in. —
  fkCheckReceivedEmails: 'manager_up',
  // — Flipkart "Now Live on Flipkart" QC-pass email watcher: sibling of
  //   the above, fills in qc_pass_qty the same way. —
  fkCheckQcEmails: 'manager_up',
  // — Flipkart QC ticket email watcher: fills in per-SKU
  //   receipt_shortage_json (the real per-SKU rejection detail the
  //   other two Flipkart emails can't provide). —
  fkCheckQcTicketEmails: 'manager_up',
  // — Flipkart GP Number backfill/update: manual one-off write of
  //   gp_number values, kept alongside the automatic scheduled sync
  //   below for ad-hoc corrections/backfills. —
  fkSetGatepassBulk: 'manager_up',
  // — Flipkart gatepass lookup (GP Number), same tier as its Blinkit
  //   sibling below. —
  fkGetGatepass: 'viewer_read',
  fkSyncGatepasses: 'manager_up',

  // — Inward Label Generator (Gate Pass): admin + manager ONLY, no viewer
  //   access at all, not even read —
  getGpImages: 'manager_up', getSkuMap: 'manager_up', getBwImages: 'manager_up',
  gp_getBoxCounters: 'manager_up', gp_getSettings: 'manager_up', syncGpImages: 'manager_up',
  saveSkuMapBulk: 'manager_up', getNextBoxSeq: 'manager_up',
  saveBwImage: 'manager_up', deleteBwImage: 'manager_up', gp_saveSetting: 'manager_up',

  // — SKU Master: shared table between Inward Label Generator and Stock
  //   Alert. Read stays viewer-accessible (Stock Alert needs it); writes
  //   are manager+ regardless of which app calls them. A viewer never
  //   sees Inward Label Generator's own UI to reach this read via that
  //   route — that's enforced by the app's frontend gate, not here. —
  sm_getAll: 'viewer_read', sm_getList: 'viewer_read', sm_getBw: 'viewer_read',
  sm_upsert: 'manager_up', sm_upsertBulk: 'manager_up', sm_delete: 'manager_up',

  // — UC SKU List: enabled UC SKUs live from Supabase (uc_item_types), D1
  //   uc_sku_cache as fallback. ucsku_refresh = hub's admin-only
  //   "Refresh SKU List" button (skips the 10-min cache). —
  ucsku_getList: 'viewer_read', ucsku_refresh: 'admin_only',

  // — Order-Processing: customer selling price per UC order, read from the
  //   Supabase API mirror (SK's UC sync). Read-only, same tier as above. —
  getOrderPrices: 'viewer_read',

  // — Order-Processing "Shopify Labels" tab: Shopify order # + package
  //   SKUs per order ID, read from the Supabase mirror. Read-only. —
  shopifyLabelLookup: 'viewer_read',

  // — Ops Chatbot: read-only stock Q&A, same tier as ucsku_getList. —
  chatAsk: 'viewer_read',

  // — Scanner Dashboard: admin + manager full access; viewer can view;
  //   picker_packer has no access to the dashboard itself. scannerLoadData
  //   is the one exception — it's also called by the phone Scanner App to
  //   show the active session/history, so it needs picker_packer too. —
  scannerLoadData: 'any_role', scannerSessionRecords: 'viewer_read',
  scannerCreateSession: 'manager_up', scannerCloseSession: 'manager_up',
  scannerAddUser: 'manager_up', scannerDeleteUser: 'manager_up',

  // — Scanner App (phone scanning): admin, manager, or picker_packer —
  scannerSaveRecord: 'scanner_app', scannerCheckBox: 'scanner_app',

  // — System Health: bridges/scripts report in with a shared-secret
  //   token (checked inside the handler via healthTokenOk, not via
  //   session), so these are marked 'public' here on purpose — the real
  //   gate is the X-Health-Token header. Reading the dashboard and
  //   resolving issues stays admin_only, session-gated like everything
  //   else in this file. —
  healthHeartbeat: 'public', healthReportIssue: 'public',
  healthGetStatus: 'admin_only', healthResolveIssue: 'admin_only',

  // — Delhivery forward-order creation: manual entry for now, being
  //   tested Worker-side before any frontend form exists. Creating a
  //   real shipment is a write against an external courier, so
  //   manager_up; listing what's been created is viewer_read like
  //   everything else read-only in this file. —
  delhiveryCreateOrder: 'manager_up', delhiveryListOrders: 'viewer_read',
  delhiveryCheckPincode: 'viewer_read', delhiveryEstimateCharge: 'viewer_read',
  // — Create-Pickup form helpers: next daily Order ID (RPR/REP/FOC) and
  //   Amazon listing price/weight/dimensions per UC SKU. Read-only. —
  delhiveryNextOrderId: 'viewer_read', delhiveryAmzProductInfo: 'viewer_read',
  // — Shipping-label PDF link for a created waybill (Recent orders ⬇ button). —
  delhiveryGetLabel: 'viewer_read',
  // — Live tracking for a waybill (order details popup "Track now"). —
  delhiveryTrack: 'viewer_read',
  delhiveryUcPickupRun: 'manager_up', // UC orders auto pickup — run now / ?dry=1 check + log
  // — Ekart forward orders (same flow as Delhivery above). —
  ekartCreateOrder: 'manager_up', ekartCheckPincode: 'viewer_read', ekartEstimateCharge: 'viewer_read',
  ekartGetLabel: 'viewer_read', ekartTrack: 'viewer_read',
  ccEmailForwardOrder: 'manager_up',
  // — Reverse pickup: mark a parcel as received at the warehouse. —
  delhiveryMarkReceived: 'manager_up', delhiveryMarkRefunded: 'manager_up',
  delhiveryApproveRefund: 'manager_up', // + handler allows only admins and 'shikhar' (always enforced)
  delhiveryMarkInProcess: 'manager_up', delhiveryCancelCase: 'admin_only',
  delhiveryRepairDone: 'manager_up', // Step 5 done (Repair done / Replacement ready) → unlocks Send back
  delhiveryReplaceSwitch: 'manager_up', // Repair → Replacement (can't be repaired) / back to repair (14-Nov-2026)
  // Customer's own order ID (Flipkart / Amazon / Shopify) on a case + live lookup.
  dlvSetProductDesc: 'admin_only',
  ccApprovalUndo: 'admin_only',
  ccSetCaseType: 'admin_only', // admin corrects Repair ↔ Replacement on a case // admin moves an approved outward back to Pending Approval // admin fixes product text on a pickup order
  ccSetOrderId: 'manager_up', ccOrderLookup: 'viewer_read', ccDeliveredDate: 'viewer_read',
  // Internal notes on requests / cases (20-Nov-2026)
  ccNotesList: 'viewer_read', ccNoteAdd: 'manager_up',
  // Outward approval sheet (02-Dec-2026) — list un-approved forwards / tag them with an APR- no.
  ccApprovalPending: 'viewer_read', ccApprovalCreate: 'manager_up',
  // Analysis page approvals section + Dashboard reprint by APR no. (04-Dec-2026)
  ccApprovalList: 'viewer_read', ccApprovalGet: 'viewer_read',
  // Create Approval draft — one shared draft (04-Dec-2026)
  ccApprovalDraftGet: 'viewer_read', ccApprovalDraftSave: 'manager_up', ccApprovalDraftDelete: 'manager_up',
  // Resolution remark — final verdict given to the customer, one per request / case (02-Dec-2026)
  ccResolutionGet: 'viewer_read', ccResolutionSave: 'manager_up',
  // Customer Care → Bot Replies: automatic email replies log + review (25-Nov-2026)
  mailBotList: 'viewer_read', mailBotZohoOpen: 'viewer_read', mailBotThread: 'viewer_read', mailBotRefine: 'manager_up', mailBotRedraft: 'manager_up', mailBotLearn: 'manager_up', mailBotLessons: 'viewer_read', mailBotLessonDelete: 'manager_up', mailBotRate: 'manager_up', mailBotTest: 'manager_up', mailBotSend: 'manager_up', mailBotTemplates: 'viewer_read', mailBotTemplateSave: 'admin_only', mailBotSuggest: 'admin_only', mailBotSettings: 'admin_only', mailBotRunNow: 'admin_only',
  // Dashboard "Raise ticket" — record (or clear) a courier escalation ticket on one leg.
  ccMarkEscalation: 'manager_up',
  // RTO received → close the case instead of re-sending (06-Nov-2026).
  ccCloseRto: 'manager_up',
  // Self-ship reverse case (customer sends it via Speed Post / any courier — no booking)
  // + update its tracking no. / mark it arrived at our warehouse.
  selfShipCreate: 'manager_up', selfShipUpdate: 'manager_up',
  // Self-ship case: customer collects the repaired product from us (14-Nov-2026)
  ccHandOver: 'manager_up',
  // Dashboard "Called" — team phoned the customer after a failed delivery attempt.
  ccMarkCalled: 'manager_up',
  // Refund flow — customer bank-details form (NEFT). The two public actions
  // are gated by a single-use, 7-day link token + phone last-4 check.
  delhiveryStartRefund: 'manager_up', refundEditReason: 'manager_up', refundCreateLink: 'manager_up', refundGetBank: 'manager_up',
  refundFormInfo: 'public', refundSubmitBank: 'public',

  // — Returns Verifier (/Returns-Verifier/): handwritten returns slip
  //   typed in against enabled UC SKUs. Saving a slip is a write, so
  //   manager_up like Returns Manager; history list is viewer_read. —
  saveReturnsSlip: 'manager_up', listReturnsSlips: 'viewer_read',
  // Auto-read of the slip photo via Cloudflare Workers AI (free included
  // usage, same AI binding as the Chatbot) — manager_up like Submit.
  readReturnsSlip: 'manager_up',
  // Bundle (master) SKU codes from UC_BundleComposition — Returns Verifier
  // excludes these so slips always resolve to simple SKUs.
  rsv_getBundleSkus: 'viewer_read',
  rsv_getLiveSkus: 'viewer_read',   // live enabled SIMPLE SKUs for Returns Verifier
  // UC Push Panel: "Push to UC" marks a verified slip as queued for SK's
  // UC push. Writes a status only (no UC call yet) — manager_up. —
  rsv_requestUcPush: 'manager_up',
  // SK's UC push script (runs on his VPS, which has the UC API access).
  // 'public' here on purpose — the real gate is the X-Health-Token header
  // (same shared secret his System Health heartbeats use), checked inside
  // each handler, exactly like healthHeartbeat. —
  rsv_ucClaim: 'public', rsv_ucReport: 'public',
  // After SKUs failed in UC and someone added them by hand in UC, this
  // marks the return done (moves it to Pushed) — manager_up. —
  rsv_markManualDone: 'manager_up',
  // Undo a Push click before SK's script has picked it up (queued -> pending). —
  rsv_cancelUcPush: 'manager_up',
  // Slip photo saved with each submitted return (shown in UC Push Panel). —
  rsv_getSlipPhoto: 'viewer_read',
  // "GRN Verified": QC was marked complete in Uniware -> re-queue so SK's
  // script resumes on the SAME PO/GRN and does the putaway. —
  rsv_grnVerified: 'manager_up',

  // — Order-Processing: Flipkart image registry (register-on-first-sight +
  //   read-cached-on-repeat). Same tier as getOrderPrices. —
  syncPicklistImages: 'viewer_read',

  // — Stock Alert: WhatsApp out-of-stock alerts setup (admin only) —
  waAlertStatus: 'admin_only', waAlertSave: 'admin_only', waAlertTest: 'admin_only', waCreateTemplates: 'admin_only'
};

// Actions that need a valid session + role even when enforce_auth = '0'.
// Only add actions whose frontend already sends X-Tomahawk-Session.
const ALWAYS_GATED = new Set(['ccDeliveredDate', 'mailBotList', 'mailBotZohoOpen', 'mailBotThread', 'mailBotRefine', 'mailBotRedraft', 'mailBotLearn', 'mailBotLessons', 'mailBotLessonDelete', 'mailBotRate', 'mailBotTest', 'mailBotSend', 'mailBotTemplates', 'ccNotesList', 'ccNoteAdd', 'ccApprovalPending', 'ccApprovalCreate', 'ccApprovalList', 'ccApprovalGet', 'ccApprovalDraftGet', 'ccApprovalDraftSave', 'ccApprovalDraftDelete', 'ccResolutionGet', 'ccResolutionSave', 'ccDrnToWrn', 'ccClaimsList', 'ccClaimGet', 'ccClaimFiles', 'ccClaimAction', 'ccInvoiceRequest', 'ccMediaRequest', 'ccCloseRequest', 'ccAnalyticsData',
  'ccPaymentInfo', 'ccPaymentCreate', 'ccPaymentGet', 'ccPaymentVoid', 'ccPaymentFinal', 'ccPaymentSkipRepair', 'ccPaymentWaive', 'ccLogisticsQuote', 'ccVersion',
  'shopShipList', 'shopShipRefresh', 'shopShipReceived']);

function getAuthRequirement(act) {
  return ACTION_TIERS[act] || 'manager_up'; // fail-closed default for anything unmapped
}

function roleAllowed(role, requirement) {
  if (!role) return false;
  if (requirement === 'admin_only')  return role === 'admin';
  if (requirement === 'manager_up')  return role === 'admin' || role === 'manager';
  if (requirement === 'viewer_read') return role === 'admin' || role === 'manager' || role === 'viewer';
  if (requirement === 'scanner_app') return role === 'admin' || role === 'manager' || role === 'picker_packer';
  if (requirement === 'any_role')    return ['admin', 'manager', 'viewer', 'picker_packer'].includes(role);
  return false;
}

async function isEnforcementOn(DB) {
  const row = await DB.prepare("SELECT value FROM tm_settings WHERE key = 'enforce_auth'").first();
  return !!row && row.value === '1';
}

// Who may approve a refund + its amount: any admin, or Shikhar's account.
function canApproveRefund(u) {
  return !!u && (u.role === 'admin' || String(u.username || '').toLowerCase() === 'shikhar');
}

async function resolveSession(request, DB) {
  let token = request.headers.get('X-Tomahawk-Session');
  if (!token) {
    const url = new URL(request.url);
    token = url.searchParams.get('session');
  }
  if (!token) return null;
  const row = await DB.prepare(`
    SELECT s.expires_at, u.id as user_id, u.username, u.role, u.display_name, u.active, u.allowed_apps
    FROM tm_sessions s JOIN tm_users u ON u.id = s.user_id
    WHERE s.token = ?
  `).bind(token).first();
  if (!row) return null;
  if (!row.active) return null;
  if (new Date(row.expires_at) < new Date()) return null;
  return {
    id: row.user_id, username: row.username, role: row.role, display_name: row.display_name,
    allowedApps: row.allowed_apps ? JSON.parse(row.allowed_apps) : null
  };
}

async function checkAuth(request, DB, method, act) {
  const req = getAuthRequirement(act);
  if (req === 'public') return { ok: true, user: null };

  const sessionUser = await resolveSession(request, DB);

  if (req === 'admin_only') {
    if (!sessionUser) return { ok: false, error: 'Login required', status: 401 };
    if (sessionUser.role !== 'admin') return { ok: false, error: 'Admin access required', status: 403 };
    return { ok: true, user: sessionUser };
  }

  // Customer personal data (names, phones, addresses) is always gated,
  // even while the soft-launch flag is off (SK code review, 15-Oct-2026).
  const enforcementOn = ALWAYS_GATED.has(act) || await isEnforcementOn(DB);
  if (!enforcementOn) {
    // Soft-launch: don't block yet, but attach the user if a valid token was sent
    return { ok: true, user: sessionUser };
  }
  if (!sessionUser) return { ok: false, error: 'Login required', status: 401 };
  if (!roleAllowed(sessionUser.role, req)) return { ok: false, error: 'Insufficient permissions for this action', status: 403 };
  return { ok: true, user: sessionUser };
}

// — password hashing: salted SHA-256, stretched 1000 rounds.
// Not bcrypt (no npm/build step available in a Worker without one), but a
// reasonable bar for an internal tool with a handful of known users. —
async function sha256Hex(str) {
  const enc = new TextEncoder().encode(str);
  const buf = await crypto.subtle.digest('SHA-256', enc);
  return [...new Uint8Array(buf)].map(b => b.toString(16).padStart(2, '0')).join('');
}
function randomHex(bytes) {
  return [...crypto.getRandomValues(new Uint8Array(bytes))].map(b => b.toString(16).padStart(2, '0')).join('');
}
function genSalt() { return randomHex(16); }
function genToken() { return randomHex(32); }
async function hashPassword(password, salt) {
  let h = salt + ':' + password;
  for (let i = 0; i < 1000; i++) h = await sha256Hex(h);
  return h;
}

// ── RUN-ONCE SCHEMA SETUP (26-Nov-2026, D1 quota fix) ──
// ensureAuthTables / ensureDelhiveryTable / ensureShopShipTable / ensureMailBotTable
// fire CREATE TABLE + dozens of ALTER TABLE statements. They used to run on
// EVERY request and cron tick (5k+ times a day). Now each runs once per Worker
// isolate; a failed run is retried on the next call.
const ENSURED = new Map();
// Run each table-setup once per worker instance. Store only a "done" flag
// (never the promise) — Cloudflare doesn't allow a promise made in one
// request to be awaited in another (handle_cross_request_promise_resolution).
function onceEnsure(key, fn) {
  return async function (...args) {
    if (ENSURED.get(key) === true) return;
    await fn.apply(this, args);   // safe to run twice: CREATE IF NOT EXISTS / ALTER in try-catch
    ENSURED.set(key, true);
  };
}

const ensureAuthTables = onceEnsure('ensureAuthTables', async function ensureAuthTables_run(DB) {
  await DB.batch([
    DB.prepare(`CREATE TABLE IF NOT EXISTS tm_users (
      id            INTEGER PRIMARY KEY AUTOINCREMENT,
      username      TEXT UNIQUE NOT NULL,
      password_hash TEXT NOT NULL,
      salt          TEXT NOT NULL,
      role          TEXT NOT NULL DEFAULT 'viewer',
      display_name  TEXT DEFAULT '',
      active        INTEGER DEFAULT 1,
      allowed_apps  TEXT DEFAULT NULL,
      created_at    TEXT DEFAULT (datetime('now'))
    )`),
    DB.prepare(`CREATE TABLE IF NOT EXISTS tm_sessions (
      token      TEXT PRIMARY KEY,
      user_id    INTEGER NOT NULL,
      role       TEXT NOT NULL,
      created_at TEXT DEFAULT (datetime('now')),
      expires_at TEXT NOT NULL
    )`),
    DB.prepare(`CREATE TABLE IF NOT EXISTS tm_settings (
      key   TEXT PRIMARY KEY,
      value TEXT DEFAULT ''
    )`)
  ]);
  // Migration for tables created before allowed_apps existed. NULL means
  // "no restriction — use role as before"; a JSON array of app slugs
  // (e.g. ["Delhivery-Orders","Scanner"]) restricts a "Custom" user to
  // exactly those apps regardless of what their underlying role permits.
  try { await DB.prepare(`ALTER TABLE tm_users ADD COLUMN allowed_apps TEXT DEFAULT NULL`).run(); } catch (e) { /* column already exists */ }
  // Migration: optional email per user (shown/edited on the Manage Users page).
  try { await DB.prepare(`ALTER TABLE tm_users ADD COLUMN email TEXT DEFAULT ''`).run(); } catch (e) { /* column already exists */ }
  const adminExists = await DB.prepare("SELECT id FROM tm_users WHERE username = 'admin'").first();
  if (!adminExists) {
    const salt = genSalt();
    const hash = await hashPassword('Tomahawk@2026', salt);
    await DB.prepare(
      `INSERT INTO tm_users (username, password_hash, salt, role, display_name) VALUES ('admin', ?, ?, 'admin', 'Admin')`
    ).bind(hash, salt).run();
  }
});

async function ensureHealthTables(DB) {
  await DB.batch([
    DB.prepare(`CREATE TABLE IF NOT EXISTS health_bridges (
      id                        TEXT PRIMARY KEY,
      display_name              TEXT NOT NULL,
      status                    TEXT NOT NULL DEFAULT 'unknown',
      detail                    TEXT DEFAULT '',
      expected_interval_seconds INTEGER DEFAULT 3600,
      last_heartbeat_at         TEXT,
      updated_at                TEXT DEFAULT (datetime('now'))
    )`),
    DB.prepare(`CREATE TABLE IF NOT EXISTS health_issues (
      id            INTEGER PRIMARY KEY AUTOINCREMENT,
      source        TEXT NOT NULL,
      severity      TEXT NOT NULL DEFAULT 'warning',
      title         TEXT NOT NULL,
      description   TEXT DEFAULT '',
      reported_by   TEXT DEFAULT '',
      resolved      INTEGER DEFAULT 0,
      resolved_at   TEXT,
      resolved_by   TEXT,
      created_at    TEXT DEFAULT (datetime('now'))
    )`),
    // Failures-in-a-row counter per key (see bumpFailStreak)
    DB.prepare(`CREATE TABLE IF NOT EXISTS health_fail_streaks (
      key        TEXT PRIMARY KEY,
      streak     INTEGER NOT NULL DEFAULT 0,
      updated_at TEXT DEFAULT (datetime('now'))
    )`)
  ]);
  // Column added after the original CREATE TABLE — try/catch handles the
  // "already exists" case on every subsequent call cheaply.
  try { await DB.prepare('ALTER TABLE health_bridges ADD COLUMN alert_sent_at TEXT').run(); } catch (e) { /* already exists */ }
}

// An issue is logged (and emailed) only when the same failure happens this
// many times in a row — one-off blips (e.g. an Amazon API quota 429) are skipped.
const HEALTH_FAILS_BEFORE_ISSUE = 3;

// Counts failures in a row for one key: "<bridge>|lane:<lane>" for errors a
// bridge reports itself, "<bridge>|stale" for missed heartbeats.
// failed=false resets the count to 0. Returns the new count.
async function bumpFailStreak(DB, key, failed) {
  if (!failed) {
    await DB.prepare("UPDATE health_fail_streaks SET streak = 0, updated_at = datetime('now') WHERE key = ? AND streak <> 0").bind(key).run();
    return 0;
  }
  const row = await DB.prepare(`
    INSERT INTO health_fail_streaks (key, streak, updated_at) VALUES (?, 1, datetime('now'))
    ON CONFLICT(key) DO UPDATE SET streak = health_fail_streaks.streak + 1, updated_at = datetime('now')
    RETURNING streak
  `).bind(key).first();
  return row ? row.streak : 1;
}

// Fires an email via Resend when a bridge goes silent or self-reports an
// error, and logs it into health_issues so it shows on the dashboard too.
// Guarded by alert_sent_at so it fires once per outage, not every check —
// it resets automatically the next time that bridge sends a healthy
// heartbeat (see healthHeartbeat below).
async function maybeAlert(env, bridgeId, displayName, reasonText) {
  const row = await env.DB.prepare('SELECT alert_sent_at FROM health_bridges WHERE id = ?').bind(bridgeId).first();
  if (row && row.alert_sent_at) return; // already alerted for this outage

  await env.DB.prepare(
    `UPDATE health_bridges SET alert_sent_at = datetime('now') WHERE id = ?`
  ).bind(bridgeId).run();

  await env.DB.prepare(`
    INSERT INTO health_issues (source, severity, title, description, reported_by, created_at)
    VALUES (?, 'critical', ?, ?, 'auto-watchdog', datetime('now'))
  `).bind(bridgeId, displayName + ' has gone silent or errored', reasonText).run();

  const apiKey = env.RESEND_API_KEY;
  if (!apiKey) { console.error('RESEND_API_KEY not set — skipping email alert for ' + bridgeId); return; }
  try {
    await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + apiKey, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        from: env.HEALTH_ALERT_FROM || 'Tomahawk Health <onboarding@resend.dev>',
        to: env.HEALTH_ALERT_TO || 'naimuddin@bullet.co.in',
        subject: '\u26A0\uFE0F Tomahawk sync alert: ' + displayName,
        text: reasonText + '\n\nCheck: https://naimuddin74667.github.io/Tomahawk/System-Health/'
      })
    });
  } catch (e) {
    console.error('Failed to send alert email for ' + bridgeId + ':', e.message);
  }
}

// Shared upsert+alert logic for a heartbeat, used by both the public
// healthHeartbeat action (external bridges/scripts, HTTP + token) and by
// this Worker's own scheduled() tick (self-reporting cloudflare_worker and
// blinkit_ro_watcher — no HTTP round trip needed, it's already trusted
// server-side code running right here).
async function recordHeartbeat(env, bridgeId, displayName, status, detail, expectedIntervalSeconds) {
  await ensureHealthTables(env.DB);
  const incomingStatus = status || 'ok';
  await env.DB.prepare(`
    INSERT INTO health_bridges (id, display_name, status, detail, expected_interval_seconds, last_heartbeat_at, updated_at, alert_sent_at)
    VALUES (?, ?, ?, ?, ?, datetime('now'), datetime('now'), NULL)
    ON CONFLICT(id) DO UPDATE SET
      display_name = excluded.display_name,
      status = excluded.status,
      detail = excluded.detail,
      expected_interval_seconds = excluded.expected_interval_seconds,
      last_heartbeat_at = datetime('now'),
      updated_at = datetime('now'),
      alert_sent_at = CASE WHEN excluded.status = 'ok' THEN NULL ELSE health_bridges.alert_sent_at END
  `).bind(
    bridgeId, displayName || bridgeId, incomingStatus, detail || '',
    expectedIntervalSeconds || 3600
  ).run();

  // A heartbeat arrived, so the bridge isn't silent any more.
  await bumpFailStreak(env.DB, bridgeId + '|stale', false);

  // Self-reported failure — log/alert only after HEALTH_FAILS_BEFORE_ISSUE
  // errors in a row. Some bridges (the Supabase syncs) send several lanes
  // under one id ("lane h2: 0 ok, 4 failed …"), so each lane counts on its
  // own — an OK from the 15-min lane doesn't hide a failing 2-hour lane.
  const lane = (String(detail || '').match(/^\s*lane\s+([^:\s]+)\s*:/i) || [])[1] || '';
  const failed = incomingStatus === 'error';
  const streak = await bumpFailStreak(env.DB, bridgeId + '|lane:' + lane, failed);
  if (failed && streak === HEALTH_FAILS_BEFORE_ISSUE) {
    await maybeAlert(env, bridgeId, displayName || bridgeId,
      (detail || 'Bridge self-reported an error.') + ' (self-reported, ' + streak + ' times in a row)');
  }
}

// Runs on every scheduled cron tick (independent of any single bridge's
// own script — this keeps running even if a bridge's server/VPS is
// completely down, which is the whole point of a watchdog). Checks every
// known bridge's last heartbeat against 2x its expected interval.
async function checkStaleBridgesAndAlert(env) {
  await ensureHealthTables(env.DB);
  const rows = (await env.DB.prepare('SELECT * FROM health_bridges').all()).results || [];
  for (const b of rows) {
    if (!b.last_heartbeat_at) continue;
    const then = new Date(b.last_heartbeat_at.replace(' ', 'T') + 'Z').getTime();
    const interval = (b.expected_interval_seconds || 3600) * 1000;
    const age = Date.now() - then;
    if (age > interval * 2) {
      // Counts watchdog checks (every 15 min) that found it silent; the next
      // heartbeat resets it (recordHeartbeat). Logs on the 3rd check in a row.
      const streak = await bumpFailStreak(env.DB, b.id + '|stale', true);
      if (streak !== HEALTH_FAILS_BEFORE_ISSUE) continue;
      const minutesAgo = Math.round(age / 60000);
      await maybeAlert(env, b.id, b.display_name,
        'Last heartbeat was ' + minutesAgo + ' minutes ago (expected roughly every ' + Math.round(interval / 60000) + ' min).');
    }
  }
}

// Shared-secret auth for automated bridges/scripts (cron jobs, GAS bridges,
// or an AI session working on one) — these aren't logged-in humans, so they
// can't carry a tm_session_v1 token. HEALTH_REPORT_TOKEN lives only in
// Cloudflare Dashboard -> Settings -> Variables and Secrets, never in this
// repo. Give the same token value to anyone who needs to phone in a
// heartbeat or report an issue.
function healthTokenOk(request, env) {
  const supplied = request.headers.get('X-Health-Token') || '';
  const expected = env.HEALTH_REPORT_TOKEN || '';
  return expected.length > 0 && supplied === expected;
}


// ══════════════════════════════════════════════════════════════════
// ORDER PROCESSING — Flipkart live image registry (restored Oct 2026;
// was accidentally dropped by commit 8f22013 on 11-Sep-2026).
// One D1 row per combo (sorted UC SKU set). First upload that contains a
// combo scrapes its Flipkart image once; later uploads read the cached
// row. Flipkart blocks Cloudflare's IPs, so the fetch goes through the
// "Tomahawk Picklist Bridge" Apps Script. Amazon columns stay untouched.
// ══════════════════════════════════════════════════════════════════
async function ensureImageCacheTables(DB) {
  await DB.prepare(`CREATE TABLE IF NOT EXISTS marketplace_image_cache (
    combo_key TEXT PRIMARY KEY,
    uc_skus TEXT,
    fk_sku TEXT,
    fk_fsn TEXT,
    fk_image_url TEXT,
    fk_fetch_status TEXT,
    fk_updated_at TEXT,
    fk_consecutive_failures INTEGER DEFAULT 0,
    fk_dormant INTEGER DEFAULT 0,
    amz_sku TEXT,
    amz_asin TEXT,
    amz_image_url TEXT,
    amz_fetch_status TEXT,
    amz_updated_at TEXT,
    amz_consecutive_failures INTEGER DEFAULT 0,
    amz_dormant INTEGER DEFAULT 0,
    created_at TEXT
  )`).run();
}

const IMAGE_BRIDGE_URL = 'https://script.google.com/macros/s/AKfycbxvS536DNyl9c7DdcAx9PvBURUjRvUEpaSbYDQqxE7bbgUAPRP6keEU7HeEVbrmTfor2A/exec';
const SCRAPE_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36';
const FK_IMAGE_DORMANT_AFTER = 3;    // failures in a row before a combo is skipped by the daily refresh
const FK_IMAGE_REFRESH_PER_RUN = 40; // stays under the Worker's per-invocation subrequest limit

async function scrapeFlipkartImage(fsn) {
  try {
    const resp = await fetch(`${IMAGE_BRIDGE_URL}?marketplace=flipkart&ref=${encodeURIComponent(fsn)}`, {
      headers: { 'User-Agent': SCRAPE_UA }
    });
    if (!resp.ok) return { url: null, status: 'bridge_http_' + resp.status };
    const data = await resp.json();
    return { url: data.url || null, status: data.status || (data.ok ? 'ok' : 'unknown') };
  } catch (e) {
    return { url: null, status: 'bridge_error:' + e.message };
  }
}

// SQLite has no timezone — every timestamp this feature writes is IST.
function istTimestampSql() {
  return "datetime('now', '+5 hours', '+30 minutes')";
}

// Daily refresh (6:30pm IST cron). Takes the 40 combos that most need it —
// never-fetched/failed first, then oldest image — so the whole list cycles
// through over a few days without hitting the subrequest limit (the old
// 300-per-run version failed with "Too many subrequests").
async function refreshFlipkartImages(env) {
  await ensureImageCacheTables(env.DB);
  const rows = (await env.DB.prepare(`
    SELECT combo_key, fk_fsn, fk_consecutive_failures FROM marketplace_image_cache
    WHERE fk_fsn IS NOT NULL AND fk_fsn != '' AND fk_dormant = 0
    ORDER BY (fk_image_url IS NOT NULL AND fk_image_url != '') ASC, fk_updated_at ASC
    LIMIT ?`).bind(FK_IMAGE_REFRESH_PER_RUN).all()).results || [];
  let refreshed = 0, failed = 0, wentDormant = 0;
  for (const row of rows) {
    const result = await scrapeFlipkartImage(row.fk_fsn);
    const failures = result.url ? 0 : (row.fk_consecutive_failures || 0) + 1;
    const dormant = failures >= FK_IMAGE_DORMANT_AFTER ? 1 : 0;
    // On failure keep the last good image (COALESCE) — a blip shouldn't blank it.
    await env.DB.prepare(`
      UPDATE marketplace_image_cache
      SET fk_image_url = COALESCE(?, fk_image_url), fk_fetch_status = ?, fk_updated_at = ${istTimestampSql()},
          fk_consecutive_failures = ?, fk_dormant = ?
      WHERE combo_key = ?`).bind(result.url, result.status, failures, dormant, row.combo_key).run();
    if (result.url) refreshed++; else { failed++; if (dormant) wentDormant++; }
  }
  return { total: rows.length, refreshed, failed, wentDormant };
}

// ── WALIMA INVITATION (Test/walima) — guest list ─────────────────────
// Personal (non-business) page. The three walima* actions are 'public' in
// ACTION_TIERS but each one checks the page's host password itself.
// Only the SHA-256 of 'walima-2026:' + password is stored here.
const WALIMA_KEY_HASH = '3b3e09ae9975a0e1e1d48ecffdfc74c9d7573749804da863d1955ca5c507d43f';

async function walimaKeyOk(key) {
  if (!key) return false;
  const enc = new TextEncoder().encode('walima-2026:' + String(key));
  const buf = await crypto.subtle.digest('SHA-256', enc);
  const hex = [...new Uint8Array(buf)].map(b => b.toString(16).padStart(2, '0')).join('');
  return hex === WALIMA_KEY_HASH;
}

async function ensureWalimaTable(DB) {
  await DB.prepare(`CREATE TABLE IF NOT EXISTS walima_invites (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    guest_name TEXT NOT NULL,
    mode TEXT NOT NULL,          -- walima: 's' 1 person, 'd' 2 persons, 'f' family; 'bXY' = Barat X + Walima Y
    link TEXT,
    sent_at TEXT DEFAULT (datetime('now', '+5 hours', '+30 minutes'))
  )`).run();
}

// Returns a Response for walima* actions, or null for anything else.
async function handleWalima(act, body, url, env) {
  if (act !== 'walimaSave' && act !== 'walimaList' && act !== 'walimaDelete') return null;
  const key = (body && body.key) || url.searchParams.get('key');
  if (!(await walimaKeyOk(key))) return json({ ok: false, error: 'Wrong password' }, 401);
  await ensureWalimaTable(env.DB);

  if (act === 'walimaSave') {
    const name = String((body && body.name) || '').trim().slice(0, 60);
    // 's'/'d'/'f' = Walima only; 'b' + barat code + walima code (e.g. 'bsf') = Barat + Walima
    const mode = /^(b[sdf])?[sdf]$/.test(String((body && body.mode) || '')) ? body.mode : '';
    if (!name || !mode) return json({ ok: false, error: 'name and mode required' }, 400);
    const link = String((body && body.link) || '').slice(0, 300);
    await env.DB.prepare('INSERT INTO walima_invites (guest_name, mode, link) VALUES (?, ?, ?)')
      .bind(name, mode, link).run();
    return json({ ok: true });
  }

  if (act === 'walimaDelete') {
    const id = parseInt(body && body.id, 10);
    if (!id) return json({ ok: false, error: 'id required' }, 400);
    await env.DB.prepare('DELETE FROM walima_invites WHERE id = ?').bind(id).run();
    return json({ ok: true });
  }

  // walimaList
  const rows = (await env.DB.prepare(
    'SELECT id, guest_name, mode, link, sent_at FROM walima_invites ORDER BY id DESC'
  ).all()).results || [];
  return json({ ok: true, rows });
}

// Customer care hours: Mon–Sat, 9:00–17:00 IST (Sunday off).
// Holidays not handled yet — add a list here later if needed.
const CC_OPEN_DAYS = [1, 2, 3, 4, 5, 6]; // 0 = Sunday
const CC_OPEN_FROM_MIN = 9 * 60;  // 09:00
const CC_OPEN_TO_MIN = 17 * 60;   // 17:00
// Holidays — customer care closed all day (IST dates, YYYY-MM-DD).
// TODO (pending): read business hours + holidays from Zoho Desk instead.
const CC_HOLIDAYS = ['2026-12-09'];
function customerCareOpenStatus(now) {
  // Shift UTC to IST (+5:30); India has no daylight saving.
  const ist = new Date(now.getTime() + 330 * 60 * 1000);
  const day = ist.getUTCDay();
  const mins = ist.getUTCHours() * 60 + ist.getUTCMinutes();
  const holiday = CC_HOLIDAYS.includes(ist.toISOString().slice(0, 10));
  const open = !holiday && CC_OPEN_DAYS.includes(day) && mins >= CC_OPEN_FROM_MIN && mins < CC_OPEN_TO_MIN;
  return {
    ok: true,
    open,
    status: open ? 'open' : 'closed', // plain string, easy to match in a GC Fork block
    ist: ist.toISOString().slice(0, 16).replace('T', ' ')
  };
}

// ── MAIL BOT KILL SWITCH ── true = Bot Replies fully off: no */15 cron run,
// every mailBot* API call returns {paused:true} without touching D1.
// Paused 26 Nov 2026 to save D1 free-tier quota. Flip to false to resume.
const MAIL_BOT_PAUSED = true;

export default {
  async fetch(request, env, ctx) {
    if (request.method === 'OPTIONS') {
      return new Response(null, { headers: CORS });
    }
    // WhatsApp retry queue — piggybacks on normal traffic, at most every 30 s per isolate.
    if (ctx && Date.now() - SR_WA_QUEUE_LAST > 30000) {
      SR_WA_QUEUE_LAST = Date.now();
      ctx.waitUntil(srWaProcessQueue(env).catch(err => console.error('wa queue:', err.message)));
    }

    const url = new URL(request.url);
    const action = url.searchParams.get('action');

    let body = null;
    if (request.method === 'POST') {
      try { body = await request.json(); } catch (e) { body = {}; }
    }
    const act = (body && body.action) || action;

    // Mail bot (Bot Replies) paused — answer before any D1 query (incl. auth).
    if (MAIL_BOT_PAUSED && /^mailBot/.test(act || '')) {
      return json({ ok: false, paused: true, error: 'Bot Replies is paused (D1 usage). Set MAIL_BOT_PAUSED = false in worker.js to resume.' });
    }

    try {
      await ensureAuthTables(env.DB);

      const authResult = await checkAuth(request, env.DB, request.method, act);
      if (!authResult.ok) {
        return json({ ok: false, error: authResult.error, authError: true }, authResult.status || 401);
      }

      // ── CUSTOMER CARE OPEN CHECK — used by Chat Bot V1 (Zoho GC webhook) ──
      // Open Mon–Sat, 9:00 AM – 5:00 PM India time. Returns open: true/false
      // so the bot only creates a ticket during working hours.
      if (act === 'isOpen') {
        const st = customerCareOpenStatus(new Date());
        // &http=1 → HTTP 200 when open, 423 when closed, so a GC Webhook
        // block can branch on "200 / others" without a Fork block.
        const code = (url.searchParams.get('http') === '1' && !st.open) ? 423 : 200;
        return json(st, code);
      }

      // ── WEBSITE CUSTOMER LOGIN — WhatsApp/email OTP, sessions, My Orders ──
      await custFillFromSession(act, request, body, url, env);
      const custResp = await handleCustomerLogin(act, request, body, env);
      if (custResp) return custResp;

      // ── WALIMA INVITATION — guest list (walima* actions) ──
      const walimaResp = await handleWalima(act, body, url, env);
      if (walimaResp) return walimaResp;

      // ── G4 STOCK — own gatepass module (g4gp* actions) ──
      const g4gpResp = await handleG4Gatepass(act, body, url, env, authResult.user);
      if (g4gpResp) return g4gpResp;

      // ── FBA TRACKER — auto gatepass (fbaGp* actions) ──
      const fbaGpResp = await handleFbaGatepass(act, body, url, env, authResult.user);
      if (fbaGpResp) return fbaGpResp;

      // FBA Tracker writes (sent as POST) — kept outside the GET-only block so they're reachable.
      // ── FBA TRACKER ⚙ Settings — link / unlink a gatepass, back to automatic, read the change log ──
      if (act === 'fbaGpLink' || act === 'fbaGpUnlink' || act === 'fbaGpManualReset' || act === 'fbaSettingsLog') {
        await ensureFbaSettingsTables(env.DB);
        const sid = String((body && body.shipment_id) || url.searchParams.get('shipment_id') || '').trim().toUpperCase();
        if (!/^FBA[0-9A-Z]{9}$/.test(sid)) return json({ ok: false, error: 'Valid FBA shipment_id required' }, 400);
        const who = (authResult && authResult.user && (authResult.user.display_name || authResult.user.username)) || '';
        if (act === 'fbaSettingsLog') {
          const rows = (await env.DB.prepare('SELECT action, detail, done_by, done_at FROM fba_settings_log WHERE shipment_id = ? ORDER BY id DESC LIMIT 30').bind(sid).all()).results || [];
          return json({ ok: true, log: rows });
        }
        if (act === 'fbaGpManualReset') {
          await env.DB.batch([
            env.DB.prepare('DELETE FROM fba_gp_manual WHERE shipment_id = ?').bind(sid),
            env.DB.prepare('DELETE FROM fba_gp_manual_on WHERE shipment_id = ?').bind(sid)
          ]);
          await fbaSettingsLog(env.DB, sid, 'gp_auto', 'Back to automatic gatepass matching', who);
          return json({ ok: true });
        }
        const code = String((body && body.code) || '').trim().toUpperCase();
        if (!code) return json({ ok: false, error: 'Gatepass code required' }, 400);
        if (act === 'fbaGpLink' && !(body && body.force)) {
          // Must exist in the UC gatepass mirror, unless force (just created, sync not in yet)
          let found = null;
          try { found = (await supabaseGetAll(env, 'uc_gatepass?select=gatepass_code&gatepass_code=eq.' + encodeURIComponent(code)))[0] || null; } catch (e) {}
          if (!found) return json({ ok: false, notFound: true, error: code + ' is not in the UC sync yet' });
        }
        // First manual change: start the hand-picked list from what the tracker shows now.
        const on = await env.DB.prepare('SELECT 1 AS x FROM fba_gp_manual_on WHERE shipment_id = ?').bind(sid).first();
        if (!on) {
          const cur = Array.isArray(body && body.current) ? body.current.map(c => String(c).trim().toUpperCase()).filter(Boolean) : [];
          await env.DB.batch([
            env.DB.prepare('INSERT OR IGNORE INTO fba_gp_manual_on (shipment_id, set_by) VALUES (?, ?)').bind(sid, who),
            ...cur.map(c => env.DB.prepare('INSERT OR IGNORE INTO fba_gp_manual (shipment_id, gatepass_code, added_by) VALUES (?, ?, ?)').bind(sid, c, who))
          ]);
        }
        if (act === 'fbaGpUnlink') {
          await env.DB.prepare('DELETE FROM fba_gp_manual WHERE shipment_id = ? AND gatepass_code = ?').bind(sid, code).run();
          await fbaSettingsLog(env.DB, sid, 'gp_unlink', code, who);
          return json({ ok: true });
        }
        await env.DB.prepare('INSERT OR IGNORE INTO fba_gp_manual (shipment_id, gatepass_code, added_by) VALUES (?, ?, ?)').bind(sid, code, who).run();
        await fbaSettingsLog(env.DB, sid, 'gp_link', code + (body && body.force ? ' (not synced yet)' : ''), who);
        return json({ ok: true });
      }

      // ── FBA TRACKER — swap the UC SKU of one Amazon SKU line, this shipment only ──
      // body: { shipment_id, seller_sku, uc_sku, orig_uc_sku } · clear:true removes the swap
      if (act === 'fbaSkuSwap') {
        await ensureFbaSkuSwapTable(env.DB);
        const sid = String((body && body.shipment_id) || '').trim().toUpperCase();
        const ss = String((body && body.seller_sku) || '').trim();
        if (!/^FBA[0-9A-Z]{9}$/.test(sid) || !ss) return json({ ok: false, error: 'shipment_id and seller_sku required' }, 400);
        if (body && body.clear) {
          await env.DB.prepare('DELETE FROM fba_sku_swap WHERE shipment_id = ? AND seller_sku = ?').bind(sid, ss).run();
          await fbaSettingsLog(env.DB, sid, 'swap_clear', ss, (authResult && authResult.user && (authResult.user.display_name || authResult.user.username)) || '');
          return json({ ok: true, cleared: true });
        }
        const uc = String((body && body.uc_sku) || '').trim();
        if (!uc) return json({ ok: false, error: 'UC SKU required' }, 400);
        if (/^(block|unlinked)/i.test(uc)) return json({ ok: false, error: uc + ' is a placeholder SKU' }, 400);
        // Must be a real, enabled UC SKU
        const rows = await supabaseGetAll(env, 'uc_item_types?select=sku,enabled&sku=eq.' + encodeURIComponent(uc));
        if (!rows.length) return json({ ok: false, error: uc + ' not found in UC' }, 400);
        if (rows[0].enabled === false) return json({ ok: false, error: uc + ' is disabled in UC — enable it first' }, 400);
        const who = (authResult && authResult.user && (authResult.user.display_name || authResult.user.username)) || '';
        await env.DB.prepare(`INSERT INTO fba_sku_swap (shipment_id, seller_sku, uc_sku, orig_uc_sku, swapped_by, swapped_at)
          VALUES (?, ?, ?, ?, ?, datetime('now')) ON CONFLICT(shipment_id, seller_sku) DO UPDATE SET uc_sku = excluded.uc_sku,
          swapped_by = excluded.swapped_by, swapped_at = datetime('now')`).bind(sid, ss, rows[0].sku, String((body && body.orig_uc_sku) || ''), who).run();
        await fbaSettingsLog(env.DB, sid, 'swap', ss + ' -> ' + rows[0].sku, who);
        return json({ ok: true, uc_sku: rows[0].sku, by: who });
      }

      // ── FBA TRACKER — confirm a gatepass mismatch (or clear with clear:true) ──
      if (act === 'fbaGpConfirm') {
        await ensureFbaGpConfirmTable(env.DB);
        const sid = String((body && body.shipment_id) || '').trim();
        if (!sid) return json({ ok: false, error: 'shipment_id required' }, 400);
        if (body && body.clear) {
          await env.DB.prepare('DELETE FROM fba_gp_confirm WHERE shipment_id = ?').bind(sid).run();
          return json({ ok: true, cleared: true });
        }
        const qty = Number(body && body.gp_qty);
        if (!Number.isFinite(qty)) return json({ ok: false, error: 'gp_qty required' }, 400);
        const who = (authResult && authResult.user && (authResult.user.display_name || authResult.user.username)) || '';
        await env.DB.prepare(`INSERT INTO fba_gp_confirm (shipment_id, gp_qty, confirmed_by, confirmed_at)
          VALUES (?, ?, ?, datetime('now')) ON CONFLICT(shipment_id) DO UPDATE SET gp_qty = excluded.gp_qty,
          confirmed_by = excluded.confirmed_by, confirmed_at = datetime('now')`).bind(sid, qty, who).run();
        return json({ ok: true, by: who });
      }

      // ── FBA TRACKER — admin marks a shipment cancelled (undo:true clears it) ──
      if (act === 'fbaSetCancelled') {
        await ensureFbaCancelTable(env.DB);
        const sid = String((body && body.shipment_id) || '').trim().toUpperCase();
        if (!/^FBA[0-9A-Z]{9}$/.test(sid)) return json({ ok: false, error: 'Valid FBA shipment_id required' }, 400);
        if (body && body.undo) {
          await env.DB.prepare('DELETE FROM fba_manual_cancel WHERE shipment_id = ?').bind(sid).run();
          await fbaSettingsLog(env.DB, sid, 'uncancel', '', (authResult && authResult.user && (authResult.user.display_name || authResult.user.username)) || '');
          return json({ ok: true, undone: true });
        }
        const who = (authResult && authResult.user && (authResult.user.display_name || authResult.user.username)) || '';
        await env.DB.prepare(`INSERT INTO fba_manual_cancel (shipment_id, cancelled_by, cancelled_at) VALUES (?, ?, datetime('now'))
          ON CONFLICT(shipment_id) DO UPDATE SET cancelled_by = excluded.cancelled_by, cancelled_at = datetime('now')`).bind(sid, who).run();
        await fbaSettingsLog(env.DB, sid, 'cancel', '', who);
        return json({ ok: true, by: who });
      }


      // ── LISTING CONTROL — VLDD tracker (lc* actions) ──
      const lcResp = await handleListingControl(act, body, url, env, authResult.user);
      if (lcResp) return lcResp;

      // ── AUTH ROUTES ───────────────────────────────────────
      if (request.method === 'POST' && act === 'login') {
        const { username, password } = body || {};
        if (!username || !password) return json({ ok: false, error: 'Username and password required' });
        const u = await env.DB.prepare('SELECT * FROM tm_users WHERE username = ?')
          .bind(String(username).toLowerCase().trim()).first();
        if (!u || !u.active) return json({ ok: false, error: 'Invalid credentials' });
        const hash = await hashPassword(password, u.salt);
        if (hash !== u.password_hash) return json({ ok: false, error: 'Invalid credentials' });
        const token = genToken();
        const expires = new Date(Date.now() + 14 * 24 * 60 * 60 * 1000).toISOString();
        await env.DB.prepare('INSERT INTO tm_sessions (token, user_id, role, expires_at) VALUES (?, ?, ?, ?)')
          .bind(token, u.id, u.role, expires).run();
        return json({ ok: true, token, user: { username: u.username, role: u.role, display_name: u.display_name, allowedApps: u.allowed_apps ? JSON.parse(u.allowed_apps) : null } });
      }

      if (request.method === 'POST' && act === 'logout') {
        const token = request.headers.get('X-Tomahawk-Session');
        if (token) await env.DB.prepare('DELETE FROM tm_sessions WHERE token = ?').bind(token).run();
        return json({ ok: true });
      }

      // ── Phone Scanner App — "tap your name" login, no password. ──
      // Deliberately restricted to role = 'picker_packer' only — this is a
      // shared warehouse device, so it can never be used to obtain an
      // admin or manager session no matter how it's called. Admin/manager
      // always need a real password login via the hub.
      if (request.method === 'POST' && act === 'scannerPickSession') {
        const { username } = body || {};
        if (!username) return json({ ok: false, error: 'username required' });
        const u = await env.DB.prepare(
          "SELECT * FROM tm_users WHERE username = ? AND role = 'picker_packer'"
        ).bind(String(username).toLowerCase().trim()).first();
        if (!u || !u.active) return json({ ok: false, error: 'Not set up as a Picker & Packer — ask an admin to add you in Manage Users' });
        const token = genToken();
        const expires = new Date(Date.now() + 14 * 24 * 60 * 60 * 1000).toISOString();
        await env.DB.prepare('INSERT INTO tm_sessions (token, user_id, role, expires_at) VALUES (?, ?, ?, ?)')
          .bind(token, u.id, u.role, expires).run();
        return json({ ok: true, token, user: { username: u.username, role: u.role, display_name: u.display_name } });
      }

      if (request.method === 'GET' && action === 'validateSession') {
        const sessionUser = await resolveSession(request, env.DB);
        if (!sessionUser) return json({ ok: false, error: 'Invalid or expired session' }, 401);
        return json({ ok: true, user: sessionUser });
      }

      if (request.method === 'GET' && action === 'authStatus') {
        const enforced = await isEnforcementOn(env.DB);
        return json({ ok: true, enforced });
      }

      // ── ORDER-PROCESSING — customer selling price per UC order ──────
      // Body: { action:'getOrderPrices', codes:['<UC sale order code>', ...] }
      // Reads the Supabase API mirror via the get_order_prices() SQL
      // function (sums sellingPrice across a combo's component lines).
      // Returns { ok, prices: { code: { price, lines } } } — codes Supabase
      // hasn't synced yet are simply absent; the frontend shows "NA".
      // Needs SUPABASE_URL ([vars] in wrangler.toml) + SUPABASE_SECRET_KEY
      // (Worker secret — never commit it).
      if (request.method === 'POST' && act === 'getOrderPrices') {
        const codes = [...new Set(((body && body.codes) || []).map(c => String(c || '').trim()).filter(Boolean))].slice(0, 2000);
        if (!codes.length) return json({ ok: true, prices: {} });
        if (!env.SUPABASE_URL || !env.SUPABASE_SECRET_KEY) {
          return json({ ok: false, error: 'Supabase not configured on Worker (SUPABASE_URL / SUPABASE_SECRET_KEY)' }, 500);
        }
        const prices = {};
        // Chunk so a very large picklist never hits request-size limits
        for (let i = 0; i < codes.length; i += 500) {
          const resp = await fetch(env.SUPABASE_URL.replace(/\/$/, '') + '/rest/v1/rpc/get_order_prices', {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              'apikey': env.SUPABASE_SECRET_KEY,
              'Authorization': 'Bearer ' + env.SUPABASE_SECRET_KEY
            },
            body: JSON.stringify({ codes: codes.slice(i, i + 500) })
          });
          if (!resp.ok) {
            const txt = await resp.text();
            return json({ ok: false, error: 'Supabase ' + resp.status + ': ' + txt.slice(0, 300) }, 502);
          }
          const rows = await resp.json();
          (rows || []).forEach(r => {
            prices[r.sale_order_code] = { price: Number(r.selling_price), lines: r.line_count };
          });
        }
        return json({ ok: true, prices, requested: codes.length, found: Object.keys(prices).length });
      }

      // ── SHOPIFY LABELS — Order-Processing "Shopify Labels" tab ───────
      // Body: { action:'shopifyLabelLookup', order_ids:['5824788005072', ...] }
      // UC's Ekart label prints Shopify's internal order ID (= UC sale order
      // code) and one merged product line. For each ID this returns the
      // Shopify order name (#2879), its UC shipping packages (AWB, invoice,
      // SKU × qty) and the Shopify order lines (real SKUs behind UC's
      // RECO-DUMMY spare-part placeholder). IDs not synced yet are absent.
      if (request.method === 'POST' && act === 'shopifyLabelLookup') {
        const ids = [...new Set(((body && body.order_ids) || [])
          .map(x => String(x || '').replace(/\D/g, '')).filter(x => x.length >= 6))].slice(0, 1000);
        if (!ids.length) return json({ ok: true, orders: {} });
        if (!env.SUPABASE_URL || !env.SUPABASE_SECRET_KEY) {
          return json({ ok: false, error: 'Supabase not configured on Worker (SUPABASE_URL / SUPABASE_SECRET_KEY)' }, 500);
        }
        try {
          const orders = await shopifyLabelLookup(env, ids);
          return json({ ok: true, orders, requested: ids.length, found: Object.keys(orders).length });
        } catch (e) {
          return json({ ok: false, error: e.message }, 502);
        }
      }

      // ── WARRANTY CHECK (public) — /Warranty/ page ─────────────────────
      // GET ?action=warrantyLookup&order_id=… → platform, order date,
      // products and 6-month warranty status. Never returns customer
      // name / phone / address. Rate-limited per visitor IP.
      if (request.method === 'GET' && action === 'warrantyLookup') {
        const orderId = String(url.searchParams.get('order_id') || '').trim().slice(0, 40);
        if (!orderId) return json({ ok: false, error: 'Enter an order ID' }, 400);
        // Optional &platform= → format check first; a bad format returns the hint without using up the rate limit
        const plat = String(url.searchParams.get('platform') || '').trim();
        const oc = checkOrderId(plat, orderId);
        if (!oc.ok) return json({ ok: true, found: false, format_ok: false, hint: oc.hint });
        const ip = request.headers.get('CF-Connecting-IP') || 'unknown';
        if (!(await warrantyRateOk(env.DB, ip))) {
          return json({ ok: false, error: 'Too many checks — please try again in an hour.' }, 429);
        }
        try {
          // open_request: an open service request already exists for this order (no ID or details revealed)
          let openRequest = false;
          try {
            await ensureServiceRequestCols(env.DB);
            const o = await env.DB.prepare("SELECT 1 FROM warranty_claims WHERE order_key = ? AND COALESCE(status, 'new') NOT IN ('closed','not_covered') AND created_at > datetime('now','-30 days') LIMIT 1").bind(oc.order_id).first();
            openRequest = !!o;
          } catch (e) { /* ignore — the submit check still applies */ }
          return json({ ok: true, format_ok: true, order_id: oc.order_id, platform_detected: oc.platform, open_request: openRequest,
            ...(openRequest ? { open_request_message: 'A request already exists for this order. If it is yours, track it on the Track Your Request page using the mobile number you gave then.' } : {}),
            ...(await withWebsiteDeliveredAt(env, oc.order_id, await warrantyLookup(env, oc.order_id))) });
        } catch (e) {
          return json({ ok: false, error: 'Lookup failed — please try again later.' }, 502);
        }
      }

      // ── WARRANTY CLAIM (public) — /Warranty/claim/ form ─────────────
      // POST JSON { action:'warrantyClaimSubmit', name, phone, email?, order_id,
      // platform, product, issue_type, description, address, pincode, city,
      // state, consent, files:[{name,type,data(base64)}] }. Saves to D1 and
      // emails support (photos attached) + a confirmation to the customer.
      if (request.method === 'POST' && act === 'warrantyClaimSubmit') {
        const ip = request.headers.get('CF-Connecting-IP') || 'unknown';
        if (!(await warrantyRateOk(env.DB, 'claim:' + ip, 5))) {
          return json({ ok: false, error: 'Too many claims from this connection — please try again in an hour.' }, 429);
        }
        try {
          return json(await submitWarrantyClaim(env, body || {}, ip));
        } catch (e) {
          if (e.userError) return json({ ok: false, error: e.message }, 400);
          console.error('warranty claim failed:', e.message);
          return json({ ok: false, error: 'Something went wrong — please try again, or email support@tomahawk.tools.' }, 500);
        }
      }

      // ── SERVICE REQUESTS (public tracking + Customer Care "New requests") ──
      // ── TRACK MY ORDER (public, Shopify website orders) ──
      // GET ?action=orderTrack&order=2940&phone=98xxxxxxxx → status, items,
      // courier + AWB + live courier stage. Order no. AND mobile must match.
      if (request.method === 'GET' && action === 'orderTrack') {
        const ip = request.headers.get('CF-Connecting-IP') || 'unknown';
        if (!(await warrantyRateOk(env.DB, 'otrack:' + ip, 30))) {
          return json({ ok: false, error: 'Too many checks — please try again in an hour.' }, 429);
        }
        try { return json(await orderTrack(env, url.searchParams.get('order'), url.searchParams.get('phone'))); }
        catch (e) { console.error('orderTrack failed:', e.message); return json({ ok: false, error: 'Something went wrong — please try again later.' }, 500); }
      }
      // ── SHOPIFY SCOPES CHECK (public, read-only) — 04-Dec-2026 ──
      // Shows which permissions the "Tomahawk Worker" Shopify app has right
      // now. Clears the cached ~24 h token first, so newly released scopes
      // show (and start working) straight away. Returns scope names only.
      if (request.method === 'GET' && action === 'shopifyScopes') {
        const ip = request.headers.get('CF-Connecting-IP') || 'unknown';
        if (!(await warrantyRateOk(env.DB, 'sscopes:' + ip, 20))) {
          return json({ ok: false, error: 'Too many checks — please try again in an hour.' }, 429);
        }
        try { return json(await shopifyScopes(env)); }
        catch (e) { console.error('shopifyScopes failed:', e.message); return json({ ok: false, error: e.message.slice(0, 300) }, 500); }
      }
      // ── CANCEL MY ORDER (public, Shopify website orders) — 06-Nov-2026 ──
      // POST { action:'orderCancel', order:'3144', phone? | email?, reason, note? }
      // Cancels in Shopify (restock + refund if prepaid) only while no parcel
      // has been handed to the courier. See orderCancel() for the rules.
      if (request.method === 'POST' && act === 'orderCancel') {
        const ip = request.headers.get('CF-Connecting-IP') || 'unknown';
        if (!(await warrantyRateOk(env.DB, 'ocancel:' + ip, 10))) {
          return json({ ok: false, code: 'rate_limited', error: 'Too many tries — please try again in an hour, or chat with us on WhatsApp.' }, 429);
        }
        try {
          const r = await orderCancel(env, body || {});
          return json(r, r.ok ? 200 : (r.status || 400));
        } catch (e) {
          console.error('orderCancel failed:', e.message);
          return json({ ok: false, code: 'error', error: 'Something went wrong — please try again, or chat with us on WhatsApp.' }, 500);
        }
      }
      // ── REPORT A DELIVERY ISSUE (public, DRN-) — 17-Nov-2026 ──
      // POST { action:'drnLookup', order:'3101', phone? | email? } → the order's items,
      // each with state open | not_delivered | expired | reported. Submit goes to
      // warrantyClaimSubmit with request_type:'DRN'. See drnOrder().
      if (request.method === 'POST' && act === 'drnLookup') {
        const ip = request.headers.get('CF-Connecting-IP') || 'unknown';
        if (!(await warrantyRateOk(env.DB, 'drn:' + ip, 30))) {
          return json({ ok: false, code: 'rate_limited', error: 'Too many tries — please try again in an hour, or chat with us on WhatsApp.' }, 429);
        }
        try { const r = await drnLookup(env, body || {}); return json(r, r.ok ? 200 : 400); }
        catch (e) { console.error('drnLookup failed:', e.message); return json({ ok: false, code: 'error', error: 'Something went wrong — please try again later.' }, 500); }
      }
      if (request.method === 'GET' && action === 'requestTrack') {
        const ip = request.headers.get('CF-Connecting-IP') || 'unknown';
        if (!(await warrantyRateOk(env.DB, 'track:' + ip, 30))) {
          return json({ ok: false, error: 'Too many checks — please try again in an hour.' }, 429);
        }
        try { return json(await srTrack(env, url.searchParams.get('id'), url.searchParams.get('phone'))); }
        catch (e) { console.error('requestTrack failed:', e.message); return json({ ok: false, error: 'Something went wrong — please try again later.' }, 500); }
      }
      if (request.method === 'GET' && action === 'ccClaimsList') {
        await ensureServiceRequestCols(env.DB);
        const days = Math.min(365, Math.max(1, parseInt(url.searchParams.get('days') || '90', 10) || 90));
        const rows = (await env.DB.prepare(
          "SELECT claim_id, created_at, updated_at, order_id, platform, product, name, phone, email, issue_type, description, address, pincode, city, state, warranty_status, order_date, warranty_until, order_skus, file_count, status, case_id, events_json, prev_claim_id, confirmed_sku, confirmed_product, repeat_of, repeat_kind, repeat_delivered_at, request_type, issue_detail, delivered_at, line_id FROM warranty_claims WHERE created_at > datetime('now', ?) OR COALESCE(status, 'new') NOT IN ('closed','not_covered') ORDER BY created_at DESC LIMIT 500"
        ).bind('-' + days + ' days').all()).results || [];
        // Payment chip for the list (16-Nov-2026): latest advance per step →
        // 'free' (Free service) | 'pending' (a link is out) | 'paid' (all sent links paid)
        const payOf = {};
        try {
          await ensureRepairPaymentsTable(env.DB);
          const ps = (await env.DB.prepare(`SELECT claim_id, status, doc_type FROM repair_payments WHERE id IN (
              SELECT MAX(id) FROM repair_payments WHERE COALESCE(kind, 'repair') <> 'final' GROUP BY claim_id, COALESCE(kind, 'repair'))`).all()).results || [];
          ps.forEach(p => {
            const cur = payOf[p.claim_id];
            const st = p.status === 'skipped' && p.doc_type === 'waived' ? 'free' : p.status === 'pending' ? 'pending' : p.status === 'paid' ? 'paid' : null;
            if (!st) return;
            if (cur === 'free' || st === 'free') payOf[p.claim_id] = 'free';
            else if (cur === 'pending' || st === 'pending') payOf[p.claim_id] = 'pending';
            else payOf[p.claim_id] = 'paid';
          });
        } catch (e) { console.warn('ccClaimsList pay', e.message); }
        // Latest internal note per request (23-Nov-2026) — shown as a one-line note in the list
        const noteOf = {};
        try {
          const ns = (await env.DB.prepare("SELECT case_key, note, by_user, created_at FROM cc_notes WHERE id IN (SELECT MAX(id) FROM cc_notes GROUP BY case_key)").all()).results || [];
          ns.forEach(n => { noteOf[n.case_key] = { note: n.note, by: n.by_user, at: String(n.created_at || '').replace(' ', 'T') + 'Z' }; });
        } catch (e) { /* no notes table yet */ }
        const lastNote = r => [noteOf[r.claim_id], noteOf[r.prev_claim_id]].filter(Boolean).sort((x, y) => String(y.at).localeCompare(String(x.at)))[0] || null;
        return json({ ok: true, requests: rows.map(r => ({ ...r, pay: payOf[r.claim_id] || null, last_note: lastNote(r), events: srEvents(r), events_json: undefined })) });
      }
      if (request.method === 'GET' && action === 'ccClaimGet') {
        await ensureServiceRequestCols(env.DB);
        const qid = String(url.searchParams.get('claim_id') || '').trim();
        const row = await env.DB.prepare('SELECT * FROM warranty_claims WHERE claim_id = ? OR prev_claim_id = ?').bind(qid, qid).first();
        if (!row) return json({ ok: false, error: 'No such request' }, 404);
        delete row.ip;
        return json({ ok: true, request: { ...row, events: srEvents(row), events_json: undefined } });
      }
      if (request.method === 'GET' && action === 'ccClaimFiles') {
        await ensureServiceRequestCols(env.DB);
        const qid = String(url.searchParams.get('claim_id') || '').trim();
        const row = await env.DB.prepare('SELECT files_json FROM warranty_claims WHERE claim_id = ? OR prev_claim_id = ?').bind(qid, qid).first();
        if (!row) return json({ ok: false, error: 'No such request' }, 404);
        return json({ ok: true, files: await srSignedFiles(env, row) });
      }
      // ── Internal notes (20-Nov-2026): team-only, many per request / case,
      //   keyed by Request ID (manual cases: case ID). No edit / delete.
      if (action === 'ccNotesList' || act === 'ccNoteAdd') {
        await env.DB.prepare("CREATE TABLE IF NOT EXISTS cc_notes (id INTEGER PRIMARY KEY AUTOINCREMENT, case_key TEXT NOT NULL, note TEXT NOT NULL, by_user TEXT, created_at TEXT DEFAULT (datetime('now')))").run();
        await env.DB.prepare("CREATE INDEX IF NOT EXISTS idx_cc_notes_key ON cc_notes (case_key)").run();
        if (request.method === 'GET' && action === 'ccNotesList') {
          const keys = String(url.searchParams.get('keys') || '').split(',').map(function (k) { return k.trim(); }).filter(Boolean).slice(0, 5);
          if (!keys.length) return json({ ok: true, notes: [] });
          const rows = (await env.DB.prepare('SELECT id, case_key, note, by_user, created_at FROM cc_notes WHERE case_key IN (' + keys.map(function () { return '?'; }).join(',') + ') ORDER BY created_at DESC, id DESC')
            .bind(...keys).all()).results || [];
          return json({ ok: true, notes: rows });
        }
        if (request.method === 'POST' && act === 'ccNoteAdd') {
          const key = String((body && body.case_key) || '').trim().slice(0, 60);
          const note = String((body && body.note) || '').trim().slice(0, 1000);
          if (!key || !note) return json({ ok: false, error: 'Note is empty' }, 400);
          const user = authResult.user || (await resolveSession(request, env.DB));
          const who = (user && user.username) || 'admin';
          const row = await env.DB.prepare("INSERT INTO cc_notes (case_key, note, by_user) VALUES (?, ?, ?) RETURNING id, case_key, note, by_user, created_at").bind(key, note, who).first();
          return json({ ok: true, note: row });
        }
      }
      // ── RESOLUTION REMARK (02-Dec-2026) — the final verdict / resolution given
      //   to the customer. One per Request ID (manual cases: case ID), editable
      //   until closed. Required before any outward; printed on the approval sheet.
      if (action === 'ccResolutionGet' || act === 'ccResolutionSave') {
        await ensureResolutionTable(env.DB);
        if (request.method === 'GET' && action === 'ccResolutionGet') {
          const keys = String(url.searchParams.get('keys') || '').split(',').map(k => k.trim()).filter(Boolean).slice(0, 5);
          if (!keys.length) return json({ ok: true, remark: null });
          const rows = (await env.DB.prepare('SELECT case_key, remark, by_user, updated_at FROM cc_resolution WHERE case_key IN (' + keys.map(() => '?').join(',') + ')').bind(...keys).all()).results || [];
          const hit = keys.map(k => rows.filter(r => r.case_key === k)[0]).filter(Boolean)[0] || null;   // first key wins
          return json({ ok: true, remark: hit });
        }
        if (request.method === 'POST' && act === 'ccResolutionSave') {
          const key = String((body && body.case_key) || '').trim().slice(0, 60);
          const remark = String((body && body.remark) || '').trim().slice(0, 300);
          if (!key || !remark) return json({ ok: false, error: 'Remark is empty' }, 400);
          const user = authResult.user || (await resolveSession(request, env.DB));
          const who = (user && user.username) || 'admin';
          const row = await env.DB.prepare("INSERT INTO cc_resolution (case_key, remark, by_user, updated_at) VALUES (?, ?, ?, datetime('now')) " +
            "ON CONFLICT(case_key) DO UPDATE SET remark = excluded.remark, by_user = excluded.by_user, updated_at = excluded.updated_at RETURNING case_key, remark, by_user, updated_at")
            .bind(key, remark, who).first();
          return json({ ok: true, remark: row });
        }
      }
      // ── OUTWARD APPROVAL SHEET (02-Dec-2026) — Dashboard "Generate Approval".
      //   Nothing in the booking / label / gatepass flow changes: every forward
      //   shipment booked from 02-Dec-2026 that isn't on a sheet yet is listed,
      //   and Create tags them with one approval no. APR-DDMMYYNN (IST date,
      //   NN = daily serial) so the next sheet never repeats them.
      // ── Create Approval draft (04-Dec-2026): one shared draft row (key 'current') holding the
      //   wizard state as JSON — ticked shipments + typed gatepass / putaway nos. Cleared on Create.
      if (action === 'ccApprovalDraftGet' || act === 'ccApprovalDraftSave' || act === 'ccApprovalDraftDelete') {
        await env.DB.prepare("CREATE TABLE IF NOT EXISTS cc_approval_draft (k TEXT PRIMARY KEY, data_json TEXT, by_user TEXT, updated_at TEXT DEFAULT (datetime('now')))").run();
        if (request.method === 'GET') {
          const d = await env.DB.prepare("SELECT * FROM cc_approval_draft WHERE k = 'current'").first();
          let data = null; try { data = d ? JSON.parse(d.data_json || 'null') : null; } catch (e) {}
          return json({ ok: true, draft: d ? { data, by: d.by_user, updated_at: d.updated_at } : null });
        }
        if (act === 'ccApprovalDraftDelete') { await env.DB.prepare("DELETE FROM cc_approval_draft WHERE k = 'current'").run(); return json({ ok: true }); }
        const user = authResult.user || (await resolveSession(request, env.DB));
        const txt = JSON.stringify((body && body.data) || {});
        if (txt.length > 200000) return json({ ok: false, error: 'Draft too large' }, 400);
        await env.DB.prepare("INSERT INTO cc_approval_draft (k, data_json, by_user, updated_at) VALUES ('current', ?, ?, datetime('now')) " +
          "ON CONFLICT(k) DO UPDATE SET data_json = excluded.data_json, by_user = excluded.by_user, updated_at = excluded.updated_at")
          .bind(txt, (user && user.username) || 'unknown').run();
        return json({ ok: true });
      }
      if (action === 'ccApprovalPending' || act === 'ccApprovalCreate' || action === 'ccApprovalList' || action === 'ccApprovalGet') {
        await ensureDelhiveryTable(env.DB);
        await env.DB.prepare("CREATE TABLE IF NOT EXISTS cc_approvals (approval_no TEXT PRIMARY KEY, item_count INTEGER, by_user TEXT, created_at TEXT DEFAULT (datetime('now')))").run();
        // created_at is UTC — outwards from 01-Dec-2026 00:00 IST (= 30-Nov 18:30 UTC).
        // Daily cut-off 12:00 noon IST (04-Dec-2026): a sheet takes only outwards booked before the
        // latest noon (yesterday 12:00 pm → today 11:59 am, plus anything older missed). Booked after
        // noon → tomorrow's sheet. cutoff = latest 12:00 IST as D1 UTC text ("YYYY-MM-DD 06:30:00").
        const istNow = new Date(Date.now() + 330 * 60000);
        const noon = new Date(Date.UTC(istNow.getUTCFullYear(), istNow.getUTCMonth(), istNow.getUTCDate(), 6, 30, 0));
        if (istNow.getUTCHours() < 12) noon.setUTCDate(noon.getUTCDate() - 1);
        const cutoff = noon.toISOString().replace('T', ' ').slice(0, 19);
        // Anything that leaves the warehouse (04-Dec-2026): every forward shipment, and every case the
        // customer collected in person (reverse leg with handed_over_at). OUT_AT = when it went out:
        // forward → booked time, collected → hand-over time (ISO in D1, normalised with datetime()).
        // Refunds (04-Dec-2026) are only LISTED on the sheet (no gatepass / action) — their time is when
        // Shikhar approved them (else when paid). Refund approval itself stays separate, to be defined later.
        const OUT_AT = "(CASE WHEN direction = 'reverse' AND handed_over_at IS NOT NULL THEN datetime(handed_over_at) " +
          "WHEN direction = 'reverse' THEN datetime(COALESCE(refund_approved_at, refunded_at)) ELSE created_at END)";
        const OUT_ROWS = "delhivery_ok = 1 AND cancelled_at IS NULL AND COALESCE(track_stage, '') <> 'Cancelled' " +
          "AND (COALESCE(direction, 'forward') = 'forward' OR (direction = 'reverse' AND (handed_over_at IS NOT NULL " +
          "OR refund_approved_at IS NOT NULL OR refunded_at IS NOT NULL)))";
        const PENDING_SQL = "SELECT *, " + OUT_AT + " AS out_at FROM delhivery_orders WHERE " + OUT_ROWS + " AND approval_no IS NULL " +
          "AND " + OUT_AT + " >= '2026-11-30 18:30:00' AND " + OUT_AT + " < '" + cutoff + "'";
        const clean = r => { const o = Object.assign({}, r); delete o.refund_token_hash; return o; };
        // Resolution remark per row: Request ID, else the case (reverse) ID, else its own ID
        const withRes = async rows => {
          await ensureResolutionTable(env.DB);
          const keys = [...new Set(rows.flatMap(r => [r.claim_id, r.linked_order_id, r.order_id, r.prev_order_id]).filter(Boolean))];
          const map = {};
          for (let i = 0; i < keys.length; i += 90) {
            const part = keys.slice(i, i + 90);
            const rs = (await env.DB.prepare('SELECT case_key, remark FROM cc_resolution WHERE case_key IN (' + part.map(() => '?').join(',') + ')').bind(...part).all()).results || [];
            rs.forEach(x => { map[x.case_key] = x.remark; });
          }
          return rows.map(r => { const o = clean(r); o.resolution = map[r.claim_id] || map[r.linked_order_id] || map[r.order_id] || map[r.prev_order_id] || null; return o; });
        };
        if (request.method === 'GET' && action === 'ccApprovalPending') {
          const rows = (await env.DB.prepare(PENDING_SQL + ' ORDER BY out_at ASC').all()).results || [];
          return json({ ok: true, orders: await withRes(rows), cutoff });
        }
        // Analysis page (04-Dec-2026): every approval sheet, every outward since 02-Dec
        // (approved or still pending), and every refund with its approval trail.
        if (request.method === 'GET' && action === 'ccApprovalList') {
          const approvals = (await env.DB.prepare('SELECT * FROM cc_approvals ORDER BY created_at').all()).results || [];
          const out = (await env.DB.prepare("SELECT id, order_id, claim_id, job_type, direction, handed_over_at, refund_approved_at, refunded_at, refund_approved_amount, " + OUT_AT + " AS out_at, approval_no, gatepass_no, putaway_no, payload_json FROM delhivery_orders " +
            "WHERE " + OUT_ROWS + " AND (approval_no IS NOT NULL OR " + OUT_AT + " >= '2026-11-30 18:30:00') ORDER BY out_at").all()).results || [];
          const outwards = out.map(r => {
            let sh = {}; try { sh = (JSON.parse(r.payload_json || '{}').shipments || [])[0] || {}; } catch (e) {}
            // created_at here = when it went out (booked, or collected by the customer)
            return { id: r.id, order_id: r.order_id, claim_id: r.claim_id, job_type: r.job_type, direction: r.direction || 'forward', created_at: r.out_at,
              handed_over_at: r.handed_over_at, refund_approved_at: r.refund_approved_at, refunded_at: r.refunded_at, refund_approved_amount: r.refund_approved_amount,
              approval_no: r.approval_no, gatepass_no: r.gatepass_no, putaway_no: r.putaway_no, name: sh.name || '',
              sku: String(sh.products_desc || '').replace(/^[A-Za-z ]+\s-\s/, '').split(' - ')[0], qty: sh.quantity || '' };
          });
          const refunds = (await env.DB.prepare("SELECT order_id, claim_id, created_at, received_at, refund_approved_amount, refund_approved_by, refund_approved_at, " +
            "bank_submitted_at, refunded_at, refunded_by, refund_utr FROM delhivery_orders WHERE direction = 'reverse' AND delhivery_ok = 1 " +
            "AND (resolution = 'refund' OR refunded_at IS NOT NULL OR refund_approved_at IS NOT NULL) ORDER BY created_at").all()).results || [];
          return json({ ok: true, approvals, outwards, refunds, cutoff });
        }
        // Dashboard ?apr=APR-… → reprint one sheet
        if (request.method === 'GET' && action === 'ccApprovalGet') {
          const no = String(url.searchParams.get('no') || '').trim();
          const apr = await env.DB.prepare('SELECT * FROM cc_approvals WHERE approval_no = ?').bind(no).first();
          if (!apr) return json({ ok: false, error: 'Approval not found' }, 404);
          const rows = (await env.DB.prepare('SELECT * FROM delhivery_orders WHERE approval_no = ? ORDER BY created_at ASC').bind(no).all()).results || [];
          return json({ ok: true, approval: apr, orders: await withRes(rows) });
        }
        if (request.method === 'POST' && act === 'ccApprovalCreate') {
          const ids = ((body && body.ids) || []).map(Number).filter(n => n > 0).slice(0, 300);
          if (!ids.length) return json({ ok: false, error: 'Nothing to approve' }, 400);
          const user = authResult.user || (await resolveSession(request, env.DB));
          const who = (user && user.username) || 'admin';
          // Next daily serial (IST date)
          const ist = istNow;
          const dd = String(ist.getUTCDate()).padStart(2, '0'), mm = String(ist.getUTCMonth() + 1).padStart(2, '0'), yy = String(ist.getUTCFullYear()).slice(2);
          const prefix = 'APR-' + dd + mm + yy;
          const last = await env.DB.prepare('SELECT approval_no FROM cc_approvals WHERE approval_no LIKE ? ORDER BY approval_no DESC LIMIT 1').bind(prefix + '%').first();
          const nn = last ? (parseInt(String(last.approval_no).slice(prefix.length), 10) || 0) + 1 : 1;
          const no = prefix + String(nn).padStart(2, '0');
          // Tag only rows still pending — a row put on another sheet meanwhile is skipped.
          const marks = ids.map(() => '?').join(',');
          // Gatepass no. per row (Replacement / FOC) — { "<id>": "GP…" }; the Dashboard requires them.
          const gps = (body && body.gatepasses) || {};
          await env.DB.prepare('UPDATE delhivery_orders SET approval_no = ? WHERE id IN (' + marks + ') AND approval_no IS NULL AND ' + OUT_ROWS + ' AND ' + OUT_AT + ' < ?').bind(no, ...ids, cutoff).run();
          // Create Approval wizard (04-Dec-2026) sends details { "<id>": { gp, putaway } }; older callers send gatepasses only.
          const det = (body && body.details) || {};
          Object.keys(det).forEach(id => { if (det[id] && det[id].gp && !gps[id]) gps[id] = det[id].gp; });
          const gpStmts = Object.keys(gps).map(Number).filter(id => ids.indexOf(id) !== -1 && String(gps[id] || '').trim())
            .map(id => env.DB.prepare('UPDATE delhivery_orders SET gatepass_no = ? WHERE id = ? AND approval_no = ?').bind(String(gps[id]).trim().slice(0, 40), id, no))
            .concat(Object.keys(det).map(Number).filter(id => ids.indexOf(id) !== -1 && String((det[id] || {}).putaway || '').trim())
              .map(id => env.DB.prepare('UPDATE delhivery_orders SET putaway_no = ? WHERE id = ? AND approval_no = ?').bind(String(det[id].putaway).trim().slice(0, 40), id, no)));
          if (gpStmts.length) await env.DB.batch(gpStmts);
          const rows = (await env.DB.prepare('SELECT * FROM delhivery_orders WHERE approval_no = ? ORDER BY created_at ASC').bind(no).all()).results || [];
          if (!rows.length) return json({ ok: false, error: 'These shipments are already on another approval' }, 409);
          await env.DB.prepare('INSERT INTO cc_approvals (approval_no, item_count, by_user) VALUES (?, ?, ?)').bind(no, rows.length, who).run();
          try { await env.DB.prepare("DELETE FROM cc_approval_draft WHERE k = 'current'").run(); } catch (e) { /* no draft table yet */ }
          return json({ ok: true, approval_no: no, by: who, orders: await withRes(rows) });
        }
      }
      // ── MAIL BOT — Customer Care → Bot Replies (25-Nov-2026). See mbRun().
      if (request.method === 'GET' && action === 'mailBotList') {
        const days = Math.min(120, Math.max(1, parseInt(url.searchParams.get('days') || '31', 10) || 31));
        return json(await mbList(env, days));
      }
      // All open Zoho email cases (25-Nov-2026) — Bot Replies "All tickets" card
      // Full conversation of one Zoho ticket — every mail in and out (25-Nov-2026)
      if (request.method === 'GET' && action === 'mailBotThread') {
        try { return json(await mbThread(env, String(url.searchParams.get('ticket') || '').replace(/:\d+$/, ''))); }
        catch (e) { return json({ ok: false, error: e.message }, 500); }
      }
      if (request.method === 'GET' && action === 'mailBotZohoOpen') {
        return json(await mbZohoOpen(env));
      }
      // Team-written replies (25-Nov-2026): refine with AI · learn (lesson + reason) · lessons list
      if (request.method === 'POST' && act === 'mailBotRefine') {
        try { return json(await mbRefine(env, body || {})); } catch (e) { return json({ ok: false, error: e.message }, 500); }
      }
      if (request.method === 'POST' && act === 'mailBotRedraft') {
        try { return json(await mbRedraft(env, body || {})); } catch (e) { return json({ ok: false, error: e.message }, 500); }
      }
      if (request.method === 'POST' && act === 'mailBotLearn') {
        return json(await mbLearn(env, authResult.user || (await resolveSession(request, env.DB)), body || {}));
      }
      if (request.method === 'GET' && action === 'mailBotLessons') {
        await mbEnsureLessons(env.DB);
        const r = await env.DB.prepare('SELECT * FROM bot_lessons ORDER BY id DESC LIMIT 300').all();
        return json({ ok: true, lessons: r.results || [] });
      }
      if (request.method === 'POST' && act === 'mailBotLessonDelete') {
        await mbEnsureLessons(env.DB);
        await env.DB.prepare('DELETE FROM bot_lessons WHERE id = ?').bind(parseInt(body && body.id, 10) || 0).run();
        return json({ ok: true });
      }
      if (request.method === 'POST' && act === 'mailBotRate') {
        await ensureMailBotTable(env.DB);
        const id = parseInt(body && body.id, 10);
        const rating = ['good', 'average', 'bad', ''].includes(body && body.rating) ? body.rating : null;
        if (!id || rating === null) return json({ ok: false, error: 'Bad rating' }, 400);
        const note = String((body && body.note) || '').trim().slice(0, 500);
        // Average / Bad need a reason — that's what the reply gets improved from (25-Nov-2026)
        if ((rating === 'average' || rating === 'bad') && note.length < 3) return json({ ok: false, error: 'Add a note — what should be better in this reply?' }, 400);
        const user = authResult.user || (await resolveSession(request, env.DB));
        const who = (user && user.username) || 'admin';
        const row = await env.DB.prepare(`UPDATE bot_reply_log SET rating = ?, rating_note = ?, rated_by = ?, rated_at = datetime('now')
          WHERE id = ? RETURNING id, rating, rating_note, rated_by, rated_at`).bind(rating || null, note, rating || note ? who : null, id).first();
        return json(row ? { ok: true, row } : { ok: false, error: 'Not found' }, row ? 200 : 404);
      }
      if (request.method === 'POST' && act === 'mailBotSettings') {
        const s = await mbGetSettings(env);
        if (body && MB_MODES.includes(body.mode)) s.mode = body.mode;
        if (body && Array.isArray(body.test_emails)) s.test_emails = body.test_emails.map(x => String(x).trim().toLowerCase()).filter(validEmail).slice(0, 10);
        if (body && typeof body.signature_html === 'string') s.signature_html = mbCleanSignature(body.signature_html);
        await mbSaveSettings(env, s);
        return json({ ok: true, settings: mbPublicSettings(s) });
      }
      // Reply texts: list (with per-version ratings + notes), save a new version, AI suggestion
      if (request.method === 'GET' && action === 'mailBotTemplates') {
        return json(await mbTemplateOverview(env));
      }
      if (request.method === 'POST' && act === 'mailBotTemplateSave') {
        const user = authResult.user || (await resolveSession(request, env.DB));
        return json(await mbSaveTemplate(env, String((body && body.template) || ''), String((body && body.body) || ''), (body && body.source) || 'edit', (user && user.username) || 'admin'));
      }
      if (request.method === 'POST' && act === 'mailBotSuggest') {
        try { return json(await mbSuggestTemplate(env, String((body && body.template) || ''))); }
        catch (e) { return json({ ok: false, error: e.message }, 500); }
      }
      if (request.method === 'POST' && act === 'mailBotSend') {
        try {
          const r = await mbManualSend(env, authResult.user || (await resolveSession(request, env.DB)), body || {});
          return json(r, r.ok ? 200 : 400);
        } catch (e) { return json({ ok: false, error: e.message }, 500); }
      }
      if (request.method === 'POST' && act === 'mailBotRunNow') {
        try { return json(await mbRun(env, { max: 8 })); }   // manual click: a bigger batch than the cron
        catch (e) { return json({ ok: false, error: e.message }, 500); }
      }
      if (request.method === 'POST' && act === 'mailBotTest') {
        try { return json(await mbTestTicket(env, body && body.ticket)); }
        catch (e) { return json({ ok: false, error: e.message }, 500); }
      }
      if (request.method === 'POST' && act === 'ccDrnToWrn') {
        const user = authResult.user || (await resolveSession(request, env.DB));
        if (!user) return json({ ok: false, error: 'Please log in again' }, 401);
        const r = await srDrnToWrn(env, user, body || {});
        return json(r, r.ok ? 200 : 400);
      }
      if (request.method === 'POST' && act === 'ccClaimVerify') {
        const user = authResult.user || (await resolveSession(request, env.DB));
        if (!user) return json({ ok: false, error: 'Please log in again' }, 401);
        const r = await srVerify(env, user, body || {});
        return json(r, r.ok ? 200 : 400);
      }
      if (request.method === 'POST' && act === 'ccClaimAction') {
        const user = authResult.user || (await resolveSession(request, env.DB));
        if (!user) return json({ ok: false, error: 'Please log in again' }, 401);
        const r = await srAction(env, user, body || {});
        return json(r, r.ok ? 200 : 400);
      }
      // ── Invoice re-upload (29-Oct-2026) — see srInvoiceRequest / srInvoiceUpload ──
      if (request.method === 'POST' && act === 'ccInvoiceRequest') {
        const user = authResult.user || (await resolveSession(request, env.DB));
        if (!user) return json({ ok: false, error: 'Please log in again' }, 401);
        const r = await srInvoiceRequest(env, user, body || {});
        return json(r, r.ok ? 200 : 400);
      }
      // ── Customer Care → Shopify Orders (16-Nov-2026): Delhivery / Ekart shipments + RTO with reason ──
      if (request.method === 'GET' && action === 'shopShipList') {
        try { return json(await shopShipList(env)); }
        catch (e) { console.error('shopShipList:', e.message); return json({ ok: false, error: e.message }, 500); }
      }
      if (request.method === 'POST' && act === 'shopShipRefresh') {
        try { const r = await shopShipRefresh(env, true, !!(body || {}).trackOnly); return json({ ok: true, ...r }); }
        catch (e) { console.error('shopShipRefresh:', e.message); return json({ ok: false, error: e.message }, 500); }
      }
      if (request.method === 'POST' && act === 'shopShipReceived') {
        const user = authResult.user || (await resolveSession(request, env.DB));
        if (!user) return json({ ok: false, error: 'Please log in again' }, 401);
        await ensureShopShipTable(env.DB);
        const awb = String((body || {}).awb || '').trim();
        if (!awb) return json({ ok: false, error: 'awb required' }, 400);
        const r = (body || {}).undo
          ? await env.DB.prepare('UPDATE shopify_shipments SET received_at = NULL, received_by = NULL WHERE awb = ?').bind(awb).run()
          : await env.DB.prepare('UPDATE shopify_shipments SET received_at = COALESCE(received_at, ?), received_by = COALESCE(received_by, ?) WHERE awb = ?')
              .bind(new Date().toISOString(), user.username || 'unknown', awb).run();
        if (!r.meta || !r.meta.changes) return json({ ok: false, error: 'No shipment with that AWB' }, 404);
        return json({ ok: true });
      }
      // ── Customer Care Analysis (04-Nov-2026): raw rows since ?from=YYYY-MM-DD; the page does the maths ──
      if (request.method === 'GET' && action === 'ccAnalyticsData') {
        try {
          await ensureServiceRequestCols(env.DB); await ensureDelhiveryTable(env.DB);
          const from = /^\d{4}-\d{2}-\d{2}$/.test(url.searchParams.get('from') || '') ? url.searchParams.get('from') : '2020-01-01';
          const claims = (await env.DB.prepare(`SELECT claim_id, prev_claim_id, created_at, status, platform, warranty_status,
              COALESCE(NULLIF(confirmed_sku, ''), NULLIF(confirmed_product, ''), product) AS product, issue_type, case_id, close_reason, closed_at, fb_rating, fb_recommend
            FROM warranty_claims WHERE created_at >= ? OR closed_at >= ? ORDER BY created_at`).bind(from, from).all()).results || [];
          const orders = (await env.DB.prepare(`SELECT order_id, claim_id, courier, direction, job_type, created_at, track_stage, received_at, delivered_at,
              repair_done_at, cancelled_at, reattempts, esc_raised_at, linked_order_id, self_courier,
              CAST(json_extract(scan_info, '$.picked') AS INTEGER) AS picked_ms
            FROM delhivery_orders WHERE delhivery_ok = 1 AND (created_at >= ? OR delivered_at >= ?) ORDER BY created_at`).bind(from, from).all()).results || [];
          return json({ ok: true, from, claims, orders, now: new Date().toISOString() });
        } catch (e) { console.error('ccAnalyticsData:', e.message); return json({ ok: false, error: e.message }, 500); }
      }
      // ── Customer feedback page (04-Nov-2026) — see srFeedbackRowForToken / srFeedbackSubmit ──
      if (request.method === 'GET' && action === 'feedbackInfo') {
        const ip = request.headers.get('CF-Connecting-IP') || 'unknown';
        if (!(await warrantyRateOk(env.DB, 'fbinfo:' + ip, 30))) return json({ ok: false, error: 'Too many tries — please try again in an hour.' }, 429);
        const r = await srFeedbackRowForToken(env.DB, url.searchParams.get('t') || '');
        if (r.error) return json({ ok: false, error: r.error });
        return json({ ok: true, claim_id: r.row.claim_id, product: r.row.confirmed_sku || r.row.product || '',
          first_name: String(r.row.name || '').trim().split(/\s+/)[0] || '', closed_reason: r.row.close_reason || '',
          already_given: !!r.row.fb_at });
      }
      if (request.method === 'POST' && act === 'feedbackSubmit') {
        const ip = request.headers.get('CF-Connecting-IP') || 'unknown';
        if (!(await warrantyRateOk(env.DB, 'fbup:' + ip, 10))) return json({ ok: false, error: 'Too many tries — please try again in an hour.' }, 429);
        try { const r = await srFeedbackSubmit(env, body || {}); return json(r, r.ok ? 200 : 400); }
        catch (e) { console.error('feedback submit failed:', e.message); return json({ ok: false, error: 'Something went wrong — please try again.' }, 500); }
      }
      // ── Close a request with a reason (04-Nov-2026) — see srCloseRequest ──
      if (request.method === 'POST' && act === 'ccCloseRequest') {
        const user = authResult.user || (await resolveSession(request, env.DB));
        if (!user) return json({ ok: false, error: 'Please log in again' }, 401);
        try { const r = await srCloseRequest(env, user, body || {}); return json(r, r.ok || r.needs_confirm ? 200 : 400); }
        catch (e) { console.error('ccCloseRequest:', e.message); return json({ ok: false, error: e.message }, 502); }
      }
      // ── Photos / video re-upload (04-Nov-2026) — see srMediaRequest / srMediaUpload ──
      if (request.method === 'POST' && act === 'ccMediaRequest') {
        const user = authResult.user || (await resolveSession(request, env.DB));
        if (!user) return json({ ok: false, error: 'Please log in again' }, 401);
        const r = await srMediaRequest(env, user, body || {});
        return json(r, r.ok ? 200 : 400);
      }
      if (request.method === 'GET' && action === 'mediaUploadInfo') {
        const ip = request.headers.get('CF-Connecting-IP') || 'unknown';
        if (!(await warrantyRateOk(env.DB, 'medinfo:' + ip, 30))) return json({ ok: false, error: 'Too many tries — please try again in an hour.' }, 429);
        const r = await srMediaRowForToken(env.DB, url.searchParams.get('t') || '');
        if (r.error) return json({ ok: false, error: r.error });
        return json({ ok: true, claim_id: r.row.claim_id, product: r.row.confirmed_sku || r.row.product || '',
          first_name: String(r.row.name || '').trim().split(/\s+/)[0] || '',
          max_photos: MED_MAX_PHOTOS, max_videos: MED_MAX_VIDEOS, max_photo_mb: 10, max_video_mb: 25 });
      }
      if (request.method === 'POST' && act === 'mediaUploadSubmit') {
        const ip = request.headers.get('CF-Connecting-IP') || 'unknown';
        if (!(await warrantyRateOk(env.DB, 'medup:' + ip, 10))) return json({ ok: false, error: 'Too many tries — please try again in an hour.' }, 429);
        try {
          const r = await srMediaUpload(env, body || {});
          return json(r, r.ok ? 200 : 400);
        } catch (e) {
          console.error('media upload failed:', e.message);
          return json({ ok: false, error: 'Something went wrong — please try again.' }, 500);
        }
      }
      if (request.method === 'GET' && action === 'invoiceUploadInfo') {
        const ip = request.headers.get('CF-Connecting-IP') || 'unknown';
        if (!(await warrantyRateOk(env.DB, 'invinfo:' + ip, 30))) return json({ ok: false, error: 'Too many tries — please try again in an hour.' }, 429);
        const r = await srInvoiceRowForToken(env.DB, url.searchParams.get('t') || '');
        if (r.error) return json({ ok: false, error: r.error });
        return json({ ok: true, claim_id: r.row.claim_id, product: r.row.product || '', note: r.row.inv_request_note || '',
          first_name: String(r.row.name || '').trim().split(/\s+/)[0] || '' });
      }
      if (request.method === 'POST' && act === 'invoiceUploadSubmit') {
        const ip = request.headers.get('CF-Connecting-IP') || 'unknown';
        if (!(await warrantyRateOk(env.DB, 'invup:' + ip, 10))) return json({ ok: false, error: 'Too many tries — please try again in an hour.' }, 429);
        try {
          const r = await srInvoiceUpload(env, body || {});
          return json(r, r.ok ? 200 : 400);
        } catch (e) {
          console.error('invoice upload failed:', e.message);
          return json({ ok: false, error: 'Something went wrong — please try again.' }, 500);
        }
      }

      // ── Customer Care Dashboard change counter (one row read) ──
      if (request.method === 'GET' && action === 'ccVersion') {
        try { return json({ ok: true, v: await ccVersion(env.DB) }); }
        catch (e) { console.error('ccVersion:', e.message); return json({ ok: false, error: e.message }, 500); }
      }

      // ── Repair payments (Zoho Books advances + final invoice, Razorpay link) ──
      if (request.method === 'GET' && action === 'ccPaymentInfo') {
        try { return json(await rpSetupInfo(env)); }
        catch (e) { console.error('ccPaymentInfo:', e.message); return json({ ok: false, error: e.message }, 502); }
      }
      if (request.method === 'GET' && action === 'ccPaymentGet') {
        try { return json(await rpGet(env, String(url.searchParams.get('claim_id') || '').trim(), url.searchParams.get('refresh') === '1')); }
        catch (e) { console.error('ccPaymentGet:', e.message); return json({ ok: false, error: e.message }, 500); }
      }
      if (request.method === 'GET' && action === 'ccLogisticsQuote') {
        try {
          const q = k => url.searchParams.get(k);
          return json(await lqQuote(env, String(q('claim_id') || '').trim(),
            { weight: q('weight'), length: q('length'), width: q('width'), height: q('height') }));
        } catch (e) { console.error('ccLogisticsQuote:', e.message); return json({ ok: false, error: e.message }, 502); }
      }
      if (request.method === 'POST' && act === 'ccPaymentVoid') {
        const user = authResult.user || (await resolveSession(request, env.DB));
        if (!user) return json({ ok: false, error: 'Please log in again' }, 401);
        try { const r = await rpVoid(env, user, String((body || {}).claim_id || '').trim(), (body || {}).kind); return json(r, r.ok ? 200 : 400); }
        catch (e) { console.error('ccPaymentVoid:', e.message); return json({ ok: false, error: e.message }, 502); }
      }
      if (request.method === 'POST' && act === 'ccPaymentSkipRepair') {
        const user = authResult.user || (await resolveSession(request, env.DB));
        if (!user) return json({ ok: false, error: 'Please log in again' }, 401);
        try { const r = await rpSkipRepair(env, user, String((body || {}).claim_id || '').trim(), String((body || {}).reason || ''), !!(body || {}).undo); return json(r, r.ok ? 200 : 400); }
        catch (e) { console.error('ccPaymentSkipRepair:', e.message); return json({ ok: false, error: e.message }, 500); }
      }
      // Free service (16-Nov-2026) — Admin / Shikhar only (checked inside rpWaive)
      if (request.method === 'POST' && act === 'ccPaymentWaive') {
        const user = authResult.user || (await resolveSession(request, env.DB));
        if (!user) return json({ ok: false, error: 'Please log in again' }, 401);
        try { const r = await rpWaive(env, user, String((body || {}).claim_id || '').trim(), String((body || {}).reason || ''), !!(body || {}).undo); return json(r, r.ok ? 200 : (r.forbidden ? 403 : 400)); }
        catch (e) { console.error('ccPaymentWaive:', e.message); return json({ ok: false, error: e.message }, 500); }
      }
      if (request.method === 'POST' && act === 'ccPaymentFinal') {
        const user = authResult.user || (await resolveSession(request, env.DB));
        if (!user) return json({ ok: false, error: 'Please log in again' }, 401);
        try { const r = await rpFinal(env, user, String((body || {}).claim_id || '').trim()); return json(r, r.ok ? 200 : 400); }
        catch (e) { console.error('ccPaymentFinal:', e.message); return json({ ok: false, error: e.message }, 502); }
      }
      if (request.method === 'POST' && act === 'ccPaymentCreate') {
        const user = authResult.user || (await resolveSession(request, env.DB));
        if (!user) return json({ ok: false, error: 'Please log in again' }, 401);
        try { const r = await rpCreate(env, user, body || {}); return json(r, r.ok ? 200 : 400); }
        catch (e) { console.error('ccPaymentCreate:', e.message); return json({ ok: false, error: e.message }, 502); }
      }

      // ── Shikhar's Care Desk → us (server-to-server, X-Care-Key) ──
      if (request.method === 'POST' && act === 'externalPickupRecord') {
        if (!careKeyOk(request, env)) return json({ ok: false, error: 'Invalid or missing X-Care-Key' }, 401);
        try { const r = await externalPickupRecord(env, body || {}); return json(r, r.ok ? 200 : 400); }
        catch (e) { console.error('externalPickupRecord failed:', e.message); return json({ ok: false, error: 'Server error' }, 500); }
      }
      if (request.method === 'GET' && action === 'warrantyRegistrations') {
        if (!careKeyOk(request, env)) return json({ ok: false, error: 'Invalid or missing X-Care-Key' }, 401);
        const days = Math.min(365, Math.max(1, parseInt(url.searchParams.get('days') || '90', 10) || 90));
        return json(await listWarrantyRegistrations(env, days));
      }

      // ── Product registration form (public, tomahawk.tools) ──
      if (request.method === 'POST' && act === 'warrantyRegister') {
        const ip = request.headers.get('CF-Connecting-IP') || 'unknown';
        if (!(await warrantyRateOk(env.DB, 'reg:' + ip, 5))) {
          return json({ ok: false, error: 'Too many registrations from this connection — please try again in an hour.' }, 429);
        }
        try { return json(await submitWarrantyRegistration(env, body || {}, ip)); }
        catch (e) {
          if (e.userError) return json({ ok: false, error: e.message }, 400);
          console.error('warranty registration failed:', e.message);
          return json({ ok: false, error: 'Something went wrong — please try again, or email support@tomahawk.tools.' }, 500);
        }
      }

      // ── Phone Scanner App — list Picker & Packer accounts to tap-pick from ──
      if (request.method === 'GET' && action === 'scannerListPickers') {
        const rows = await env.DB.prepare(
          "SELECT username, display_name FROM tm_users WHERE role = 'picker_packer' AND active = 1 ORDER BY username ASC"
        ).all();
        return json({ ok: true, users: rows.results || [] });
      }

      // ── ADMIN — user management (always gated, see checkAuth) ────
      if (request.method === 'POST' && act === 'adminListUsers') {
        const rows = await env.DB.prepare(
          'SELECT id, username, role, display_name, email, active, allowed_apps, created_at FROM tm_users ORDER BY username ASC'
        ).all();
        const users = (rows.results || []).map(u => ({
          ...u,
          // Surface "Custom" as the displayed role whenever an app
          // allow-list is set, regardless of the underlying stored role
          // (always 'manager' for custom users — see adminCreateUser).
          displayRole: u.allowed_apps ? 'custom' : u.role,
          allowedApps: u.allowed_apps ? JSON.parse(u.allowed_apps) : null
        }));
        return json({ ok: true, users });
      }
      if (request.method === 'POST' && act === 'adminCreateUser') {
        const { username, password, role, display_name, allowed_apps, email } = body;
        if (!username || !password || !role) return json({ ok: false, error: 'username, password, role required' });
        const validRoles = ['admin', 'manager', 'viewer', 'picker_packer', 'custom'];
        if (!validRoles.includes(role)) return json({ ok: false, error: 'Invalid role' });
        // "Custom" isn't a real permission tier — it's a Manager-level
        // account (full use of whatever apps it's allowed into) with an
        // app allow-list layered on top. Everywhere else in this file
        // (ACTION_TIERS, roleAllowed) only ever sees 'manager'.
        const actualRole = role === 'custom' ? 'manager' : role;
        const appsJson = role === 'custom' ? JSON.stringify(Array.isArray(allowed_apps) ? allowed_apps : []) : null;
        const salt = genSalt();
        const hash = await hashPassword(password, salt);
        try {
          await env.DB.prepare(
            'INSERT INTO tm_users (username, password_hash, salt, role, display_name, allowed_apps, email) VALUES (?, ?, ?, ?, ?, ?, ?)'
          ).bind(String(username).toLowerCase().trim(), hash, salt, actualRole, display_name || '', appsJson, String(email || '').trim()).run();
          return json({ ok: true });
        } catch (e) {
          return json({ ok: false, error: 'Username already exists' });
        }
      }
      if (request.method === 'POST' && act === 'adminUpdateUser') {
        const { id, role, display_name, active, allowed_apps, username, email } = body;
        if (!id) return json({ ok: false, error: 'id required' });

        // Optional username change — same normalisation as adminCreateUser,
        // and refuse if another account already has it (username is UNIQUE).
        let newUsername = null;
        if (username != null) {
          newUsername = String(username).toLowerCase().trim();
          if (!newUsername) return json({ ok: false, error: 'Username cannot be empty' });
          const clash = await env.DB.prepare('SELECT id FROM tm_users WHERE username = ? AND id != ?').bind(newUsername, id).first();
          if (clash) return json({ ok: false, error: 'Username already exists' });
        }
        // Optional email change — '' is allowed (clears it); undefined leaves it alone.
        const newEmail = email != null ? String(email).trim() : null;

        let actualRole = null;
        let appsJsonToSet; // undefined = leave allowed_apps untouched
        if (role) {
          const validRoles = ['admin', 'manager', 'viewer', 'picker_packer', 'custom'];
          if (!validRoles.includes(role)) return json({ ok: false, error: 'Invalid role' });
          if (role === 'custom') {
            actualRole = 'manager';
            appsJsonToSet = JSON.stringify(Array.isArray(allowed_apps) ? allowed_apps : []);
          } else {
            actualRole = role;
            appsJsonToSet = null; // switching to a standard role clears any app restriction
          }
        } else if (allowed_apps !== undefined) {
          // Editing just the app list for an already-custom user.
          appsJsonToSet = JSON.stringify(Array.isArray(allowed_apps) ? allowed_apps : []);
        }

        await env.DB.prepare(`
          UPDATE tm_users SET
            role = COALESCE(?, role),
            display_name = COALESCE(?, display_name),
            active = COALESCE(?, active),
            username = COALESCE(?, username),
            email = COALESCE(?, email)
          WHERE id = ?
        `).bind(actualRole, display_name != null ? display_name : null, active != null ? (active ? 1 : 0) : null, newUsername, newEmail, id).run();

        if (appsJsonToSet !== undefined) {
          await env.DB.prepare('UPDATE tm_users SET allowed_apps = ? WHERE id = ?').bind(appsJsonToSet, id).run();
        }

        if (active === false || active === 0) {
          await env.DB.prepare('DELETE FROM tm_sessions WHERE user_id = ?').bind(id).run();
        }
        return json({ ok: true });
      }
      if (request.method === 'POST' && act === 'adminResetPassword') {
        const { id, newPassword } = body;
        if (!id || !newPassword) return json({ ok: false, error: 'id and newPassword required' });
        const salt = genSalt();
        const hash = await hashPassword(newPassword, salt);
        await env.DB.prepare('UPDATE tm_users SET password_hash = ?, salt = ? WHERE id = ?').bind(hash, salt, id).run();
        await env.DB.prepare('DELETE FROM tm_sessions WHERE user_id = ?').bind(id).run();
        return json({ ok: true });
      }
      if (request.method === 'POST' && act === 'adminDeleteUser') {
        const { id } = body;
        if (!id) return json({ ok: false, error: 'id required' });
        await env.DB.batch([
          env.DB.prepare('DELETE FROM tm_sessions WHERE user_id = ?').bind(id),
          env.DB.prepare('DELETE FROM tm_users WHERE id = ?').bind(id)
        ]);
        return json({ ok: true });
      }
      if (request.method === 'POST' && act === 'adminSetEnforcement') {
        const { enabled } = body;
        await env.DB.prepare(`
          INSERT INTO tm_settings (key, value) VALUES ('enforce_auth', ?)
          ON CONFLICT(key) DO UPDATE SET value = excluded.value
        `).bind(enabled ? '1' : '0').run();
        return json({ ok: true, enforced: !!enabled });
      }

      // ── GET routes ────────────────────────────────────────
      // ── INSTAMART — all im* actions (see handleInstamart at file end) ──
      const imResponse = await handleInstamart(request.method, act, url, body, env);
      if (imResponse) return imResponse;

      // ── STOCK ALERT — WhatsApp out-of-stock alerts (admin only) ──
      // waAlertStatus: settings, last check/send, and the current list.
      if (request.method === 'GET' && action === 'waAlertStatus') {
        try {
          await ensureWaAlertTables(env.DB);
          const parse = v => { try { return v ? JSON.parse(v) : null; } catch (e) { return null; } };
          const list = await computeOosList(env);
          let lowList = [], lowError = null;
          try { lowList = await computeLowList(env); } catch (e) { lowError = e.message; }
          return json({
            ok: true,
            enabled: (await saGetSetting(env.DB, 'wa_alerts_enabled')) !== '0',
            recipients: parseWaRecipients(await saGetSetting(env.DB, 'wa_recipients')),
            tokenSet: !!env.META_WA_TOKEN,
            lastCheck: parse(await saGetSetting(env.DB, 'wa_last_check')),
            lastSent: parse(await saGetSetting(env.DB, 'wa_last_sent')),
            current: list, preview: formatOosList(list),
            low: { lastCheck: parse(await saGetSetting(env.DB, 'wa_low_last_check')), lastSent: parse(await saGetSetting(env.DB, 'wa_low_last_sent')),
                   current: lowList, error: lowError },
            templates: await getWaTemplateStatuses(env).catch(e => ({ _error: e.message })),
            history: ((await env.DB.prepare('SELECT at, kind, count, reason, sent_ok, sent_total, errors FROM sa_wa_history ORDER BY id DESC LIMIT 30').all()).results) || []
          });
        } catch (err) {
          return json({ ok: false, error: err.message });
        }
      }

      // waAlertSave: on/off switch + recipient numbers (max 5).
      if (request.method === 'POST' && act === 'waAlertSave') {
        await ensureWaAlertTables(env.DB);
        const recipients = parseWaRecipients(body && body.recipients);
        await saSetSetting(env.DB, 'wa_recipients', recipients.join(','));
        await saSetSetting(env.DB, 'wa_alerts_enabled', body && body.enabled === false ? '0' : '1');
        return json({ ok: true, recipients, enabled: !(body && body.enabled === false) });
      }

      // waCreateTemplates: one-time creation of stock_alert_l1…l10 on Meta.
      if (request.method === 'POST' && act === 'waCreateTemplates') {
        try {
          return json({ ok: true, results: await createWaMultiTemplates(env, body && body.kind) });
        } catch (err) {
          return json({ ok: false, error: err.message });
        }
      }

      // waAlertTest: send the CURRENT list to all recipients right now.
      if (request.method === 'POST' && act === 'waAlertTest') {
        try {
          const r = await runStockAlertCheck(env, { force: true, kind: body && body.kind });
          return json({ ok: true, ...r });
        } catch (err) {
          return json({ ok: false, error: err.message });
        }
      }

      if (request.method === 'GET') {

        // ── LABEL GENERATOR — live GSheet SKU lookup ─────────
        if (action === 'gsheetLookup') {
          const forceRefresh = url.searchParams.get('refresh') === '1';
          const cacheKey = new Request('https://cache.internal/gsheet-fk-lookup-v1');
          const cache = caches.default;

          if (forceRefresh) {
            await cache.delete(cacheKey);
          } else {
            const cached = await cache.match(cacheKey);
            if (cached) {
              const body2 = await cached.text();
              return new Response(body2, {
                headers: { ...CORS, 'X-Cache': 'HIT' }
              });
            }
          }

          const csvRes = await fetch(GSHEET_CSV_URL, { cf: { cacheTtl: 0, cacheEverything: false } });
          if (!csvRes.ok) throw new Error('GSheet fetch failed: ' + csvRes.status);
          const csvText = await csvRes.text();

          const rows = csvText.split('\n');
          const lookup = {};
          for (let i = 2; i < rows.length; i++) {
            const cols = parseCSVRow(rows[i]);
            if (!cols || cols.length < 9) continue;
            const skuId  = (cols[1]  || '').trim();
            const fnsku  = (cols[4]  || '').trim();
            const subCat = (cols[3]  || '').trim();
            const mrp    = (cols[8]  || '').trim();
            const title  = (cols[0]  || '').trim();
            const dimL   = (cols[19] || '').trim();
            const dimB   = (cols[20] || '').trim();
            const dimH   = (cols[21] || '').trim();
            if (!skuId || !fnsku) continue;
            lookup[skuId] = { f: fnsku, m: mrp, c: subCat, t: title, l: dimL, b: dimB, h: dimH };
          }

          const payload = JSON.stringify({
            ok: true,
            data: lookup,
            count: Object.keys(lookup).length,
            fetched: new Date().toISOString()
          });

          const response = new Response(payload, {
            headers: { ...CORS, 'Cache-Control': 'public, max-age=86400', 'X-Cache': 'MISS' }
          });
          await cache.put(cacheKey, response.clone());
          return response;
        }

        // ── LABEL GENERATOR — load SKU library ──────────────
        if (action === 'loadLibrary') {
          await ensureLibTable(env.DB);
          const rows = await env.DB.prepare('SELECT * FROM sku_library ORDER BY model_name ASC').all();
          return json({ ok: true, rows: rows.results || [] });
        }

        // ── RETURNS MANAGER ──────────────────────────────────
        if (action === 'load') {
          const [returns, fbaReturns, meta] = await Promise.all([
            env.DB.prepare('SELECT * FROM returns ORDER BY created_at DESC').all(),
            env.DB.prepare('SELECT * FROM fba_returns ORDER BY created_at DESC').all(),
            env.DB.prepare('SELECT * FROM meta').all()
          ]);
          const fba = (fbaReturns.results || []).map(r => {
            try { return JSON.parse(r.data); } catch { return r; }
          });
          const metaMap = {};
          (meta.results || []).forEach(r => { metaMap[r.key] = r.value; });
          let master = {};
          try {
            const chunks = parseInt(metaMap['master_chunks'] || '1');
            if (chunks === 1) {
              master = JSON.parse(metaMap['master_json'] || '{}');
            } else {
              let str = '';
              for (let i = 0; i < chunks; i++) str += (metaMap['master_json_' + i] || '');
              master = JSON.parse(str || '{}');
            }
          } catch(e) { master = {}; }
          return json({
            ok: true,
            returns: (returns.results || []).map(rowToReturn),
            fbaReturns: fba,
            master,
            meta: { uploadedAt: metaMap['uploadedAt'] || '' }
          });
        }

        if (action === 'ping') {
          return json({ ok: true, ts: new Date().toISOString() });
        }

        // ── STOCK TAKING — load all data ─────────────────────
        if (action === 'loadStock') {
          await ensureStockTables(env.DB);
          const [master, loose, ucDisable, settings, binRows] = await Promise.all([
            env.DB.prepare('SELECT * FROM stock_master ORDER BY created_at DESC').all(),
            env.DB.prepare('SELECT * FROM stock_loose ORDER BY created_at DESC').all(),
            env.DB.prepare('SELECT * FROM stock_uc_disable ORDER BY created_at DESC').all(),
            env.DB.prepare('SELECT * FROM stock_settings').all(),
            env.DB.prepare('SELECT * FROM bin_allotment').all()
          ]);
          const settingsMap = {};
          (settings.results || []).forEach(r => { settingsMap[r.key] = r.value; });
          return json({
            ok: true,
            masterList:  master.results  || [],
            looseList:   loose.results   || [],
            ucList:      ucDisable.results || [],
            binList:     binRows.results || [],
            persons:     JSON.parse(settingsMap['persons']    || '[]'),
            categories:  JSON.parse(settingsMap['categories'] || '[]')
          });
        }

        // ── SCANNER — load all data ───────────────────────────
        if (action === 'scannerLoadData') {
          await ensureScannerTables(env.DB);
          const [usersRows, pastRows] = await Promise.all([
            env.DB.prepare('SELECT id, username, role FROM scanner_users').all(),
            env.DB.prepare("SELECT * FROM scanner_sessions WHERE status = 'closed' ORDER BY id DESC").all()
          ]);
          const activeSession = await env.DB.prepare(
            "SELECT * FROM scanner_sessions WHERE status = 'active' ORDER BY id DESC LIMIT 1"
          ).first();
          let records = [];
          if (activeSession) {
            const recRows = await env.DB.prepare(
              'SELECT * FROM scanner_records WHERE session_id = ? ORDER BY scanned_at ASC'
            ).bind(activeSession.id).all();
            records = recRows.results || [];
          }
          return json({
            ok: true,
            users:        usersRows.results || [],
            activeSession: activeSession || null,
            records,
            pastSessions: pastRows.results || []
          });
        }

        // ── SCANNER — check if a box_id was already scanned this session ──
        if (action === 'scannerCheckBox') {
          await ensureScannerTables(env.DB);
          const sessionId = url.searchParams.get('session_id');
          const boxId = url.searchParams.get('box_id');
          if (!sessionId || !boxId) return json({ ok: false, error: 'session_id and box_id required' }, 400);
          const row = await env.DB.prepare(
            'SELECT scanned_by, scanned_at FROM scanner_records WHERE session_id = ? AND box_id = ? ORDER BY scanned_at DESC LIMIT 1'
          ).bind(sessionId, boxId).first();
          return json({ ok: true, exists: !!row, scanned_by: row ? row.scanned_by : null, scanned_at: row ? row.scanned_at : null });
        }

        // ── GATE PASS — get image cache from D1 ──────────────
        if (action === 'getGpImages') {
          await ensureGpTables(env.DB);
          const rows = await env.DB.prepare(
            'SELECT uc_sku, image_url FROM gp_image_cache ORDER BY uc_sku ASC'
          ).all();
          return json({ ok: true, images: rows.results || [], count: (rows.results || []).length });
        }

        // ── GATE PASS — get SKU map from D1 ──────────────────
        if (action === 'getSkuMap') {
          await ensureGpTables(env.DB);
          const rows = await env.DB.prepare(
            'SELECT * FROM sku_map ORDER BY uc_sku ASC'
          ).all();
          return json({ ok: true, map: rows.results || [] });
        }

        // ── GATE PASS — get all B&W images from D1 ───────────
        if (action === 'getBwImages') {
          await ensureGpTables(env.DB);
          const rows = await env.DB.prepare(
            'SELECT uc_sku, bw_image_url, bw_source_url FROM gp_bw_images ORDER BY uc_sku ASC'
          ).all();
          return json({ ok: true, images: rows.results || [] });
        }

        // ── SKU MASTER ─────────────────────────────────────────────────
        // ── SKU MASTER (light) — every column EXCEPT the heavy base64
        // bw_image_url, plus a has_bw flag. Inward Label Generator loads
        // this first so its screen opens fast, then pulls images via sm_getBw.
        if (action === 'sm_getList') {
          await ensureSkuMasterTable(env.DB);
          const rows = await env.DB.prepare(`SELECT uc_sku, internal_sku, category, qty_per_box, image_url, bw_source_url,
            CASE WHEN bw_image_url IS NOT NULL AND bw_image_url <> '' THEN 1 ELSE 0 END AS has_bw, updated_at
            FROM sku_master ORDER BY uc_sku ASC`).all();
          return json({ ok: true, rows: rows.results || [] });
        }

        // ── SKU MASTER B&W images only — loaded in the background ──────
        if (action === 'sm_getBw') {
          await ensureSkuMasterTable(env.DB);
          const rows = await env.DB.prepare(`SELECT uc_sku, bw_image_url, bw_source_url FROM sku_master
            WHERE bw_image_url IS NOT NULL AND bw_image_url <> ''`).all();
          return json({ ok: true, rows: rows.results || [] });
        }

        if (action === 'sm_getAll') {
          await ensureSkuMasterTable(env.DB);
          const rows = await env.DB.prepare('SELECT * FROM sku_master ORDER BY uc_sku ASC').all();
          return json({ ok: true, rows: rows.results || [] });
        }

        // ── UC SKU LIST — enabled UC SKUs, live from Supabase ──────────
        // Falls back to the last good copy in D1 (uc_sku_cache) only if
        // Supabase can't be read. `source` tells the app which one it got.
        if (action === 'ucsku_getList' || action === 'ucsku_refresh') {
          try {
            const live = await ucEnabledSkusLive(env, action === 'ucsku_refresh');
            return json({ ok: true, source: 'supabase', skus: live.skus, piecesPerCarton: live.piecesPerCarton, categories: live.categories, updatedAt: live.syncedAt });
          } catch (e) {
            if (action === 'ucsku_refresh') return json({ ok: false, error: e.message }, 502);
            await ensureUcSkuCacheTable(env.DB);
            const row  = await env.DB.prepare("SELECT value, updated_at FROM uc_sku_cache WHERE key = 'enabled_skus'").first();
            const ppcRow = await env.DB.prepare("SELECT value FROM uc_sku_cache WHERE key = 'pieces_per_carton'").first();
            return json({
              ok: true, source: 'd1-snapshot', warning: 'Supabase unavailable (' + e.message + ') — showing last saved list',
              skus: row ? JSON.parse(row.value || '[]') : [],
              piecesPerCarton: ppcRow ? JSON.parse(ppcRow.value || '{}') : {},
              categories: {},
              updatedAt: row ? row.updated_at : null
            });
          }
        }

        // ── RETURNS VERIFIER — live enabled simple SKU list ────────────
        if (action === 'rsv_getLiveSkus') {
          try { return json(Object.assign({ ok: true }, await rsvLiveSimpleSkus(env))); }
          catch (e) { return json({ ok: false, error: e.message }, 502); }
        }

        // ── RETURNS VERIFIER — slip photo for one return ────────────────
        if (action === 'rsv_getSlipPhoto') {
          await ensureReturnsSlipPhotosTable(env.DB);
          const id = parseInt(url.searchParams.get('id') || '', 10);
          if (!id) return json({ ok: false, error: 'id required' }, 400);
          const row = await env.DB.prepare('SELECT mime, data_b64 FROM returns_slip_photos WHERE slip_id = ?').bind(id).first();
          if (!row) return json({ ok: false, error: 'No photo saved for this return' }, 404);
          return json({ ok: true, data_url: 'data:' + (row.mime || 'image/jpeg') + ';base64,' + row.data_b64 });
        }

        // ── RETURNS VERIFIER — bundle SKU codes to exclude ─────────────
        // Live from the Supabase mirror (uc_bundle_composition parent SKUs).
        if (action === 'rsv_getBundleSkus') {
          try { return json({ ok: true, bundles: await ucBundleParentSkus(env) }); }
          catch (e) { return json({ ok: false, error: e.message, bundles: [] }, 502); }
        }

        // ── RETURNS VERIFIER — list submitted slips (newest first) ─────
        if (action === 'listReturnsSlips') {
          await ensureReturnsSlipsTable(env.DB);
          await ensureReturnsSlipPhotosTable(env.DB);
          const limit = Math.min(parseInt(url.searchParams.get('limit') || '300', 10) || 300, 1000);
          const rows = await env.DB.prepare(
            'SELECT id, slip_date, items_json, line_count, total_qty, created_by, created_at, ' +
            "COALESCE(uc_status, 'pending') AS uc_status, uc_requested_by, uc_requested_at, uc_pushed_at, uc_message, uc_claimed_at, uc_failed_json, return_no, uc_steps_json, uc_po_code, " +
            "EXISTS(SELECT 1 FROM returns_slip_photos p WHERE p.slip_id = returns_slips.id) AS has_photo " +
            'FROM returns_slips ORDER BY id DESC LIMIT ?'
          ).bind(limit).all();
          return json({ ok: true, slips: rows.results || [] });
        }

        // ── GATE PASS — box counter snapshot ──────────────────
        if (action === 'gp_getBoxCounters') {
          await ensureGpTables(env.DB);
          const rows = await env.DB.prepare('SELECT key, seq FROM box_counters').all();
          return json({ ok: true, rows: rows.results || [] });
        }

        // ── GATE PASS — app settings (key/value) ──────────────
        if (action === 'gp_getSettings') {
          await ensureGpSettingsTable(env.DB);
          const rows = await env.DB.prepare('SELECT key, value FROM gp_settings').all();
          const settings = {};
          (rows.results || []).forEach(r => { settings[r.key] = r.value; });
          return json({ ok: true, settings });
        }

        // ── BLINKIT INVOICE — get next sequence number ────────
        if (action === 'blinkitGetInvSeq') {
          await ensureBlinkitTables(env.DB);
          const row = await env.DB.prepare(
            "SELECT value FROM blinkit_meta WHERE key = 'inv_seq' LIMIT 1"
          ).first();
          const seq = row ? parseInt(row.value || '0') : 0;
          return json({ ok: true, seq });
        }

        // ── BLINKIT INVOICE — check duplicate RO ─────────────
        if (action === 'blinkitCheckInv') {
          await ensureBlinkitTables(env.DB);
          const ro = url.searchParams.get('ro');
          if (!ro) return json({ inv_number: null });
          const row = await env.DB.prepare(
            'SELECT inv_number FROM blinkit_invoices WHERE ro_number = ? LIMIT 1'
          ).bind(ro).first();
          return json({ inv_number: row ? row.inv_number : null });
        }

        // ── BLINKIT INVOICE — list all invoices for ledger ───
        if (action === 'blinkitListInv') {
          await ensureBlinkitTables(env.DB);
          const rows = await env.DB.prepare(
            'SELECT ro_number, inv_number, warehouse, inv_date, created_at, sku_count, total_qty, received_qty, received_at, status_note FROM blinkit_invoices ORDER BY id DESC'
          ).all();
          return json({ ok: true, records: rows.results || [] });
        }

        // ── BLINKIT INVOICE — get stored HTML for download ───
        if (action === 'blinkitGetInvHtml') {
          await ensureBlinkitTables(env.DB);
          const inv = url.searchParams.get('inv');
          if (!inv) return json({ error: 'missing inv' }, 400);
          const row = await env.DB.prepare(
            'SELECT inv_html FROM blinkit_invoices WHERE inv_number = ? LIMIT 1'
          ).bind(inv).first();
          return json({ inv_html: row ? (row.inv_html || '') : '' });
        }

        // ── BLINKIT INVOICE — get stored items JSON for Credit Note ──
        if (action === 'blinkitGetInvItems') {
          await ensureBlinkitTables(env.DB);
          const inv = url.searchParams.get('inv');
          if (!inv) return json({ error: 'missing inv' }, 400);
          const row = await env.DB.prepare(
            'SELECT items_json, sku_count, total_qty FROM blinkit_invoices WHERE inv_number = ? LIMIT 1'
          ).bind(inv).first();
          return json({
            items_json: row ? (row.items_json || '[]') : '[]',
            sku_count:  row ? (row.sku_count  || 0)  : 0,
            total_qty:  row ? (row.total_qty  || 0)  : 0
          });
        }

        // ── BLINKIT CREDIT NOTE — get next sequence number ────
        if (action === 'blinkitGetCnSeq') {
          await ensureBlinkitTables(env.DB);
          const row = await env.DB.prepare(
            "SELECT value FROM blinkit_meta WHERE key = 'cn_seq' LIMIT 1"
          ).first();
          const seq = row ? parseInt(row.value || '0') : 0;
          return json({ ok: true, seq });
        }

        // ── BLINKIT CREDIT NOTE — list all (for ledger badges) ─
        // items_json is included so the RO Ledger can flag CNs that were
        // auto-generated from a DN line with no matching invoice item (blank
        // HSN -- see roLedgerAutoGenerateCN's `unmatched` check) with a
        // persistent badge instead of a toast that's gone in a few seconds.
        if (action === 'blinkitListCN') {
          await ensureBlinkitTables(env.DB);
          const rows = await env.DB.prepare(
            'SELECT cn_number, inv_number, ro_number, reason, items_json, total_qty, amount, created_at FROM blinkit_credit_notes ORDER BY id DESC'
          ).all();
          return json({ ok: true, records: rows.results || [] });
        }

        // ── BLINKIT CREDIT NOTE — get stored HTML for download ─
        if (action === 'blinkitGetCnHtml') {
          await ensureBlinkitTables(env.DB);
          const cn = url.searchParams.get('cn');
          if (!cn) return json({ error: 'missing cn' }, 400);
          const row = await env.DB.prepare(
            'SELECT cn_html FROM blinkit_credit_notes WHERE cn_number = ? LIMIT 1'
          ).bind(cn).first();
          return json({ cn_html: row ? (row.cn_html || '') : '' });
        }

        // ── BLINKIT CREDIT NOTE — live check ─────────────────
        if (action === 'blinkitCheckCN') {
          await ensureBlinkitTables(env.DB);
          const inv = url.searchParams.get('inv');
          if (!inv) return json({ cn_number: null });
          const row = await env.DB.prepare(
            'SELECT cn_number FROM blinkit_credit_notes WHERE inv_number = ? LIMIT 1'
          ).bind(inv).first();
          return json({ cn_number: row ? row.cn_number : null });
        }

        // ── BLINKIT DISCREPANCY NOTE — list all (history / audit trail) ──
        // items_json is included (unlike the other blinkitList* actions) so
        // the RO Detail modal can compute a real per-SKU received qty from
        // each DN's own per-line short quantities instead of just showing
        // the one invoice-level total on every row.
        if (action === 'blinkitListDN') {
          await ensureBlinkitTables(env.DB);
          const rows = await env.DB.prepare(
            'SELECT dn_id, ro_number, inv_number, dn_date, items_json, total_qty, total_amount, cn_number, created_at FROM blinkit_dn ORDER BY id DESC'
          ).all();
          return json({ ok: true, records: rows.results || [] });
        }

        // ── BLINKIT DISCREPANCY NOTE — has this DN already been processed? ──
        // dn_id is UNIQUE, so re-uploading the same DN PDF is safe to detect
        // here and skip re-generating a duplicate Credit Note client-side.
        if (action === 'blinkitCheckDN') {
          await ensureBlinkitTables(env.DB);
          const dn = url.searchParams.get('dn');
          if (!dn) return json({ exists: false });
          const row = await env.DB.prepare(
            'SELECT dn_id, cn_number FROM blinkit_dn WHERE dn_id = ? LIMIT 1'
          ).bind(dn).first();
          return json({ exists: !!row, cn_number: row ? row.cn_number : null });
        }

        // ── BLINKIT SKU LIBRARY — load ────────────────────────
        if (action === 'bk_libLoad') {
          await ensureBlinkitTables(env.DB);
          const row = await env.DB.prepare(
            "SELECT value FROM blinkit_meta WHERE key = 'sku_lib' LIMIT 1"
          ).first();
          return json({ ok: true, data: row ? (row.value || '{}') : '{}' });
        }

        // ── FLIPKART LABEL GENERATOR — load consignment ledger ────
        if (action === 'fkLedgerLoad') {
          await ensureFkLedgerTable(env.DB);
          const rows = await env.DB.prepare('SELECT * FROM fk_ledger ORDER BY created_at DESC').all();
          return json({ ok: true, rows: rows.results || [] });
        }

        // ── FLIPKART LABEL GENERATOR — load pincode → warehouse name map ────
        if (action === 'fkWarehouseMapLoad') {
          await ensureFkWarehouseMapTable(env.DB);
          const rows = await env.DB.prepare('SELECT pincode, warehouse_name FROM fk_warehouse_map').all();
          const map = {};
          (rows.results || []).forEach(r => { map[r.pincode] = r.warehouse_name; });
          return json({ ok: true, map });
        }

        // ── FLIPKART LABEL GENERATOR — load SKU library ───────
        if (action === 'fkLibLoad') {
          await ensureFkMetaTable(env.DB);
          const row = await env.DB.prepare(
            "SELECT value FROM fk_meta WHERE key = 'sku_lib' LIMIT 1"
          ).first();
          return json({ ok: true, data: row ? (row.value || '{}') : '{}' });
        }

        // ── AMAZON LABEL GENERATOR — load consignment ledger ──────
        // Own table (az_ledger), NOT fk_ledger — see ACTION_TIERS note.
        if (action === 'azLedgerLoad') {
          await ensureAzLedgerTable(env.DB);
          const rows = await env.DB.prepare('SELECT * FROM az_ledger ORDER BY created_at DESC').all();
          return json({ ok: true, rows: rows.results || [] });
        }

        // ── AMAZON LABEL GENERATOR — load SKU library ─────────────
        if (action === 'azLibLoad') {
          await ensureAzMetaTable(env.DB);
          const row = await env.DB.prepare(
            "SELECT value FROM az_meta WHERE key = 'sku_lib' LIMIT 1"
          ).first();
          return json({ ok: true, data: row ? (row.value || '{}') : '{}' });
        }

        // ── STOCK ALERT — get all manual Qty/box overrides ────
        if (action === 'sa_getQtyOverrides') {
          await ensureSaTables(env.DB);
          const rows = await env.DB.prepare(
            'SELECT sku_code, name, qty_per_box, confirmed, updated_at FROM sa_qty_overrides ORDER BY sku_code ASC'
          ).all();
          return json({ ok: true, rows: rows.results || [] });
        }

        // ── STOCK ALERT — get all manually archived SKUs ──────
        if (action === 'sa_getArchivedSkus') {
          await ensureSaTables(env.DB);
          const rows = await env.DB.prepare(
            'SELECT sku_code, archived_at FROM sa_archived_skus ORDER BY archived_at DESC'
          ).all();
          return json({ ok: true, rows: rows.results || [] });
        }

        // ── STOCK ALERT — get all manual Rec. Qty overrides ───
        if (action === 'sa_getRecQtyOverrides') {
          await ensureSaTables(env.DB);
          const rows = await env.DB.prepare(
            'SELECT * FROM sa_recqty_overrides ORDER BY sku_code ASC'
          ).all();
          return json({ ok: true, rows: rows.results || [] });
        }

        // ── STOCK ALERT — get app-wide settings (key/value) ───
        if (action === 'sa_getSettings') {
          await ensureSaTables(env.DB);
          const rows = await env.DB.prepare('SELECT key, value FROM sa_settings').all();
          const settings = {};
          (rows.results || []).forEach(r => { settings[r.key] = r.value; });
          return json({ ok: true, settings });
        }

        // ── STOCK ALERT — get all manual G4 Total Box counts ──
        if (action === 'sa_getG4BoxCounts') {
          await ensureSaTables(env.DB);
          const rows = await env.DB.prepare(
            'SELECT sku_code, total_box, updated_at FROM sa_g4_box_counts ORDER BY sku_code ASC'
          ).all();
          return json({ ok: true, rows: rows.results || [] });
        }

        // ── STOCK ALERT — combined load: UC_Inventory + bundles (both
        // edge-cached) + all D1 metadata in ONE round trip. Replaces the
        // 6 separate client-side fetches (2 to Apps Script, 4 to this
        // Worker) with a single request. The GAS calls are the slow part
        // (Apps Script cold starts + full-sheet reads on every hit, no
        // caching at all) — caching them here for 5 min, well inside the
        // ~2h UC sync cadence, means repeat loads across the whole team
        // hit Cloudflare's edge cache instead of Apps Script almost every
        // time. ──
        if (action === 'sa_loadAll') {
          await ensureSaTables(env.DB);
          const cache = caches.default;

          // Shared edge-cache helper. `fetcher` returns the JSON text;
          // ttlSec = how long Cloudflare keeps it before fetching fresh.
          async function cachedJson(cacheKeyUrl, ttlSec, fetcher) {
            const cacheKey = new Request(cacheKeyUrl);
            const cached = await cache.match(cacheKey);
            if (cached) return cached.json();
            const text = await fetcher();
            const response = new Response(text, {
              headers: { 'Content-Type': 'application/json', 'Cache-Control': 'public, max-age=' + ttlSec }
            });
            await cache.put(cacheKey, response.clone());
            return JSON.parse(text);
          }

          // ONLY source — Supabase API mirror (SK's 15-min UC sync); the old
          // Google Sheet fallback was removed Oct 2026. Calls the read-only DB
          // functions stock_alert_inventory() / stock_alert_bundles() (same
          // JSON shape the sheet bridge used to return). 60 s edge cache.
          function supabaseRpc(fnName, cacheKeyUrl) {
            return cachedJson(cacheKeyUrl, 60, async () => {
              if (!env.SUPABASE_URL || !env.SUPABASE_SECRET_KEY) throw new Error('Supabase not configured on Worker');
              const res = await fetch(env.SUPABASE_URL.replace(/\/$/, '') + '/rest/v1/rpc/' + fnName, {
                method: 'POST',
                headers: {
                  'Content-Type': 'application/json',
                  'apikey': env.SUPABASE_SECRET_KEY,
                  'Authorization': 'Bearer ' + env.SUPABASE_SECRET_KEY
                },
                body: '{}'
              });
              if (!res.ok) throw new Error('Supabase ' + fnName + ' failed: ' + res.status + ' ' + (await res.text()).slice(0, 200));
              return res.text();
            });
          }

          // Returns { error } instead of throwing, so the page can show it.
          async function supabaseOnly(load, isValid) {
            try {
              const data = await load();
              return isValid(data) ? data : { error: 'Supabase returned empty data' };
            } catch (e) {
              return { error: e.message };
            }
          }

          const [inventory, bundles, overridesRows, archivedRows, recQtyRows, settingsRows, g4BoxRows] = await Promise.all([
            supabaseOnly(
              () => supabaseRpc('stock_alert_inventory', 'https://cache.internal/sa-sb-inventory-v1'),
              d => d && Array.isArray(d.rows) && d.rows.length > 0
            ),
            supabaseOnly(
              () => supabaseRpc('stock_alert_bundles', 'https://cache.internal/sa-sb-bundles-v1'),
              d => d && d.bundles && Object.keys(d.bundles).length > 0
            ),
            env.DB.prepare('SELECT sku_code, name, qty_per_box, confirmed, updated_at FROM sa_qty_overrides ORDER BY sku_code ASC').all(),
            env.DB.prepare('SELECT sku_code, archived_at FROM sa_archived_skus ORDER BY archived_at DESC').all(),
            env.DB.prepare('SELECT * FROM sa_recqty_overrides ORDER BY sku_code ASC').all(),
            env.DB.prepare('SELECT key, value FROM sa_settings').all(),
            env.DB.prepare('SELECT sku_code, total_box, updated_at FROM sa_g4_box_counts ORDER BY sku_code ASC').all()
          ]);

          const settings = {};
          (settingsRows.results || []).forEach(r => { settings[r.key] = r.value; });

          return json({
            ok: true,
            inventory,
            bundles,
            overrides: overridesRows.results || [],
            archived: archivedRows.results || [],
            recQty: recQtyRows.results || [],
            settings,
            g4BoxCounts: g4BoxRows.results || []
          });
        }

        // ── BLINKIT RO EMAIL WATCHER — manually trigger a Gmail check ────
        // Same logic the scheduled() cron handler runs automatically every
        // 15 min; exposed here too so it can be tested/triggered on demand
        // without waiting for the next cron tick.
        // ── DELHIVERY — UC orders auto pickup: run now / check (?dry=1) /
        //   recent log. Same job the */15 cron runs (autoDelhiveryUcPickup).
        if (action === 'delhiveryUcPickupRun') {
          try {
            const result = await autoDelhiveryUcPickup(env, 'manual', url.searchParams.get('dry') === '1');
            await ensureDelhiveryUcPickupTable(env.DB);
            const log = (await env.DB.prepare('SELECT * FROM delhivery_uc_pickups ORDER BY pickup_date DESC LIMIT 14').all()).results || [];
            return json({ ...result, log });
          } catch (err) {
            return json({ ok: false, error: err.message }, 500);
          }
        }

        if (action === 'blinkitCheckRoEmails') {
          try {
            const result = await checkNewRoEmails(env);
            return json({ ok: true, ...result });
          } catch (err) {
            return json({ ok: false, error: err.message }, 500);
          }
        }

        // ── AMAZON FC APPOINTMENT WATCHER — manually trigger a Gmail
        //    check ── same on-demand-testable pattern as
        //    blinkitCheckRoEmails above; normally only run by the
        //    scheduled() cron.
        if (action === 'amazonCheckFcEmails') {
          if (AMAZON_FC_WATCHER_PAUSED) {
            return json({ ok: false, error: 'Amazon FC watcher is manually paused — flip AMAZON_FC_WATCHER_PAUSED in worker.js to resume.' }, 503);
          }
          try {
            const result = await checkNewAmazonFcEmails(env);
            return json({ ok: true, ...result });
          } catch (err) {
            return json({ ok: false, error: err.message }, 500);
          }
        }

        // Same on-demand-testable pattern as blinkitCheckRoEmails above —
        // normally only ever run by the scheduled() cron, exposed here too.
        if (action === 'fkCheckReceivedEmails') {
          try {
            const result = await checkFkReceivedEmails(env);
            return json({ ok: true, ...result });
          } catch (err) {
            return json({ ok: false, error: err.message }, 500);
          }
        }

        // Sibling of the above — Flipkart's other consignment email.
        if (action === 'fkCheckQcEmails') {
          try {
            const result = await checkFkQcEmails(env);
            return json({ ok: true, ...result });
          } catch (err) {
            return json({ ok: false, error: err.message }, 500);
          }
        }

        // Per-SKU QC ticket watcher — the real detail source.
        if (action === 'fkCheckQcTicketEmails') {
          try {
            const result = await checkFkQcTicketEmails(env);
            return json({ ok: true, ...result });
          } catch (err) {
            return json({ ok: false, error: err.message }, 500);
          }
        }

        // Same on-demand-testable pattern as the email watchers above —
        // normally only ever run by the scheduled() cron, exposed here too.
        if (action === 'fkSyncGatepasses') {
          try {
            const result = await syncFkGatepasses(env);
            return json({ ok: true, ...result });
          } catch (err) {
            return json({ ok: false, error: err.message }, 500);
          }
        }

        // ── FLIPKART GP NUMBER — bulk backfill/update from UC_Gatepass ──
        // Body: { mapping: { "<consignment_no>": "<gp_number>", ... } }
        // Only updates rows that already exist in fk_ledger (same
        // "never create a bare row" rule as the email watchers above) —
        // unmatched consignment numbers are reported back, not inserted.
        if (action === 'fkSetGatepassBulk') {
          try {
            await ensureFkLedgerTable(env.DB);
            const body = await request.json();
            const mapping = (body && body.mapping) || {};
            let updated = 0, unmatched = 0;
            for (const [cn, gpNumber] of Object.entries(mapping)) {
              const existingCn = await env.DB.prepare(
                'SELECT consignment_no FROM fk_ledger WHERE consignment_no = ?'
              ).bind(cn).first();
              if (existingCn) {
                await env.DB.prepare(
                  `UPDATE fk_ledger SET gp_number = ?, updated_at = datetime('now') WHERE consignment_no = ?`
                ).bind(gpNumber, cn).run();
                updated++;
              } else {
                unmatched++;
              }
            }
            return json({ ok: true, updated, unmatched });
          } catch (err) {
            return json({ ok: false, error: err.message }, 500);
          }
        }

        // ── BLINKIT RO EMAIL WATCHER — list what's been detected so far ──
        if (action === 'blinkitListRoLog') {
          await ensureBlinkitRoTable(env.DB);
          const rows = await env.DB.prepare(
            'SELECT * FROM blinkit_ro_log ORDER BY detected_at DESC LIMIT 200'
          ).all();
          return json({ ok: true, rows: rows.results || [] });
        }

        // ── AMAZON FC APPOINTMENT WATCHER — list what's been detected ──
        if (action === 'amazonListFcLog') {
          await ensureAmazonFcTable(env.DB);
          const rows = await env.DB.prepare(
            'SELECT * FROM amazon_fc_log ORDER BY detected_at DESC LIMIT 200'
          ).all();
          return json({ ok: true, rows: rows.results || [] });
        }

        // ── AMAZON SHIPMENTS — one row per FBA shipment ID, exploded out
        //    of amazon_fc_log by rebuildAmazonShipments (runs every
        //    checkNewAmazonFcEmails). This is the list the FC
        //    Appointments tab actually renders.
        if (action === 'amazonListShipments') {
          await ensureAmazonShipmentsTable(env.DB);
          const rows = await env.DB.prepare(
            'SELECT * FROM amazon_shipments ORDER BY updated_at DESC LIMIT 500'
          ).all();
          // Attach the FBA stage (At FBA / Received) from Amazon's own
          // inbound emails — see checkAmazonFbaStageEmails.
          const stageMap = await loadAmazonFbaStageMap(env.DB);
          const out = (rows.results || []).map(r => {
            const st = stageMap.get(r.shipment_id);
            return st ? { ...r, fba_stage: st.stage, fba_stage_date: st.date } : r;
          });
          return json({ ok: true, rows: out });
        }

        // ── AMAZON SHIPMENT ITEMS — per-SKU line items (Product/ASIN/
        //    Total/Barcode) for one shipment, persisted from BOM7 by
        //    rebuildAmazonShipments. Powers the FC Appointments tab's
        //    row-click detail view.
        if (action === 'amazonListShipmentItems') {
          await ensureAmazonShipmentItemsTable(env.DB);
          const shipmentId = (url.searchParams.get('shipment_id') || '').trim();
          if (!shipmentId) return json({ ok: false, error: 'shipment_id required' }, 400);
          const rows = await env.DB.prepare(
            'SELECT product, asin, total, barcode, uc_sku, sent_qty, sent_qty_inferred, matched_sku, expected_qty FROM amazon_shipment_items WHERE shipment_id = ? ORDER BY id'
          ).bind(shipmentId).all();
          return json({ ok: true, items: rows.results || [] });
        }

        // ── AMAZON FC APPOINTMENT WATCHER — set a manual status (e.g.
        //    'cancelled') on an appointment ── applied to every row for
        //    this appointment_id, same pattern as blinkitSetRoStatus.
        //    Placeholder until we've seen a real cancellation email and
        //    can auto-detect it the way the Blinkit watcher does.
        if (act === 'amazonSetFcStatus') {
          await ensureAmazonFcTable(env.DB);
          await ensureAmazonShipmentsTable(env.DB);
          const { appointment_id, status } = body || {};
          if (!appointment_id) return json({ ok: false, error: 'appointment_id required' }, 400);
          await env.DB.prepare(
            'UPDATE amazon_fc_log SET manual_status = ? WHERE appointment_id = ?'
          ).bind(status || null, appointment_id).run();
          // Reflect immediately in amazon_shipments too, rather than
          // waiting for the next rebuildAmazonShipments pass.
          await env.DB.prepare(
            'UPDATE amazon_shipments SET manual_status = ?, updated_at = datetime(\'now\') WHERE appointment_id = ?'
          ).bind(status || null, appointment_id).run();
          return json({ ok: true });
        }

        // ── AMAZON FC APPOINTMENT WATCHER — hard-delete a whole
        //    appointment's log entries (real cleanup only, mirrors
        //    blinkitDeleteRoLog).
        if (act === 'amazonDeleteFcLog') {
          await ensureAmazonFcTable(env.DB);
          await ensureAmazonShipmentsTable(env.DB);
          const { appointment_id } = body || {};
          if (!appointment_id) return json({ ok: false, error: 'appointment_id required' }, 400);
          const result = await env.DB.prepare(
            'DELETE FROM amazon_fc_log WHERE appointment_id = ?'
          ).bind(appointment_id).run();
          await env.DB.prepare(
            'DELETE FROM amazon_shipments WHERE appointment_id = ?'
          ).bind(appointment_id).run();
          return json({ ok: true, deleted: result.meta.changes });
        }

        // ── BLINKIT — gatepass lookup (Ready to Dispatch signal) ──────
        // UC gate passes to Blinkit, live from the Supabase mirror. ro_number
        // is the first 6+ digit run in the reference ("RO 43886110058068",
        // "50033210036310.0"). Fields used by the RO Ledger: ro_number,
        // gatepass_code, status.
        if (action === 'blinkitGetGatepass') {
          try {
            const records = (await ucGatepassesLive(env, 'Blinkit')).map(g => Object.assign(g, { ro_number: gpRefNumber(g.reference) }));
            return json({ ok: true, source: 'supabase', records });
          } catch (e) {
            return json({ ok: false, error: e.message, records: [] }, 502);
          }
        }

        // ── FLIPKART — gatepass lookup (GP Number) ──────
        // UC gate passes to Flipkart FBF, live from the Supabase mirror.
        // consignment_no = the number in the reference; rows without one are
        // skipped (syncFkGatepasses uses the same list).
        if (action === 'fkGetGatepass') {
          try {
            return json({ ok: true, source: 'supabase', records: await fkGatepassRecords(env) });
          } catch (e) {
            return json({ ok: false, error: e.message, records: [] }, 502);
          }
        }

        // ── AMAZON — gatepass lookup (Gatepass column) ──────
        // UC gate passes to Amazon FBA, live from the Supabase mirror, matched
        // on the FC Appointments tab by shipment ID (reference). One record
        // per gate pass: gatepass_code, reference, status, type, facility,
        // quantity (total units).
        if (action === 'amazonGetGatepass') {
          try {
            const records = (await ucGatepassesLive(env, 'Amazon-FBA')).map(g => Object.assign(g, { reference: gpAmazonRef(g.reference) }));
            return json({ ok: true, source: 'supabase', records });
          } catch (e) {
            return json({ ok: false, error: e.message, records: [] }, 502);
          }
        }

        // ── FBA TRACKER — all FBA inbound shipments from Amazon's API
        //    (Supabase mirror) + UC SKU, stock, gatepass, appointment.
        //    See fbaTrackerData for details.
        if (action === 'fbaTrackerList') {
          try {
            const live = url.searchParams.get('live') === '1';
            const out = await fbaTrackerData(env, { live });
            return json(Object.assign({ ok: true, source: live ? 'supabase+uc-live' : 'supabase' }, out));
          } catch (e) {
            return json({ ok: false, error: e.message }, 502);
          }
        }

        // ── BLINKIT RO EMAIL WATCHER — fetch one attachment's raw bytes ──
        // On-demand only — called when the Ledger tab needs to parse a
        // specific RO's Excel attachment. Returns base64 (standard, not
        // base64url) so the frontend can atob() it directly. The file is
        // never stored anywhere; this just relays it through for a
        // one-time client-side parse.
        if (action === 'blinkitGetRoAttachment') {
          try {
            const gmailMsgId = url.searchParams.get('gmail_msg_id');
            const attachmentId = url.searchParams.get('attachment_id');
            if (!gmailMsgId || !attachmentId) {
              return json({ ok: false, error: 'gmail_msg_id and attachment_id required' }, 400);
            }
            const accessToken = await getGmailAccessToken(env);
            const attRes = await fetch(
              `${GMAIL_API_BASE}/messages/${gmailMsgId}/attachments/${attachmentId}`,
              { headers: { Authorization: 'Bearer ' + accessToken } }
            );
            if (!attRes.ok) throw new Error('Gmail attachment fetch failed: ' + attRes.status);
            const attData = await attRes.json();
            if (!attData.data) throw new Error('No data in Gmail attachment response');
            return json({ ok: true, base64: base64UrlToBase64(attData.data) });
          } catch (err) {
            return json({ ok: false, error: err.message }, 500);
          }
        }

        // ── SYSTEM HEALTH ── admin dashboard reads bridge status + open issues ──
        if (action === 'healthGetStatus') {
          await ensureHealthTables(env.DB);
          const bridges = await env.DB.prepare(
            'SELECT * FROM health_bridges ORDER BY display_name ASC'
          ).all();
          // Only the 10 most recent open issues are shown; open_count is the total.
          const issues = await env.DB.prepare(
            'SELECT * FROM health_issues WHERE resolved = 0 ORDER BY created_at DESC, id DESC LIMIT 10'
          ).all();
          const openRow = await env.DB.prepare('SELECT COUNT(*) AS n FROM health_issues WHERE resolved = 0').first();
          return json({ ok: true, bridges: bridges.results || [], issues: issues.results || [], open_count: openRow ? openRow.n : 0 });
        }

        // ── DELHIVERY — list logged order-creation attempts (for
        //   Worker-side testing before any frontend exists) ──────
        if (action === 'delhiveryListOrders') {
          await ensureDelhiveryTable(env.DB);
          // Refresh live tracking stages first (see refreshDelhiveryStages);
          // &refresh=1 (the ↻ Refresh link) ignores the 10-minute freshness
          // window. A tracking failure never blocks the list itself.
          try {
            await refreshDelhiveryStages(env, url.searchParams.get('refresh') === '1');
          } catch (e) { console.error('delhivery stage refresh failed:', e.message); }
          try {
            await refreshEkartStages(env, url.searchParams.get('refresh') === '1');
          } catch (e) { console.error('ekart stage refresh failed:', e.message); }
          // ?limit= (default 100, max 500) — the Customer Care Dashboard asks for more.
          const lim = Math.min(500, Math.max(1, parseInt(url.searchParams.get('limit') || '100', 10) || 100));
          const rows = await env.DB.prepare(
            'SELECT * FROM delhivery_orders ORDER BY created_at DESC LIMIT ?'
          ).bind(lim).all();
          const orders = (rows.results || []).map(r => { const o = Object.assign({}, r); delete o.refund_token_hash; return o; });
          return json({ ok: true, orders });
        }

        // ── Refund form (public) — what the customer's link shows.
        if (action === 'refundFormInfo') {
          await ensureDelhiveryTable(env.DB);
          const res = await refundRowForToken(env.DB, url.searchParams.get('t') || '');
          if (res.error) return json({ ok: false, error: res.error });
          const r = res.row, sh = shipOf(r);
          return json({ ok: true, case_id: r.order_id,
            product: String(sh.products_desc || '').replace(/^(Repair|Replacement|Refund)\s*-\s*/i, ''),
            amount: r.refund_amount, first_name: String(sh.name || '').trim().split(/\s+/)[0] || '' });
        }

        // ── DELHIVERY — shipping label (packing slip) PDF for a waybill.
        //   Delhivery's Packing Slip API with pdf=true returns a short-
        //   lived S3 link per package (pdf_download_link); 4R = 4x6 inch,
        //   the thermal-label size. The browser opens the link directly.
        if (action === 'delhiveryGetLabel') {
          const wb = String(url.searchParams.get('waybill') || '').trim();
          if (!/^\d{6,20}$/.test(wb)) return json({ ok: false, error: 'Valid waybill required' }, 400);
          if (!env.DELHIVERY_API_TOKEN) return json({ ok: false, error: 'DELHIVERY_API_TOKEN is not set in Worker secrets' }, 500);
          const base = env.DELHIVERY_BASE_URL || 'https://track.delhivery.com';

          // &json=1 → return Delhivery's packing-slip DATA (not their PDF).
          // Create-Pickup draws the label itself so it matches the Delhivery
          // One portal layout exactly (the API's own PDF uses an older design).
          if (url.searchParams.get('json') === '1') {
            let dJson;
            try {
              const dResp = await fetch(base + '/api/p/packing_slip?wbns=' + wb + '&pdf=false', {
                headers: { 'Authorization': 'Token ' + env.DELHIVERY_API_TOKEN }
              });
              const dText = await dResp.text();
              try { dJson = JSON.parse(dText); } catch (e) { dJson = { raw: dText.slice(0, 500) }; }
            } catch (e) {
              return json({ ok: false, error: 'Delhivery label request failed: ' + e.message }, 502);
            }
            const dPkg = (dJson && dJson.packages && dJson.packages[0]) || null;
            // Faique's first label download = packed → RTD stage (see CC_RTD_USERS).
            await ensureDelhiveryTable(env.DB);
            await markRtdIfPacker(request, env, wb);
            // Barcode images are big base64 blobs the page redraws itself — drop them.
            if (dPkg) { delete dPkg.barcode; delete dPkg.oid_barcode; }
            // RTD → make sure it's covered by a pickup request (Delhivery One
            // then shows it under "Ready for Pickup"). No-op if one exists.
            let pickup = null;
            try { pickup = await ensureDelhiveryPickup(env, 'label'); } catch (e) { pickup = { ok: false, error: e.message }; }
            return json({ ok: !!dPkg, pkg: dPkg, pickup, error: dPkg ? undefined : 'Delhivery returned no label data', response: dPkg ? undefined : dJson });
          }

          let lJson;
          try {
            const lResp = await fetch(base + '/api/p/packing_slip?wbns=' + wb + '&pdf=true&pdf_size=4R', {
              headers: { 'Authorization': 'Token ' + env.DELHIVERY_API_TOKEN }
            });
            const lText = await lResp.text();
            try { lJson = JSON.parse(lText); } catch (e) { lJson = { raw: lText.slice(0, 500) }; }
          } catch (e) {
            return json({ ok: false, error: 'Delhivery label request failed: ' + e.message }, 502);
          }
          const pkg = (lJson && lJson.packages && lJson.packages[0]) || {};
          const pdfUrl = pkg.pdf_download_link || pkg.pdf_url || '';
          if (!pdfUrl) return json({ ok: false, error: 'Delhivery returned no PDF link for this waybill', response: lJson }, 502);
          // &file=1 → stream the PDF bytes back through the Worker so the
          // browser can save it as a real file (the S3 link itself sends
          // no CORS headers, so the page can't fetch it directly).
          if (url.searchParams.get('file') === '1') {
            const pdfResp = await fetch(pdfUrl);
            if (!pdfResp.ok) return json({ ok: false, error: 'Label PDF download failed: ' + pdfResp.status }, 502);
            // Faique's first label download = packed → RTD stage (see CC_RTD_USERS).
            await ensureDelhiveryTable(env.DB);
            await markRtdIfPacker(request, env, wb);
            try { await ensureDelhiveryPickup(env, 'label'); } catch (e) { /* never block the label */ }
            return new Response(pdfResp.body, {
              status: 200,
              headers: Object.assign({}, CORS, {
                'Content-Type': 'application/pdf',
                'Content-Disposition': 'attachment; filename="' + wb + '.pdf"'
              })
            });
          }
          return json({ ok: true, pdfUrl });
        }

        // ── DELHIVERY — live tracking for one waybill (Track now button).
        //   Delhivery's Package Tracking API; returns the current status
        //   plus every scan, newest first, trimmed to the fields the
        //   popup shows. Not cached — it's meant to be live.
        if (action === 'delhiveryTrack') {
          const wb = String(url.searchParams.get('waybill') || '').trim();
          if (!/^\d{6,20}$/.test(wb)) return json({ ok: false, error: 'Valid waybill required' }, 400);
          if (!env.DELHIVERY_API_TOKEN) return json({ ok: false, error: 'DELHIVERY_API_TOKEN is not set in Worker secrets' }, 500);
          const base = env.DELHIVERY_BASE_URL || 'https://track.delhivery.com';
          let tJson;
          try {
            const tResp = await fetch(base + '/api/v1/packages/json/?waybill=' + wb, {
              headers: { 'Authorization': 'Token ' + env.DELHIVERY_API_TOKEN }
            });
            const tText = await tResp.text();
            try { tJson = JSON.parse(tText); } catch (e) { tJson = { raw: tText.slice(0, 500) }; }
          } catch (e) {
            return json({ ok: false, error: 'Delhivery tracking request failed: ' + e.message }, 502);
          }
          const sh = ((tJson && tJson.ShipmentData) || [])[0];
          const s = sh && sh.Shipment;
          if (!s) return json({ ok: false, error: (tJson && (tJson.Error || tJson.error)) || 'No tracking data found for this waybill yet', response: tJson }, 502);
          const st = s.Status || {};
          const scans = (s.Scans || []).map(x => x.ScanDetail || x).map(d => ({
            status: d.Scan || d.Status || '',
            detail: d.Instructions || '',
            location: d.ScannedLocation || d.StatusLocation || '',
            at: d.ScanDateTime || d.StatusDateTime || ''
          })).reverse(); // Delhivery lists oldest first
          return json({
            ok: true,
            waybill: wb,
            status: st.Status || '',
            statusType: st.StatusType || '',
            detail: st.Instructions || '',
            location: st.StatusLocation || '',
            at: st.StatusDateTime || '',
            expectedDelivery: s.ExpectedDeliveryDate || s.PromisedDeliveryDate || '',
            origin: s.Origin || '',
            destination: s.Destination || '',
            scans
          });
        }

        // ── DELHIVERY — next Order ID for the Create-Pickup form.
        //   Format <PREFIX>-DDMMYYNN (IST date), NN = daily serial that
        //   runs separately per prefix and resets every day. See
        //   nextDelhiveryOrderId() for how the serial is worked out.
        if (action === 'delhiveryNextOrderId') {
          await ensureDelhiveryTable(env.DB);
          // Website request cases (29-Oct-2026): &claim=WRN-261027-01&dir=reverse|forward
          // → RWRN-261027-01 / FWRN-261027-01 (see nextClaimOrderId).
          if (url.searchParams.get('claim')) {
            const r = await nextClaimOrderId(env.DB, url.searchParams.get('claim'), url.searchParams.get('dir'), url.searchParams.get('from'));
            return json(r.error ? { ok: false, error: r.error } : { ok: true, orderId: r.orderId }, r.error ? 400 : 200);
          }
          const prefix = String(url.searchParams.get('prefix') || '').toUpperCase();
          if (!DELHIVERY_ORDER_PREFIXES.includes(prefix)) {
            return json({ ok: false, error: 'prefix must be one of ' + DELHIVERY_ORDER_PREFIXES.join(', ') }, 400);
          }
          return json({ ok: true, orderId: await nextDelhiveryOrderId(env.DB, prefix) });
        }

        // ── DELHIVERY — Amazon listing info per UC SKU (selling price,
        //   package weight in grams, L/W/H in cm) for auto-filling the
        //   Create-Pickup form. Live from the Supabase mirror via the
        //   cp_amz_product_info() SQL function: amz_listings price (highest-
        //   priced listing per UC SKU), amz_catalog package weight/size, UC SKU
        //   from UC's Easy Ship channel link. Shape: { products: { ucSku:
        //   { price, weight, length, width, height, amzSku, source } } }.
        if (action === 'delhiveryAmzProductInfo') {
          try {
            const data = await supabaseRpcJson(env, 'cp_amz_product_info');
            return json({ ok: true, products: (data && data.products) || {}, syncedAt: (data && data.syncedAt) || null, source: 'supabase' });
          } catch (e) {
            return json({ ok: false, error: 'Amazon product info unavailable: ' + e.message }, 502);
          }
        }

        // ── DELHIVERY — pincode serviceability pre-check, called from
        //   the order form before submission so a bad/non-serviceable
        //   pincode is caught immediately instead of after a failed
        //   order-creation attempt. Delhivery's own FAQ recommends this
        //   check before every order: a non-serviceable pin gets
        //   created as NSZ (non-serviceable zone) and bounced back
        //   anyway, so there's no upside to skipping it.
        // ══ EKART — FORWARD ORDERS (Create-Pickup, Courier = Ekart) ═══════
        // Same flow as Delhivery: pincode check → estimate → create → label
        // → live status. Orders are stored in delhivery_orders with
        // courier = 'Ekart' so they share the Recent orders list and the
        // daily Order ID serial. Helpers: getEkartToken, ekartBase,
        // createEkartForwardOrder, deriveEkartStage (bottom of file).

        // Pincode serviceability (Ekart Elite /api/v2/serviceability/{pin}).
        if (action === 'ekartCheckPincode') {
          const pin = url.searchParams.get('pin');
          if (!pin || !/^\d{6}$/.test(pin)) return json({ ok: false, error: 'Valid 6-digit pincode required' }, 400);
          if (!ekartConfigured(env)) return json({ ok: false, error: 'EKART_CLIENT_ID / EKART_USERNAME / EKART_PASSWORD are not set in Worker secrets' }, 500);
          let eJson;
          try {
            const token = await getEkartToken(env);
            const eResp = await fetch(ekartBase(env) + '/api/v2/serviceability/' + pin, { headers: { 'Authorization': 'Bearer ' + token } });
            eJson = await eResp.json();
          } catch (e) {
            return json({ ok: false, error: 'Ekart pincode lookup failed: ' + e.message }, 502);
          }
          if (!eJson || eJson.status !== true) return json({ ok: true, serviceable: false, remark: eJson && eJson.remark });
          const d = eJson.details || {};
          // pickupAvailable = reverse pickup from the customer at this PIN
          // (same field name Delhivery's check returns; Create-Pickup reads it).
          return json({ ok: true, serviceable: true, cod: !!d.cod, prepaid: d.forward_drop !== false,
            reversePickup: !!d.reverse_pickup, pickupAvailable: !!d.reverse_pickup, city: d.city || '', state: d.state || '' });
        }

        // Charge estimate before booking (Ekart /data/pricing/estimate,
        // FORWARD). An estimate only — never blocks creation.
        if (action === 'ekartEstimateCharge') {
          const pin = url.searchParams.get('pin');
          if (!pin || !/^\d{6}$/.test(pin)) return json({ ok: false, error: 'Valid 6-digit destination pincode required' }, 400);
          if (!ekartConfigured(env)) return json({ ok: false, error: 'Ekart credentials are not set in Worker secrets' }, 500);
          const num = (k, d) => Number(url.searchParams.get(k) || d);
          let eJson;
          try {
            const token = await getEkartToken(env);
            const eResp = await fetch(ekartBase(env) + '/data/pricing/estimate', {
              method: 'POST',
              headers: { 'Authorization': 'Bearer ' + token, 'Content-Type': 'application/json' },
              body: JSON.stringify({
                billingClientType: 'EXISTING_CLIENT',   // ITH is an onboarded account
                shippingDirection: url.searchParams.get('direction') === 'reverse' ? 'REVERSE' : 'FORWARD',
                serviceType: 'SURFACE',
                pickupPincode: Number(env.EKART_PICKUP_PIN || 421302),
                dropPincode: Number(pin),
                weight: num('weight', 500), length: num('length', 5), width: num('width', 5), height: num('height', 5),
                invoiceAmount: num('invoice_amount', 0),
                codAmount: url.searchParams.get('payment_mode') === 'COD' ? num('invoice_amount', 0) : 0
              })
            });
            const eText = await eResp.text();
            try { eJson = JSON.parse(eText); } catch (e) { eJson = { raw: eText }; }
            if (!eResp.ok) return json({ ok: false, error: 'Ekart estimate lookup returned ' + eResp.status, response: eJson }, 502);
          } catch (e) {
            return json({ ok: false, error: 'Ekart estimate lookup failed: ' + e.message }, 502);
          }
          const total = eJson && (eJson.total != null ? eJson.total : eJson.totalAmount);
          return json({ ok: true, estimated: total != null, totalAmount: total, response: eJson });
        }

        // Shipping label PDF (Ekart /api/v1/package/label, json_only=false),
        // streamed back so the browser can save it. First download = RTD.
        if (action === 'ekartGetLabel') {
          const tid = String(url.searchParams.get('waybill') || '').trim();
          if (!/^[A-Za-z0-9]{6,40}$/.test(tid)) return json({ ok: false, error: 'Valid tracking ID required' }, 400);
          if (!ekartConfigured(env)) return json({ ok: false, error: 'Ekart credentials are not set in Worker secrets' }, 500);
          let lResp;
          try {
            const token = await getEkartToken(env);
            lResp = await fetch(ekartBase(env) + '/api/v1/package/label?json_only=false', {
              method: 'POST',
              headers: { 'Authorization': 'Bearer ' + token, 'Content-Type': 'application/json', 'Accept': 'application/octet-stream' },
              body: JSON.stringify({ ids: [tid] })
            });
          } catch (e) {
            return json({ ok: false, error: 'Ekart label request failed: ' + e.message }, 502);
          }
          const type = lResp.headers.get('Content-Type') || '';
          if (!lResp.ok || /json|text\/html/i.test(type)) {
            const t = await lResp.text();
            return json({ ok: false, error: 'Ekart returned no label (' + lResp.status + ')', response: t.slice(0, 500) }, 502);
          }
          await ensureDelhiveryTable(env.DB);
          await markRtdIfPacker(request, env, tid);
          return new Response(lResp.body, {
            status: 200,
            headers: Object.assign({}, CORS, { 'Content-Type': 'application/pdf', 'Content-Disposition': 'attachment; filename="' + tid + '.pdf"' })
          });
        }

        // Live tracking for one Ekart shipment (order popup "Track now").
        // Ekart's /api/v1/track/{id} is public — no token needed.
        if (action === 'ekartTrack') {
          const tid = String(url.searchParams.get('waybill') || '').trim();
          if (!/^[A-Za-z0-9]{6,40}$/.test(tid)) return json({ ok: false, error: 'Valid tracking ID required' }, 400);
          let tJson;
          try {
            const tResp = await fetch(ekartBase(env) + '/api/v1/track/' + tid);
            const tText = await tResp.text();
            try { tJson = JSON.parse(tText); } catch (e) { tJson = { raw: tText.slice(0, 500) }; }
          } catch (e) {
            return json({ ok: false, error: 'Ekart tracking request failed: ' + e.message }, 502);
          }
          const tr = tJson && tJson.track;
          if (!tr) return json({ ok: false, error: 'No tracking data found for this shipment yet', response: tJson }, 502);
          await ensureDelhiveryTable(env.DB);
          const dirRow = await env.DB.prepare('SELECT direction FROM delhivery_orders WHERE waybill = ? LIMIT 1').bind(tid).first();
          const d = deriveEkartStage(tr, dirRow && dirRow.direction);
          await env.DB.prepare(
            "UPDATE delhivery_orders SET track_stage = ?, track_status = ?, reattempts = ?, tracked_at = datetime('now'), delivered_at = COALESCE(delivered_at, ?), scan_info = ? WHERE waybill = ?"
          ).bind(d.stage, d.rawStatus, d.reattempts, ekartDeliveredAt(tr, d.stage), ekartScanInfo(tr), tid).run();
          const scans = (tr.details || []).map(x => ({
            status: x.status || '', detail: x.desc || '', location: x.location || '',
            at: x.ctime ? new Date(Number(x.ctime)).toISOString() : ''
          })).sort((a, b) => (a.at < b.at ? 1 : -1));
          return json({ ok: true, status: tr.status || '', stage: d.stage, location: tr.location || '', detail: tr.desc || '', scans });
        }

        if (action === 'delhiveryCheckPincode') {
          const pin = url.searchParams.get('pin');
          if (!pin || !/^\d{6}$/.test(pin)) return json({ ok: false, error: 'Valid 6-digit pincode required' }, 400);
          if (!env.DELHIVERY_API_TOKEN) return json({ ok: false, error: 'DELHIVERY_API_TOKEN is not set in Worker secrets' }, 500);
          const base = env.DELHIVERY_BASE_URL || 'https://track.delhivery.com';
          let dJson;
          try {
            const dResp = await fetch(base + '/c/api/pin-codes/json/?filter_codes=' + pin, {
              headers: { 'Authorization': 'Token ' + env.DELHIVERY_API_TOKEN }
            });
            dJson = await dResp.json();
          } catch (e) {
            return json({ ok: false, error: 'Delhivery pincode lookup failed: ' + e.message }, 502);
          }
          const codes = dJson && dJson.delivery_codes;
          if (!codes || !codes.length) return json({ ok: true, serviceable: false });
          const pc = codes[0].postal_code || {};
          return json({
            ok: true, serviceable: true,
            cod: pc.cash === 'Y', prepaid: pc.pre_paid === 'Y', pickupAvailable: pc.pickup === 'Y',
            // Some tenants' responses also include city/state — pass through
            // if present, but the frontend must not assume they always are.
            city: pc.city || '', state: pc.state_code || pc.state || ''
          });
        }

        // ── DELHIVERY — approximate shipping-charge estimate, fetched
        //   before order creation so the person can see a rough cost
        //   and confirm. Uses Delhivery's Invoice/Rate Calculator API.
        //   Their own docs are explicit that this is an APPROXIMATION —
        //   "the actual amount charged by Delhivery can be different
        //   from what is calculated by this API" — so the frontend must
        //   present it as an estimate, never a guaranteed price, and
        //   must not block order creation if this call fails.
        if (action === 'delhiveryEstimateCharge') {
          const pin = url.searchParams.get('pin');
          const weightGrams = url.searchParams.get('weight') || '500';
          const paymentMode = url.searchParams.get('payment_mode') === 'COD' ? 'COD' : 'Pre-paid';
          if (!pin || !/^\d{6}$/.test(pin)) return json({ ok: false, error: 'Valid 6-digit destination pincode required' }, 400);
          if (!env.DELHIVERY_API_TOKEN) return json({ ok: false, error: 'DELHIVERY_API_TOKEN is not set in Worker secrets' }, 500);
          const base = env.DELHIVERY_BASE_URL || 'https://track.delhivery.com';
          // Origin pincode: E3 Bhiwandi (421302) by default — override with
          // DELHIVERY_ORIGIN_PIN if pickups ever move to a different warehouse.
          const originPin = env.DELHIVERY_ORIGIN_PIN || '421302';
          const params = new URLSearchParams({
            md: 'S',                 // Surface
            ss: 'Delivered',         // required by this endpoint; best-known value for a pre-booking estimate
            // Reverse pickup travels customer → warehouse, so swap the pins.
            d_pin: url.searchParams.get('direction') === 'reverse' ? originPin : pin,
            o_pin: url.searchParams.get('direction') === 'reverse' ? pin : originPin,
            cgm: String(weightGrams),
            pt: paymentMode
          });
          if (env.DELHIVERY_PICKUP_LOCATION) params.set('cl', env.DELHIVERY_PICKUP_LOCATION);
          let dJson;
          try {
            const dResp = await fetch(base + '/api/kinko/v1/invoice/charges/.json?' + params.toString(), {
              headers: { 'Authorization': 'Token ' + env.DELHIVERY_API_TOKEN }
            });
            const dText = await dResp.text();
            try { dJson = JSON.parse(dText); } catch (e) { dJson = { raw: dText }; }
            if (!dResp.ok) return json({ ok: false, error: 'Delhivery estimate lookup returned ' + dResp.status, response: dJson }, 502);
          } catch (e) {
            return json({ ok: false, error: 'Delhivery estimate lookup failed: ' + e.message }, 502);
          }
          // Response shape isn't formally documented beyond "an array with
          // a total_amount field" — handle both a bare object and an array
          // of one, and surface the raw response either way so the
          // frontend/log can show something useful even if parsing misses.
          const entry = Array.isArray(dJson) ? dJson[0] : dJson;
          const totalAmount = entry && (entry.total_amount != null ? entry.total_amount : entry.charge_amount);
          return json({ ok: true, estimated: totalAmount != null, totalAmount: totalAmount, response: dJson });
        }

        return json({ ok: false, error: 'Unknown action' }, 400);
      }

      // ── POST routes ───────────────────────────────────────
      if (request.method === 'POST') {

        // ── RETURNS MANAGER ──────────────────────────────────
        if (act === 'saveReturn') {
          await upsertReturn(env.DB, body.return);
          return json({ ok: true });
        }
        if (act === 'saveReturns') {
          const rows = body.returns || [];
          const BATCH = 20;
          for (let i = 0; i < rows.length; i += BATCH) {
            await Promise.all(rows.slice(i, i + BATCH).map(r => upsertReturn(env.DB, r)));
          }
          return json({ ok: true, count: rows.length });
        }
        if (act === 'saveFba') {
          const rows = body.fbaReturns || [];
          await Promise.all(rows.map(r => upsertFba(env.DB, r)));
          return json({ ok: true, count: rows.length });
        }
        if (act === 'setMeta') {
          const { key, value } = body;
          await env.DB.prepare(
            'INSERT INTO meta (key, value, updated_at) VALUES (?, ?, datetime("now")) ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at'
          ).bind(key, String(value)).run();
          return json({ ok: true });
        }
        if (act === 'setMetaBatch') {
          const pairs = body.pairs || [];
          await Promise.all(pairs.map(({ key, value }) =>
            env.DB.prepare(
              'INSERT INTO meta (key, value, updated_at) VALUES (?, ?, datetime("now")) ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at'
            ).bind(key, String(value)).run()
          ));
          return json({ ok: true });
        }
        if (act === 'saveAll') {
          const { returns, fbaReturns, masterPairs } = body;
          const BATCH = 20;
          for (let i = 0; i < (returns||[]).length; i += BATCH) {
            await Promise.all(returns.slice(i, i+BATCH).map(r => upsertReturn(env.DB, r)));
          }
          await Promise.all((fbaReturns||[]).map(r => upsertFba(env.DB, r)));
          await Promise.all((masterPairs||[]).map(({ key, value }) =>
            env.DB.prepare(
              'INSERT INTO meta (key, value, updated_at) VALUES (?, ?, datetime("now")) ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at'
            ).bind(key, String(value)).run()
          ));
          return json({ ok: true });
        }

        // ── RETURNS MANAGER — [TEMP] wipe ALL return logs ────
        if (act === 'wipeAllReturns') {
          await env.DB.batch([
            env.DB.prepare('DELETE FROM returns'),
            env.DB.prepare('DELETE FROM fba_returns')
          ]);
          return json({ ok: true });
        }

        // ── STOCK TAKING ──────────────────────────────────────
        if (act === 'saveBox') {
          await ensureStockTables(env.DB);
          const b = body.box;
          await env.DB.prepare(`
            INSERT INTO stock_master (id, sku, name, qty, box_num, counted_by, date, notes, saved, created_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, datetime('now'))
            ON CONFLICT(id) DO UPDATE SET
              sku=excluded.sku, name=excluded.name, qty=excluded.qty,
              box_num=excluded.box_num, counted_by=excluded.counted_by,
              date=excluded.date, notes=excluded.notes, saved=1,
              updated_at=datetime('now')
          `).bind(
            String(b.id), b.sku, b.name, b.qty,
            b.boxNum || 1, b.countedBy || '', b.date || '', b.notes || ''
          ).run();
          return json({ ok: true });
        }
        if (act === 'deleteBox') {
          await env.DB.prepare('DELETE FROM stock_master WHERE id = ?').bind(String(body.id)).run();
          return json({ ok: true });
        }
        if (act === 'deleteSKU') {
          await env.DB.prepare('DELETE FROM stock_master WHERE LOWER(sku) = LOWER(?)').bind(body.sku).run();
          return json({ ok: true });
        }
        if (act === 'saveLoose') {
          await ensureStockTables(env.DB);
          const l = body.loose;
          await env.DB.prepare(`
            INSERT INTO stock_loose (id, sku, name, qty, location, date, created_at)
            VALUES (?, ?, ?, ?, ?, ?, datetime('now'))
            ON CONFLICT(sku) DO UPDATE SET
              qty=excluded.qty, location=excluded.location,
              date=excluded.date, updated_at=datetime('now')
          `).bind(String(l.id), l.sku, l.name || '', l.qty, l.location || '', l.date || '').run();
          return json({ ok: true });
        }
        if (act === 'deleteLoose') {
          await env.DB.prepare('DELETE FROM stock_loose WHERE id = ?').bind(String(body.id)).run();
          return json({ ok: true });
        }
        if (act === 'saveUCDisable') {
          await ensureStockTables(env.DB);
          const u = body.entry;
          await env.DB.prepare(`
            INSERT INTO stock_uc_disable (id, sku, note, date, created_at)
            VALUES (?, ?, ?, ?, datetime('now'))
            ON CONFLICT(id) DO NOTHING
          `).bind(String(u.id), u.sku, u.note || '', u.date || '').run();
          return json({ ok: true });
        }
        if (act === 'deleteUCDisable') {
          await env.DB.prepare('DELETE FROM stock_uc_disable WHERE id = ?').bind(String(body.id)).run();
          return json({ ok: true });
        }
        if (act === 'saveStockSettings') {
          await ensureStockTables(env.DB);
          const { persons, categories } = body;
          await Promise.all([
            env.DB.prepare(`INSERT INTO stock_settings (key, value, updated_at) VALUES ('persons', ?, datetime('now')) ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at`).bind(JSON.stringify(persons || [])).run(),
            env.DB.prepare(`INSERT INTO stock_settings (key, value, updated_at) VALUES ('categories', ?, datetime('now')) ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at`).bind(JSON.stringify(categories || [])).run()
          ]);
          return json({ ok: true });
        }
        if (act === 'saveBinAllotment') {
          await ensureStockTables(env.DB);
          await env.DB.prepare('INSERT OR REPLACE INTO bin_allotment (sku, bin) VALUES (?, ?)').bind(body.sku, body.bin).run();
          return json({ ok: true });
        }
        if (act === 'deleteBinAllotment') {
          await env.DB.prepare('DELETE FROM bin_allotment WHERE sku = ?').bind(body.sku).run();
          return json({ ok: true });
        }

        // ── SCANNER ───────────────────────────────────────────
        if (act === 'scannerLogin') {
          await ensureScannerTables(env.DB);
          const { username, password } = body;
          const user = await env.DB.prepare(
            'SELECT id, username, role FROM scanner_users WHERE username = ? AND password = ?'
          ).bind(username.toLowerCase().trim(), password).first();
          if (!user) return json({ ok: false, error: 'Invalid credentials' });
          return json({ ok: true, user });
        }
        if (act === 'scannerCreateSession') {
          await ensureScannerTables(env.DB);
          const { name, created_by } = body;
          await env.DB.prepare("UPDATE scanner_sessions SET status = 'closed', closed_at = datetime('now') WHERE status = 'active'").run();
          const result = await env.DB.prepare('INSERT INTO scanner_sessions (name, created_by) VALUES (?, ?)').bind(name, created_by).run();
          const session = await env.DB.prepare('SELECT * FROM scanner_sessions WHERE id = ?').bind(result.meta.last_row_id).first();
          return json({ ok: true, session });
        }
        if (act === 'scannerCloseSession') {
          await env.DB.prepare("UPDATE scanner_sessions SET status = 'closed', closed_at = datetime('now') WHERE id = ?").bind(body.session_id).run();
          return json({ ok: true });
        }
        if (act === 'scannerSaveRecord') {
          await ensureScannerTables(env.DB);
          const { record } = body;
          const result = await env.DB.prepare(
            'INSERT INTO scanner_records (session_id, sku, qty, type, scanned_by, scanned_at, box_id) VALUES (?, ?, ?, ?, ?, ?, ?)'
          ).bind(record.session_id, record.sku, record.qty, record.type, record.scanned_by, record.scanned_at, record.box_id || '').run();
          return json({ ok: true, id: result.meta.last_row_id });
        }
        if (act === 'scannerSessionRecords') {
          const { session_id } = body;
          const rows = await env.DB.prepare('SELECT * FROM scanner_records WHERE session_id = ? ORDER BY scanned_at ASC').bind(session_id).all();
          return json({ ok: true, records: rows.results || [] });
        }
        if (act === 'scannerAddUser') {
          await ensureScannerTables(env.DB);
          const { username, password, role } = body;
          try {
            const result = await env.DB.prepare('INSERT INTO scanner_users (username, password, role) VALUES (?, ?, ?)').bind(username.toLowerCase().trim(), password, role).run();
            return json({ ok: true, id: result.meta.last_row_id });
          } catch(e) {
            return json({ ok: false, error: 'Username already exists' });
          }
        }
        if (act === 'scannerDeleteUser') {
          await env.DB.prepare('DELETE FROM scanner_users WHERE id = ?').bind(body.id).run();
          return json({ ok: true });
        }

        // ── LABEL GENERATOR — save/delete library model ──────
        if (act === 'saveLibModel') {
          await ensureLibTable(env.DB);
          const { model_name, category, mrp, brand, sales, dims, mfgdate, fk_skus_json } = body;
          await env.DB.prepare(`
            INSERT INTO sku_library (model_name, category, mrp, brand, sales, dims, mfgdate, fk_skus_json, updated_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, datetime('now'))
            ON CONFLICT(model_name) DO UPDATE SET
              category=excluded.category, mrp=excluded.mrp, brand=excluded.brand,
              sales=excluded.sales, dims=excluded.dims, mfgdate=excluded.mfgdate,
              fk_skus_json=excluded.fk_skus_json, updated_at=excluded.updated_at
          `).bind(model_name, category||'', mrp||'', brand||'tomahawk', sales||'', dims||'', mfgdate||'', fk_skus_json||'[]').run();
          return json({ ok: true });
        }
        if (act === 'deleteLibModel') {
          await env.DB.prepare('DELETE FROM sku_library WHERE model_name = ?').bind(body.model_name).run();
          return json({ ok: true });
        }

        // ── GATE PASS — sync image CSV to D1 ─────────────────
        if (act === 'syncGpImages') {
          await ensureGpTables(env.DB);
          const { raw } = body;
          if (!raw || !raw.trim()) return json({ ok: false, error: 'No file content provided' });

          const lines = raw.split(/\r?\n/).filter(l => l.trim());
          if (lines.length < 2) return json({ ok: false, error: 'File has no data rows' });

          const sep = lines[0].includes('\t') ? '\t' : ',';
          const headers = lines[0].split(sep).map(h => h.trim().replace(/^"|"$/g, '').toLowerCase());

          const skuIdx = headers.indexOf('skucode');
          const imgIdx = headers.indexOf('imageurl');
          if (skuIdx === -1 || imgIdx === -1) {
            return json({ ok: false, error: `Columns not found. Need: skuCode, imageUrl. Got: ${headers.join(', ')}` });
          }

          const map = {};
          let skipped_blank = 0, skipped_dupe = 0;
          for (let i = 1; i < lines.length; i++) {
            const cols = lines[i].split(sep).map(c => c.trim().replace(/^"|"$/g, ''));
            const sku = (cols[skuIdx] || '').trim();
            const img = (cols[imgIdx] || '').trim();
            if (!sku) continue;
            if (!img) { skipped_blank++; continue; }
            if (map[sku]) skipped_dupe++;
            map[sku] = img;
          }

          const entries = Object.entries(map);
          if (!entries.length) return json({ ok: false, error: 'No rows had both skuCode and imageUrl filled in' });

          const BATCH = 20;
          for (let i = 0; i < entries.length; i += BATCH) {
            await Promise.all(entries.slice(i, i + BATCH).map(([sku, img]) =>
              env.DB.prepare(`
                INSERT INTO gp_image_cache (uc_sku, image_url, updated_at)
                VALUES (?, ?, datetime('now'))
                ON CONFLICT(uc_sku) DO UPDATE SET
                  image_url  = excluded.image_url,
                  updated_at = excluded.updated_at
              `).bind(sku, img).run()
            ));
          }

          const images = entries.map(([uc_sku, image_url]) => ({ uc_sku, image_url }));
          return json({ ok: true, synced: entries.length, skipped_blank, skipped_dupe, images });
        }

        // ── GATE PASS — save SKU map bulk ─────────────────────
        if (act === 'saveSkuMapBulk') {
          await ensureGpTables(env.DB);
          const map = body.map || [];
          const BATCH = 20;
          for (let i = 0; i < map.length; i += BATCH) {
            await Promise.all(map.slice(i, i + BATCH).map(m =>
              env.DB.prepare(`
                INSERT INTO sku_map (uc_sku, internal_sku, pcs_per_carton, image_url, category, source)
                VALUES (?, ?, ?, ?, ?, ?)
                ON CONFLICT(uc_sku) DO UPDATE SET
                  internal_sku = excluded.internal_sku,
                  pcs_per_carton = excluded.pcs_per_carton,
                  image_url = excluded.image_url,
                  category = excluded.category,
                  source = excluded.source
              `).bind(
                m.ucSku, m.internalSku || '', m.pcsPerCarton || null,
                m.imageUrl || '', m.category || '', m.source || 'inline'
              ).run()
            ));
          }
          return json({ ok: true, count: map.length });
        }

        // ── GATE PASS — reset all box counters [TEMP] ────────
        if (act === 'resetBoxCounters') {
          await ensureGpTables(env.DB);
          await env.DB.prepare('DELETE FROM box_counters').run();
          return json({ ok: true });
        }
        if (act === 'getNextBoxSeq') {
          await ensureGpTables(env.DB);
          const { key } = body;
          await env.DB.prepare(`
            INSERT INTO box_counters (key, seq) VALUES (?, 1)
            ON CONFLICT(key) DO UPDATE SET seq = seq + 1
          `).bind(key).run();
          const row = await env.DB.prepare('SELECT seq FROM box_counters WHERE key = ?').bind(key).first();
          return json({ ok: true, seq: row?.seq || 1 });
        }

        // ── GATE PASS — save one B&W image to D1 ─────────────
        if (act === 'saveBwImage') {
          await ensureGpTables(env.DB);
          const { ucSku, bwImageUrl, bwSourceUrl } = body;
          if (!ucSku || !bwImageUrl) return json({ ok: false, error: 'ucSku and bwImageUrl required' }, 400);
          await env.DB.prepare(`
            INSERT INTO gp_bw_images (uc_sku, bw_image_url, bw_source_url, updated_at)
            VALUES (?, ?, ?, datetime('now'))
            ON CONFLICT(uc_sku) DO UPDATE SET
              bw_image_url  = excluded.bw_image_url,
              bw_source_url = excluded.bw_source_url,
              updated_at    = excluded.updated_at
          `).bind(ucSku, bwImageUrl, bwSourceUrl || '').run();
          return json({ ok: true });
        }

        // ── GATE PASS — delete one B&W image from D1 ─────────
        if (act === 'deleteBwImage') {
          await ensureGpTables(env.DB);
          const { ucSku } = body;
          if (!ucSku) return json({ ok: false, error: 'ucSku required' }, 400);
          await env.DB.prepare('DELETE FROM gp_bw_images WHERE uc_sku = ?').bind(ucSku).run();
          return json({ ok: true });
        }

        // ── SKU MASTER — upsert one row ───────────────────────
        if (act === 'sm_upsert') {
          await ensureSkuMasterTable(env.DB);
          await upsertSkuMaster(env.DB, body.row || body);
          return json({ ok: true });
        }

        // ── SKU MASTER — upsert many rows at once ─────────────
        if (act === 'sm_upsertBulk') {
          await ensureSkuMasterTable(env.DB);
          const rows = body.rows || [];
          const BATCH = 20;
          for (let i = 0; i < rows.length; i += BATCH) {
            await Promise.all(rows.slice(i, i + BATCH).map(r => upsertSkuMaster(env.DB, r)));
          }
          return json({ ok: true, count: rows.length });
        }

        // ── SKU MASTER — delete one row ───────────────────────
        if (act === 'sm_delete') {
          await ensureSkuMasterTable(env.DB);
          const { ucSku } = body;
          if (!ucSku) return json({ ok: false, error: 'ucSku required' }, 400);
          await env.DB.prepare('DELETE FROM sku_master WHERE uc_sku = ?').bind(ucSku).run();
          return json({ ok: true });
        }

        // ── SKU MASTER — [ONE-TIME] migrate legacy tables ─────
        if (act === 'sm_migrateLegacy') {
          await ensureSkuMasterTable(env.DB);
          await ensureGpTables(env.DB);
          const [mapRows, imgRows, bwRows] = await Promise.all([
            env.DB.prepare('SELECT * FROM sku_map').all(),
            env.DB.prepare('SELECT * FROM gp_image_cache').all(),
            env.DB.prepare('SELECT * FROM gp_bw_images').all()
          ]);
          const merged = {};
          (mapRows.results || []).forEach(r => {
            merged[r.uc_sku] = {
              ucSku: r.uc_sku, internalSku: r.internal_sku || '', category: r.category || '',
              qtyPerBox: r.pcs_per_carton || null, imageUrl: r.image_url || ''
            };
          });
          (imgRows.results || []).forEach(r => {
            if (!merged[r.uc_sku]) merged[r.uc_sku] = { ucSku: r.uc_sku };
            if (!merged[r.uc_sku].imageUrl) merged[r.uc_sku].imageUrl = r.image_url || '';
          });
          (bwRows.results || []).forEach(r => {
            if (!merged[r.uc_sku]) merged[r.uc_sku] = { ucSku: r.uc_sku };
            merged[r.uc_sku].bwImageUrl = r.bw_image_url || '';
            merged[r.uc_sku].bwSourceUrl = r.bw_source_url || '';
          });
          const entries = Object.values(merged);
          const BATCH = 20;
          for (let i = 0; i < entries.length; i += BATCH) {
            await Promise.all(entries.slice(i, i + BATCH).map(r => upsertSkuMaster(env.DB, Object.assign({ updatedBy: 'migration' }, r))));
          }
          return json({ ok: true, migrated: entries.length });
        }

        // ── GATE PASS — save one app setting ──────────────────
        if (act === 'gp_saveSetting') {
          await ensureGpSettingsTable(env.DB);
          const { key, value } = body;
          if (!key) return json({ ok: false, error: 'key required' }, 400);
          await env.DB.prepare(`
            INSERT INTO gp_settings (key, value, updated_at)
            VALUES (?, ?, datetime('now'))
            ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
          `).bind(key, value == null ? '' : String(value)).run();
          return json({ ok: true });
        }


        // ── RETURNS VERIFIER — auto-read a slip photo (Workers AI) ────────
        // The vision model ONLY transcribes the handwriting (row, SKU text,
        // qty text). Matching each reading to an enabled UC SKU happens in
        // the browser, so the model can never invent a SKU, and the prompt
        // stays small (cheap on the free daily allowance). No Claude/Gemini.
        if (act === 'readReturnsSlip') {
          if (!env.AI) return json({ ok: false, error: 'Workers AI binding missing (check [ai] in wrangler.toml)' }, 500);
          const imageB64 = String(body.image_base64 || '');
          const mime = String(body.mime_type || 'image/jpeg');
          if (!imageB64) return json({ ok: false, error: 'image_base64 required' }, 400);
          const prompt =
            'This is a photo of a handwritten TOMAHAWK "Returns Slip". It has a printed table with columns #, SKU and QTY ' +
            '(rows numbered 1 to 25) and a handwritten Date near the top right.\n' +
            'Transcribe EVERY filled row, top to bottom, including hard-to-read ones. Copy the SKU text exactly as written ' +
            '(letters, digits, dashes). Ignore descriptive words written after the SKU such as "Laser Level" or "combo". ' +
            'Copy the QTY exactly as written (e.g. "2" or "8+1").\n' +
            'Reply with JSON only, no other text: ' +
            '{"date":"date as written","lines":[{"row":1,"sku":"MGK-3000","qty":"6"}]}';
          const dataUrl = 'data:' + mime + ';base64,' + imageB64;
          const models = ['@cf/meta/llama-4-scout-17b-16e-instruct', '@cf/mistralai/mistral-small-3.1-24b-instruct'];
          let lastErr = '';
          for (const model of models) {
            try {
              const out = await env.AI.run(model, {
                messages: [{ role: 'user', content: [
                  { type: 'text', text: prompt },
                  { type: 'image_url', image_url: { url: dataUrl } }
                ] }],
                max_tokens: 2048, temperature: 0
              });
              let resp = out && out.response;
              let parsed = null;
              if (resp && typeof resp === 'object') parsed = resp;
              else {
                const txt = String(resp || '').replace(/```json|```/g, '');
                const a = txt.indexOf('{'), b = txt.lastIndexOf('}');
                if (a !== -1 && b > a) parsed = JSON.parse(txt.slice(a, b + 1));
              }
              if (!parsed || !Array.isArray(parsed.lines)) { lastErr = model + ': no readable JSON'; continue; }
              const lines = parsed.lines.map(l => ({
                row: parseInt(l.row, 10) || null,
                sku: String(l.sku || '').trim(),
                qty: String(l.qty == null ? '' : l.qty).trim()
              })).filter(l => l.sku || l.qty);
              return json({ ok: true, model, date: String(parsed.date || ''), lines });
            } catch (e) { lastErr = model + ': ' + e.message; }
          }
          return json({ ok: false, error: 'Auto-read failed — ' + lastErr }, 502);
        }

        // ── RETURNS VERIFIER — queue one slip for UC push (SK's panel) ────
        // Only 'pending' or 'failed' slips can be queued, so a slip can
        // never be queued twice while a push is waiting or done.
        // ── RETURNS VERIFIER — GRN verified in Uniware -> resume for putaway ──
        // Only for a PO-flow return that is 'partial' (PO + GRN exist). Steps,
        // PO code and history are kept; the claim hands it out with resume=true
        // so the script continues from QC/putaway — never a new PO or GRN.
        if (act === 'rsv_grnVerified') {
          await ensureReturnsSlipsTable(env.DB);
          const id = parseInt(body.id, 10);
          if (!id) return json({ ok: false, error: 'id required' }, 400);
          const sessionUser = await resolveSession(request, env.DB);
          const who = (sessionUser && (sessionUser.display_name || sessionUser.username)) || 'unauthenticated';
          const res = await env.DB.prepare(
            "UPDATE returns_slips SET uc_status = 'queued', uc_requested_by = ?, uc_requested_at = datetime('now'), uc_claimed_at = NULL, " +
            "uc_message = 'GRN verified in Uniware by ' || ? || ' — waiting for putaway' " +
            "WHERE id = ? AND uc_status = 'partial' AND uc_steps_json IS NOT NULL"
          ).bind(who, who, id).run();
          if (!res.meta || !res.meta.changes) return json({ ok: false, error: 'Only a partly pushed PO return can be sent for putaway' }, 409);
          return json({ ok: true });
        }

        if (act === 'rsv_requestUcPush') {
          await ensureReturnsSlipsTable(env.DB);
          const id = parseInt(body.id, 10);
          if (!id) return json({ ok: false, error: 'id required' }, 400);
          const sessionUser = await resolveSession(request, env.DB);
          const who = (sessionUser && (sessionUser.display_name || sessionUser.username)) || 'unauthenticated';
          const res = await env.DB.prepare(
            "UPDATE returns_slips SET uc_status = 'queued', uc_requested_by = ?, uc_requested_at = datetime('now'), uc_message = NULL, uc_claimed_at = NULL, uc_failed_json = NULL " +
            "WHERE id = ? AND (COALESCE(uc_status, 'pending') IN ('pending', 'failed') " +
            "OR (uc_status = 'pushing' AND uc_claimed_at < datetime('now', '-15 minutes')))"
          ).bind(who, id).run();
          const row = await env.DB.prepare(
            "SELECT id, COALESCE(uc_status, 'pending') AS uc_status, uc_requested_by, uc_requested_at FROM returns_slips WHERE id = ?"
          ).bind(id).first();
          if (!row) return json({ ok: false, error: 'Return not found' }, 404);
          if (!res.meta || !res.meta.changes) return json({ ok: false, error: 'Already ' + row.uc_status, slip: row }, 409);
          return json({ ok: true, slip: row });
        }

        // ── RETURNS VERIFIER — SK's push script: claim queued returns ─────
        // Hands out every 'queued' slip (max 20) and marks each 'pushing'
        // in the same step, so a slip is never handed out twice. Target is
        // fixed by the business rule: facility E3, GOOD_INVENTORY, ADD.
        if (act === 'rsv_ucClaim') {
          if (!healthTokenOk(request, env)) return json({ ok: false, error: 'Invalid or missing health token' }, 401);
          await ensureReturnsSlipsTable(env.DB);
          const rows = await env.DB.prepare(
            "SELECT id, slip_date, items_json, total_qty, return_no, uc_steps_json, uc_po_code FROM returns_slips WHERE uc_status = 'queued' ORDER BY id ASC LIMIT 20"
          ).all();
          const out = [];
          for (const r of (rows.results || [])) {
            // Conditional update = the claim. If another run grabbed it first, changes = 0 and we skip it.
            const upd = await env.DB.prepare(
              "UPDATE returns_slips SET uc_status = 'pushing', uc_claimed_at = datetime('now') WHERE id = ? AND uc_status = 'queued'"
            ).bind(r.id).run();
            if (!upd.meta || !upd.meta.changes) continue;
            const returnNo = r.return_no || ('RTN-' + String(r.id).padStart(5, '0'));
            out.push({
              id: r.id,
              return_no: returnNo,
              slip_date: r.slip_date,
              mode: 'purchase_order',                          // PO -> GRN -> putaway (no direct adjustment)
              steps: ['vendor_mapping', 'po', 'grn', 'qc', 'putaway'],   // GRN lands in QC PENDING — mark QC complete before putaway
              po_number: returnNo,                             // PO number = return number
              vendor_code: 'Adjustment',                      // UC Vendor Code — use this to find the vendor
              vendor_name: 'Returns',                          // UC Vendor Name (shown as "Returns (Adjustment)")
              vendor_unit_price: 100,                          // every line, and for new vendor SKU mappings
              vendor_sku_rule: 'same_as_item_sku',             // Vendor SKU Code = Item Type SKU Code
              facility_code: 'industrialtoolsandhardware',     // E3 — always
              inventory_type: 'GOOD_INVENTORY',                // always
              putaway_shelf: 'DEFAULT',                        // UC's default putaway shelf in E3
              remark: 'Return Received - ' + returnNo,
              total_qty: r.total_qty,
              items: JSON.parse(r.items_json || '[]'),         // [{ sku, qty }], enabled simple UC SKUs, merged
              // resume=true: "GRN Verified" was clicked — PO + GRN already exist and
              // QC was completed in Uniware. Continue from putaway on the SAME GRN.
              resume: !!r.uc_steps_json,
              previous_steps: r.uc_steps_json ? JSON.parse(r.uc_steps_json) : null,
              po_code: r.uc_po_code || null
            });
          }
          return json({ ok: true, returns: out });
        }

        // ── RETURNS VERIFIER — SK's push script: report the UC result ─────
        // body: { id, ok: true|false, message, pushed_items:[{sku,qty}],
        //         failed_items:[{sku,qty,error}] }
        //   no failed_items            -> 'pushed'
        //   failed + some pushed       -> 'partial' (good SKUs are in UC)
        //   failed + nothing pushed    -> 'failed'
        // Only a slip currently 'pushing' can be reported on.
        if (act === 'rsv_ucReport') {
          if (!healthTokenOk(request, env)) return json({ ok: false, error: 'Invalid or missing health token' }, 401);
          await ensureReturnsSlipsTable(env.DB);
          const id = parseInt(body.id, 10);
          if (!id || typeof body.ok !== 'boolean') return json({ ok: false, error: 'id and ok (true/false) required' }, 400);
          const msg = String(body.message == null ? '' : body.message).slice(0, 4000);
          const failed = (Array.isArray(body.failed_items) ? body.failed_items : []).map(f => ({
            sku: String((f && f.sku) || ''), qty: parseInt(f && f.qty, 10) || 0, error: String((f && f.error) || '').slice(0, 1000)
          })).filter(f => f.sku);
          const pushedCount = Array.isArray(body.pushed_items) ? body.pushed_items.length : 0;
          // steps = { po, grn, putaway } each 'done' | 'failed' | 'manual'
          const stepsIn = (body.steps && typeof body.steps === 'object') ? body.steps : null;
          const clean = v => (['done', 'failed', 'manual'].includes(v) ? v : null);
          const steps = stepsIn ? { po: clean(stepsIn.po), grn: clean(stepsIn.grn), qc: clean(stepsIn.qc), putaway: clean(stepsIn.putaway) } : null;
          let status;
          if (steps) {
            // PO flow: fully done = all three steps done, no rejected SKUs.
            // qc is required once the script reports it (older reports had no qc step)
            const allDone = steps.po === 'done' && steps.grn === 'done' && steps.putaway === 'done' &&
                            (!('qc' in stepsIn) || steps.qc === 'done');
            if (allDone && !failed.length) status = 'pushed';
            else if (steps.po === 'done') status = 'partial';   // PO exists — finish the rest in UC
            else status = 'failed';
          } else if (body.ok && !failed.length) status = 'pushed';
          else if (failed.length && (pushedCount > 0 || body.ok)) status = 'partial';
          else status = 'failed';
          const res = await env.DB.prepare(
            "UPDATE returns_slips SET uc_status = ?, uc_message = ?, uc_failed_json = ?, uc_steps_json = ?, uc_po_code = COALESCE(?, uc_po_code), " +
            "uc_pushed_at = CASE WHEN ? IN ('pushed','partial') THEN datetime('now') ELSE uc_pushed_at END " +
            "WHERE id = ? AND uc_status = 'pushing'"
          ).bind(status, msg || (status === 'failed' ? 'Push failed (no error text returned)' : ''),
                 failed.length ? JSON.stringify(failed) : null, steps ? JSON.stringify(steps) : null,
                 body.po_code ? String(body.po_code).slice(0, 100) : null, status, id).run();
          if (!res.meta || !res.meta.changes) {
            const row = await env.DB.prepare("SELECT COALESCE(uc_status, 'pending') AS uc_status FROM returns_slips WHERE id = ?").bind(id).first();
            return json({ ok: false, error: row ? 'Return is ' + row.uc_status + ', not pushing' : 'Return not found' }, 409);
          }
          return json({ ok: true, status });
        }

        // ── RETURNS VERIFIER — failed SKUs were added by hand in UC ───────
        if (act === 'rsv_markManualDone') {
          await ensureReturnsSlipsTable(env.DB);
          const id = parseInt(body.id, 10);
          if (!id) return json({ ok: false, error: 'id required' }, 400);
          const sessionUser = await resolveSession(request, env.DB);
          const who = (sessionUser && (sessionUser.display_name || sessionUser.username)) || 'unauthenticated';
          const res = await env.DB.prepare(
            "UPDATE returns_slips SET uc_status = 'pushed', uc_pushed_at = COALESCE(uc_pushed_at, datetime('now')), " +
            "uc_message = TRIM(COALESCE(uc_message, '') || ' · Failed SKUs added manually in UC by ' || ? || ' on ' || datetime('now')) " +
            "WHERE id = ? AND uc_status IN ('partial', 'failed')"
          ).bind(who, id).run();
          if (!res.meta || !res.meta.changes) return json({ ok: false, error: 'Only partial or failed returns can be marked done' }, 409);
          return json({ ok: true });
        }

        // ── RETURNS VERIFIER — save one verified slip ─────────────────────
        // items = [{ sku, qty }] already merged by SKU on the frontend;
        // re-merged here anyway so the stored slip is always clean.
        if (act === 'saveReturnsSlip') {
          await ensureReturnsSlipsTable(env.DB);
          const slipDate = String(body.slip_date || '').slice(0, 10);
          if (!/^\d{4}-\d{2}-\d{2}$/.test(slipDate)) return json({ ok: false, error: 'slip_date (YYYY-MM-DD) required' }, 400);
          if (!Array.isArray(body.items) || !body.items.length) return json({ ok: false, error: 'items required' }, 400);
          const merged = {}; const order = [];
          for (const it of body.items) {
            const sku = String((it && it.sku) || '').trim();
            const qty = parseInt(it && it.qty, 10);
            if (!sku || !(qty > 0)) return json({ ok: false, error: 'Every line needs a SKU and a qty above 0' }, 400);
            if (!(sku in merged)) { merged[sku] = 0; order.push(sku); }
            merged[sku] += qty;
          }
          const items = order.map(sku => ({ sku, qty: merged[sku] }));
          // Hard rule: only ENABLED SIMPLE UC SKUs, checked against the live
          // UC list at save time — disabled SKUs and bundles are refused.
          let live;
          try { live = await rsvLiveSimpleSkus(env); }
          catch (e) { return json({ ok: false, error: 'Could not check SKUs against live UC (' + e.message + ') — try again' }, 502); }
          const liveSet = new Set(live.skus);
          const bad = items.filter(i => !liveSet.has(i.sku)).map(i => i.sku);
          if (bad.length) return json({ ok: false, error: 'Not enabled simple SKUs in UC: ' + bad.join(', '), bad_skus: bad }, 400);
          const totalQty = items.reduce((a, i) => a + i.qty, 0);
          const lineCount = parseInt(body.line_count, 10) || items.length;
          const sessionUser = await resolveSession(request, env.DB);
          const who = (sessionUser && (sessionUser.display_name || sessionUser.username)) || 'unauthenticated';
          // Return number = UC PO number: RTN/MMYY/NNN, MMYY = month submitted
          // (IST), counter restarts every month.
          const ist = new Date(Date.now() + 5.5 * 3600 * 1000);
          const mmyy = String(ist.getUTCMonth() + 1).padStart(2, '0') + String(ist.getUTCFullYear()).slice(-2);
          const prefix = 'RTN/' + mmyy + '/';
          const last = await env.DB.prepare(
            "SELECT MAX(CAST(substr(return_no, 10) AS INTEGER)) AS n FROM returns_slips WHERE return_no LIKE ?"
          ).bind(prefix + '%').first();
          const returnNo = prefix + String(((last && last.n) || 0) + 1).padStart(3, '0');
          const res = await env.DB.prepare(
            'INSERT INTO returns_slips (slip_date, items_json, line_count, total_qty, created_by, return_no) VALUES (?, ?, ?, ?, ?, ?)'
          ).bind(slipDate, JSON.stringify(items), lineCount, totalQty, who, returnNo).run();
          const newId = res.meta && res.meta.last_row_id;
          // Optional slip photo (compressed JPEG, base64) — stored separately.
          const photo = String(body.photo_b64 || '');
          if (newId && photo && photo.length < 1500000 && /^[A-Za-z0-9+/=]+$/.test(photo.slice(0, 200))) {
            await ensureReturnsSlipPhotosTable(env.DB);
            await env.DB.prepare('INSERT OR REPLACE INTO returns_slip_photos (slip_id, mime, data_b64) VALUES (?, ?, ?)')
              .bind(newId, 'image/jpeg', photo).run();
          }
          return json({ ok: true, id: res.meta && res.meta.last_row_id, return_no: returnNo, total_qty: totalQty, sku_count: items.length });
        }

        // ── OPS CHATBOT — natural-language stock lookup ───────────────────
        // "How much stock do I have on <SKU>" style Q&A. Every question reads
        // the Supabase API mirror live (chatInventoryLive +
        // chatGatepassPendingLive) — no GAS bridge, no Google Sheet, no cache.
        if (act === 'chatAsk') {
          const { message } = body || {};
          if (!message || !String(message).trim()) return json({ ok: false, error: 'message required' }, 400);

          const [invData, gpData] = await Promise.all([
            chatInventoryLive(env).catch(e => ({ error: e.message })),
            chatGatepassPendingLive(env).catch(e => ({ error: e.message }))
          ]);

          if (invData.error) return json({ ok: false, error: 'Stock lookup failed (Supabase): ' + invData.error });
          const invRows = invData.rows;
          const gpUnavailable = !!(gpData && gpData.error);
          const gpMap = gpUnavailable ? {} : gpData;

          let matches = findSkuMatches(message, invRows);
          if (!matches.length) {
            const words = String(message).split(/[\s,]+/).filter(w => w.length >= 3);
            for (const w of words) {
              matches = findSkuMatches(w, invRows);
              if (matches.length) break;
            }
          }

          if (!matches.length) {
            return json({ ok: true, answer: "I couldn't find a SKU matching that in Unicommerce — try the exact SKU code or part of the product name.", matches: [] });
          }

          const context = matches.slice(0, 5).map(r => ({
            sku: r.skuCode,
            name: r.name,
            E3: Number(r.E3_stock) || 0,
            G4: Number(r.G4_stock) || 0,
            total: (Number(r.E3_stock) || 0) + (Number(r.G4_stock) || 0),
            gpReserved: gpUnavailable ? null : (Number(gpMap[r.skuCode]) || 0)
          }));

          const systemPrompt = 'You are a warehouse inventory assistant for TomahawkTools. Answer using ONLY the stock data provided in the user message — never guess or invent numbers, and say so plainly if the data doesn\'t cover what was asked. Be concise (1-3 sentences), plain text, no markdown, no bullet points.\n\n'
            + 'Field meanings: E3 and G4 are available stock at those two warehouses (from Unicommerce, synced about every 15 minutes). total is E3+G4 combined. gpReserved is stock already gate-passed out on an open/pending gate pass that hasn\'t closed yet — it is a separate "committed but not yet shipped" bucket, NOT included in E3/G4/total. gpReserved being null means that feed is temporarily unavailable, not zero.';
          const userPrompt = 'Stock data (JSON): ' + JSON.stringify(context) + '\n\nQuestion: ' + message;

          try {
            const aiResp = await env.AI.run('@cf/meta/llama-3.1-8b-instruct', {
              messages: [
                { role: 'system', content: systemPrompt },
                { role: 'user', content: userPrompt }
              ]
            });
            return json({ ok: true, answer: (aiResp && aiResp.response) || null, matches: context, synced_at: invData.syncedAt });
          } catch (e) {
            // Workers AI binding missing/erroring — still return the raw
            // numbers so the bot isn't fully broken while that's sorted out.
            return json({ ok: true, answer: null, matches: context, synced_at: invData.syncedAt, aiError: e.message });
          }
        }

        // ── BLINKIT INVOICE — save invoice record + HTML ──────
        if (act === 'blinkitSaveInv') {
          await ensureBlinkitTables(env.DB);
          const { ro_number, inv_number, seq, warehouse, inv_date, inv_html, sku_count, total_qty, items_json } = body;
          await env.DB.prepare(`
            INSERT INTO blinkit_invoices (ro_number, inv_number, seq, warehouse, inv_date, inv_html, sku_count, total_qty, items_json, created_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, datetime('now'))
            ON CONFLICT(ro_number) DO UPDATE SET
              inv_number = excluded.inv_number,
              seq        = excluded.seq,
              warehouse  = excluded.warehouse,
              inv_date   = excluded.inv_date,
              inv_html   = excluded.inv_html,
              sku_count  = excluded.sku_count,
              total_qty  = excluded.total_qty,
              items_json = excluded.items_json,
              created_at = datetime('now')
          `).bind(
            ro_number, inv_number, seq || 1,
            warehouse || '', inv_date || '', inv_html || '',
            sku_count || 0, total_qty || 0, items_json || '[]'
          ).run();
          // Shared ITH/2526 series with Instamart: only ever move the
          // counter forward, so an older Blinkit seq can't rewind past an
          // Instamart invoice saved in between.
          await env.DB.prepare(`
            INSERT INTO blinkit_meta (key, value) VALUES ('inv_seq', ?)
            ON CONFLICT(key) DO UPDATE SET value = CASE
              WHEN CAST(blinkit_meta.value AS INTEGER) >= CAST(excluded.value AS INTEGER) THEN blinkit_meta.value
              ELSE excluded.value END
          `).bind(String(seq || 1)).run();
          return json({ ok: true });
        }

        // ── BLINKIT INVOICE — save/update received qty ────────
        if (act === 'blinkitSaveReceivedQty') {
          await ensureBlinkitTables(env.DB);
          const { inv_number, received_qty } = body;
          if (!inv_number) return json({ ok: false, error: 'inv_number required' }, 400);
          await env.DB.prepare(`
            UPDATE blinkit_invoices
            SET received_qty = ?, received_at = datetime('now')
            WHERE inv_number = ?
          `).bind(received_qty === '' || received_qty == null ? null : received_qty, inv_number).run();
          return json({ ok: true });
        }

        // ── BLINKIT CREDIT NOTE — save record + HTML ──────────
        // dn_id is optional — set only when this CN was auto-generated from an
        // uploaded Discrepancy Note, so blinkit_dn can be linked back to the CN
        // it produced (audit trail: DN in -> CN out).
        if (act === 'blinkitSaveCreditNote') {
          await ensureBlinkitTables(env.DB);
          const { cn_number, inv_number, ro_number, reason, items_json, total_qty, amount, cn_html, sent_qty, dn_id } = body;
          if (!cn_number || !inv_number) return json({ ok: false, error: 'cn_number and inv_number required' }, 400);
          await env.DB.prepare(`
            INSERT INTO blinkit_credit_notes (cn_number, inv_number, ro_number, reason, items_json, total_qty, amount, cn_html, dn_id, created_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, datetime('now'))
            ON CONFLICT(cn_number) DO UPDATE SET
              inv_number = excluded.inv_number,
              ro_number  = excluded.ro_number,
              reason     = excluded.reason,
              items_json = excluded.items_json,
              total_qty  = excluded.total_qty,
              amount     = excluded.amount,
              cn_html    = excluded.cn_html,
              dn_id      = excluded.dn_id,
              created_at = datetime('now')
          `).bind(
            cn_number, inv_number, ro_number || '', reason || '',
            items_json || '[]', total_qty || 0, amount || 0, cn_html || '', dn_id || ''
          ).run();
          if (sent_qty && (total_qty || 0) >= sent_qty) {
            await env.DB.prepare(`
              UPDATE blinkit_invoices SET received_qty = 0, received_at = datetime('now') WHERE inv_number = ?
            `).bind(inv_number).run();
          }
          if (dn_id) {
            await env.DB.prepare(`UPDATE blinkit_dn SET cn_number = ? WHERE dn_id = ?`).bind(cn_number, dn_id).run();
          }
          return json({ ok: true });
        }

        // ── BLINKIT CREDIT NOTE — delete (undo an accidental manual CN) ──
        // Only manual CNs: one built from a Discrepancy Note is removed by
        // re-uploading the DN instead. If the CN was a full cancellation it
        // had set Received Qty to 0, so that is cleared back to blank.
        if (act === 'blinkitDeleteCreditNote') {
          await ensureBlinkitTables(env.DB);
          const cnNo = String((body && body.cn_number) || '').trim();
          if (!cnNo) return json({ ok: false, error: 'cn_number required' }, 400);
          const cn = await env.DB.prepare('SELECT cn_number, inv_number, total_qty, dn_id FROM blinkit_credit_notes WHERE cn_number = ?').bind(cnNo).first();
          if (!cn) return json({ ok: false, error: 'Credit Note ' + cnNo + ' not found' }, 404);
          if (cn.dn_id) return json({ ok: false, error: 'This Credit Note was made from Discrepancy Note ' + cn.dn_id + ' — re-upload the DN instead of deleting it' }, 400);
          const inv = await env.DB.prepare('SELECT total_qty, received_qty FROM blinkit_invoices WHERE inv_number = ?').bind(cn.inv_number).first();
          await env.DB.prepare('DELETE FROM blinkit_credit_notes WHERE cn_number = ?').bind(cnNo).run();
          let receivedReset = false;
          if (inv && Number(inv.total_qty) > 0 && Number(cn.total_qty) >= Number(inv.total_qty) && Number(inv.received_qty) === 0) {
            await env.DB.prepare('UPDATE blinkit_invoices SET received_qty = NULL, received_at = NULL WHERE inv_number = ?').bind(cn.inv_number).run();
            receivedReset = true;
          }
          return json({ ok: true, inv_number: cn.inv_number, received_reset: receivedReset });
        }

        // ── BLINKIT DISCREPANCY NOTE — save parsed DN ─────────
        // Blinkit issues a "Discrepancy Note" PDF whenever an RO comes back
        // short/rejected — no email trail for these (unlike RO/STO notices),
        // must be uploaded manually from their Seller Hub. dn_id is UNIQUE so
        // re-uploading the same PDF is a safe no-op: it returns the DN's
        // already-linked cn_number instead of letting the caller generate a
        // duplicate Credit Note for the same shortfall.
        if (act === 'blinkitSaveDN') {
          await ensureBlinkitTables(env.DB);
          const { dn_id, ro_number, inv_number, dn_date, items_json, total_qty, total_amount } = body;
          if (!dn_id) return json({ ok: false, error: 'dn_id required' }, 400);
          const existing = await env.DB.prepare(
            'SELECT dn_id, cn_number FROM blinkit_dn WHERE dn_id = ? LIMIT 1'
          ).bind(dn_id).first();
          if (existing) {
            // Exact same DN re-uploaded (identical dn_id) -- no-op, same as before.
            return json({ ok: true, duplicate: true, cn_number: existing.cn_number || null });
          }
          // Blinkit only ever issues one DN per RO. If this RO already has a
          // *different* DN on file, this new upload is a correction (the
          // wrong file was attached the first time) -- remove the old DN and
          // whatever Credit Note it produced before recording the new one,
          // so the RO always ends up with exactly one DN/CN pair rather than
          // silently blocking the correction or leaving two CNs behind.
          let replaced = false;
          if (ro_number) {
            const priorRows = await env.DB.prepare(
              'SELECT dn_id, cn_number FROM blinkit_dn WHERE ro_number = ?'
            ).bind(ro_number).all();
            const priors = priorRows.results || [];
            if (priors.length) {
              replaced = true;
              for (const prior of priors) {
                if (prior.cn_number) {
                  await env.DB.prepare('DELETE FROM blinkit_credit_notes WHERE cn_number = ?').bind(prior.cn_number).run();
                }
              }
              await env.DB.prepare('DELETE FROM blinkit_dn WHERE ro_number = ?').bind(ro_number).run();
            }
          }
          await env.DB.prepare(`
            INSERT INTO blinkit_dn (dn_id, ro_number, inv_number, dn_date, items_json, total_qty, total_amount, created_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, datetime('now'))
          `).bind(
            dn_id, ro_number || '', inv_number || '', dn_date || '',
            items_json || '[]', total_qty || 0, total_amount || 0
          ).run();
          return json({ ok: true, duplicate: false, replaced });
        }

        // ── BLINKIT INVOICE — save RO status remark ───────────
        if (act === 'blinkitSaveStatusNote') {
          await ensureBlinkitTables(env.DB);
          const { inv_number, status_note } = body;
          if (!inv_number) return json({ ok: false, error: 'inv_number required' }, 400);
          await env.DB.prepare(`
            UPDATE blinkit_invoices SET status_note = ? WHERE inv_number = ?
          `).bind(status_note || '', inv_number).run();
          return json({ ok: true });
        }

        // ── BLINKIT RO EMAIL WATCHER — save parsed SKU/qty values ─────
        // Called after the Ledger tab fetches an RO's Excel attachment
        // and parses it client-side (reusing the existing SheetJS-based
        // parser). Only the extracted values are stored here — the file
        // itself was never saved anywhere, just relayed through once.
        if (act === 'blinkitSaveRoItems') {
          await ensureBlinkitRoTable(env.DB);
          const { gmail_msg_id, items_json } = body;
          if (!gmail_msg_id) return json({ ok: false, error: 'gmail_msg_id required' }, 400);
          if (typeof items_json !== 'string') return json({ ok: false, error: 'items_json must be a JSON string' }, 400);
          await env.DB.prepare(`
            UPDATE blinkit_ro_log SET items_json = ? WHERE gmail_msg_id = ?
          `).bind(items_json, gmail_msg_id).run();
          return json({ ok: true });
        }

        // ── BLINKIT RO EMAIL WATCHER — hard-delete a whole RO's entry ──
        // Removes every row for this RO number entirely. Kept for real
        // cleanup (e.g. a genuine duplicate/mistake), but the "Cancelled"
        // button in the UI uses blinkitSetRoStatus instead, NOT this — a
        // cancelled RO should stay visible with a Cancelled badge
        // (matching Blinkit's own table), not disappear. Does not touch
        // Gmail either way — only affects this log.
        if (act === 'blinkitDeleteRoLog') {
          await ensureBlinkitRoTable(env.DB);
          const { ro_number } = body;
          if (!ro_number) return json({ ok: false, error: 'ro_number required' }, 400);
          const result = await env.DB.prepare(
            'DELETE FROM blinkit_ro_log WHERE ro_number = ?'
          ).bind(ro_number).run();
          return json({ ok: true, deleted: result.meta.changes });
        }

        // ── BLINKIT RO EMAIL WATCHER — set a manual status on an RO ───
        // Applied to every row for this RO number (so it's visible
        // regardless of which row the Ledger happens to read it from).
        // Currently only 'cancelled' is used, from the Ledger's Cancel
        // button — pass null/empty to clear it back to the normal
        // derived status (Unscheduled/Scheduled/Expired).
        if (act === 'blinkitSetRoStatus') {
          await ensureBlinkitRoTable(env.DB);
          const { ro_number, status } = body;
          if (!ro_number) return json({ ok: false, error: 'ro_number required' }, 400);
          await env.DB.prepare(
            'UPDATE blinkit_ro_log SET manual_status = ? WHERE ro_number = ?'
          ).bind(status || null, ro_number).run();
          return json({ ok: true });
        }

        // ── BLINKIT RO EMAIL WATCHER — bulk backfill appointment dates ──
        // For ROs that predate the Gmail watcher (created before it
        // existed, so there's no actual email to detect) — inserts a
        // synthetic 'sto_scheduled' row per RO so it shows up in the
        // Ledger the same way a real appointment email would. Uses a
        // deterministic gmail_msg_id ('manual-appt-<ro_number>') so
        // re-running this with corrected data updates in place rather
        // than duplicating, and so blinkitWipeRoLog can recognize and
        // preserve these rows (see below) instead of wiping them on a
        // Repair, since there's no email to re-detect them from.
        // Body: { appointments: [{ ro_number, scheduled_date, scheduled_time }, ...] }
        if (act === 'blinkitBulkSetAppointments') {
          await ensureBlinkitRoTable(env.DB);
          const { appointments } = body;
          if (!Array.isArray(appointments) || !appointments.length) {
            return json({ ok: false, error: 'appointments array required' }, 400);
          }
          let count = 0;
          for (const a of appointments) {
            if (!a.ro_number || !a.scheduled_date) continue;
            const msgId = 'manual-appt-' + a.ro_number;
            await env.DB.prepare(`
              INSERT INTO blinkit_ro_log (gmail_msg_id, email_type, ro_number, scheduled_date, scheduled_time, subject, detected_at)
              VALUES (?, 'sto_scheduled', ?, ?, ?, 'Manually entered from Blinkit Seller Hub', datetime('now'))
              ON CONFLICT(gmail_msg_id) DO UPDATE SET
                scheduled_date = excluded.scheduled_date,
                scheduled_time = excluded.scheduled_time
            `).bind(msgId, a.ro_number, a.scheduled_date, a.scheduled_time || null).run();
            count++;
          }
          return json({ ok: true, count });
        }

        // ── BLINKIT RO EMAIL WATCHER — [ADMIN] wipe + rebuild the whole log ──
        // Clears every row EXCEPT manually-entered ones (gmail_msg_id
        // starting 'manual-appt-', from blinkitBulkSetAppointments) —
        // those have no corresponding email, so wiping them would lose
        // that data permanently with no way to re-fetch it. Everything
        // else gets rebuilt fresh from Gmail. Exists because rows logged
        // before a schema/parsing change (e.g. attachments_json didn't
        // used to be captured) never get "backfilled" on their own — the
        // dedup logic only processes emails it hasn't seen before, so an
        // already-logged row missing new data stays missing it forever
        // unless it's re-fetched. This forces exactly that.
        if (act === 'blinkitWipeRoLog') {
          await ensureBlinkitRoTable(env.DB);
          await env.DB.prepare(`DELETE FROM blinkit_ro_log WHERE gmail_msg_id NOT LIKE 'manual-appt-%'`).run();
          const result = await checkNewRoEmails(env);
          return json({ ok: true, rebuilt: result });
        }

        // ── BLINKIT SKU LIBRARY — save ────────────────────────
        if (act === 'bk_libSave') {
          await ensureBlinkitTables(env.DB);
          const { data } = body;
          if (typeof data !== 'string') return json({ ok: false, error: 'data must be a JSON string' }, 400);
          await env.DB.prepare(`
            INSERT INTO blinkit_meta (key, value) VALUES ('sku_lib', ?)
            ON CONFLICT(key) DO UPDATE SET value = excluded.value
          `).bind(data).run();
          return json({ ok: true });
        }

        // ── BLINKIT INVOICE — [TEMP] delete ALL invoices + credit notes ───
        if (act === 'blinkitDeleteAllInvoices') {
          await ensureBlinkitTables(env.DB);
          await env.DB.batch([
            env.DB.prepare('DELETE FROM blinkit_invoices'),
            env.DB.prepare('DELETE FROM blinkit_credit_notes'),
            env.DB.prepare('DELETE FROM blinkit_dn'),
            env.DB.prepare(`INSERT INTO blinkit_meta (key, value) VALUES ('inv_seq', '0') ON CONFLICT(key) DO UPDATE SET value='0'`),
            env.DB.prepare(`INSERT INTO blinkit_meta (key, value) VALUES ('cn_seq', '0') ON CONFLICT(key) DO UPDATE SET value='0'`)
          ]);
          return json({ ok: true });
        }

        // ── BLINKIT INVOICE — [TEMP] delete ONE invoice by RO number ──────
        if (act === 'blinkitDeleteInvoiceByRO') {
          await ensureBlinkitTables(env.DB);
          const { ro_number } = body;
          if (!ro_number) return json({ ok: false, error: 'ro_number required' }, 400);
          const result = await env.DB.prepare(
            'DELETE FROM blinkit_invoices WHERE ro_number = ?'
          ).bind(ro_number).run();
          await env.DB.prepare('DELETE FROM blinkit_dn WHERE ro_number = ?').bind(ro_number).run();
          return json({ ok: true, deleted: result.meta.changes });
        }

        // ── FLIPKART LABEL GENERATOR — upsert one consignment ledger row ──
        if (act === 'fkLedgerSave') {
          await ensureFkLedgerTable(env.DB);
          const {
            consignment_no, dc_date, appointment_date, warehouse,
            no_of_sku, total_qty, send_qty, received_qty, status,
            items_json, shortage_json, receipt_shortage_json, created_at, updated_at
          } = body;
          if (!consignment_no) return json({ ok: false, error: 'consignment_no required' }, 400);
          await env.DB.prepare(`
            INSERT INTO fk_ledger (consignment_no, dc_date, appointment_date, warehouse, no_of_sku, total_qty, send_qty, received_qty, status, items_json, shortage_json, receipt_shortage_json, created_at, updated_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(consignment_no) DO UPDATE SET
              dc_date=excluded.dc_date, appointment_date=excluded.appointment_date,
              warehouse=excluded.warehouse, no_of_sku=excluded.no_of_sku,
              total_qty=excluded.total_qty, send_qty=excluded.send_qty,
              received_qty=excluded.received_qty, status=excluded.status,
              items_json=excluded.items_json, shortage_json=excluded.shortage_json,
              receipt_shortage_json=excluded.receipt_shortage_json,
              updated_at=excluded.updated_at
          `).bind(
            consignment_no, dc_date || '', appointment_date || '', warehouse || '',
            no_of_sku || 0, total_qty || 0, send_qty || 0,
            (received_qty === '' || received_qty == null) ? null : received_qty,
            status || '', items_json || '[]', shortage_json || '[]', receipt_shortage_json || '[]',
            created_at || new Date().toISOString(), updated_at || new Date().toISOString()
          ).run();
          return json({ ok: true });
        }

        // ── FLIPKART LABEL GENERATOR — save SKU library ───────
        if (act === 'fkLibSave') {
          await ensureFkMetaTable(env.DB);
          const { data } = body;
          if (typeof data !== 'string') return json({ ok: false, error: 'data must be a JSON string' }, 400);
          await env.DB.prepare(`
            INSERT INTO fk_meta (key, value) VALUES ('sku_lib', ?)
            ON CONFLICT(key) DO UPDATE SET value = excluded.value
          `).bind(data).run();
          return json({ ok: true });
        }

        // ── FLIPKART LABEL GENERATOR — save/confirm pincode mapping ───────
        if (act === 'fkWarehouseMapSave') {
          await ensureFkWarehouseMapTable(env.DB);
          const { pincode, warehouse_name } = body;
          if (!pincode || !warehouse_name) return json({ ok: false, error: 'pincode and warehouse_name required' }, 400);
          await env.DB.prepare(`
            INSERT INTO fk_warehouse_map (pincode, warehouse_name, updated_at)
            VALUES (?, ?, datetime('now'))
            ON CONFLICT(pincode) DO UPDATE SET warehouse_name=excluded.warehouse_name, updated_at=excluded.updated_at
          `).bind(pincode, warehouse_name).run();
          return json({ ok: true });
        }

        // ── FLIPKART LABEL GENERATOR — remove pincode mapping ─────────────
        if (act === 'fkWarehouseMapDelete') {
          await ensureFkWarehouseMapTable(env.DB);
          const { pincode } = body;
          if (!pincode) return json({ ok: false, error: 'pincode required' }, 400);
          await env.DB.prepare('DELETE FROM fk_warehouse_map WHERE pincode = ?').bind(pincode).run();
          return json({ ok: true });
        }

        // ── FLIPKART LABEL GENERATOR — [TEMP] delete ALL ledger rows ──────
        if (act === 'fkLedgerDeleteAll') {
          await ensureFkLedgerTable(env.DB);
          await env.DB.prepare('DELETE FROM fk_ledger').run();
          return json({ ok: true });
        }

        // ── AMAZON LABEL GENERATOR — upsert one consignment ledger row ──
        // Own table (az_ledger), NOT fk_ledger — see ACTION_TIERS note.
        if (act === 'azLedgerSave') {
          await ensureAzLedgerTable(env.DB);
          const {
            consignment_no, dc_date, appointment_date, warehouse,
            no_of_sku, total_qty, send_qty, received_qty, status,
            items_json, shortage_json, receipt_shortage_json, created_at, updated_at
          } = body;
          if (!consignment_no) return json({ ok: false, error: 'consignment_no required' }, 400);
          await env.DB.prepare(`
            INSERT INTO az_ledger (consignment_no, dc_date, appointment_date, warehouse, no_of_sku, total_qty, send_qty, received_qty, status, items_json, shortage_json, receipt_shortage_json, created_at, updated_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(consignment_no) DO UPDATE SET
              dc_date=excluded.dc_date, appointment_date=excluded.appointment_date,
              warehouse=excluded.warehouse, no_of_sku=excluded.no_of_sku,
              total_qty=excluded.total_qty, send_qty=excluded.send_qty,
              received_qty=excluded.received_qty, status=excluded.status,
              items_json=excluded.items_json, shortage_json=excluded.shortage_json,
              receipt_shortage_json=excluded.receipt_shortage_json,
              updated_at=excluded.updated_at
          `).bind(
            consignment_no, dc_date || '', appointment_date || '', warehouse || '',
            no_of_sku || 0, total_qty || 0, send_qty || 0,
            (received_qty === '' || received_qty == null) ? null : received_qty,
            status || '', items_json || '[]', shortage_json || '[]', receipt_shortage_json || '[]',
            created_at || new Date().toISOString(), updated_at || new Date().toISOString()
          ).run();
          return json({ ok: true });
        }

        // ── AMAZON LABEL GENERATOR — save SKU library ─────────────
        if (act === 'azLibSave') {
          await ensureAzMetaTable(env.DB);
          const { data } = body;
          if (typeof data !== 'string') return json({ ok: false, error: 'data must be a JSON string' }, 400);
          await env.DB.prepare(`
            INSERT INTO az_meta (key, value) VALUES ('sku_lib', ?)
            ON CONFLICT(key) DO UPDATE SET value = excluded.value
          `).bind(data).run();
          return json({ ok: true });
        }

        // ── AMAZON LABEL GENERATOR — [TEMP] delete ALL ledger rows ────
        if (act === 'azLedgerDeleteAll') {
          await ensureAzLedgerTable(env.DB);
          await env.DB.prepare('DELETE FROM az_ledger').run();
          return json({ ok: true });
        }

        // ── STOCK ALERT — save one manual Qty/box override ───
        // Accepts an optional `confirmed` boolean. Only the Qty/Box Data
        // tab's edit flow sends confirmed:true — every other view (idle,
        // low stock, archived, ideal stock) that also uses this same
        // save action sends confirmed:false (or omits it), since those are
        // quick ad-hoc entries for a transfer, not a deliberate SKU-by-SKU
        // audit. Every save fully overwrites the confirmed flag to match
        // where it came from — a value is only "confirmed" if the most
        // recent save of it happened via the Qty/Box Data tab.
        if (act === 'sa_saveQtyOverride') {
          await ensureSaTables(env.DB);
          const { skuCode, name, qtyPerBox, confirmed } = body;
          if (!skuCode) return json({ ok: false, error: 'skuCode required' }, 400);
          await env.DB.prepare(`
            INSERT INTO sa_qty_overrides (sku_code, name, qty_per_box, confirmed, updated_at)
            VALUES (?, ?, ?, ?, datetime('now'))
            ON CONFLICT(sku_code) DO UPDATE SET
              name = excluded.name,
              qty_per_box = excluded.qty_per_box,
              confirmed = excluded.confirmed,
              updated_at = excluded.updated_at
          `).bind(skuCode, name || '', qtyPerBox || 0, confirmed ? 1 : 0).run();
          return json({ ok: true });
        }

        // ── STOCK ALERT — delete one manual Qty/box override ─
        if (act === 'sa_deleteQtyOverride') {
          await ensureSaTables(env.DB);
          const { skuCode } = body;
          if (!skuCode) return json({ ok: false, error: 'skuCode required' }, 400);
          await env.DB.prepare('DELETE FROM sa_qty_overrides WHERE sku_code = ?').bind(skuCode).run();
          return json({ ok: true });
        }

        // ── STOCK ALERT — bootstrap bulk-import initial overrides ────────
        if (act === 'sa_bulkImportQtyOverrides') {
          await ensureSaTables(env.DB);
          const rows = body.rows || [];
          const BATCH = 20;
          for (let i = 0; i < rows.length; i += BATCH) {
            await Promise.all(rows.slice(i, i + BATCH).map(r =>
              env.DB.prepare(`
                INSERT INTO sa_qty_overrides (sku_code, name, qty_per_box, updated_at)
                VALUES (?, ?, ?, datetime('now'))
                ON CONFLICT(sku_code) DO UPDATE SET
                  name = excluded.name,
                  qty_per_box = excluded.qty_per_box,
                  updated_at = excluded.updated_at
              `).bind(r.skuCode, r.name || '', r.qtyPerBox || 0).run()
            ));
          }
          return json({ ok: true, count: rows.length });
        }

        // ── STOCK ALERT — manually archive one SKU ────────────
        if (act === 'sa_archiveSku') {
          await ensureSaTables(env.DB);
          const { skuCode } = body;
          if (!skuCode) return json({ ok: false, error: 'skuCode required' }, 400);
          await env.DB.prepare(`
            INSERT INTO sa_archived_skus (sku_code, archived_at)
            VALUES (?, datetime('now'))
            ON CONFLICT(sku_code) DO UPDATE SET archived_at = excluded.archived_at
          `).bind(skuCode).run();
          return json({ ok: true });
        }

        // ── STOCK ALERT — un-archive one SKU ──────────────────
        if (act === 'sa_unarchiveSku') {
          await ensureSaTables(env.DB);
          const { skuCode } = body;
          if (!skuCode) return json({ ok: false, error: 'skuCode required' }, 400);
          await env.DB.prepare('DELETE FROM sa_archived_skus WHERE sku_code = ?').bind(skuCode).run();
          return json({ ok: true });
        }

        // ── STOCK ALERT — save one manual Rec. Qty override ───
        if (act === 'sa_saveRecQtyOverride') {
          await ensureSaTables(env.DB);
          const { skuCode, recQty, recUnit } = body;
          if (!skuCode) return json({ ok: false, error: 'skuCode required' }, 400);
          await env.DB.prepare(`
            INSERT INTO sa_recqty_overrides (sku_code, rec_qty, rec_unit, updated_at)
            VALUES (?, ?, ?, datetime('now'))
            ON CONFLICT(sku_code) DO UPDATE SET
              rec_qty = excluded.rec_qty,
              rec_unit = excluded.rec_unit,
              updated_at = excluded.updated_at
          `).bind(skuCode, recQty || 0, recUnit === 'box' ? 'box' : 'pcs').run();
          return json({ ok: true });
        }

        // ── STOCK ALERT — delete one manual Rec. Qty override ─
        if (act === 'sa_deleteRecQtyOverride') {
          await ensureSaTables(env.DB);
          const { skuCode } = body;
          if (!skuCode) return json({ ok: false, error: 'skuCode required' }, 400);
          await env.DB.prepare('DELETE FROM sa_recqty_overrides WHERE sku_code = ?').bind(skuCode).run();
          return json({ ok: true });
        }

        // ── STOCK ALERT — save one manual G4 Total Box count ──
        if (act === 'sa_saveG4BoxCount') {
          await ensureSaTables(env.DB);
          const { skuCode, totalBox } = body;
          if (!skuCode) return json({ ok: false, error: 'skuCode required' }, 400);
          await env.DB.prepare(`
            INSERT INTO sa_g4_box_counts (sku_code, total_box, updated_at)
            VALUES (?, ?, datetime('now'))
            ON CONFLICT(sku_code) DO UPDATE SET
              total_box = excluded.total_box,
              updated_at = excluded.updated_at
          `).bind(skuCode, totalBox || 0).run();
          return json({ ok: true });
        }

        // ── STOCK ALERT — save an app-wide setting ────────────
        if (act === 'sa_saveSettings') {
          await ensureSaTables(env.DB);
          const { key, value } = body;
          if (!key) return json({ ok: false, error: 'key required' }, 400);
          await env.DB.prepare(`
            INSERT INTO sa_settings (key, value, updated_at)
            VALUES (?, ?, datetime('now'))
            ON CONFLICT(key) DO UPDATE SET
              value = excluded.value,
              updated_at = excluded.updated_at
          `).bind(key, value == null ? '' : String(value)).run();
          return json({ ok: true });
        }

        // ── SYSTEM HEALTH ── a bridge/script phones in a heartbeat. Auth is
        //   the X-Health-Token header (shared secret), not a user session ─
        //   this is called by cron scripts and GAS bridges, not logged-in
        //   humans. Token lives in Cloudflare Dashboard -> Settings ->
        //   Variables and Secrets as HEALTH_REPORT_TOKEN. ──
        if (act === 'healthHeartbeat') {
          if (!healthTokenOk(request, env)) return json({ ok: false, error: 'Invalid or missing health token' }, 401);
          const { bridge_id, display_name, status, detail, expected_interval_seconds } = body || {};
          if (!bridge_id) return json({ ok: false, error: 'bridge_id required' }, 400);
          await recordHeartbeat(env, bridge_id, display_name, status, detail, expected_interval_seconds);
          return json({ ok: true });
        }

        // ── SYSTEM HEALTH ── any bridge (or an AI session working on one)
        //   reports an anomaly. Same shared-secret auth as the heartbeat. ──
        if (act === 'healthReportIssue') {
          if (!healthTokenOk(request, env)) return json({ ok: false, error: 'Invalid or missing health token' }, 401);
          await ensureHealthTables(env.DB);
          const { source, severity, title, description, reported_by } = body || {};
          if (!source || !title) return json({ ok: false, error: 'source and title required' }, 400);
          await env.DB.prepare(`
            INSERT INTO health_issues (source, severity, title, description, reported_by, created_at)
            VALUES (?, ?, ?, ?, ?, datetime('now'))
          `).bind(
            source, severity || 'warning', title, description || '', reported_by || ''
          ).run();
          return json({ ok: true });
        }

        // ── SYSTEM HEALTH ── admin marks an issue resolved from the dashboard ──
        if (act === 'healthResolveIssue') {
          await ensureHealthTables(env.DB);
          const { id } = body || {};
          if (!id) return json({ ok: false, error: 'id required' }, 400);
          const sessionUser = await resolveSession(request, env.DB);
          await env.DB.prepare(`
            UPDATE health_issues SET resolved = 1, resolved_at = datetime('now'), resolved_by = ?
            WHERE id = ?
          `).bind((sessionUser && sessionUser.username) || 'admin', id).run();
          return json({ ok: true });
        }

        // ── DELHIVERY — create a forward order ──────────────────
        // Body: { order: { name, add, pin, city, state, phone, order,
        //   payment_mode: 'Prepaid'|'COD', products_desc, hsn_code,
        //   quantity, total_amount, weight? (grams), width?, height?, length? (all cm) } }
        // Requires DELHIVERY_API_TOKEN, DELHIVERY_PICKUP_LOCATION, and
        // DELHIVERY_SELLER_GST to be set as Worker secrets/vars — see
        // createDelhiveryOrder() above for exactly what each does.
        // ── Customer's order ID on a case (set / change / clear). Body:
        //   { order_id: 'RPR-…', market_order_id: 'OD…' } — empty clears it.
        //   Returns the live order details so the popup can show them at once.
        // ── Admin: correct the product text on a pickup/forward order (5 Dec 2026).
        //   Body: { order_id, products_desc } — updates the stored payload only
        //   (label + case views read it); the courier's own record is not changed.
        // ── Admin: move one approved outward back to Pending Approval (5 Dec 2026).
        //   Body: { order_id } — clears its approval no., gatepass no. and putaway no.
        // ── Admin: correct a case's type (Repair ↔ Replacement), e.g. booked as
        //   Repair by mistake (5 Dec 2026). Body: { order_ids: [reverse, forward…],
        //   job_type: 'Repair'|'Replacement', claim_id? }. Reverse legs get the plain
        //   type, forward legs 'Repaired'/'Replacement' + the product-text prefix.
        if (act === 'ccSetCaseType') {
          await ensureDelhiveryTable(env.DB);
          const jt = body.job_type === 'Replacement' ? 'Replacement' : body.job_type === 'Repair' ? 'Repair' : '';
          const ids = (Array.isArray(body.order_ids) ? body.order_ids : []).map(x => String(x || '').trim()).filter(Boolean).slice(0, 10);
          if (!jt || !ids.length) return json({ ok: false, error: 'order_ids and job_type (Repair / Replacement) required' }, 400);
          const who = ((await resolveSession(request, env.DB)) || {}).username || 'admin';
          const rows = (await env.DB.prepare('SELECT id, order_id, direction, claim_id, payload_json FROM delhivery_orders WHERE order_id IN (' + ids.map(() => '?').join(',') + ')').bind(...ids).all()).results || [];
          if (!rows.length) return json({ ok: false, error: 'Orders not found' }, 404);
          const stmts = rows.map(r => {
            if (r.direction === 'reverse') return env.DB.prepare('UPDATE delhivery_orders SET job_type = ? WHERE id = ?').bind(jt, r.id);
            const fj = jt === 'Repair' ? 'Repaired' : 'Replacement';
            let pj = {}; try { pj = JSON.parse(r.payload_json || '{}'); } catch (e) {}
            const sh0 = (pj.shipments || [])[0];
            if (sh0 && sh0.products_desc) sh0.products_desc = String(sh0.products_desc).replace(/^(Repaired|Repair|Replacement|FOC)\s*-\s*/i, '').replace(/^/, fj + ' - ');
            return env.DB.prepare('UPDATE delhivery_orders SET job_type = ?, payload_json = ? WHERE id = ?').bind(fj, JSON.stringify(pj), r.id);
          });
          await env.DB.batch(stmts);
          const claim = body.claim_id || (rows.find(r => r.claim_id) || {}).claim_id;
          if (claim) { try { await srAddEvent(env.DB, claim, { by: who, kind: 'note', note: 'Type corrected to ' + jt + ' (admin)' }, {}); } catch (e) {} }
          return json({ ok: true, changed: rows.length });
        }

        if (act === 'ccApprovalUndo') {
          await ensureDelhiveryTable(env.DB);
          const oid = String(body.order_id || '').trim();
          if (!oid) return json({ ok: false, error: 'order_id required' }, 400);
          const row = await env.DB.prepare('SELECT approval_no FROM delhivery_orders WHERE order_id = ? AND approval_no IS NOT NULL').bind(oid).first();
          if (!row) return json({ ok: false, error: 'Not an approved outward' }, 404);
          await env.DB.prepare('UPDATE delhivery_orders SET approval_no = NULL, gatepass_no = NULL, putaway_no = NULL WHERE order_id = ?').bind(oid).run();
          try { await env.DB.prepare('UPDATE cc_approvals SET item_count = MAX(0, COALESCE(item_count, 0) - 1) WHERE approval_no = ?').bind(row.approval_no).run(); } catch (e) {}
          return json({ ok: true, approval_no: row.approval_no });
        }

        if (act === 'dlvSetProductDesc') {
          await ensureDelhiveryTable(env.DB);
          const oid = String(body.order_id || '').trim();
          const pd = String(body.products_desc || '').trim().slice(0, 200);
          if (!oid || !pd) return json({ ok: false, error: 'order_id and products_desc required' }, 400);
          const r = await env.DB.prepare("UPDATE delhivery_orders SET payload_json = json_set(payload_json, '$.shipments[0].products_desc', ?) WHERE order_id = ? AND json_valid(payload_json)").bind(pd, oid).run();
          if (!r.meta || !r.meta.changes) return json({ ok: false, error: 'Order not found' }, 404);
          return json({ ok: true, products_desc: pd });
        }

        if (act === 'ccSetOrderId') {
          await ensureDelhiveryTable(env.DB);
          const oid = String(body.order_id || '').trim();
          if (!oid) return json({ ok: false, error: 'order_id required' }, 400);
          const mid = cleanMarketOrderId(body.market_order_id);
          const r = await env.DB.prepare('UPDATE delhivery_orders SET market_order_id = ? WHERE order_id = ?').bind(mid || null, oid).run();
          if (!r.meta || !r.meta.changes) return json({ ok: false, error: 'Case not found' }, 404);
          let order = null;
          if (mid) { try { order = await ccOrderLookup(env, mid); } catch (e) { order = { found: false, error: e.message }; } }
          return json({ ok: true, market_order_id: mid, order });
        }
        // ── Delivery date for a request's order (25-Nov-2026) — website orders via
        //   Shopify + live courier scan; saved on the request so it's looked up once.
        if (act === 'ccDeliveredDate') {
          try { return json(await ccDeliveredDate(env, String(url.searchParams.get('claim_id') || body.claim_id || '').trim())); }
          catch (e) { return json({ ok: false, error: e.message }, 502); }
        }
        // ── Live details for a customer order ID (?id=OD…) from the Supabase mirror.
        if (act === 'ccOrderLookup') {
          const mid = cleanMarketOrderId(url.searchParams.get('id') || body.id);
          if (!mid) return json({ ok: false, error: 'id required' }, 400);
          try { return json({ ok: true, order: await ccOrderLookup(env, mid) }); }
          catch (e) { return json({ ok: false, error: e.message }, 502); }
        }

        // ── Reverse pickup → mark received at our warehouse (manual). Once set,
        //   the Recent list shows "Received" whatever Delhivery tracking says,
        //   and the "Send back" button becomes available.
        if (act === 'delhiveryMarkReceived') {
          await ensureDelhiveryTable(env.DB);
          const oid = String(body.order_id || '').trim();
          if (!oid) return json({ ok: false, error: 'order_id required' }, 400);
          // Only admins + the users in CC_RECEIVE_USERS may confirm receipt.
          const rcvUser = (await resolveSession(request, env.DB)) || {};
          if (rcvUser.role !== 'admin' && !CC_RECEIVE_USERS.includes(String(rcvUser.username || '').toLowerCase()))
            return json({ ok: false, error: 'Only Admin or Faique can mark a parcel Received' }, 403);
          // body.rto = a forward / send-back that came back RTO (06-Nov-2026) —
          // marks that leg received; the Dashboard then offers Send back again / Close case.
          const r = body.rto
            ? await env.DB.prepare(
                "UPDATE delhivery_orders SET received_at = COALESCE(received_at, datetime('now')), received_by = COALESCE(received_by, ?) WHERE order_id = ? AND COALESCE(direction, 'forward') = 'forward' AND delhivery_ok = 1 AND track_stage IN ('RTO', 'RTO Delivered')"
              ).bind(String(rcvUser.username || 'unknown'), oid).run()
            : await env.DB.prepare(
            // Received = straight into In Process (no separate "Received" stage)
            // received_by records who confirmed it (kept from the first click, like received_at)
            "UPDATE delhivery_orders SET received_at = COALESCE(received_at, datetime('now')), in_process_at = COALESCE(in_process_at, datetime('now')), received_by = COALESCE(received_by, ?) WHERE order_id = ? AND direction = 'reverse' AND delhivery_ok = 1"
          ).bind(String(rcvUser.username || 'unknown'), oid).run();
          if (body.rto) {
            if (!r.meta || !r.meta.changes) return json({ ok: false, error: 'No RTO shipment with that Order ID' }, 404);
            return json({ ok: true });
          }
          if (!r.meta || !r.meta.changes) return json({ ok: false, error: 'No booked reverse pickup with that Order ID' }, 404);
          // WhatsApp product_received for a service request (best effort, cron retries)
          try {
            const cr = await env.DB.prepare('SELECT claim_id FROM warranty_claims WHERE case_id = ?').bind(oid).first();
            if (cr) await srWaMilestones(env, cr.claim_id);
          } catch (e) { console.error('product_received WhatsApp:', e.message); }
          return json({ ok: true });
        }

        // ── RTO received → close the case instead of re-sending (06-Nov-2026).
        //   Body: { order_id, reason }. Admin / manager only. Only once the RTO
        //   parcel is marked received.
        if (act === 'ccCloseRto') {
          await ensureDelhiveryTable(env.DB);
          const oid = String(body.order_id || '').trim();
          if (!oid) return json({ ok: false, error: 'order_id required' }, 400);
          const u = (await resolveSession(request, env.DB)) || {};
          if (u.role !== 'admin' && u.role !== 'manager') return json({ ok: false, error: 'Only Admin or Manager can close a case' }, 403);
          const r = await env.DB.prepare(
            "UPDATE delhivery_orders SET rto_closed_at = COALESCE(rto_closed_at, datetime('now')), rto_closed_by = ?, rto_close_reason = ? WHERE order_id = ? AND COALESCE(direction, 'forward') = 'forward' AND delhivery_ok = 1 AND received_at IS NOT NULL AND track_stage IN ('RTO', 'RTO Delivered')"
          ).bind(String(u.username || 'unknown'), String(body.reason || '').trim().slice(0, 200) || null, oid).run();
          if (!r.meta || !r.meta.changes) return json({ ok: false, error: 'Mark the RTO parcel Received first' }, 400);
          return json({ ok: true });
        }

        // ── Courier escalation raised (Customer Care Dashboard "Raise ticket").
        //   Body: { order_id, issue, ticket_no } on one leg; { order_id, clear: true }
        //   removes it. The dashboard hides a raised escalation for 48h, then shows
        //   it again as a follow-up if the problem is still there.
        if (act === 'ccMarkEscalation') {
          await ensureDelhiveryTable(env.DB);
          const oid = String(body.order_id || '').trim();
          if (!oid) return json({ ok: false, error: 'order_id required' }, 400);
          const who = ((await resolveSession(request, env.DB)) || {}).username || 'unknown';
          const r = body.clear
            ? await env.DB.prepare("UPDATE delhivery_orders SET esc_raised_at = NULL, esc_raised_by = NULL, esc_ticket_no = NULL, esc_issue = NULL WHERE order_id = ? AND delhivery_ok = 1").bind(oid).run()
            : await env.DB.prepare("UPDATE delhivery_orders SET esc_raised_at = datetime('now'), esc_raised_by = ?, esc_ticket_no = ?, esc_issue = ? WHERE order_id = ? AND delhivery_ok = 1")
                .bind(String(who), String(body.ticket_no || '').trim().slice(0, 60) || null, String(body.issue || '').slice(0, 40) || null, oid).run();
          if (!r.meta || !r.meta.changes) return json({ ok: false, error: 'No booked order with that Order ID' }, 404);
          return json({ ok: true });
        }

        // ── Cancel a whole case (admin only) — our side ONLY, the booking
        //   with Delhivery/Ekart is NOT cancelled. Body: { order_ids: [...] }
        //   (every leg of the case). Sets cancelled_at + track_stage
        //   'Cancelled' — a final stage, so the tracking refresh never
        //   overwrites it — and the Dashboard hides the case.
        if (act === 'delhiveryCancelCase') {
          await ensureDelhiveryTable(env.DB);
          const ids = (Array.isArray(body.order_ids) ? body.order_ids : [])
            .map(x => String(x || '').trim()).filter(Boolean).slice(0, 5);
          if (!ids.length) return json({ ok: false, error: 'order_ids required' }, 400);
          const sessionUser = await resolveSession(request, env.DB);
          const who = (sessionUser && sessionUser.username) || 'admin';
          const stmts = ids.map(oid => env.DB.prepare(
            "UPDATE delhivery_orders SET cancelled_at = COALESCE(cancelled_at, datetime('now')), track_stage = 'Cancelled', track_status = ?, tracked_at = datetime('now') WHERE order_id = ?"
          ).bind('Cancelled in Tomahawk by ' + who, oid));
          const res = await env.DB.batch(stmts);
          const changed = res.reduce((n, r) => n + ((r.meta && r.meta.changes) || 0), 0);
          if (!changed) return json({ ok: false, error: 'No matching orders' }, 404);
          return json({ ok: true, cancelled: changed });
        }

        // ── Reverse pickup → In Process (manual). Parcel checked in and now
        //   being repaired / replaced / assessed for refund. Only after it
        //   has been marked received.
        if (act === 'delhiveryMarkInProcess') {
          await ensureDelhiveryTable(env.DB);
          const oid = String(body.order_id || '').trim();
          if (!oid) return json({ ok: false, error: 'order_id required' }, 400);
          const r = await env.DB.prepare(
            "UPDATE delhivery_orders SET in_process_at = COALESCE(in_process_at, datetime('now')) WHERE order_id = ? AND direction = 'reverse' AND delhivery_ok = 1 AND received_at IS NOT NULL"
          ).bind(oid).run();
          if (!r.meta || !r.meta.changes) return json({ ok: false, error: 'Mark the parcel received first' }, 400);
          return json({ ok: true });
        }

        // ── Step 5 "Inspection & Repair" done (03-Nov-2026). Body: { order_id, undo }.
        //   Needs the parcel received. Out-of-warranty requests billed with
        //   Zoho advances also need Step 2 of Payments paid or "Not repaired".
        //   Undo only while no send-back is booked.
        // ── Replace instead (14-Nov-2026): the machine can't be repaired → a new
        //   unit goes out. Switches the Repair case to Replacement (send back is
        //   then booked as Replacement → GP gatepass). Body: { order_id, reason, undo }.
        //   Only before Step 5 is done and while no send-back is booked.
        if (act === 'delhiveryReplaceSwitch') {
          await ensureDelhiveryTable(env.DB);
          const oid = String(body.order_id || '').trim();
          if (!oid) return json({ ok: false, error: 'order_id required' }, 400);
          const who = ((await resolveSession(request, env.DB)) || {}).username || 'unknown';
          const rv = await env.DB.prepare("SELECT * FROM delhivery_orders WHERE order_id = ? AND direction = 'reverse' AND delhivery_ok = 1").bind(oid).first();
          if (!rv) return json({ ok: false, error: 'No case with that Order ID' }, 404);
          if (!rv.received_at) return json({ ok: false, error: 'Mark the parcel Received first' }, 400);
          if (rv.refunded_at || rv.resolution === 'refund') return json({ ok: false, error: 'This case is on the refund path.' }, 400);
          if (rv.linked_order_id) {
            const fw = await env.DB.prepare("SELECT track_stage, cancelled_at FROM delhivery_orders WHERE order_id = ? AND delhivery_ok = 1").bind(rv.linked_order_id).first();
            if (fw && !fw.cancelled_at && fw.track_stage !== 'Cancelled') return json({ ok: false, error: 'A send-back is already booked — cancel it first.' }, 400);
          }
          if (body.undo) {
            if (!rv.replace_reason) return json({ ok: false, error: 'This case was not switched to Replacement.' }, 400);
            await env.DB.prepare("UPDATE delhivery_orders SET job_type = 'Repair', replace_reason = NULL, repair_done_at = NULL, repair_done_by = NULL WHERE order_id = ?").bind(oid).run();
            if (rv.claim_id) await srAddEvent(env.DB, rv.claim_id, { by: who, kind: 'note', note: 'Back to repair (Replacement undone)' }, {});
            return json({ ok: true });
          }
          if (!/^repair/i.test(rv.job_type || '')) return json({ ok: false, error: 'Only Repair cases can switch to Replacement.' }, 400);
          if (rv.repair_done_at) return json({ ok: false, error: 'Repair is already marked done — reopen it first.' }, 400);
          const reason = String(body.reason || '').replace(/\s+/g, ' ').trim().slice(0, 200) || 'Not repairable';
          await env.DB.prepare("UPDATE delhivery_orders SET job_type = 'Replacement', replace_reason = ? WHERE order_id = ?").bind(reason, oid).run();
          if (rv.claim_id) await srAddEvent(env.DB, rv.claim_id, { by: who, kind: 'note', note: 'Switched to Replacement — ' + reason }, {});
          return json({ ok: true });
        }

        if (act === 'delhiveryRepairDone') {
          await ensureDelhiveryTable(env.DB);
          const oid = String(body.order_id || '').trim();
          if (!oid) return json({ ok: false, error: 'order_id required' }, 400);
          const who = ((await resolveSession(request, env.DB)) || {}).username || 'unknown';
          const rv = await env.DB.prepare("SELECT * FROM delhivery_orders WHERE order_id = ? AND direction = 'reverse' AND delhivery_ok = 1").bind(oid).first();
          if (!rv) return json({ ok: false, error: 'No booked reverse pickup with that Order ID' }, 404);
          if (!rv.received_at) return json({ ok: false, error: 'Mark the parcel Received first' }, 400);
          if (body.undo) {
            const fw = rv.linked_order_id ? await env.DB.prepare("SELECT track_stage, cancelled_at FROM delhivery_orders WHERE order_id = ? AND delhivery_ok = 1").bind(rv.linked_order_id).first() : null;
            if (fw && !fw.cancelled_at && fw.track_stage !== 'Cancelled') return json({ ok: false, error: 'A send-back is already booked — cancel it first.' }, 400);
            await env.DB.prepare('UPDATE delhivery_orders SET repair_done_at = NULL, repair_done_by = NULL WHERE order_id = ?').bind(oid).run();
            if (rv.claim_id) await srAddEvent(env.DB, rv.claim_id, { by: who, kind: 'note', note: 'Step 5 reopened (Repair done undone)' }, {});
            return json({ ok: true });
          }
          if (rv.claim_id) {
            try {
              await ensureRepairPaymentsTable(env.DB);
              const l = await rpLatest(env.DB, rv.claim_id, 'logistics');
              // Self-ship out of warranty: no Step 1 advance, but service & parts still applies
              let selfOow = false;
              if (rv.courier === 'Self-ship') {
                const cl = await env.DB.prepare('SELECT warranty_status FROM warranty_claims WHERE claim_id = ?').bind(rv.claim_id).first();
                selfOow = !!cl && !srIsFree(cl);
              }
              if (selfOow || (l && l.doc_type === 'retainer' && l.status !== 'void')) {
                const rp = await rpLatest(env.DB, rv.claim_id, 'repair');
                if (!rp || !['paid', 'skipped'].includes(rp.status))
                  return json({ ok: false, error: rp && rp.status === 'pending'
                    ? 'The repair payment (Payments · Step 2) is not paid yet.'
                    : 'Send the repair quote, or mark "Not repaired" in Payments, first.' }, 400);
              }
            } catch (e) { console.error('repair-done payment check', e.message); }
          }
          await env.DB.prepare("UPDATE delhivery_orders SET repair_done_at = COALESCE(repair_done_at, datetime('now')), repair_done_by = COALESCE(repair_done_by, ?) WHERE order_id = ?").bind(who, oid).run();
          if (rv.claim_id) await srAddEvent(env.DB, rv.claim_id, { by: who, kind: 'note', note: 'Step 5 done — ' + (/^Replace/.test(rv.job_type || '') ? 'replacement ready' : 'repair done') }, {});
          return json({ ok: true });
        }

        // ── Start a refund — Refund cases, or a Repair/Replace that ends in a
        //   refund instead of a send-back ("Refund instead"). Needs the parcel
        //   received and no live send-back (it must be cancelled first).
        //   Body: { order_id, reason, amount }.
        if (act === 'delhiveryStartRefund') {
          await ensureDelhiveryTable(env.DB);
          const oid = String(body.order_id || '').trim();
          // Amount is optional now (removed from the dashboard 12-Oct-2026 —
          // refund value will come from Purchase price once that's captured).
          const amount = body.amount == null || body.amount === '' ? null : Number(body.amount);
          const r = await env.DB.prepare("SELECT * FROM delhivery_orders WHERE order_id = ? AND direction = 'reverse' AND delhivery_ok = 1").bind(oid).first();
          if (!r) return json({ ok: false, error: 'Pickup not found' }, 404);
          if (!r.received_at) return json({ ok: false, error: 'Mark the parcel received first' }, 400);
          if (r.refunded_at) return json({ ok: false, error: 'Already refunded' }, 400);
          if (amount !== null && !(amount > 0)) return json({ ok: false, error: 'Refund amount must be more than 0' }, 400);
          const isRefundCase = r.job_type === 'Refund';
          const reason = String(body.reason || '').trim().slice(0, 300);
          if (reason.length < 20) return json({ ok: false, error: 'Reason must be at least 20 characters' }, 400);
          if (r.linked_order_id) {
            const f = await env.DB.prepare("SELECT track_stage, cancelled_at FROM delhivery_orders WHERE order_id = ? AND delhivery_ok = 1").bind(r.linked_order_id).first();
            if (f && f.track_stage !== 'Cancelled' && !f.cancelled_at)
              return json({ ok: false, error: 'A send-back (' + r.linked_order_id + ') is already booked — cancel it with the courier first.' }, 400);
          }
          const who = ((await resolveSession(request, env.DB)) || {}).username || 'admin';
          await env.DB.prepare(
            "UPDATE delhivery_orders SET resolution = 'refund', refund_reason = ?, refund_amount = ?, refund_marked_by = ?, refund_marked_at = datetime('now'), in_process_at = COALESCE(in_process_at, datetime('now')) WHERE order_id = ? AND direction = 'reverse'"
          ).bind(reason, amount, who, oid).run();
          return json({ ok: true });
        }

        // ── Edit the refund reason (20-Nov-2026). Min 20 chars; locked once refunded.
        //   Body: { order_id, reason }.
        if (act === 'refundEditReason') {
          await ensureDelhiveryTable(env.DB);
          const oid = String(body.order_id || '').trim();
          const reason = String(body.reason || '').trim().slice(0, 300);
          if (reason.length < 20) return json({ ok: false, error: 'Reason must be at least 20 characters' }, 400);
          const r = await env.DB.prepare("SELECT resolution, refunded_at FROM delhivery_orders WHERE order_id = ? AND direction = 'reverse' AND delhivery_ok = 1").bind(oid).first();
          if (!r) return json({ ok: false, error: 'Pickup not found' }, 404);
          if (r.resolution !== 'refund') return json({ ok: false, error: 'Refund not started' }, 400);
          if (r.refunded_at) return json({ ok: false, error: 'Already refunded — reason is locked' }, 400);
          await env.DB.prepare("UPDATE delhivery_orders SET refund_reason = ? WHERE order_id = ? AND direction = 'reverse'").bind(reason, oid).run();
          return json({ ok: true });
        }

        // ── Customer bank-details link. Makes a new single-use token (7 days);
        //   any older link for the case stops working. Returns the raw token
        //   once — only its SHA-256 is stored.
        if (act === 'refundCreateLink') {
          await ensureDelhiveryTable(env.DB);
          const oid = String(body.order_id || '').trim();
          const r = await env.DB.prepare("SELECT resolution, bank_submitted_at, refunded_at FROM delhivery_orders WHERE order_id = ? AND direction = 'reverse' AND delhivery_ok = 1").bind(oid).first();
          if (!r || r.resolution !== 'refund') return json({ ok: false, error: 'Start the refund first' }, 400);
          if (r.refunded_at) return json({ ok: false, error: 'Already refunded' }, 400);
          if (r.bank_submitted_at) return json({ ok: false, error: 'Bank details already received' }, 400);
          const token = randomToken();
          await env.DB.prepare(
            "UPDATE delhivery_orders SET refund_token_hash = ?, refund_token_expires = datetime('now', '+7 days'), refund_link_sent_at = datetime('now'), refund_fail_count = 0 WHERE order_id = ? AND direction = 'reverse'"
          ).bind(await sha256Hex(token), oid).run();
          // WhatsApp template refund_bank_link (button …/refund-details?t=${Contacts.Upload Token}).
          // Best effort: if it fails, the Dashboard still shows Share / Copy.
          let wa = { sent: false };
          try {
            const d = await env.DB.prepare("SELECT order_id, payload_json FROM delhivery_orders WHERE order_id = ? AND direction = 'reverse'").bind(oid).first();
            const sh = shipOf(d || {});
            const cr = await env.DB.prepare('SELECT claim_id FROM warranty_claims WHERE case_id = ?').bind(oid).first();
            const product = String(sh.products_desc || '').replace(/^(Repair|Replacement|Refund)\s*-\s*/i, '') || 'your Tomahawk product';
            const u = await resolveSession(request, env.DB);
            // claim_id → timeline of the linked service request (if any); Request ID shown = refund case
            const waRow = { claim_id: cr ? cr.claim_id : oid, phone: sh.phone, name: sh.name, email: sh.email, product };
            wa = await srSendWhatsAppFollowup(env, waRow, 'refund_bank_link',
              { 'Request ID': oid, 'Product': product, 'Upload Token': token }, (await sha256Hex(token)).slice(0, 12), (u && u.username) || 'team');
          } catch (e) { wa = { sent: false, error: e.message }; }
          return json({ ok: true, token, wa });
        }

        // ── Customer submits bank details (public, token + phone last-4).
        if (act === 'refundSubmitBank') {
          await ensureDelhiveryTable(env.DB);
          const res = await refundRowForToken(env.DB, String(body.t || ''));
          if (res.error) return json({ ok: false, error: res.error });
          const r = res.row, sh = shipOf(r);
          const phone = String(sh.phone || '').replace(/\D/g, '');
          if (!phone || String(body.last4 || '') !== phone.slice(-4)) {
            await env.DB.prepare('UPDATE delhivery_orders SET refund_fail_count = COALESCE(refund_fail_count, 0) + 1 WHERE order_id = ?').bind(r.order_id).run();
            const left = Math.max(0, 4 - (r.refund_fail_count || 0));
            return json({ ok: false, error: "The phone digits don't match our records. " + (left ? left + ' attempt' + (left === 1 ? '' : 's') + ' left.' : 'Please ask customer care for a new link.') });
          }
          const holder = String(body.holder_name || '').trim().replace(/\s+/g, ' ');
          const acct = String(body.account_number || '').replace(/\s/g, '');
          const ifsc = String(body.ifsc || '').trim().toUpperCase();
          if (holder.length < 2 || holder.length > 80) return json({ ok: false, error: 'Enter the account holder name.' });
          if (!/^\d{9,18}$/.test(acct)) return json({ ok: false, error: 'Account number should be 9–18 digits.' });
          if (!/^[A-Z]{4}0[A-Z0-9]{6}$/.test(ifsc)) return json({ ok: false, error: 'Enter a valid 11-character IFSC code.' });
          if (body.consent !== true) return json({ ok: false, error: 'Please tick the consent box.' });
          await env.DB.batch([
            env.DB.prepare("INSERT OR REPLACE INTO refund_bank_details (order_id, holder_name, account_number, ifsc, bank_name, branch, consent_at, submitted_at) VALUES (?, ?, ?, ?, ?, ?, datetime('now'), datetime('now'))")
              .bind(r.order_id, holder, acct, ifsc, String(body.bank_name || '').slice(0, 100), String(body.branch || '').slice(0, 150)),
            env.DB.prepare("UPDATE delhivery_orders SET bank_submitted_at = datetime('now'), refund_token_hash = NULL WHERE order_id = ?").bind(r.order_id)
          ]);
          return json({ ok: true });
        }

        // ── Team reads the bank details. ALWAYS needs a logged-in admin /
        //   manager (checked here, not only via the soft-launch tier flag).
        //   Account number masked unless reveal:true — each reveal is logged.
        if (act === 'refundGetBank') {
          await ensureDelhiveryTable(env.DB);
          const u = await resolveSession(request, env.DB);
          if (!u || (u.role !== 'admin' && u.role !== 'manager')) return json({ ok: false, error: 'Admin or manager login required' }, 403);
          const oid = String(body.order_id || '').trim();
          const b = await env.DB.prepare('SELECT * FROM refund_bank_details WHERE order_id = ?').bind(oid).first();
          if (!b) return json({ ok: false, error: 'No bank details on file' }, 404);
          const reveal = body.reveal === true;
          if (reveal) await env.DB.prepare("INSERT INTO refund_access_log (order_id, username, action) VALUES (?, ?, 'reveal')").bind(oid, u.username).run();
          return json({ ok: true, holder_name: b.holder_name, account_number: reveal ? b.account_number : maskAcct(b.account_number),
            ifsc: b.ifsc, bank_name: b.bank_name, branch: b.branch, submitted_at: b.submitted_at, revealed: reveal });
        }

        // ── Approve refund + approved amount. ONLY admins and Shikhar —
        //   checked here on every call, regardless of the soft-launch flag.
        //   Needs bank details in. Body: { order_id, amount }.
        if (act === 'delhiveryApproveRefund') {
          await ensureDelhiveryTable(env.DB);
          const u = await resolveSession(request, env.DB);
          if (!canApproveRefund(u)) return json({ ok: false, error: 'Only Admin or Shikhar can approve refunds' }, 403);
          const oid = String(body.order_id || '').trim();
          const amt = Math.round(Number(body.amount) * 100) / 100;
          if (!oid) return json({ ok: false, error: 'order_id required' }, 400);
          if (!(amt > 0) || amt > 1000000) return json({ ok: false, error: 'Enter a valid approved amount' }, 400);
          const r = await env.DB.prepare("SELECT resolution, bank_submitted_at, refunded_at FROM delhivery_orders WHERE order_id = ? AND direction = 'reverse' AND delhivery_ok = 1").bind(oid).first();
          if (!r || r.resolution !== 'refund') return json({ ok: false, error: 'Refund not started for this case' }, 400);
          if (r.refunded_at) return json({ ok: false, error: 'Already refunded' }, 400);
          if (!r.bank_submitted_at) return json({ ok: false, error: 'Bank details not received yet' }, 400);
          await env.DB.prepare("UPDATE delhivery_orders SET refund_approved_amount = ?, refund_approved_by = ?, refund_approved_at = datetime('now') WHERE order_id = ? AND direction = 'reverse'")
            .bind(amt, u.username, oid).run();
          return json({ ok: true });
        }

        // ── Refund given → case closed. Needs the parcel received. When bank
        //   details came in through the form, the NEFT UTR is required.
        //   Body: { order_id, utr }. Bank details are deleted 30 days later.
        if (act === 'delhiveryMarkRefunded') {
          await ensureDelhiveryTable(env.DB);
          const oid = String(body.order_id || '').trim();
          if (!oid) return json({ ok: false, error: 'order_id required' }, 400);
          const row = await env.DB.prepare("SELECT received_at, bank_submitted_at, resolution, refund_approved_at FROM delhivery_orders WHERE order_id = ? AND direction = 'reverse' AND delhivery_ok = 1").bind(oid).first();
          if (!row || !row.received_at) return json({ ok: false, error: 'Mark the parcel received first' }, 400);
          if (row.resolution === 'refund' && !row.refund_approved_at) return json({ ok: false, error: 'Refund must be approved (Admin / Shikhar) first' }, 400);
          const utr = String(body.utr || '').trim().slice(0, 40);
          if (row.bank_submitted_at && !utr) return json({ ok: false, error: 'Enter the NEFT UTR / reference number' }, 400);
          const who = ((await resolveSession(request, env.DB)) || {}).username || '';
          await env.DB.batch([
            env.DB.prepare("UPDATE delhivery_orders SET refunded_at = COALESCE(refunded_at, datetime('now')), refund_utr = COALESCE(?, refund_utr), refunded_by = ?, refund_token_hash = NULL WHERE order_id = ? AND direction = 'reverse'")
              .bind(utr || null, who, oid),
            env.DB.prepare("UPDATE refund_bank_details SET purge_after = datetime('now', '+30 days') WHERE order_id = ?").bind(oid)
          ]);
          return json({ ok: true });
        }

        // ── CUSTOMER CARE — email a new forward order (+ its label PDF) to
        //    the support team. Called by Create-Pickup right after a
        //    successful forward booking. Body: { order_id, pdf_base64?, filename? }.
        //    Order details are read from D1, not trusted from the browser.
        if (act === 'ccEmailForwardOrder') {
          await ensureDelhiveryTable(env.DB);
          const oid = String(body.order_id || '').trim();
          if (!oid) return json({ ok: false, error: 'order_id required' }, 400);
          const row = await env.DB.prepare(
            "SELECT * FROM delhivery_orders WHERE order_id = ? AND direction = 'forward' AND delhivery_ok = 1 ORDER BY created_at DESC LIMIT 1"
          ).bind(oid).first();
          if (!row) return json({ ok: false, error: 'Forward order not found: ' + oid }, 404);
          if (row.emailed_at) return json({ ok: true, already: true }); // never email the same order twice
          try {
            const sent = await sendForwardOrderEmail(env, row, body.pdf_base64 || '', body.filename || '');
            await env.DB.prepare("UPDATE delhivery_orders SET emailed_at = datetime('now') WHERE order_id = ? AND direction = 'forward'").bind(oid).run();
            return json({ ok: true, to: sent.to, testMode: CC_ORDER_EMAIL_TEST_MODE, attached: sent.attached });
          } catch (e) {
            return json({ ok: false, error: e.message }, 502);
          }
        }

        // ── EKART — create a forward order (same inputs as delhiveryCreateOrder).
        if (act === 'ekartCreateOrder') {
          await ensureDelhiveryTable(env.DB);
          const o = body.order || {};
          const isReverse = o.direction === 'reverse';
          if (isReverse) o.payment_mode = 'Pickup';
          const required = ['name', 'add', 'pin', 'city', 'state', 'phone', 'order', 'payment_mode', 'products_desc', 'quantity', 'total_amount'];
          const missing = required.filter(f => o[f] === undefined || o[f] === null || o[f] === '');
          if (missing.length) return json({ ok: false, error: 'Missing required field(s): ' + missing.join(', ') }, 400);
          if (!ekartConfigured(env)) return json({ ok: false, error: 'EKART_CLIENT_ID / EKART_USERNAME / EKART_PASSWORD are not set in Worker secrets' }, 500);

          let result;
          try {
            result = await createEkartForwardOrder(env, o);
          } catch (e) {
            return json({ ok: false, error: 'Ekart request failed: ' + e.message }, 502);
          }
          const sessionUser = await resolveSession(request, env.DB);
          await env.DB.prepare(`
            INSERT INTO delhivery_orders (order_id, waybill, status, delhivery_ok, payload_json, response_json, created_by, job_type, remark, courier, direction, created_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'Ekart', ?, datetime('now'))
          `).bind(
            o.order, result.trackingId, result.success ? 'created' : 'failed',
            result.success ? 1 : 0, JSON.stringify(result.logPayload), JSON.stringify(result.response),
            (sessionUser && sessionUser.username) || 'unauthenticated', o.job_type || '',
            String(o.remark || '').trim(), isReverse ? 'reverse' : 'forward'
          ).run();
          if (result.success && !isReverse && o.linked_order_id) await linkSendBack(env.DB, o.order, o.linked_order_id);
          if (result.success && !isReverse && o.resend_of) await linkResend(env.DB, o.order, o.resend_of);
          if (result.success && o.market_order_id) await saveMarketOrderId(env.DB, o.order, o.market_order_id);
          return json({ ok: result.success, waybill: result.trackingId, response: result.response, error: result.success ? undefined : result.error }, result.success ? 200 : 502);
        }

        // ── SELF-SHIP — reverse case where the customer sends the parcel
        //   themselves (Speed Post / DTDC / any courier). Nothing is booked; the
        //   row lives in delhivery_orders like any reverse pickup so the case flow
        //   (Received → In Process → Send back / Refund) works unchanged.
        //   courier = 'Self-ship', self_courier = what they used, waybill = their
        //   tracking no. (optional). Stages are set by hand:
        //     no tracking → 'Awaiting Dispatch' · tracking added → 'In Transit'
        //     Mark arrived → 'Delivered' (then Received as usual).
        //   Tracking refreshers skip it (they only pick Delhivery / Ekart rows).
        if (act === 'selfShipCreate') {
          await ensureDelhiveryTable(env.DB);
          const o = body.order || {};
          const required = ['name', 'add', 'pin', 'phone', 'order', 'products_desc', 'job_type', 'self_courier'];
          const missing = required.filter(f => o[f] === undefined || o[f] === null || String(o[f]).trim() === '');
          if (missing.length) return json({ ok: false, error: 'Missing required field(s): ' + missing.join(', ') }, 400);
          const dup = await env.DB.prepare('SELECT 1 FROM delhivery_orders WHERE order_id = ? AND delhivery_ok = 1 LIMIT 1').bind(o.order).first();
          if (dup) return json({ ok: false, error: 'Order ID already exists (duplicate)' }, 409);
          const tracking = String(o.tracking || '').trim().slice(0, 40);
          const selfCourier = String(o.self_courier).trim().slice(0, 40);
          // Same payload shape as a booked pickup, so name/address/product are read
          // back the same way (consignee name, Send back pre-fill, Dashboard).
          const payload = { shipments: [{
            name: o.name, phone: o.phone, add: o.add, pin: o.pin, city: o.city || '', state: o.state || '',
            order: o.order, payment_mode: 'Self-ship', products_desc: o.products_desc,
            quantity: o.quantity || '1', total_amount: o.total_amount || '', hsn_code: o.hsn_code || '',
            weight: o.weight || '', shipment_length: o.length || '', shipment_width: o.width || '', shipment_height: o.height || ''
          }] };
          const sessionUser = await resolveSession(request, env.DB);
          await env.DB.prepare(`
            INSERT INTO delhivery_orders (order_id, waybill, status, delhivery_ok, payload_json, response_json, created_by, job_type, remark,
                                          courier, direction, self_courier, track_stage, track_status, tracked_at, created_at)
            VALUES (?, ?, 'created', 1, ?, '{}', ?, ?, ?, 'Self-ship', 'reverse', ?, ?, ?, datetime('now'), datetime('now'))
          `).bind(
            o.order, tracking || null, JSON.stringify(payload),
            (sessionUser && sessionUser.username) || 'unauthenticated', o.job_type, String(o.remark || '').trim(),
            selfCourier, tracking ? 'In Transit' : 'Awaiting Dispatch',
            tracking ? 'Sent by customer via ' + selfCourier : 'Waiting for the customer to send it'
          ).run();
          if (o.market_order_id) await saveMarketOrderId(env.DB, o.order, o.market_order_id);
          return json({ ok: true, waybill: tracking || null });
        }

        // Body: { order_id, tracking?, self_courier? } → save tracking (moves
        //       Awaiting Dispatch → In Transit), or { order_id, arrived: true } →
        //       parcel reached our warehouse ('Delivered', then Received as usual).
        if (act === 'selfShipUpdate') {
          await ensureDelhiveryTable(env.DB);
          const oid = String(body.order_id || '').trim();
          if (!oid) return json({ ok: false, error: 'order_id required' }, 400);
          const where = " WHERE order_id = ? AND courier = 'Self-ship' AND direction = 'reverse' AND delhivery_ok = 1 AND received_at IS NULL AND cancelled_at IS NULL";
          const sessionUser = (await resolveSession(request, env.DB)) || {};
          let r;
          if (body.arrived === true) {
            r = await env.DB.prepare(
              "UPDATE delhivery_orders SET track_stage = 'Delivered', track_status = ?, delivered_at = COALESCE(delivered_at, ?), tracked_at = datetime('now')" + where
            ).bind('Arrived at our warehouse (marked by ' + (sessionUser.username || 'unknown') + ')', new Date().toISOString(), oid).run();
          } else {
            const tracking = String(body.tracking || '').trim().slice(0, 40);
            if (!tracking) return json({ ok: false, error: 'tracking required' }, 400);
            const sc = String(body.self_courier || '').trim().slice(0, 40) || null;
            r = await env.DB.prepare(
              "UPDATE delhivery_orders SET waybill = ?, self_courier = COALESCE(?, self_courier), " +
              "track_stage = CASE WHEN COALESCE(track_stage, 'Awaiting Dispatch') = 'Awaiting Dispatch' THEN 'In Transit' ELSE track_stage END, " +
              "track_status = CASE WHEN COALESCE(track_stage, 'Awaiting Dispatch') = 'Awaiting Dispatch' THEN 'Sent by customer' ELSE track_status END, " +
              "tracked_at = datetime('now')" + where
            ).bind(tracking, sc, oid).run();
          }
          if (!r.meta || !r.meta.changes) return json({ ok: false, error: 'No open self-ship case with that Order ID' }, 404);
          return json({ ok: true });
        }

        // ── Customer collects (14-Nov-2026) — self-ship case, repair done, the
        //   customer takes the product from us: no send-back, no delivery charge.
        //   Body: { order_id }. Closes the case; out-of-warranty → final invoice
        //   made here from whatever was paid (service & parts).
        if (act === 'ccHandOver') {
          await ensureDelhiveryTable(env.DB);
          const oid = String(body.order_id || '').trim();
          if (!oid) return json({ ok: false, error: 'order_id required' }, 400);
          const user = (await resolveSession(request, env.DB)) || {};
          const r = await ccHandOver(env, user, oid);
          return json(r, r.ok ? 200 : 400);
        }

        // ── Dashboard "Called" — the team phoned the customer after a failed
        //   delivery attempt on a forward shipment. Body: { order_id }.
        if (act === 'ccMarkCalled') {
          await ensureDelhiveryTable(env.DB);
          const oid = String(body.order_id || '').trim();
          if (!oid) return json({ ok: false, error: 'order_id required' }, 400);
          const sessionUser = (await resolveSession(request, env.DB)) || {};
          const r = await env.DB.prepare(
            "UPDATE delhivery_orders SET cust_called_at = ?, cust_called_by = ? WHERE order_id = ? AND COALESCE(direction, 'forward') = 'forward' AND delhivery_ok = 1"
          ).bind(new Date().toISOString(), sessionUser.username || 'unknown', oid).run();
          if (!r.meta || !r.meta.changes) return json({ ok: false, error: 'No forward shipment with that Order ID' }, 404);
          return json({ ok: true });
        }

        if (act === 'delhiveryCreateOrder') {
          await ensureDelhiveryTable(env.DB);
          const o = body.order || {};
          // Reverse pickup = same Delhivery create call with payment_mode
          // "Pickup": Delhivery collects from the customer (name/add/pin
          // below) and delivers to our pickup_location warehouse.
          const isReverse = o.direction === 'reverse';
          if (isReverse) o.payment_mode = 'Pickup';
          const required = ['name', 'add', 'pin', 'phone', 'order', 'payment_mode', 'products_desc', 'hsn_code', 'quantity', 'total_amount'];
          const missing = required.filter(f => o[f] === undefined || o[f] === null || o[f] === '');
          if (missing.length) return json({ ok: false, error: 'Missing required field(s): ' + missing.join(', ') }, 400);
          if (!env.DELHIVERY_API_TOKEN) return json({ ok: false, error: 'DELHIVERY_API_TOKEN is not set in Worker secrets' }, 500);
          if (!env.DELHIVERY_PICKUP_LOCATION) return json({ ok: false, error: 'DELHIVERY_PICKUP_LOCATION is not set in Worker secrets' }, 500);

          let result;
          try {
            result = await createDelhiveryOrder(env, o);
          } catch (e) {
            return json({ ok: false, error: 'Delhivery request failed: ' + e.message }, 502);
          }

          const sessionUser = await resolveSession(request, env.DB);
          await env.DB.prepare(`
            INSERT INTO delhivery_orders (order_id, waybill, status, delhivery_ok, payload_json, response_json, created_by, job_type, remark, direction, created_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, datetime('now'))
          `).bind(
            o.order, result.waybill, result.success ? 'created' : 'failed',
            result.success ? 1 : 0, JSON.stringify(result.payload), JSON.stringify(result.response),
            (sessionUser && sessionUser.username) || 'unauthenticated', o.job_type || '',
            String(o.remark || '').trim(), isReverse ? 'reverse' : 'forward'
          ).run();
          if (result.success && !isReverse && o.linked_order_id) await linkSendBack(env.DB, o.order, o.linked_order_id);
          if (result.success && !isReverse && o.resend_of) await linkResend(env.DB, o.order, o.resend_of);
          if (result.success && o.market_order_id) await saveMarketOrderId(env.DB, o.order, o.market_order_id);

          // Make sure a pickup request exists (today or the earliest date possible).
          // Never blocks the order — any failure is just reported back.
          let pickup = null;
          if (result.success && !isReverse) {   // reverse: Delhivery picks up from the customer
            try { pickup = await ensureDelhiveryPickup(env, 'order'); } catch (e) { pickup = { ok: false, error: e.message }; }
          }

          return json({ ok: result.success, waybill: result.waybill, delhiveryHttpStatus: result.httpStatus, response: result.response, pickup }, result.success ? 200 : 502);
        }

        // ── ORDER-PROCESSING — live picklist images ─────────────────────
        // Body: { action:'syncPicklistImages', items:[{comboKey, ucSkus, fkSku, fkFsn, amzSku}] }
        // Returns { ok, images: { comboKey: { fk:{url,status} } | { amz:{url,asin} } } }.
        // Amazon items (amzSku set): image straight from Supabase (see
        // amzPicklistImages) — no D1 registry. Flipkart items: D1 registry
        // + GAS-bridge scrape, as before.
        if (act === 'syncPicklistImages') {
          await ensureImageCacheTables(env.DB);
          const items = Array.isArray(body.items) ? body.items : [];
          const MAX_LIVE_FETCH = 15; // live scrapes allowed per request (frontend sends 6 at a time)
          const images = {};
          let fetches = 0;

          let amzImgs = {};
          const amzSkus = items.map(i => i && i.amzSku).filter(Boolean);
          if (amzSkus.length) {
            try { amzImgs = await amzPicklistImages(env, amzSkus); }
            catch (e) { console.warn('Amazon picklist images failed:', e.message); }
          }

          for (const item of items.slice(0, 300)) {
            const comboKey = item && item.comboKey;
            if (!comboKey) continue;
            if (item.amzSku) {
              const hit = amzImgs[String(item.amzSku).trim()];
              images[comboKey] = { amz: hit ? { url: hit.url, asin: hit.asin } : { url: null, status: 'not_found' } };
              continue;
            }
            const fsn = item.fkFsn || '';
            const existing = await env.DB.prepare(
              `SELECT fk_sku, fk_fsn, fk_image_url, fk_fetch_status, fk_dormant
               FROM marketplace_image_cache WHERE combo_key = ?`
            ).bind(comboKey).first();

            // Scrape now if: new FSN for this combo (relisted), or it has an
            // FSN but no image yet and isn't dormant (heals old failed rows).
            const fsnChanged = existing && fsn && fsn !== existing.fk_fsn;
            const missing = existing && !existing.fk_image_url && !existing.fk_dormant && (fsn || existing.fk_fsn);
            if (existing && !fsnChanged && !missing) {
              images[comboKey] = { fk: { url: existing.fk_image_url, status: existing.fk_dormant ? 'dormant' : existing.fk_fetch_status } };
              continue;
            }
            const useFsn = fsn || (existing && existing.fk_fsn) || '';
            let fk = { url: null, status: useFsn ? 'pending_first_fetch' : 'no_ref' };
            if (useFsn && fetches < MAX_LIVE_FETCH) { fk = await scrapeFlipkartImage(useFsn); fetches++; }
            const failures = (useFsn && fk.status !== 'pending_first_fetch' && !fk.url) ? 1 : 0;

            if (existing) {
              await env.DB.prepare(`
                UPDATE marketplace_image_cache
                SET fk_sku = COALESCE(?, fk_sku), fk_fsn = ?, fk_image_url = COALESCE(?, fk_image_url),
                    fk_fetch_status = ?, fk_updated_at = ${istTimestampSql()}, fk_consecutive_failures = ?, fk_dormant = 0
                WHERE combo_key = ?`).bind(item.fkSku || null, useFsn, fk.url, fk.status, failures, comboKey).run();
              if (!fk.url && existing.fk_image_url && !fsnChanged) fk = { url: existing.fk_image_url, status: fk.status };
            } else {
              await env.DB.prepare(`
                INSERT INTO marketplace_image_cache
                  (combo_key, uc_skus, fk_sku, fk_fsn, fk_image_url, fk_fetch_status, fk_updated_at,
                   fk_consecutive_failures, fk_dormant, created_at)
                VALUES (?, ?, ?, ?, ?, ?, ${istTimestampSql()}, ?, 0, ${istTimestampSql()})
                ON CONFLICT(combo_key) DO NOTHING`).bind(
                comboKey, item.ucSkus || comboKey, item.fkSku || null, useFsn || null, fk.url, fk.status, failures
              ).run();
            }
            images[comboKey] = { fk };
          }
          return json({ ok: true, images });
        }

        return json({ ok: false, error: 'Unknown action' }, 400);
      }

      return json({ ok: false, error: 'Method not allowed' }, 405);

    } catch (err) {
      console.error('Worker error:', err);
      return json({ ok: false, error: err.message }, 500);
    }
  },

  // ── SCHEDULED — Cron trigger entry point ────────────────────────────
  // Set up in Cloudflare Dashboard: Workers & Pages → tomahawk-returns →
  // Settings → Trigger events → Cron Trigger (e.g. "*/15 * * * *" for
  // every 15 minutes). Runs checkNewRoEmails() automatically with no
  // page load, no manual trigger, no Claude involvement needed.
  async scheduled(event, env, ctx) {
    // Daily Flipkart image refresh — the separate '0 13 * * *' cron
    // (13:00 UTC = 6:30pm IST, see wrangler.toml). That tick runs ONLY this
    // job and returns, so its subrequest budget isn't shared with the
    // email/gatepass watchers — those already run on the 13:00 tick of the
    // */15 schedule anyway.
    if (event.cron === '0 13 * * *') {
      ctx.waitUntil(
        refreshFlipkartImages(env)
          .then(r => recordHeartbeat(env, 'flipkart_image_refresh', 'Flipkart Image Refresh (Worker cron, 6:30pm IST)', 'ok',
            `Refreshed ${r.refreshed} of ${r.total} combo(s), ${r.failed} failed` +
            (r.wentDormant ? `, ${r.wentDormant} marked dormant (3 failures in a row).` : '.'), 90000))
          .catch(err => recordHeartbeat(env, 'flipkart_image_refresh', 'Flipkart Image Refresh (Worker cron, 6:30pm IST)', 'error',
            err.message, 90000).catch(() => {}))
      );
      return;
    }
    // Stock Alert — WhatsApp LOW-stock alerts, 5 min after each out-of-stock
    // slot: the separate '35 3,6,10 * * *' cron = 9:05 / 12:05 / 4:05 PM IST.
    // That tick runs ONLY this job and returns (watchers run on */15 ticks).
    // Customer Care → Shopify Orders: courier tracking on its own
    // '5-59/10 * * * *' cron (every 10 min, :05 :15 … :55) so it never shares a
    // tick's subrequest budget with the watchers. The :05 run also syncs new
    // orders + customer names; the others only track (each AWB every 2 h).
    if (event.cron === '5-59/10 * * * *') {
      const trackOnly = new Date(event.scheduledTime || Date.now()).getUTCMinutes() >= 10;
      ctx.waitUntil(shopShipRefresh(env, false, trackOnly).catch(err => console.error('shopify shipments:', err.message)));
      return;
    }
    if (event.cron === '35 3,6,10 * * *') {
      ctx.waitUntil(runStockAlertCheck(env, { kind: 'low' })
        .then(r => recordHeartbeat(env, 'stock_alert_whatsapp_low', 'Stock Alert WhatsApp — Low Stock (9:05 / 12:05 / 4:05 PM IST)', 'ok',
          `${r.count} SKU(s) low in E3 with G4 stock — ${r.reason}` +
          (r.sent ? ` — sent to ${r.sent.recipients.filter(x => x.ok).length}/${r.sent.recipients.length}.` : '.'), 64800))
        .catch(err => Promise.all([
          recordHeartbeat(env, 'stock_alert_whatsapp_low', 'Stock Alert WhatsApp — Low Stock (9:05 / 12:05 / 4:05 PM IST)', 'error', err.message, 64800),
          addWaHistory(env.DB, { kind: 'low-error', reason: 'Low-stock check crashed', errors: err.message })
        ]).catch(() => {})));
      return;
    }
    // Stock Alert — WhatsApp out-of-stock alerts, only at 9 AM / 12 PM / 4 PM IST.
    // A slot key in sa_settings guards against running twice in one slot.
    const waSlot = waSlotForTick(event.scheduledTime || Date.now());
    if (waSlot) {
      ctx.waitUntil((async () => {
        await ensureWaAlertTables(env.DB);
        if ((await saGetSetting(env.DB, 'wa_last_slot')) === waSlot) return;
        await saSetSetting(env.DB, 'wa_last_slot', waSlot);
        const r = await runStockAlertCheck(env);
        await recordHeartbeat(env, 'stock_alert_whatsapp', 'Stock Alert WhatsApp (9 AM / 12 PM / 4 PM IST)', 'ok',
          `Slot ${waSlot}: ${r.count} SKU(s) out in E3 with G4 stock — ${r.reason}` +
          (r.sent ? ` — sent to ${r.sent.recipients.filter(x => x.ok).length}/${r.sent.recipients.length}.` : '.'), 64800);
      })().catch(err => Promise.all([
          recordHeartbeat(env, 'stock_alert_whatsapp', 'Stock Alert WhatsApp (9 AM / 12 PM / 4 PM IST)', 'error', err.message, 64800),
          addWaHistory(env.DB, { kind: 'error', reason: 'Slot ' + waSlot + ' check crashed', errors: err.message })
        ]).catch(() => {})));
    }
    // Service requests — email the customer as the courier / warehouse moves
    // their case on (picked up, reached us, sent back, delivered). */15 ticks.
    ctx.waitUntil(srMilestoneEmails(env).catch(err => console.error('service request milestones:', err.message)));
    // Service requests — retry failed WhatsApp "Request received" sends. */15 ticks.
    ctx.waitUntil(srWaProcessQueue(env).catch(err => console.error('wa queue:', err.message)));
    // Service requests — WhatsApp "Product received" / "Delivered" follow-ups. */15 ticks.
    ctx.waitUntil(srWaMilestones(env).catch(err => console.error('wa milestones:', err.message)));
    // Service requests — log courier-cancelled pickups (with the reason) in the request history. */15 ticks.
    ctx.waitUntil(srPickupCancelSweep(env).catch(err => console.error('pickup cancel log:', err.message)));
    // Mail bot — automatic replies to new customer emails in Zoho Desk. */15 ticks.
    if (!MAIL_BOT_PAUSED) ctx.waitUntil(mbRun(env).catch(err => console.error('mail bot:', err.message)));
    // Repair payments — mark requests Paid once Zoho shows the invoice paid. */15 ticks.
    ctx.waitUntil(rpCronCheck(env).catch(err => console.error('repair payments:', err.message)));
    // Delhivery — same-day pickup request for Unicommerce orders. */15 ticks;
    // books at most one pickup per day (see autoDelhiveryUcPickup).
    ctx.waitUntil(
      autoDelhiveryUcPickup(env, 'cron')
        .then(r => r.status === 'skipped' && r.reason === 'before 9 am IST' ? null :
          recordHeartbeat(env, 'delhivery_uc_pickup', 'Delhivery Auto Pickup — UC orders (every 15 min, 9 AM+)',
            r.ok ? 'ok' : 'error',
            r.ok ? (r.status === 'skipped' ? r.reason
                    : `${r.status === 'exists' ? 'Already booked' : 'Booked'} pickup ${r.pickup_id || ''} for ${r.date} — ${r.waiting} package(s) waiting.`)
                 : r.error, 86400))
        .catch(err => recordHeartbeat(env, 'delhivery_uc_pickup', 'Delhivery Auto Pickup — UC orders (every 15 min, 9 AM+)',
          'error', err.message, 86400).catch(() => {}))
    );
    // Order-data retention (Supabase mirror) — once a day, on the tick
    // that falls between 20:30 and 20:44 UTC (02:00–02:14 IST).
    const tick = new Date(event.scheduledTime || Date.now());
    if (tick.getUTCHours() === 20 && tick.getUTCMinutes() >= 30 && tick.getUTCMinutes() < 45) {
      ctx.waitUntil(
        purgeOldOrders(env)
          .then(r => recordHeartbeat(env, 'order_retention', 'Order Data Retention — 8 months (daily)', 'ok',
            `Deleted orders older than ${r.cutoff.slice(0, 10)}: ` +
            Object.entries(r.deleted).map(([t, n]) => `${t} ${n}`).join(', ') + '.', 90000))
          .catch(err => recordHeartbeat(env, 'order_retention', 'Order Data Retention — 8 months (daily)', 'error',
            err.message, 90000).catch(() => {}))
      );
    }
    ctx.waitUntil(
      checkNewRoEmails(env)
        .then(result => recordHeartbeat(
          env, 'blinkit_ro_watcher', 'Blinkit RO Email Watcher (Worker cron)', 'ok',
          `Checked ${result.checked} email(s), logged ${result.newLogged} new.`, 900
        ))
        .catch(err => {
          console.error('scheduled RO email check failed:', err.message);
          return recordHeartbeat(
            env, 'blinkit_ro_watcher', 'Blinkit RO Email Watcher (Worker cron)', 'error',
            err.message, 900
          ).catch(e2 => console.error('failed to record blinkit_ro_watcher error heartbeat:', e2.message));
        })
    );
    ctx.waitUntil(
      checkFkReceivedEmails(env)
        .then(result => recordHeartbeat(
          env, 'fk_received_watcher', 'Flipkart Received-Qty Email Watcher (Worker cron)', 'ok',
          `Checked ${result.checked} email(s), updated ${result.updated} consignment(s)` +
            (result.unmatched ? `, ${result.unmatched} unmatched.` : '.'), 900
        ))
        .catch(err => {
          console.error('scheduled Flipkart received-qty email check failed:', err.message);
          return recordHeartbeat(
            env, 'fk_received_watcher', 'Flipkart Received-Qty Email Watcher (Worker cron)', 'error',
            err.message, 900
          ).catch(e2 => console.error('failed to record fk_received_watcher error heartbeat:', e2.message));
        })
    );
    if (AMAZON_FC_WATCHER_PAUSED) {
      ctx.waitUntil(
        recordHeartbeat(
          env, 'amazon_fc_watcher', 'Amazon FC Appointment Email Watcher (Worker cron)', 'paused',
          'Manually paused (AMAZON_FC_WATCHER_PAUSED) — not checking Gmail.', 900
        ).catch(e2 => console.error('failed to record amazon_fc_watcher paused heartbeat:', e2.message))
      );
    } else {
      ctx.waitUntil(
        checkNewAmazonFcEmails(env)
          .then(result => recordHeartbeat(
            env, 'amazon_fc_watcher', 'Amazon FC Appointment Email Watcher (Worker cron)', 'ok',
            `Checked ${result.checked} email(s), logged ${result.newLogged} new.` +
              (result.stage
                ? (result.stage.error
                    ? ` FBA stage ERROR: ${result.stage.error}`
                    : ` FBA stage: ${result.stage.newLogged} new, ${result.stage.remaining} left.`)
                : ''), 900
          ))
          .catch(err => {
            console.error('scheduled Amazon FC appointment email check failed:', err.message);
            return recordHeartbeat(
              env, 'amazon_fc_watcher', 'Amazon FC Appointment Email Watcher (Worker cron)', 'error',
              err.message, 900
            ).catch(e2 => console.error('failed to record amazon_fc_watcher error heartbeat:', e2.message));
          })
      );
    }
    ctx.waitUntil(
      checkFkQcEmails(env)
        .then(result => recordHeartbeat(
          env, 'fk_qc_watcher', 'Flipkart QC-Pass Email Watcher (Worker cron)', 'ok',
          `Checked ${result.checked} email(s), updated ${result.updated} consignment(s)` +
            (result.unmatched ? `, ${result.unmatched} unmatched.` : '.'), 900
        ))
        .catch(err => {
          console.error('scheduled Flipkart QC-pass email check failed:', err.message);
          return recordHeartbeat(
            env, 'fk_qc_watcher', 'Flipkart QC-Pass Email Watcher (Worker cron)', 'error',
            err.message, 900
          ).catch(e2 => console.error('failed to record fk_qc_watcher error heartbeat:', e2.message));
        })
    );
    ctx.waitUntil(
      checkFkQcTicketEmails(env)
        .then(result => recordHeartbeat(
          env, 'fk_qc_ticket_watcher', 'Flipkart QC Ticket Email Watcher (Worker cron)', 'ok',
          `Checked ${result.checked} email(s), updated ${result.updated} SKU(s)` +
            (result.unmatched ? `, ${result.unmatched} unmatched.` : '.'), 900
        ))
        .catch(err => {
          console.error('scheduled Flipkart QC ticket email check failed:', err.message);
          return recordHeartbeat(
            env, 'fk_qc_ticket_watcher', 'Flipkart QC Ticket Email Watcher (Worker cron)', 'error',
            err.message, 900
          ).catch(e2 => console.error('failed to record fk_qc_ticket_watcher error heartbeat:', e2.message));
        })
    );
    ctx.waitUntil(
      syncFkGatepasses(env)
        .then(result => recordHeartbeat(
          env, 'fk_gatepass_sync', 'Flipkart Gatepass Sync (Worker cron)', 'ok',
          `Checked ${result.checked} record(s), updated ${result.updated} consignment(s)` +
            (result.unmatched ? `, ${result.unmatched} unmatched.` : '.'), 900
        ))
        .catch(err => {
          console.error('scheduled Flipkart gatepass sync failed:', err.message);
          return recordHeartbeat(
            env, 'fk_gatepass_sync', 'Flipkart Gatepass Sync (Worker cron)', 'error',
            err.message, 900
          ).catch(e2 => console.error('failed to record fk_gatepass_sync error heartbeat:', e2.message));
        })
    );
    // Self-heartbeat: reaching this line at all means the cron trigger fired
    // and D1 is reachable (the write below would throw otherwise). This is
    // the simplest possible proof the Worker + D1 backend is alive — it
    // doesn't depend on any other bridge's script or server being up.
    ctx.waitUntil(
      recordHeartbeat(
        env, 'cloudflare_worker', 'Cloudflare Worker / D1 (this backend)', 'ok',
        'Cron tick completed, D1 reachable.', 900
      ).catch(err => console.error('failed to record cloudflare_worker heartbeat:', err.message))
    );
    // Independent watchdog — runs on Cloudflare's own cron, decoupled from
    // every bridge's script/server. This is what still fires an alert even
    // if a bridge's VPS is completely dead, not just its script erroring.
    ctx.waitUntil(
      checkStaleBridgesAndAlert(env).catch(err => {
        console.error('scheduled health staleness check failed:', err.message);
      })
    );
  }
};

// ══════════════════════════════════════════════════════════════════
// BLINKIT RO EMAIL WATCHER — Gmail API integration
// ══════════════════════════════════════════════════════════════════
// Reads naimuddin@bullet.co.in via the Gmail API (read-only scope) and
// tracks two email types Blinkit sends for every RO, both logged into
// the same blinkit_ro_log table (one row per email, deduped by Gmail
// message ID — so every reschedule shows up as its own row, giving a
// full history for free):
//
//   'ro_created'    — "Your Recommended Order (R.O.) has been
//                      successfully created/edited." Contains RO
//                      Number, Creation/Expiration Date, Bill-To
//                      warehouse, and the RO document attachments
//                      (PDF + Excel with the SKU/qty line items).
//
//   'sto_scheduled' — "Your Stock Transfer Order Request (S.T.O.) has
//                      been successfully scheduled on your request."
//                      Same number as the RO, but under "S.T.O.
//                      Number" instead. Contains Appointment ID,
//                      Scheduled Date/Time, warehouse contact. Blinkit
//                      resends this EXACT same email type again for a
//                      reschedule — same Appointment ID, new date/time
//                      — so this one type covers both the original
//                      schedule and every later reschedule.
//
// PDFs/Excel files themselves are never stored — only their Gmail
// attachment IDs are logged (attachments_json), fetched on demand via
// blinkitGetRoAttachment when the Ledger tab actually needs them, then
// parsed client-side (reusing the existing SheetJS-based parser) and
// only the extracted values get saved back, via blinkitSaveRoItems.
// ══════════════════════════════════════════════════════════════════

const GMAIL_TOKEN_URL = 'https://oauth2.googleapis.com/token';
const GMAIL_API_BASE = 'https://gmail.googleapis.com/gmail/v1/users/me';

async function ensureBlinkitRoTable(DB) {
  await DB.prepare(`CREATE TABLE IF NOT EXISTS blinkit_ro_log (
    gmail_msg_id             TEXT PRIMARY KEY,
    email_type               TEXT DEFAULT 'ro_created',
    ro_number                TEXT,
    creation_date             TEXT,
    expiration_date           TEXT,
    warehouse                 TEXT,
    appointment_id            TEXT,
    scheduled_date             TEXT,
    scheduled_time             TEXT,
    warehouse_contact_name    TEXT,
    warehouse_contact_number  TEXT,
    attachments_json           TEXT DEFAULT '[]',
    items_json                 TEXT,
    subject                   TEXT,
    gmail_link                TEXT,
    email_date                 TEXT,
    manual_status               TEXT,
    detected_at                TEXT DEFAULT (datetime('now'))
  )`).run();
  // Migrations for tables created before these columns existed —
  // CREATE TABLE IF NOT EXISTS above won't add columns to an
  // already-existing table, so ALTER them in separately.
  const migrations = [
    `ALTER TABLE blinkit_ro_log ADD COLUMN email_type TEXT DEFAULT 'ro_created'`,
    `ALTER TABLE blinkit_ro_log ADD COLUMN appointment_id TEXT`,
    `ALTER TABLE blinkit_ro_log ADD COLUMN scheduled_date TEXT`,
    `ALTER TABLE blinkit_ro_log ADD COLUMN scheduled_time TEXT`,
    `ALTER TABLE blinkit_ro_log ADD COLUMN warehouse_contact_name TEXT`,
    `ALTER TABLE blinkit_ro_log ADD COLUMN warehouse_contact_number TEXT`,
    `ALTER TABLE blinkit_ro_log ADD COLUMN attachments_json TEXT DEFAULT '[]'`,
    `ALTER TABLE blinkit_ro_log ADD COLUMN items_json TEXT`,
    `ALTER TABLE blinkit_ro_log ADD COLUMN email_date TEXT`,
    `ALTER TABLE blinkit_ro_log ADD COLUMN manual_status TEXT`
  ];
  for (const sql of migrations) {
    try { await DB.prepare(sql).run(); } catch(e) { /* column already exists — safe to ignore */ }
  }
}

// ══════════════════════════════════════════════════════════════════
// AMAZON FC APPOINTMENT WATCHER — table
// ══════════════════════════════════════════════════════════════════
// One row per "FC Appointment Confirmation" email. Amazon resends this
// exact template both for the original appointment AND every
// reschedule (it says "which is different from the requested slot"
// when it's a reschedule) — so, same as Blinkit's sto_scheduled email,
// every occurrence becomes its own new row keyed by gmail_msg_id,
// giving a full history per appointment_id for free. Cancellation
// emails aren't handled yet — Amazon's exact wording for that hasn't
// been seen; manual_status exists ready for when amazonSetFcStatus (or
// an auto-detected cancellation, added later) needs to flag one.
async function ensureAmazonFcTable(DB) {
  await DB.prepare(`CREATE TABLE IF NOT EXISTS amazon_fc_log (
    gmail_msg_id        TEXT PRIMARY KEY,
    email_type          TEXT DEFAULT 'fc_appointment_confirmed',
    appointment_id      TEXT,
    shipment_ids        TEXT,
    no_of_shipments     TEXT,
    no_of_boxes         TEXT,
    no_of_skus          TEXT,
    no_of_units         TEXT,
    destination_fc      TEXT,
    appointment_status  TEXT,
    confirmed_slot      TEXT,
    reporting_time      TEXT,
    subject             TEXT,
    gmail_link          TEXT,
    email_date          TEXT,
    manual_status       TEXT,
    detected_at         TEXT DEFAULT (datetime('now'))
  )`).run();
}

// One row per FBA shipment ID, not per appointment/email — an appointment
// can cover several shipment IDs at once (amazon_fc_log.shipment_ids is a
// comma-separated list), but each shipment ID is its own thing to track
// going forward as more Amazon lifecycle emails get added later. Boxes/
// SKUs/Units are appointment-level totals in Amazon's email (not broken
// out per shipment), so every shipment under the same appointment shows
// the same combined figures — that's a source limitation, not a bug here.
// Rebuilt in full from amazon_fc_log at the end of every
// checkNewAmazonFcEmails run (cron + manual "Check Gmail Now"), oldest
// email first so the latest occurrence's data always wins per shipment
// ID — this is what makes it self-healing (a reschedule email updates
// every shipment under that appointment) and safe to have started
// after amazon_fc_log already had rows in it. manual_status mirrors
// amazon_fc_log's (set via amazonSetFcStatus, keyed by appointment_id)
// rather than being independently settable here.
async function ensureAmazonShipmentsTable(DB) {
  await DB.prepare(`CREATE TABLE IF NOT EXISTS amazon_shipments (
    shipment_id         TEXT PRIMARY KEY,
    appointment_id      TEXT,
    destination_fc      TEXT,
    no_of_boxes         TEXT,
    no_of_skus          TEXT,
    no_of_units         TEXT,
    appointment_status  TEXT,
    confirmed_slot      TEXT,
    reporting_time      TEXT,
    email_date          TEXT,
    gmail_msg_id        TEXT,
    manual_status       TEXT,
    first_detected_at   TEXT DEFAULT (datetime('now')),
    updated_at          TEXT DEFAULT (datetime('now'))
  )`).run();
}

// Per-SKU line items (Product / ASIN / Total / Barcode) for a shipment's
// row-click detail view — sourced from BOM7 (see getAmazonExpectedShipmentsPayload
// in the GAS bridge) and persisted once per shipment rather than
// re-fetched live on every click, since the source sheet isn't expected
// to change after the fact.
async function ensureAmazonShipmentItemsTable(DB) {
  await DB.prepare(`CREATE TABLE IF NOT EXISTS amazon_shipment_items (
    id           INTEGER PRIMARY KEY AUTOINCREMENT,
    shipment_id  TEXT,
    product      TEXT,
    asin         TEXT,
    total        TEXT,
    barcode      TEXT
  )`).run();
  await DB.prepare(
    `CREATE INDEX IF NOT EXISTS idx_amazon_shipment_items_shipment_id ON amazon_shipment_items(shipment_id)`
  ).run();
  // Added later than the original table — ALTER TABLE ADD COLUMN has no
  // "IF NOT EXISTS" in SQLite, so just swallow the error on repeat runs
  // once the columns already exist.
  // Only attempt the ALTERs for columns that are actually missing — one
  // PRAGMA read instead of 5 failing ALTERs on every call (each counted
  // against D1's per-invocation query cap).
  const info = await DB.prepare(`PRAGMA table_info(amazon_shipment_items)`).all();
  const have = new Set((info.results || []).map(c => c.name));
  const wanted = [
    ['uc_sku', 'TEXT'], ['sent_qty', 'TEXT'], ['sent_qty_inferred', 'INTEGER DEFAULT 0'],
    ['matched_sku', 'TEXT'], ['expected_qty', 'TEXT']
  ];
  for (const [col, type] of wanted) {
    if (have.has(col)) continue;
    try { await DB.prepare(`ALTER TABLE amazon_shipment_items ADD COLUMN ${col} ${type}`).run(); } catch (e) {}
  }
}

// Splits "FBA15MBWY7C5, FBA15MBX58GG, FBA15MBXRJ3Y" into trimmed,
// non-empty tokens — and drops anything that isn't shaped like a real
// FBA shipment ID. Needed because for large appointments Amazon's own
// email TRUNCATES the list, e.g. "FBA15M8MF32D, FBA15M8L2B5G,
// FBA15M8898MH, and 2 more shipments" — without this filter, "and 2
// more shipments" gets treated as a literal (fake) shipment ID. Those 2
// extra real IDs are simply not present in the email text at all and
// can't be recovered from this source.
function splitShipmentIds(str) {
  if (!str) return [];
  return String(str)
    .split(',')
    .map(function (s) { return s.trim(); })
    .filter(function (s) { return /^FBA[A-Za-z0-9]+$/i.test(s); });
}

// Fetches per-SKU gatepass quantity totals — see the `sku_totals` note
// on getAmazonGatepassPayload() in the GAS bridge. Returns two views of
// the same data:
//   exact       — Map "<shipment_id>|<uniware_sku>" -> quantity, for
//                 direct SKU-match lookups.
//   byShipment  — Map shipment_id -> array of {sku, quantity}, for the
//                 fallback quantity-match below (a warehouse SKU
//                 substitution means the resolved uc_sku sometimes
//                 isn't what actually got gatepassed).
// Returns null on failure (skip the override this run, same fallback
// posture as fetchAmazonExpectedShipments).
async function fetchAmazonGatepassSkuTotals(env) {
  try {
    const totals = new Map();   // "<shipment_id>|<sku>" -> qty, summed across E3/G4 gate passes
    (await ucGatepassesLive(env, 'Amazon-FBA')).forEach(g => {
      const ref = gpAmazonRef(g.reference);
      if (!ref) return;
      g.items.forEach(it => {
        const key = ref + '|' + String(it.sku).trim();
        totals.set(key, (totals.get(key) || 0) + it.qty);
      });
    });
    const exact = new Map();
    const byShipment = new Map();
    totals.forEach((qty, key) => {
      exact.set(key, qty);
      const cut = key.indexOf('|');
      const ref = key.slice(0, cut), sku = key.slice(cut + 1);
      if (!byShipment.has(ref)) byShipment.set(ref, []);
      byShipment.get(ref).push({ sku, quantity: qty });
    });
    return { exact, byShipment };
  } catch (err) {
    console.error('fetchAmazonGatepassSkuTotals failed, skipping per-SKU Sent Qty this run:', err.message);
    return null;
  }
}

// Fetches every FBA inbound shipment Tomahawk created, with its SKU lines,
// live from the Supabase mirror (amz_expected_shipments() SQL function over
// amz_inbound_shipments + items — Amazon's own record; replaced the BOM7
// "Amazon Year 2026" sheet, Oct 2026). Two jobs:
//   1. GATE — a shipment only gets tracked in amazon_shipments if it's
//      BOTH one of our inbound shipments AND has a matching FC Appointment email.
//   2. Real per-shipment no_of_skus/no_of_units — Amazon's email only
//      ever gives an appointment-level total shared across every
//      shipment ID under that appointment; the inbound shipment has each
//      shipment's own SKU lines, so its counts are used instead
//      wherever available. Boxes has no per-shipment breakdown here,
//      so it's left alone (stays the email's appointment total).
//      Every other field (date, dest FC, etc.) still comes from the
//      email, per explicit instruction.
// Returns null (meaning "couldn't fetch, don't filter or override this
// run") rather than throwing, so a transient GAS/sheet hiccup doesn't
// silently drop or corrupt real shipments — it just skips the gate/
// override for that run and falls back to email-only values.
async function fetchAmazonExpectedShipments(env) {
  try {
    const data = await supabaseRpcJson(env, 'amz_expected_shipments');
    if (!data || !data.ok || !Array.isArray(data.records)) throw new Error('Unexpected response');
    const detailMap = new Map();
    data.records.forEach(r => {
      if (!r.shipment_id) return;
      detailMap.set(String(r.shipment_id).trim(), {
        no_of_skus: (typeof r.no_of_skus === 'number') ? r.no_of_skus : null,
        no_of_units: (typeof r.no_of_units === 'number') ? r.no_of_units : null,
        items: Array.isArray(r.items) ? r.items : null
      });
    });
    return detailMap;
  } catch (err) {
    console.error('fetchAmazonExpectedShipments failed, skipping the gate/override this run:', err.message);
    return null;
  }
}

// Full rebuild of amazon_shipments from amazon_fc_log — see the note
// above ensureAmazonShipmentsTable for why this runs every time rather
// than being a one-off migration. Gated by fetchAmazonExpectedShipments
// (see its own comment): a shipment_id not in that sheet is skipped
// entirely, and any that were previously tracked but have since dropped
// out of the sheet get purged too — unless the sheet fetch itself failed,
// in which case the gate is skipped for this run rather than risking a
// mass-purge off a transient error.
// Normalised signature for "did anything change?" checks — D1 hands back
// numbers stored in TEXT columns as e.g. "3.0" while fresh values are 3,
// so numeric-looking values are compared as numbers, blanks as ''.
function amzSig(list) {
  const norm = v => {
    if (v === null || v === undefined || v === '') return '';
    if (Array.isArray(v)) return v.map(norm);
    const n = Number(v);
    return (typeof v !== 'boolean' && String(v).trim() !== '' && isFinite(n)) ? String(n) : String(v);
  };
  return JSON.stringify(list.map(norm));
}

async function rebuildAmazonShipments(env) {
  await ensureAmazonShipmentsTable(env.DB);
  await ensureAmazonShipmentItemsTable(env.DB);
  const expectedDetails = await fetchAmazonExpectedShipments(env);
  const skuTotals = await fetchAmazonGatepassSkuTotals(env);

  const rows = await env.DB.prepare(
    `SELECT * FROM amazon_fc_log ORDER BY COALESCE(email_date, detected_at) ASC`
  ).all();

  // D1 write-budget fix (Oct 2026): this runs every 15 min, and used to
  // rewrite every shipment + all its SKU lines on every run — once per
  // fc_log EMAIL, so a rescheduled shipment was rewritten several times
  // per run (~1,850 rows_written/run, ~1.8 lakh/day vs the 1 lakh free
  // cap). Now:
  //   1. one pass per shipment, using its LATEST email (rows are sorted
  //      oldest-first, so the last one seen wins — same end state as
  //      before, just without the repeated writes);
  //   2. compare against what's already in D1 and only write when the
  //      shipment row or its SKU lines actually changed;
  //   3. cancelled shipments (Amazon email or manual) never have their
  //      SKU lines recomputed once they exist.
  const latestByShipment = new Map();
  for (const r of (rows.results || [])) {
    for (const id of splitShipmentIds(r.shipment_ids)) latestByShipment.set(id, r);
  }
  const prevShipMap = new Map();
  (await env.DB.prepare('SELECT * FROM amazon_shipments').all()).results
    .forEach(row => prevShipMap.set(row.shipment_id, row));
  const prevItemsSig = new Map();
  const prevItemRows = (await env.DB.prepare(
    'SELECT shipment_id, product, asin, total, barcode, uc_sku, sent_qty, sent_qty_inferred, matched_sku, expected_qty FROM amazon_shipment_items ORDER BY shipment_id, id'
  ).all()).results || [];
  const groupedPrev = new Map();
  prevItemRows.forEach(it => {
    if (!groupedPrev.has(it.shipment_id)) groupedPrev.set(it.shipment_id, []);
    groupedPrev.get(it.shipment_id).push([it.product, it.asin, it.total, it.barcode, it.uc_sku,
      it.sent_qty, it.sent_qty_inferred, it.matched_sku, it.expected_qty]);
  });
  groupedPrev.forEach((list, id) => prevItemsSig.set(id, amzSig(list)));

  let written = 0, skipped = 0;
  for (const [shipmentId, r] of latestByShipment) {
      if (expectedDetails && !expectedDetails.has(shipmentId)) continue; // in the email, but not in the sheet — not one of ours

      // Prefer the sheet's real per-shipment SKU/unit counts over the
      // email's appointment-level total, when we have them.
      const sheetDetail = expectedDetails ? expectedDetails.get(shipmentId) : null;
      const noOfSkus = (sheetDetail && sheetDetail.no_of_skus != null) ? sheetDetail.no_of_skus : r.no_of_skus;
      const noOfUnits = (sheetDetail && sheetDetail.no_of_units != null) ? sheetDetail.no_of_units : r.no_of_units;

      // All writes for this shipment go into ONE DB.batch() call below.
      // D1 caps queries per Worker invocation (50 free / 1000 paid) and a
      // batch counts as a single query — running each write separately
      // blew that cap partway through the loop, leaving the newest
      // shipments with only their first few items saved. A batch is also
      // atomic, so a shipment can never end up half-written.
      const prevShip = prevShipMap.get(shipmentId) || null;
      const isCancelled = /cancel/i.test(r.appointment_status || '') || r.manual_status === 'cancelled';
      const newShipVals = [r.appointment_id, r.destination_fc, r.no_of_boxes, noOfSkus,
        noOfUnits, r.appointment_status, r.confirmed_slot, r.reporting_time,
        r.email_date, r.gmail_msg_id, r.manual_status];
      const upsertStmt = (env.DB.prepare(`
        INSERT INTO amazon_shipments (
          shipment_id, appointment_id, destination_fc, no_of_boxes, no_of_skus,
          no_of_units, appointment_status, confirmed_slot, reporting_time,
          email_date, gmail_msg_id, manual_status, updated_at
        )
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, datetime('now'))
        ON CONFLICT(shipment_id) DO UPDATE SET
          appointment_id = excluded.appointment_id,
          destination_fc = excluded.destination_fc,
          no_of_boxes = excluded.no_of_boxes,
          no_of_skus = excluded.no_of_skus,
          no_of_units = excluded.no_of_units,
          appointment_status = excluded.appointment_status,
          confirmed_slot = excluded.confirmed_slot,
          reporting_time = excluded.reporting_time,
          email_date = excluded.email_date,
          gmail_msg_id = excluded.gmail_msg_id,
          manual_status = excluded.manual_status,
          updated_at = datetime('now')
      `).bind(
        shipmentId, r.appointment_id, r.destination_fc, r.no_of_boxes, noOfSkus,
        noOfUnits, r.appointment_status, r.confirmed_slot, r.reporting_time,
        r.email_date, r.gmail_msg_id, r.manual_status
      ));

      // Persist the per-SKU line items once per shipment (delete + re-insert
      // is simplest/cheap at this volume, and self-heals if the sheet's
      // block ever legitimately changes before the appointment is over).
      const itemStmts = [];
      const newItemVals = [];
      let haveNewItems = false;
      if (sheetDetail && Array.isArray(sheetDetail.items) && !(isCancelled && prevItemsSig.has(shipmentId))) {
        haveNewItems = true;
        // (table is ensured once at the top of this function, not per shipment)
        itemStmts.push(env.DB.prepare('DELETE FROM amazon_shipment_items WHERE shipment_id = ?').bind(shipmentId));

        // A mutable per-shipment pool of remaining gatepass quantity,
        // keyed by Uniware SKU. The SAME SKU can be both a standalone
        // product AND a bundle's component (e.g. a drill sold alone AND
        // inside a "set") — UC_Gatepass only ever has ONE combined
        // quantity line for that SKU, so it has to be split rather than
        // letting every consumer claim the full total independently.
        // Simple (non-bundle) items draw from this pool FIRST, in BOM7
        // order; bundle items draw whatever's left afterward, scaled by
        // each component's recipe qty-per-bundle.
        const pool = new Map();
        if (skuTotals) {
          (skuTotals.byShipment.get(shipmentId) || []).forEach(c => {
            pool.set(c.sku, (pool.get(c.sku) || 0) + c.quantity);
          });
        }
        const usedForInference = new Set();
        const results = new Map(); // item index -> { displayUcSku, sentQty, sentQtyInferred, matchedSku }

        // PASS 1 — simple items.
        sheetDetail.items.forEach((item, idx) => {
          if (Array.isArray(item.bundle_children) && item.bundle_children.length) return; // pass 2 handles these

          let sentQty = null, inferred = false, matchedSku = null;
          const lookupSku = item.uc_sku || item.product;
          const available = pool.get(lookupSku) || 0;

          if (available > 0) {
            const take = (typeof item.total === 'number') ? Math.min(item.total, available) : available;
            sentQty = take;
            pool.set(lookupSku, available - take);
          } else if (typeof item.total === 'number') {
            // Fallback: the warehouse sometimes gatepasses a SKU
            // substitution/conversion instead of the resolved uc_sku
            // (e.g. seller SKU maps to "EPS-B08-Paint-Sparyer" but the
            // actual gatepass line is "TEPS-B600" for the same physical
            // product). Look for any remaining pool entry not already
            // used for a prior inference whose quantity exactly matches
            // this item's own Total Qty, and treat that as the match —
            // flagged as inferred, with the matched SKU stored for the
            // frontend to show on hover.
            for (const [sku, qty] of pool.entries()) {
              if (usedForInference.has(sku) || qty <= 0) continue;
              if (qty === item.total) {
                sentQty = qty;
                inferred = true;
                matchedSku = sku;
                pool.set(sku, 0);
                usedForInference.add(sku);
                break;
              }
            }
          }

          results.set(idx, { displayUcSku: item.uc_sku, sentQty, sentQtyInferred: inferred, matchedSku, expectedQty: item.total });
        });

        // PASS 2 — bundle items, from whatever's left in the pool.
        sheetDetail.items.forEach((item, idx) => {
          if (!(Array.isArray(item.bundle_children) && item.bundle_children.length)) return;

          const displayUcSku = item.bundle_children.map(c => c.sku).join(' | ');
          const neededList = [];
          const childQtys = item.bundle_children.map(child => {
            const available = pool.get(child.sku) || 0;
            const needed = (typeof item.total === 'number') ? item.total * (child.qty || 1) : available;
            neededList.push(needed);
            const take = Math.min(needed, available);
            if (take > 0) {
              pool.set(child.sku, available - take);
              return String(take);
            }
            return '\u2014';
          });

          results.set(idx, { displayUcSku, sentQty: childQtys.join(' | '), sentQtyInferred: false, matchedSku: null, expectedQty: neededList.join(' | ') });
        });

        // Persist in original BOM7 order.
        for (let idx = 0; idx < sheetDetail.items.length; idx++) {
          const item = sheetDetail.items[idx];
          const res = results.get(idx) || {};
          const vals = [
            item.product || null, item.asin || null, item.total, item.barcode || null,
            res.displayUcSku || null, (res.sentQty !== undefined ? res.sentQty : null),
            res.sentQtyInferred ? 1 : 0, res.matchedSku || null, (res.expectedQty !== undefined ? res.expectedQty : item.total)
          ];
          newItemVals.push(vals);
          itemStmts.push(env.DB.prepare(
            'INSERT INTO amazon_shipment_items (shipment_id, product, asin, total, barcode, uc_sku, sent_qty, sent_qty_inferred, matched_sku, expected_qty) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
          ).bind(shipmentId, ...vals));
        }
      }

      // Only write what actually changed. All writes for a shipment still
      // go in ONE batch (one query-budget unit, atomic).
      const prevShipVals = prevShip ? [prevShip.appointment_id, prevShip.destination_fc, prevShip.no_of_boxes,
        prevShip.no_of_skus, prevShip.no_of_units, prevShip.appointment_status, prevShip.confirmed_slot,
        prevShip.reporting_time, prevShip.email_date, prevShip.gmail_msg_id, prevShip.manual_status] : null;
      const shipChanged = !prevShipVals || amzSig(prevShipVals) !== amzSig(newShipVals);
      const itemsChanged = haveNewItems && amzSig(newItemVals) !== (prevItemsSig.get(shipmentId) || amzSig([]));
      const stmts = [];
      if (shipChanged) stmts.push(upsertStmt);
      if (itemsChanged) stmts.push(...itemStmts);
      if (!stmts.length) { skipped++; continue; }
      await env.DB.batch(stmts);
      written++;
  }

  // Purge anything already tracked that's no longer in the sheet — only
  // when we actually have a fresh list to check against, and only when
  // that list isn't suspiciously empty (an empty sheet read is more
  // likely a bug than a real "nothing expected" state).
  if (expectedDetails && expectedDetails.size > 0) {
    const idsArr = Array.from(expectedDetails.keys());
    const placeholders = idsArr.map(() => '?').join(',');
    await env.DB.batch([
      env.DB.prepare(
        `DELETE FROM amazon_shipments WHERE shipment_id NOT IN (${placeholders})`
      ).bind(...idsArr),
      env.DB.prepare(
        `DELETE FROM amazon_shipment_items WHERE shipment_id NOT IN (${placeholders})`
      ).bind(...idsArr)
    ]);
  }
  return { written, skipped };
}

// ── DELHIVERY — automatic pickup request (evening slot 14:00–18:00) ─────
// Delhivery One moves manifested orders from "Ready to Ship" to "Ready for
// Pickup" once a pickup request exists for the pickup location. Delhivery's
// pickup API works per location + date (not per AWB), so one request per
// day covers every order booked for that day.
//   · Called after every successful order (so a pickup always exists) and
//     again when a label is downloaded (RTD) — a no-op if one already exists.
//   · Date: today (IST) if it's before 17:00, otherwise the next day.
//     Sundays are skipped. If Delhivery refuses a date, tries the next one.
//   · delhivery_pickups remembers which dates already have a request so we
//     never raise duplicates.
const DELHIVERY_PICKUP_TIME = '14:00:00';   // evening slot start (14–18)
const DELHIVERY_PICKUP_LAST_HOUR_IST = 17;  // after this, book for next day

async function ensureDelhiveryPickupTable(DB) {
  await DB.prepare(`CREATE TABLE IF NOT EXISTS delhivery_pickups (
    pickup_date   TEXT PRIMARY KEY,   -- YYYY-MM-DD (IST)
    pickup_id     TEXT,
    pickup_time   TEXT,
    status        TEXT,               -- 'created' | 'exists' (already on Delhivery)
    trigger       TEXT,               -- 'order' | 'label'
    response_json TEXT,
    created_at    TEXT DEFAULT (datetime('now'))
  )`).run();
}

function istDateParts(offsetDays) {
  const d = new Date(Date.now() + 330 * 60000 + (offsetDays || 0) * 86400000);
  return { ymd: d.toISOString().slice(0, 10), hour: d.getUTCHours(), dow: d.getUTCDay() };
}

async function ensureDelhiveryPickup(env, trigger) {
  if (!env.DELHIVERY_API_TOKEN || !env.DELHIVERY_PICKUP_LOCATION) return { ok: false, error: 'Delhivery secrets not set' };
  await ensureDelhiveryPickupTable(env.DB);
  const base = env.DELHIVERY_BASE_URL || 'https://track.delhivery.com';

  // Candidate dates, earliest first: today (if not too late) + next days, no Sundays.
  const dates = [];
  for (let i = istDateParts(0).hour >= DELHIVERY_PICKUP_LAST_HOUR_IST ? 1 : 0; dates.length < 3 && i < 7; i++) {
    const p = istDateParts(i);
    if (p.dow !== 0) dates.push(p.ymd);
  }

  let lastErr = '';
  for (const date of dates) {
    const have = await env.DB.prepare('SELECT pickup_id, status FROM delhivery_pickups WHERE pickup_date = ?').bind(date).first();
    if (have) return { ok: true, status: 'exists', date, pickup_id: have.pickup_id, slot: '14:00–18:00' };

    let resp, text = '', data = {};
    try {
      resp = await fetch(base + '/fm/request/new/', {
        method: 'POST',
        headers: { 'Authorization': 'Token ' + env.DELHIVERY_API_TOKEN, 'Content-Type': 'application/json', 'Accept': 'application/json' },
        body: JSON.stringify({
          pickup_location: env.DELHIVERY_PICKUP_LOCATION,
          pickup_date: date,
          pickup_time: DELHIVERY_PICKUP_TIME,
          expected_package_count: 1
        })
      });
      text = await resp.text();
      try { data = JSON.parse(text); } catch (e) { data = { raw: text.slice(0, 500) }; }
    } catch (e) {
      lastErr = 'Pickup request failed: ' + e.message;
      continue;
    }

    const msg = JSON.stringify(data).toLowerCase();
    const pickupId = data.pickup_id || data.pickupId || (data.data && data.data.pickup_id) || '';
    const alreadyThere = data.pr_exist === true || /already (exist|raised|created|scheduled)/.test(msg);
    if ((resp.ok && pickupId) || alreadyThere) {
      await env.DB.prepare(
        'INSERT OR IGNORE INTO delhivery_pickups (pickup_date, pickup_id, pickup_time, status, trigger, response_json) VALUES (?, ?, ?, ?, ?, ?)'
      ).bind(date, String(pickupId || ''), DELHIVERY_PICKUP_TIME, pickupId ? 'created' : 'exists', trigger || '', text.slice(0, 2000)).run();
      return { ok: true, status: pickupId ? 'created' : 'exists', date, pickup_id: String(pickupId || ''), slot: '14:00–18:00' };
    }
    lastErr = (data.error && (data.error.message || data.error)) || data.message || data.raw || ('HTTP ' + resp.status);
    // Refused for this date (too late, holiday…) — try the next date.
  }
  return { ok: false, error: String(lastErr || 'No pickup date accepted') };
}

// ── DELHIVERY — automatic same-day pickup for UNICOMMERCE orders (23-Nov-2026) ──
// Shopify orders processed in Unicommerce get their Delhivery AWB through
// UC's Delhivery integration (UC shipping provider "Industrial Tools And
// hardware" → Delhivery pickup location "industrial tools and hardware",
// the E-3 location). Nobody raised a pickup for them, so they sat in
// Delhivery One "Ready to ship". This job (runs on every */15 tick):
//   1. Counts UC packages for that provider still waiting for the courier
//      (UC status READY_TO_SHIP / DISPATCHED with an AWB, last 7 days) —
//      read from the Supabase mirror.
//   2. If any are waiting and no pickup is booked yet for the day, raises
//      ONE pickup request for the location (Delhivery picks up every
//      manifested AWB there). Before 14:00 IST → today; after → next
//      working day. Sundays are skipped.
//   3. Logs it in D1 delhivery_uc_pickups (one row per date = no duplicates).
// Separate from ensureDelhiveryPickup() above, which covers our own
// Create-Pickup orders at the other location (DELHIVERY_PICKUP_LOCATION).
const DELHIVERY_UC_PROVIDER = 'Industrial Tools And hardware'; // UC shippingProvider name
const DELHIVERY_UC_CUTOFF_HOUR_IST = 14;   // Delhivery same-day cutoff (2 pm)
const DELHIVERY_UC_START_HOUR_IST = 9;     // cron doesn't book before 9 am

async function ensureDelhiveryUcPickupTable(DB) {
  await DB.prepare(`CREATE TABLE IF NOT EXISTS delhivery_uc_pickups (
    pickup_date   TEXT PRIMARY KEY,   -- YYYY-MM-DD (IST)
    location      TEXT,
    pickup_id     TEXT,
    pickup_time   TEXT,
    package_count INTEGER,            -- UC packages waiting when booked
    status        TEXT,               -- 'created' | 'exists' (already on Delhivery)
    trigger       TEXT,               -- 'cron' | 'manual'
    response_json TEXT,
    created_at    TEXT DEFAULT (datetime('now'))
  )`).run();
}

// UC packages for the Delhivery provider that are still waiting for pickup.
async function ucDelhiveryWaitingPackages(env) {
  const since = new Date(Date.now() - 7 * 86400000).toISOString();
  return supabaseGetAll(env,
    'uc_shipping_packages?select=code,sale_order_code,status,created_at,awb:raw->>trackingNumber' +
    '&raw->>shippingProvider=eq.' + encodeURIComponent(DELHIVERY_UC_PROVIDER) +
    '&status=in.(READY_TO_SHIP,DISPATCHED)' +
    '&raw->>trackingNumber=not.is.null' +
    '&created_at=gte.' + encodeURIComponent(since) +
    '&order=created_at.asc');
}

// Pulls "24 Nov" out of a Delhivery message → "2026-11-24" (IST year; a
// December request for a January date rolls to next year). null if absent.
function dateFromDelhiveryMsg(msg) {
  const m = /for (\d{1,2}) (jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)/i.exec(String(msg || ''));
  if (!m) return null;
  const mon = 'janfebmaraprmayjunjulaugsepoctnovdec'.indexOf(m[2].toLowerCase()) / 3;
  const now = istDateParts(0).ymd;
  let year = Number(now.slice(0, 4));
  if (mon < Number(now.slice(5, 7)) - 1 - 6) year += 1; // e.g. Dec → Jan
  return year + '-' + String(mon + 1).padStart(2, '0') + '-' + String(m[1]).padStart(2, '0');
}

// trigger: 'cron' (scheduled tick) or 'manual' (button / ?action=). dryRun: report only.
async function autoDelhiveryUcPickup(env, trigger, dryRun) {
  const location = env.DELHIVERY_UC_PICKUP_LOCATION;
  if (!env.DELHIVERY_API_TOKEN || !location) return { ok: false, status: 'skipped', error: 'DELHIVERY_API_TOKEN / DELHIVERY_UC_PICKUP_LOCATION not set' };
  const now = istDateParts(0);
  if (trigger === 'cron' && now.hour < DELHIVERY_UC_START_HOUR_IST) return { ok: true, status: 'skipped', reason: 'before 9 am IST' };

  await ensureDelhiveryUcPickupTable(env.DB);
  const waiting = await ucDelhiveryWaitingPackages(env);
  if (!waiting.length) return { ok: true, status: 'skipped', reason: 'no UC Delhivery packages waiting', waiting: 0 };

  // Candidate dates: today if before the 2 pm cutoff, then the next days; no Sundays.
  const dates = [];
  for (let i = now.hour >= DELHIVERY_UC_CUTOFF_HOUR_IST ? 1 : 0; dates.length < 3 && i < 7; i++) {
    const p = istDateParts(i);
    if (p.dow !== 0) dates.push(p.ymd);
  }
  const summary = { waiting: waiting.length, oldest: waiting[0].created_at, location };

  // Already booked for this date or a later one → nothing to do. Delhivery
  // allows only ONE open pickup per location (a new one only after the
  // previous is picked up), so any open booking covers the waiting packages.
  const have = await env.DB.prepare('SELECT pickup_date, pickup_id, status FROM delhivery_uc_pickups WHERE pickup_date >= ? AND location = ? ORDER BY pickup_date LIMIT 1').bind(dates[0], location).first();
  if (have) return { ok: true, status: 'exists', date: have.pickup_date, pickup_id: have.pickup_id, ...summary };
  if (dryRun) return { ok: true, status: 'would_book', date: dates[0], ...summary };

  const base = env.DELHIVERY_BASE_URL || 'https://track.delhivery.com';
  let lastErr = '';
  for (const date of dates) {
    let resp, text = '', data = {};
    try {
      resp = await fetch(base + '/fm/request/new/', {
        method: 'POST',
        headers: { 'Authorization': 'Token ' + env.DELHIVERY_API_TOKEN, 'Content-Type': 'application/json', 'Accept': 'application/json' },
        body: JSON.stringify({
          pickup_location: location,
          pickup_date: date,
          pickup_time: DELHIVERY_PICKUP_TIME,
          expected_package_count: waiting.length
        })
      });
      text = await resp.text();
      try { data = JSON.parse(text); } catch (e) { data = { raw: text.slice(0, 500) }; }
    } catch (e) {
      lastErr = 'Pickup request failed: ' + e.message;
      continue;
    }
    const msg = JSON.stringify(data).toLowerCase();
    const pickupId = data.pickup_id || data.pickupId || (data.data && data.data.pickup_id) || '';
    const alreadyThere = data.pr_exist === true || /already (exist|raised|created|scheduled)/.test(msg);
    if ((resp.ok && pickupId) || alreadyThere) {
      // "A Pickup Request 338425522 … Already Exist for 24 Nov …" — the open
      // request may be for a DIFFERENT date than we asked; record its real date.
      const bookedDate = alreadyThere ? (dateFromDelhiveryMsg(msg) || date) : date;
      await env.DB.prepare(
        'INSERT OR IGNORE INTO delhivery_uc_pickups (pickup_date, location, pickup_id, pickup_time, package_count, status, trigger, response_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?)'
      ).bind(bookedDate, location, String(pickupId || ''), DELHIVERY_PICKUP_TIME, waiting.length, alreadyThere ? 'exists' : 'created', trigger || '', text.slice(0, 2000)).run();
      return { ok: true, status: alreadyThere ? 'exists' : 'created', date: bookedDate, pickup_id: String(pickupId || ''), ...summary };
    }
    lastErr = (data.error && (data.error.message || data.error)) || data.message || data.raw || ('HTTP ' + resp.status);
    // Refused for this date (too late, holiday…) — try the next date.
  }
  return { ok: false, status: 'failed', error: String(lastErr || 'No pickup date accepted'), ...summary };
}

// Links a re-send (after an RTO) to the shipment that came back (06-Nov-2026):
// prev_order_id on the new row, and it keeps the same website request ID.
async function linkResend(DB, newId, prevId) {
  await DB.prepare("UPDATE delhivery_orders SET prev_order_id = ?, " +
    "claim_id = COALESCE(claim_id, (SELECT p.claim_id FROM delhivery_orders p WHERE p.order_id = ? AND p.claim_id IS NOT NULL LIMIT 1)) " +
    "WHERE order_id = ? AND COALESCE(direction, 'forward') = 'forward' AND delhivery_ok = 1").bind(String(prevId), String(prevId), newId).run();
}

// Links a send-back forward order to the reverse pickup it came from
// (both rows get linked_order_id pointing at the other).
async function linkSendBack(DB, forwardId, reverseId) {
  await DB.batch([
    DB.prepare("UPDATE delhivery_orders SET linked_order_id = ? WHERE order_id = ? AND direction = 'reverse'").bind(forwardId, reverseId),
    DB.prepare("UPDATE delhivery_orders SET linked_order_id = ? WHERE order_id = ? AND COALESCE(direction, 'forward') = 'forward' AND delhivery_ok = 1").bind(reverseId, forwardId),
    // The send-back belongs to the same website request as its reverse pickup.
    DB.prepare("UPDATE delhivery_orders SET claim_id = (SELECT claim_id FROM delhivery_orders WHERE order_id = ? AND direction = 'reverse' AND claim_id IS NOT NULL LIMIT 1) " +
               "WHERE order_id = ? AND COALESCE(direction, 'forward') = 'forward' AND claim_id IS NULL").bind(reverseId, forwardId)
  ]);
}

// Tag a booked shipment with its website request ID (WRN-/SRN-…).
async function setOrderClaimId(DB, orderId, claimId) {
  if (!orderId || !claimId) return;
  await DB.prepare('UPDATE delhivery_orders SET claim_id = ? WHERE order_id = ? AND delhivery_ok = 1').bind(claimId, orderId).run();
}

// Older bookings (before claim_id existed) are linked from the request side
// (warranty_claims.case_id = the reverse order). Fill claim_id for them, and
// for their send-backs. Runs once per Worker instance; cheap once done.
let orderClaimBackfillDone = false;
async function backfillOrderClaimIds(DB) {
  if (orderClaimBackfillDone) return;
  try {
    await ensureServiceRequestCols(DB);
    await DB.batch([
      DB.prepare("UPDATE delhivery_orders SET claim_id = (SELECT w.claim_id FROM warranty_claims w WHERE w.case_id = delhivery_orders.order_id LIMIT 1) " +
                 "WHERE claim_id IS NULL AND order_id IN (SELECT case_id FROM warranty_claims WHERE case_id IS NOT NULL)"),
      DB.prepare("UPDATE delhivery_orders SET claim_id = (SELECT r.claim_id FROM delhivery_orders r WHERE r.order_id = delhivery_orders.linked_order_id AND r.direction = 'reverse' AND r.claim_id IS NOT NULL LIMIT 1) " +
                 "WHERE claim_id IS NULL AND COALESCE(direction, 'forward') = 'forward' AND linked_order_id IS NOT NULL")
    ]);
    orderClaimBackfillDone = true;
  } catch (e) { console.error('claim_id backfill failed:', e.message); }
}

// One-time cleanup (23-Sep-2026, requested by admin): permanently delete
// three unwanted test/duplicate orders. Idempotent — once the rows are gone
// this DELETE matches nothing. Safe to remove this block later.
const DELHIVERY_PURGE_IDS = ['9984069707', 'TH-TEST-20260825-1447', 'TEST-ORDER-003'];
let delhiveryPurgeDone = false;
async function purgeUnwantedOrders(DB) {
  if (delhiveryPurgeDone) return;
  delhiveryPurgeDone = true;
  try {
    await DB.prepare('DELETE FROM delhivery_orders WHERE order_id IN (' + DELHIVERY_PURGE_IDS.map(() => '?').join(',') + ')')
      .bind(...DELHIVERY_PURGE_IDS).run();
    // Dummy test case RPR-22092603 → reset to "Delivered to us" (parcel
    // arrived, not yet marked Received). Runs ONCE ever (worker_migrations
    // marker) so later testing progress is never undone. Its old send-back
    // FRPR-23092601 is cancelled on our side and unlinked.
    await DB.prepare("CREATE TABLE IF NOT EXISTS worker_migrations (name TEXT PRIMARY KEY, ran_at TEXT DEFAULT (datetime('now')))").run();
    const m = await DB.prepare("INSERT OR IGNORE INTO worker_migrations (name) VALUES ('reset_test_RPR-22092603_v1')").run();
    if (m.meta && m.meta.changes) {
      await DB.batch([
        DB.prepare("UPDATE delhivery_orders SET track_stage = 'Delivered', track_status = 'Delivered to us (test case — set manually)', tracked_at = datetime('now'), received_at = NULL, in_process_at = NULL, linked_order_id = NULL, resolution = NULL, refund_reason = NULL, refund_amount = NULL, refund_marked_by = NULL, refund_marked_at = NULL, refund_token_hash = NULL, refund_token_expires = NULL, refund_link_sent_at = NULL, refund_fail_count = 0, bank_submitted_at = NULL, refund_utr = NULL, refunded_by = NULL, refunded_at = NULL WHERE order_id = 'RPR-22092603' AND direction = 'reverse'"),
        DB.prepare("UPDATE delhivery_orders SET cancelled_at = COALESCE(cancelled_at, datetime('now')), track_stage = 'Cancelled', track_status = 'Cancelled in Tomahawk (test reset)', linked_order_id = NULL WHERE order_id = 'FRPR-23092601'")
      ]);
    }
    // 04-Dec-2026 (admin request): WRN-261026-02 — replacement send-back
    // FWRN-261026-02 was cancelled with Delhivery (TCS-4B out of stock, customer
    // wants a refund). Cancel that leg on our side and undo Step 5, so the case
    // is back at Received and "Refund instead" can be used. Runs ONCE ever.
    const m2 = await DB.prepare("INSERT OR IGNORE INTO worker_migrations (name) VALUES ('wrn-261026-02_back_to_received_v1')").run();
    if (m2.meta && m2.meta.changes) {
      await DB.batch([
        DB.prepare("UPDATE delhivery_orders SET cancelled_at = COALESCE(cancelled_at, datetime('now')), track_stage = 'Cancelled', track_status = 'Cancelled with Delhivery (04 Dec) — refund instead', tracked_at = datetime('now') WHERE order_id = 'FWRN-261026-02'"),
        DB.prepare("UPDATE delhivery_orders SET repair_done_at = NULL, repair_done_by = NULL WHERE order_id = 'RWRN-261026-02' AND direction = 'reverse'")
      ]);
    }
  } catch (e) { delhiveryPurgeDone = false; }
}

const ensureDelhiveryTable = onceEnsure('ensureDelhiveryTable', async function ensureDelhiveryTable_run(DB) {
  await DB.prepare(`CREATE TABLE IF NOT EXISTS delhivery_orders (
    id            INTEGER PRIMARY KEY AUTOINCREMENT,
    order_id      TEXT,
    waybill       TEXT,
    status        TEXT,
    delhivery_ok  INTEGER DEFAULT 0,
    payload_json  TEXT,
    response_json TEXT,
    created_by    TEXT,
    job_type      TEXT,
    created_at    TEXT DEFAULT (datetime('now'))
  )`).run();
  // Migration for tables created before job_type existed.
  try { await DB.prepare(`ALTER TABLE delhivery_orders ADD COLUMN job_type TEXT`).run(); } catch (e) { /* column already exists */ }
  // Migration for tables created before remark existed (internal note
  // from the Create-Pickup form — stored here only, not sent to Delhivery).
  try { await DB.prepare(`ALTER TABLE delhivery_orders ADD COLUMN remark TEXT`).run(); } catch (e) { /* column already exists */ }
  // Set when the "new forward order" email has gone to the support team.
  try { await DB.prepare(`ALTER TABLE delhivery_orders ADD COLUMN emailed_at TEXT`).run(); } catch (e) { /* column already exists */ }
  // Live-status columns (Create-Pickup Recent orders Status badge):
  //   rtd_at       — first label download (= packed, Ready To Dispatch)
  //   track_stage  — Created / In Transit / At Last Mile / Out For Delivery /
  //                  Delivered / RTO / Cancelled / Lost (from Delhivery)
  //   track_status — Delhivery's own raw status text, for the popup
  //   reattempts   — delivery reattempts so far (0 = none)
  //   tracked_at   — when tracking was last pulled
  // courier — 'Delhivery' (default, incl. all older rows) or 'Ekart'.
  for (const col of ['rtd_at TEXT', 'track_stage TEXT', 'track_status TEXT', 'reattempts INTEGER DEFAULT 0', 'tracked_at TEXT', "courier TEXT DEFAULT 'Delhivery'", "direction TEXT DEFAULT 'forward'",
                     // received_at — reverse pickup marked received at our warehouse (manual, wins over tracking)
                     // linked_order_id — reverse ↔ its send-back forward order
                     'received_at TEXT', 'linked_order_id TEXT',
                     // received_by — username who clicked Verify received (audit; added 12-Oct-2026)
                     'received_by TEXT',
                     // market_order_id — customer's own order ID (Flipkart OD…, Amazon 4xx-…, Shopify #…)
                     'market_order_id TEXT',
                     // refunded_at — Refund case: refund given → case closed
                     'refunded_at TEXT',
                     // in_process_at — reverse parcel checked in and being worked on (manual)
                     'in_process_at TEXT',
                     // delivered_at — courier's own "Delivered" scan time (UTC ISO). Closes a
                     // forward/send-back case for the Customer Care Dashboard ticket TAT.
                     'delivered_at TEXT',
                     // scan_info — compact JSON summary of the courier scan history
                     // (last scan, current hub + since when, pickup time, misroute /
                     // failed-delivery notes). Written on every tracking refresh; the
                     // Customer Care Dashboard turns it into escalations. See summarizeScans().
                     'scan_info TEXT',
                     // Escalation ticket raised on the courier portal (Dashboard "Raise ticket"):
                     'esc_raised_at TEXT', 'esc_raised_by TEXT', 'esc_ticket_no TEXT', 'esc_issue TEXT',
                     // cancelled_at — case cancelled in Tomahawk by an admin (courier booking untouched)
                     'cancelled_at TEXT',
                     // Refund flow (Refund cases + Repair/Replace converted to refund)
                     'resolution TEXT',            // 'refund' once a refund is started
                     'refund_reason TEXT', 'refund_amount REAL',
                     'refund_marked_by TEXT', 'refund_marked_at TEXT',
                     'refund_token_hash TEXT',     // SHA-256 of the customer link token (raw token never stored)
                     'refund_token_expires TEXT', 'refund_link_sent_at TEXT',
                     'refund_fail_count INTEGER DEFAULT 0',
                     'bank_submitted_at TEXT', 'refund_utr TEXT', 'refunded_by TEXT',
                     // Refund approval — only admins + Shikhar (added 13-Oct-2026)
                     'refund_approved_amount REAL', 'refund_approved_by TEXT', 'refund_approved_at TEXT',
                     // Self-ship reverse case (courier = 'Self-ship'): which courier the customer
                     // used (Speed Post / DTDC / …). waybill = their tracking no. (may be blank).
                     'self_courier TEXT',
                     // Customer collected the product from us instead of a send-back (14-Nov-2026)
                     'handed_over_at TEXT', 'handed_over_by TEXT',
                     // Forward leg: team phoned the customer after a failed delivery attempt
                     // (Dashboard "Called"). A newer failed attempt brings the case back.
                     'cust_called_at TEXT', 'cust_called_by TEXT',
                     // Step 5 "Inspection & Repair" finished (03-Nov-2026) — unlocks Send back.
                     'repair_done_at TEXT', 'repair_done_by TEXT',
                     // Repair switched to Replacement at Step 5 (14-Nov-2026) — set = switched (reason), cleared by undo
                     'replace_reason TEXT',
                     // claim_id — the website request (WRN-/SRN-…) this shipment belongs to.
                     // The Dashboard shows it as the case ID (29-Oct-2026). Set on approve,
                     // by Care Desk bookings, and copied to the send-back forward.
                     'claim_id TEXT',
                     // RTO flow (06-Nov-2026) on a forward / send-back leg:
                     //   received_at / received_by (above) = the RTO parcel is physically back with us
                     //   prev_order_id = this shipment re-sends an RTO'd one (2nd, 3rd attempt …)
                     //   rto_closed_* = team closed the case after the RTO instead of re-sending
                     'prev_order_id TEXT', 'rto_closed_at TEXT', 'rto_closed_by TEXT', 'rto_close_reason TEXT',
                     // Outward approval (02-Dec-2026): APR-DDMMYYNN of the approval sheet this
                     // forward shipment was listed on (Dashboard "Generate Approval").
                     'approval_no TEXT',
                     // UC gatepass no. entered on the approval ('Not needed' allowed for FOC only)
                     'gatepass_no TEXT',
                     // Purchase / putaway no. of the returned unit — Replacement only (04-Dec-2026)
                     'putaway_no TEXT']) {
    try { await DB.prepare(`ALTER TABLE delhivery_orders ADD COLUMN ${col}`).run(); } catch (e) { /* column already exists */ }
  }
  // Indexes (26-Nov-2026, D1 quota fix) — tracking UPDATE ... WHERE waybill = ?,
  // lookups by order_id / linked_order_id and the newest-first list were all
  // full-table scans.
  await DB.batch([
    DB.prepare('CREATE INDEX IF NOT EXISTS idx_dlv_waybill ON delhivery_orders (waybill)'),
    DB.prepare('CREATE INDEX IF NOT EXISTS idx_dlv_order ON delhivery_orders (order_id)'),
    DB.prepare('CREATE INDEX IF NOT EXISTS idx_dlv_created ON delhivery_orders (created_at)')
  ]);
  await backfillOrderClaimIds(DB);
  await purgeUnwantedOrders(DB);
  await ensureRefundTables(DB);
});

// ── Refund bank details (NEFT) — kept apart from delhivery_orders so the
// order list never carries them. Readable only by a logged-in admin /
// manager (refundGetBank). Each row is deleted 30 days after the refund is
// marked given (purge_after) — only what's needed, only as long as needed.
let refundTablesReady = false;
async function ensureRefundTables(DB) {
  if (refundTablesReady) return;
  await DB.prepare(`CREATE TABLE IF NOT EXISTS refund_bank_details (
    order_id       TEXT PRIMARY KEY,
    holder_name    TEXT,
    account_number TEXT,
    ifsc           TEXT,
    bank_name      TEXT,
    branch         TEXT,
    consent_at     TEXT,
    submitted_at   TEXT DEFAULT (datetime('now')),
    purge_after    TEXT
  )`).run();
  await DB.prepare(`CREATE TABLE IF NOT EXISTS refund_access_log (
    id       INTEGER PRIMARY KEY AUTOINCREMENT,
    order_id TEXT, username TEXT, action TEXT,
    at       TEXT DEFAULT (datetime('now'))
  )`).run();
  await DB.prepare("DELETE FROM refund_bank_details WHERE purge_after IS NOT NULL AND purge_after < datetime('now')").run();
  refundTablesReady = true;
}

function randomToken() {
  const b = crypto.getRandomValues(new Uint8Array(24));
  return btoa(String.fromCharCode(...b)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
function shipOf(row) {
  try { const p = JSON.parse(row.payload_json || '{}'); return (p.shipments && p.shipments[0]) || p || {}; } catch (e) { return {}; }
}
// Row for a live customer link token, or an { error } object.
async function refundRowForToken(DB, token) {
  if (!token || token.length < 20) return { error: 'This link is not valid.' };
  const row = await DB.prepare("SELECT * FROM delhivery_orders WHERE refund_token_hash = ? AND direction = 'reverse' LIMIT 1")
    .bind(await sha256Hex(token)).first();
  if (!row) return { error: 'This link is not valid or has already been used.' };
  if (row.refunded_at) return { error: 'This refund is already completed.' };
  if (row.bank_submitted_at) return { error: 'Bank details were already submitted for this refund.' };
  if (!row.refund_token_expires || new Date(String(row.refund_token_expires).replace(' ', 'T') + 'Z') < new Date()) return { error: 'This link has expired. Please ask our customer care team for a new one.' };
  if ((row.refund_fail_count || 0) >= 5) return { error: 'Too many incorrect attempts. Please ask our customer care team for a new link.' };
  return { row };
}
function maskAcct(a) { a = String(a || ''); return a.length > 4 ? 'X'.repeat(a.length - 4) + a.slice(-4) : a; }


// ── DELHIVERY — live stage for the Recent orders Status badge ──────────
// Pulls tracking for created orders in batches of 50 waybills (one
// Delhivery call per batch) and stores a simplified stage per order.
// Skips orders already in a final stage, and orders tracked in the last
// 10 minutes unless force=true.
// Final = tracking stops. Forward 'RTO' is NOT final (03-Nov-2026): it keeps
// being tracked until the courier reports it back with us → 'RTO Delivered'.
// A reverse-pickup RTO (returned to the customer) stays final.
const DELHIVERY_FINAL_STAGES = ['Delivered', 'RTO Delivered', 'Cancelled', 'Lost'];

async function refreshDelhiveryStages(env, force) {
  if (!env.DELHIVERY_API_TOKEN) return;
  const rows = await env.DB.prepare(`
    SELECT waybill, direction FROM delhivery_orders
    WHERE delhivery_ok = 1 AND waybill IS NOT NULL AND waybill != ''
      AND COALESCE(courier, 'Delhivery') = 'Delhivery'
      AND (track_stage IS NULL
           OR (track_stage NOT IN ('Delivered','RTO Delivered','Cancelled','Lost') AND NOT (track_stage = 'RTO' AND direction = 'reverse'))
           -- backfill: delivered forward legs from before delivered_at existed
           OR (track_stage = 'Delivered' AND delivered_at IS NULL AND COALESCE(direction, 'forward') = 'forward')
           -- 30-Nov-2026: courier-cancelled / lost shipments can come back to life (Delhivery
           -- reopened RPR-20112601 after "Canceled — max attempts"), so keep checking them for
           -- 30 days unless our team cancelled it or it already reached us
           OR (track_stage IN ('Cancelled','Lost') AND cancelled_at IS NULL AND received_at IS NULL
               AND created_at > datetime('now', '-30 days')))
      ${force ? '' : "AND (tracked_at IS NULL OR tracked_at < datetime('now', '-10 minutes'))"}
    ORDER BY created_at DESC LIMIT 100
  `).all();
  const wbs = [...new Set((rows.results || []).map(r => String(r.waybill)))];
  // waybill → 'reverse' | 'forward' (reverse pickups read their stages differently)
  const dirOf = {};
  (rows.results || []).forEach(r => { dirOf[String(r.waybill)] = r.direction || 'forward'; });
  const base = env.DELHIVERY_BASE_URL || 'https://track.delhivery.com';
  for (let i = 0; i < wbs.length; i += 50) {
    const batch = wbs.slice(i, i + 50);
    const resp = await fetch(base + '/api/v1/packages/json/?waybill=' + batch.join(','), {
      headers: { 'Authorization': 'Token ' + env.DELHIVERY_API_TOKEN }
    });
    let data;
    try { data = await resp.json(); } catch (e) { continue; }
    const stmts = [];
    ((data && data.ShipmentData) || []).forEach(sd => {
      const s = sd && sd.Shipment;
      if (!s || !s.AWB) return;
      const d = deriveDelhiveryStage(s, dirOf[String(s.AWB)]);
      stmts.push(env.DB.prepare(
        "UPDATE delhivery_orders SET track_stage = ?, track_status = ?, reattempts = ?, tracked_at = datetime('now'), delivered_at = COALESCE(delivered_at, ?), scan_info = ? WHERE waybill = ?"
      ).bind(d.stage, d.rawStatus, d.reattempts, delhiveryDeliveredAt(s, d.stage), delhiveryScanInfo(s), String(s.AWB)));
    });
    if (stmts.length) await env.DB.batch(stmts);
  }
}

// Maps one Delhivery Shipment object to our stage names.
//   Delhivery Status.Status values seen: Manifested / Not Picked / Open /
//   Scheduled (not yet picked), In Transit, Pending (at destination hub,
//   waiting to go out), Dispatched (out for delivery), Delivered, RTO,
//   Returned, Cancelled, Lost. StatusType: UD (forward), DL (delivered),
//   RT (return), CN (cancelled).
// Reattempts = "Dispatched" (out for delivery) scans beyond the first,
// or at least 1 if Delhivery's note mentions a reattempt.
// Reverse pickups (direction = 'reverse') add two stages before In Transit:
//   Out For Pickup — Delhivery's "Dispatched" scan BEFORE the parcel is
//                    picked (the rider is on the way to the customer)
//   Picked         — picked up from the customer, not yet moving
// and after pickup, "Dispatched" means out for delivery to OUR warehouse.
// Picked-up is detected from StatusType PU or a "picked up" scan.
// ── Delivered time (for ticket TAT) ──────────────────────────────────
// Only filled once a leg reaches 'Delivered'; null for every other stage.
// Delhivery sends StatusDateTime in IST with no zone ("2026-09-25T14:32:10.1")
// so we pin it to +05:30 before converting to UTC ISO.
function istToIso(t) {
  if (!t) return null;
  let v = String(t).trim().replace(' ', 'T');
  if (!/(Z|[+-]\d{2}:?\d{2})$/i.test(v)) v += '+05:30';
  const d = new Date(v);
  return isNaN(d) ? null : d.toISOString();
}
function delhiveryDeliveredAt(s, stage) {
  if (stage !== 'Delivered') return null;
  return istToIso((s.Status || {}).StatusDateTime);
}
// Ekart: time of the latest "delivered" scan in track.details (ctime = epoch
// ms); falls back to the latest scan of any kind.
function ekartDeliveredAt(tr, stage) {
  if (stage !== 'Delivered') return null;
  const det = (tr && tr.details) || [];
  const pick = list => list.reduce((m, x) => Math.max(m, Number(x.ctime) || 0), 0);
  const t = pick(det.filter(x => /deliver/i.test(String(x.status || '')) && !/undeliver|rto/i.test(String(x.status || '')))) || pick(det);
  return t ? new Date(t).toISOString() : null;
}

function deriveDelhiveryStage(s, direction) {
  const st = s.Status || {};
  const raw = String(st.Status || '');
  const status = raw.toLowerCase();
  const type = String(st.StatusType || '').toUpperCase();
  const instr = String(st.Instructions || '').toLowerCase();
  const scans = (s.Scans || []).map(x => x.ScanDetail || x);
  const ofdScans = scans.filter(d => /dispatched|out for delivery/i.test(String(d.Scan || '') + ' ' + String(d.Instructions || ''))).length;
  let reattempts = Math.max(0, ofdScans - 1);
  if (reattempts === 0 && scans.some(d => /re-?attempt/i.test(String(d.Instructions || '')))) reattempts = 1;

  if (direction === 'reverse') return { stage: deriveReverseStage(status, type, instr, scans), rawStatus: raw, reattempts };

  let stage;
  if (type === 'DL' && /rto|return/.test(status)) stage = 'RTO Delivered';   // returned parcel delivered back to us
  else if (type === 'DL') stage = 'Delivered';
  else if (type === 'RT' || /rto|returned/.test(status)) stage = 'RTO';
  else if (type === 'CN' || /cancel/.test(status) || preCancel(status, instr)) stage = 'Cancelled';
  else if (/lost/.test(status)) stage = 'Lost';
  else if (status === 'delivered') stage = 'Delivered';
  else if (status === 'dispatched' || /out for delivery/.test(instr)) stage = 'Out For Delivery';
  else if (status === 'pending' || /destination|delivery centre|delivery center|last mile/.test(instr)) stage = 'At Last Mile';
  else if (status === 'in transit' || /in transit|picked up|shipment picked/.test(instr)) stage = 'In Transit';
  else stage = 'Created'; // Manifested / Not Picked / Open / Scheduled
  return { stage, rawStatus: raw, reattempts };
}


// 04-Dec-2026: a shipment cancelled BEFORE pickup (e.g. FWRN-261026-02) can keep
// Status "Manifested" / "Not Picked" in the tracking API, with the cancel only
// in Instructions ("Seller cancelled the order") — the Delhivery One panel
// already shows it Cancelled. Treat that as Cancelled too.
function preCancel(status, instr) {
  return /cancel/.test(instr) && /^(manifested|not picked|open|scheduled|pending pickup)?$/.test(status);
}

// Reverse-pickup stage from the same Delhivery fields (see note above
// deriveDelhiveryStage). Order matters: finished states first.
function deriveReverseStage(status, type, instr, scans) {
  const scanText = d => (String(d.Scan || '') + ' ' + String(d.Instructions || '')).toLowerCase();
  const pickedUp = type === 'PU' || type === 'DL' ||
    /picked/.test(status) || scans.some(d => /picked up|pickup completed|shipment picked/.test(scanText(d)));
  if (type === 'DL' || status === 'delivered' || status === 'dto') return 'Delivered';
  if (type === 'RT' || /rto|returned/.test(status)) return 'RTO';
  if (type === 'CN' || /cancel/.test(status) || (!pickedUp && preCancel(status, instr))) return 'Cancelled';
  if (/lost/.test(status)) return 'Lost';
  if (!pickedUp) {
    if (status === 'dispatched' || /out for pickup/.test(instr)) return 'Out For Pickup';
    return 'Created'; // Open / Scheduled / Not Picked
  }
  if (status === 'dispatched' || /out for delivery/.test(instr)) return 'Out For Delivery';
  if (status === 'pending' || /destination|delivery centre|delivery center|last mile/.test(instr)) return 'At Last Mile';
  if (status === 'in transit' && !/picked up|pickup completed/.test(instr)) return 'In Transit';
  return 'Picked';
}

// ══ EKART — forward-order helpers ═════════════════════════════════════
// Ekart Elite API (https://app.elite.ekartlogistics.in). Auth: POST
// /integrations/v2/auth/token/{EKART_CLIENT_ID} with Elite username +
// password → bearer access_token (Ekart caches it ~24h on their side).
// Config: EKART_CLIENT_ID + EKART_PASSWORD (secrets), EKART_USERNAME,
// EKART_SELLER_NAME/ADDRESS, SELLER_GST, EKART_PICKUP_* (wrangler.toml).
function ekartBase(env) { return env.EKART_BASE_URL || 'https://app.elite.ekartlogistics.in'; }
function ekartConfigured(env) { return !!(env.EKART_CLIENT_ID && env.EKART_USERNAME && env.EKART_PASSWORD); }

async function getEkartToken(env) {
  const res = await fetch(ekartBase(env) + '/integrations/v2/auth/token/' + encodeURIComponent(env.EKART_CLIENT_ID), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: env.EKART_USERNAME, password: env.EKART_PASSWORD })
  });
  const text = await res.text();
  let j; try { j = JSON.parse(text); } catch (e) { j = { raw: text }; }
  if (!res.ok || !j.access_token) throw new Error('Ekart auth failed: ' + (j.message || j.description || text.slice(0, 200)));
  return j.access_token;
}

// Builds and sends one forward shipment (PUT /api/v1/package/create).
//   payment_mode: 'Prepaid' or 'COD' (COD collects the declared value)
//   drop_location  = customer; pickup_location = our Bhiwandi warehouse,
//   sent in full every time (Ekart's auto-fill proved unreliable).
//   return_location (forward only) = Customer Returns (Faique) RTO address.
//   invoice_number/date = our Order ID / today (these are free shipments —
//   repairs, replacements, FOC — with no separate tax invoice).
//   Ekart rejects a consignee_alternate_phone equal to the phone, so when
//   none is given we send our support number instead.
const EKART_SUPPORT_PHONE = '8928949415';

// Creates an Ekart shipment — forward (warehouse → customer) or REVERSE
// pickup (customer → warehouse). Per Ekart's API spec, reverse uses the
// same endpoint with payment_mode "Pickup" and a return_reason; the
// customer still goes in drop_location and our warehouse in
// pickup_location (Ekart: "semantically opposite to what happens on the
// ground"). Name kept for existing callers.
async function createEkartForwardOrder(env, o) {
  const reverse = o.direction === 'reverse';
  const total = Number(o.total_amount) || 0;
  const cod = !reverse && String(o.payment_mode).toUpperCase() === 'COD';
  const phone = String(o.phone).replace(/\D/g, '').slice(-10);
  let alt = String(o.alt_phone || '').replace(/\D/g, '').slice(-10);
  if (!alt || alt === phone) alt = EKART_SUPPORT_PHONE;
  const todayIst = new Date(Date.now() + 330 * 60000).toISOString().slice(0, 10);

  const payload = {
    seller_name: env.EKART_SELLER_NAME,
    seller_address: env.EKART_SELLER_ADDRESS,
    seller_gst_tin: env.SELLER_GST,
    consignee_gst_amount: 0,
    order_number: o.order,
    invoice_number: o.order,
    invoice_date: todayIst,
    consignee_name: o.name,
    consignee_alternate_phone: alt,
    payment_mode: reverse ? 'Pickup' : (cod ? 'COD' : 'Prepaid'),
    // Reverse only: why we're collecting it (Repair / Replacement / Refund + remark)
    return_reason: reverse ? ([o.job_type || 'Return', String(o.remark || '').trim()].filter(Boolean).join(' - ').slice(0, 200)) : undefined,
    category_of_goods: o.category_of_goods || 'Tools & Hardware',
    hsn_code: o.hsn_code || undefined,
    products_desc: o.products_desc,
    total_amount: total,
    cod_amount: cod ? total : 0,
    tax_value: 0,
    taxable_amount: total,
    commodity_value: String(total),
    quantity: Number(o.quantity) || 1,
    weight: Number(o.weight) || 500,
    length: Number(o.length) || 5,
    height: Number(o.height) || 5,
    width: Number(o.width) || 5,
    drop_location: {
      name: o.name, address: o.add, city: o.city, state: o.state, country: 'India',
      phone: Number(phone), pin: Number(o.pin)
    },
    // Forward: ships out of our E3 pickup warehouse. Reverse: Ekart reads
    // pickup_location as where the item is DELIVERED to us — Customer Care
    // reverse pickups go to the Customer Returns (Faique) address.
    pickup_location: (reverse && env.EKART_RTO_NAME) ? {
      name: env.EKART_RTO_NAME, address: env.EKART_RTO_ADDRESS,
      city: env.EKART_RTO_CITY, state: env.EKART_RTO_STATE, country: 'India',
      phone: Number(env.EKART_RTO_PHONE), pin: Number(env.EKART_RTO_PIN)
    } : {
      name: env.EKART_PICKUP_NAME, address: env.EKART_PICKUP_ADDRESS,
      city: env.EKART_PICKUP_CITY, state: env.EKART_PICKUP_STATE, country: 'India',
      phone: Number(env.EKART_PICKUP_PHONE || EKART_SUPPORT_PHONE), pin: Number(env.EKART_PICKUP_PIN)
    },
    // RTO address — forward only (Ekart: ignore for reverse). All RTOs go
    // to the "Tomahawk Tools" address
    // registered in Ekart (Customer Care only), not the pickup.
    return_location: (!reverse && env.EKART_RTO_NAME) ? {
      name: env.EKART_RTO_NAME, address: env.EKART_RTO_ADDRESS,
      city: env.EKART_RTO_CITY, state: env.EKART_RTO_STATE, country: 'India',
      phone: Number(env.EKART_RTO_PHONE), pin: Number(env.EKART_RTO_PIN)
    } : undefined
  };

  const token = await getEkartToken(env);
  const eResp = await fetch(ekartBase(env) + '/api/v1/package/create', {
    method: 'PUT',
    headers: { 'Authorization': 'Bearer ' + token, 'Content-Type': 'application/json' },
    body: JSON.stringify(payload)
  });
  const eText = await eResp.text();
  let eJson; try { eJson = JSON.parse(eText); } catch (e) { eJson = { raw: eText.slice(0, 1000) }; }
  const success = !!(eResp.ok && eJson.status === true && eJson.tracking_id);
  // Ekart's error codes (e.g. SWIFT_UN_PROCESSABLE_REQUEST_EXCEPTION) say
  // little on their own — join every detail field they send back.
  const errParts = [eJson.remark, eJson.message, eJson.description, eJson.error, eJson.errors && JSON.stringify(eJson.errors), eJson.raw]
    .filter(Boolean).map(String).filter((v, i, a) => a.indexOf(v) === i);
  const error = success ? '' : (errParts.join(' — ') || ('HTTP ' + eResp.status));

  // Stored in the same shape as Delhivery orders (shipments[0]) so the
  // Recent orders list, order popup and label code read it the same way.
  const logPayload = { courier: 'Ekart', shipments: [Object.assign({}, o, {
    shipment_length: payload.length, shipment_width: payload.width, shipment_height: payload.height
  })], ekart_request: payload };
  return { success, httpStatus: eResp.status, trackingId: eJson.tracking_id || '', error: String(error), logPayload, response: eJson };
}

// Maps Ekart's track object to our stage names (same set as Delhivery).
// direction 'reverse' (pickup from customer) uses the same stage names as
// Delhivery reverse: Out For Pickup → Picked → In Transit → Out For
// Delivery (to us) → Delivered; a cancelled/failed pickup → Cancelled.
function deriveEkartStage(tr, direction) {
  const raw = String((tr && tr.status) || '');
  const s = raw.toLowerCase();
  const reattempts = Math.max(0, (Number(tr && tr.attempts) || 0) - 1);
  let stage;
  if (direction === 'reverse') {
    if (/^rto|rto /.test(s)) stage = 'RTO';
    else if (/cancel/.test(s)) stage = 'Cancelled';
    else if (/lost|damaged/.test(s)) stage = 'Lost';
    else if (s === 'delivered') stage = 'Delivered';
    else if (/out for delivery/.test(s)) stage = 'Out For Delivery';
    else if (/undelivered/.test(s)) stage = 'At Last Mile';
    else if (/out for pickup/.test(s)) stage = 'Out For Pickup';
    else if (/picked up/.test(s)) stage = 'Picked';
    else if (/in transit|shipment delayed/.test(s)) stage = 'In Transit';
    else stage = 'Created'; // Order Placed / Pickup Pending / Scheduled / Not Picked
    return { stage, rawStatus: raw, reattempts };
  }
  if (/^rto/.test(s) && /deliver/.test(s) && !/undeliver/.test(s)) stage = 'RTO Delivered';   // "RTO Delivered" = back with us
  else if (/^rto|rto /.test(s)) stage = 'RTO';
  else if (/cancel/.test(s)) stage = 'Cancelled';
  else if (/lost|damaged/.test(s)) stage = 'Lost';
  else if (s === 'delivered') stage = 'Delivered';
  else if (/out for delivery/.test(s)) stage = 'Out For Delivery';
  else if (/undelivered/.test(s)) stage = 'At Last Mile';
  else if (/in transit|picked up|shipment delayed/.test(s)) stage = 'In Transit';
  else stage = 'Created'; // Order Placed / Pickup Pending / Pickup Scheduled / Out for Pickup / Not Picked
  return { stage, rawStatus: raw, reattempts };
}

// ── Scan-history summary (scan_info) ─────────────────────────────────
// Both couriers' scan lists are normalised to {t: epoch ms, s: status,
// d: detail, l: location} and boiled down to the few facts the Customer
// Care Dashboard needs to spot stuck / misrouted / failed shipments:
//   last      — latest scan {t,s,d,l}
//   hub       — facility the parcel is at now (scans that only name a city,
//               e.g. Ekart's "Thane" next to "Motherhub_SAI_5 Thane", are
//               skipped — they belong to the facility scan beside them)
//   hub_since — first scan of the current unbroken stay at that facility
//   picked    — first picked-up scan (null = not picked yet)
//   misroute  — latest misroute scan {t,d,l}
//   undel     — failed delivery attempts {n, t, d (latest reason)}
//   edd       — courier's expected delivery date (Delhivery only)
// Kept small on purpose — it is sent to the dashboard with every case.
const SCAN_FACILITY_RE = /_|hub|centre|center|odh|ipc|motherhub|facility|dc\b/i;
function scanFacility(l) {
  l = String(l || '').replace(/\s*\(.*\)\s*$/, '').trim();
  return SCAN_FACILITY_RE.test(l) ? l : null;
}
function summarizeScans(list, edd) {
  const sc = (list || []).filter(x => x && x.t).sort((a, b) => a.t - b.t);
  if (!sc.length) return null;
  const txt = x => (x.s + ' ' + x.d).toLowerCase();
  const last = sc[sc.length - 1];
  // current facility + when the unbroken stay there began
  let hub = null, hubSince = null;
  for (let i = sc.length - 1; i >= 0; i--) {
    const f = scanFacility(sc[i].l);
    if (!f) continue;
    if (hub === null) hub = f;
    if (f !== hub) break;
    hubSince = sc[i].t;
  }
  const picked = sc.find(x => /picked up|pickup completed|shipment picked|picked_complete|pickup_complete/.test(txt(x)));
  const mis = sc.filter(x => /misroute/.test(txt(x))).pop();
  const und = sc.filter(x => /undeliver|not delivered|delivery attempt failed|consignee (not available|unavailable|refused)|customer not (available|responding)|refused/.test(txt(x)) && !/out for delivery/.test(x.s.toLowerCase()));
  // latest attempt; prefer a line that carries the reason text (Ekart logs a bare "Undelivered" too)
  const lastUnd = und.filter(x => x.d).pop() || und[und.length - 1];
  const cut = v => String(v || '').slice(0, 120);
  return JSON.stringify({
    v: 1,
    last: { t: last.t, s: cut(last.s), d: cut(last.d), l: cut(last.l) },
    hub: hub, hub_since: hubSince,
    picked: picked ? picked.t : null,
    misroute: mis ? { t: mis.t, d: cut(mis.d || mis.s), l: cut(mis.l) } : null,
    // distinct days with a failed attempt (couriers often log 2–3 lines per attempt)
    undel: und.length ? { n: new Set(und.map(x => new Date(x.t + 19800000).toISOString().slice(0, 10))).size, t: lastUnd.t, d: cut(lastUnd.d || lastUnd.s) } : null,
    edd: edd || null
  });
}
function ekartScanInfo(tr) {
  try {
    return summarizeScans(((tr && tr.details) || []).map(x => ({
      t: Number(x.ctime) || 0, s: String(x.status || ''), d: String(x.desc || ''), l: String(x.location || '')
    })), null);
  } catch (e) { return null; }
}
function delhiveryScanInfo(s) {
  try {
    const list = ((s && s.Scans) || []).map(x => x.ScanDetail || x).map(d => {
      const iso = istToIso(d.ScanDateTime || d.StatusDateTime);
      return { t: iso ? Date.parse(iso) : 0, s: String(d.Scan || d.Status || ''), d: String(d.Instructions || ''), l: String(d.ScannedLocation || d.StatusLocation || '') };
    });
    return summarizeScans(list, istToIso(s.ExpectedDeliveryDate || s.PromisedDeliveryDate));
  } catch (e) { return null; }
}

// Refreshes stages for open Ekart orders (one public track call each,
// max 30 per list load; skips ones tracked in the last 10 min unless forced).
async function refreshEkartStages(env, force) {
  const rows = await env.DB.prepare(`
    SELECT waybill, direction FROM delhivery_orders
    WHERE delhivery_ok = 1 AND waybill IS NOT NULL AND waybill != '' AND courier = 'Ekart'
      AND (track_stage IS NULL
           OR (track_stage NOT IN ('Delivered','RTO Delivered','Cancelled','Lost') AND NOT (track_stage = 'RTO' AND direction = 'reverse'))
           -- backfill: delivered forward legs from before delivered_at existed
           OR (track_stage = 'Delivered' AND delivered_at IS NULL AND COALESCE(direction, 'forward') = 'forward')
           -- 30-Nov-2026: courier-cancelled / lost shipments can come back to life (Delhivery
           -- reopened RPR-20112601 after "Canceled — max attempts"), so keep checking them for
           -- 30 days unless our team cancelled it or it already reached us
           OR (track_stage IN ('Cancelled','Lost') AND cancelled_at IS NULL AND received_at IS NULL
               AND created_at > datetime('now', '-30 days')))
      ${force ? '' : "AND (tracked_at IS NULL OR tracked_at < datetime('now', '-10 minutes'))"}
    ORDER BY created_at DESC LIMIT 30
  `).all();
  const stmts = [];
  await Promise.all((rows.results || []).map(async r => {
    try {
      const resp = await fetch(ekartBase(env) + '/api/v1/track/' + encodeURIComponent(r.waybill));
      const j = await resp.json();
      if (!j || !j.track) return;
      const d = deriveEkartStage(j.track, r.direction);
      stmts.push(env.DB.prepare(
        "UPDATE delhivery_orders SET track_stage = ?, track_status = ?, reattempts = ?, tracked_at = datetime('now'), delivered_at = COALESCE(delivered_at, ?), scan_info = ? WHERE waybill = ?"
      ).bind(d.stage, d.rawStatus, d.reattempts, ekartDeliveredAt(j.track, d.stage), ekartScanInfo(j.track), String(r.waybill)));
    } catch (e) { /* skip this one */ }
  }));
  if (stmts.length) await env.DB.batch(stmts);
}

// ── DELHIVERY — daily Order ID serial ────────────────────────────────
// Order IDs look like RPR-22092601: prefix by Type (RPR = Repaired,
// REP = Replacement, FOC = FOC), then today's date as DDMMYY in IST,
// then a 2-digit serial. The serial runs separately per prefix and
// resets every day. Only successfully created orders count, so a
// failed attempt (bad pincode etc.) doesn't burn a number. If two
// people book at the exact same moment, Delhivery rejects the second
// as a duplicate and the form bumps the serial and retries itself.
// Forward: FRPR (repaired, sent back), FRPL (replacement), FOC.
// Reverse pickups: RPR (repair), RPL (replacement), RFD (refund — closed
// once the refund is given, no send-back). Each prefix has its own daily serial.
const DELHIVERY_ORDER_PREFIXES = ['FRPR', 'FRPL', 'FOC', 'RPR', 'RPL', 'RFD'];

async function nextDelhiveryOrderId(DB, prefix) {
  const ist = new Date(Date.now() + 330 * 60 * 1000); // UTC+5:30
  const pad = n => String(n).padStart(2, '0');
  const base = prefix + '-' + pad(ist.getUTCDate()) + pad(ist.getUTCMonth() + 1) + String(ist.getUTCFullYear()).slice(-2);
  const rows = await DB.prepare(
    'SELECT order_id FROM delhivery_orders WHERE delhivery_ok = 1 AND order_id LIKE ?'
  ).bind(base + '%').all();
  let max = 0;
  (rows.results || []).forEach(r => {
    const tail = String(r.order_id || '').slice(base.length);
    if (/^\d+$/.test(tail)) max = Math.max(max, parseInt(tail, 10));
  });
  return base + pad(max + 1);
}

// Order ID for a shipment that belongs to a website request (29-Oct-2026).
// The request ID is the case ID, so the courier order number is built from it:
//   reverse pickup → R + request ID   (WRN-261027-01 → RWRN-261027-01)
//   send-back      → F + request ID   (→ FWRN-261027-01)
// A second round (reopen, or a cancelled booking redone) adds -2, -3 … .
// from = the reverse order being sent back: RWRN-261027-01-2 → FWRN-261027-01-2,
// so both legs of a round share the same number.
async function nextClaimOrderId(DB, claimId, dir, fromId) {
  const claim = String(claimId || '').trim().toUpperCase();
  if (!/^[A-Z]{2,3}-\d{6}-\d{1,3}$/.test(claim) || /^NV-/.test(claim)) return { error: 'Not a verified request ID: ' + claim };
  const letter = dir === 'forward' ? 'F' : 'R';
  const base = letter + claim;
  const rows = await DB.prepare('SELECT order_id FROM delhivery_orders WHERE delhivery_ok = 1 AND order_id LIKE ?').bind(base + '%').all();
  const used = new Set((rows.results || []).map(r => String(r.order_id || '').toUpperCase()));
  const from = String(fromId || '').trim().toUpperCase();
  if (letter === 'F' && from.startsWith('R' + claim)) {
    const twin = 'F' + from.slice(1);
    if (!used.has(twin)) return { orderId: twin };
  }
  if (!used.has(base)) return { orderId: base };
  let n = 2;
  while (used.has(base + '-' + n)) n++;
  return { orderId: base + '-' + n };
}

// ── DELHIVERY — Forward Order Creation ───────────────────────────────
// Proxies Delhivery's "Package Order Creation/Manifestation" API
// (https://delhivery-express-api-doc.readme.io/reference/order-creation-api).
// This has to live server-side: Delhivery's API sends no CORS headers,
// so a browser calling it directly is refused before the request even
// reaches them — same reason the UC API and Gmail both go through this
// Worker instead of being called from the frontend.
//
// Required Cloudflare secrets/vars (Dashboard → tomahawk-returns →
// Settings → Variables and Secrets), never stored in this repo:
//   DELHIVERY_API_TOKEN       — from Delhivery One → Settings → API Setup
//   DELHIVERY_PICKUP_LOCATION — exact registered pickup location name,
//                                case-sensitive, must match Delhivery's
//                                records exactly or every order is rejected
//   DELHIVERY_SELLER_GST      — seller GST TIN, mandatory on every order
//   DELHIVERY_BASE_URL        — optional override; defaults to production
//                                (https://track.delhivery.com). Set to
//                                https://staging-express.delhivery.com
//                                if a staging token is ever issued.
//
// Units, confirmed against Delhivery's own Weight Mismatch docs
// (help.delhivery.com/docs/weight-dispute — "Mention package weight in
// grams and package dimensions in cm"):
//   weight                  — GRAMS (not kg — the form collects grams
//                              directly from the person, no conversion here)
//   shipment_width/height/length — CENTIMETRES
async function createDelhiveryOrder(env, o) {
  const shipment = {
    name: o.name,
    add: o.add,
    pin: String(o.pin),
    city: o.city || '',
    state: o.state || '',
    country: 'India',
    phone: String(o.phone),
    order: o.order,
    payment_mode: o.payment_mode, // 'Prepaid' or 'COD'
    products_desc: o.products_desc,
    hsn_code: String(o.hsn_code),
    cod_amount: o.payment_mode === 'COD' ? String(o.total_amount) : '0',
    total_amount: String(o.total_amount),
    quantity: String(o.quantity),
    seller_gst_tin: env.DELHIVERY_SELLER_GST || '',
    seller_name: o.seller_name || env.DELHIVERY_PICKUP_LOCATION || '',
    shipment_width: o.width ? String(o.width) : '',
    shipment_height: o.height ? String(o.height) : '',
    shipment_length: o.length ? String(o.length) : '',
    weight: o.weight ? String(o.weight) : '' // grams
  };

  const payload = {
    shipments: [shipment],
    pickup_location: { name: env.DELHIVERY_PICKUP_LOCATION }
  };

  const base = env.DELHIVERY_BASE_URL || 'https://track.delhivery.com';
  const formBody = 'format=json&data=' + encodeURIComponent(JSON.stringify(payload));

  const dResp = await fetch(base + '/api/cmu/create.json', {
    method: 'POST',
    headers: {
      'Authorization': 'Token ' + env.DELHIVERY_API_TOKEN,
      'Content-Type': 'application/x-www-form-urlencoded'
    },
    body: formBody
  });
  const dText = await dResp.text();
  let dJson;
  try { dJson = JSON.parse(dText); } catch (e) { dJson = { raw: dText }; }

  // Delhivery's success shape varies by error type — a rejected order
  // still returns HTTP 200 with success:false or a packages[] entry
  // whose status isn't "Success", so check both rather than trusting
  // the HTTP status code alone.
  const pkg = dJson && Array.isArray(dJson.packages) ? dJson.packages[0] : null;
  const success = !!(dResp.ok && (dJson.success === true || (pkg && pkg.status === 'Success')));
  const waybill = (pkg && pkg.waybill) || '';

  return { success, httpStatus: dResp.status, waybill, payload, response: dJson };
}

// Exchanges the long-lived refresh token for a short-lived access token.
// Called fresh on every check — access tokens expire in ~1hr, and Workers
// don't persist in-memory state between invocations anyway, so there's no
// benefit to caching it here.
// ══════════════════════════════════════════════════════════════════
// CUSTOMER CARE — "New forward order" email to the support team
// ══════════════════════════════════════════════════════════════════
// Sent through the same Gmail account as the watchers (naimuddin@).
// Needs the gmail.send scope on GMAIL_REFRESH_TOKEN (read-only isn't enough).
// TEST MODE: while true, every email goes ONLY to the test address.
// Flip to false to send to the real support recipients.
const CC_ORDER_EMAIL_TEST_MODE = false;   // LIVE since 05-Oct-2026
// Order alert emails (new forward order + customer order cancel) — OFF since
// 20-Nov-2026: support@bullet.co.in fed Zoho Desk, so every alert became a ticket,
// and nobody else needs them by email. Flip to true + fill the list to re-enable.
const CC_ORDER_EMAILS_ON = false;
const CC_ORDER_EMAIL_TO = [];
// Customer Care: non-admin usernames allowed to mark a reverse pickup
// "Received" (admins always can). Keep in sync with CC_RECEIVE_USERS in
// Customer-Care/Dashboard/index.html.
const CC_RECEIVE_USERS = ['faique'];
// Customer Care: usernames whose label download marks a forward order
// "Ready To Dispatch" (rtd_at). Downloads by anyone else (admin viewing a
// label, the new-order email building its attachment) leave the stage alone.
const CC_RTD_USERS = ['faique'];
async function markRtdIfPacker(request, env, waybill) {
  const u = (await resolveSession(request, env.DB)) || {};
  if (!CC_RTD_USERS.includes(String(u.username || '').toLowerCase())) return;
  await env.DB.prepare(
    "UPDATE delhivery_orders SET rtd_at = COALESCE(rtd_at, datetime('now')) WHERE waybill = ? AND delhivery_ok = 1"
  ).bind(waybill).run();
}
const CC_ORDER_EMAIL_TEST_TO = ['naimuddin+test@bullet.co.in'];
// New service request team alert (13-Nov-2026): NOT to support@ — that inbox is
// Zoho Desk's email channel, so every alert became a Zoho ticket. The team
// works these requests in the Customer Care Dashboard instead.
const SR_ALERT_EMAIL_TO = ['faique@bullet.co.in'];

// UTF-8 safe base64 (btoa alone breaks on ₹, Hindi names, etc.)
function utf8ToBase64(str) {
  const bytes = new TextEncoder().encode(str);
  let bin = '';
  for (let i = 0; i < bytes.length; i += 0x8000) {
    bin += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
  }
  return btoa(bin);
}
// MIME wants base64 bodies wrapped at 76 chars per line.
function wrap76(b64) { return String(b64).replace(/\s+/g, '').replace(/(.{76})/g, '$1\r\n'); }

// Send one email (plain text + optional PDF attachment) via Gmail API.
// Send one email (plain text + optional attachments) via Gmail API.
// attachment: { base64, filename, mime? } (single, kept for older callers)
// attachments: [{ base64, filename, mime }]  ·  replyTo: optional address
// Uses the media-upload endpoint so photos/videos up to ~35 MB fit.
async function sendGmailMessage(env, { to, subject, text, attachment, attachments, replyTo }) {
  const boundary = 'tm_' + Date.now().toString(36);
  const files = (attachments || []).concat(attachment && attachment.base64 ? [attachment] : []);
  const lines = [
    'To: ' + to.join(', '),
    ...(replyTo ? ['Reply-To: ' + replyTo] : []),
    'Subject: =?UTF-8?B?' + utf8ToBase64(subject) + '?=',
    'MIME-Version: 1.0',
    'Content-Type: multipart/mixed; boundary="' + boundary + '"',
    '',
    '--' + boundary,
    'Content-Type: text/plain; charset="UTF-8"',
    'Content-Transfer-Encoding: base64',
    '',
    wrap76(utf8ToBase64(text))
  ];
  files.forEach(f => {
    if (!f || !f.base64) return;
    const fname = String(f.filename || 'file').replace(/[^A-Za-z0-9._-]/g, '_');
    const mime = /^[a-z]+\/[a-z0-9.+-]+$/i.test(f.mime || '') ? f.mime : 'application/pdf';
    lines.push(
      '--' + boundary,
      'Content-Type: ' + mime + '; name="' + fname + '"',
      'Content-Disposition: attachment; filename="' + fname + '"',
      'Content-Transfer-Encoding: base64',
      '',
      wrap76(f.base64)
    );
  });
  lines.push('--' + boundary + '--', '');

  const accessToken = await getGmailAccessToken(env);
  const res = await fetch('https://gmail.googleapis.com/upload/gmail/v1/users/me/messages/send?uploadType=media', {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + accessToken, 'Content-Type': 'message/rfc822' },
    body: lines.join('\r\n')
  });
  if (!res.ok) {
    const t = await res.text().catch(() => '');
    if (res.status === 403 && /scope/i.test(t)) {
      throw new Error('Gmail send permission missing — GMAIL_REFRESH_TOKEN needs the gmail.send scope');
    }
    throw new Error('Gmail send failed: ' + res.status + ' ' + t.slice(0, 200));
  }
  return res.json();
}

async function sendForwardOrderEmail(env, row, pdfBase64, filename) {
  if (!CC_ORDER_EMAILS_ON) return { to: [], attached: false, skipped: true };
  let sh = {};
  try { sh = (JSON.parse(row.payload_json || '{}').shipments || [])[0] || {}; } catch (e) { /* keep empty */ }
  const courier = row.courier || 'Delhivery';
  const to = CC_ORDER_EMAIL_TEST_MODE ? CC_ORDER_EMAIL_TEST_TO : CC_ORDER_EMAIL_TO;
  const subject = (CC_ORDER_EMAIL_TEST_MODE ? '[TEST] ' : '') +
    `New Forward Order: ${row.order_id} · ${sh.name || '-'} · ${courier} ${row.waybill || ''}`.trim();
  const v = x => (x === undefined || x === null || x === '') ? '-' : String(x);
  const address = [sh.add, sh.city, sh.state, sh.pin].filter(Boolean).join(', ');
  const text = [
    'A new forward order has been created in Create Pickup.',
    '',
    'Order ID   : ' + v(row.order_id),
    'Type       : ' + v(row.job_type),
    'Courier    : ' + courier,
    'Waybill    : ' + v(row.waybill),
    '',
    'Customer   : ' + v(sh.name),
    'Phone      : ' + v(sh.phone),
    'Address    : ' + v(address),
    '',
    'Product    : ' + v(sh.products_desc),
    'Quantity   : ' + v(sh.quantity),
    'Value (Rs) : ' + v(sh.total_amount),
    'Remark     : ' + v(row.remark),
    '',
    'Created by : ' + v(row.created_by) + ' (' + v(row.created_at) + ' UTC)',
    '',
    pdfBase64 ? 'The shipping label is attached.' : 'Label could not be attached — download it from Create Pickup → Recent orders.',
    '',
    'https://naimuddin74667.github.io/Tomahawk/Customer-Care/Create-Pickup/'
  ].join('\n');
  await sendGmailMessage(env, {
    to, subject, text,
    attachment: pdfBase64 ? { base64: pdfBase64, filename: filename || `${row.order_id}_${row.waybill}.pdf` } : null
  });
  return { to, attached: !!pdfBase64 };
}

// ══════════════════════════════════════════════════════════════════
// WARRANTY CHECK — public order lookup (6-month warranty from order date)
// ══════════════════════════════════════════════════════════════════
const WARRANTY_MONTHS = 6;
const WARRANTY_LOOKUPS_PER_HOUR = 20;

function supabaseHeaders(env) {
  return {
    'Content-Type': 'application/json',
    'apikey': env.SUPABASE_SECRET_KEY,
    'Authorization': 'Bearer ' + env.SUPABASE_SECRET_KEY
  };
}

// ── Customer Care: customer's own order ID ────────────────────────
// Upper-cased, spaces and '#' removed (Shopify "#1234" → "1234").
function cleanMarketOrderId(v) {
  return String(v || '').toUpperCase().replace(/[\s#]/g, '').slice(0, 40);
}
async function saveMarketOrderId(DB, caseOrderId, marketId) {
  const mid = cleanMarketOrderId(marketId);
  if (mid) await DB.prepare('UPDATE delhivery_orders SET market_order_id = ? WHERE order_id = ?').bind(mid, caseOrderId).run();
}
// Supabase cc_order_lookup(): platform, order date, warranty end, price
// (when the mirror has it), items and every UC sale order for the ID
// (original + replacements). Non-personal fields only.
async function ccOrderLookup(env, marketId) {
  if (!env.SUPABASE_URL || !env.SUPABASE_SECRET_KEY) throw new Error('Supabase not configured');
  const resp = await fetch(env.SUPABASE_URL.replace(/\/$/, '') + '/rest/v1/rpc/cc_order_lookup', {
    method: 'POST', headers: supabaseHeaders(env), body: JSON.stringify({ p_order_id: marketId })
  });
  if (!resp.ok) throw new Error('Supabase ' + resp.status);
  return await resp.json();
}

// Shopify Labels lookup — reads 4 mirror tables for a batch of Shopify
// order IDs (digits only, so they are safe to put straight into the URL).
// Returns { '<order id>': { name, packages:[…], shopify_items:[…] } }.
async function shopifyLabelLookup(env, ids) {
  const base = env.SUPABASE_URL.replace(/\/$/, '') + '/rest/v1/';
  async function get(path) {
    const r = await fetch(base + path, { headers: supabaseHeaders(env) });
    if (!r.ok) throw new Error('Supabase ' + path.split('?')[0] + ' failed: ' + r.status);
    return r.json();
  }
  const out = {};
  const ensure = id => (out[id] = out[id] || { name: null, packages: [], shopify_items: [] });

  for (let i = 0; i < ids.length; i += 150) {          // keep each URL short
    const inList = 'in.(' + ids.slice(i, i + 150).join(',') + ')';
    const [shopOrders, ucOrders, packages, shopItems] = await Promise.all([
      get('shopify_orders?select=order_id,name&order_id=' + inList),
      get('uc_orders?select=code,display_order_code&code=' + inList),
      get('uc_shipping_packages?select=code,sale_order_code,status,invoice_code,awb:raw->>trackingNumber,items:raw->items&sale_order_code=' + inList),
      get('shopify_order_items?select=order_id,sku,title,quantity,current_quantity&order_id=' + inList)
    ]);
    // Order name: Shopify's own "#2879" first, UC's display code as fallback
    (ucOrders || []).forEach(o => { if (o.display_order_code) ensure(String(o.code)).name = '#' + String(o.display_order_code).replace(/^#/, ''); });
    (shopOrders || []).forEach(o => { if (o.name) ensure(String(o.order_id)).name = String(o.name); });
    (packages || []).forEach(p => {
      ensure(String(p.sale_order_code)).packages.push({
        code: p.code, status: p.status, invoice: p.invoice_code || null, awb: p.awb || null,
        items: Object.values(p.items || {}).map(it => ({ sku: it.itemSku, name: it.itemName, qty: Number(it.quantity) || 0 }))
      });
    });
    // Shopify SKU → UC SKU from UC's Shopify channel listings. UC links every
    // spare part to RECO-DUMMY, so this is how the label knows a line is a spare.
    const ucSkuOf = await shopifyToUcSkus(get, (shopItems || []).map(it => it.sku));
    (shopItems || []).forEach(it => {
      const qty = it.current_quantity == null ? Number(it.quantity) : Number(it.current_quantity);
      if (qty > 0) ensure(String(it.order_id)).shopify_items.push({
        sku: it.sku || null, title: it.title || null, qty, uc_sku: (it.sku && ucSkuOf[it.sku]) || null
      });
    });
  }
  return out;
}

// Seller SKUs can hold spaces, commas and brackets, so each is double-quoted
// inside PostgREST's in.(…) list and the list is URL-encoded.
async function shopifyToUcSkus(get, skus) {
  const list = [...new Set(skus.filter(Boolean).map(String))];
  const map = {};
  for (let i = 0; i < list.length; i += 60) {
    const quoted = list.slice(i, i + 60).map(s => '"' + s.replace(/\\/g, '\\\\').replace(/"/g, '\\"') + '"').join(',');
    const rows = await get('uc_channel_listings?select=seller_sku,uniware_sku&channel_name=eq.SHOPIFY&seller_sku=in.(' + encodeURIComponent(quoted) + ')');
    (rows || []).forEach(r => { if (r.seller_sku && r.uniware_sku) map[r.seller_sku] = r.uniware_sku; });
  }
  return map;
}

// Simple per-IP hourly counter in D1 (old buckets cleaned as we go).
async function warrantyRateOk(DB, ip, cap) {
  await DB.prepare(`CREATE TABLE IF NOT EXISTS warranty_rate (
    ip TEXT, bucket TEXT, n INTEGER DEFAULT 0, PRIMARY KEY (ip, bucket)
  )`).run();
  const bucket = new Date().toISOString().slice(0, 13); // YYYY-MM-DDTHH
  const row = await DB.prepare(`
    INSERT INTO warranty_rate (ip, bucket, n) VALUES (?, ?, 1)
    ON CONFLICT(ip, bucket) DO UPDATE SET n = n + 1
    RETURNING n
  `).bind(ip, bucket).first();
  if (Math.random() < 0.05) await DB.prepare('DELETE FROM warranty_rate WHERE bucket < ?').bind(bucket).run();
  return !row || row.n <= (cap || WARRANTY_LOOKUPS_PER_HOUR);
}

// Calls the Supabase SQL function warranty_lookup() (non-personal fields
// only) and adds the warranty dates. Dates are IST calendar dates.
// ── Order ID clean-up (28-Oct-2026) ──
// Customers type the same order many ways. Bring each one to the format our
// order data uses, so lookups and the "one open request per order" check match.
// Mirrors normalize_order_id() in Supabase (used by warranty_lookup).
//   Amazon   40602755897275515 / 406 0275589 7275515 → 406-0275589-7275515
//   Flipkart od 3387…100 / 338753962859543100        → OD338753962859543100
//   Shopify  #2844 / 2844                            → 2844
//   anything else (Moglix 6353986-0, FOC-…)          → uppercased, spaces/# removed
function normOrderId(raw) {
  const v = String(raw == null ? '' : raw).toUpperCase().replace(/[\s#]/g, '');
  const digits = v.replace(/[^0-9A-Z]/g, '');
  if (/^\d{17}$/.test(digits) && /^\d{3}[-.]?\d{7}[-.]?\d{7}$/.test(v))
    return digits.slice(0, 3) + '-' + digits.slice(3, 10) + '-' + digits.slice(10);
  if (/^(OD)?\d{18}$/.test(digits)) return 'OD' + digits.replace(/^OD/, '');
  return v;
}

// ── Order ID format check (28-Oct-2026) ──
// Runs after normOrderId(). Only three fixed formats:
//   Amazon 17 digits / 3-7-7 · Flipkart OD + 18 digits (or the 18 digits) · Website 4 digits (or #)
// An ID in one of these formats sets the platform automatically. If the customer
// picked Amazon / Flipkart / Website and the ID doesn't match, they see the hint.
// Everything else (Moglix, quick commerce, shop bills…) goes in as "Other" → NV-
// for the team to verify. Same rules for the website form are in the email to SK.
const ORDER_ID_RULES = {
  'Amazon':            { re: /^\d{3}-\d{7}-\d{7}$/, hint: 'Amazon order IDs look like 406-0275589-7275515 (17 digits). Find it in the Amazon app: Your Orders → tap the order → Order details.' },
  'Flipkart':          { re: /^OD\d{18}$/,          hint: 'Flipkart order IDs start with OD followed by 18 digits, e.g. OD338715477875056100. Find it in the Flipkart app: My Orders → tap the order → Order details.' },
  'Website (Shopify)': { re: /^\d{4}$/,              hint: 'Website order numbers look like 2844 (or #2844). Find it in your order confirmation email from tomahawk.tools.' }
};
function checkOrderId(platform, orderId) {
  const id = normOrderId(orderId);
  for (const p of Object.keys(ORDER_ID_RULES)) {           // fixed format → that platform
    if (ORDER_ID_RULES[p].re.test(id)) return { ok: true, order_id: id, platform: p };
  }
  if (ORDER_ID_RULES[platform]) return { ok: false, hint: ORDER_ID_RULES[platform].hint };
  if (id.length < 3) return { ok: false, hint: 'Please enter your order or bill number.' };
  return { ok: true, order_id: id, platform: 'Other' };      // → lands as NV-
}

async function warrantyLookup(env, orderId) {
  if (!env.SUPABASE_URL || !env.SUPABASE_SECRET_KEY) throw new Error('Supabase not configured');
  const resp = await fetch(env.SUPABASE_URL.replace(/\/$/, '') + '/rest/v1/rpc/warranty_lookup', {
    method: 'POST', headers: supabaseHeaders(env), body: JSON.stringify({ p_order_id: normOrderId(orderId) })
  });
  if (!resp.ok) throw new Error('Supabase ' + resp.status);
  const r = await resp.json();
  if (!r || !r.found) return { found: false };

  const [y, m, d] = r.order_date.split('-').map(Number);
  const until = new Date(Date.UTC(y, m - 1 + WARRANTY_MONTHS, d));
  const todayIst = new Date(Date.now() + 5.5 * 3600 * 1000);
  const today = new Date(Date.UTC(todayIst.getUTCFullYear(), todayIst.getUTCMonth(), todayIst.getUTCDate()));
  const daysLeft = Math.round((until - today) / 86400000);
  const cancelled = /cancel/i.test(r.status || '');
  return {
    found: true,
    platform: r.platform,
    order_date: r.order_date,
    warranty_until: until.toISOString().slice(0, 10),
    under_warranty: !cancelled && daysLeft >= 0,
    days_left: daysLeft,
    cancelled,
    items: (r.items || []).map(it => ({
      sku: it.sku, qty: it.qty,
      name: it.name && it.name !== it.sku ? it.name : null
    }))
  };
}

// ── Warranty claims ───────────────────────────────────────────────
const CLAIM_ISSUES = ['Not starting / not working', 'Battery / charging problem', 'Overheating / burning smell',
  'Broken / damaged part', 'Noise / vibration', 'Missing part / accessory', 'Other'];
const CLAIM_PLATFORMS = ['Amazon', 'Flipkart', 'Website (Shopify)', 'Moglix', 'Other'];
const CLAIM_MAX_BYTES = 24 * 1024 * 1024;   // all files together (base64 size)

// ══════════════════════════════════════════════════════════════════
// SERVICE REQUESTS — the website form (tomahawk.tools/pages/service-request)
// lands in warranty_claims; the care team reviews and acts on it from the
// Customer Care Dashboard ("New requests"), and the customer follows it on
// tomahawk.tools/pages/track-request. Every step the customer should know
// about is emailed to them (SK 13-Oct-2026).
//
//   status: new → waiting_customer | tip_sent | quote_sent → approved
//           (pickup booked, case_id = the reverse RPR/RPL case) → closed
//           not_covered and closed are final.
//   events_json: [{at, by, kind, note}] — the request's own history.
//   Photos / video: Supabase Storage bucket SR_BUCKET, <claim_id>/<n>_<name>.
// ══════════════════════════════════════════════════════════════════
const SR_BUCKET = 'service-requests';
// Customer emails from the request flow (team actions + courier milestones).
// OFF for the first go-live (15-Oct-2026): requests only show up in the
// Customer Care Dashboard. Flip to true once the emails + tracking page are signed off.
const SR_CUSTOMER_EMAILS = false;
const SR_TRACK_URL = 'https://tomahawk.tools/pages/track-request';
const SR_HELP_WHATSAPP = '+91 89289 49415';   // customer help line in no-reply emails
const SR_FINAL = ['closed', 'not_covered'];
const SR_KINDS = {
  //  kind          new status          email subject (null = no email)
  ask_info:    { status: 'waiting_customer', subject: 'We need a little more from you' },
  tip:         { status: 'tip_sent',          subject: 'A quick fix to try' },
  quote:       { status: 'quote_sent',        subject: 'Repair cost for your approval' },
  not_covered: { status: 'not_covered',       subject: 'About your service request' },
  approve:     { status: 'approved',          subject: 'Pickup booked' },
  resolve:     { status: 'closed',            subject: 'Your request is resolved' },
  reopen:      { status: 'new',               subject: null },
  note:        { status: null,                subject: null }   // internal note only
};

// Speed-up (23-Nov-2026): this used to run CREATE TABLE + ~38 ALTER TABLE calls
// (one D1 round trip each) on EVERY request — the main cause of slow popups /
// attachments. Now: once per Worker instance, read the existing columns with one
// PRAGMA and only ALTER the ones that are missing. Retries next call if it fails.
let srColsReady = null;
// Resolution remark table (02-Dec-2026) — see ccResolutionGet / ccResolutionSave.
let resolutionReady = null;
function ensureResolutionTable(DB) {
  if (!resolutionReady) resolutionReady = DB.prepare("CREATE TABLE IF NOT EXISTS cc_resolution (case_key TEXT PRIMARY KEY, remark TEXT NOT NULL, by_user TEXT, updated_at TEXT DEFAULT (datetime('now')))").run()
    .catch(function (e) { resolutionReady = null; throw e; });
  return resolutionReady;
}
function ensureServiceRequestCols(DB) {
  if (!srColsReady) srColsReady = ensureServiceRequestColsOnce(DB).catch(function (e) { srColsReady = null; throw e; });
  return srColsReady;
}
async function ensureServiceRequestColsOnce(DB) {
  await ensureWarrantyClaimsTable(DB);
  const have = new Set((((await DB.prepare('PRAGMA table_info(warranty_claims)').all()) || {}).results || []).map(function (c) { return String(c.name).toLowerCase(); }));
  for (const col of ['case_id TEXT', 'events_json TEXT', 'updated_at TEXT', 'files_json TEXT',
                     // Repeat claim (14-Nov-2026): same order came back after we delivered it.
                     // repeat_of = earlier request / case ID · repeat_kind = 'priority' (≤30 days,
                     // high priority, covered) | 'used' (>30 days, warranty already used → SRN)
                     'repeat_of TEXT', 'repeat_kind TEXT', 'repeat_delivered_at TEXT',
                     'm_picked_at TEXT', 'm_received_at TEXT', 'm_sent_at TEXT', 'm_delivered_at TEXT',
                     'prev_claim_id TEXT',
                     // Product the team confirmed while verifying an NV- request (29-Oct-2026):
                     // confirmed_sku = a UC SKU, or confirmed_product = free text ("Other").
                     'confirmed_sku TEXT', 'confirmed_product TEXT',
                     // Invoice re-upload link (29-Oct-2026): SHA-256 of the single-use token + expiry
                     'inv_token_hash TEXT', 'inv_token_expires TEXT', 'inv_request_note TEXT',
                     'med_token_hash TEXT', 'med_token_expires TEXT', 'med_request_note TEXT', 'med_prev_status TEXT',
                     'close_reason TEXT', 'closed_at TEXT',
                     'fb_token_hash TEXT', 'fb_token_expires TEXT', 'fb_rating INTEGER', 'fb_comment TEXT', 'fb_recommend INTEGER', 'fb_at TEXT',
                     // Delivery issue requests (17-Nov-2026): request_type 'DRN' (or 'WRN_FROM_DRN' once converted),
                     // line_id = Shopify line item, issue_detail = what's missing / received / damaged, delivered_at = parcel delivered
                     'request_type TEXT', 'line_id TEXT', 'issue_detail TEXT', 'delivered_at TEXT',
                     // 1 = closed without pickup → free warranty claim not used (23-Nov-2026)
                     'claim_not_used INTEGER']) {
    if (have.has(col.split(' ')[0].toLowerCase())) continue;
    try { await DB.prepare('ALTER TABLE warranty_claims ADD COLUMN ' + col).run(); } catch (e) { /* exists */ }
  }
}

function srEvents(row) { try { return JSON.parse(row.events_json || '[]'); } catch (e) { return []; } }

async function srAddEvent(DB, claimId, ev, sets) {
  const row = await DB.prepare('SELECT events_json FROM warranty_claims WHERE claim_id = ?').bind(claimId).first();
  const evs = srEvents(row || {});
  evs.push({ at: new Date().toISOString(), ...ev });
  const cols = Object.keys(sets || {});
  await DB.prepare('UPDATE warranty_claims SET events_json = ?, updated_at = datetime(\'now\')' +
    cols.map(c => ', ' + c + ' = ?').join('') + ' WHERE claim_id = ?')
    .bind(JSON.stringify(evs), ...cols.map(c => sets[c]), claimId).run();
}

// ── Supabase Storage (photos + video of each request) ──
function sbStorageHeaders(env, extra) {
  return { apikey: env.SUPABASE_SECRET_KEY, Authorization: 'Bearer ' + env.SUPABASE_SECRET_KEY, ...(extra || {}) };
}
function sbBase(env) { return env.SUPABASE_URL.replace(/\/$/, '') + '/storage/v1'; }

// opts.prefix keeps later uploads (e.g. a re-uploaded invoice) from overwriting
// the first ones; opts.kind tags them (shown on the dashboard).
// base64 → bytes with a plain loop. Uint8Array.from(str, fn) calls a function per
// byte and ran out of CPU on a video (DRN-261118-02, 18-Nov-2026), killing the request.
function b64ToBytes(b64) {
  const s = atob(b64), out = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i);
  return out;
}

async function srUploadFiles(env, claimId, files, opts) {
  if (!env.SUPABASE_URL || !env.SUPABASE_SECRET_KEY || !files.length) return [];
  opts = opts || {};
  const saved = [];
  for (let i = 0; i < files.length; i++) {
    const f = files[i];
    const safe = String(f.filename || 'file').replace(/[^A-Za-z0-9._-]/g, '_').slice(-60);
    const path = claimId + '/' + (opts.prefix || '') + (i + 1) + '_' + safe;
    const bin = b64ToBytes(f.base64);
    const put = () => fetch(sbBase(env) + '/object/' + SR_BUCKET + '/' + path, {
      method: 'POST', body: bin,
      headers: sbStorageHeaders(env, { 'Content-Type': f.mime || 'application/octet-stream', 'x-upsert': 'true' })
    });
    let r = await put();
    if (r.status === 400 || r.status === 404) {
      // first ever upload: create the (private) bucket, then retry once
      const t = await r.text();
      if (/bucket/i.test(t)) {
        await fetch(sbBase(env) + '/bucket', {
          method: 'POST', headers: sbStorageHeaders(env, { 'Content-Type': 'application/json' }),
          body: JSON.stringify({ id: SR_BUCKET, name: SR_BUCKET, public: false })
        });
        r = await put();
      }
    }
    if (r.ok) saved.push(opts.kind ? { path, mime: f.mime, name: f.filename, kind: opts.kind, at: new Date().toISOString() } : { path, mime: f.mime, name: f.filename });
    else console.error('service request file upload failed', r.status, path);
  }
  return saved;
}

async function srSignedFiles(env, row) {
  let files = [];
  try { files = JSON.parse(row.files_json || '[]'); } catch (e) { files = []; }
  if (!files.length || !env.SUPABASE_URL) return [];
  const r = await fetch(sbBase(env) + '/object/sign/' + SR_BUCKET, {
    method: 'POST', headers: sbStorageHeaders(env, { 'Content-Type': 'application/json' }),
    body: JSON.stringify({ expiresIn: 3600, paths: files.map(f => f.path) })
  });
  if (!r.ok) return files.map(f => ({ ...f, url: null }));
  const signed = await r.json();
  const byPath = {};
  (signed || []).forEach(s => { if (s && s.signedURL) byPath[s.path] = sbBase(env) + s.signedURL; });
  return files.map(f => ({ ...f, url: byPath[f.path] || null }));
}

// ── Customer emails ──
function srFirstName(row) { return String(row.name || '').trim().split(/\s+/)[0] || 'there'; }

async function srEmailCustomer(env, row, subject, bodyLines) {
  if (!SR_CUSTOMER_EMAILS || !row.email) return false;
  const text = [
    'Hi ' + srFirstName(row) + ',', '',
    ...bodyLines, '',
    'Request ID : ' + row.claim_id,
    'Product    : ' + (row.product || '-'), '',
    'Follow your request any time: ' + SR_TRACK_URL + '?id=' + encodeURIComponent(row.claim_id), '',
    '—', "This is an automated email, please don't reply. Need help? WhatsApp us at " + SR_HELP_WHATSAPP + '.', '',
    'Team TOMAHAWK® Tools', 'Industrial Tools & Hardware'
  ].join('\n');
  try {
    // no-reply@tomahawk.tools via Resend only (20-Nov-2026) — never from a Gmail mailbox
    await sendNoReplyEmail(env, { to: row.email, subject: subject + ' · ' + row.claim_id, text });
    return true;
  } catch (e) { console.error('service request email failed', row.claim_id, e.message); return false; }
}

const SR_DEFAULT_TEXT = {
  ask_info: 'To check your product, we need a little more from you. Please send it to us on WhatsApp at ' + SR_HELP_WHATSAPP + '.',
  tip: 'Many problems can be fixed in a minute. Please try this:',
  quote: 'Your product is outside the 6-month warranty, so the repair is chargeable. Nothing is done without your OK. Please confirm on WhatsApp at ' + SR_HELP_WHATSAPP + ' to go ahead.',
  not_covered: 'We have checked your request. Unfortunately this is not covered by the warranty.',
  approve: 'Good news: we have booked a pickup from your address. Please keep the product packed with its accessories. ' +
           'So you know what to expect: a few days for the courier to bring it to us, 5 to 7 working days for the repair, ' +
           'and a few days to reach you again, roughly two weeks in all. We will email you at each step.',
  resolve: 'Your service request is now resolved. Thank you for your patience.'
};

const SR_FOC_TEXT = 'Good news: we are sending you the part free of cost under warranty, so you do not need to send the product back. ' +
  'It should reach you in a few days. We will email you the tracking details.';

const SR_REBOOK_TEXT = 'We have booked a new pickup from your address, as the courier could not collect the product last time. ' +
  'Please keep the product packed with its accessories and keep your phone reachable so the courier can contact you.';

// ── Pickup cancelled by the courier (25-Nov-2026) ──
// A reverse pickup the courier cancelled / lost / returned before it reached us.
const SR_DEAD_PICKUP_STAGES = ['Cancelled', 'RTO', 'RTO Delivered', 'Lost'];
function srPickupDead(o) {
  return !!o && !o.received_at && (!o.delhivery_ok || !!o.cancelled_at || SR_DEAD_PICKUP_STAGES.includes(o.track_stage));
}
// The courier's reason, from the last scan + failed-attempt info kept in scan_info.
function srPickupCancelReason(o) {
  let si = {};
  try { si = JSON.parse(o.scan_info || '{}') || {}; } catch (e) { si = {}; }
  const parts = [];
  if (si.last && si.last.d) parts.push(si.last.d);
  if (si.undel && si.undel.d) parts.push(si.undel.d + (si.undel.n > 1 ? ' (' + si.undel.n + ' failed attempts)' : ''));
  if (!parts.length && o.track_status) parts.push(o.track_status);
  return { text: parts.join(' · ') || 'no reason given by the courier', at: si.last && si.last.t ? new Date(si.last.t).toISOString() : null };
}
// Adds "Pickup cancelled by courier" (with the reason) to the request history, once per pickup.
async function srLogPickupCancel(DB, claimId, o) {
  if (!claimId || !o || o.cancelled_at) return false;   // cancelled by our team → not the courier
  const row = await DB.prepare('SELECT events_json FROM warranty_claims WHERE claim_id = ?').bind(claimId).first();
  if (!row) return false;
  if (srEvents(row).some(e => e.kind === 'pickup_cancelled' && e.case_id === o.order_id)) return false;
  const what = !o.delhivery_ok ? 'failed to book' : o.track_stage === 'Lost' ? 'lost' : /^RTO/.test(o.track_stage || '') ? 'returned (RTO)' : 'cancelled';
  const r = srPickupCancelReason(o);
  const ev = { by: 'system', kind: 'pickup_cancelled', case_id: o.order_id,
    note: 'Pickup ' + o.order_id + ' ' + what + ' by ' + (o.courier || 'the courier') + ' — ' + r.text };
  if (r.at) ev.at = r.at;
  await srAddEvent(DB, claimId, ev);
  return true;
}
// Cron (*/15): log every courier-cancelled pickup of a website request in its history.
async function srPickupCancelSweep(env) {
  const rows = (await env.DB.prepare(`SELECT order_id, claim_id, courier, track_stage, track_status, scan_info, received_at, delhivery_ok, cancelled_at
    FROM delhivery_orders WHERE direction = 'reverse' AND claim_id IS NOT NULL AND received_at IS NULL AND cancelled_at IS NULL
      AND delhivery_ok = 1 AND track_stage IN ('Cancelled', 'RTO', 'RTO Delivered', 'Lost') AND created_at > datetime('now', '-60 days') LIMIT 50`).all()).results || [];
  let n = 0;
  for (const o of rows) if (await srLogPickupCancel(env.DB, o.claim_id, o)) n++;
  return n;
}

// ── Team actions ──
async function srAction(env, user, b) {
  await ensureServiceRequestCols(env.DB);
  const claimId = String(b.claim_id || '').trim();
  const kind = String(b.kind || '');
  const k = SR_KINDS[kind];
  if (!claimId || !k) return { ok: false, error: 'claim_id and a valid kind are required' };
  const row = await env.DB.prepare('SELECT * FROM warranty_claims WHERE claim_id = ? OR prev_claim_id = ?').bind(claimId, claimId).first();
  if (!row) return { ok: false, error: 'No such request' };
  if (kind === 'approve' && /^NV-/.test(row.claim_id)) return { ok: false, error: 'Verify the order first (Verify order tab)' };
  let rebookOf = null;   // set when this approve re-books a courier-cancelled pickup
  const msg = String(b.message || '').trim().slice(0, 1500);
  if (kind === 'note' && !msg) return { ok: false, error: 'Write the note first' };
  if (['ask_info', 'tip', 'quote', 'not_covered'].includes(kind) && !msg)
    return { ok: false, error: 'Write the message to the customer first' };
  const sets = {};
  if (k.status) sets.status = k.status;
  if (kind === 'approve') {
    const caseId = String(b.case_id || '').trim();
    if (!caseId) return { ok: false, error: 'Book the pickup first (case_id missing)' };
    // Never link a second pickup — e.g. Shikhar's Care Desk already booked one.
    if (row.case_id && row.case_id !== caseId) {
      // Re-book (25-Nov-2026): allowed only once the courier has cancelled / lost /
      // returned the current pickup and nothing reached us.
      if (b.rebook !== true)
        return { ok: false, error: 'This request already has a pickup booked (' + row.case_id + '). Cancel the extra booking.' };
      const old = await env.DB.prepare('SELECT order_id, claim_id, courier, track_stage, track_status, scan_info, received_at, delhivery_ok, cancelled_at FROM delhivery_orders WHERE order_id = ? ORDER BY id DESC LIMIT 1').bind(row.case_id).first();
      if (old && !srPickupDead(old))
        return { ok: false, error: 'Pickup ' + row.case_id + ' is still live — it can be re-booked only after the courier cancels it.' };
      if (old) await srLogPickupCancel(env.DB, row.claim_id, old);
      rebookOf = row.case_id;
    }
    sets.case_id = caseId;
  }
  let emailed = false;
  if (k.subject && !(kind === 'approve' && b.self_ship === true)) {
    // Send FOC part (07-Nov-2026): approve with a free part instead of a pickup
    const focApprove = kind === 'approve' && b.foc === true;
    const lines = [focApprove ? SR_FOC_TEXT : rebookOf ? SR_REBOOK_TEXT : SR_DEFAULT_TEXT[kind]];
    if (msg && kind !== 'approve' && kind !== 'resolve') lines.push('', msg);
    if (msg && (kind === 'approve' || kind === 'resolve')) lines.push('', msg);
    emailed = await srEmailCustomer(env, row, focApprove ? 'Free part on its way' : rebookOf ? 'Pickup booked again' : k.subject, lines);
  }
  await srAddEvent(env.DB, row.claim_id, { by: (user && user.username) || 'unknown', kind: rebookOf ? 'rebooked' : kind,
    note: rebookOf ? 'New pickup ' + sets.case_id + ' replaces cancelled ' + rebookOf + (msg ? ' — ' + msg : '') : (msg || null),
    case_id: sets.case_id || null, emailed }, sets);
  // Re-booked pickup points back at the cancelled one.
  if (rebookOf) await env.DB.prepare('UPDATE delhivery_orders SET prev_order_id = ? WHERE order_id = ?').bind(rebookOf, sets.case_id).run();
  // The booked pickup now carries the request ID → Dashboard shows it as the case ID.
  if (sets.case_id) { await ensureDelhiveryTable(env.DB); await setOrderClaimId(env.DB, sets.case_id, row.claim_id); }
  return { ok: true, emailed };
}

// ══ INVOICE RE-UPLOAD (29-Oct-2026) ═══════════════════════════════
// NV- requests bought outside Amazon / Flipkart / Website can only be
// verified from the invoice. When it's wrong or unreadable, the team clicks
// "Ask for invoice again": a single-use link (7 days) goes to the customer
// by email, and the team can copy it for WhatsApp. The customer uploads up
// to 3 photos / PDFs on Customer-Care/Upload-Invoice/; the request goes back
// to To review and the files show on it tagged "Invoice". Only the token's
// SHA-256 is stored.
// Live page on the website (SK, 30-Oct-2026). Backup copy: naimuddin74667.github.io/Tomahawk/Customer-Care/Upload-Invoice/
const CC_UPLOAD_INVOICE_URL = 'https://tomahawk.tools/pages/upload-invoice';
const INVOICE_LINK_PLATFORMS_SKIP = ['Amazon', 'Flipkart', 'Website (Shopify)'];   // these verify by order ID
const INV_MAX_FILES = 3, INV_MAX_B64 = 14 * 1024 * 1024;   // ~10 MB per file

async function srInvoiceRequest(env, user, b) {
  await ensureServiceRequestCols(env.DB);
  const id = String(b.claim_id || '').trim();
  const row = await env.DB.prepare('SELECT * FROM warranty_claims WHERE claim_id = ?').bind(id).first();
  if (!row) return { ok: false, error: 'No such request' };
  if (!/^NV-/.test(row.claim_id)) return { ok: false, error: 'Only NV- requests (order not verified) use this' };
  if (['closed', 'not_covered'].includes(row.status)) return { ok: false, error: 'This request is closed' };
  const platform = String(b.platform || row.platform || '');
  if (INVOICE_LINK_PLATFORMS_SKIP.includes(platform)) return { ok: false, error: 'Amazon / Flipkart / Website orders are verified by order ID' };
  const note = String(b.message || '').replace(/\s+\n/g, '\n').trim().slice(0, 600);
  if (!note) return { ok: false, error: 'Write what is wrong with the invoice first' };

  const token = randomToken();
  const link = CC_UPLOAD_INVOICE_URL + '?t=' + token;
  await env.DB.prepare("UPDATE warranty_claims SET inv_token_hash = ?, inv_token_expires = datetime('now', '+7 days'), inv_request_note = ? WHERE claim_id = ?")
    .bind(await sha256Hex(token), note, row.claim_id).run();
  let emailed = false, how = '';
  if (row.email) {
    try { how = await srSendInvoiceLinkEmail(env, row, note, link); emailed = !!how; }
    catch (e) { console.error('invoice link email failed:', e.message); }
  }
  // WhatsApp (template invoice_reupload) — best effort, never blocks the link
  let wa = { sent: false };
  try { wa = await srSendWhatsAppInvoice(env, row, token); } catch (e) { wa = { sent: false, error: e.message }; }
  const sentVia = [emailed && 'email', wa.sent && 'WhatsApp'].filter(Boolean);
  await srAddEvent(env.DB, row.claim_id, { by: (user && user.username) || 'unknown', kind: 'invoice_request', emailed,
    note: note + ' · link sent by ' + (sentVia.length ? sentVia.join(' + ') : 'nothing yet — copy the link') +
      (wa.sent ? '' : ' (WhatsApp: ' + (wa.skipped || wa.error || 'not sent') + ')') },
    { status: 'waiting_customer' });
  return { ok: true, link, emailed, whatsapp: wa.sent, whatsapp_note: wa.sent ? '' : (wa.skipped || wa.error || '') };
}

// ── Customer feedback (04-Nov-2026) ──
// One feedback link per request: …/pages/feedback?t=<token> (SK's page), sent
// in request_delivered (dynamic button, ${Contacts.Feedback Token}) and
// request_closed (dynamic button, ${Contacts.Feedback Token}). Valid 30 days; a new send
// makes a new token. One answer per request; it shows in the request History.
const CC_FEEDBACK_URL = 'https://tomahawk.tools/pages/feedback';
async function srFeedbackToken(env, row) {
  await ensureServiceRequestCols(env.DB);
  const token = randomToken();
  await env.DB.prepare("UPDATE warranty_claims SET fb_token_hash = ?, fb_token_expires = datetime('now', '+30 days') WHERE claim_id = ?")
    .bind(await sha256Hex(token), row.claim_id).run();
  return token;
}
async function srFeedbackRowForToken(DB, token) {
  await ensureServiceRequestCols(DB);
  if (!token || token.length < 20) return { error: 'This link is not valid.' };
  const row = await DB.prepare('SELECT * FROM warranty_claims WHERE fb_token_hash = ? LIMIT 1').bind(await sha256Hex(token)).first();
  if (!row) return { error: 'This link is not valid.' };
  if (!row.fb_token_expires || new Date(String(row.fb_token_expires).replace(' ', 'T') + 'Z') < new Date())
    return { error: 'This feedback link has expired. Thank you for thinking of us!' };
  return { row };
}
async function srFeedbackSubmit(env, b) {
  const t = await srFeedbackRowForToken(env.DB, String(b.t || ''));
  if (t.error) return { ok: false, error: t.error };
  const row = t.row;
  if (row.fb_at) return { ok: false, error: "We've already received your feedback for " + row.claim_id + '. Thank you!' };
  const rating = parseInt(b.rating, 10);
  if (!(rating >= 1 && rating <= 5)) return { ok: false, error: 'Please choose a rating from 1 to 5 stars.' };
  const comment = String(b.comment || '').trim().slice(0, 1000);
  const rec = b.recommend === true ? 1 : b.recommend === false ? 0 : null;
  await env.DB.prepare("UPDATE warranty_claims SET fb_rating = ?, fb_comment = ?, fb_recommend = ?, fb_at = datetime('now') WHERE claim_id = ?")
    .bind(rating, comment || null, rec, row.claim_id).run();
  await srAddEvent(env.DB, row.claim_id, { by: 'customer', kind: 'feedback',
    note: '★'.repeat(rating) + '☆'.repeat(5 - rating) + ' (' + rating + '/5)' +
      (rec === null ? '' : rec ? ' · would recommend' : ' · would not recommend') + (comment ? ' · "' + comment + '"' : '') }, {});
  return { ok: true, claim_id: row.claim_id };
}

// ── Close request (04-Nov-2026) ──
// One "Close request" button with a reason (replaces Resolved / Not covered).
// Blocks while a pickup is live (cancel it, or send the product back first);
// asks to confirm when an advance was paid (refund it in Razorpay); cancels
// any unpaid payment link. WhatsApp request_closed with a customer-friendly
// reason (${Contacts.Close Reason}), unless the team unticks it.
const SR_CLOSE_REASONS = {
  not_responding: { label: 'Customer not responding',            text: "We couldn't reach you for a few days" },
  declined:       { label: "Customer doesn't want the service",   text: "As per your confirmation, you don't wish to proceed with the service" },
  solved:         { label: 'Solved without pickup',               text: 'Your issue was resolved with our support' },
  duplicate:      { label: 'Duplicate request',                   text: "You have another request open for the same product; we'll continue there" },
  not_covered:    { label: 'Not covered',                         text: 'This issue is not covered under our warranty / service' },
  // Delivery issues (DRN-) only, 17-Nov-2026
  marketplace_return: { label: 'Return via marketplace', text: 'Please raise a return for this order in your {platform} app. They will collect it and refund you', drn: true },
  no_issue:       { label: 'No delivery issue found',             text: "Based on the photos and video you shared, we couldn't find a delivery issue with this item", drn: true },
  refund:         { label: 'Refund approved',                     text: 'Your refund has been approved and will be processed within 7 working days', drn: true },
  other:          { label: 'Other',                               text: '' }
};
// Closes that do NOT use up the order's one free warranty claim (23-Nov-2026), as long as
// nothing was picked up: the customer can raise a warranty request again. Saved as
// warranty_claims.claim_not_used = 1. Labels also matched for requests closed before then — keep them unchanged.
const SR_CLAIM_NOT_USED = ['not_responding', 'declined', 'solved', 'duplicate'];
async function srCloseRequest(env, user, b) {
  await ensureServiceRequestCols(env.DB);
  const row = await env.DB.prepare('SELECT * FROM warranty_claims WHERE claim_id = ?').bind(String(b.claim_id || '').trim()).first();
  if (!row) return { ok: false, error: 'No such request' };
  if (['closed', 'not_covered'].includes(row.status)) return { ok: false, error: 'This request is already closed' };
  const key = String(b.reason || '');
  const rs = SR_CLOSE_REASONS[key];
  if (!rs) return { ok: false, error: 'Pick a reason' };
  if (rs.drn && !isDrnRow(row)) return { ok: false, error: 'That reason is only for delivery issues (DRN-)' };
  if (key === 'marketplace_return' && !/^(Amazon|Flipkart)$/.test(row.platform || '')) return { ok: false, error: '"Return via marketplace" is only for Amazon / Flipkart orders' };
  // Refund on a delivery issue: Admin or Shikhar only (same people who approve refunds)
  if (key === 'refund' && !canApproveRefund(user)) return { ok: false, error: 'Only Admin or Shikhar can approve a refund.' };
  const other = String(b.other || '').replace(/\s+/g, ' ').trim().slice(0, 200);
  if (key === 'other' && !other) return { ok: false, error: 'Type the reason' };
  const custText = key === 'other' ? other : rs.text.replace('{platform}', row.platform && row.platform !== 'Website (Shopify)' ? row.platform : 'Amazon / Flipkart');
  // 1) A live pickup / product still with us → can't close yet
  let pickedUp = false;
  if (row.case_id) {
    const { rev, fwd } = await srCaseLegs(env.DB, row.case_id);
    pickedUp = !!(rev && rev.received_at);
    if (key === 'solved' && rev && rev.received_at)
      return { ok: false, error: 'The product was picked up (' + row.case_id + '), so it was not solved without pickup — pick another reason.' };
    const revLive = rev && !rev.cancelled_at && rev.track_stage !== 'Cancelled';
    const fwdDone = fwd && fwd.track_stage === 'Delivered';
    if (revLive && !fwdDone)
      return { ok: false, error: rev.received_at
        ? 'The product is with us (' + row.case_id + ') — send it back to the customer first, then close.'
        : 'Pickup ' + row.case_id + ' is booked — cancel the pickup first, then close.' };
  }
  // 2) Money: paid advances need a refund → confirm; unpaid links get cancelled
  await ensureRepairPaymentsTable(env.DB);
  const pays = (await env.DB.prepare("SELECT * FROM repair_payments WHERE claim_id = ? AND COALESCE(kind, 'repair') <> 'final'").bind(row.claim_id).all()).results || [];
  const paid = pays.filter(p => p.status === 'paid');
  const paidTot = paid.reduce((t, p) => t + Number(p.total || 0), 0);
  if (paid.length && !b.confirm_refund)
    return { ok: false, needs_confirm: true, paid_total: paidTot, paid: paid.map(p => p.invoice_number),
      error: '₹' + paidTot.toFixed(2) + ' was paid on this request (' + paid.map(p => p.invoice_number).join(', ') + '). Refund it in Razorpay.' };
  const by = (user && user.username) || 'unknown';
  const voided = [];
  for (const p of pays.filter(x => x.status === 'pending')) {
    try { const v = await rpVoid(env, user, row.claim_id, p.kind || 'repair'); if (v && v.ok) voided.push(p.invoice_number); } catch (e) {}
  }
  // 3) Close
  const status = key === 'not_covered' ? 'not_covered' : 'closed';
  const notUsed = SR_CLAIM_NOT_USED.includes(key) && !pickedUp;
  await env.DB.prepare("UPDATE warranty_claims SET close_reason = ?, closed_at = datetime('now'), claim_not_used = ?, med_token_hash = NULL, inv_token_hash = NULL WHERE claim_id = ?")
    .bind(rs.label + (key === 'other' ? ': ' + other : ''), notUsed ? 1 : 0, row.claim_id).run();
  await srAddEvent(env.DB, row.claim_id, { by, kind: 'closed',
    note: 'Closed · ' + rs.label + (key === 'other' ? ': ' + other : '') + (notUsed ? ' · warranty claim not used' : '') + (b.note ? ' · ' + String(b.note).slice(0, 300) : '') +
      (paid.length ? ' · ₹' + paidTot.toFixed(2) + ' paid — refund in Razorpay' : '') +
      (voided.length ? ' · cancelled unpaid link ' + voided.join(', ') : '') }, { status });
  // 4) WhatsApp request_closed (best effort)
  let wa = { sent: false, skipped: 'not ticked' };
  if (b.whatsapp !== false) {
    try { wa = await srSendWhatsAppFollowup(env, row, 'request_closed',
      { 'Close Reason': custText, 'Feedback Token': await srFeedbackToken(env, row) }, new Date().toISOString().slice(0, 16), by); }
    catch (e) { wa = { sent: false, error: e.message }; }
  }
  return { ok: true, status, whatsapp: !!wa.sent, whatsapp_note: wa.sent ? '' : (wa.skipped || wa.error || ''), voided, paid_total: paidTot };
}

// ── Photos / video re-upload (04-Nov-2026) ──
// Team: "Ask for photos/video" on a request → single-use link (7 days) sent by
// WhatsApp template media_reupload (button …/upload-media?t=${Contacts.Upload Token}).
// Customer uploads on tomahawk.tools/pages/upload-media (SK) via
// mediaUploadInfo / mediaUploadSubmit; files are added to the request tagged
// "media" and the request goes back to the status it had before.
// Own token columns (med_*), so it never clashes with the invoice re-upload link.
const CC_UPLOAD_MEDIA_URL = 'https://tomahawk.tools/pages/upload-media';
const MED_MAX_PHOTOS = 5, MED_MAX_VIDEOS = 1;
const MED_MAX_PHOTO_B64 = 14 * 1024 * 1024, MED_MAX_VIDEO_B64 = 34 * 1024 * 1024;   // ~10 MB / ~25 MB

async function srMediaRequest(env, user, b) {
  await ensureServiceRequestCols(env.DB);
  const row = await env.DB.prepare('SELECT * FROM warranty_claims WHERE claim_id = ?').bind(String(b.claim_id || '').trim()).first();
  if (!row) return { ok: false, error: 'No such request' };
  if (['closed', 'not_covered'].includes(row.status)) return { ok: false, error: 'This request is closed' };
  const note = String(b.message || '').replace(/\s+\n/g, '\n').trim().slice(0, 600);
  if (!note) return { ok: false, error: 'Write what was wrong with the photos / video first' };
  const token = randomToken();
  const link = CC_UPLOAD_MEDIA_URL + '?t=' + token;
  const prev = row.status === 'waiting_customer' ? (row.med_prev_status || 'new') : (row.status || 'new');
  await env.DB.prepare("UPDATE warranty_claims SET med_token_hash = ?, med_token_expires = datetime('now', '+7 days'), med_request_note = ?, med_prev_status = ? WHERE claim_id = ?")
    .bind(await sha256Hex(token), note, prev, row.claim_id).run();
  const by = (user && user.username) || 'unknown';
  let wa = { sent: false };
  try { wa = await srSendWhatsAppFollowup(env, row, 'media_reupload', { 'Upload Token': token }, (await sha256Hex(token)).slice(0, 12), by); }
  catch (e) { wa = { sent: false, error: e.message }; }
  await srAddEvent(env.DB, row.claim_id, { by, kind: 'media_request',
    note: note + ' · link sent by ' + (wa.sent ? 'WhatsApp' : 'nothing yet — copy the link (' + (wa.skipped || wa.error || 'not sent') + ')') },
    { status: 'waiting_customer' });
  return { ok: true, link, whatsapp: !!wa.sent, whatsapp_note: wa.sent ? '' : (wa.skipped || wa.error || '') };
}

async function srMediaRowForToken(DB, token) {
  await ensureServiceRequestCols(DB);
  if (!token || token.length < 20) return { error: 'This link is not valid.' };
  const row = await DB.prepare('SELECT * FROM warranty_claims WHERE med_token_hash = ? LIMIT 1').bind(await sha256Hex(token)).first();
  if (!row) return { error: 'This link is not valid or has already been used.' };
  if (['closed', 'not_covered'].includes(row.status)) return { error: 'This request is already closed.' };
  if (!row.med_token_expires || new Date(String(row.med_token_expires).replace(' ', 'T') + 'Z') < new Date())
    return { error: 'This link has expired. Please WhatsApp us at ' + SR_HELP_WHATSAPP + ' for a new one.' };
  return { row };
}

// body: { t, files: [{ name, type, data (base64) }] } — up to 5 photos + 1 video
async function srMediaUpload(env, b) {
  const t = await srMediaRowForToken(env.DB, String(b.t || ''));
  if (t.error) return { ok: false, error: t.error };
  const row = t.row;
  const all = (Array.isArray(b.files) ? b.files : []).map((x, i) => ({
    mime: String(x.type || ''), base64: String(x.data || ''), filename: String(x.name || ('file' + (i + 1))).slice(0, 80)
  })).filter(x => x.base64);
  const photos = all.filter(x => /^image\//.test(x.mime)).slice(0, MED_MAX_PHOTOS);
  const videos = all.filter(x => /^video\//.test(x.mime)).slice(0, MED_MAX_VIDEOS);
  const files = photos.concat(videos);
  if (!files.length) return { ok: false, error: 'Please add at least one photo or video.' };
  if (photos.some(x => x.base64.length > MED_MAX_PHOTO_B64)) return { ok: false, error: 'A photo is too large — please keep each photo under 10 MB.' };
  if (videos.some(x => x.base64.length > MED_MAX_VIDEO_B64)) return { ok: false, error: 'The video is too large — please keep it under 25 MB (a short clip is enough).' };
  const saved = await srUploadFiles(env, row.claim_id, files, { prefix: 'med' + Date.now() + '_', kind: 'media' });
  if (!saved.length) return { ok: false, error: 'Upload failed — please try again.' };
  let prev = [];
  try { prev = JSON.parse(row.files_json || '[]'); } catch (e) { prev = []; }
  await env.DB.prepare("UPDATE warranty_claims SET files_json = ?, file_count = COALESCE(file_count, 0) + ?, med_token_hash = NULL, med_token_expires = NULL WHERE claim_id = ?")
    .bind(JSON.stringify(prev.concat(saved)), saved.length, row.claim_id).run();
  // Back to where it was before we asked (usually "new" = To review)
  const back = row.status === 'waiting_customer' ? (row.med_prev_status || 'new') : row.status;
  await srAddEvent(env.DB, row.claim_id, { by: 'customer', kind: 'media_uploaded',
    note: photos.length + ' photo(s)' + (videos.length ? ' + ' + videos.length + ' video' : '') + ' uploaded' }, { status: back });
  return { ok: true, claim_id: row.claim_id, count: saved.length };
}

// Row for a live invoice-upload token, or { error }.
async function srInvoiceRowForToken(DB, token) {
  await ensureServiceRequestCols(DB);
  if (!token || token.length < 20) return { error: 'This link is not valid.' };
  const row = await DB.prepare('SELECT * FROM warranty_claims WHERE inv_token_hash = ? LIMIT 1').bind(await sha256Hex(token)).first();
  if (!row) return { error: 'This link is not valid or has already been used.' };
  if (['closed', 'not_covered'].includes(row.status)) return { error: 'This request is already closed.' };
  if (!row.inv_token_expires || new Date(String(row.inv_token_expires).replace(' ', 'T') + 'Z') < new Date())
    return { error: 'This link has expired. Please WhatsApp us at ' + SR_HELP_WHATSAPP + ' for a new one.' };
  return { row };
}

async function srInvoiceUpload(env, b) {
  const t = await srInvoiceRowForToken(env.DB, String(b.t || ''));
  if (t.error) return { ok: false, error: t.error };
  const row = t.row;
  const files = (Array.isArray(b.files) ? b.files : []).slice(0, INV_MAX_FILES).map((x, i) => ({
    mime: String(x.type || ''), base64: String(x.data || ''), filename: String(x.name || ('invoice' + (i + 1))).slice(0, 80)
  })).filter(x => x.base64 && (/^image\//.test(x.mime) || x.mime === 'application/pdf'));
  if (!files.length) return { ok: false, error: 'Please add a photo or PDF of your invoice.' };
  if (files.some(x => x.base64.length > INV_MAX_B64)) return { ok: false, error: 'A file is too large — please keep each file under 10 MB.' };

  const saved = await srUploadFiles(env, row.claim_id, files, { prefix: 'inv' + Date.now() + '_', kind: 'invoice' });
  if (!saved.length) return { ok: false, error: 'Upload failed — please try again.' };
  let prev = [];
  try { prev = JSON.parse(row.files_json || '[]'); } catch (e) { prev = []; }
  // Token is spent; request goes back to the team's review (NV tab).
  await env.DB.prepare("UPDATE warranty_claims SET files_json = ?, file_count = COALESCE(file_count, 0) + ?, inv_token_hash = NULL, inv_token_expires = NULL WHERE claim_id = ?")
    .bind(JSON.stringify(prev.concat(saved)), saved.length, row.claim_id).run();
  await srAddEvent(env.DB, row.claim_id, { by: 'customer', kind: 'invoice_uploaded', note: saved.length + ' file(s) uploaded' }, { status: 'new' });
  return { ok: true, claim_id: row.claim_id, count: saved.length };
}

// No-reply email with the upload link (Resend only, like "Request received").
async function srSendInvoiceLinkEmail(env, row, note, link) {
  const first = srFirstName(row);
  const subject = 'Please upload your invoice again · ' + row.claim_id;
  const text = [
    'Hi ' + first + ',', '',
    'We need your invoice again to verify your service request ' + row.claim_id + '.', '',
    note, '',
    'Upload it here (link valid for 7 days): ' + link, '',
    'Product : ' + (row.product || '-'), '',
    '—', "This is an automated email, please don't reply. Need help? WhatsApp us at " + SR_HELP_WHATSAPP + '.', '',
    'Team TOMAHAWK® Tools'
  ].join('\n');
  const esc = x => String(x == null ? '' : x).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  const html = '<div style="font-family:Arial,Helvetica,sans-serif;background:#f5f4f0;padding:24px">' +
    '<div style="max-width:560px;margin:0 auto;background:#fff;border-radius:12px;overflow:hidden">' +
    '<div style="background:#161616;padding:20px 24px;border-bottom:4px solid #F5A800">' +
      '<div style="color:#F5A800;font-weight:800;font-size:20px;letter-spacing:1px">TOMAHAWK</div>' +
      '<div style="color:#fff;font-size:18px;font-weight:700;margin-top:8px">Please upload your invoice again</div></div>' +
    '<div style="padding:24px;color:#222;font-size:15px;line-height:1.5">' +
      '<p style="margin:0 0 12px">Hi ' + esc(first) + ', we need your invoice again to verify your service request <b>' + esc(row.claim_id) + '</b> (' + esc(row.product || '-') + ').</p>' +
      '<p style="margin:0 0 20px;padding:10px 14px;background:#fff8e6;border-left:3px solid #F5A800">' + esc(note).replace(/\n/g, '<br>') + '</p>' +
      '<a href="' + esc(link) + '" style="display:inline-block;background:#F5A800;color:#111;font-weight:700;text-decoration:none;padding:12px 22px;border-radius:8px">Upload invoice</a>' +
      '<p style="margin:16px 0 0;color:#777;font-size:13px">The link works once and is valid for 7 days.</p>' +
    '</div>' +
    '<div style="padding:16px 24px;background:#faf9f6;color:#888;font-size:12px;border-top:1px solid #eee">' +
      "This is an automated email, please don't reply. Need help? WhatsApp us at " + SR_HELP_WHATSAPP + '.<br>Team TOMAHAWK® Tools · Industrial Tools &amp; Hardware</div>' +
    '</div></div>';
  return sendNoReplyEmail(env, { to: row.email, subject, text, html });
}

// ── Verify an NV- request (27-Oct-2026) ──
// NV- = the order wasn't found when the customer submitted. The team checks
// the order (corrected order ID looked up again, or the purchase date read
// off the invoice) and the request becomes WRN- (under warranty) or SRN-
// (out of warranty) by the 6-month rule. The old NV- ID is kept in
// prev_claim_id so tracking, Care Desk and old links keep working.
// POST ccClaimVerify { claim_id, order_id?, platform?, order_date? (YYYY-MM-DD), dry_run? }
function warrantyFromDate(dateStr) {
  const [y, m, d] = String(dateStr).split('-').map(Number);
  const until = new Date(Date.UTC(y, m - 1 + WARRANTY_MONTHS, d));
  const todayIst = new Date(Date.now() + 5.5 * 3600 * 1000);
  const today = new Date(Date.UTC(todayIst.getUTCFullYear(), todayIst.getUTCMonth(), todayIst.getUTCDate()));
  return { until: until.toISOString().slice(0, 10), under: until >= today, future: new Date(Date.UTC(y, m - 1, d)) > today };
}

async function srVerify(env, user, b) {
  await ensureServiceRequestCols(env.DB);
  const s = (v, max) => String(v == null ? '' : v).replace(/\s+/g, ' ').trim().slice(0, max);
  const id = s(b.claim_id, 40);
  const row = await env.DB.prepare('SELECT * FROM warranty_claims WHERE claim_id = ?').bind(id).first();
  if (!row) return { ok: false, error: 'No such request' };
  if (!/^NV-/.test(row.claim_id)) return { ok: false, error: 'Only NV- requests need verifying' };
  if (['closed', 'not_covered'].includes(row.status)) return { ok: false, error: 'This request is closed' };

  const orderId = normOrderId(s(b.order_id, 40) || row.order_id);
  if (orderId.length < 3) return { ok: false, error: 'Enter the order ID' };
  const orderKey = normOrderId(orderId);
  let platform = s(b.platform, 30) || row.platform;
  if (CLAIM_PLATFORMS.indexOf(platform) === -1) platform = row.platform;

  let w = { found: false }, lookupError = null;
  try { w = await warrantyLookup(env, orderId); } catch (e) { lookupError = e.message; }
  let orderDate, until, under, skus = row.order_skus || '', source;
  if (w.found) {
    if (w.cancelled) return { ok: false, error: 'This order is cancelled in our records. Use "Not covered" instead.' };
    orderDate = w.order_date; until = w.warranty_until; under = w.under_warranty;
    platform = w.platform || platform;
    skus = (w.items || []).map(it => it.sku + (it.qty > 1 ? ' x' + it.qty : '')).join(', ');
    source = 'found in our records';
  } else {
    const od = s(b.order_date, 10);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(od))
      return { ok: false, needDate: true, error: (lookupError ? 'Order lookup failed (' + lookupError + '). ' : 'Order not found in our records. ') +
        'Enter the purchase date from the invoice.' };
    const wd = warrantyFromDate(od);
    if (wd.future) return { ok: false, needDate: true, error: 'Purchase date cannot be in the future' };
    orderDate = od; until = wd.until; under = wd.under; source = 'date from invoice';
  }
  const warrantyStatus = under ? 'Under warranty' : 'Out of warranty';
  const prefix = srIdPrefix(warrantyStatus);

  // One open request per order — don't let a corrected order ID collide.
  const other = await env.DB.prepare(
    "SELECT claim_id FROM warranty_claims WHERE order_key = ? AND claim_id <> ? AND COALESCE(request_type, '') <> 'DRN' AND COALESCE(status, 'new') NOT IN ('closed','not_covered') LIMIT 1"
  ).bind(orderKey, row.claim_id).first();
  if (other) return { ok: false, error: 'Order ' + orderId + ' already has an open request: ' + other.claim_id };

  const preview = { found: !!w.found, source, order_id: orderId, platform, order_date: orderDate,
    warranty_until: until, warranty_status: warrantyStatus, prefix, items: skus,
    item_skus: (w.items || []).map(it => it.sku).filter(Boolean) };   // lets the team pick the claimed item
  if (b.dry_run) return { ok: true, preview };

  // Product the claim is for — always confirmed by the team (picked from the
  // order's items / UC SKU list, or typed as Other when it isn't a UC SKU).
  const confSku = s(b.product_sku, 60), confOther = confSku ? '' : s(b.product_other, 120);
  if (!confSku && !confOther) return { ok: false, error: 'Confirm the product first' };
  // The confirmed SKU leads order_skus, so Create-Pickup pre-picks it.
  if (confSku) {
    const rest = String(skus || '').split(',').map(x => x.trim()).filter(x => x && x.replace(/\s+x\d+$/, '') !== confSku);
    skus = [confSku].concat(rest).join(', ');
  }

  // Same number, new prefix: NV-261121-05 → WRN-261121-05 (21-Nov-2026)
  const cands = await typeChangeIdCandidates(env.DB, prefix, row.claim_id);
  let newId = null;
  for (const cand of cands) {
    if (newId) break;
    try {
      await env.DB.prepare(`UPDATE warranty_claims SET claim_id = ?, prev_claim_id = ?, order_id = ?, order_key = ?, platform = ?,
        warranty_status = ?, order_date = ?, warranty_until = ?, order_skus = ?, confirmed_sku = ?, confirmed_product = ? WHERE claim_id = ?`)
        .bind(cand, row.claim_id, orderId, orderKey, platform, warrantyStatus, orderDate, until, skus, confSku || null, confOther || null, row.claim_id).run();
      newId = cand;
    } catch (e) { if (!/UNIQUE|PRIMARY KEY|constraint/i.test(e.message || '')) throw e; }
  }
  if (!newId) return { ok: false, error: 'Could not allocate a ' + prefix + ' ID — try again' };
  try { await env.DB.prepare('UPDATE repair_payments SET claim_id = ? WHERE claim_id = ?').bind(newId, row.claim_id).run(); } catch (e) { /* no payments table yet */ }

  const fresh = await env.DB.prepare('SELECT * FROM warranty_claims WHERE claim_id = ?').bind(newId).first();
  const emailed = await srEmailCustomer(env, fresh, 'Your order is verified', [
    'We have verified your order. Your request now has a new ID: ' + newId + ' (your earlier ID ' + row.claim_id + ' also still works).',
    under ? 'Your product is under warranty until ' + until + '. Our team will now review your request.'
          : 'Your product is outside the 6-month warranty (it ended on ' + until + '), so the repair is chargeable. We will share the cost with you before doing anything.'
  ]);
  // WhatsApp "request_verified" — best effort, never blocks the verify
  let wa = { sent: false };
  try { wa = await srSendWhatsAppVerified(env, fresh, row.claim_id); } catch (e) { wa = { sent: false, error: e.message }; }
  await srAddEvent(env.DB, newId, { by: (user && user.username) || 'unknown', kind: 'verified', emailed,
    note: row.claim_id + ' → ' + newId + ' · order ' + orderId + ' · bought ' + orderDate + ' (' + source + ') · ' + warrantyStatus +
      ' · product ' + (confSku || ('Other: ' + confOther)) +
      ' · WhatsApp: ' + (wa.sent ? 'sent' : (wa.skipped || wa.error || 'not sent')) },
    // Verified = the customer's part is done → back to "To review" (was left on
    // "Waiting for customer" after an invoice re-upload request, 03-Nov-2026)
    row.status === 'waiting_customer' ? { status: 'new' } : {});
  return { ok: true, claim_id: newId, prev_claim_id: row.claim_id, warranty_status: warrantyStatus, emailed, whatsapp: wa.sent,
    whatsapp_note: wa.sent ? '' : (wa.skipped || wa.error || '') };
}

// ══════════════════════════════════════════════════════════════════
// REPAIR PAYMENTS — paid (out-of-warranty) repairs billed through Zoho Books
//
// Flow: team enters the repair cost (before GST) on an SRN request →
// Worker creates a GST invoice in Zoho Books (item "Repair Service",
// SAC 998717, 18%) with the request ID as reference → the invoice's own
// online link lets the customer pay via Razorpay → Razorpay's webhook tells
// Zoho, Zoho marks the invoice paid → we poll Zoho (cron + Refresh) and
// show Paid on the request. Money and invoice stay in the company's books.
//
// Secrets (Cloudflare → Variables and Secrets): ZOHO_CLIENT_ID,
// ZOHO_CLIENT_SECRET, ZOHO_REFRESH_TOKEN, ZOHO_BOOKS_ORG_ID.
// India data centre: accounts.zoho.in / www.zohoapis.in.
// ══════════════════════════════════════════════════════════════════

const ZB_ACCOUNTS = 'https://accounts.zoho.in/oauth/v2/token';
const ZB_API = 'https://www.zohoapis.in/books/v3';
const ZB_ITEM_NAME = 'Repair Service';
const ZB_SAC = '998717';            // repair of commercial & industrial machinery (accounts-confirmed 22-Oct-2026)
const ZB_GST_RATE = 18;
const ZB_HOME_STATE = 'MH';         // bill from the Maharashtra (Bhiwandi) GSTIN

// Indian state / UT name → Zoho place-of-supply code.
const ZB_STATE_CODES = {
  'andaman and nicobar islands': 'AN', 'andhra pradesh': 'AD', 'arunachal pradesh': 'AR', 'assam': 'AS',
  'bihar': 'BR', 'chandigarh': 'CH', 'chhattisgarh': 'CG', 'dadra and nagar haveli and daman and diu': 'DN',
  'dadra and nagar haveli': 'DN', 'daman and diu': 'DD', 'delhi': 'DL', 'new delhi': 'DL', 'goa': 'GA',
  'gujarat': 'GJ', 'haryana': 'HR', 'himachal pradesh': 'HP', 'jammu and kashmir': 'JK', 'jharkhand': 'JH',
  'karnataka': 'KA', 'kerala': 'KL', 'ladakh': 'LA', 'lakshadweep': 'LD', 'madhya pradesh': 'MP',
  'maharashtra': 'MH', 'manipur': 'MN', 'meghalaya': 'ML', 'mizoram': 'MZ', 'nagaland': 'NL',
  'odisha': 'OD', 'orissa': 'OD', 'puducherry': 'PY', 'pondicherry': 'PY', 'punjab': 'PB', 'rajasthan': 'RJ',
  'sikkim': 'SK', 'tamil nadu': 'TN', 'telangana': 'TS', 'tripura': 'TR', 'uttar pradesh': 'UP',
  'uttarakhand': 'UK', 'uttaranchal': 'UK', 'west bengal': 'WB'
};
function zbStateCode(state) {
  const k = String(state || '').toLowerCase().replace(/&/g, 'and').replace(/[^a-z ]/g, ' ').replace(/\s+/g, ' ').trim();
  return ZB_STATE_CODES[k] || null;
}

// Accept either naming (ZOHO_* or ZOHO_BOOKS_*) for the four Zoho secrets.
const ZB_SECRETS = ['CLIENT_ID', 'CLIENT_SECRET', 'REFRESH_TOKEN', 'BOOKS_ORG_ID'];
function zbSecret(env, k) {
  return env['ZOHO_' + k] || env['ZOHO_BOOKS_' + k.replace(/^BOOKS_/, '')] || '';
}
function zbMissing(env) { return ZB_SECRETS.filter(k => !zbSecret(env, k)).map(k => 'ZOHO_' + k); }
function zbConfigured(env) { return zbMissing(env).length === 0; }

// Access token, cached in D1 (tm_settings) so every isolate shares it —
// Zoho limits how often a refresh token may be exchanged.
async function zbToken(env, force) {
  const KEY = 'zoho_books_token';
  if (!force) {
    const row = await env.DB.prepare('SELECT value FROM tm_settings WHERE key = ?').bind(KEY).first();
    if (row && row.value) {
      try { const t = JSON.parse(row.value); if (t.token && t.exp > Date.now() + 60000) return t.token; } catch (e) { /* refetch */ }
    }
  }
  const qs = new URLSearchParams({ refresh_token: zbSecret(env, 'REFRESH_TOKEN'), client_id: zbSecret(env, 'CLIENT_ID'),
    client_secret: zbSecret(env, 'CLIENT_SECRET'), grant_type: 'refresh_token' });
  const r = await fetch(ZB_ACCOUNTS + '?' + qs.toString(), { method: 'POST' });
  const j = await r.json().catch(() => ({}));
  if (!j.access_token) throw new Error('Zoho login failed: ' + (j.error || ('HTTP ' + r.status)));
  const exp = Date.now() + ((j.expires_in || 3600) - 120) * 1000;
  await env.DB.prepare("INSERT INTO tm_settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value")
    .bind(KEY, JSON.stringify({ token: j.access_token, exp })).run();
  return j.access_token;
}

// One Zoho Books API call. Retries once with a fresh token on 401.
async function zbCall(env, method, path, body, query) {
  const qs = new URLSearchParams({ organization_id: zbSecret(env, 'BOOKS_ORG_ID'), ...(query || {}) });
  const go = async (force) => fetch(ZB_API + path + '?' + qs.toString(), {
    method,
    headers: { Authorization: 'Zoho-oauthtoken ' + (await zbToken(env, force)), 'Content-Type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined
  });
  let r = await go(false);
  if (r.status === 401) r = await go(true);
  const j = await r.json().catch(() => ({}));
  if (!r.ok || (j.code !== undefined && j.code !== 0)) {
    const e = new Error('Zoho: ' + (j.message || ('HTTP ' + r.status)));
    e.zoho = j; throw e;
  }
  return j;
}

// GST taxes for intra-state (CGST+SGST group) and inter-state (IGST) at 18%.
async function zbTaxIds(env) {
  const j = await zbCall(env, 'GET', '/settings/taxes');
  const taxes = (j.taxes || []).filter(t => Number(t.tax_percentage) === ZB_GST_RATE);
  const inter = taxes.find(t => /igst/i.test(t.tax_name || '') || /igst/i.test(t.tax_specific_type || ''));
  const intra = taxes.find(t => t !== inter && (t.tax_type === 'tax_group' || /gst/i.test(t.tax_name || '')) && !/igst/i.test(t.tax_name || ''));
  if (!inter || !intra) throw new Error('Could not find 18% GST and 18% IGST taxes in Zoho Books (Settings → Taxes).');
  return { intra: intra.tax_id, inter: inter.tax_id, intraName: intra.tax_name, interName: inter.tax_name };
}

// The GSTIN / branch to bill from. Orgs with several GSTINs have
// "locations" (newer) or "branches" (older); we pick the Maharashtra one.
async function zbLocations(env) {
  for (const [path, key, idKey] of [['/locations', 'locations', 'location_id'], ['/branches', 'branches', 'branch_id']]) {
    try {
      const j = await zbCall(env, 'GET', path);
      const list = (j[key] || []).map(l => ({
        id: l[idKey], idKey, name: l.location_name || l.branch_name || '',
        gstin: l.tax_reg_no || l.gst_no || (l.tax_settings && l.tax_settings.tax_reg_no) || '',
        state: (l.address && (l.address.state_code || l.address.state)) || l.state_code || l.state || '',
        primary: !!(l.is_primary_location || l.is_primary_branch || l.is_primary)
      }));
      if (list.length) return list;
    } catch (e) { /* this org doesn't use that feature — try the next */ }
  }
  return [];
}
function zbPickHome(locs) {
  const isMh = l => l.gstin.slice(0, 2) === '27' || /maharashtra|^mh$/i.test(l.state) || /bhiwandi/i.test(l.name);
  return locs.find(l => isMh(l) && /bhiwandi/i.test(l.name)) || locs.find(isMh) || null;
}

// Returns the item_id, or null when the token has no Items permission
// (scope ZohoBooks.items.*) — the invoice line then carries the name and
// SAC itself, which Zoho accepts the same way.
async function zbRepairItem(env) {
  try { return await zbRepairItemInner(env); }
  catch (e) {
    if (/not authorized|scope|permission/i.test(e.message)) return null;
    throw e;
  }
}
async function zbRepairItemInner(env) {
  const found = await zbCall(env, 'GET', '/items', null, { name: ZB_ITEM_NAME });
  const hit = (found.items || []).find(i => String(i.name).toLowerCase() === ZB_ITEM_NAME.toLowerCase());
  if (hit) return hit.item_id;
  const made = await zbCall(env, 'POST', '/items', {
    name: ZB_ITEM_NAME, rate: 0, product_type: 'service', item_type: 'sales',
    hsn_or_sac: ZB_SAC, description: 'Repair of customer tool (out of warranty)'
  });
  return made.item.item_id;
}

// Customer contact: one per request customer, matched by "Name (phone)".
async function zbContact(env, row, stateCode) {
  const name = (String(row.name || 'Customer').trim() + ' (' + row.phone + ')').slice(0, 99);
  const found = await zbCall(env, 'GET', '/contacts', null, { contact_name: name });
  const hit = (found.contacts || []).find(c => c.contact_name === name);
  if (hit) return hit.contact_id;
  const parts = String(row.name || 'Customer').trim().split(/\s+/);
  const made = await zbCall(env, 'POST', '/contacts', {
    contact_name: name, contact_type: 'customer', customer_sub_type: 'individual',
    gst_treatment: 'consumer', place_of_contact: stateCode,
    billing_address: { address: row.address || '', city: row.city || '', state: row.state || '', zip: row.pincode || '', country: 'India' },
    contact_persons: [{ first_name: parts[0], last_name: parts.slice(1).join(' '), mobile: row.phone,
      email: row.email || undefined, is_primary_contact: true }]
  });
  return made.contact.contact_id;
}

async function ensureRepairPaymentsTable(DB) {
  await DB.prepare(`CREATE TABLE IF NOT EXISTS repair_payments (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    claim_id TEXT NOT NULL, zoho_invoice_id TEXT, invoice_number TEXT,
    amount REAL, total REAL, description TEXT, invoice_url TEXT,
    status TEXT DEFAULT 'pending', created_by TEXT,
    created_at TEXT DEFAULT (datetime('now')), paid_at TEXT, checked_at TEXT
  )`).run();
  // Two-phase out-of-warranty billing (28-Oct-2026): 'logistics' = pickup +
  // delivery (paid before pickup is booked), 'repair' = service + spare parts
  // (after inspection). Older rows are all 'repair'.
  // doc_type (02-Nov-2026): 'invoice' (older rows + final invoice) or 'retainer' (advances).
  for (const col of ["kind TEXT DEFAULT 'repair'", 'lines_json TEXT', "doc_type TEXT DEFAULT 'invoice'"]) {
    try { await DB.prepare('ALTER TABLE repair_payments ADD COLUMN ' + col).run(); } catch (e) { /* already there */ }
  }
}
// ── Billing documents (02-Nov-2026) ──
// GST on a service is due when an advance is received (CGST s.13 + Rule 50),
// so each out-of-warranty request is billed as:
//   Step 1 'logistics' — pickup + delivery advance  → Zoho RETAINER invoice  <request ID>-A
//   Step 2 'repair'    — service + spare parts adv. → Zoho RETAINER invoice  <request ID>-B
//   Step 3 'final'     — ONE tax invoice with every line, both advances applied,
//                        on our own consecutive series SRV/26-27/0001 (Rule 46(b)).
// The accountant files only the final invoice; Zoho reports the advances.
// Rows created before this change are ordinary invoices (doc_type 'invoice')
// and keep working as before.
//
// The Maharashtra Head Office location has no auto-numbering in Zoho, so we
// always send the number ourselves (?ignore_auto_number_generation=true).
const RP_INV_PREFIX = 'SRV';
const RP_DUP = /already (exists|been used)|duplicate/i;

function rpFinYear(d) {
  const ist = new Date((d || new Date()).getTime() + 330 * 60000);   // IST date
  const y = ist.getUTCFullYear(), start = ist.getUTCMonth() >= 3 ? y : y - 1;   // FY starts 1 April
  return String(start % 100).padStart(2, '0') + '-' + String((start + 1) % 100).padStart(2, '0');
}
async function ensureInvoiceSeqTable(DB) {
  await DB.prepare('CREATE TABLE IF NOT EXISTS zb_invoice_seq (fy TEXT PRIMARY KEY, last INTEGER NOT NULL DEFAULT 0)').run();
}

// POSTs a Zoho document with our own number. numberAt(i) gives the i-th
// candidate; if Zoho says a number is taken we try the next one.
// Drops payment_options once if the org rejects it (the document then uses
// the org's default online-payment settings).
async function rpPostNumbered(env, path, body, field, numberAt) {
  const noAuto = { ignore_auto_number_generation: 'true' };
  for (let i = 0; i < 10; i++) {
    body[field] = numberAt(i);
    try { return { res: await zbCall(env, 'POST', path, body, noAuto), index: i }; }
    catch (e) {
      if (RP_DUP.test(e.message)) continue;
      if (!/payment/i.test(e.message) || !body.payment_options) throw e;
      delete body.payment_options;
      try { return { res: await zbCall(env, 'POST', path, body, noAuto), index: i }; }
      catch (e2) { if (RP_DUP.test(e2.message)) continue; throw e2; }
    }
  }
  throw new Error('Could not find a free number after ' + body[field] + ' in Zoho Books.');
}

// Final tax invoice on the SRV series. The counter only moves after Zoho
// accepts the invoice, so failed attempts leave no gap in the series.
async function rpPostFinalInvoice(env, inv) {
  await ensureInvoiceSeqTable(env.DB);
  const fy = rpFinYear();
  const row = await env.DB.prepare('SELECT last FROM zb_invoice_seq WHERE fy = ?').bind(fy).first();
  const first = (row ? Number(row.last) : 0) + 1;
  const { res, index } = await rpPostNumbered(env, '/invoices', inv, 'invoice_number',
    i => RP_INV_PREFIX + '/' + fy + '/' + String(first + i).padStart(4, '0'));
  await env.DB.prepare('INSERT INTO zb_invoice_seq (fy, last) VALUES (?, ?) ON CONFLICT(fy) DO UPDATE SET last = MAX(last, excluded.last)')
    .bind(fy, first + index).run();
  return res;
}

// Advance number: SRN-261031-01-A (Step 1) / -B (Step 2). A re-sent advance
// after a cancelled link becomes -A2, -A3 … (max 16 characters).
function rpAdvanceNumber(claimId, kind, attempt) {
  const base = claimId + '-' + (kind === 'logistics' ? 'A' : kind === 'delivery' ? 'C' : 'B') + (attempt > 1 ? attempt : '');
  return base.length <= 16 ? base : base.slice(-16);
}

// Zoho path + response key for a payment row's document.
function rpDoc(p) {
  return p.doc_type === 'retainer'
    ? { path: '/retainerinvoices/', key: 'retainerinvoice' }
    : { path: '/invoices/', key: 'invoice' };
}

// Amount + 18% GST, to the paisa (matches Zoho's per-line tax on the final invoice).
function rpWithGst(v) { return Math.round(Number(v) * (100 + ZB_GST_RATE)) / 100; }
// Return delivery after the repair (17-Nov-2026): Step 1 is now the PICKUP only.
// Once repaired (or "Not repaired"), the customer either collects it themselves
// (no charge) or pays the return delivery — 'delivery' advance, <request ID>-C —
// before we send it back. Older requests whose Step 1 already included delivery
// skip this step. Self-ship cases keep using 'logistics' for the return delivery.
const RP_KINDS = ['logistics', 'repair', 'delivery'];
function rpKind(k) { return k === 'logistics' || k === 'delivery' ? k : 'repair'; }
// Step 1 advance that already carried the return delivery (requests before 17-Nov-2026)
function rpHasDeliveryLine(p) {
  if (!p || p.status === 'void' || p.status === 'skipped') return false;
  try { return JSON.parse(p.lines_json || '[]').some(l => /deliver/i.test(l.label || '')); } catch (e) { return false; }
}
// SAC for the pickup + delivery lines (courier services). Override with the
// ZB_LOGISTICS_SAC Worker var if accounts want a different code.
function rpLogisticsSac(env) { return env.ZB_LOGISTICS_SAC || '996812'; }
const RP_STEP_NAME = { logistics: 'Pickup & delivery', repair: 'Repair', delivery: 'Return delivery', final: 'Final invoice' };

// Shown when the team opens the payment panel: is Zoho connected, which
// GSTIN we bill from, and the tax lines that will apply.
async function rpSetupInfo(env) {
  if (!zbConfigured(env)) return { ok: false, error: 'Zoho Books is not connected on the Worker. Missing secret(s): ' + zbMissing(env).join(', ') };
  const [taxes, locs] = await Promise.all([zbTaxIds(env), zbLocations(env)]);
  const home = zbPickHome(locs);
  return { ok: true, sac: ZB_SAC, rate: ZB_GST_RATE, taxes: { intra: taxes.intraName, inter: taxes.interName },
    locations: locs.map(l => ({ name: l.name, gstin: l.gstin, state: l.state, primary: l.primary })),
    billFrom: home ? { name: home.name, gstin: home.gstin } : null };
}

// Everything both the advances and the final invoice need about a request.
async function rpZohoContext(env, row) {
  const stateCode = zbStateCode(row.state);
  if (!stateCode) return { error: 'The request has no valid state ("' + (row.state || '') + '"), needed for GST. Fix the address first.' };
  const [taxes, locs] = await Promise.all([zbTaxIds(env), zbLocations(env)]);
  const home = zbPickHome(locs);
  if (locs.length && !home) return { error: 'Could not find the Maharashtra GSTIN in Zoho Books.' };
  const customerId = await zbContact(env, row, stateCode);
  return { stateCode, home, customerId, taxId: stateCode === ZB_HOME_STATE ? taxes.intra : taxes.inter };
}

// POST ccPaymentCreate { claim_id, kind: 'logistics'|'repair', lines: [{label, amount}] (before GST),
//   description, consent: 'call'|'whatsapp' (logistics only) }
// Creates the ADVANCE (Zoho retainer invoice) and emails the payment link.
async function rpCreate(env, user, b) {
  if (!zbConfigured(env)) return { ok: false, error: 'Zoho Books is not connected on the Worker. Missing secret(s): ' + zbMissing(env).join(', ') };
  await ensureServiceRequestCols(env.DB);
  await ensureRepairPaymentsTable(env.DB);
  const claimId = String(b.claim_id || '').trim();
  const kind = rpKind(b.kind);
  const clean = v => String(v || '').replace(/\s+/g, ' ').trim();
  let lines = Array.isArray(b.lines) ? b.lines : [{ label: b.description, amount: b.amount }];
  lines = lines.map(l => ({ label: clean(l.label).slice(0, 120), amount: Math.round(Number(l.amount) * 100) / 100 }))
               .filter(l => l.amount > 0);
  const amount = Math.round(lines.reduce((t, l) => t + l.amount, 0) * 100) / 100;
  const desc = (clean(b.description) || lines.map(l => l.label).filter(Boolean).join(', ')).slice(0, 300);
  if (!claimId) return { ok: false, error: 'claim_id is required' };
  if (!lines.length || !(amount > 0) || amount > 200000) return { ok: false, error: kind === 'logistics' ? 'Enter the pickup and delivery charges (before GST).' : kind === 'delivery' ? 'Enter the delivery charge (before GST).' : 'Enter the repair cost (before GST).' };
  if (lines.some(l => !l.label)) return { ok: false, error: 'Every charge line needs a name.' };
  if (!desc) return { ok: false, error: 'Describe the repair work in a few words.' };
  // Consent: 'call' | 'whatsapp' from older dashboards; now 'website' (03-Nov-2026) —
  // the customer agrees to the charges on the website form (logged in History).
  const consent = ['call', 'whatsapp', 'website'].includes(String(b.consent || '').toLowerCase()) ? String(b.consent).toLowerCase() : 'website';
  const row = await env.DB.prepare('SELECT * FROM warranty_claims WHERE claim_id = ?').bind(claimId).first();
  if (!row) return { ok: false, error: 'No such request' };
  if (srIsFree(row)) return { ok: false, error: 'This request is ' + (row.warranty_status === 'Delivery issue' ? 'a delivery issue' : 'under warranty') + ' — no payment needed.' };
  const open = await env.DB.prepare("SELECT status FROM repair_payments WHERE claim_id = ? AND COALESCE(kind, 'repair') = ? AND status IN ('pending','paid','skipped')").bind(claimId, kind).first();
  if (await rpIsWaived(env.DB, claimId)) return { ok: false, error: 'This request is marked Free service — no payment needed. Undo that first.' };
  if (open && open.status === 'skipped') return { ok: false, error: 'Step 2 is marked "Not repaired". Undo that first.' };
  if (open) return { ok: false, error: 'A ' + (kind === 'logistics' ? 'pickup' : kind === 'delivery' ? 'return delivery' : 'repair') + ' payment link already exists for this request. Refresh to see it.' };
  if (await rpLatest(env.DB, claimId, 'final')) return { ok: false, error: 'The final invoice is already made for this request — no new advances.' };

  // Self-ship (14-Nov-2026): the 'logistics' advance is the return delivery only,
  // sent after service & parts is settled, when the customer wants it delivered.
  const selfShip = await srIsSelfShip(env.DB, row.case_id);
  if (selfShip && kind === 'logistics') {
    const rp = await rpLatest(env.DB, claimId, 'repair');
    if (!rp || !['paid', 'skipped'].includes(rp.status)) return { ok: false, error: 'Settle the service & spare parts payment (or Not repaired) first — delivery is charged after that.' };
  }
  if (kind === 'delivery') {
    if (selfShip) return { ok: false, error: 'Self-shipped case — send the delivery link from the Return delivery step.' };
    const l1 = await rpLatest(env.DB, claimId, 'logistics');
    if (rpHasDeliveryLine(l1)) return { ok: false, error: 'The return delivery was already paid in Step 1 (' + (l1.invoice_number || '') + ').' };
    const rp = await rpLatest(env.DB, claimId, 'repair');
    if (!rp || !['paid', 'skipped'].includes(rp.status)) return { ok: false, error: 'Settle the service & spare parts payment (or Not repaired) first — delivery is charged after that.' };
  }
  // Return delivery link = 'delivery' advance, or the self-ship 'logistics' one
  const isDeliveryLink = kind === 'delivery' || (selfShip && kind === 'logistics');
  const z = await rpZohoContext(env, row);
  if (z.error) return { ok: false, error: z.error };
  // Line SAC is carried into the final invoice (lines_json keeps label + amount).
  const ret = {
    customer_id: z.customerId, reference_number: claimId, place_of_supply: z.stateCode,
    // Zoho India rejects tax on retainer invoices ("Tax cannot be applied on
    // retainer invoice"), so each advance line carries the GST-inclusive amount.
    // The customer pays the same total; GST is charged on the final invoice,
    // where the advance is adjusted.
    line_items: lines.map((l, i) => ({ description: l.label + ' (incl. ' + ZB_GST_RATE + '% GST) · ' + (kind === 'repair' ? (row.product || '') + ' · ' : '') + claimId,
      item_order: i + 1, rate: rpWithGst(l.amount) })),
    notes: 'Advance for ' + (isDeliveryLink ? 'return delivery' : kind === 'logistics' ? (rpHasDeliveryLine({ lines_json: JSON.stringify(lines) }) ? 'pickup and return delivery' : 'pickup') : lines.some(l => /deliver/i.test(l.label)) ? 'service, spare parts and return delivery' : 'service and spare parts') + ', service request ' + claimId +
      '. The full tax invoice is issued when your request is closed. Thank you for choosing TOMAHAWK® Tools.',
    payment_options: { payment_gateways: [{ gateway_name: 'razorpay', configured: true }] }
  };
  if (z.home) ret[z.home.idKey] = z.home.id;
  const tries = ((await env.DB.prepare("SELECT COUNT(*) AS n FROM repair_payments WHERE claim_id = ? AND COALESCE(kind, 'repair') = ?").bind(claimId, kind).first()) || {}).n || 0;
  const { res } = await rpPostNumbered(env, '/retainerinvoices', ret, 'retainerinvoice_number', i => rpAdvanceNumber(claimId, kind, tries + 1 + i));
  const doc = res.retainerinvoice;
  try { await zbCall(env, 'POST', '/retainerinvoices/' + doc.retainerinvoice_id + '/status/sent'); } catch (e) { /* stays draft; link may still work */ }
  const fresh = (await zbCall(env, 'GET', '/retainerinvoices/' + doc.retainerinvoice_id)).retainerinvoice || doc;
  const url = fresh.invoice_url || '';
  const number = fresh.retainerinvoice_number || doc.retainerinvoice_number || ret.retainerinvoice_number;
  const total = Number(fresh.total || doc.total || 0);

  const by = (user && user.username) || 'unknown';
  if (kind === 'logistics' && consent !== 'website') {   // website consent is already in History from the form
    await srAddEvent(env.DB, claimId, { by, kind: 'consent',
      note: 'Customer agreed to pay pickup, delivery, service and spare-part charges (confirmed on ' + (consent === 'call' ? 'call' : 'WhatsApp') + ')' }, {});
  }
  await env.DB.prepare(`INSERT INTO repair_payments (claim_id, kind, doc_type, lines_json, zoho_invoice_id, invoice_number, amount, total, description, invoice_url, status, created_by)
    VALUES (?, ?, 'retainer', ?, ?, ?, ?, ?, ?, ?, 'pending', ?)`)
    .bind(claimId, kind, JSON.stringify(lines), doc.retainerinvoice_id, number, amount, total, desc, url, by).run();

  let emailed = false;
  if (url) {
    const tot = '₹' + total.toFixed(2);
    emailed = await srEmailCustomer(env, row, isDeliveryLink ? 'Delivery payment' : kind === 'logistics' ? 'Pickup & delivery payment' : 'Repair payment', isDeliveryLink ? [
      'Please pay the delivery charges to send your product back to you. Total payable (incl. 18% GST): ' + tot + '.',
      'Advance no.: ' + number,
      'Pay securely online here: ' + url,
      'We dispatch your product as soon as the payment is received. You get one full tax invoice when your request is closed.'
    ] : kind === 'logistics' ? [
      'As agreed, please pay the pickup and return delivery charges for your product. Total payable (incl. 18% GST): ' + tot + '.',
      'Advance no.: ' + number,
      'Pay securely online here: ' + url,
      'We book the pickup as soon as the payment is received. Service and spare-part charges (if any) are shared after our technician inspects the product. You get one full tax invoice when your request is closed.'
    ] : [
      'Your repair cost is ready. Total payable (incl. 18% GST): ' + tot + '.',
      'Advance no.: ' + number,
      'Pay securely online here: ' + url,
      'We dispatch your product as soon as the payment is received. You get one full tax invoice when your request is closed.'
    ]);
  }
  await srAddEvent(env.DB, claimId, { by, kind: 'payment_link',
    note: (isDeliveryLink ? 'Return delivery' : RP_STEP_NAME[kind]) + ' advance · ' + number + ' · ₹' + total.toFixed(2) + ' (₹' + amount.toFixed(2) + ' + GST) · ' + desc, emailed }, {});
  // WhatsApp payment_pickup / payment_repair with the Pay Now link (best effort)
  let wa = { sent: false };
  const tok = rpPayToken(url);
  if (tok) {
    const f = { 'Payment Amount': total.toFixed(2), 'Payment Token': tok };
    if (kind !== 'logistics' || selfShip) f['Repair Details'] = isDeliveryLink ? 'Return delivery charges' : (desc || 'Service & spare parts');
    try { wa = await srSendWhatsAppFollowup(env, row, kind === 'logistics' && !selfShip ? 'payment_pickup' : 'payment_repair', f, number, by); }
    catch (e) { wa = { sent: false, error: e.message }; }
  }
  return { ok: true, emailed, whatsapp: !!wa.sent, payment: await rpLatest(env.DB, claimId, kind) };
}

// POST ccPaymentFinal { claim_id } — the one tax invoice for the request.
// Needs Step 1 paid and no unpaid advance. Lines = every advance line; the paid
// advances are then applied so the invoice shows as paid. Safe to call again:
// if the invoice exists but advances aren't applied yet, it only applies them.
async function rpFinal(env, user, claimId) {
  if (!zbConfigured(env)) return { ok: false, error: 'Zoho Books is not connected on the Worker.' };
  await ensureRepairPaymentsTable(env.DB);
  const row = await env.DB.prepare('SELECT * FROM warranty_claims WHERE claim_id = ?').bind(claimId).first();
  if (!row) return { ok: false, error: 'No such request' };
  const by = (user && user.username) || 'unknown';

  // Bring advance statuses up to date first.
  const adv = [];
  for (const k of RP_KINDS) {
    let p = await rpLatest(env.DB, claimId, k);
    if (p && p.status === 'pending') { await rpCheckOne(env, p); p = await rpLatest(env.DB, claimId, k); }
    if (p && p.status !== 'void') adv.push(p);
  }
  if (adv.some(p => p.status !== 'skipped' && p.doc_type !== 'retainer')) return { ok: false, error: 'This request was billed the old way (normal invoices) — no final invoice needed.' };
  if (adv.some(p => p.status === 'pending')) return { ok: false, error: 'An advance link is still unpaid. Wait for the payment, or cancel that link first.' };
  const paid = adv.filter(p => p.status === 'paid');
  // Self-ship (14-Nov-2026): no pickup advance — any paid advance is enough.
  const selfShip = await srIsSelfShip(env.DB, row.case_id);
  if (selfShip ? !paid.length : !paid.some(p => p.kind === 'logistics'))
    return { ok: false, error: selfShip ? 'Nothing has been paid on this request — no final invoice needed.' : 'Step 1 (pickup & delivery) must be paid before the final invoice.' };

  const z = await rpZohoContext(env, row);
  if (z.error) return { ok: false, error: z.error };

  let fin = await rpLatest(env.DB, claimId, 'final');
  if (fin && fin.status === 'void') fin = null;
  if (!fin) {
    const lines = [];
    for (const p of paid) {
      let ls = [];
      try { ls = JSON.parse(p.lines_json || '[]'); } catch (e) { /* none */ }
      for (const l of ls) lines.push({ kind: p.kind, label: l.label, amount: Number(l.amount) });
    }
    const amount = Math.round(lines.reduce((t, l) => t + l.amount, 0) * 100) / 100;
    const inv = {
      customer_id: z.customerId, reference_number: claimId,
      place_of_supply: z.stateCode, gst_treatment: 'consumer',
      line_items: rpFinalLines(lines, row, claimId, env).map(l => ({ name: l.name, description: l.description,
        rate: l.amount, quantity: 1, hsn_or_sac: l.sac, tax_id: z.taxId })),
      notes: 'Tax invoice for service request ' + claimId + '. Advances received: ' + paid.map(p => p.invoice_number).join(', ') +
        '. Thank you for choosing TOMAHAWK® Tools.'
    };
    if (z.home) inv[z.home.idKey] = z.home.id;
    const created = (await rpPostFinalInvoice(env, inv)).invoice;
    try { await zbCall(env, 'POST', '/invoices/' + created.invoice_id + '/status/sent'); } catch (e) { /* applying credits still works on most orgs */ }
    await env.DB.prepare(`INSERT INTO repair_payments (claim_id, kind, doc_type, lines_json, zoho_invoice_id, invoice_number, amount, total, description, invoice_url, status, created_by)
      VALUES (?, 'final', 'invoice', ?, ?, ?, ?, ?, ?, ?, 'pending', ?)`)
      .bind(claimId, JSON.stringify(lines.map(l => ({ label: l.label, amount: l.amount }))), created.invoice_id, created.invoice_number || inv.invoice_number,
        amount, Number(created.total || 0), 'Final invoice · advances ' + paid.map(p => p.invoice_number).join(', '), created.invoice_url || '', by).run();
    await srAddEvent(env.DB, claimId, { by, kind: 'final_invoice',
      note: 'Final invoice ' + (created.invoice_number || inv.invoice_number) + ' · ₹' + Number(created.total || 0).toFixed(2) + ' (₹' + amount.toFixed(2) + ' + GST)' }, {});
    fin = await rpLatest(env.DB, claimId, 'final');
  }

  // Apply the advances (Zoho retainer payments) to the invoice.
  let applyError = null;
  try { await rpApplyAdvances(env, fin, z.customerId, paid); }
  catch (e) { applyError = e.message; console.error('rpApplyAdvances', claimId, e.message); }
  const st = await rpCheckOne(env, fin);
  if (st === 'paid' && fin.status !== 'paid' && row.email) {
    const f2 = await rpLatest(env.DB, claimId, 'final');
    if (f2 && f2.invoice_url) await srEmailCustomer(env, row, 'Your tax invoice', [
      'Your request is complete. Here is your tax invoice ' + f2.invoice_number + ' for ₹' + Number(f2.total || 0).toFixed(2) +
        ' (incl. 18% GST). The advances you paid are adjusted in full — nothing more to pay.',
      'View / download: ' + f2.invoice_url
    ]);
  }
  return { ok: true, ...(applyError ? { applyError: 'Invoice made, but applying the advances failed: ' + applyError + '. Click "Apply advances" to retry, or apply them in Zoho Books.' } : {}),
    payment: await rpLatest(env.DB, claimId, 'final') };
}

// POST ccPaymentSkipRepair { claim_id, reason, undo } — "Not repaired" (03-Nov-2026):
// after inspection there is no service charge, or the customer declined the
// repair. Step 2 is skipped (no link), dispatch unlocks, and the final invoice
// carries pickup & delivery only. Stored as a repair_payments row with
// status 'skipped' (doc_type 'none'); Undo voids it while no final invoice exists.
async function rpSkipRepair(env, user, claimId, reason, undo) {
  await ensureRepairPaymentsTable(env.DB);
  const row = await env.DB.prepare('SELECT claim_id FROM warranty_claims WHERE claim_id = ?').bind(claimId).first();
  if (!row) return { ok: false, error: 'No such request' };
  const by = (user && user.username) || 'unknown';
  const cur = await rpLatest(env.DB, claimId, 'repair');
  if (await rpLatest(env.DB, claimId, 'final')) return { ok: false, error: 'The final invoice is already made — change it in Zoho Books instead.' };
  if (await rpIsWaived(env.DB, claimId)) return { ok: false, error: 'This request is marked Free service — use Undo free service instead.' };
  if (undo) {
    if (!cur || cur.status !== 'skipped') return { ok: false, error: 'Step 2 is not marked "Not repaired".' };
    await env.DB.prepare("UPDATE repair_payments SET status = 'void', checked_at = datetime('now') WHERE id = ?").bind(cur.id).run();
    await srAddEvent(env.DB, claimId, { by, kind: 'note', note: '"Not repaired" undone — Step 2 open again' }, {});
    return { ok: true };
  }
  if (cur && cur.status === 'pending') return { ok: false, error: 'A Step 2 payment link is open — cancel it first.' };
  if (cur && cur.status === 'paid') return { ok: false, error: 'Step 2 is already paid.' };
  if (cur && cur.status === 'skipped') return { ok: true };
  const why = String(reason || '').replace(/\s+/g, ' ').trim().slice(0, 200);
  await env.DB.prepare(`INSERT INTO repair_payments (claim_id, kind, doc_type, lines_json, amount, total, description, status, created_by)
    VALUES (?, 'repair', 'none', '[]', 0, 0, ?, 'skipped', ?)`).bind(claimId, why || 'Not repaired', by).run();
  await srAddEvent(env.DB, claimId, { by, kind: 'note', note: 'Not repaired — Step 2 payment skipped' + (why ? ' · ' + why : '') }, {});
  return { ok: true };
}

// POST ccPaymentWaive { claim_id, reason, undo } — "Free service" (16-Nov-2026):
// exceptional SRN cases where we charge the customer nothing. ONLY Admin or
// Shikhar (same as refund approval). Stores 'skipped' rows (doc_type 'waived')
// for BOTH advances, so every existing payment lock (book pickup, repair done,
// send back, customer collects) treats them as settled and no final invoice is
// made (nothing paid). Needs no paid / pending advance and no final invoice.
// Undo voids both rows while that is still true.
async function rpIsWaived(DB, claimId) {
  for (const k of RP_KINDS) {
    const p = await rpLatest(DB, claimId, k);
    if (p && p.status === 'skipped' && p.doc_type === 'waived') return true;
  }
  return false;
}
async function rpWaive(env, user, claimId, reason, undo) {
  if (!canApproveRefund(user)) return { ok: false, forbidden: true, error: 'Only Admin or Shikhar can mark a request as Free service.' };
  await ensureRepairPaymentsTable(env.DB);
  const row = await env.DB.prepare('SELECT claim_id, warranty_status FROM warranty_claims WHERE claim_id = ?').bind(claimId).first();
  if (!row) return { ok: false, error: 'No such request' };
  if (srIsFree(row)) return { ok: false, error: 'This request is ' + (row.warranty_status === 'Delivery issue' ? 'a delivery issue' : 'under warranty') + ' — it is already free.' };
  if (await rpLatest(env.DB, claimId, 'final')) return { ok: false, error: 'The final invoice is already made — change it in Zoho Books instead.' };
  const by = (user && user.username) || 'unknown';
  const latest = {};
  for (const k of RP_KINDS) latest[k] = await rpLatest(env.DB, claimId, k);
  const waived = RP_KINDS.filter(k => latest[k] && latest[k].status === 'skipped' && latest[k].doc_type === 'waived');
  if (undo) {
    if (!waived.length) return { ok: false, error: 'This request is not marked Free service.' };
    for (const k of waived) await env.DB.prepare("UPDATE repair_payments SET status = 'void', checked_at = datetime('now') WHERE id = ?").bind(latest[k].id).run();
    await srAddEvent(env.DB, claimId, { by, kind: 'note', note: 'Free service undone — payments open again' }, {});
    return { ok: true };
  }
  if (waived.length) return { ok: true };
  for (const k of RP_KINDS) {
    const p = latest[k];
    if (p && p.status === 'paid') return { ok: false, error: 'A payment was already received on this request — refund it first (Razorpay), then mark it free.' };
    if (p && p.status === 'pending') return { ok: false, error: 'A payment link is open — cancel it under Payments first.' };
  }
  const why = String(reason || '').replace(/\s+/g, ' ').trim().slice(0, 200);
  if (!why) return { ok: false, error: 'Enter a reason for the free service.' };
  for (const k of RP_KINDS)
    await env.DB.prepare(`INSERT INTO repair_payments (claim_id, kind, doc_type, lines_json, amount, total, description, status, created_by)
      VALUES (?, ?, 'waived', '[]', 0, 0, ?, 'skipped', ?)`).bind(claimId, k, 'Free service · ' + why, by).run();
  await srAddEvent(env.DB, claimId, { by, kind: 'note', note: 'Free service — no charges for this request · ' + why }, {});
  return { ok: true };
}

// Final invoice layout (03-Nov-2026) — at most four lines, in this order:
//   1. Pickup Charges             (SAC 996812)
//   2. Delivery Charges           (SAC 996812)
//   3. Repair & Processing Fee    (SAC 998717)
//   4. Spare Parts Charges        (SAC 998717) — one line, parts listed in the description
// Any charge that doesn't match these goes on its own line after them.
function rpFinalLines(lines, row, claimId, env) {
  const ref = (row.product ? row.product + ' · ' : '') + claimId;
  const groups = { pickup: [], delivery: [], repair: [], parts: [] }, other = [];
  for (const l of lines) {
    const lbl = String(l.label || '');
    if (l.kind === 'logistics' && /pick/i.test(lbl)) groups.pickup.push(l);
    // Self-ship (14-Nov-2026): the return delivery can ride on the repair advance too
    else if (/deliver/i.test(lbl) && !/^spare part/i.test(lbl)) groups.delivery.push(l);
    else if (l.kind === 'repair' && /^spare part/i.test(lbl)) groups.parts.push(l);
    else if (l.kind === 'repair' && /service|repair|processing/i.test(lbl)) groups.repair.push(l);
    else other.push(l);
  }
  const sum = ls => Math.round(ls.reduce((t, l) => t + Number(l.amount || 0), 0) * 100) / 100;
  const inr = v => '₹' + Number(v).toFixed(2);
  const out = [];
  if (groups.pickup.length) out.push({ name: 'Pickup Charges', description: 'Pickup from customer · ' + claimId, amount: sum(groups.pickup), sac: rpLogisticsSac(env) });
  if (groups.delivery.length) out.push({ name: 'Delivery Charges', description: 'Return delivery to customer · ' + claimId, amount: sum(groups.delivery), sac: rpLogisticsSac(env) });
  if (groups.repair.length) out.push({ name: 'Repair & Processing Fee', description: ref, amount: sum(groups.repair), sac: ZB_SAC });
  if (groups.parts.length) out.push({ name: 'Spare Parts Charges',
    description: groups.parts.map(l => String(l.label).replace(/^spare part:\s*/i, '') + ' ' + inr(l.amount)).join(', ') + ' · ' + ref,
    amount: sum(groups.parts), sac: ZB_SAC });
  for (const l of other) out.push({ name: String(l.label).slice(0, 100), description: ref, amount: Number(l.amount),
    sac: l.kind === 'logistics' ? rpLogisticsSac(env) : ZB_SAC });
  return out.filter(l => l.amount > 0);
}

// Matches each paid advance to an unused retainer payment of the same
// customer (same amount first) and applies it to the final invoice.
// Every { payment_id, unused amount > 0 } found anywhere in a Zoho reply.
function rpFindPayments(obj) {
  const out = [], seen = new Set();
  const walk = o => {
    if (!o || typeof o !== 'object') return;
    if (Array.isArray(o)) { o.forEach(walk); return; }
    if (o.payment_id && !seen.has(String(o.payment_id))) {
      const left = Number(o.unused_amount != null ? o.unused_amount : (o.balance != null ? o.balance : 0));
      if (left > 0) { seen.add(String(o.payment_id)); out.push({ id: String(o.payment_id), left }); }
    }
    Object.values(o).forEach(walk);
  };
  walk(obj);
  return out;
}
async function rpApplyAdvances(env, fin, customerId, paid) {
  let inv = (await zbCall(env, 'GET', '/invoices/' + fin.zoho_invoice_id)).invoice || {};
  let due = Number(inv.balance || 0);
  if (!(due > 0)) return;
  // Zoho's reply shape for unused retainer payments isn't what its docs show
  // (unused_credits_receivable was not an array, 03-Nov-2026), so collect every
  // object with a payment_id anywhere in the reply. Fallback: the customer's
  // payments list (unused_amount > 0).
  const raw = await zbCall(env, 'GET', '/contacts/' + customerId + '/receivables/unusedretainerpayments');
  let unused = rpFindPayments(raw);
  let raw2 = null;
  if (!unused.length) {
    raw2 = await zbCall(env, 'GET', '/customerpayments', null, { customer_id: customerId });
    unused = rpFindPayments(raw2);
  }
  if (!unused.length) throw new Error('no unused advance payments found for this customer in Zoho · reply: ' +
    JSON.stringify(raw).slice(0, 400) + (raw2 ? ' · payments: ' + JSON.stringify(raw2).slice(0, 300) : ''));
  const apply = [];
  for (const p of paid) {
    if (!(due > 0)) break;
    const want = Number(p.total || 0);
    const hit = unused.find(u => Math.abs(u.left - want) < 0.01) || unused.find(u => u.left >= want - 0.01) || unused[0];
    if (!hit) break;
    const amt = Math.round(Math.min(hit.left, want || hit.left, due) * 100) / 100;
    if (!(amt > 0)) continue;
    apply.push({ payment_id: hit.id, amount_applied: amt });
    hit.left -= amt; due -= amt;
    if (hit.left < 0.01) unused.splice(unused.indexOf(hit), 1);
  }
  if (!apply.length) throw new Error('no unused advance payments found for this customer in Zoho');
  await zbCall(env, 'POST', '/invoices/' + fin.zoho_invoice_id + '/credits', { invoice_payments: apply, apply_creditnotes: [] });
}

// Latest payment row for a request — of one kind, or of any kind when kind is omitted.
async function rpLatest(DB, claimId, kind) {
  if (kind === 'final') return await DB.prepare("SELECT * FROM repair_payments WHERE claim_id = ? AND kind = 'final' ORDER BY id DESC LIMIT 1").bind(claimId).first();
  if (kind) return await DB.prepare("SELECT * FROM repair_payments WHERE claim_id = ? AND COALESCE(kind, 'repair') = ? ORDER BY id DESC LIMIT 1").bind(claimId, rpKind(kind)).first();
  return await DB.prepare("SELECT * FROM repair_payments WHERE claim_id = ? AND COALESCE(kind, 'repair') <> 'final' ORDER BY id DESC LIMIT 1").bind(claimId).first();
}

// Re-read one payment's document from Zoho; mark paid / void.
async function rpCheckOne(env, p) {
  const d = rpDoc(p);
  const inv = (await zbCall(env, 'GET', d.path + p.zoho_invoice_id))[d.key] || {};
  const st = String(inv.status || '').toLowerCase();
  let next = p.status;
  if (st === 'paid') next = 'paid';
  else if (st === 'void') next = 'void';
  await env.DB.prepare("UPDATE repair_payments SET status = ?, checked_at = datetime('now'), invoice_url = COALESCE(NULLIF(?, ''), invoice_url), total = COALESCE(?, total)" +
    (next === 'paid' && p.status !== 'paid' ? ", paid_at = datetime('now')" : '') + ' WHERE id = ?')
    .bind(next, inv.invoice_url || '', inv.total != null ? Number(inv.total) : null, p.id).run();
  const name = RP_STEP_NAME[p.kind || 'repair'] || 'Repair';
  if (next !== p.status && next === 'paid') {
    await srAddEvent(env.DB, p.claim_id, { by: 'system', kind: p.kind === 'final' ? 'final_invoice' : 'payment_received',
      note: p.kind === 'final'
        ? 'Final invoice ' + (p.invoice_number || '') + ' settled with the advances'
        : name + ' · ' + (p.invoice_number || '') + ' · ₹' + Number(inv.total || p.total || 0).toFixed(2) + ' paid' }, {});
  }
  if (next !== p.status && next === 'void') {
    await srAddEvent(env.DB, p.claim_id, { by: 'system', kind: 'payment_void', note: (p.invoice_number || '') + ' voided in Zoho' }, {});
  }
  return next;
}

// POST ccPaymentVoid { claim_id, kind } — cancel an unpaid advance link: voids
// it in Zoho (so the link stops working) and frees the step for a new one.
// The final invoice is never voided from here — do that in Zoho Books.
async function rpVoid(env, user, claimId, kind) {
  if (!zbConfigured(env)) return { ok: false, error: 'Zoho Books is not connected on the Worker.' };
  await ensureRepairPaymentsTable(env.DB);
  const p = kind
    ? await env.DB.prepare("SELECT * FROM repair_payments WHERE claim_id = ? AND COALESCE(kind, 'repair') = ? AND status = 'pending' ORDER BY id DESC LIMIT 1").bind(claimId, rpKind(kind)).first()
    : await env.DB.prepare("SELECT * FROM repair_payments WHERE claim_id = ? AND COALESCE(kind, 'repair') <> 'final' AND status = 'pending' ORDER BY id DESC LIMIT 1").bind(claimId).first();
  if (!p) return { ok: false, error: 'No unpaid payment link on this request.' };
  // Paid in the meantime? Never void a paid document from here.
  if ((await rpCheckOne(env, p)) !== 'pending') return { ok: false, error: 'This advance is no longer unpaid — click Refresh.' };
  await zbCall(env, 'POST', rpDoc(p).path + p.zoho_invoice_id + '/status/void');
  await env.DB.prepare("UPDATE repair_payments SET status = 'void', checked_at = datetime('now') WHERE id = ?").bind(p.id).run();
  await srAddEvent(env.DB, claimId, { by: (user && user.username) || 'unknown', kind: 'payment_void',
    note: (p.invoice_number || '') + ' cancelled (voided in Zoho)' }, {});
  return { ok: true };
}

// GET ccPaymentGet&claim_id=… (&refresh=1 re-checks Zoho first)
// Returns { payment (latest advance — older callers), payments: { logistics, repair, final } }.
async function rpGet(env, claimId, refresh) {
  await ensureRepairPaymentsTable(env.DB);
  let checkError = null;
  const kinds = [...RP_KINDS, 'final'];
  if (refresh && zbConfigured(env)) {
    for (const k of kinds) {
      const p = await rpLatest(env.DB, claimId, k);
      if (p && p.status === 'pending') { try { await rpCheckOne(env, p); } catch (e) { checkError = e.message; } }
    }
  }
  const payments = {};
  for (const k of kinds) payments[k] = (await rpLatest(env.DB, claimId, k)) || null;
  return { ok: true, payment: (await rpLatest(env.DB, claimId)) || null, payments, ...(checkError ? { checkError } : {}) };
}

// Cron (*/15): re-check pending payments, oldest check first.
async function rpCronCheck(env) {
  if (!zbConfigured(env)) return { checked: 0 };
  await ensureRepairPaymentsTable(env.DB);
  const rows = (await env.DB.prepare(
    "SELECT * FROM repair_payments WHERE status = 'pending' AND created_at > datetime('now', '-60 days') ORDER BY COALESCE(checked_at, '') ASC LIMIT 15"
  ).all()).results || [];
  let paid = 0;
  for (const p of rows) {
    try { if ((await rpCheckOne(env, p)) === 'paid') paid++; } catch (e) { console.error('repair payment check', p.claim_id, e.message); }
  }
  return { checked: rows.length, paid };
}

// ═══════════════════════════════════════════════════════════════════════
// OUT-OF-WARRANTY PICKUP + DELIVERY QUOTE (28-Oct-2026)
// ═══════════════════════════════════════════════════════════════════════
// GET ccLogisticsQuote&claim_id=… (&weight=g&length=&width=&height= cm to override)
// 1. Package size: Amazon catalog (Supabase amz_catalog packageDimensions /
//    packageWeight) for the request's ASIN — from the Amazon order, else the
//    ordered SKU via amz_listings. Team overrides win; missing → category-free default.
// 2. Chargeable weight = max(actual, L×W×H ÷ 5000), rounded up to 500 g.
// 3. Delhivery + Ekart estimates for both legs: pickup (customer → warehouse,
//    reverse) and return delivery (warehouse → customer, forward).
// 4. Suggested charge (before GST) = CHEAPEST courier's rate + ₹70 buffer on
//    EACH charge (Worker var LOGISTICS_BUFFER_RS) — 02-Dec-2026, was higher courier
//    + ₹70 split across both. The dashboard lets the team pick another courier.
// Couriers' own docs call these estimates — the team can edit before sending.
const LQ_DEFAULT = { length: 30, width: 20, height: 15, weight: 2000 };   // used when Amazon has no size

async function lqSupabase(env, path) {
  if (!env.SUPABASE_URL || !env.SUPABASE_SECRET_KEY) throw new Error('Supabase not configured on Worker');
  const r = await fetch(env.SUPABASE_URL.replace(/\/$/, '') + '/rest/v1/' + path, { headers: supabaseHeaders(env) });
  if (!r.ok) throw new Error('Supabase ' + path.split('?')[0] + ' ' + r.status);
  return r.json();
}
function lqCm(m) {
  if (!m || m.value == null) return null;
  const u = String(m.unit || '').toLowerCase(), v = Number(m.value);
  return u.startsWith('inch') ? v * 2.54 : u.startsWith('millim') ? v / 10 : u.startsWith('meter') ? v * 100 : v;
}
function lqGrams(m) {
  if (!m || m.value == null) return null;
  const u = String(m.unit || '').toLowerCase(), v = Number(m.value);
  return u.startsWith('kilo') ? v * 1000 : u.startsWith('pound') ? v * 453.592 : u.startsWith('ounce') ? v * 28.3495 : v;
}

// Find the ASIN + Amazon package size for a request (or null).
async function lqAmazonSize(env, row) {
  let asin = null;
  const oid = String(row.order_id || '').trim();
  if (/^\d{3}-\d{7}-\d{7}$/.test(oid)) {
    const it = await lqSupabase(env, 'amz_order_items?select=asin&amazon_order_id=eq.' + encodeURIComponent(oid) + '&limit=1');
    if (it[0] && it[0].asin) asin = it[0].asin;
  }
  if (!asin && row.order_skus) {
    const skus = String(row.order_skus).split(/[,;\s]+/).map(x => x.trim()).filter(x => x && !/^x\d+$/i.test(x)).slice(0, 5);   // "SKU x2, SKU2" → SKUs only
    if (skus.length) {
      const inList = skus.map(x => '"' + x.replace(/"/g, '') + '"').join(',');
      const ls = await lqSupabase(env, 'amz_listings?select=asin&seller_sku=in.(' + encodeURIComponent(inList) + ')&limit=1');
      if (ls[0] && ls[0].asin) asin = ls[0].asin;
    }
  }
  if (!asin) return null;
  const cat = await lqSupabase(env, 'amz_catalog?select=asin,title,dims:raw->packageDimensions,wt:raw->packageWeight&asin=eq.' + encodeURIComponent(asin) + '&limit=1');
  const c = cat[0];
  if (!c) return { asin, found: false };
  const d = Array.isArray(c.dims) ? c.dims[0] : c.dims, w = Array.isArray(c.wt) ? c.wt[0] : c.wt;
  const size = d ? { length: lqCm(d.length), width: lqCm(d.width), height: lqCm(d.height) } : null;
  const weight = lqGrams(w);
  if (!size || !size.length || !size.width || !size.height || !weight) return { asin, title: c.title, found: false };
  return { asin, title: c.title, found: true, length: size.length, width: size.width, height: size.height, weight };
}

async function lqDelhivery(env, pin, grams, direction) {
  if (!env.DELHIVERY_API_TOKEN) throw new Error('Delhivery token not set');
  const base = env.DELHIVERY_BASE_URL || 'https://track.delhivery.com';
  const originPin = env.DELHIVERY_ORIGIN_PIN || '421302';
  const params = new URLSearchParams({ md: 'S', ss: 'Delivered',
    d_pin: direction === 'reverse' ? originPin : pin, o_pin: direction === 'reverse' ? pin : originPin,
    cgm: String(grams), pt: 'Pre-paid' });
  if (env.DELHIVERY_PICKUP_LOCATION) params.set('cl', env.DELHIVERY_PICKUP_LOCATION);
  const r = await fetch(base + '/api/kinko/v1/invoice/charges/.json?' + params.toString(), { headers: { 'Authorization': 'Token ' + env.DELHIVERY_API_TOKEN } });
  const j = await r.json().catch(() => null);
  if (!r.ok) throw new Error('Delhivery ' + r.status);
  const e = Array.isArray(j) ? j[0] : j;
  const t = e && (e.total_amount != null ? e.total_amount : e.charge_amount);
  if (t == null) throw new Error('Delhivery gave no amount');
  return Number(t);
}
async function lqEkart(env, pin, dims, grams, direction) {
  if (!ekartConfigured(env)) throw new Error('Ekart credentials not set');
  const token = await getEkartToken(env);
  const r = await fetch(ekartBase(env) + '/data/pricing/estimate', {
    method: 'POST', headers: { 'Authorization': 'Bearer ' + token, 'Content-Type': 'application/json' },
    body: JSON.stringify({ billingClientType: 'EXISTING_CLIENT', shippingDirection: direction === 'reverse' ? 'REVERSE' : 'FORWARD',
      serviceType: 'SURFACE', pickupPincode: Number(env.EKART_PICKUP_PIN || 421302), dropPincode: Number(pin),
      weight: grams, length: Math.ceil(dims.length), width: Math.ceil(dims.width), height: Math.ceil(dims.height),
      invoiceAmount: 0, codAmount: 0 })
  });
  const j = await r.json().catch(() => null);
  if (!r.ok) throw new Error('Ekart ' + r.status);
  const t = j && (j.total != null ? j.total : j.totalAmount);
  if (t == null) throw new Error('Ekart gave no amount');
  return Number(t);
}

async function lqQuote(env, claimId, ov) {
  await ensureServiceRequestCols(env.DB);
  const row = await env.DB.prepare('SELECT * FROM warranty_claims WHERE claim_id = ?').bind(claimId).first();
  if (!row) return { ok: false, error: 'No such request' };
  const pin = String(row.pincode || '').trim();
  if (!/^\d{6}$/.test(pin)) return { ok: false, error: 'The request has no valid 6-digit pincode — fix the pickup address first.' };

  // Package size: team override → Amazon → default
  const num = v => { const n = Number(v); return n > 0 ? n : null; };
  let amz = null, amzError = null;
  try { amz = await lqAmazonSize(env, row); } catch (e) { amzError = e.message; }
  const base = amz && amz.found ? amz : LQ_DEFAULT;
  const dims = { length: num(ov.length) || base.length, width: num(ov.width) || base.width, height: num(ov.height) || base.height };
  const actual = num(ov.weight) || base.weight;
  const overridden = !!(num(ov.length) || num(ov.width) || num(ov.height) || num(ov.weight));
  const source = overridden ? 'team' : (amz && amz.found ? 'amazon' : 'default');
  const volumetric = dims.length * dims.width * dims.height / 5;   // grams (÷5000 cm³/kg)
  const chargeable = Math.ceil(Math.max(actual, volumetric) / 500) * 500;
  // Amazon sometimes lists a tiny size for a big tool — flag it so the team checks.
  const suspect = source === 'amazon' && (dims.length * dims.width * dims.height < 1000 || actual < 200);

  const legs = async (name, fn) => {
    const out = { courier: name };
    const [p, d] = await Promise.allSettled([fn('reverse'), fn('forward')]);
    out.pickup = p.status === 'fulfilled' ? p.value : null;
    out.delivery = d.status === 'fulfilled' ? d.value : null;
    out.error = [p, d].filter(x => x.status === 'rejected').map(x => x.reason.message).join('; ') || null;
    out.total = out.pickup != null && out.delivery != null ? Math.round((out.pickup + out.delivery) * 100) / 100 : null;
    return out;
  };
  const couriers = await Promise.all([
    legs('Delhivery', dir => lqDelhivery(env, pin, chargeable, dir)),
    legs('Ekart', dir => lqEkart(env, pin, dims, chargeable, dir))
  ]);
  // Quote on the CHEAPEST courier + the ₹ buffer on each leg (02-Dec-2026).
  // Buffer: Worker var LOGISTICS_BUFFER_RS (default 70).
  const ok = couriers.filter(c => c.total != null).sort((a, b) => a.total - b.total);
  const bufferRs = Number(env.LOGISTICS_BUFFER_RS || 70);
  const best = ok[0] || null;
  return { ok: true, pincode: pin, city: row.city || '', state: row.state || '',
    size: { ...dims, weight: Math.round(actual), volumetric: Math.round(volumetric), chargeable, source, suspect,
            asin: amz ? amz.asin : null, amazonFound: !!(amz && amz.found), amazonError: amzError },
    couriers, best: best ? best.courier : null, bufferRs,
    suggested: best ? { pickup: Math.ceil(best.pickup) + bufferRs, delivery: Math.ceil(best.delivery) + bufferRs } : null };
}

// ── Where is the linked pickup case? (reverse leg + its send-back leg) ──
// Self-ship case (14-Nov-2026): the customer sent the product themselves, so
// there is no pickup charge. Out of warranty: service & parts is paid first;
// the return delivery charge (kind 'logistics', -A) only if we deliver it back.
async function srIsSelfShip(DB, caseId) {
  if (!caseId) return false;
  const r = await DB.prepare("SELECT 1 FROM delhivery_orders WHERE order_id = ? AND courier = 'Self-ship' AND delhivery_ok = 1 LIMIT 1").bind(caseId).first();
  return !!r;
}

async function ccHandOver(env, user, oid) {
  const rv = await env.DB.prepare("SELECT * FROM delhivery_orders WHERE order_id = ? AND direction = 'reverse' AND delhivery_ok = 1").bind(oid).first();
  if (!rv) return { ok: false, error: 'No case with that Order ID' };
  if (rv.handed_over_at) return { ok: true, already: true };
  if (!rv.received_at) return { ok: false, error: 'Mark the parcel Received first' };
  if (!rv.repair_done_at) return { ok: false, error: 'Mark "Repair done" first' };
  if (rv.refunded_at || rv.resolution === 'refund') return { ok: false, error: 'This case is on the refund path.' };
  if (rv.linked_order_id) {
    const fw = await env.DB.prepare("SELECT track_stage, cancelled_at FROM delhivery_orders WHERE order_id = ? AND delhivery_ok = 1").bind(rv.linked_order_id).first();
    if (fw && !fw.cancelled_at && fw.track_stage !== 'Cancelled') return { ok: false, error: 'A send-back is already booked — cancel it first.' };
  }
  let claim = null;
  if (rv.claim_id) {
    await ensureRepairPaymentsTable(env.DB);
    claim = await env.DB.prepare('SELECT * FROM warranty_claims WHERE claim_id = ?').bind(rv.claim_id).first();
    if (claim && !srIsFree(claim)) {
      const rp = await rpLatest(env.DB, rv.claim_id, 'repair');
      if (!rp || !['paid', 'skipped'].includes(rp.status)) return { ok: false, error: 'The service & spare parts payment is not settled yet (Payments).' };
      // Customer collects (17-Nov-2026: any case, not only self-ship) — no return delivery is charged
      const dl = await rpLatest(env.DB, rv.claim_id, rv.courier === 'Self-ship' ? 'logistics' : 'delivery');
      if (dl && dl.status === 'pending') return { ok: false, error: 'A delivery payment link is open — cancel it under Payments first (no delivery when the customer collects).' };
      if (dl && dl.status === 'paid') return { ok: false, error: 'The customer already paid for delivery (' + (dl.invoice_number || '') + ') — book the send back instead.' };
    }
  }
  const by = (user && user.username) || 'unknown';
  await env.DB.prepare('UPDATE delhivery_orders SET handed_over_at = ?, handed_over_by = ? WHERE order_id = ?').bind(new Date().toISOString(), by, oid).run();
  const out = { ok: true };
  if (rv.claim_id) {
    await srAddEvent(env.DB, rv.claim_id, { by, kind: 'handed_over', note: 'Customer collected the product from us — case closed' },
      { status: 'closed', m_delivered_at: new Date().toISOString() });
    // Final invoice from whatever was paid (service & parts) — same as a send-back
    if (claim && !srIsFree(claim) && zbConfigured(env)) {
      const paid = (await env.DB.prepare("SELECT 1 FROM repair_payments WHERE claim_id = ? AND status = 'paid' AND doc_type = 'retainer' LIMIT 1").bind(rv.claim_id).first());
      if (paid && !(await rpLatest(env.DB, rv.claim_id, 'final'))) {
        try { const f = await rpFinal(env, user, rv.claim_id); if (!f.ok) out.finalError = f.error; else if (f.applyError) out.finalError = f.applyError; }
        catch (e) { out.finalError = e.message; }
      }
    }
    // WhatsApp "delivered" (+ invoice for SRN) right away (best effort)
    try { await srWaMilestones(env, rv.claim_id); } catch (e) { console.error('handover WhatsApp', e.message); }
  }
  return out;
}

async function srCaseLegs(DB, caseId) {
  if (!caseId) return { rev: null, fwd: null };
  const rev = await DB.prepare("SELECT order_id, waybill, courier, self_courier, track_stage, received_at, in_process_at, delivered_at, cancelled_at, linked_order_id, refunded_at, resolution, handed_over_at, created_at, direction, job_type FROM delhivery_orders WHERE order_id = ? AND delhivery_ok = 1 ORDER BY id DESC LIMIT 1").bind(caseId).first();
  let fwd = null;
  if (rev && rev.linked_order_id) {
    fwd = await DB.prepare("SELECT order_id, waybill, courier, track_stage, rtd_at, delivered_at, created_at FROM delhivery_orders WHERE order_id = ? AND delhivery_ok = 1 ORDER BY id DESC LIMIT 1").bind(rev.linked_order_id).first();
  }
  return { rev, fwd };
}

const SR_PICKED = ['Picked', 'In Transit', 'At Last Mile', 'Out For Delivery', 'Delivered'];

// Steps the customer sees. Never personal data (no name / phone / address).
function srSteps(row, legs) {
  const { rev, fwd } = legs;
  const ev = srEvents(row);
  const last = kind => { for (let i = ev.length - 1; i >= 0; i--) if (ev[i].kind === kind) return ev[i]; return null; };
  const steps = [{ key: 'received', state: 'done', at: row.created_at }];
  const st = row.status || 'new';
  if (st === 'not_covered') {
    steps.push({ key: 'not_covered', state: 'done', at: row.updated_at, note: (last('not_covered') || {}).note || null });
    return { steps, final: true };
  }
  if (st === 'waiting_customer') steps.push({ key: 'need_you', state: 'now', at: row.updated_at, note: (last('ask_info') || {}).note || null });
  else if (st === 'tip_sent') steps.push({ key: 'tip', state: 'now', at: row.updated_at, note: (last('tip') || {}).note || null });
  else if (st === 'quote_sent') steps.push({ key: 'quote', state: 'now', at: row.updated_at, note: (last('quote') || {}).note || null });
  else if (st === 'new') steps.push({ key: 'review', state: 'now' });
  if (st === 'closed' && !row.case_id) { steps.push({ key: 'resolved', state: 'done', at: row.updated_at }); return { steps, final: true }; }
  if (!row.case_id) {
    ['pickup', 'reached', 'repair', 'sent', 'delivered'].forEach(k => steps.push({ key: k, state: 'todo' }));
    return { steps, final: false };
  }
  const picked = rev && (SR_PICKED.includes(rev.track_stage) || rev.received_at);
  const reached = rev && (rev.received_at || rev.track_stage === 'Delivered');
  const sent = fwd && (fwd.rtd_at || (fwd.track_stage && !['Created', 'Cancelled'].includes(fwd.track_stage)));
  const delivered = fwd && fwd.track_stage === 'Delivered';
  const refunded = rev && rev.refunded_at;
  steps.push({ key: 'approved', state: 'done', at: (last('approve') || {}).at || row.updated_at });
  steps.push({ key: 'picked', state: picked ? 'done' : 'now', courier: rev && rev.courier || null, awb: rev && rev.waybill || null, stage: rev && rev.track_stage || null });
  steps.push({ key: 'reached', state: reached ? 'done' : (picked ? 'now' : 'todo'), at: rev && rev.received_at || null });
  if (refunded) { steps.push({ key: 'refunded', state: 'done', at: rev.refunded_at }); return { steps, final: true }; }
  if (rev && rev.handed_over_at) {   // customer collected it from us (14-Nov-2026)
    steps.push({ key: 'repair', state: 'done' });
    steps.push({ key: 'sent', state: 'done', note: 'Collected by you' });
    steps.push({ key: 'delivered', state: 'done', at: rev.handed_over_at, note: 'Collected by you' });
    return { steps, final: true };
  }
  steps.push({ key: 'repair', state: sent ? 'done' : (reached ? 'now' : 'todo') });
  steps.push({ key: 'sent', state: delivered ? 'done' : (sent ? 'now' : 'todo'), courier: fwd && fwd.courier || null, awb: sent ? fwd.waybill : null, stage: fwd && fwd.track_stage || null });
  steps.push({ key: 'delivered', state: delivered ? 'done' : 'todo', at: fwd && fwd.delivered_at || null });
  return { steps, final: !!delivered };
}

// Public: GET ?action=requestTrack&id=<WRN-/SRN-/NV- (older WN-/SN-/WC-)… or order ID>&phone=<10 digits>
async function srTrack(env, idRaw, phoneRaw) {
  await ensureServiceRequestCols(env.DB);
  const id = String(idRaw || '').trim().toUpperCase().replace(/[\s#]/g, '');
  const phone = String(phoneRaw || '').replace(/\D/g, '').slice(-10);
  if (!id || phone.length !== 10) return { ok: false, error: 'Enter your request ID (or order ID) and mobile number.' };
  const row = await env.DB.prepare(
    "SELECT * FROM warranty_claims WHERE (UPPER(claim_id) = ? OR UPPER(prev_claim_id) = ? OR order_key IN (?, ?)) AND phone = ? ORDER BY created_at DESC LIMIT 1"
  ).bind(id, id, id, normOrderId(idRaw), phone).first();
  if (!row) return { ok: false, notFound: true, error: 'We could not find a request with these details.' };
  const legs = await srCaseLegs(env.DB, row.case_id);
  const s = srSteps(row, legs);
  return { ok: true, claim_id: row.claim_id, product: row.product, created_at: row.created_at,
           status: row.status, steps: s.steps, final: s.final };
}

// ═══════════════════════════════════════════════════════════════════════
// TRACK MY ORDER — public, Shopify website orders (29-Oct-2026)
// ═══════════════════════════════════════════════════════════════════════
// Reads the Supabase mirror (shopify_orders / _order_items / _fulfillments).
// The mobile number must match shopify_orders.phone (10 digits, added to SK's
// sync for this page) — order numbers are sequential, so the number alone is
// never enough. Returns no name / address / price breakdown.
// Live courier stage comes from Delhivery / Ekart tracking (best effort).
// ══════════════════════════════════════════════════════════════════
// CANCEL MY ORDER (06-Nov-2026) — customer cancels on the Track Order page
// ══════════════════════════════════════════════════════════════════
// Needs Worker secrets SHOPIFY_CLIENT_ID + SHOPIFY_CLIENT_SECRET (Dev
// Dashboard app "Tomahawk Worker": read_orders, write_orders,
// read_fulfillments + protected customer data: phone/email) — or a legacy
// SHOPIFY_ADMIN_TOKEN — and plain var SHOPIFY_STORE. Until they exist this
// answers code 'not_configured' and nothing is cancelled.
// Rules:
//  - order number AND (mobile OR email) must match the Shopify order —
//    same "not found" answer for both, so nobody can probe order numbers
//  - refused once any fulfillment exists (parcel handed to the courier)
//  - cancels with restock + refund (refund is a no-op for unpaid COD)
//  - if Unicommerce already shows the package packed / manifested, it still
//    cancels but the team email says to hold the parcel and cancel the AWB
//  - every attempt that reaches Shopify is logged in D1 order_cancellations
const ORDER_CANCEL_REASONS = ['Ordered by mistake', 'Found a better price', 'Delivery is too late', 'Changed my mind', 'Other'];
const UC_PACKED_STATES = ['PACKED', 'READY_TO_SHIP', 'MANIFESTED', 'DISPATCHED', 'SHIPPED', 'DELIVERED'];

// Dev Dashboard apps (2026+) have no permanent token: the Worker swaps
// SHOPIFY_CLIENT_ID + SHOPIFY_CLIENT_SECRET for a ~24 h token (client
// credentials grant) and caches it in D1 until shortly before it expires.
// A plain SHOPIFY_ADMIN_TOKEN secret, if set, still wins.
function shopifyStore(env) {
  return String(env.SHOPIFY_STORE || 'tomahawk-tools.myshopify.com').replace(/^https?:\/\//, '').replace(/\/$/, '');
}
function shopifyConfigured(env) {
  return !!(env.SHOPIFY_ADMIN_TOKEN || (env.SHOPIFY_CLIENT_ID && env.SHOPIFY_CLIENT_SECRET));
}
async function shopifyToken(env) {
  if (env.SHOPIFY_ADMIN_TOKEN) return env.SHOPIFY_ADMIN_TOKEN;
  await env.DB.prepare('CREATE TABLE IF NOT EXISTS shopify_token (id INTEGER PRIMARY KEY, token TEXT, expires_at INTEGER)').run();
  const now = Math.floor(Date.now() / 1000);
  const row = await env.DB.prepare('SELECT token, expires_at FROM shopify_token WHERE id = 1').first();
  if (row && row.token && row.expires_at > now + 300) return row.token;
  const r = await fetch('https://' + shopifyStore(env) + '/admin/oauth/access_token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'client_credentials', client_id: env.SHOPIFY_CLIENT_ID, client_secret: env.SHOPIFY_CLIENT_SECRET })
  });
  const j = await r.json().catch(() => null);
  if (!r.ok || !j || !j.access_token) throw new Error('Shopify token ' + r.status + ' ' + JSON.stringify(j).slice(0, 200));
  await env.DB.prepare('INSERT OR REPLACE INTO shopify_token (id, token, expires_at) VALUES (1, ?, ?)')
    .bind(j.access_token, now + (Number(j.expires_in) || 3600)).run();
  return j.access_token;
}

async function shopifyGql(env, query, variables) {
  const store = shopifyStore(env);
  const ver = env.SHOPIFY_API_VERSION || '2026-10';
  const r = await fetch('https://' + store + '/admin/api/' + ver + '/graphql.json', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Shopify-Access-Token': await shopifyToken(env) },
    body: JSON.stringify({ query, variables: variables || {} })
  });
  const j = await r.json().catch(() => null);
  if (!r.ok || !j || (j.errors && j.errors.length)) {
    throw new Error('Shopify ' + r.status + ' ' + JSON.stringify((j && j.errors) || j).slice(0, 300));
  }
  return j.data;
}

// Live access scopes of the Shopify app + whether Walk-in Sale can work.
async function shopifyScopes(env) {
  if (!shopifyConfigured(env)) return { ok: false, code: 'not_configured', error: 'Shopify not configured on the Worker' };
  if (!env.SHOPIFY_ADMIN_TOKEN) {
    await env.DB.prepare('CREATE TABLE IF NOT EXISTS shopify_token (id INTEGER PRIMARY KEY, token TEXT, expires_at INTEGER)').run();
    await env.DB.prepare('DELETE FROM shopify_token WHERE id = 1').run(); // force a fresh token
  }
  const d = await shopifyGql(env, '{ currentAppInstallation { accessScopes { handle } } }');
  const scopes = ((d.currentAppInstallation && d.currentAppInstallation.accessScopes) || []).map(x => x.handle).sort();
  const need = ['write_draft_orders', 'read_products'];
  const has = h => scopes.includes(h) || (h.startsWith('read_') && scopes.includes('write_' + h.slice(5)));
  const missing = need.filter(h => !has(h));
  return { ok: true, walk_in_ready: missing.length === 0, missing, scopes };
}

async function orderCancel(env, b) {
  const num = String(b.order || '').replace(/\D/g, '');
  const phone = normPhone(b.phone);
  const email = String(b.email || '').trim().toLowerCase();
  const reason = ORDER_CANCEL_REASONS.includes(b.reason) ? b.reason : '';
  const note = String(b.note || '').trim().slice(0, 300);
  if (!num || num.length > 10 || (!phone && !validEmail(email))) {
    return { ok: false, code: 'bad_input', error: 'Enter your order number and the mobile number or email used on the order.' };
  }
  if (!reason) return { ok: false, code: 'bad_input', error: 'Please choose why you want to cancel.' };
  if (reason === 'Other' && !note) return { ok: false, code: 'bad_input', error: 'Please tell us why you want to cancel.' };
  if (!shopifyConfigured(env)) {
    return { ok: false, status: 503, code: 'not_configured', error: "Online cancellation isn't available yet — please chat with us on WhatsApp." };
  }

  // 1. Find the order and check the customer
  const data = await shopifyGql(env, `query($q: String!) {
    orders(first: 5, query: $q) { nodes {
      id name cancelledAt email phone displayFinancialStatus paymentGatewayNames
      totalPriceSet { shopMoney { amount } }
      shippingAddress { phone } billingAddress { phone }
      fulfillments(first: 10) { status }
    } } }`, { q: 'name:' + num });
  const o = ((data && data.orders && data.orders.nodes) || []).find(x => String(x.name).replace(/\D/g, '') === num);
  const notFound = { ok: false, status: 404, code: 'not_found', error: "We couldn't find an order with these details. Check the order number and the mobile number or email used on the order." };
  if (!o) return notFound;
  const phones = [o.phone, o.shippingAddress && o.shippingAddress.phone, o.billingAddress && o.billingAddress.phone].map(normPhone).filter(Boolean);
  const match = (phone && phones.includes(phone)) || (email && String(o.email || '').toLowerCase() === email);
  if (!match) return notFound;

  const isCod = (o.paymentGatewayNames || []).some(g => /cod|cash on delivery/i.test(g));
  const amount = Number(o.totalPriceSet && o.totalPriceSet.shopMoney && o.totalPriceSet.shopMoney.amount) || 0;
  const payment = isCod ? 'cod' : 'prepaid';
  if (o.cancelledAt) return { ok: true, already: true, order: o.name, payment, amount };

  // 2. Too late? Any live fulfillment = parcel handed to the courier.
  if ((o.fulfillments || []).some(f => String(f.status || '').toUpperCase() !== 'CANCELLED')) {
    return { ok: false, status: 409, code: 'already_picked', error: "Sorry, your parcel has already been handed to the courier and can't be cancelled here. Please chat with us on WhatsApp." };
  }

  // 3. Has the warehouse already packed it? (Unicommerce mirror, ~15 min old — warning only)
  let ucState = '';
  try {
    if (env.SUPABASE_URL && env.SUPABASE_SECRET_KEY) {
      const sb = env.SUPABASE_URL.replace(/\/$/, '') + '/rest/v1/';
      const codes = ['%23' + num, num].join(',');
      const ords = await (await fetch(sb + 'uc_orders?select=code&channel=ilike.*shopify*&display_order_code=in.(' + codes + ')&limit=3', { headers: supabaseHeaders(env) })).json();
      if (Array.isArray(ords) && ords.length) {
        const items = await (await fetch(sb + 'uc_order_items?select=shipping_package_status&sale_order_code=in.(' +
          ords.map(x => encodeURIComponent(x.code)).join(',') + ')', { headers: supabaseHeaders(env) })).json();
        ucState = (Array.isArray(items) ? items : []).map(x => String(x.shipping_package_status || '').toUpperCase())
          .find(st => UC_PACKED_STATES.includes(st)) || '';
      }
    }
  } catch (e) { console.warn('orderCancel UC check', e.message); }

  // 4. Cancel in Shopify
  const staffNote = 'Cancelled by customer on Track Order page — ' + reason + (note ? ': ' + note : '');
  const res = await shopifyGql(env, `mutation($id: ID!, $note: String) {
    orderCancel(orderId: $id, reason: CUSTOMER, refund: true, restock: true, notifyCustomer: true, staffNote: $note) {
      job { id } orderCancelUserErrors { field message code }
    } }`, { id: o.id, note: staffNote });
  const errs = (res && res.orderCancel && res.orderCancel.orderCancelUserErrors) || [];

  await env.DB.prepare(`CREATE TABLE IF NOT EXISTS order_cancellations (
    id INTEGER PRIMARY KEY AUTOINCREMENT, order_name TEXT, shopify_id TEXT, payment TEXT, amount REAL,
    reason TEXT, note TEXT, uc_state TEXT, ok INTEGER, error TEXT, created_at TEXT DEFAULT (datetime('now'))
  )`).run();
  await env.DB.prepare('INSERT INTO order_cancellations (order_name, shopify_id, payment, amount, reason, note, uc_state, ok, error) VALUES (?,?,?,?,?,?,?,?,?)')
    .bind(o.name, o.id, payment, amount, reason, note, ucState, errs.length ? 0 : 1, errs.map(e => e.message).join('; ')).run();

  if (errs.length) {
    console.error('orderCancel userErrors', o.name, JSON.stringify(errs));
    return { ok: false, status: 409, code: 'cancel_failed', error: "We couldn't cancel this order online — please chat with us on WhatsApp and we'll do it for you." };
  }

  // 5. Tell the team straight away (never blocks the customer's answer).
  //    Email alert is OFF (CC_ORDER_EMAILS_ON) — no recipients since 20-Nov-2026.
  if (CC_ORDER_EMAILS_ON) try {
    const warn = ucState ? '⚠️ ALREADY ' + ucState + ' in Unicommerce — HOLD THE PARCEL and cancel the AWB / sale order.\n\n' : '';
    await sendGmailMessage(env, {
      to: CC_ORDER_EMAIL_TEST_MODE ? CC_ORDER_EMAIL_TEST_TO : CC_ORDER_EMAIL_TO,
      subject: (ucState ? '⚠️ HOLD PARCEL · ' : '') + 'Order cancelled by customer · ' + o.name + ' · ' + (isCod ? 'COD' : 'Prepaid') + ' · ₹' + amount,
      text: warn + [
        'Order    : ' + o.name,
        'Payment  : ' + (isCod ? 'COD' : 'Prepaid — refund started in Shopify'),
        'Amount   : ₹' + amount,
        'Reason   : ' + reason + (note ? ' — ' + note : ''),
        'UC status: ' + (ucState || 'not packed yet (as of last sync)'), '',
        'Cancelled in Shopify (restocked). Please make sure the sale order is also cancelled in Unicommerce.'
      ].join('\n')
    });
  } catch (e) { console.error('orderCancel team email failed', o.name, e.message); }

  return { ok: true, order: o.name, payment, amount,
    message: 'Your order has been cancelled.' + (isCod ? '' : ' Your refund will be processed within 7–10 working days.') };
}

async function orderTrack(env, orderRaw, phoneRaw) {
  const num = String(orderRaw || '').replace(/\D/g, '');
  const phone = normPhone(phoneRaw);
  if (!num || num.length > 10 || !phone) return { ok: false, error: 'Enter your order number (e.g. #2940) and the mobile number used on the order.' };
  if (!env.SUPABASE_URL || !env.SUPABASE_SECRET_KEY) throw new Error('Supabase not configured on Worker');
  const sb = env.SUPABASE_URL.replace(/\/$/, '') + '/rest/v1/';
  const get = async path => {
    const r = await fetch(sb + path, { headers: supabaseHeaders(env) });
    if (!r.ok) { const t = await r.text(); const e = new Error('Supabase ' + r.status + ' ' + t.slice(0, 160)); e.missingCol = /column .* does not exist|42703/.test(t); throw e; }
    return r.json();
  };
  // Until SK's sync adds shopify_orders.phone, the mobile can't be checked.
  // In that "limited" mode we still answer, but hide the AWB, tracking link,
  // order value and payment so a guessed order number reveals only status +
  // product. Full details switch on by themselves once the column exists.
  const sel = 'order_id,name,created_at,financial_status,fulfillment_status,cancelled_at,is_cod,current_total_price';
  const q = '&name=eq.' + encodeURIComponent('#' + num) + '&limit=1';
  let orders, phoneCheck = true;
  try { orders = await get('shopify_orders?select=' + sel + ',phone' + q); }
  catch (e) {
    if (!e.missingCol) throw e;
    phoneCheck = false;
    orders = await get('shopify_orders?select=' + sel + q);
  }
  const o = orders[0];
  // Same answer for "no such order" and "wrong mobile" — never confirm an order exists.
  const mismatch = { ok: false, notFound: true, error: 'We could not find an order with these details. Check the order number and the mobile number used while ordering.' };
  if (!o) return mismatch;
  if (phoneCheck && normPhone(o.phone) !== phone) return mismatch;

  const [items, fuls] = await Promise.all([
    get('shopify_order_items?select=title,variant_title,quantity,current_quantity,fulfillment_status&order_id=eq.' + o.order_id),
    get('shopify_fulfillments?select=status,shipment_status,courier,tracking_number,tracking_url,created_at&order_id=eq.' + o.order_id + '&order=created_at.desc')
  ]);
  const shipments = [];
  for (const f of fuls.filter(x => String(x.status || '').toLowerCase() !== 'cancelled')) {
    const awb = String(f.tracking_number || '').trim();
    const courier = /ekart/i.test(f.courier || '') ? 'Ekart' : /delhivery/i.test(f.courier || '') ? 'Delhivery' : (f.courier || '');
    const sh = { courier, awb, shipped_at: f.created_at, stage: null, status: null, location: null, updated_at: null, delivered_at: null,
      track_url: courier === 'Delhivery' && awb ? 'https://www.delhivery.com/track-v2/package/' + encodeURIComponent(awb)
               : courier === 'Ekart' && awb ? 'https://ekartlogistics.com/shipmenttrack/' + encodeURIComponent(awb) : (f.tracking_url || null) };
    try {
      if (courier === 'Delhivery' && /^\d{6,20}$/.test(awb) && env.DELHIVERY_API_TOKEN) {
        const base = env.DELHIVERY_BASE_URL || 'https://track.delhivery.com';
        const r = await fetch(base + '/api/v1/packages/json/?waybill=' + awb, { headers: { 'Authorization': 'Token ' + env.DELHIVERY_API_TOKEN } });
        const j = await r.json().catch(() => null);
        const s = j && j.ShipmentData && j.ShipmentData[0] && j.ShipmentData[0].Shipment;
        if (s) {
          const d = deriveDelhiveryStage(s, 'forward'), st = s.Status || {};
          Object.assign(sh, { stage: d.stage, status: st.Status || '', location: st.StatusLocation || '', updated_at: st.StatusDateTime || null,
            delivered_at: delhiveryDeliveredAt(s, d.stage) || null });
        }
      } else if (courier === 'Ekart' && /^[A-Za-z0-9]{6,40}$/.test(awb)) {
        const r = await fetch(ekartBase(env) + '/api/v1/track/' + awb);
        const j = await r.json().catch(() => null);
        const tr = j && j.track;
        if (tr) {
          const d = deriveEkartStage(tr, 'forward'), last = (tr.details || [])[0] || {};
          Object.assign(sh, { stage: d.stage, status: tr.status || '', location: last.location || '', updated_at: last.ctime || last.time || null,
            delivered_at: ekartDeliveredAt(tr, d.stage) || null });
        }
      }
    } catch (e) { console.warn('orderTrack live track', courier, awb, e.message); }
    shipments.push(sh);
  }

  // One headline status for the customer
  const stages = shipments.map(x => x.stage).filter(Boolean);
  let status;
  if (o.cancelled_at) status = 'Cancelled';
  else if (shipments.length && stages.length === shipments.length && stages.every(x => x === 'Delivered')) status = 'Delivered';
  else if (stages.some(x => x === 'RTO')) status = 'Returning to us';
  else if (stages.some(x => /out for delivery/i.test(x))) status = 'Out for delivery';
  else if (stages.length && stages.every(x => x === 'Created' || x === 'Out For Pickup')) status = 'Packed';   // label made, courier not yet collected
  else if (shipments.length) status = 'Shipped';
  else status = 'Order confirmed';   // placed, not yet packed / handed to courier

  if (!phoneCheck) shipments.forEach(x => { x.awb = null; x.track_url = null; x.location = null; });
  return { ok: true, limited: !phoneCheck, order: o.name, placed_at: o.created_at, status, cancelled_at: o.cancelled_at || null,
    payment: !phoneCheck ? null : o.is_cod ? 'Cash on delivery' : (String(o.financial_status || '').toLowerCase() === 'paid' ? 'Paid online' : 'Payment ' + (o.financial_status || 'pending')),
    total: phoneCheck && o.current_total_price != null ? Number(o.current_total_price) : null,
    items: items.filter(i => (i.current_quantity == null ? i.quantity : i.current_quantity) > 0)
      .map(i => ({ title: i.title + (i.variant_title ? ' — ' + i.variant_title : ''), qty: i.current_quantity == null ? i.quantity : i.current_quantity })),
    shipments };
}

// Cron: email the customer when the courier / warehouse moves their case on.
// Each milestone is emailed once (m_*_at columns).
async function srMilestoneEmails(env) {
  if (!SR_CUSTOMER_EMAILS) return { checked: 0, sent: 0, disabled: true };
  await ensureServiceRequestCols(env.DB);
  const rows = (await env.DB.prepare(
    "SELECT * FROM warranty_claims WHERE case_id IS NOT NULL AND status = 'approved' AND m_delivered_at IS NULL ORDER BY created_at DESC LIMIT 40"
  ).all()).results || [];
  let sent = 0;
  for (const row of rows) {
    const { rev, fwd } = await srCaseLegs(env.DB, row.case_id);
    if (!rev) continue;
    const todo = [];
    if (!row.m_picked_at && (SR_PICKED.includes(rev.track_stage) || rev.received_at))
      todo.push(['m_picked_at', 'Picked up', ['The courier has collected your product. It is on its way to our service centre.']]);
    if (!row.m_received_at && rev.received_at)
      todo.push(['m_received_at', 'It has reached us', ['Your product has reached our service centre. Our technical team will now check and repair it (usually 5 to 7 working days).']]);
    if (!row.m_sent_at && fwd && (fwd.rtd_at || (fwd.track_stage && !['Created', 'Cancelled'].includes(fwd.track_stage))))
      todo.push(['m_sent_at', 'On its way back to you', ['Your product is on its way back to you.',
        'Courier: ' + (fwd.courier || 'Delhivery') + (fwd.waybill ? ' · tracking no. ' + fwd.waybill : '')]]);
    if (!row.m_delivered_at && fwd && fwd.track_stage === 'Delivered')
      todo.push(['m_delivered_at', 'Delivered', ['Your product has been delivered. We hope it is working perfectly.',
        'If anything is still not right, WhatsApp us at ' + SR_HELP_WHATSAPP + '.']]);
    for (const [col, subject, lines] of todo) {
      const emailed = await srEmailCustomer(env, row, subject, lines);
      await srAddEvent(env.DB, row.claim_id, { by: 'system', kind: col.slice(2, -3), emailed }, { [col]: new Date().toISOString() });
      sent++;
    }
    if (fwd && fwd.track_stage === 'Delivered')
      await env.DB.prepare("UPDATE warranty_claims SET status = 'closed' WHERE claim_id = ?").bind(row.claim_id).run();
  }
  return { checked: rows.length, sent };
}

// ══ CUSTOMER CARE CHANGE COUNTER (03-Nov-2026) ═══════════════════════
// The Dashboard asks "anything changed?" every 15 s (ccVersion = one row read)
// and only reloads its lists when the number moved. SQLite triggers bump the
// counter on ANY insert/update/delete of requests, shipments or payments —
// team actions, courier tracking, payment checks, even edits made directly
// in D1 — so no code path can forget to bump it.
let CC_TRIGGERS_READY = false;
const CC_WATCHED_TABLES = ['warranty_claims', 'delhivery_orders', 'repair_payments'];
async function ensureCcChangeCounter(DB) {
  if (CC_TRIGGERS_READY) return;
  await DB.prepare('CREATE TABLE IF NOT EXISTS cc_changes (k TEXT PRIMARY KEY, v INTEGER NOT NULL DEFAULT 0)').run();
  await DB.prepare("INSERT OR IGNORE INTO cc_changes (k, v) VALUES ('cc', 0)").run();
  for (const tbl of CC_WATCHED_TABLES) {
    for (const ev of ['INSERT', 'UPDATE', 'DELETE']) {
      try {
        await DB.prepare(`CREATE TRIGGER IF NOT EXISTS cc_bump_${tbl}_${ev.toLowerCase()} AFTER ${ev} ON ${tbl}
          BEGIN UPDATE cc_changes SET v = v + 1 WHERE k = 'cc'; END`).run();
      } catch (e) { console.error('cc trigger ' + tbl + ' ' + ev + ':', e.message); /* table not created yet — retried next isolate */ }
    }
  }
  CC_TRIGGERS_READY = true;
}
async function ccVersion(DB) {
  await ensureCcChangeCounter(DB);
  const row = await DB.prepare("SELECT v FROM cc_changes WHERE k = 'cc'").first();
  return row ? Number(row.v) : 0;
}

async function ensureWarrantyClaimsTable(DB) {
  await DB.prepare(`CREATE TABLE IF NOT EXISTS warranty_claims (
    claim_id TEXT PRIMARY KEY, created_at TEXT DEFAULT (datetime('now')),
    order_id TEXT, order_key TEXT, platform TEXT, product TEXT,
    name TEXT, phone TEXT, email TEXT,
    issue_type TEXT, description TEXT,
    address TEXT, pincode TEXT, city TEXT, state TEXT,
    warranty_status TEXT, order_date TEXT, warranty_until TEXT, order_skus TEXT,
    file_count INTEGER, emailed_at TEXT, status TEXT DEFAULT 'new', ip TEXT
  )`).run();
}

function claimErr(msg) { const e = new Error(msg); e.userError = true; return e; }

// Request ID prefix by warranty status (SK 15-Oct-2026; renamed 22-Oct-2026):
//   WRN- Under warranty · SRN- Out of warranty · NV- Order not verified / Order cancelled
// Older requests keep their WN- / SN- (and WC-) IDs — lookups match the full ID.
function srIdPrefix(warrantyStatus) {
  if (warrantyStatus === 'Under warranty') return 'WRN';
  if (warrantyStatus === 'Out of warranty') return 'SRN';
  return 'NV';
}

// Today's IST date as YYMMDD.
function istYYMMDD() {
  const ist = new Date(Date.now() + 5.5 * 3600 * 1000).toISOString();
  return ist.slice(2, 4) + ist.slice(5, 7) + ist.slice(8, 10);
}

// Request IDs share ONE running number per day across all types (21-Nov-2026):
//   SRN-261121-01, WRN-261121-02, SRN-261121-03, DRN-261121-04, NV-261121-05 …
// Returns the next free number for that date (highest used today + 1).
// prev_claim_id is checked too, so a number freed by a type change is never reused.
async function nextSharedClaimNumber(DB, datePart) {
  const rows = await DB.prepare('SELECT claim_id, prev_claim_id FROM warranty_claims WHERE claim_id LIKE ? OR prev_claim_id LIKE ?')
    .bind('%-' + datePart + '-%', '%-' + datePart + '-%').all();
  const re = new RegExp('^[A-Z]+-' + datePart + '-(\\d+)$');
  let max = 0;
  for (const r of rows.results || []) {
    for (const id of [r.claim_id, r.prev_claim_id]) {
      const m = String(id || '').match(re);
      if (m) max = Math.max(max, parseInt(m[1], 10));
    }
  }
  return max + 1;
}

// When a request changes type (NV → WRN/SRN, DRN → WRN/SRN) it keeps its
// number and only the prefix changes: NV-261121-05 → WRN-261121-05.
// Older days may have the same number under two prefixes; if the kept ID is
// already taken, fall back to the next free shared number.
async function typeChangeIdCandidates(DB, prefix, oldId) {
  const parts = String(oldId).split('-');
  const datePart = parts[1] || istYYMMDD();
  const keep = parts[2] && /^\d+$/.test(parts[2]) ? prefix + '-' + datePart + '-' + parts[2] : null;
  let n = await nextSharedClaimNumber(DB, datePart);
  const out = keep ? [keep] : [];
  while (out.length < 5) out.push(prefix + '-' + datePart + '-' + String(n++).padStart(2, '0'));
  return out;
}

// Make a <prefix>-YYMMDD-NN ID and run the INSERT built by makeStmt(id).
// Two submissions at the same moment can pick the same NN; on a duplicate
// key we simply try the next number (up to 5 times) instead of failing.
async function insertWithSerialId(DB, prefix, table, col, makeStmt) {
  const base = prefix + '-' + istYYMMDD() + '-';
  let n;
  if (table === 'warranty_claims') {
    // Requests share one daily counter across SRN/WRN/DRN/NV (21-Nov-2026)
    n = await nextSharedClaimNumber(DB, istYYMMDD());
  } else {
    const cnt = await DB.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE ${col} LIKE ?`).bind(base + '%').first();
    n = ((cnt && cnt.n) || 0) + 1;
  }
  for (let attempt = 0; attempt < 5; attempt++, n++) {
    const id = base + String(n).padStart(2, '0');
    try { await makeStmt(id).run(); return id; }
    catch (e) { if (!/UNIQUE|PRIMARY KEY|constraint/i.test(e.message || '')) throw e; }
  }
  throw new Error('Could not allocate a ' + prefix + ' ID after 5 tries');
}

// ── Customer phone / email checks (28-Oct-2026) ──
// Phone: strip a leading +91 / 91 / 0, then it must be exactly 10 digits starting 6–9.
// Extra digits are rejected (we used to keep only the last 10). Returns '' if invalid.
function normPhone(raw) {
  let d = String(raw == null ? '' : raw).replace(/\D/g, '');
  if (d.length === 12 && d.startsWith('91')) d = d.slice(2);
  else if (d.length === 11 && d.startsWith('0')) d = d.slice(1);
  return /^[6-9]\d{9}$/.test(d) ? d : '';
}
// Email: name@domain.ext — no spaces, ending of 2+ letters.
function validEmail(e) { return /^[^@\s]+@[^@\s.]+(\.[^@\s.]+)*\.[a-z]{2,}$/i.test(e); }

// ── "Request received" email to the customer (29-Oct-2026) ──
// Sent from a no-reply address through Resend (Worker secret RESEND_API_KEY,
// domain tomahawk.tools verified in Resend). NO Gmail fallback (05-Nov-2026):
// customer emails must never go out from a personal mailbox. If Resend
// refuses (domain not verified, key missing) the send throws, the caller
// logs it, and the request itself still goes through.
const SR_NOREPLY_FROM = 'Tomahawk Tools <no-reply@tomahawk.tools>';
async function sendNoReplyEmail(env, { to, subject, text, html }) {
  if (!env.RESEND_API_KEY) throw new Error('RESEND_API_KEY Worker secret missing — customer email not sent');
  const res = await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + env.RESEND_API_KEY, 'Content-Type': 'application/json' },
    body: JSON.stringify({ from: env.SR_EMAIL_FROM || SR_NOREPLY_FROM, to: [to], subject, text, html })
  });
  if (!res.ok) throw new Error('Resend refused (' + res.status + '): ' + (await res.text().catch(() => '')).slice(0, 200));
  return 'no-reply';
}
function fmtDateIN(iso) {
  if (!iso) return '';
  const [y, m, d] = String(iso).slice(0, 10).split('-').map(Number);
  return d + ' ' + ['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'][m - 1] + ' ' + y;
}
async function srSendReceivedEmail(env, r) {
  const first = String(r.name || '').trim().split(/\s+/)[0] || 'there';
  const warrantyLine = r.drn ? 'Delivered on ' + fmtDateIN(r.delivered) :
    r.warrantyStatus === 'Under warranty' ? 'Under warranty until ' + fmtDateIN(r.until) :
    r.warrantyStatus === 'Out of warranty' ? 'Outside the 6-month warranty (ended ' + fmtDateIN(r.until) + '). Repair is chargeable; we will share the cost before doing anything.' :
    r.warrantyStatus === 'Order cancelled' ? 'This order shows as cancelled in our records. Our team will check and get back to you.' :
    'We are verifying your order details.';
  const trackUrl = SR_TRACK_URL + '?id=' + encodeURIComponent(r.claimId);
  const subject = "We've received your request · " + r.claimId;
  const text = [
    'Hi ' + first + ',', '',
    r.drn ? "We've received your delivery issue report." : "We've received your service request.", '',
    'Request ID : ' + r.claimId,
    'Product    : ' + (r.product || '-'),
    'Order ID   : ' + (r.orderId || '-'),
    'Issue      : ' + (r.issue || '-'),
    (r.drn ? 'Delivery   : ' : 'Warranty   : ') + warrantyLine, '',
    'Our team will review it within 24 working hours and update you on WhatsApp and email.',
    r.drn ? 'Please keep the box and all packing material until we get back to you.' : 'Please keep the product and its accessories ready in case a pickup is arranged.', '',
    'Track your request anytime: ' + trackUrl, '',
    '—',
    "This is an automated email, please don't reply. Need help? WhatsApp us at " + SR_HELP_WHATSAPP + '.', '',
    'Team TOMAHAWK® Tools'
  ].join('\n');
  const esc = x => String(x == null ? '' : x).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  const row = (k, v) => '<tr><td style="padding:6px 12px 6px 0;color:#777;white-space:nowrap;vertical-align:top">' + k +
    '</td><td style="padding:6px 0;color:#111;font-weight:600">' + esc(v) + '</td></tr>';
  const html = '<div style="font-family:Arial,Helvetica,sans-serif;background:#f5f4f0;padding:24px">' +
    '<div style="max-width:560px;margin:0 auto;background:#fff;border-radius:12px;overflow:hidden">' +
    '<div style="background:#161616;padding:20px 24px;border-bottom:4px solid #F5A800">' +
      '<div style="color:#F5A800;font-weight:800;font-size:20px;letter-spacing:1px">TOMAHAWK</div>' +
      '<div style="color:#fff;font-size:18px;font-weight:700;margin-top:8px">✅ Request received</div></div>' +
    '<div style="padding:24px;color:#222;font-size:15px;line-height:1.5">' +
      '<p style="margin:0 0 16px">Hi ' + esc(first) + ", we've received your " + (r.drn ? 'delivery issue report' : 'service request') + '.</p>' +
      '<table style="border-collapse:collapse;font-size:14px;margin-bottom:16px">' +
        row('Request ID', r.claimId) + row('Product', r.product || '-') + row('Order ID', r.orderId || '-') +
        row('Issue', r.issue || '-') + row(r.drn ? 'Delivery' : 'Warranty', warrantyLine) + '</table>' +
      '<p style="margin:0 0 8px">Our team will review it within <b>24 working hours</b> and update you on WhatsApp and email.</p>' +
      '<p style="margin:0 0 20px;color:#555">' + (r.drn ? 'Please keep the box and all packing material until we get back to you.' : 'Please keep the product and its accessories ready in case a pickup is arranged.') + '</p>' +
      '<a href="' + esc(trackUrl) + '" style="display:inline-block;background:#F5A800;color:#111;font-weight:700;text-decoration:none;padding:12px 22px;border-radius:8px">Track your request</a>' +
    '</div>' +
    '<div style="padding:16px 24px;background:#faf9f6;color:#888;font-size:12px;border-top:1px solid #eee">' +
      "This is an automated email, please don't reply. Need help? WhatsApp us at " + SR_HELP_WHATSAPP + '.<br>Team TOMAHAWK® Tools · Industrial Tools &amp; Hardware</div>' +
    '</div></div>';

  return sendNoReplyEmail(env, { to: r.email, subject, text, html });
}

// ══════════════════════════════════════════════════════════════════
// WHATSAPP "REQUEST RECEIVED" via ZOHO DESK IM (29-Oct-2026)
// Sent from the main WhatsApp number (Zoho Desk channel) using the approved
// Utility template "request_received". A customer reply opens Chat Bot V1,
// which only creates a ticket on "Still need help?".
// Template placeholders come from the customer's Desk Contact, so we
// find/create the Contact, fill its custom fields "Request ID" + "Product",
// ask Desk to apply the template for that contact, then initiate the session.
// Secret: ZOHO_DESK_REFRESH_TOKEN (Self Client shared with Books; scopes
// Desk.contacts.*, Desk.basic.READ/CREATE, Desk.search.READ, Desk.InstantMessages.*).
// Mode: Worker var SR_WA_MODE = 'off' | 'test' (default: only SR_WA_TEST_PHONES) | 'live'.
// Every attempt is logged in D1 sr_wa_log (raw Zoho replies, for debugging).
// ══════════════════════════════════════════════════════════════════
const ZD_API = 'https://desk.zoho.in/api/v1';
const SR_WA_TEMPLATE_NAME = 'request_received';
const SR_WA_TEST_PHONES = ['8411994164', '7776076486'];

async function zdToken(env, force) {
  const KEY = 'zoho_desk_token';
  if (!force) {
    const row = await env.DB.prepare('SELECT value FROM tm_settings WHERE key = ?').bind(KEY).first();
    if (row && row.value) {
      try { const t = JSON.parse(row.value); if (t.token && t.exp > Date.now() + 60000) return t.token; } catch (e) { /* refetch */ }
    }
  }
  if (!env.ZOHO_DESK_REFRESH_TOKEN) throw new Error('ZOHO_DESK_REFRESH_TOKEN secret missing');
  const qs = new URLSearchParams({ refresh_token: env.ZOHO_DESK_REFRESH_TOKEN, client_id: zbSecret(env, 'CLIENT_ID'),
    client_secret: zbSecret(env, 'CLIENT_SECRET'), grant_type: 'refresh_token' });
  const r = await fetch(ZB_ACCOUNTS + '?' + qs.toString(), { method: 'POST' });
  const j = await r.json().catch(() => ({}));
  if (!j.access_token) throw new Error('Zoho Desk login failed: ' + (j.error || ('HTTP ' + r.status)));
  const exp = Date.now() + ((j.expires_in || 3600) - 120) * 1000;
  await env.DB.prepare("INSERT INTO tm_settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value")
    .bind(KEY, JSON.stringify({ token: j.access_token, exp })).run();
  return j.access_token;
}

// One Desk API call → { ok, status, json }. Retries once on 401 with a fresh token.
async function zdCall(env, method, path, opt) {
  opt = opt || {};
  const qs = opt.query ? '?' + new URLSearchParams(opt.query).toString() : '';
  const go = async (force) => fetch(ZD_API + path + qs, {
    method,
    headers: { Authorization: 'Zoho-oauthtoken ' + (await zdToken(env, force)), 'Content-Type': 'application/json',
      ...(opt.orgId ? { orgId: String(opt.orgId) } : {}) },
    body: opt.rawBody != null ? opt.rawBody : (opt.body ? JSON.stringify(opt.body) : undefined)
  });
  let r = await go(false);
  if (r.status === 401) r = await go(true);
  const text = await r.text().catch(() => '');
  let json = {};
  try { json = text ? JSON.parse(text) : {}; } catch (e) { json = { raw: text.slice(0, 500) }; }
  return { ok: r.ok, status: r.status, json };
}

// Org ID + WhatsApp channel ID + template ID — looked up once, cached in tm_settings.
async function zdWaSetup(env, force) {
  const KEY = 'zoho_desk_wa_setup';
  if (!force) {
    const row = await env.DB.prepare('SELECT value FROM tm_settings WHERE key = ?').bind(KEY).first();
    if (row && row.value) { try { const c = JSON.parse(row.value); if (c.orgId && c.channelId && c.templateId) return c; } catch (e) { /* refetch */ } }
  }
  const orgs = await zdCall(env, 'GET', '/organizations');
  const orgList = (orgs.json && orgs.json.data) || [];
  if (!orgList.length) throw new Error('setup/organizations ' + orgs.status + ': ' + JSON.stringify(orgs.json).slice(0, 300));
  const org = orgList.find(o => /tomahawk/i.test((o.portalName || '') + ' ' + (o.companyName || ''))) || orgList[0];
  const orgId = org.id;
  const ch = await zdCall(env, 'GET', '/im/channels', { orgId });
  const chList = (ch.json && ch.json.data) || [];
  const wa = chList.find(c => /WHATSAPP/i.test(c.integrationServiceType || '') && c.isActive !== false) ||
             chList.find(c => /WHATSAPP/i.test(c.integrationServiceType || ''));
  if (!wa) throw new Error('setup/channels ' + ch.status + ': no WhatsApp channel — ' + JSON.stringify(ch.json).slice(0, 300));
  // The template list needs departmentId + type; Zoho doesn't document the type values,
  // so try the likely ones and keep each reply for the log.
  let templateId = null;
  const tries = [];
  for (const type of ['TEMPLATE', 'TEMPLATE_MESSAGE', 'WHATSAPP_TEMPLATE', 'CANNED', 'CANNED_MESSAGE']) {
    for (let page = 0, from = 0; page < 6 && !templateId; page++, from += 50) {
      const tp = await zdCall(env, 'GET', '/im/cannedMessages', { orgId,
        query: { departmentId: String(wa.departmentId || ''), type, from: String(from), limit: '50' } });
      const list = (tp.json && tp.json.data) || [];
      if (page === 0) tries.push(type + ' → ' + tp.status + ' ' + JSON.stringify(tp.json).slice(0, 200));
      const hit = list.find(t => Object.values(t).some(v => typeof v === 'string' && v.trim().toLowerCase() === SR_WA_TEMPLATE_NAME));
      if (hit) templateId = hit.id;
      if (!tp.ok || list.length < 50) break;
    }
    if (templateId) break;
  }
  const lastTpl = { json: tries };
  if (!templateId) throw new Error('setup/template "' + SR_WA_TEMPLATE_NAME + '" not found — ' + JSON.stringify(lastTpl.json).slice(0, 1500));
  const c = { orgId, channelId: wa.id, departmentId: wa.departmentId, templateId, at: new Date().toISOString() };
  await env.DB.prepare("INSERT INTO tm_settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value")
    .bind(KEY, JSON.stringify(c)).run();
  return c;
}

// Finds the Desk Contact by mobile (any +91/91 format), or creates it.
async function zdFindOrCreateContact(env, orgId, r) {
  // Zoho's search can return unrelated contacts (it ignored the filter once and
  // returned the whole list), so only accept a contact whose mobile/phone really
  // ends with this customer's 10 digits.
  const sameNumber = c => [c.mobile, c.phone].some(x => String(x || '').replace(/\D/g, '').slice(-10) === r.phone);
  for (const query of [{ mobile: '*' + r.phone }, { phone: '*' + r.phone }, { _all: r.phone }]) {
    const s = await zdCall(env, 'GET', '/contacts/search', { orgId, query: { ...query, limit: '10' } });
    const hit = ((s.json && s.json.data) || []).find(sameNumber);
    if (hit) return { id: hit.id, created: false };
  }
  const parts = String(r.name || '').trim().split(/\s+/);
  const firstName = parts.length > 1 ? parts.slice(0, -1).join(' ') : '';
  const lastName = parts.length > 1 ? parts[parts.length - 1] : (parts[0] || 'Customer');
  const c = await zdCall(env, 'POST', '/contacts', { orgId, body: { firstName, lastName, mobile: '+91' + r.phone, ...(r.email ? { email: r.email } : {}) } });
  if (!c.ok || !c.json.id) throw new Error('contact create ' + c.status + ': ' + JSON.stringify(c.json).slice(0, 300));
  return { id: c.json.id, created: true };
}

// Pulls a text field out of Zoho's reply (field names aren't documented for "apply").
function zdPickText(o, keys) {
  if (!o || typeof o !== 'object') return '';
  for (const k of keys) if (typeof o[k] === 'string' && o[k].trim()) return o[k];
  for (const v of Object.values(o)) if (v && typeof v === 'object') { const t = zdPickText(v, keys); if (t) return t; }
  return '';
}

async function srWaLog(env, claimId, ok, step, detail) {
  try {
    await env.DB.prepare(`CREATE TABLE IF NOT EXISTS sr_wa_log (id INTEGER PRIMARY KEY AUTOINCREMENT,
      claim_id TEXT, at TEXT DEFAULT (datetime('now')), ok INTEGER, step TEXT, detail TEXT)`).run();
    await env.DB.prepare('INSERT INTO sr_wa_log (claim_id, ok, step, detail) VALUES (?, ?, ?, ?)')
      .bind(claimId, ok ? 1 : 0, step, String(detail || '').slice(0, 6000)).run();
  } catch (e) { console.error('sr_wa_log failed:', e.message); }
}

// On a failed send: who is the token's user, is the WhatsApp channel healthy,
// and are there open chat sessions — logged to sr_wa_log for debugging.
async function zdWaDiagnostics(env, cfg, contactId) {
  const d = {};
  const grab = async (k, path, query) => {
    try { const x = await zdCall(env, 'GET', path, { orgId: cfg.orgId, query }); d[k] = { status: x.status, json: JSON.stringify(x.json).slice(0, 1500) }; }
    catch (e) { d[k] = { error: e.message }; }
  };
  await grab('myinfo', '/myinfo');
  await grab('channel', '/im/channels/' + cfg.channelId);
  await grab('sessions', '/im/sessions', { limit: '10' });
  await grab('contactSessions', '/im/sessions', { contactId: String(contactId), limit: '5' });
  return d;
}

// Retry queue — a failed WhatsApp send is retried by the */15 cron (and on
// normal Worker traffic, at most every 30 s per isolate). Rows can also be
// added by hand (D1) to re-send without a new form submission.
let SR_WA_QUEUE_LAST = 0;
async function srWaEnsureQueue(DB) {
  await DB.prepare(`CREATE TABLE IF NOT EXISTS sr_wa_queue (id INTEGER PRIMARY KEY AUTOINCREMENT,
    claim_id TEXT, payload TEXT, status TEXT DEFAULT 'pending', tries INTEGER DEFAULT 0,
    next_at TEXT DEFAULT (datetime('now')), last_error TEXT, updated_at TEXT DEFAULT (datetime('now')))`).run();
}
async function srWaEnqueue(env, r, delayMin, err) {
  try {
    await srWaEnsureQueue(env.DB);
    await env.DB.prepare(`INSERT INTO sr_wa_queue (claim_id, payload, tries, next_at, last_error)
      VALUES (?, ?, 1, datetime('now', ?), ?)`).bind(r.claimId, JSON.stringify(r), '+' + (delayMin || 15) + ' minutes', String(err || '').slice(0, 500)).run();
  } catch (e) { console.error('sr_wa_queue insert failed:', e.message); }
}
async function srWaProcessQueue(env) {
  await srWaEnsureQueue(env.DB);
  const rows = (await env.DB.prepare(`SELECT * FROM sr_wa_queue WHERE status = 'pending' AND next_at <= datetime('now')
    ORDER BY id LIMIT 2`).all()).results || [];
  for (const q of rows) {
    // claim the row first so two runs never send twice
    const lock = await env.DB.prepare(`UPDATE sr_wa_queue SET status = 'working', updated_at = datetime('now') WHERE id = ? AND status = 'pending'`).bind(q.id).run();
    if (!lock.meta || !lock.meta.changes) continue;
    let r = {};
    try { r = JSON.parse(q.payload || '{}'); } catch (e) { /* bad row */ }
    const res = await srSendWhatsAppReceived(env, r, { fromQueue: true });
    const tries = (q.tries || 0) + 1;
    if (res.sent) {
      await env.DB.prepare(`UPDATE sr_wa_queue SET status = 'sent', tries = ?, updated_at = datetime('now') WHERE id = ?`).bind(tries, q.id).run();
      try { await srAddEvent(env.DB, r.claimId, { by: 'system', kind: 'note', note: 'WhatsApp "Request received" sent to customer (retry)' }, {}); } catch (e) { /* request may be gone */ }
    } else {
      const done = tries >= 4 || res.skipped;
      await env.DB.prepare(`UPDATE sr_wa_queue SET status = ?, tries = ?, last_error = ?, next_at = datetime('now', ?), updated_at = datetime('now') WHERE id = ?`)
        .bind(done ? 'failed' : 'pending', tries, String(res.error || res.skipped || '').slice(0, 500), '+' + (15 * tries) + ' minutes', q.id).run();
    }
  }
  return rows.length;
}

// r = { claimId, name, phone (10 digits), email, product }
async function srSendWhatsAppReceived(env, r, opts) {
  const mode = String(env.SR_WA_MODE || 'test').toLowerCase();
  if (mode === 'off') return { sent: false, skipped: 'off' };
  if (mode !== 'live' && SR_WA_TEST_PHONES.indexOf(r.phone) === -1) return { sent: false, skipped: 'test mode' };
  let step = 'setup';
  const trace = {};
  try {
    const cfg = await zdWaSetup(env);
    const orgId = cfg.orgId;
    step = 'contact';
    const contact = await zdFindOrCreateContact(env, orgId, r);
    trace.contact = contact;
    // Fill the template's custom fields (API names discovered from the contact record)
    step = 'fields';
    const full = await zdCall(env, 'GET', '/contacts/' + contact.id, { orgId });
    const cf = (full.json && full.json.cf) || {};
    const keys = Object.keys(cf);
    const kId = keys.find(k => /request.?id/i.test(k));
    const kProd = keys.find(k => /product/i.test(k));
    trace.cfKeys = keys;
    if (!kId || !kProd) throw new Error('custom fields "Request ID" / "Product" not found on contact (cf keys: ' + keys.join(', ') + ')');
    const product = String(r.product || 'your Tomahawk product').slice(0, 120);
    const firstNow = String((full.json && full.json.firstName) || '').trim();
    const custFirst = String(r.name || '').trim().split(/\s+/)[0] || '';
    const patch = { cf: { [kId]: r.claimId, [kProd]: product } };
    if (!firstNow && custFirst) patch.firstName = custFirst;   // template says "Hi <First Name>"
    const upd = await zdCall(env, 'PATCH', '/contacts/' + contact.id, { orgId, body: patch });
    if (!upd.ok) throw new Error('contact update ' + upd.status + ': ' + JSON.stringify(upd.json).slice(0, 300));
    // Template with this contact's values filled in
    step = 'apply';
    const ap = await zdCall(env, 'POST', '/im/cannedMessages/' + cfg.templateId + '/apply', { orgId, query: { contactId: String(contact.id), language: 'en' } });
    trace.apply = ap.json;
    if (!ap.ok) throw new Error('apply ' + ap.status + ': ' + JSON.stringify(ap.json).slice(0, 300));
    const first = String(r.name || '').trim().split(/\s+/)[0] || 'there';
    const fill = t => String(t || '')
      .replace(/\$\{Contacts\.First Name\}/gi, first)
      .replace(/\$\{Contacts\.Request ID\}/gi, r.claimId)
      .replace(/\$\{Contacts\.Product\}/gi, product);
    const tr = ((ap.json && ap.json.translations) || []).find(x => x.language === 'en') || ((ap.json && ap.json.translations) || [])[0] || {};
    const items = tr.templateItems || {};
    const message = fill(ap.json.message || ap.json.displayMessage || '');
    const headerMessage = fill((items.header && items.header.message) || '');
    if (!message || /\$\{/.test(message)) throw new Error('apply returned no usable message text');
    step = 'send';
    // Zoho doesn't document the exact request shape, so try likely variants in order and
    // stop at the first success (the customer only ever gets one message).
    //  - cannedMessageId is a "long" in Zoho's docs → also try it as a JSON number
    //    (built as raw text: the ID is too big for a JS number).
    //  - the template has a URL button → also send urlMessage.
    const btn = ((items.buttons || []).find(x => /URL/i.test(x.type || '')) || {});
    const urlMessage = btn.action || '';
    const id = String(cfg.templateId);
    const variants = [
      { tag: 'num-id+url', numeric: true,  url: true },
      { tag: 'str-id+url', numeric: false, url: true },
      { tag: 'num-id',     numeric: true,  url: false }
    ];
    let sent = null, body = null;
    trace.sendTries = [];
    for (const v of variants) {
      body = { receiverId: '+91' + r.phone, receiverType: 'PHONENUMBER', cannedMessageId: id, language: 'en', message };
      if (headerMessage) body.headerMessage = headerMessage;
      if (v.url && urlMessage) body.urlMessage = urlMessage;
      const raw = JSON.stringify(body);
      const rawBody = v.numeric ? raw.replace('"cannedMessageId":"' + id + '"', '"cannedMessageId":' + id) : raw;
      sent = await zdCall(env, 'POST', '/im/channels/' + cfg.channelId + '/initiateSession', { orgId, rawBody });
      trace.sendTries.push({ tag: v.tag, status: sent.status, reply: JSON.stringify(sent.json).slice(0, 300) });
      if (sent.ok) { trace.winner = v.tag; break; }
    }
    if (!sent.ok) {
      trace.diag = await zdWaDiagnostics(env, cfg, contact.id);
      throw new Error('initiateSession ' + sent.status + ': ' + JSON.stringify(sent.json).slice(0, 300));
    }
    trace.apply = undefined;   // keep the success log short
    await srWaLog(env, r.claimId, true, 'sent', JSON.stringify({ body, trace }));
    return { sent: true };
  } catch (e) {
    await srWaLog(env, r.claimId, false, step, e.message + ' | ' + JSON.stringify(trace));
    if (!(opts && opts.fromQueue)) await srWaEnqueue(env, r, 15, step + ': ' + e.message);
    return { sent: false, error: step + ': ' + e.message };
  }
}

// ── WhatsApp "Invoice re-upload" (29-Oct-2026) ──
// Same Zoho Desk route as "Request received", template "invoice_reupload":
// header "Invoice Re-upload Needed: ${Contacts.Request ID}", body with
// First Name + Product, and a dynamic URL button
// …/pages/upload-invoice?t=${Contacts.Upload Token}. The Contact's custom
// fields Request ID / Product / Upload Token are filled just before sending.
// Follows SR_WA_MODE (test = SR_WA_TEST_PHONES only). No retry queue: the
// team sees the result at once and can copy the link instead.
const SR_WA_INVOICE_TEMPLATE = 'invoice_reupload';

// Template ID by name (cached per name in tm_settings).
async function zdTemplateIdByName(env, cfg, name) {
  const KEY = 'zoho_desk_wa_tpl_' + name;
  const row = await env.DB.prepare('SELECT value FROM tm_settings WHERE key = ?').bind(KEY).first();
  if (row && row.value) return row.value;
  let templateId = null;
  for (const type of ['TEMPLATE', 'TEMPLATE_MESSAGE', 'WHATSAPP_TEMPLATE', 'CANNED', 'CANNED_MESSAGE']) {
    for (let page = 0, from = 0; page < 6 && !templateId; page++, from += 50) {
      const tp = await zdCall(env, 'GET', '/im/cannedMessages', { orgId: cfg.orgId,
        query: { departmentId: String(cfg.departmentId || ''), type, from: String(from), limit: '50' } });
      const list = (tp.json && tp.json.data) || [];
      const hit = list.find(t => Object.values(t).some(v => typeof v === 'string' && v.trim().toLowerCase() === name));
      if (hit) templateId = String(hit.id);
      if (!tp.ok || list.length < 50) break;
    }
    if (templateId) break;
  }
  if (!templateId) throw new Error('template "' + name + '" not found (not approved yet?)');
  await env.DB.prepare("INSERT INTO tm_settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").bind(KEY, templateId).run();
  return templateId;
}

// row = warranty_claims row, token = raw upload token. → { sent } | { sent:false, skipped|error }
async function srSendWhatsAppInvoice(env, row, token) {
  const phone = String(row.phone || '').replace(/\D/g, '').slice(-10);
  if (!/^[6-9]\d{9}$/.test(phone)) return { sent: false, skipped: 'no valid mobile' };
  const mode = String(env.SR_WA_MODE || 'test').toLowerCase();
  if (mode === 'off') return { sent: false, skipped: 'WhatsApp off' };
  if (mode !== 'live' && SR_WA_TEST_PHONES.indexOf(phone) === -1) return { sent: false, skipped: 'test mode — only test numbers get WhatsApp' };
  let step = 'setup';
  const trace = {};
  try {
    const cfg = await zdWaSetup(env);
    const orgId = cfg.orgId;
    const templateId = await zdTemplateIdByName(env, cfg, SR_WA_INVOICE_TEMPLATE);
    step = 'contact';
    const contact = await zdFindOrCreateContact(env, orgId, { phone, name: row.name, email: row.email });
    step = 'fields';
    const full = await zdCall(env, 'GET', '/contacts/' + contact.id, { orgId });
    const cf = (full.json && full.json.cf) || {};
    const keys = Object.keys(cf);
    const kId = keys.find(k => /request.?id/i.test(k)), kProd = keys.find(k => /product/i.test(k)), kTok = keys.find(k => /upload.?token/i.test(k));
    trace.cfKeys = keys;
    if (!kId || !kProd || !kTok) throw new Error('contact fields Request ID / Product / Upload Token not all found (cf keys: ' + keys.join(', ') + ')');
    const product = String(row.confirmed_sku || row.product || 'your Tomahawk product').slice(0, 120);
    const first = String(row.name || '').trim().split(/\s+/)[0] || 'there';
    const patch = { cf: { [kId]: row.claim_id, [kProd]: product, [kTok]: token } };
    if (!String((full.json && full.json.firstName) || '').trim() && first !== 'there') patch.firstName = first;
    const upd = await zdCall(env, 'PATCH', '/contacts/' + contact.id, { orgId, body: patch });
    if (!upd.ok) throw new Error('contact update ' + upd.status + ': ' + JSON.stringify(upd.json).slice(0, 300));
    step = 'apply';
    const ap = await zdCall(env, 'POST', '/im/cannedMessages/' + templateId + '/apply', { orgId, query: { contactId: String(contact.id), language: 'en' } });
    if (!ap.ok) throw new Error('apply ' + ap.status + ': ' + JSON.stringify(ap.json).slice(0, 300));
    const fill = t => String(t || '')
      .replace(/\$\{Contacts\.First Name\}/gi, first)
      .replace(/\$\{Contacts\.Request ID\}/gi, row.claim_id)
      .replace(/\$\{Contacts\.Product\}/gi, product)
      .replace(/\$\{Contacts\.Upload Token\}/gi, token);
    const tr = ((ap.json && ap.json.translations) || []).find(x => x.language === 'en') || ((ap.json && ap.json.translations) || [])[0] || {};
    const items = tr.templateItems || {};
    const message = fill(ap.json.message || ap.json.displayMessage || '');
    const headerMessage = fill((items.header && items.header.message) || '');
    if (!message || /\$\{/.test(message)) throw new Error('apply returned no usable message text');
    // Button URL with this customer's token (dynamic part = Upload Token)
    const btn = ((items.buttons || []).find(x => /URL/i.test(x.type || '')) || {});
    let urlMessage = fill(btn.action || '');
    if (urlMessage && urlMessage.indexOf(token) === -1) urlMessage = urlMessage.replace(/\?t=.*$/, '?t=') + token;
    if (!urlMessage) urlMessage = token;
    step = 'send';
    const id = String(templateId);
    let sent = null, body = null;
    trace.sendTries = [];
    for (const v of [{ tag: 'num-id', numeric: true, url: urlMessage }, { tag: 'str-id', numeric: false, url: urlMessage }, { tag: 'num-id+token', numeric: true, url: token }]) {
      body = { receiverId: '+91' + phone, receiverType: 'PHONENUMBER', cannedMessageId: id, language: 'en', message, urlMessage: v.url };
      if (headerMessage) body.headerMessage = headerMessage;
      const raw = JSON.stringify(body);
      const rawBody = v.numeric ? raw.replace('"cannedMessageId":"' + id + '"', '"cannedMessageId":' + id) : raw;
      sent = await zdCall(env, 'POST', '/im/channels/' + cfg.channelId + '/initiateSession', { orgId, rawBody });
      trace.sendTries.push({ tag: v.tag, status: sent.status, reply: JSON.stringify(sent.json).slice(0, 300) });
      if (sent.ok) { trace.winner = v.tag; break; }
    }
    if (!sent.ok) throw new Error('initiateSession ' + sent.status + ': ' + JSON.stringify(sent.json).slice(0, 300));
    // Never log the raw token
    await srWaLog(env, row.claim_id, true, 'invoice sent', JSON.stringify({ trace }).split(token).join('<token>'));
    return { sent: true };
  } catch (e) {
    await srWaLog(env, row.claim_id, false, 'invoice ' + step, (e.message + ' | ' + JSON.stringify(trace)).split(token).join('<token>'));
    return { sent: false, error: step + ': ' + e.message.split(token).join('<token>') };
  }
}

// ── WhatsApp "Request verified" (02-Nov-2026) ──
// Sent when the team verifies an NV request (NV-… → WRN-/SRN-…). Same Zoho
// Desk route as invoice_reupload. Template "request_verified":
//   header  "Request Verified: ${Contacts.Request ID}"      → the old NV ID
//   body    ${Contacts.First Name}, ${Contacts.Product}, ${Contacts.New Request ID}
//   button  static "Track your Request" → tomahawk.tools/pages/track-request
// Follows SR_WA_MODE (test = SR_WA_TEST_PHONES only). Best effort: never
// blocks the verify; the result goes into the request history.
const SR_WA_VERIFIED_TEMPLATE = 'request_verified';

async function srSendWhatsAppVerified(env, row, oldId) {
  const phone = String(row.phone || '').replace(/\D/g, '').slice(-10);
  if (!/^[6-9]\d{9}$/.test(phone)) return { sent: false, skipped: 'no valid mobile' };
  const mode = String(env.SR_WA_MODE || 'test').toLowerCase();
  if (mode === 'off') return { sent: false, skipped: 'WhatsApp off' };
  if (mode !== 'live' && SR_WA_TEST_PHONES.indexOf(phone) === -1) return { sent: false, skipped: 'test mode — only test numbers get WhatsApp' };
  let step = 'setup';
  const trace = {};
  try {
    const cfg = await zdWaSetup(env);
    const orgId = cfg.orgId;
    const templateId = await zdTemplateIdByName(env, cfg, SR_WA_VERIFIED_TEMPLATE);
    step = 'contact';
    const contact = await zdFindOrCreateContact(env, orgId, { phone, name: row.name, email: row.email });
    step = 'fields';
    const full = await zdCall(env, 'GET', '/contacts/' + contact.id, { orgId });
    const cf = (full.json && full.json.cf) || {};
    const keys = Object.keys(cf);
    const kNew = keys.find(k => /new.?request.?id/i.test(k));
    const kId = keys.find(k => /request.?id/i.test(k) && k !== kNew), kProd = keys.find(k => /product/i.test(k));
    trace.cfKeys = keys;
    if (!kId || !kProd || !kNew) throw new Error('contact fields Request ID / Product / New Request ID not all found (cf keys: ' + keys.join(', ') + ')');
    const product = String(row.confirmed_sku || row.product || 'your Tomahawk product').slice(0, 120);
    const first = String(row.name || '').trim().split(/\s+/)[0] || 'there';
    const patch = { cf: { [kId]: oldId, [kProd]: product, [kNew]: row.claim_id } };
    if (!String((full.json && full.json.firstName) || '').trim() && first !== 'there') patch.firstName = first;
    const upd = await zdCall(env, 'PATCH', '/contacts/' + contact.id, { orgId, body: patch });
    if (!upd.ok) throw new Error('contact update ' + upd.status + ': ' + JSON.stringify(upd.json).slice(0, 300));
    step = 'apply';
    const ap = await zdCall(env, 'POST', '/im/cannedMessages/' + templateId + '/apply', { orgId, query: { contactId: String(contact.id), language: 'en' } });
    if (!ap.ok) throw new Error('apply ' + ap.status + ': ' + JSON.stringify(ap.json).slice(0, 300));
    const fill = s => String(s || '')
      .replace(/\$\{Contacts\.First Name\}/gi, first)
      .replace(/\$\{Contacts\.New Request ID\}/gi, row.claim_id)
      .replace(/\$\{Contacts\.Request ID\}/gi, oldId)
      .replace(/\$\{Contacts\.Product\}/gi, product);
    const tr = ((ap.json && ap.json.translations) || []).find(x => x.language === 'en') || ((ap.json && ap.json.translations) || [])[0] || {};
    const items = tr.templateItems || {};
    const message = fill(ap.json.message || ap.json.displayMessage || '');
    const headerMessage = fill((items.header && items.header.message) || '');
    if (!message || /\$\{/.test(message)) throw new Error('apply returned no usable message text');
    const btn = ((items.buttons || []).find(x => /URL/i.test(x.type || '')) || {});
    const staticUrl = fill(btn.action || '') || 'https://tomahawk.tools/pages/track-request';
    step = 'send';
    const id = String(templateId);
    let sent = null;
    trace.sendTries = [];
    // Static button: try without urlMessage first, then with the fixed URL.
    for (const v of [{ tag: 'num-id', numeric: true }, { tag: 'num-id+url', numeric: true, url: staticUrl }, { tag: 'str-id', numeric: false }]) {
      const body = { receiverId: '+91' + phone, receiverType: 'PHONENUMBER', cannedMessageId: id, language: 'en', message };
      if (v.url) body.urlMessage = v.url;
      if (headerMessage) body.headerMessage = headerMessage;
      const raw = JSON.stringify(body);
      const rawBody = v.numeric ? raw.replace('"cannedMessageId":"' + id + '"', '"cannedMessageId":' + id) : raw;
      sent = await zdCall(env, 'POST', '/im/channels/' + cfg.channelId + '/initiateSession', { orgId, rawBody });
      trace.sendTries.push({ tag: v.tag, status: sent.status, reply: JSON.stringify(sent.json).slice(0, 300) });
      if (sent.ok) { trace.winner = v.tag; break; }
    }
    if (!sent.ok) throw new Error('initiateSession ' + sent.status + ': ' + JSON.stringify(sent.json).slice(0, 300));
    await srWaLog(env, row.claim_id, true, 'verified sent', JSON.stringify({ trace }));
    return { sent: true };
  } catch (e) {
    await srWaLog(env, row.claim_id, false, 'verified ' + step, e.message + ' | ' + JSON.stringify(trace));
    return { sent: false, error: step + ': ' + e.message };
  }
}

// ── WhatsApp follow-ups for a service request (04-Nov-2026) ──
// Four approved Zoho Desk templates, same route as request_verified:
//   payment_pickup    — Pickup & delivery advance link created   (dynamic Pay Now URL)
//   product_received  — reverse pickup marked Received            (static Track button)
//   payment_repair    — Spare Parts & Service Charge link created (dynamic Pay Now URL)
//   request_delivered — send-back delivered to the customer       (static Feedback button)
// Placeholders are Contact custom fields: Request ID, Product, Payment Amount,
// Payment Token (the CInvoiceID part of the Zoho pay link), Repair Details.
// Follows SR_WA_MODE (test = SR_WA_TEST_PHONES only). Best effort: never
// blocks the team's action. Each (request, template, ref) is sent at most
// once — tracked in D1 sr_wa_sent — and the result goes into the request history.
const SR_WA_FOLLOWUP_FROM = '2026-11-04 04:30:00';   // UTC — cron never back-fills older cases
const SR_WA_FOLLOWUP_NAMES = {
  payment_pickup: 'Pickup payment link', product_received: 'Product received',
  payment_repair: 'Repair payment link', request_delivered: 'Delivered', media_reupload: 'Photos/video upload link', request_closed: 'Request closed',
  request_delivered_invoice: 'Delivered + tax invoice', refund_bank_link: 'Refund bank details link'
};
async function srWaEnsureSent(DB) {
  await DB.prepare('CREATE TABLE IF NOT EXISTS sr_wa_sent (claim_id TEXT, tpl TEXT, ref TEXT, at TEXT DEFAULT (datetime(\'now\')), result TEXT, PRIMARY KEY (claim_id, tpl, ref))').run();
}
// Contact custom-field API names look like cf_payment_amount — match on letters only.
function zdCfKey(keys, label) {
  const want = label.toLowerCase().replace(/[^a-z]/g, '');
  return keys.find(k => k.toLowerCase().replace(/^cf_?/, '').replace(/[^a-z]/g, '') === want);
}
// row = warranty_claims row. fields = { 'Payment Amount': '118.00', … } on top of Request ID + Product.
// ref = what makes this send unique (e.g. the advance number) — '' for one-per-request messages.
async function srSendWhatsAppFollowup(env, row, tpl, fields, ref, by) {
  await srWaEnsureSent(env.DB);
  const claimId = row.claim_id;
  const claim = await env.DB.prepare("INSERT OR IGNORE INTO sr_wa_sent (claim_id, tpl, ref) VALUES (?, ?, ?)").bind(claimId, tpl, ref || '').run();
  if (!claim.meta || !claim.meta.changes) return { sent: false, skipped: 'already sent' };
  const done = async (res) => {
    await env.DB.prepare('UPDATE sr_wa_sent SET result = ? WHERE claim_id = ? AND tpl = ? AND ref = ?')
      .bind(res.sent ? 'sent' : (res.skipped || res.error || 'not sent'), claimId, tpl, ref || '').run().catch(() => {});
    await srAddEvent(env.DB, claimId, { by: by || 'system', kind: 'whatsapp',
      note: 'WhatsApp "' + (SR_WA_FOLLOWUP_NAMES[tpl] || tpl) + '": ' + (res.sent ? 'sent' : (res.skipped || res.error || 'not sent')) }, {}).catch(() => {});
    return res;
  };
  const phone = String(row.phone || '').replace(/\D/g, '').slice(-10);
  if (!/^[6-9]\d{9}$/.test(phone)) return done({ sent: false, skipped: 'no valid mobile' });
  const mode = String(env.SR_WA_MODE || 'test').toLowerCase();
  if (mode === 'off') return done({ sent: false, skipped: 'WhatsApp off' });
  if (mode !== 'live' && SR_WA_TEST_PHONES.indexOf(phone) === -1) return done({ sent: false, skipped: 'test mode — only test numbers get WhatsApp' });
  let step = 'setup';
  const trace = {};
  try {
    const cfg = await zdWaSetup(env);
    const orgId = cfg.orgId;
    const templateId = await zdTemplateIdByName(env, cfg, tpl);
    step = 'contact';
    const contact = await zdFindOrCreateContact(env, orgId, { phone, name: row.name, email: row.email });
    step = 'fields';
    const full = await zdCall(env, 'GET', '/contacts/' + contact.id, { orgId });
    const keys = Object.keys((full.json && full.json.cf) || {});
    trace.cfKeys = keys;
    const product = String(row.confirmed_sku || row.confirmed_product || row.product || 'your Tomahawk product').slice(0, 120);
    const first = String(row.name || '').trim().split(/\s+/)[0] || 'there';
    const vals = Object.assign({ 'Request ID': claimId, 'Product': product }, fields || {});
    const cf = {};
    for (const [label, v] of Object.entries(vals)) {
      const k = zdCfKey(keys, label);
      if (!k) throw new Error('contact field "' + label + '" not found (cf keys: ' + keys.join(', ') + ')');
      // WhatsApp rejects line breaks / tabs / 4+ spaces inside a placeholder
      cf[k] = String(v == null ? '' : v).replace(/\s+/g, ' ').trim().slice(0, 250);
    }
    const patch = { cf };
    if (!String((full.json && full.json.firstName) || '').trim() && first !== 'there') patch.firstName = first;
    const upd = await zdCall(env, 'PATCH', '/contacts/' + contact.id, { orgId, body: patch });
    if (!upd.ok) throw new Error('contact update ' + upd.status + ': ' + JSON.stringify(upd.json).slice(0, 300));
    step = 'apply';
    const ap = await zdCall(env, 'POST', '/im/cannedMessages/' + templateId + '/apply', { orgId, query: { contactId: String(contact.id), language: 'en' } });
    if (!ap.ok) throw new Error('apply ' + ap.status + ': ' + JSON.stringify(ap.json).slice(0, 300));
    const fill = t => {
      let out = String(t || '').replace(/\$\{Contacts\.First Name\}/gi, first);
      for (const [label, v] of Object.entries(vals)) out = out.split('${Contacts.' + label + '}').join(String(v == null ? '' : v).replace(/\s+/g, ' ').trim());
      return out;
    };
    const tr = ((ap.json && ap.json.translations) || []).find(x => x.language === 'en') || ((ap.json && ap.json.translations) || [])[0] || {};
    const items = tr.templateItems || {};
    const message = fill(ap.json.message || ap.json.displayMessage || '');
    const headerMessage = fill((items.header && items.header.message) || '');
    if (!message || /\$\{/.test(message)) throw new Error('apply returned no usable message text');
    // Button: dynamic (Pay Now → …CInvoiceID=<token>) or static (Track / Feedback)
    const btn = ((items.buttons || []).find(x => /URL/i.test(x.type || '')) || {});
    const token = vals['Payment Token'] || vals['Upload Token'] || vals['Feedback Token'];
    const urlFull = fill(btn.action || '');
    const tries = token
      ? [{ tag: 'num-id+url', numeric: true, url: urlFull || token }, { tag: 'num-id+token', numeric: true, url: token }, { tag: 'str-id+url', numeric: false, url: urlFull || token },
         // template still has a static button (e.g. before an edit is approved) → send without urlMessage
         { tag: 'num-id', numeric: true }]
      : [{ tag: 'num-id', numeric: true }, { tag: 'num-id+url', numeric: true, url: urlFull }, { tag: 'str-id', numeric: false }];
    step = 'send';
    const id = String(templateId);
    let sent = null;
    trace.sendTries = [];
    for (const v of tries) {
      const body = { receiverId: '+91' + phone, receiverType: 'PHONENUMBER', cannedMessageId: id, language: 'en', message };
      if (v.url) body.urlMessage = v.url;
      if (headerMessage) body.headerMessage = headerMessage;
      const raw = JSON.stringify(body);
      const rawBody = v.numeric ? raw.replace('"cannedMessageId":"' + id + '"', '"cannedMessageId":' + id) : raw;
      sent = await zdCall(env, 'POST', '/im/channels/' + cfg.channelId + '/initiateSession', { orgId, rawBody });
      trace.sendTries.push({ tag: v.tag, status: sent.status, reply: JSON.stringify(sent.json).slice(0, 300) });
      if (sent.ok) { trace.winner = v.tag; break; }
    }
    if (!sent.ok) throw new Error('initiateSession ' + sent.status + ': ' + JSON.stringify(sent.json).slice(0, 300));
    await srWaLog(env, claimId, true, tpl + ' sent', JSON.stringify({ trace }));
    return done({ sent: true });
  } catch (e) {
    await srWaLog(env, claimId, false, tpl + ' ' + step, e.message + ' | ' + JSON.stringify(trace));
    // Failed sends may be retried by the next action / cron tick
    await env.DB.prepare('DELETE FROM sr_wa_sent WHERE claim_id = ? AND tpl = ? AND ref = ?').bind(claimId, tpl, ref || '').run().catch(() => {});
    await srAddEvent(env.DB, claimId, { by: by || 'system', kind: 'whatsapp',
      note: 'WhatsApp "' + (SR_WA_FOLLOWUP_NAMES[tpl] || tpl) + '" failed: ' + step + ': ' + e.message.slice(0, 200) }, {}).catch(() => {});
    return { sent: false, error: step + ': ' + e.message };
  }
}
// Zoho pay link → the part after CInvoiceID= (the template's dynamic button value)
function rpPayToken(url) { const m = /[?&]CInvoiceID=([^&\s]+)/.exec(String(url || '')); return m ? m[1] : ''; }

// Cron (*/15) + right after "Mark received": product_received when the reverse
// pickup is received, request_delivered when the send-back is delivered.
// Only cases that reached that point after SR_WA_FOLLOWUP_FROM (no back-fill).
async function srWaMilestones(env, onlyClaimId) {
  await ensureServiceRequestCols(env.DB);
  await srWaEnsureSent(env.DB);
  const rows = onlyClaimId
    ? (await env.DB.prepare('SELECT * FROM warranty_claims WHERE claim_id = ? AND case_id IS NOT NULL').bind(onlyClaimId).all()).results || []
    : (await env.DB.prepare("SELECT * FROM warranty_claims WHERE case_id IS NOT NULL AND created_at > datetime('now', '-90 days') ORDER BY created_at DESC LIMIT 200").all()).results || [];
  let sent = 0;
  for (const row of rows) {
    const have = ((await env.DB.prepare('SELECT tpl FROM sr_wa_sent WHERE claim_id = ?').bind(row.claim_id).all()).results || []).map(x => x.tpl);
    const delivSent = have.includes('request_delivered') || have.includes('request_delivered_invoice');
    if (have.includes('product_received') && delivSent) continue;
    const { rev, fwd } = await srCaseLegs(env.DB, row.case_id);
    // Send-only case (Send FOC part, 17-Nov-2026): the case IS the forward parcel —
    // nothing comes back to us, so no "Product received"; "Delivered" once it's delivered.
    // (direction defaults to 'forward' on very old rows, so also require an FOC job / F… order ID)
    const sendOnly = !!rev && String(rev.direction || '').toLowerCase() === 'forward' &&
      (/^foc$/i.test(rev.job_type || '') || /^F/i.test(rev.order_id || ''));
    if (sendOnly && delivSent) continue;
    if (!sendOnly && rev && rev.received_at && rev.received_at >= SR_WA_FOLLOWUP_FROM && !have.includes('product_received'))
      if ((await srSendWhatsAppFollowup(env, row, 'product_received', {}, '')).sent) sent++;
    // Delivered back — or collected from us (self-ship, 14-Nov-2026)
    const fd = sendOnly ? (rev.track_stage === 'Delivered' && !rev.cancelled_at ? (rev.delivered_at || '') : '')
      : fwd && fwd.track_stage === 'Delivered' ? (fwd.delivered_at || '') : (rev && rev.handed_over_at) || '';
    if (fd && fd >= SR_WA_FOLLOWUP_FROM && !delivSent) {
      const fb = { 'Feedback Token': await srFeedbackToken(env, row) };
      // SRN (paid) cases: the same message + the final tax invoice (14-Nov-2026).
      // Template request_delivered_invoice; falls back to request_delivered if it fails.
      let res = { sent: false };
      if (/^SRN-/.test(row.claim_id) || row.warranty_status === 'Out of warranty') {
        const fin = await rpLatest(env.DB, row.claim_id, 'final').catch(() => null);
        if (fin && fin.status !== 'void' && fin.invoice_url)
          res = await srSendWhatsAppFollowup(env, row, 'request_delivered_invoice', Object.assign({}, fb, {
            'Invoice Number': fin.invoice_number || '', 'Invoice Amount': Number(fin.total || 0).toFixed(2), 'Invoice Link': fin.invoice_url }), '');
      }
      if (!res.sent) res = await srSendWhatsAppFollowup(env, row, 'request_delivered', fb, '');
      if (res.sent) sent++;
    }
  }
  return { checked: rows.length, sent };
}

async function submitWarrantyClaim(env, b, ip) {
  // Delivery issue (DRN-, 17-Nov-2026) — its own rules, same table. See submitDeliveryIssue.
  if (String(b.request_type || '').toUpperCase() === 'DRN') return submitDeliveryIssue(env, b, ip);
  const clean = (v, max) => String(v == null ? '' : v).replace(/\s+/g, ' ').trim().slice(0, max);
  const f = {
    name: clean(b.name, 80), phone: normPhone(clean(b.phone, 20)),
    email: clean(b.email, 120).toLowerCase(), order_id: normOrderId(clean(b.order_id, 40)),
    platform: clean(b.platform, 30), product: clean(b.product, 120),
    issue_type: clean(b.issue_type, 60), description: String(b.description || '').trim().slice(0, 2000),
    address: clean(b.address, 300), pincode: clean(b.pincode, 6), city: clean(b.city, 60), state: clean(b.state, 60)
  };
  if (f.name.length < 2) throw claimErr('Please enter your full name.');
  if (!/^[6-9]\d{9}$/.test(f.phone)) throw claimErr('Please enter a valid 10-digit mobile number.');
  if (f.email && !validEmail(f.email)) throw claimErr('Please enter a valid email, or leave it empty.');
  if (CLAIM_PLATFORMS.indexOf(f.platform) === -1) throw claimErr('Please choose where you bought it.');
  { const oc = checkOrderId(f.platform, f.order_id);
    if (!oc.ok) throw claimErr(oc.hint);
    f.order_id = oc.order_id; f.platform = oc.platform; }
  if (!f.product) throw claimErr('Please tell us which product.');
  if (CLAIM_ISSUES.indexOf(f.issue_type) === -1) throw claimErr('Please choose the issue type.');
  if (f.description.length < 20) throw claimErr('Please describe the issue in a little more detail (at least 20 characters).');
  if (f.address.length < 10) throw claimErr('Please enter the full pickup address.');
  if (!/^[1-9]\d{5}$/.test(f.pincode)) throw claimErr('Please enter a valid 6-digit pincode.');
  if (b.consent !== true) throw claimErr('Please tick the confirmation box.');

  const files = (Array.isArray(b.files) ? b.files : []).slice(0, 4).map((x, i) => ({
    mime: String(x.type || ''), base64: String(x.data || ''),
    filename: String(x.name || ('file' + (i + 1))).slice(0, 80)
  })).filter(x => x.base64 && /^(image|video)\//.test(x.mime));
  const photos = files.filter(x => x.mime.startsWith('image/'));
  if (!photos.length) throw claimErr('Please add at least one photo of the product / issue.');
  if (photos.length > 3 || files.length - photos.length > 1) throw claimErr('Up to 3 photos and 1 video, please.');
  // Product video is required (30-Oct-2026, matches the live website form) — except for missing parts.
  if (files.length === photos.length && f.issue_type !== 'Missing part / accessory') throw claimErr('Please add a short video showing the problem.');
  if (files.reduce((n, x) => n + x.base64.length, 0) > CLAIM_MAX_BYTES) throw claimErr('Files are too large — please use a shorter video or fewer photos.');

  await ensureServiceRequestCols(env.DB);
  const orderKey = normOrderId(f.order_id);

  // One open claim per order — return the existing one instead of a duplicate.
  const open = await env.DB.prepare(
    "SELECT claim_id, phone FROM warranty_claims WHERE order_key = ? AND COALESCE(request_type, '') <> 'DRN' AND COALESCE(status, 'new') NOT IN ('closed','not_covered') AND created_at > datetime('now','-30 days') LIMIT 1"
  ).bind(orderKey).first();
  // Show the existing request ID only to the same customer (same mobile) — never reveal
  // someone else's request to a person who just typed their order ID.
  if (open) {
    if (open.phone === f.phone) return { ok: true, existing: true, claim_id: open.claim_id };
    throw claimErr('A request already exists for this order. If it is yours, track it on the Track Your Request page using the mobile number you gave then.');
  }

  // Fetch our own order facts (never trust the browser for these).
  let w = { found: false };
  try { w = await warrantyLookup(env, f.order_id); } catch (e) { /* lookup down — claim still goes through */ }
  let warrantyStatus = !w.found ? 'Order not verified' : w.cancelled ? 'Order cancelled'
    : w.under_warranty ? 'Under warranty' : 'Out of warranty';
  // Repeat claim (14-Nov-2026): we already serviced this order and delivered it back.
  //   ≤ 30 days since delivery → high priority, covered again (WRN)
  //   > 30 days               → warranty claim already used → chargeable (SRN)
  let repeat = null;
  try { repeat = await srLastDelivery(env.DB, orderKey); } catch (e) { console.error('repeat check failed:', e.message); }
  // Rule change (19-Nov-2026, Naimuddin): ONE free warranty claim per order.
  // Any earlier warranty request on this order (repaired or not) → this one is a
  // chargeable service request (SRN). The old 30-day "priority" exception is gone.
  if (!repeat) {
    try {
      const prev = await env.DB.prepare(
        "SELECT claim_id, created_at FROM warranty_claims WHERE order_key = ? AND COALESCE(request_type, '') <> 'DRN' AND COALESCE(claim_not_used, 0) = 0 AND NOT (COALESCE(case_id, '') = '' AND close_reason IN ('Solved without pickup', 'Customer not responding', 'Customer doesn''t want the service', 'Duplicate request')) AND (claim_id LIKE 'WRN-%' OR warranty_status = 'Under warranty') ORDER BY created_at DESC LIMIT 1"
      ).bind(orderKey).first();
      if (prev) repeat = { ref: prev.claim_id, at: String(prev.created_at || ''), ms: Date.now() };
    } catch (e) { console.error('earlier-claim check failed:', e.message); }
  }
  if (repeat) {
    repeat.kind = 'used';
    warrantyStatus = 'Out of warranty';
  }
  const skus = w.found ? (w.items || []).map(it => it.sku + (it.qty > 1 ? ' x' + it.qty : '')).join(', ') : '';
  // Out-of-warranty charges agreement (website checkbox, field charges_consent: true).
  // Enforced only once the website sends it — turn on with Worker var REQUIRE_CHARGES_CONSENT = '1'.
  const chargesConsent = b.charges_consent === true;
  if (warrantyStatus === 'Out of warranty' && !chargesConsent && env.REQUIRE_CHARGES_CONSENT === '1')
    throw claimErr('Your product is out of warranty. Please tick that you agree to pay the pickup, delivery, service and spare-part charges.');

  // Claim ID: <prefix>-YYMMDD-NN (IST date, per-day serial per prefix).
  // Older requests keep their WC- IDs.
  const prefix = srIdPrefix(warrantyStatus);
  const claimId = await insertWithSerialId(env.DB, prefix, 'warranty_claims', 'claim_id', id => env.DB.prepare(
    `INSERT INTO warranty_claims (claim_id, order_id, order_key, platform, product, name, phone, email,
      issue_type, description, address, pincode, city, state, warranty_status, order_date, warranty_until, order_skus, file_count, ip)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).bind(
    id, f.order_id, orderKey, f.platform, f.product, f.name, f.phone, f.email || null,
    f.issue_type, f.description, f.address, f.pincode, f.city, f.state,
    warrantyStatus, w.order_date || null, w.warranty_until || null, skus, files.length, ip
  ));

  const v = x => x ? String(x) : '-';
  const to = CC_ORDER_EMAIL_TEST_MODE ? CC_ORDER_EMAIL_TEST_TO : SR_ALERT_EMAIL_TO;
  const text = [
    'A new service request was submitted on the website.', '',
    'Claim ID        : ' + claimId,
    'Warranty status : ' + warrantyStatus + (w.found ? ' (ordered ' + w.order_date + ', valid until ' + w.warranty_until + ')' : ''),
    'Charges agreed  : ' + (chargesConsent ? 'Yes (ticked on website)' : 'No'),
    '', '— Customer —',
    'Name            : ' + f.name,
    'Mobile          : ' + f.phone,
    'Email           : ' + v(f.email),
    'Pickup address  : ' + f.address + ', ' + [f.city, f.state].filter(Boolean).join(', ') + ' - ' + f.pincode,
    '', '— Order —',
    'Order ID        : ' + f.order_id,
    'Platform        : ' + f.platform + (w.found ? ' (our records: ' + w.platform + ')' : ''),
    'Product (cust.) : ' + f.product,
    'Order SKUs      : ' + v(skus),
    '', '— Issue —',
    'Type            : ' + f.issue_type,
    'Description     : ' + f.description,
    '', 'Attachments: ' + photos.length + ' photo(s)' + (files.length > photos.length ? ' + 1 video' : '') + '.',
    '', 'Review it and act on it in the Customer Care Dashboard → New requests:',
    'https://naimuddin74667.github.io/Tomahawk/Customer-Care/Dashboard/'
  ].join('\n');
  await sendGmailMessage(env, {
    to, replyTo: f.email || undefined,
    subject: (CC_ORDER_EMAIL_TEST_MODE ? '[TEST] ' : '') + `Service Request ${claimId} · ${f.name} · ${f.order_id} · ${warrantyStatus}`,
    text, attachments: files.map((x, i) => ({ ...x, filename: claimId + '_' + (i + 1) + '_' + x.filename }))
  });
  await env.DB.prepare("UPDATE warranty_claims SET emailed_at = datetime('now') WHERE claim_id = ?").bind(claimId).run();
  if (repeat) {
    try {
      await env.DB.prepare('UPDATE warranty_claims SET repeat_of = ?, repeat_kind = ?, repeat_delivered_at = ? WHERE claim_id = ?')
        .bind(repeat.ref, repeat.kind, repeat.at, claimId).run();
      await srAddEvent(env.DB, claimId, { by: 'system', kind: 'note', note: repeat.kind === 'priority'
        ? 'REPEAT — HIGH PRIORITY: same order came back within ' + SR_REPEAT_DAYS + ' days of our delivery (' + repeat.ref + ', delivered ' + repeat.at.slice(0, 10) + ')'
        : 'Warranty claim already used on this order (' + repeat.ref + ', ' + repeat.at.slice(0, 10) + ') — chargeable service request (one free claim per order)' }, {});
    } catch (e) { console.error('repeat mark failed:', e.message); }
  }
  if (chargesConsent) {
    try { await srAddEvent(env.DB, claimId, { by: 'customer', kind: 'consent',
      note: 'Agreed on the website to pay pickup, delivery, service and spare-part charges if out of warranty' }, {}); }
    catch (e) { console.error('consent event failed:', e.message); }
  }

  // Keep the photos / video so the care team can review them on the dashboard
  // (best effort — the email above already carries them).
  try {
    const saved = await srUploadFiles(env, claimId, files);
    if (saved.length) await env.DB.prepare('UPDATE warranty_claims SET files_json = ? WHERE claim_id = ?').bind(JSON.stringify(saved), claimId).run();
  } catch (e) { console.error('service request file store failed:', e.message); }

  // WhatsApp "Request received" from the main number via Zoho Desk (best effort).
  try {
    const productName = (w.found && (w.items || []).map(it => it.name).filter(Boolean)[0]) || f.product;
    const wa = await srSendWhatsAppReceived(env, { claimId, name: f.name, phone: f.phone, email: f.email, product: productName });
    if (wa.sent || wa.error) await srAddEvent(env.DB, claimId, { by: 'system', kind: 'note',
      note: wa.sent ? 'WhatsApp "Request received" sent to customer' : 'WhatsApp not sent (' + wa.error + ')' }, {});
  } catch (e) { console.error('claim WhatsApp failed:', e.message); }

  // No-reply confirmation to the customer (best effort — never fails the claim).
  if (f.email) {
    try {
      const via = await srSendReceivedEmail(env, { claimId, name: f.name, email: f.email, product: f.product,
        orderId: f.order_id, issue: f.issue_type, warrantyStatus, until: w.warranty_until });
      await srAddEvent(env.DB, claimId, { by: 'system', kind: 'note', note: 'Confirmation email sent to customer (' + via + ')' }, {});
    } catch (e) {
      console.error('claim confirmation email failed:', e.message);
      await srAddEvent(env.DB, claimId, { by: 'system', kind: 'note', note: 'Confirmation email NOT sent: ' + String(e.message).slice(0, 200) }, {}).catch(() => {});
    }
  }
  return { ok: true, claim_id: claimId, warranty_status: warrantyStatus,
    ...(repeat ? { repeat: repeat.kind, notice: repeat.kind === 'priority' ? SR_REPEAT_NOTICE : SR_USED_NOTICE } : {}) };
}

// ══════════════════════════════════════════════════════════════════
// DELIVERY ISSUE REQUESTS — DRN- (17-Nov-2026)
// ══════════════════════════════════════════════════════════════════
// Website (Shopify) orders only, reported within 7 days of the parcel's
// delivery: missing part, wrong product, damaged in transit, not working on
// arrival, short quantity. Same table / files / Dashboard as WRN-/SRN-
// (warranty_claims, request_type = 'DRN', warranty_status = 'Delivery issue',
// handled free like a warranty request). One DRN per order + item, ever.
// Customer page: tomahawk.tools/pages/delivery-issue (SK)
//   1. POST drnLookup   { order, phone | email }         → items + whether each can be reported
//   2. POST warrantyClaimSubmit { request_type:'DRN', … } → DRN-YYMMDD-NN
// Amazon / Flipkart orders use the marketplace's own returns.
const DRN_WINDOW_DAYS = 7;
// Orders accepted past the 7-day window on an exceptional basis (team decision).
// Key = website order number (digits only). Remove the line once the DRN is raised.
const DRN_LATE_OK = {
  '2971': 'Accepted on exceptional basis — 18-Nov-2026',
};
const DRN_ISSUES = ['Missing part / accessory', 'Wrong product', 'Damaged in transit', 'Not working on arrival', 'Short quantity'];
const DRN_VIDEO_ISSUES = ['Damaged in transit', 'Not working on arrival'];   // unboxing / issue video required
const DRN_DETAIL_ISSUES = ['Missing part / accessory', 'Wrong product', 'Damaged in transit', 'Short quantity'];

function isDrnRow(row) { return !!row && (row.request_type === 'DRN' || /^DRN-/.test(row.claim_id || '')); }
// Free requests: under warranty, or a delivery issue (no payments, no final invoice)
function srIsFree(row) { return !!row && (row.warranty_status === 'Under warranty' || row.warranty_status === 'Delivery issue'); }

// Whole calendar days (IST) between a delivered time and today.
function istDaysSince(iso) {
  const ms = Date.parse(/[zZ]|[+-]\d\d:?\d\d$/.test(iso) ? iso : String(iso).replace(' ', 'T') + 'Z');
  if (isNaN(ms)) return null;
  const day = x => Math.floor((x + 5.5 * 3600 * 1000) / 864e5);
  return day(Date.now()) - day(ms);
}

// ── Delivery date for a website order (26-Nov-2026) ──
// Used by the public warrantyLookup so the Service Request page can send
// customers within 7 days of delivery to the Delivery Issue form.
// Latest delivered parcel of the order (live courier scan first, Shopify's
// own date as fallback). null = not delivered yet / not found / Shopify down.
async function websiteDeliveredAt(env, orderNum) {
  const num = String(orderNum || '').replace(/\D/g, '');
  if (!num || num.length > 6 || !shopifyConfigured(env)) return null;
  const data = await shopifyGql(env, `query($q: String!) { orders(first: 5, query: $q) { nodes {
      name cancelledAt fulfillments(first: 10) { status deliveredAt displayStatus trackingInfo(first: 3) { company number } } } } }`, { q: 'name:' + num });
  const o = ((data && data.orders && data.orders.nodes) || []).find(x => String(x.name).replace(/\D/g, '') === num);
  if (!o || o.cancelledAt) return null;
  const dates = [];
  for (const f of (o.fulfillments || []).filter(x => String(x.status || '').toUpperCase() !== 'CANCELLED')) {
    const ti = (f.trackingInfo || [])[0] || {};
    const live = await drnParcelDelivered(env, ti.company, ti.number).catch(() => ({}));
    const at = live.delivered_at || f.deliveredAt || null;
    if (at) dates.push(at);
  }
  return dates.length ? dates.sort().pop() : null;
}

// Adds delivered_at (+ days_since_delivery, IST days) to a warrantyLookup()
// result for website orders. Never fails the lookup — on any error the
// fields are simply left empty and the page keeps its old behaviour.
async function withWebsiteDeliveredAt(env, orderId, w) {
  if (!w || !w.found || w.cancelled || !/website|shopify/i.test(w.platform || '')) return w;
  try {
    const at = await websiteDeliveredAt(env, orderId);
    return { ...w, delivered_at: at, days_since_delivery: at ? istDaysSince(at) : null };
  } catch (e) {
    console.warn('warrantyLookup delivered_at', e.message);
    return { ...w, delivered_at: null, days_since_delivery: null };
  }
}

// Live courier check of one website parcel → { stage, delivered_at } (best effort).
async function ccDeliveredDate(env, claimId) {
  await ensureServiceRequestCols(env.DB);
  const r = await env.DB.prepare('SELECT claim_id, platform, order_id, delivered_at FROM warranty_claims WHERE claim_id = ?').bind(claimId).first();
  if (!r) return { ok: false, error: 'No such request' };
  if (r.delivered_at) return { ok: true, delivered_at: r.delivered_at, cached: true };
  const num = String(r.order_id || '').replace(/\D/g, '');
  // Amazon / Flipkart / others: Unicommerce mirror — package status, and the date when UC has it
  if (!/website|shopify/i.test(r.platform || '') || !num || num.length > 6) return ccDeliveredFromUc(env, claimId, r.order_id);
  if (!shopifyConfigured(env)) return { ok: true, delivered_at: null, reason: 'Shopify not configured' };
  const data = await shopifyGql(env, `query($q: String!) { orders(first: 5, query: $q) { nodes {
      name fulfillments(first: 10) { status deliveredAt displayStatus trackingInfo(first: 3) { company number } } } } }`, { q: 'name:' + num });
  const o = ((data && data.orders && data.orders.nodes) || []).find(x => String(x.name).replace(/\D/g, '') === num);
  if (!o) return { ok: true, delivered_at: null, reason: 'Order not found in Shopify' };
  const dates = [];
  for (const f of (o.fulfillments || []).filter(x => String(x.status || '').toUpperCase() !== 'CANCELLED')) {
    const ti = (f.trackingInfo || [])[0] || {};
    const live = await drnParcelDelivered(env, ti.company, ti.number).catch(() => ({}));
    const at = live.delivered_at || f.deliveredAt || null;
    if (at) dates.push(at);
  }
  if (!dates.length) return { ok: true, delivered_at: null, reason: 'Not delivered yet' };
  const at = dates.sort().pop();
  await env.DB.prepare('UPDATE warranty_claims SET delivered_at = ? WHERE claim_id = ? AND delivered_at IS NULL').bind(at, claimId).run();
  return { ok: true, delivered_at: at };
}

async function ccDeliveredFromUc(env, claimId, orderId) {
  const oid = String(orderId || '').trim();
  if (!oid || !env.SUPABASE_URL || !env.SUPABASE_SECRET_KEY) return { ok: true, delivered_at: null, reason: 'No order ID' };
  const sb = env.SUPABASE_URL.replace(/\/$/, '') + '/rest/v1/';
  const get = async path => { const x = await fetch(sb + path, { headers: supabaseHeaders(env) }); return x.ok ? x.json() : []; };
  const enc = encodeURIComponent(oid.replace(/[(),]/g, ''));
  const ords = await get('uc_orders?select=code&or=(display_order_code.eq.' + enc + ',code.eq.' + enc + ')&limit=5');
  if (!Array.isArray(ords) || !ords.length) return { ok: true, delivered_at: null, status: null, reason: 'Order not in Unicommerce' };
  const pk = await get('uc_shipping_packages?select=status,raw->>delivered&sale_order_code=in.(' + ords.map(o => encodeURIComponent(o.code)).join(',') + ')');
  const list = Array.isArray(pk) ? pk : [];
  const dates = list.map(p => p.delivered).filter(Boolean).map(v => (/^\d+$/.test(String(v)) ? new Date(Number(v)).toISOString() : String(v))).sort();
  const delivered = list.some(p => /DELIVERED/i.test(p.status || ''));
  if (dates.length) {
    const at = dates.pop();
    await env.DB.prepare('UPDATE warranty_claims SET delivered_at = ? WHERE claim_id = ? AND delivered_at IS NULL').bind(at, claimId).run();
    return { ok: true, delivered_at: at, source: 'unicommerce' };
  }
  return { ok: true, delivered_at: null, status: delivered ? 'Delivered' : (list[0] && list[0].status) || null,
    reason: delivered ? 'Delivered — the marketplace does not share the delivery date' : 'Not delivered yet (Unicommerce)' };
}

async function drnParcelDelivered(env, company, awb) {
  const courier = /ekart/i.test(company || '') ? 'Ekart' : /delhivery/i.test(company || '') ? 'Delhivery' : '';
  awb = String(awb || '').trim();
  try {
    if (courier === 'Delhivery' && /^\d{6,20}$/.test(awb) && env.DELHIVERY_API_TOKEN) {
      const base = env.DELHIVERY_BASE_URL || 'https://track.delhivery.com';
      const r = await fetch(base + '/api/v1/packages/json/?waybill=' + awb, { headers: { 'Authorization': 'Token ' + env.DELHIVERY_API_TOKEN } });
      const j = await r.json().catch(() => null);
      const s = j && j.ShipmentData && j.ShipmentData[0] && j.ShipmentData[0].Shipment;
      if (s) { const d = deriveDelhiveryStage(s, 'forward'); return { stage: d.stage, delivered_at: delhiveryDeliveredAt(s, d.stage) || null }; }
    } else if (courier === 'Ekart' && /^[A-Za-z0-9]{6,40}$/.test(awb)) {
      const r = await fetch(ekartBase(env) + '/api/v1/track/' + awb);
      const j = await r.json().catch(() => null);
      const tr = j && j.track;
      if (tr) { const d = deriveEkartStage(tr, 'forward'); return { stage: d.stage, delivered_at: ekartDeliveredAt(tr, d.stage) || null }; }
    }
  } catch (e) { console.warn('drn parcel track', courier, awb, e.message); }
  return { stage: null, delivered_at: null };
}

// Find the Shopify order (order no. + mobile OR email must match) and work out,
// item by item, whether it can be reported. Never trusts the browser: the
// submit runs this again. Same "not found" answer for no order / wrong contact.
async function drnOrder(env, orderRaw, phoneRaw, emailRaw) {
  const num = String(orderRaw || '').replace(/\D/g, '');
  const phone = normPhone(phoneRaw);
  const email = String(emailRaw || '').trim().toLowerCase();
  if (!num || num.length > 10 || (!phone && !validEmail(email)))
    return { ok: false, code: 'bad_input', error: 'Enter your order number and the mobile number or email used on the order.' };
  if (!shopifyConfigured(env)) return { ok: false, code: 'not_configured', error: "This isn't available right now — please chat with us on WhatsApp " + SR_HELP_WHATSAPP + '.' };
  const data = await shopifyGql(env, `query($q: String!) {
    orders(first: 5, query: $q) { nodes {
      id name createdAt cancelledAt email phone
      shippingAddress { phone } billingAddress { phone }
      lineItems(first: 50) { nodes { id title variantTitle sku quantity currentQuantity } }
      fulfillments(first: 10) {
        status deliveredAt displayStatus
        trackingInfo(first: 3) { company number }
        fulfillmentLineItems(first: 50) { nodes { quantity lineItem { id } } }
      }
    } } }`, { q: 'name:' + num });
  const o = ((data && data.orders && data.orders.nodes) || []).find(x => String(x.name).replace(/\D/g, '') === num);
  const notFound = { ok: false, code: 'not_found', error: "We couldn't find an order with these details. Check the order number and the mobile number or email used on the order." };
  if (!o) return notFound;
  const phones = [o.phone, o.shippingAddress && o.shippingAddress.phone, o.billingAddress && o.billingAddress.phone].map(normPhone).filter(Boolean);
  const byPhone = !!phone && phones.includes(phone);
  const byEmail = !!email && String(o.email || '').toLowerCase() === email;
  if (!byPhone && !byEmail) return notFound;
  if (o.cancelledAt) return { ok: false, code: 'cancelled', error: 'This order was cancelled, so there is nothing to report here.' };

  // Parcels → delivered time (live courier scan first, Shopify's own as fallback)
  const fuls = [];
  for (const f of (o.fulfillments || []).filter(x => String(x.status || '').toUpperCase() !== 'CANCELLED')) {
    const ti = (f.trackingInfo || [])[0] || {};
    const live = await drnParcelDelivered(env, ti.company, ti.number);
    let at = live.delivered_at || f.deliveredAt || null;
    if (!at && String(f.displayStatus || '').toUpperCase() === 'DELIVERED') at = f.deliveredAt || null;
    fuls.push({ at, lines: ((f.fulfillmentLineItems && f.fulfillmentLineItems.nodes) || []).map(n => n.lineItem && n.lineItem.id).filter(Boolean) });
  }

  await ensureServiceRequestCols(env.DB);
  const orderKey = normOrderId(num);
  const prior = (await env.DB.prepare("SELECT claim_id, line_id, order_skus FROM warranty_claims WHERE order_key = ? AND (request_type = 'DRN' OR claim_id LIKE 'DRN-%' OR prev_claim_id LIKE 'DRN-%')")
    .bind(orderKey).all()).results || [];

  const items = ((o.lineItems && o.lineItems.nodes) || []).map(li => {
    const qty = li.currentQuantity == null ? li.quantity : li.currentQuantity;
    const mine = fuls.filter(f => f.lines.includes(li.id));
    const dates = mine.map(f => f.at).filter(Boolean).sort();
    const deliveredAt = dates.length ? dates[dates.length - 1] : null;   // last parcel with this item
    const days = deliveredAt ? istDaysSince(deliveredAt) : null;
    const done = prior.find(p => p.line_id === li.id);
    let state = 'open';
    if (done) state = 'reported';
    else if (!deliveredAt) state = 'not_delivered';
    else if (days > DRN_WINDOW_DAYS && !DRN_LATE_OK[num]) state = 'expired';
    return { line_id: li.id, sku: li.sku || '', title: li.title + (li.variantTitle ? ' — ' + li.variantTitle : ''), qty,
      delivered_at: deliveredAt, days_since: days, days_left: deliveredAt && state === 'open' ? Math.max(0, DRN_WINDOW_DAYS - days) : null,
      state, drn: done ? done.claim_id : null };
  }).filter(it => it.qty > 0);

  // Name + address need Shopify's protected-customer-data (name, address) access —
  // asked separately so a missing permission never breaks the lookup itself.
  let sa = {};
  try {
    const ad = await shopifyGql(env, `query($id: ID!) { order(id: $id) {
      shippingAddress { name address1 address2 city province zip } billingAddress { name } } }`, { id: o.id });
    sa = Object.assign({}, ad && ad.order && ad.order.billingAddress, ad && ad.order && ad.order.shippingAddress);
  } catch (e) { console.warn('drn address lookup', e.message); }
  return { ok: true, order: o.name, order_id: num, placed_at: o.createdAt, window_days: DRN_WINDOW_DAYS, items,
    // Prefill only what the customer typed to find the order
    contact: { phone: byPhone ? phone : '', email: byEmail ? email : '' },
    _private: { name: sa.name || '', email: String(o.email || '').toLowerCase(),
      address: [sa.address1, sa.address2].filter(Boolean).join(', '), city: sa.city || '', state: sa.province || '', pincode: String(sa.zip || '').replace(/\D/g, '').slice(0, 6) } };
}

// Public lookup for the page (step 1 → item list). Drops the private block.
async function drnLookup(env, b) {
  const raw = b.order || b.order_id;
  if (drnMarketplaceOf(raw)) return drnMarketOrder(env, raw, b.delivered_on);
  const r = await drnOrder(env, raw, b.phone, b.email);
  if (r.ok) delete r._private;
  return r;
}

// ── Marketplace orders on the delivery issue page (17-Nov-2026) ──
// Amazon / Flipkart customers may report delivery issues to us too; the team
// then decides (FOC part, replace, or "return it via the marketplace").
// The marketplace hides the buyer's mobile and address and we get no delivery
// date, so: no mobile check, the customer types name / mobile / address, and
// gives the DELIVERY DATE themselves — 7 days from that date, same rule as
// website orders (shown to the team as "as per customer").
function drnMarketplaceOf(raw) {
  const oc = checkOrderId('', raw);
  return oc.ok && (oc.platform === 'Amazon' || oc.platform === 'Flipkart') ? oc : null;
}
// delivered_on 'YYYY-MM-DD' → { ok, days } or { error }
function drnCheckDeliveredOn(d, orderDate) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(d || ''))) return { error: 'Please enter the date the parcel was delivered.' };
  const days = istDaysSince(d + 'T12:00:00+05:30');
  if (days == null) return { error: 'Please enter a valid delivery date.' };
  if (days < 0) return { error: 'The delivery date cannot be in the future.' };
  if (orderDate && d < String(orderDate).slice(0, 10)) return { error: 'The delivery date cannot be before the order date (' + fmtDateIN(orderDate) + ').' };
  return { ok: true, days };
}
async function drnMarketOrder(env, raw, deliveredOn) {
  const oc = drnMarketplaceOf(raw);
  let w = { found: false };
  try { w = await warrantyLookup(env, oc.order_id); } catch (e) { console.warn('drn marketplace lookup', e.message); }
  if (w.found && w.cancelled) return { ok: false, code: 'cancelled', error: 'This order was cancelled, so there is nothing to report here.' };
  await ensureServiceRequestCols(env.DB);
  const orderKey = normOrderId(oc.order_id);
  const prior = (await env.DB.prepare("SELECT claim_id, line_id FROM warranty_claims WHERE order_key = ? AND (request_type = 'DRN' OR claim_id LIKE 'DRN-%' OR prev_claim_id LIKE 'DRN-%')")
    .bind(orderKey).all()).results || [];
  let dd = null;
  if (deliveredOn) { dd = drnCheckDeliveredOn(deliveredOn, w.order_date); if (dd.error) return { ok: false, code: 'bad_date', error: dd.error }; }
  const mk = (line_id, sku, title, qty) => {
    const done = prior.find(x => x.line_id === line_id);
    const state = done ? 'reported' : dd && dd.days > DRN_WINDOW_DAYS ? 'expired' : 'open';
    return { line_id, sku, title, qty, delivered_at: deliveredOn || null, days_since: dd ? dd.days : null,
      days_left: dd && state === 'open' ? DRN_WINDOW_DAYS - dd.days : null, state, drn: done ? done.claim_id : null };
  };
  const items = w.found ? (w.items || []).map(it => mk('mp:' + it.sku, it.sku, it.name || it.sku, it.qty || 1)) : [];
  // Not in our records (or the item isn't listed): the customer types the product — one "other" report per order
  items.push(mk('mp:other', '', 'Other / not listed — type the product name', 1));
  return { ok: true, marketplace: true, platform: oc.platform, order: oc.order_id, order_id: oc.order_id, found: !!w.found,
    placed_at: w.order_date || null, window_days: DRN_WINDOW_DAYS, needs_contact: true, needs_delivered_on: true, items };
}

async function submitDeliveryIssue(env, b, ip) {
  const clean = (v, max) => String(v == null ? '' : v).replace(/\s+/g, ' ').trim().slice(0, max);
  const f = {
    order_id: clean(b.order_id, 20), line_id: clean(b.line_id, 80),
    phone: normPhone(clean(b.phone, 20)), email: clean(b.email, 120).toLowerCase(),
    issue_type: clean(b.issue_type, 60), issue_detail: clean(b.issue_detail, 300),
    description: String(b.description || '').trim().slice(0, 2000)
  };
  if (!/^[6-9]\d{9}$/.test(f.phone)) throw claimErr('Please enter a valid 10-digit mobile number.');
  if (f.email && !validEmail(f.email)) throw claimErr('Please enter a valid email, or leave it empty.');
  if (!f.line_id) throw claimErr('Please choose the item that has the issue.');
  if (DRN_ISSUES.indexOf(f.issue_type) === -1) throw claimErr('Please choose the issue type.');
  if (DRN_DETAIL_ISSUES.includes(f.issue_type) && !f.issue_detail) throw claimErr('Please fill in the issue details.');
  if (f.description.length < 20) throw claimErr('Please describe the issue in a little more detail (at least 20 characters).');
  if (b.consent !== true) throw claimErr('Please tick the confirmation box.');

  // Order + item checked again on our side (lookup_phone / lookup_email = what was typed on step 1).
  // Marketplace orders: delivery date + contact / address typed by the customer.
  const mp = drnMarketplaceOf(f.order_id);
  let ord;
  if (mp) {
    const dd = drnCheckDeliveredOn(clean(b.delivered_on, 10));
    if (dd.error) throw claimErr(dd.error);
    ord = await drnMarketOrder(env, f.order_id, clean(b.delivered_on, 10));
    if (!ord.ok) throw claimErr(ord.error);
    const name = clean(b.name, 80), address = clean(b.address, 300), pincode = clean(b.pincode, 6);
    if (name.length < 2) throw claimErr('Please enter your full name.');
    if (address.length < 10) throw claimErr('Please enter your full address.');
    if (!/^[1-9]\d{5}$/.test(pincode)) throw claimErr('Please enter a valid 6-digit pincode.');
    ord._private = { name, email: f.email, address, pincode, city: clean(b.city, 60), state: clean(b.state, 60) };
    const other = ord.items.find(x => x.line_id === 'mp:other');
    if (other && f.line_id === 'mp:other') {
      const prod = clean(b.product, 120);
      if (prod.length < 3) throw claimErr('Please type the product name.');
      other.title = prod;
    }
  } else {
    ord = await drnOrder(env, f.order_id, b.lookup_phone || f.phone, b.lookup_email || f.email);
    if (!ord.ok) throw claimErr(ord.error);
  }
  const it = ord.items.find(x => x.line_id === f.line_id);
  if (!it) throw claimErr('That item is not on this order.');
  if (it.state === 'reported') {
    const ex = await env.DB.prepare('SELECT claim_id, phone FROM warranty_claims WHERE claim_id = ?').bind(it.drn).first();
    if (ex && ex.phone === f.phone) return { ok: true, existing: true, claim_id: it.drn };
    throw claimErr('This item has already been reported. Track it on the Track Your Request page with the mobile number you gave then.');
  }
  if (it.state === 'not_delivered') throw claimErr('This item has not been delivered yet. You can track it on the Track Order page.');
  if (it.state === 'expired') throw claimErr('This item was delivered more than ' + DRN_WINDOW_DAYS + ' days ago. ' +
    (mp ? 'For a return or refund, please use your ' + mp.platform + ' app. For a fault, raise a service request.' : 'Please raise a service request instead.'));
  if (f.issue_type === 'Short quantity' && !(it.qty > 1)) throw claimErr('Short quantity is only for items ordered as 2 or more.');

  const files = (Array.isArray(b.files) ? b.files : []).slice(0, 4).map((x, i) => ({
    mime: String(x.type || ''), base64: String(x.data || ''), filename: String(x.name || ('file' + (i + 1))).slice(0, 80)
  })).filter(x => x.base64 && /^(image|video)\//.test(x.mime));
  const photos = files.filter(x => x.mime.startsWith('image/'));
  if (photos.length < 2) throw claimErr('Please add a photo of the outer box and a photo of the product.');
  if (photos.length > 3 || files.length - photos.length > 1) throw claimErr('Up to 3 photos and 1 video, please.');
  if (DRN_VIDEO_ISSUES.includes(f.issue_type) && files.length === photos.length) throw claimErr('Please add a short video showing the issue.');
  if (files.reduce((n, x) => n + x.base64.length, 0) > CLAIM_MAX_BYTES) throw claimErr('Files are too large — please use a shorter video or fewer photos.');

  await ensureServiceRequestCols(env.DB);
  const p = ord._private;
  const orderDate = String(ord.placed_at || '').slice(0, 10) || null;
  const until = orderDate ? warrantyFromDate(orderDate).until : null;
  const name = p.name || 'Customer';
  const email = f.email || p.email || '';
  const sku = it.sku ? it.sku + (it.qty > 1 ? ' x' + it.qty : '') : '';
  const claimId = await insertWithSerialId(env.DB, 'DRN', 'warranty_claims', 'claim_id', id => env.DB.prepare(
    `INSERT INTO warranty_claims (claim_id, order_id, order_key, platform, product, name, phone, email,
      issue_type, description, address, pincode, city, state, warranty_status, order_date, warranty_until, order_skus, file_count, ip,
      request_type, line_id, issue_detail, delivered_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).bind(
    id, ord.order_id, normOrderId(ord.order_id), mp ? mp.platform : 'Website (Shopify)', it.title, name, f.phone, email || null,
    f.issue_type, f.description, p.address, p.pincode, p.city, p.state,
    'Delivery issue', orderDate, until, sku, files.length, ip,
    'DRN', it.line_id, f.issue_detail || null, it.delivered_at
  ));
  const deliveredDay = String(it.delivered_at).slice(0, 10);
  await srAddEvent(env.DB, claimId, { by: 'customer', kind: 'note',
    note: 'Delivery issue · ' + f.issue_type + (f.issue_detail ? ' — ' + f.issue_detail : '') + ' · delivered ' + deliveredDay + (mp ? ' as per customer (' + mp.platform + ' order)' : '') + ' (' + it.days_since + ' day(s) before reporting)' + (!mp && DRN_LATE_OK[ord.order_id] ? ' · LATE — ' + DRN_LATE_OK[ord.order_id] : '') }, {});

  // Team email (photos attached) — same mailbox as service requests
  const v = x => x ? String(x) : '-';
  const text = [
    'A new DELIVERY ISSUE was reported on the website (within ' + DRN_WINDOW_DAYS + ' days of delivery).', '',
    'Request ID      : ' + claimId,
    'Issue           : ' + f.issue_type + (f.issue_detail ? ' — ' + f.issue_detail : ''),
    'Delivered       : ' + deliveredDay + ' (' + it.days_since + ' day(s) ago)' + (mp ? ' — as per customer' : ''), '',
    ...(mp ? ['Marketplace     : ' + mp.platform + ' order — if it should be returned, close with "Return via marketplace"', ''] : []),
    '— Customer —',
    'Name            : ' + name, 'Mobile          : ' + f.phone, 'Email           : ' + v(email),
    'Address         : ' + [p.address, p.city, p.state].filter(Boolean).join(', ') + ' - ' + p.pincode, '',
    '— Order —',
    'Order           : ' + ord.order, 'Item            : ' + it.title + ' · qty ' + it.qty, 'SKU             : ' + v(it.sku), '',
    'Customer says   : ' + f.description, '',
    'Attachments: ' + photos.length + ' photo(s)' + (files.length > photos.length ? ' + 1 video' : '') + '.', '',
    'Review it in the Customer Care Dashboard → New requests → Delivery issues:',
    'https://naimuddin74667.github.io/Tomahawk/Customer-Care/Dashboard/'
  ].join('\n');
  try {
    await sendGmailMessage(env, {
      to: CC_ORDER_EMAIL_TEST_MODE ? CC_ORDER_EMAIL_TEST_TO : SR_ALERT_EMAIL_TO, replyTo: email || undefined,
      subject: (CC_ORDER_EMAIL_TEST_MODE ? '[TEST] ' : '') + `Delivery Issue ${claimId} · ${name} · ${ord.order} · ${f.issue_type}`,
      text, attachments: files.map((x, i) => ({ ...x, filename: claimId + '_' + (i + 1) + '_' + x.filename }))
    });
    await env.DB.prepare("UPDATE warranty_claims SET emailed_at = datetime('now') WHERE claim_id = ?").bind(claimId).run();
  } catch (e) { console.error('DRN team email failed:', e.message); }

  try {
    const saved = await srUploadFiles(env, claimId, files);
    if (saved.length) await env.DB.prepare('UPDATE warranty_claims SET files_json = ? WHERE claim_id = ?').bind(JSON.stringify(saved), claimId).run();
  } catch (e) { console.error('DRN file store failed:', e.message); }

  try {
    const wa = await srSendWhatsAppReceived(env, { claimId, name, phone: f.phone, email, product: it.title });
    if (wa.sent || wa.error) await srAddEvent(env.DB, claimId, { by: 'system', kind: 'note',
      note: wa.sent ? 'WhatsApp "Request received" sent to customer' : 'WhatsApp not sent (' + wa.error + ')' }, {});
  } catch (e) { console.error('DRN WhatsApp failed:', e.message); }

  if (email) {
    try {
      const via = await srSendReceivedEmail(env, { claimId, name, email, product: it.title, orderId: ord.order,
        issue: f.issue_type, warrantyStatus: 'Delivery issue', drn: true, delivered: deliveredDay });
      await srAddEvent(env.DB, claimId, { by: 'system', kind: 'note', note: 'Confirmation email sent to customer (' + via + ')' }, {});
    } catch (e) {
      console.error('DRN confirmation email failed:', e.message);
      await srAddEvent(env.DB, claimId, { by: 'system', kind: 'note', note: 'Confirmation email NOT sent: ' + String(e.message).slice(0, 200) }, {}).catch(() => {});
    }
  }
  return { ok: true, claim_id: claimId, request_type: 'DRN' };
}

// Dashboard: "Convert to WRN" — the report turned out to be a product fault,
// not a delivery problem. DRN-261117-01 → WRN-261117-NN (old ID kept in
// prev_claim_id so tracking and links keep working). Warranty from the order date.
async function srDrnToWrn(env, user, b) {
  await ensureServiceRequestCols(env.DB);
  const row = await env.DB.prepare('SELECT * FROM warranty_claims WHERE claim_id = ?').bind(String(b.claim_id || '').trim()).first();
  if (!row) return { ok: false, error: 'No such request' };
  if (!/^DRN-/.test(row.claim_id)) return { ok: false, error: 'Only DRN- requests can be converted' };
  if (['closed', 'not_covered'].includes(row.status)) return { ok: false, error: 'This request is closed' };
  if (row.case_id) return { ok: false, error: 'A shipment is already booked on this request (' + row.case_id + ')' };
  const other = await env.DB.prepare(
    "SELECT claim_id FROM warranty_claims WHERE order_key = ? AND claim_id <> ? AND COALESCE(request_type, '') <> 'DRN' AND COALESCE(status, 'new') NOT IN ('closed','not_covered') LIMIT 1"
  ).bind(row.order_key, row.claim_id).first();
  if (other) return { ok: false, error: 'This order already has an open request: ' + other.claim_id };
  const wd = row.order_date ? warrantyFromDate(row.order_date) : { under: true, until: row.warranty_until };
  const warrantyStatus = wd.under ? 'Under warranty' : 'Out of warranty';
  const prefix = srIdPrefix(warrantyStatus);
  // Same number, new prefix: DRN-261121-04 → WRN-261121-04 (21-Nov-2026)
  const cands = await typeChangeIdCandidates(env.DB, prefix, row.claim_id);
  let newId = null;
  for (const cand of cands) {
    if (newId) break;
    try {
      await env.DB.prepare("UPDATE warranty_claims SET claim_id = ?, prev_claim_id = ?, request_type = 'WRN_FROM_DRN', warranty_status = ?, warranty_until = ? WHERE claim_id = ?")
        .bind(cand, row.claim_id, warrantyStatus, wd.until || row.warranty_until, row.claim_id).run();
      newId = cand;
    } catch (e) { if (!/UNIQUE|PRIMARY KEY|constraint/i.test(e.message || '')) throw e; }
  }
  if (!newId) return { ok: false, error: 'Could not allocate a ' + prefix + ' ID — try again' };
  const note = String(b.note || '').replace(/\s+/g, ' ').trim().slice(0, 300);
  await srAddEvent(env.DB, newId, { by: (user && user.username) || 'unknown', kind: 'converted',
    note: row.claim_id + ' → ' + newId + ' · delivery issue converted to a ' + (prefix === 'WRN' ? 'warranty' : 'service') + ' request' + (note ? ' · ' + note : '') }, {});
  return { ok: true, claim_id: newId, prev_claim_id: row.claim_id, warranty_status: warrantyStatus };
}


// Repeat claims (14-Nov-2026)
const SR_REPEAT_DAYS = 30;
const SR_REPEAT_NOTICE = 'We see we serviced this product recently. Your request is marked high priority and our team will contact you soon.';
const SR_USED_NOTICE = 'You have already claimed warranty service for this order. This request is registered as a paid service request — repair charges apply.';
// Latest time we delivered this order's product back to the customer after a
// service case (send-back delivered, or collected from us). Matches website
// requests (order_key) and manual cases (market_order_id).
// → { ms, at (ISO), ref (request / case ID) } or null
async function srLastDelivery(DB, orderKey) {
  if (!orderKey) return null;
  await ensureDelhiveryTable(DB);
  // DRN (delivery issue) shipments don't count as a warranty repair (17-Nov-2026)
  const claims = ((await DB.prepare("SELECT claim_id, case_id FROM warranty_claims WHERE order_key = ? AND case_id IS NOT NULL AND COALESCE(request_type, '') <> 'DRN'").bind(orderKey).all()).results) || [];
  const caseIds = claims.map(c => c.case_id);
  const refOf = {}; claims.forEach(c => { refOf[c.case_id] = c.claim_id; });
  // Reverse cases for this order: by request link, or by the saved customer order ID
  const revs = ((await DB.prepare(
    "SELECT order_id, linked_order_id, handed_over_at, market_order_id, claim_id FROM delhivery_orders WHERE direction = 'reverse' AND delhivery_ok = 1 AND (UPPER(REPLACE(REPLACE(market_order_id, ' ', ''), '#', '')) = ? OR order_id IN (SELECT value FROM json_each(?)))"
  ).bind(orderKey, JSON.stringify(caseIds)).all()).results) || [];
  let best = null;
  const take = (iso, ref) => {
    const ms = Date.parse(/[zZ]|[+-]\d\d:?\d\d$/.test(iso) ? iso : String(iso).replace(' ', 'T') + 'Z');
    if (!isNaN(ms) && (!best || ms > best.ms)) best = { ms, at: new Date(ms).toISOString(), ref };
  };
  for (const r of revs) {
    if (/^DRN-/.test(r.claim_id || '')) continue;
    const ref = r.claim_id || refOf[r.order_id] || r.order_id;
    if (r.handed_over_at) take(r.handed_over_at, ref);
    // Send-back (and any re-send after an RTO) delivered to the customer
    const fws = ((await DB.prepare(
      "SELECT delivered_at, tracked_at FROM delhivery_orders WHERE direction = 'forward' AND delhivery_ok = 1 AND cancelled_at IS NULL AND track_stage = 'Delivered' AND (order_id = ? OR linked_order_id = ?)"
    ).bind(r.linked_order_id || '', r.order_id).all()).results) || [];
    for (const f of fws) take(f.delivered_at || f.tracked_at, ref);
  }
  return best;
}

// ══════════════════════════════════════════════════════════════════
// SHIKHAR'S CARE DESK INTEGRATION (SK 15-Oct-2026)
// His server books Ekart reverse pickups for approved service requests
// itself, then tells us here so our dashboard shows the pickup and the
// team never books a second one. Auth: X-Care-Key header == env.CARE_KEY.
// ══════════════════════════════════════════════════════════════════

// Constant-time compare so the key can't be guessed byte by byte.
function careKeyOk(request, env) {
  const want = String(env.CARE_KEY || '');
  const got = String(request.headers.get('X-Care-Key') || '');
  if (!want || got.length !== want.length) return false;
  let diff = 0;
  for (let i = 0; i < want.length; i++) diff |= want.charCodeAt(i) ^ got.charCodeAt(i);
  return diff === 0;
}

// POST { claim_id, courier, waybill, order_number, booked_by, booked_at,
//        job_type?, products_desc?, quantity?, total_amount? }
// → reverse row in delhivery_orders + claim approved and linked.
// Idempotent: the same order_number or waybill again returns ok, no insert.
async function externalPickupRecord(env, b) {
  const s = (v, max) => String(v == null ? '' : v).trim().slice(0, max);
  const claimId = s(b.claim_id, 40), orderNo = s(b.order_number, 40), waybill = s(b.waybill, 60);
  const courier = s(b.courier, 20) || 'Ekart', bookedBy = s(b.booked_by, 60) || 'care-desk';
  if (!claimId || !orderNo || !waybill) return { ok: false, error: 'claim_id, order_number and waybill are required' };

  await ensureServiceRequestCols(env.DB);
  await ensureDelhiveryTable(env.DB);
  // An NV- ID that our team has since verified still finds the request (prev_claim_id).
  const claim = await env.DB.prepare('SELECT * FROM warranty_claims WHERE claim_id = ? OR prev_claim_id = ?').bind(claimId, claimId).first();
  if (!claim) return { ok: false, error: 'No such request: ' + claimId };

  // Already recorded (retry from his side) → same answer, nothing new.
  const dup = await env.DB.prepare(
    "SELECT order_id FROM delhivery_orders WHERE order_id = ? OR (waybill = ? AND waybill <> '') LIMIT 1"
  ).bind(orderNo, waybill).first();
  if (dup) return { ok: true, existing: true, case_id: dup.order_id };

  // Our team already booked a different pickup for this request.
  if (claim.case_id) return { ok: false, error: 'Request already has a pickup booked: ' + claim.case_id };

  // Shipment details in the same shape our own bookings store, so every
  // dashboard view (name, phone, address, product) works unchanged.
  const ship = {
    order: orderNo, name: claim.name, phone: claim.phone, add: claim.address,
    pin: claim.pincode, city: claim.city, state: claim.state,
    products_desc: s(b.products_desc, 200) || claim.product || '',
    quantity: parseInt(b.quantity, 10) || 1, total_amount: Number(b.total_amount) || 0,
    payment_mode: 'Pickup', hsn_code: '8467'
  };
  const jobType = ['Repair', 'Replacement', 'Refund'].includes(b.job_type) ? b.job_type : 'Repair';
  const bookedAt = s(b.booked_at, 40) || new Date().toISOString();

  await env.DB.prepare(`
    INSERT INTO delhivery_orders (order_id, waybill, status, delhivery_ok, payload_json, response_json, created_by,
                                  job_type, remark, courier, direction, market_order_id, track_stage, claim_id, created_at)
    VALUES (?, ?, 'created', 1, ?, ?, ?, ?, ?, ?, 'reverse', ?, 'Created', ?, datetime('now'))
  `).bind(
    orderNo, waybill, JSON.stringify({ shipments: [ship] }),
    JSON.stringify({ source: 'care-desk', booked_at: bookedAt }),
    bookedBy, jobType, (claim.claim_id + ' · ' + (claim.issue_type || '') + ' · booked by Care Desk').slice(0, 300),
    courier, claim.order_id || null, claim.claim_id
  ).run();

  await srAddEvent(env.DB, claim.claim_id, { by: bookedBy, kind: 'approve', note: 'Pickup booked by Care Desk (' + courier + ' ' + waybill + ')',
    case_id: orderNo, emailed: false }, { status: 'approved', case_id: orderNo });
  return { ok: true, case_id: orderNo };
}

// ── Product registration (tomahawk.tools form) ──
async function ensureWarrantyRegistrationsTable(DB) {
  await DB.prepare(`CREATE TABLE IF NOT EXISTS warranty_registrations (
    registration_id TEXT PRIMARY KEY, created_at TEXT DEFAULT (datetime('now')),
    name TEXT, phone TEXT, email TEXT,
    pincode TEXT, city TEXT, state TEXT, address TEXT,
    platform TEXT, order_id TEXT, product TEXT, purchase_date TEXT,
    lang TEXT, files_json TEXT, ip TEXT
  )`).run();
}

async function submitWarrantyRegistration(env, b, ip) {
  const clean = (v, max) => String(v == null ? '' : v).replace(/\s+/g, ' ').trim().slice(0, max);
  const f = {
    name: clean(b.name, 80), phone: normPhone(clean(b.phone, 20)),
    email: clean(b.email, 120).toLowerCase(), pincode: clean(b.pincode, 6),
    city: clean(b.city, 60), state: clean(b.state, 60), address: clean(b.address, 300),
    platform: clean(b.platform, 30), order_id: normOrderId(clean(b.order_id, 40)), product: clean(b.product, 120),
    purchase_date: clean(b.purchase_date, 10), lang: clean(b.lang, 10)
  };
  if (f.name.length < 2) throw claimErr('Please enter your full name.');
  if (!/^[6-9]\d{9}$/.test(f.phone)) throw claimErr('Please enter a valid 10-digit mobile number.');
  if (f.email && !validEmail(f.email)) throw claimErr('Please enter a valid email, or leave it empty.');
  if (!/^[1-9]\d{5}$/.test(f.pincode)) throw claimErr('Please enter a valid 6-digit pincode.');
  if (f.address.length < 10) throw claimErr('Please enter your full address.');
  if (CLAIM_PLATFORMS.indexOf(f.platform) === -1) throw claimErr('Please choose where you bought it.');
  if (f.order_id) { const oc = checkOrderId(f.platform, f.order_id);
    if (!oc.ok) throw claimErr(oc.hint);
    f.order_id = oc.order_id; f.platform = oc.platform; }
  if (!f.product) throw claimErr('Please tell us which product.');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(f.purchase_date) || f.purchase_date > new Date().toISOString().slice(0, 10))
    throw claimErr('Please enter the purchase date.');
  if (b.consent !== true) throw claimErr('Please tick the confirmation box.');

  // Exactly one invoice: photo or PDF.
  const files = (Array.isArray(b.files) ? b.files : []).slice(0, 1).map(x => ({
    mime: String(x.type || ''), base64: String(x.data || ''), filename: String(x.name || 'invoice').slice(0, 80)
  })).filter(x => x.base64 && (/^image\//.test(x.mime) || x.mime === 'application/pdf'));
  if (!files.length) throw claimErr('Please add a photo or PDF of your invoice.');
  if (files[0].base64.length > 8 * 1024 * 1024) throw claimErr('The invoice file is too large — please use a smaller photo.');

  await ensureWarrantyRegistrationsTable(env.DB);
  const regId = await insertWithSerialId(env.DB, 'WR', 'warranty_registrations', 'registration_id', id => env.DB.prepare(
    `INSERT INTO warranty_registrations (registration_id, name, phone, email, pincode, city, state, address,
      platform, order_id, product, purchase_date, lang, ip) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).bind(id, f.name, f.phone, f.email || null, f.pincode, f.city, f.state, f.address,
         f.platform, f.order_id || null, f.product, f.purchase_date, f.lang || null, ip));

  // Invoice goes to the same private Supabase bucket as service-request photos
  // (best effort — the registration is saved either way).
  try {
    const saved = await srUploadFiles(env, regId, files);
    if (saved.length) await env.DB.prepare('UPDATE warranty_registrations SET files_json = ? WHERE registration_id = ?')
      .bind(JSON.stringify(saved), regId).run();
  } catch (e) { console.error('registration file store failed:', e.message); }

  return { ok: true, registration_id: regId };
}

async function listWarrantyRegistrations(env, days) {
  await ensureWarrantyRegistrationsTable(env.DB);
  const rows = (await env.DB.prepare(
    "SELECT * FROM warranty_registrations WHERE created_at > datetime('now', ?) ORDER BY created_at DESC LIMIT 1000"
  ).bind('-' + days + ' days').all()).results || [];
  // Sign every invoice in ONE storage call (1-hour links), then hand them back per row.
  const parse = r => { try { return JSON.parse(r.files_json || '[]'); } catch (e) { return []; } };
  const all = [];
  rows.forEach(r => parse(r).forEach(f => all.push(f)));
  const signed = all.length ? await srSignedFiles(env, { files_json: JSON.stringify(all) }) : [];
  const byPath = {};
  signed.forEach(f => { byPath[f.path] = f; });
  return { ok: true, registrations: rows.map(r => {
    const { ip, files_json, ...rest } = r;
    return { ...rest, files: parse(r).map(f => byPath[f.path] || { ...f, url: null }) };
  }) };
}

// ── Order-Processing: Amazon picklist images — LIVE from Supabase ──
// Seller SKU (the "Seller SKUs" column of the UC export) → ASIN → image.
// ASIN comes from whichever Amazon table knows the seller SKU, in order:
// amz_listings, amz_fba_inventory, amz_order_items, amz_orders_report.
// Image is amz_catalog.main_image_url (SK's daily Amazon catalog sync).
// Returns { sellerSku: { url, asin } } — SKUs with no image are left out.
async function amzPicklistImages(env, sellerSkus) {
  const skus = [...new Set((sellerSkus || []).map(s => String(s || '').trim()).filter(Boolean))].slice(0, 100);
  if (!skus.length || !env.SUPABASE_URL || !env.SUPABASE_SECRET_KEY) return {};
  const base = env.SUPABASE_URL.replace(/\/$/, '') + '/rest/v1/';
  const h = supabaseHeaders(env);
  const inList = arr => 'in.(' + arr.map(x => '"' + String(x).replace(/["\\]/g, '') + '"').join(',') + ')';
  async function get(path) {
    const r = await fetch(base + path, { headers: h });
    if (!r.ok) throw new Error('Supabase read ' + r.status + ' ' + path.split('?')[0]);
    return r.json();
  }

  // sellerSku → [asin, ...] in source-priority order
  const asinsBySku = {};
  const add = (sku, asin) => {
    if (!sku || !asin) return;
    const list = asinsBySku[sku] || (asinsBySku[sku] = []);
    if (!list.includes(asin)) list.push(asin);
  };
  const sources = [
    ['amz_listings', 'seller_sku'], ['amz_fba_inventory', 'seller_sku'],
    ['amz_order_items', 'seller_sku'], ['amz_orders_report', 'sku']
  ];
  let pending = skus.slice();
  for (const [table, col] of sources) {
    if (!pending.length) break;
    const rows = await get(`${table}?select=${col},asin&${col}=${encodeURIComponent(inList(pending))}&asin=not.is.null&limit=1000`);
    rows.forEach(r => add(r[col], r.asin));
    pending = pending.filter(s => !asinsBySku[s]);
  }

  const allAsins = [...new Set(Object.values(asinsBySku).flat())];
  if (!allAsins.length) return {};
  const cat = await get(`amz_catalog?select=asin,main_image_url&asin=${encodeURIComponent(inList(allAsins))}&main_image_url=neq.`);
  const imgByAsin = {};
  cat.forEach(c => { if (c.main_image_url) imgByAsin[c.asin] = c.main_image_url; });

  const out = {};
  skus.forEach(sku => {
    const asin = (asinsBySku[sku] || []).find(a => imgByAsin[a]);
    if (!asin) return;
    // Ask Amazon's CDN for a 300px copy — plenty for a picklist thumbnail
    // and much lighter than the full-size original.
    const url = imgByAsin[asin].replace(/(\/images\/I\/[^./]+)\.(jpg|jpeg|png)$/i, '$1._SL300_.$2');
    out[sku] = { url, asin };
  });
  return out;
}

// ── Order-data retention: delete mirror order rows older than 8 months.
// Children first (items / packages) so nothing is left orphaned. Runs
// daily from scheduled(); batches of up to 200 orders per table per run.
const ORDER_RETENTION_MONTHS = 8;
async function purgeOldOrders(env) {
  if (!env.SUPABASE_URL || !env.SUPABASE_SECRET_KEY) throw new Error('Supabase not configured');
  const base = env.SUPABASE_URL.replace(/\/$/, '') + '/rest/v1/';
  const h = supabaseHeaders(env);
  const cut = new Date();
  cut.setUTCMonth(cut.getUTCMonth() - ORDER_RETENTION_MONTHS);
  const cutoff = cut.toISOString();
  const deleted = {};

  async function get(path) {
    const r = await fetch(base + path, { headers: h });
    if (!r.ok) throw new Error('Supabase read ' + r.status + ' ' + path.split('?')[0]);
    return r.json();
  }
  async function del(table, filter) {
    const r = await fetch(base + table + '?' + filter, { method: 'DELETE', headers: { ...h, Prefer: 'return=minimal,count=exact' } });
    if (!r.ok) throw new Error('Supabase delete ' + r.status + ' ' + table);
    const n = Number(((r.headers.get('Content-Range') || '').split('/')[1]) || 0);
    deleted[table] = (deleted[table] || 0) + n;
  }
  const inList = arr => 'in.(' + arr.map(x => '"' + String(x).replace(/"/g, '') + '"').join(',') + ')';

  // Unicommerce: old order codes → their items + packages → the orders
  const uc = await get(`uc_orders?select=code&order_created=lt.${encodeURIComponent(cutoff)}&limit=200`);
  if (uc.length) {
    const codes = uc.map(o => o.code);
    await del('uc_order_items', 'sale_order_code=' + inList(codes));
    await del('uc_shipping_packages', 'sale_order_code=' + inList(codes));
    await del('uc_orders', 'code=' + inList(codes));
  }
  // Amazon: old orders → their items → the orders; report rows by date
  const az = await get(`amz_orders?select=amazon_order_id&purchase_date=lt.${encodeURIComponent(cutoff)}&limit=200`);
  if (az.length) {
    const ids = az.map(o => o.amazon_order_id);
    await del('amz_order_items', 'amazon_order_id=' + inList(ids));
    await del('amz_orders', 'amazon_order_id=' + inList(ids));
  }
  await del('amz_orders_report', 'purchase_date=lt.' + encodeURIComponent(cutoff));
  return { cutoff, deleted };
}

async function getGmailAccessToken(env) {
  const res = await fetch(GMAIL_TOKEN_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      client_id: env.GMAIL_CLIENT_ID,
      client_secret: env.GMAIL_CLIENT_SECRET,
      refresh_token: env.GMAIL_REFRESH_TOKEN,
      grant_type: 'refresh_token'
    })
  });
  if (!res.ok) {
    const errText = await res.text().catch(() => '');
    throw new Error('Gmail token refresh failed: ' + res.status + ' ' + errText);
  }
  const data = await res.json();
  if (!data.access_token) throw new Error('No access_token in Gmail token response');
  return data.access_token;
}

// Gmail message bodies come base64url-encoded (not standard base64) —
// swap the URL-safe chars back, pad it out, then decode as UTF-8 so
// non-ASCII characters in the email don't come out garbled.
function base64UrlDecode(str) {
  str = str.replace(/-/g, '+').replace(/_/g, '/');
  while (str.length % 4) str += '=';
  const binary = atob(str);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return new TextDecoder('utf-8').decode(bytes);
}

// Same base64url → base64 character-set fix as above, but WITHOUT
// decoding the bytes as UTF-8 text — attachments are binary (PDF/Excel),
// and running them through a text decoder would corrupt them. This just
// swaps the URL-safe characters back and pads it, leaving the actual
// bytes untouched, so the frontend can base64-decode it as binary itself.
function base64UrlToBase64(str) {
  str = str.replace(/-/g, '+').replace(/_/g, '/');
  while (str.length % 4) str += '=';
  return str;
}

// Walks the MIME part tree collecting anything with a filename + Gmail
// attachmentId (i.e. an actual attachment, not the message body). Only
// the metadata is collected here — the actual bytes are fetched later,
// on demand, via blinkitGetRoAttachment.
function extractGmailAttachments(payload) {
  const found = [];
  function walk(part) {
    if (!part) return;
    if (part.filename && part.body && part.body.attachmentId) {
      found.push({
        filename: part.filename,
        mimeType: part.mimeType || '',
        attachmentId: part.body.attachmentId,
        size: part.body.size || 0
      });
    }
    if (part.parts && part.parts.length) part.parts.forEach(walk);
  }
  walk(payload);
  return found;
}

// Gmail messages are a tree of MIME parts. Prefer the plain-text part;
// if only HTML is present, strip tags as a fallback (good enough for
// regex parsing, not meant to be human-readable).
function extractGmailBody(payload) {
  if (!payload) return '';
  if (payload.mimeType === 'text/plain' && payload.body && payload.body.data) {
    return base64UrlDecode(payload.body.data);
  }
  if (payload.parts && payload.parts.length) {
    for (const part of payload.parts) {
      if (part.mimeType === 'text/plain' && part.body && part.body.data) {
        return base64UrlDecode(part.body.data);
      }
    }
    for (const part of payload.parts) {
      const nested = extractGmailBody(part);
      if (nested) return nested;
    }
  }
  if (payload.mimeType === 'text/html' && payload.body && payload.body.data) {
    const html = base64UrlDecode(payload.body.data);
    return html.replace(/<[^>]+>/g, ' ');
  }
  return '';
}

// Parses the fixed-format fields out of a Blinkit RO/STO email body.
// Detects which of the two email types this is, then extracts only the
// fields that type actually contains — matching the exact wording seen
// in the reference emails:
//
//   ro_created:
//     R.O. Number: 43886110067504
//     Creation Date: 2026-08-11
//     Expiration Date: 2026-09-10 18:29:00+00:00
//     Bill To: BCPL - Pune P3 Feeder Warehouse
//
//   sto_scheduled (same wording whether it's the first schedule or a
//   later reschedule — Blinkit resends this exact template each time):
//     S.T.O. Number: 43886110063631
//     Scheduled Date: 2026-08-14
//     Schedule Time: 07:00:00
//     Appointment ID: 709997295775
//     Warehouse Contact Name: Naveen Awasthi
//     Warehouse Contact Number: 9309559192
//
//   ro_cancelled (sent by "seller via Online Sales" — same thread as the
//   original RO-created email, no "R.O. Number:" label on this specific
//   message, just an inline order number):
//     Dear Supply Partner
//     We kindly request you to cancel the order no 50033210048749 and
//     delivery of the items mentioned in the said document.
function parseRoEmailBody(text) {
  const isSto = /S\.?T\.?O\.?\s*Number\s*:/i.test(text);
  const isCancel = /cancel the order no\.?\s*:?\s*[A-Za-z0-9]+/i.test(text);
  const email_type = isCancel ? 'ro_cancelled' : (isSto ? 'sto_scheduled' : 'ro_created');

  const numberMatch = isCancel
    ? text.match(/cancel the order no\.?\s*:?\s*([A-Za-z0-9]+)/i)
    : isSto
      ? text.match(/S\.?T\.?O\.?\s*Number\s*:\s*([A-Za-z0-9]+)/i)
      : text.match(/R\.?O\.?\s*Number\s*:\s*([A-Za-z0-9]+)/i);

  const result = {
    email_type,
    ro_number: numberMatch ? numberMatch[1].trim() : null,
    creation_date: null, expiration_date: null, warehouse: null,
    appointment_id: null, scheduled_date: null, scheduled_time: null,
    warehouse_contact_name: null, warehouse_contact_number: null
  };

  // Cancellation emails carry no other fields — just the order number
  // above, already captured. Everything else stays null.
  if (isCancel) {
    // no-op
  } else if (!isSto) {
    const creationMatch  = text.match(/Creation Date\s*:\s*([0-9]{4}-[0-9]{2}-[0-9]{2})/i);
    const expiryMatch    = text.match(/Expiration Date\s*:\s*([0-9]{4}-[0-9]{2}-[0-9]{2}[^\n\r]*)/i);
    const warehouseMatch = text.match(/Bill To\s*:\s*([^\n\r]+)/i);
    result.creation_date   = creationMatch  ? creationMatch[1].trim()  : null;
    result.expiration_date = expiryMatch    ? expiryMatch[1].trim()    : null;
    result.warehouse       = warehouseMatch ? warehouseMatch[1].trim() : null;
  } else {
    const schedDateMatch = text.match(/Scheduled Date\s*:\s*([0-9]{4}-[0-9]{2}-[0-9]{2})/i);
    const schedTimeMatch = text.match(/Schedule Time\s*:\s*([0-9:]+)/i);
    const apptMatch       = text.match(/Appointment ID\s*:\s*([A-Za-z0-9]+)/i);
    const contactNameMatch   = text.match(/Warehouse Contact Name\s*:\s*([^\n\r]+)/i);
    const contactNumberMatch = text.match(/Warehouse Contact Number\s*:\s*([^\n\r]+)/i);
    result.scheduled_date            = schedDateMatch     ? schedDateMatch[1].trim()     : null;
    result.scheduled_time            = schedTimeMatch     ? schedTimeMatch[1].trim()     : null;
    result.appointment_id            = apptMatch          ? apptMatch[1].trim()          : null;
    result.warehouse_contact_name    = contactNameMatch   ? contactNameMatch[1].trim()   : null;
    result.warehouse_contact_number  = contactNumberMatch ? contactNumberMatch[1].trim() : null;
  }

  return result;
}

// Main check: search Gmail for both RO-created and STO-scheduled
// emails, skip ones already logged (by Gmail message ID), parse +
// insert the rest — including which attachments each one has, so the
// Ledger tab can fetch/parse them on demand later. Safe to call as
// often as needed — re-running never creates duplicate rows, and every
// reschedule email becomes its own new row automatically.
//
// Pages through ALL matching results rather than stopping at the first
// batch — the combined RO+STO query can easily exceed one page as more
// reschedules accumulate, and a single-page fetch would silently let
// older RO-created emails fall out of view forever once enough newer
// STO/reschedule emails push them past the page boundary. Capped at 10
// pages (~300 messages) as a sane safety limit, not an expected ceiling.
async function checkNewRoEmails(env) {
  await ensureBlinkitRoTable(env.DB);
  const accessToken = await getGmailAccessToken(env);

  const query = encodeURIComponent('label:Blinkit ("R.O. Number" OR "S.T.O. Number" OR "kindly request you to cancel the order")');
  let messages = [];
  let pageToken = '';
  for (let page = 0; page < 10; page++) {
    const pageParam = pageToken ? `&pageToken=${pageToken}` : '';
    const listRes = await fetch(`${GMAIL_API_BASE}/messages?q=${query}&maxResults=100${pageParam}`, {
      headers: { Authorization: 'Bearer ' + accessToken }
    });
    if (!listRes.ok) throw new Error('Gmail list failed: ' + listRes.status);
    const listData = await listRes.json();
    messages = messages.concat(listData.messages || []);
    if (!listData.nextPageToken) break;
    pageToken = listData.nextPageToken;
  }

  let newCount = 0;
  for (const m of messages) {
    const exists = await env.DB.prepare(
      'SELECT 1 FROM blinkit_ro_log WHERE gmail_msg_id = ?'
    ).bind(m.id).first();
    if (exists) continue;

    const msgRes = await fetch(`${GMAIL_API_BASE}/messages/${m.id}?format=full`, {
      headers: { Authorization: 'Bearer ' + accessToken }
    });
    if (!msgRes.ok) continue; // skip a single bad message rather than failing the whole batch
    const msg = await msgRes.json();

    const headers = (msg.payload && msg.payload.headers) || [];
    const subjectHeader = headers.find(h => h.name === 'Subject');
    const subject = subjectHeader ? subjectHeader.value : '';

    // Gmail's internalDate is the actual send/receive time (epoch ms),
    // not when our cron happened to check — that's what "detected_at"
    // captures instead, which can lag behind by up to 15 minutes.
    const emailDate = msg.internalDate ? new Date(parseInt(msg.internalDate)).toISOString() : null;

    const bodyText = extractGmailBody(msg.payload);
    const parsed = parseRoEmailBody(bodyText);
    const attachments = extractGmailAttachments(msg.payload);
    const gmailLink = `https://mail.google.com/mail/u/0/#all/${m.id}`;

    await env.DB.prepare(`
      INSERT INTO blinkit_ro_log (
        gmail_msg_id, email_type, ro_number, creation_date, expiration_date, warehouse,
        appointment_id, scheduled_date, scheduled_time, warehouse_contact_name, warehouse_contact_number,
        attachments_json, subject, gmail_link, email_date, detected_at
      )
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, datetime('now'))
      ON CONFLICT(gmail_msg_id) DO NOTHING
    `).bind(
      m.id, parsed.email_type, parsed.ro_number, parsed.creation_date, parsed.expiration_date, parsed.warehouse,
      parsed.appointment_id, parsed.scheduled_date, parsed.scheduled_time, parsed.warehouse_contact_name, parsed.warehouse_contact_number,
      JSON.stringify(attachments), subject, gmailLink, emailDate
    ).run();

    // A "kindly cancel the order" email needs no manual click from the
    // Ledger — apply the same effect blinkitSetRoStatus's Cancel button
    // does, immediately, to every row for this RO number (creation +
    // any reschedules), so the Ledger shows Cancelled on its own.
    if (parsed.email_type === 'ro_cancelled' && parsed.ro_number) {
      await env.DB.prepare(
        'UPDATE blinkit_ro_log SET manual_status = ? WHERE ro_number = ?'
      ).bind('cancelled', parsed.ro_number).run();
    }

    newCount++;
  }

  return { checked: messages.length, newLogged: newCount };
}

// ══════════════════════════════════════════════════════════════════
// AMAZON FC APPOINTMENT WATCHER — Gmail API integration
// ══════════════════════════════════════════════════════════════════
// Reads naimuddin@bullet.co.in (same mailbox + OAuth creds as the
// Blinkit watcher above) for Amazon's "FC Appointment Confirmation"
// email, sent by "Amazon Seller Central Notifications (Do Not Reply)"
// under the Gmail label "Amazon". Example wording seen:
//
//   FC Appointment Confirmation
//   Appointment ID: 167975016983
//   Your FC appointment at PNQ3 for the below mentioned shipment(s)
//   is now Confirmed for the time slot 02:15 PM 21 Aug 2026 IST -
//   02:45 PM 21 Aug 2026 IST, which is different from the requested
//   slot.
//   Appointment ID: 167975016983
//   Shipment ID(s): FBA15M51MCZ1
//   No. of shipments: 1
//   No. of Boxes: 46
//   No. of SKUs: 3
//   No. of Units: 380
//   Destination Fulfilment Centre: PNQ3
//   Appointment Status: Confirmed*
//   Confirmed Appointment Slot: 02:15 PM 21 Aug 2026 IST - 02:45 PM
//     21 Aug 2026 IST
//   Reporting Time at FC: 01:45 PM 21 Aug 2026 IST
//
// Only this one email type is parsed for now. Cancellation emails
// aren't auto-detected yet (Amazon's exact wording for those hasn't
// been seen) — once we have a sample, this can grow a second branch
// the same way parseRoEmailBody grew 'ro_cancelled', with the same
// auto-apply-manual_status behavior wired into the loop below.
function parseFcAppointmentEmailBody(text) {
  const idMatch = text.match(/Appointment ID\s*:\s*([A-Za-z0-9]+)/i);
  const shipMatch = text.match(/Shipment ID\(s\)\s*:\s*([A-Za-z0-9, ]+?)(?=\s*No\.\s*of\s*shipments)/i);
  const shipmentsMatch = text.match(/No\.\s*of\s*shipments\s*:\s*(\d+)/i);
  const boxesMatch = text.match(/No\.\s*of\s*Boxes\s*:\s*(\d+)/i);
  const skusMatch = text.match(/No\.\s*of\s*SKUs\s*:\s*(\d+)/i);
  const unitsMatch = text.match(/No\.\s*of\s*Units\s*:\s*(\d+)/i);
  const fcMatch = text.match(/Destination\s+Fulfil+ment\s+Centre\s*:\s*([A-Za-z0-9]+)/i);
  const statusMatch = text.match(/Appointment Status\s*:\s*([A-Za-z]+)/i);
  const slotMatch = text.match(/Confirmed Appointment Slot\s*:\s*(.+?)(?=Reporting Time at FC)/i);
  const reportMatch = text.match(/Reporting Time at FC\s*:\s*(.+?)(?=Reschedule Appointment|Cancel Appointment|$)/i);

  return {
    email_type: 'fc_appointment_confirmed',
    appointment_id: idMatch ? idMatch[1].trim() : null,
    shipment_ids: shipMatch ? shipMatch[1].trim() : null,
    no_of_shipments: shipmentsMatch ? shipmentsMatch[1].trim() : null,
    no_of_boxes: boxesMatch ? boxesMatch[1].trim() : null,
    no_of_skus: skusMatch ? skusMatch[1].trim() : null,
    no_of_units: unitsMatch ? unitsMatch[1].trim() : null,
    destination_fc: fcMatch ? fcMatch[1].trim() : null,
    appointment_status: statusMatch ? statusMatch[1].trim() : null,
    confirmed_slot: slotMatch ? slotMatch[1].trim().replace(/\s+/g, ' ') : null,
    reporting_time: reportMatch ? reportMatch[1].trim().replace(/\s+/g, ' ') : null
  };
}

// Same paging/dedup pattern as checkNewRoEmails — pages through ALL
// matching results (capped at 10 pages / ~300 messages), skips
// gmail_msg_ids already logged, parses + inserts the rest.
// ══════════════════════════════════════════════════════════════════
// AMAZON FBA STAGE EMAILS — "At FBA" / "Received" status
// ══════════════════════════════════════════════════════════════════
// Amazon emails per shipment once the truck reaches the FC:
//   "FBA Inbound Shipment Checked-In (FBA…)"      -> at_fba
//   "FBA Inbound Shipment Receiving (FBA…)"       -> at_fba
//   "FBA Inbound Shipment Received In-Full (FBA…)" -> received
//   "FBA Inbound Shipment Closed (FBA…)"          -> received (final)
// Everything needed is in the SUBJECT, so we only fetch message metadata.
// One log row per email (deduped by gmail_msg_id); the shipment's stage
// is derived at read time by loadAmazonFbaStageMap.
async function ensureAmazonFbaStageTable(DB) {
  await DB.prepare(`CREATE TABLE IF NOT EXISTS amazon_fba_stage_log (
    gmail_msg_id  TEXT PRIMARY KEY,
    shipment_id   TEXT,
    stage         TEXT,
    email_type    TEXT,
    email_date    TEXT,
    detected_at   TEXT DEFAULT (datetime('now'))
  )`).run();
}

// Max NEW emails read per run. They're read through Gmail's BATCH
// endpoint (50 per HTTP call), so 100 emails = only 2 subrequests —
// fetching them one-by-one blew the Worker's per-invocation subrequest
// limit (the cron runs every watcher in one invocation). A bigger
// backlog just catches up over the next 15-min cron ticks.
const AMAZON_FBA_STAGE_MAX_PER_RUN = 100;
const GMAIL_BATCH_SIZE = 50;

// Read Subject + date for many Gmail messages in ONE HTTP call using
// Gmail's batch endpoint (multipart/mixed). Returns
// [{ id, subject, internalDate }]; parts that fail are just skipped.
async function gmailBatchGetSubjects(ids, accessToken) {
  if (!ids.length) return [];
  const boundary = 'batch_tomahawk_' + Date.now();
  const body = ids.map((id, i) =>
    `--${boundary}\r\n` +
    'Content-Type: application/http\r\n' +
    `Content-ID: <item${i}>\r\n\r\n` +
    `GET /gmail/v1/users/me/messages/${id}?format=metadata&metadataHeaders=Subject\r\n\r\n`
  ).join('') + `--${boundary}--`;

  const res = await fetch('https://gmail.googleapis.com/batch/gmail/v1', {
    method: 'POST',
    headers: {
      Authorization: 'Bearer ' + accessToken,
      'Content-Type': `multipart/mixed; boundary=${boundary}`
    },
    body
  });
  if (!res.ok) throw new Error('Gmail batch failed: ' + res.status);

  // The response is multipart too — its boundary is in the Content-Type.
  const ct = res.headers.get('Content-Type') || '';
  const m = ct.match(/boundary=("?)([^";]+)\1/i);
  const text = await res.text();
  if (!m) throw new Error('Gmail batch: no boundary in response');
  const out = [];
  for (const part of text.split('--' + m[2])) {
    const start = part.indexOf('{');
    const end = part.lastIndexOf('}');
    if (start === -1 || end <= start) continue;
    try {
      const msg = JSON.parse(part.slice(start, end + 1));
      if (!msg.id) continue; // an error object, not a message
      const headers = (msg.payload && msg.payload.headers) || [];
      const h = headers.find(x => x.name === 'Subject');
      out.push({ id: msg.id, subject: h ? h.value : '', internalDate: msg.internalDate });
    } catch (e) { /* skip unparseable part */ }
  }
  return out;
}

async function checkAmazonFbaStageEmails(env, accessToken) {
  await ensureAmazonFbaStageTable(env.DB);
  if (!accessToken) accessToken = await getGmailAccessToken(env);

  // Already-logged message IDs in ONE query (not one query per message).
  const seenRows = await env.DB.prepare('SELECT gmail_msg_id FROM amazon_fba_stage_log').all();
  const seen = new Set((seenRows.results || []).map(r => r.gmail_msg_id));

  const query = encodeURIComponent('subject:"FBA Inbound Shipment" newer_than:120d');
  let messages = [];
  let pageToken = '';
  for (let page = 0; page < 5; page++) {
    const pageParam = pageToken ? `&pageToken=${pageToken}` : '';
    const listRes = await fetch(`${GMAIL_API_BASE}/messages?q=${query}&maxResults=100${pageParam}`, {
      headers: { Authorization: 'Bearer ' + accessToken }
    });
    if (!listRes.ok) throw new Error('Gmail list failed: ' + listRes.status);
    const listData = await listRes.json();
    messages = messages.concat(listData.messages || []);
    if (!listData.nextPageToken) break;
    pageToken = listData.nextPageToken;
  }

  const fresh = messages.filter(m => !seen.has(m.id)).slice(0, AMAZON_FBA_STAGE_MAX_PER_RUN);
  let metas = [];
  for (let i = 0; i < fresh.length; i += GMAIL_BATCH_SIZE) {
    const chunk = fresh.slice(i, i + GMAIL_BATCH_SIZE).map(m => m.id);
    metas = metas.concat(await gmailBatchGetSubjects(chunk, accessToken));
  }

  const stmts = [];
  for (const msg of metas) {
    const m = { id: msg.id };
    const subject = msg.subject || '';
    const emailDate = msg.internalDate ? new Date(parseInt(msg.internalDate)).toISOString() : null;

    const match = subject.match(/FBA Inbound Shipment\s+(Checked-In|Receiving|Received In-Full|Closed)\s*\((FBA[0-9A-Z]+)\)/i);
    // Non-matching subjects are still logged (stage NULL) so we don't
    // re-fetch them every run.
    const type = match ? match[1] : null;
    const shipmentId = match ? match[2].toUpperCase() : null;
    let stage = null;
    if (type) stage = /received|closed/i.test(type) ? 'received' : 'at_fba';

    stmts.push(env.DB.prepare(`
      INSERT INTO amazon_fba_stage_log (gmail_msg_id, shipment_id, stage, email_type, email_date)
      VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(gmail_msg_id) DO NOTHING
    `).bind(m.id, shipmentId, stage, type, emailDate));
  }
  // One D1 query-budget unit for all inserts.
  if (stmts.length) await env.DB.batch(stmts);

  return {
    found: messages.length,
    newLogged: stmts.length,
    remaining: Math.max(0, messages.filter(m => !seen.has(m.id)).length - fresh.length)
  };
}

// shipment_id -> { stage: 'received' | 'at_fba', date }
//   received -> date of the Received In-Full / Closed email
//   at_fba   -> date of the FIRST Checked-In / Receiving email (arrival)
async function loadAmazonFbaStageMap(DB) {
  await ensureAmazonFbaStageTable(DB);
  const rows = await DB.prepare(`
    SELECT shipment_id,
           MAX(CASE WHEN stage = 'received' THEN email_date END) AS received_date,
           MIN(CASE WHEN stage = 'at_fba'   THEN email_date END) AS at_fba_date
    FROM amazon_fba_stage_log
    WHERE shipment_id IS NOT NULL
    GROUP BY shipment_id
  `).all();
  const map = new Map();
  for (const r of (rows.results || [])) {
    if (r.received_date) map.set(r.shipment_id, { stage: 'received', date: r.received_date });
    else if (r.at_fba_date) map.set(r.shipment_id, { stage: 'at_fba', date: r.at_fba_date });
  }
  return map;
}

async function checkNewAmazonFcEmails(env) {
  await ensureAmazonFcTable(env.DB);
  const accessToken = await getGmailAccessToken(env);

  // Amazon sends a DIFFERENT subject/heading for a reschedule than for
  // the original confirmation ("FC Appointment Reschedule" vs "FC
  // Appointment Confirmation") — unlike Blinkit, which reuses one email
  // type for both. Catching both here means a reschedule just becomes
  // its own new row (deduped by gmail_msg_id, same as everything else),
  // and rebuildAmazonShipments's "latest wins" resync already picks up
  // its updated slot/reporting-time automatically — no extra logic
  // needed beyond finding the email at all.
  const query = encodeURIComponent('label:Amazon ("FC Appointment Confirmation" OR "FC Appointment Reschedule")');
  let messages = [];
  let pageToken = '';
  for (let page = 0; page < 10; page++) {
    const pageParam = pageToken ? `&pageToken=${pageToken}` : '';
    const listRes = await fetch(`${GMAIL_API_BASE}/messages?q=${query}&maxResults=100${pageParam}`, {
      headers: { Authorization: 'Bearer ' + accessToken }
    });
    if (!listRes.ok) throw new Error('Gmail list failed: ' + listRes.status);
    const listData = await listRes.json();
    messages = messages.concat(listData.messages || []);
    if (!listData.nextPageToken) break;
    pageToken = listData.nextPageToken;
  }

  let newCount = 0;
  for (const m of messages) {
    const exists = await env.DB.prepare(
      'SELECT 1 FROM amazon_fc_log WHERE gmail_msg_id = ?'
    ).bind(m.id).first();
    if (exists) continue;

    const msgRes = await fetch(`${GMAIL_API_BASE}/messages/${m.id}?format=full`, {
      headers: { Authorization: 'Bearer ' + accessToken }
    });
    if (!msgRes.ok) continue; // skip a single bad message rather than failing the whole batch
    const msg = await msgRes.json();

    const headers = (msg.payload && msg.payload.headers) || [];
    const subjectHeader = headers.find(h => h.name === 'Subject');
    const subject = subjectHeader ? subjectHeader.value : '';
    const emailDate = msg.internalDate ? new Date(parseInt(msg.internalDate)).toISOString() : null;

    const bodyText = extractGmailBody(msg.payload);
    const parsed = parseFcAppointmentEmailBody(bodyText);
    const gmailLink = `https://mail.google.com/mail/u/0/#all/${m.id}`;

    await env.DB.prepare(`
      INSERT INTO amazon_fc_log (
        gmail_msg_id, email_type, appointment_id, shipment_ids, no_of_shipments,
        no_of_boxes, no_of_skus, no_of_units, destination_fc, appointment_status,
        confirmed_slot, reporting_time, subject, gmail_link, email_date, detected_at
      )
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, datetime('now'))
      ON CONFLICT(gmail_msg_id) DO NOTHING
    `).bind(
      m.id, parsed.email_type, parsed.appointment_id, parsed.shipment_ids, parsed.no_of_shipments,
      parsed.no_of_boxes, parsed.no_of_skus, parsed.no_of_units, parsed.destination_fc, parsed.appointment_status,
      parsed.confirmed_slot, parsed.reporting_time, subject, gmailLink, emailDate
    ).run();

    newCount++;
  }

  // Keep amazon_shipments (one row per FBA shipment ID) in sync every
  // run, not just when new emails came in — cheap at this row count and
  // makes it self-healing (see rebuildAmazonShipments's own comment).
  await rebuildAmazonShipments(env);

  // FBA stage emails (Checked-In / Receiving / Received In-Full). Wrapped
  // so a failure here never breaks the appointment watcher above.
  let stage = null;
  try {
    stage = await checkAmazonFbaStageEmails(env, accessToken);
  } catch (err) {
    console.error('Amazon FBA stage email check failed:', err.message);
    stage = { error: err.message };
  }

  return { checked: messages.length, newLogged: newCount, stage };
}

// ══════════════════════════════════════════════════════════════════
// FLIPKART RECEIVED-QTY EMAIL WATCHER — Gmail API integration
// ══════════════════════════════════════════════════════════════════
// Reads naimuddin@bullet.co.in (same mailbox + OAuth creds as the Blinkit
// watcher above — gmail.readonly isn't label-restricted, so no separate
// credentials are needed) looking for Flipkart's
// "[Update] Your Consignments Have Been Successfully Received" email.
//
// Scope is deliberately narrow for now: this ONLY auto-fills
// fk_ledger.received_qty by matching Consignment ID. It does NOT touch
// fk_ledger.appointment_date (the Ledger's "Pickup Date" column) — the
// "Pick up date" field in this email is actually the date Flipkart's
// warehouse received the goods, a different thing entirely from the
// existing Pickup Date field, so it's parsed out of the email body but
// intentionally left unused rather than risk overwriting the wrong data.
// CN *creation* is also untouched — this only updates a consignment that
// already exists in fk_ledger (created via the existing manual PDF
// upload); if the email references a consignment not yet in the Ledger,
// it's logged as unmatched rather than creating an incomplete row.
//
// Table layout as seen in the actual email (columns, in order):
//   Consignment ID | Warehouse Name | Promised Qty | Received Qty | Pick up date
//
// A second Flipkart email exists too ("Your Consignments Are Now Live on
// Flipkart", with a QC Pass Qty column instead of Pick up date) — not
// handled here, left for a later pass once there's a clearer plan for the
// QC-shortfall side of things.
// ══════════════════════════════════════════════════════════════════

async function ensureFkReceivedLogTable(DB) {
  await DB.prepare(`CREATE TABLE IF NOT EXISTS fk_received_log (
    gmail_msg_id   TEXT NOT NULL,
    consignment_no TEXT NOT NULL,
    received_qty   INTEGER,
    matched        INTEGER DEFAULT 0,
    email_date     TEXT,
    detected_at    TEXT DEFAULT (datetime('now')),
    PRIMARY KEY (gmail_msg_id, consignment_no)
  )`).run();
}

// Gmail messages are a tree of MIME parts, same as extractGmailBody above,
// but this one keeps the raw HTML (rather than stripping tags) so the
// <table> structure survives for parseFkReceivedEmailBody to walk.
function extractGmailHtmlBody(payload) {
  if (!payload) return '';
  if (payload.mimeType === 'text/html' && payload.body && payload.body.data) {
    return base64UrlDecode(payload.body.data);
  }
  if (payload.parts && payload.parts.length) {
    for (const part of payload.parts) {
      if (part.mimeType === 'text/html' && part.body && part.body.data) {
        return base64UrlDecode(part.body.data);
      }
    }
    for (const part of payload.parts) {
      const nested = extractGmailHtmlBody(part);
      if (nested) return nested;
    }
  }
  return '';
}

// Walks every <tr> in the email's HTML table, pulling plain text out of
// each <td>. The header row ("Consignment ID", "Warehouse Name", ...) is
// naturally skipped by the numeric-only check below rather than needing
// to specifically detect/exclude it — works whether the header uses <th>
// (never matched by the <td> regex at all) or <td> with bold styling
// (matched, but filtered out because "Consignment ID" isn't all-digits).
// Handles multiple consignment rows in a single email, in case Flipkart
// ever batches more than one per notification.
function parseFkReceivedEmailBody(html) {
  const rows = [];
  const trMatches = html.match(/<tr[^>]*>[\s\S]*?<\/tr>/gi) || [];
  for (const tr of trMatches) {
    const cells = (tr.match(/<td[^>]*>[\s\S]*?<\/td>/gi) || []).map(td =>
      td.replace(/<[^>]+>/g, ' ').replace(/&nbsp;/gi, ' ').replace(/&amp;/gi, '&').replace(/\s+/g, ' ').trim()
    );
    // Consignment ID | Warehouse Name | Promised Qty | Received Qty | Pick up date
    if (cells.length < 4) continue;
    const consignmentNo = cells[0];
    const receivedQty = cells[3];
    if (/^\d+$/.test(consignmentNo) && /^\d+$/.test(receivedQty)) {
      rows.push({ consignment_no: consignmentNo, received_qty: parseInt(receivedQty, 10) });
    }
  }
  return rows;
}

// Main check — mirrors checkNewRoEmails's structure: page through Gmail
// search results, skip messages already in the log, parse + apply the
// rest. Safe to call repeatedly (and does, every 15 min via cron) — each
// (gmail_msg_id, consignment_no) pair is only ever applied once, and
// re-running never re-triggers an already-processed email.
async function checkFkReceivedEmails(env) {
  await ensureFkReceivedLogTable(env.DB);
  await ensureFkLedgerTable(env.DB);
  const accessToken = await getGmailAccessToken(env);

  const query = encodeURIComponent('label:Flipkart subject:"Successfully Received"');
  let messages = [];
  let pageToken = '';
  for (let page = 0; page < 10; page++) {
    const pageParam = pageToken ? `&pageToken=${pageToken}` : '';
    const listRes = await fetch(`${GMAIL_API_BASE}/messages?q=${query}&maxResults=100${pageParam}`, {
      headers: { Authorization: 'Bearer ' + accessToken }
    });
    if (!listRes.ok) throw new Error('Gmail list failed: ' + listRes.status);
    const listData = await listRes.json();
    messages = messages.concat(listData.messages || []);
    if (!listData.nextPageToken) break;
    pageToken = listData.nextPageToken;
  }

  let newEmails = 0, updated = 0, unmatched = 0;
  for (const m of messages) {
    const exists = await env.DB.prepare(
      'SELECT 1 FROM fk_received_log WHERE gmail_msg_id = ? LIMIT 1'
    ).bind(m.id).first();
    if (exists) continue;

    const msgRes = await fetch(`${GMAIL_API_BASE}/messages/${m.id}?format=full`, {
      headers: { Authorization: 'Bearer ' + accessToken }
    });
    if (!msgRes.ok) continue; // skip a single bad message rather than failing the whole batch
    const msg = await msgRes.json();
    const emailDate = msg.internalDate ? new Date(parseInt(msg.internalDate)).toISOString() : null;

    const html = extractGmailHtmlBody(msg.payload);
    const rows = parseFkReceivedEmailBody(html);

    for (const row of rows) {
      const existingCn = await env.DB.prepare(
        'SELECT consignment_no FROM fk_ledger WHERE consignment_no = ?'
      ).bind(row.consignment_no).first();

      if (existingCn) {
        await env.DB.prepare(
          `UPDATE fk_ledger SET received_qty = ?, updated_at = datetime('now') WHERE consignment_no = ?`
        ).bind(row.received_qty, row.consignment_no).run();
        updated++;
      } else {
        unmatched++;
      }

      await env.DB.prepare(`
        INSERT INTO fk_received_log (gmail_msg_id, consignment_no, received_qty, matched, email_date, detected_at)
        VALUES (?, ?, ?, ?, ?, datetime('now'))
        ON CONFLICT(gmail_msg_id, consignment_no) DO NOTHING
      `).bind(m.id, row.consignment_no, row.received_qty, existingCn ? 1 : 0, emailDate).run();
    }

    newEmails++;
  }

  return { checked: messages.length, newEmails, updated, unmatched };
}

// ══════════════════════════════════════════════════════════════════
// FLIPKART QC-PASS EMAIL WATCHER — Gmail API integration (sibling of the
// received-qty watcher above)
// ══════════════════════════════════════════════════════════════════
// Reads Flipkart's "Great News! Your Consignments Are Now Live on
// Flipkart" email — same mailbox/credentials, table layout:
//   Consignment ID | Warehouse Name | Promised Qty | Received Qty | QC Pass Qty
//
// Only stores qc_pass_qty on the matching fk_ledger row (also refreshes
// received_qty while we're at it, since this email reports it too, kept
// in sync regardless of which of the two emails arrives first/last).
// Deliberately does NOT touch receipt_shortage_json (the manual per-SKU QC
// review data) — this email only gives one aggregate number for the whole
// consignment, not a line-item breakdown, so it can't correctly say WHICH
// SKU(s) accounted for any shortfall. Synthesizing fake per-item entries
// to force a "reviewed" state would be guessing at data we don't have.
// Instead, the frontend reads qc_pass_qty directly:
//   qc_pass_qty >= received_qty → clean pass, safe to auto-show as
//     resolved (no ambiguity — there's only one way to have zero
//     rejected)
//   qc_pass_qty <  received_qty → a real rejection exists somewhere in
//     this consignment, but which SKU is unknown — frontend flags it as
//     needing manual review rather than guessing
// A manual review already on file (receipt_shortage_json non-empty)
// always takes precedence over this — see ledgerRender's badge logic.
// ══════════════════════════════════════════════════════════════════

async function ensureFkQcLogTable(DB) {
  await DB.prepare(`CREATE TABLE IF NOT EXISTS fk_qc_log (
    gmail_msg_id   TEXT NOT NULL,
    consignment_no TEXT NOT NULL,
    received_qty   INTEGER,
    qc_pass_qty    INTEGER,
    matched        INTEGER DEFAULT 0,
    email_date     TEXT,
    detected_at    TEXT DEFAULT (datetime('now')),
    PRIMARY KEY (gmail_msg_id, consignment_no)
  )`).run();
}

// Same table-walking technique as parseFkReceivedEmailBody, just reading
// a 5th column (QC Pass Qty) instead of the "Pick up date" one.
function parseFkQcLiveEmailBody(html) {
  const rows = [];
  const trMatches = html.match(/<tr[^>]*>[\s\S]*?<\/tr>/gi) || [];
  for (const tr of trMatches) {
    const cells = (tr.match(/<td[^>]*>[\s\S]*?<\/td>/gi) || []).map(td =>
      td.replace(/<[^>]+>/g, ' ').replace(/&nbsp;/gi, ' ').replace(/&amp;/gi, '&').replace(/\s+/g, ' ').trim()
    );
    // Consignment ID | Warehouse Name | Promised Qty | Received Qty | QC Pass Qty
    if (cells.length < 5) continue;
    const consignmentNo = cells[0];
    const receivedQty = cells[3];
    const qcPassQty = cells[4];
    if (/^\d+$/.test(consignmentNo) && /^\d+$/.test(receivedQty) && /^\d+$/.test(qcPassQty)) {
      rows.push({ consignment_no: consignmentNo, received_qty: parseInt(receivedQty, 10), qc_pass_qty: parseInt(qcPassQty, 10) });
    }
  }
  return rows;
}

async function checkFkQcEmails(env) {
  await ensureFkQcLogTable(env.DB);
  await ensureFkLedgerTable(env.DB);
  const accessToken = await getGmailAccessToken(env);

  const query = encodeURIComponent('label:Flipkart subject:"Now Live on Flipkart"');
  let messages = [];
  let pageToken = '';
  for (let page = 0; page < 10; page++) {
    const pageParam = pageToken ? `&pageToken=${pageToken}` : '';
    const listRes = await fetch(`${GMAIL_API_BASE}/messages?q=${query}&maxResults=100${pageParam}`, {
      headers: { Authorization: 'Bearer ' + accessToken }
    });
    if (!listRes.ok) throw new Error('Gmail list failed: ' + listRes.status);
    const listData = await listRes.json();
    messages = messages.concat(listData.messages || []);
    if (!listData.nextPageToken) break;
    pageToken = listData.nextPageToken;
  }

  let newEmails = 0, updated = 0, unmatched = 0;
  for (const m of messages) {
    const exists = await env.DB.prepare(
      'SELECT 1 FROM fk_qc_log WHERE gmail_msg_id = ? LIMIT 1'
    ).bind(m.id).first();
    if (exists) continue;

    const msgRes = await fetch(`${GMAIL_API_BASE}/messages/${m.id}?format=full`, {
      headers: { Authorization: 'Bearer ' + accessToken }
    });
    if (!msgRes.ok) continue;
    const msg = await msgRes.json();
    const emailDate = msg.internalDate ? new Date(parseInt(msg.internalDate)).toISOString() : null;

    const html = extractGmailHtmlBody(msg.payload);
    const rows = parseFkQcLiveEmailBody(html);

    for (const row of rows) {
      const existingCn = await env.DB.prepare(
        'SELECT consignment_no FROM fk_ledger WHERE consignment_no = ?'
      ).bind(row.consignment_no).first();

      if (existingCn) {
        await env.DB.prepare(
          `UPDATE fk_ledger SET received_qty = ?, qc_pass_qty = ?, updated_at = datetime('now') WHERE consignment_no = ?`
        ).bind(row.received_qty, row.qc_pass_qty, row.consignment_no).run();
        updated++;
      } else {
        unmatched++;
      }

      await env.DB.prepare(`
        INSERT INTO fk_qc_log (gmail_msg_id, consignment_no, received_qty, qc_pass_qty, matched, email_date, detected_at)
        VALUES (?, ?, ?, ?, ?, ?, datetime('now'))
        ON CONFLICT(gmail_msg_id, consignment_no) DO NOTHING
      `).bind(m.id, row.consignment_no, row.received_qty, row.qc_pass_qty, existingCn ? 1 : 0, emailDate).run();
    }

    newEmails++;
  }

  return { checked: messages.length, newEmails, updated, unmatched };
}

// ══════════════════════════════════════════════════════════════════
// FLIPKART QC TICKET EMAIL WATCHER — Gmail API integration
// ══════════════════════════════════════════════════════════════════
// Reads Flipkart's "FBF//Qc_ticket//..." emails — unlike the two
// aggregate-only emails above, THIS one finally gives a real per-SKU
// answer: which SKU was rejected, how many units, and why. Subject looks
// like:
//   FBF//Qc_ticket//bhi_vas_wh_nl_01nl//fk_mp_204815908//Wrong Product
//   Received//TomahawkTools//17-AUG-2026 [Incident: IN26081720234171119440]
// Body is an HTML table with a header row (Tickets, fsn, wid, sku,
// ticket_warehouse_id, document_id, vertical, price, product_title,
// qc_reason, executive_note, status, created_at, quantity, Seller ID)
// and one or more data rows. document_id is "fk_mp_<consignment_no>" —
// strip the prefix to get the Consignment No. sku matches items_json's
// sku field directly (confirmed against a real example: email sku
// "TGSC3" === items_json sku "TGSC3" for consignment 204815908).
//
// This writes directly into fk_ledger.receipt_shortage_json — the same
// field the manual QC review UI reads/writes — as an UPSERT per SKU:
// any item not mentioned by a ticket keeps whatever's already on file
// (or defaults to 0-rejected if this is the first entry ever recorded
// for the consignment, matching ledgerModalSaveEdit's "every item gets
// an entry" convention so the "reviewed" state is set correctly).
// ══════════════════════════════════════════════════════════════════

async function ensureFkQcTicketLogTable(DB) {
  await DB.prepare(`CREATE TABLE IF NOT EXISTS fk_qc_ticket_log (
    gmail_msg_id   TEXT NOT NULL,
    consignment_no TEXT NOT NULL,
    sku            TEXT NOT NULL,
    reject_qty     INTEGER,
    reason         TEXT,
    matched        INTEGER DEFAULT 0,
    email_date     TEXT,
    detected_at    TEXT DEFAULT (datetime('now')),
    PRIMARY KEY (gmail_msg_id, consignment_no, sku)
  )`).run();
}

// Header-based column lookup (rather than fixed positions) since this
// table has many more columns than the simpler Received/QC-pass emails,
// and is more robust to Flipkart reordering columns later.
function parseFkQcTicketEmailBody(html) {
  const results = [];
  const trMatches = html.match(/<tr[^>]*>[\s\S]*?<\/tr>/gi) || [];
  if (trMatches.length < 2) return results; // need at least header + 1 data row

  function cellsOf(tr) {
    return (tr.match(/<t[dh][^>]*>[\s\S]*?<\/t[dh]>/gi) || []).map(c =>
      c.replace(/<[^>]+>/g, ' ').replace(/&nbsp;/gi, ' ').replace(/&amp;/gi, '&').replace(/\s+/g, ' ').trim()
    );
  }

  const headerCells = cellsOf(trMatches[0]).map(h => h.toLowerCase());
  const idx = {};
  headerCells.forEach((h, i) => { idx[h] = i; });
  if (idx['document_id'] === undefined || idx['sku'] === undefined || idx['quantity'] === undefined) {
    return results; // unexpected table shape — bail rather than guess
  }

  for (let r = 1; r < trMatches.length; r++) {
    const cells = cellsOf(trMatches[r]);
    if (!cells.length) continue;

    const documentId = cells[idx['document_id']] || '';
    const cnMatch = documentId.match(/(\d{6,})/);
    if (!cnMatch) continue;

    const sku = (cells[idx['sku']] || '').trim();
    if (!sku) continue;

    const qtyRaw = cells[idx['quantity']] || '';
    const rejectQty = parseInt(qtyRaw, 10);
    if (!Number.isFinite(rejectQty)) continue;

    const reasonParts = [];
    if (idx['qc_reason'] !== undefined && cells[idx['qc_reason']]) reasonParts.push(cells[idx['qc_reason']]);
    if (idx['executive_note'] !== undefined && cells[idx['executive_note']] && cells[idx['executive_note']] !== cells[idx['qc_reason']]) {
      reasonParts.push(cells[idx['executive_note']]);
    }

    results.push({
      consignment_no: cnMatch[1],
      sku: sku,
      reject_qty: rejectQty,
      reason: reasonParts.join(' \u2014 ')
    });
  }

  return results;
}

async function checkFkQcTicketEmails(env) {
  await ensureFkQcTicketLogTable(env.DB);
  await ensureFkLedgerTable(env.DB);
  const accessToken = await getGmailAccessToken(env);

  const query = encodeURIComponent('label:Flipkart subject:"Qc_ticket"');
  let messages = [];
  let pageToken = '';
  for (let page = 0; page < 10; page++) {
    const pageParam = pageToken ? `&pageToken=${pageToken}` : '';
    const listRes = await fetch(`${GMAIL_API_BASE}/messages?q=${query}&maxResults=100${pageParam}`, {
      headers: { Authorization: 'Bearer ' + accessToken }
    });
    if (!listRes.ok) throw new Error('Gmail list failed: ' + listRes.status);
    const listData = await listRes.json();
    messages = messages.concat(listData.messages || []);
    if (!listData.nextPageToken) break;
    pageToken = listData.nextPageToken;
  }

  let newEmails = 0, updated = 0, unmatched = 0;
  for (const m of messages) {
    const exists = await env.DB.prepare(
      'SELECT 1 FROM fk_qc_ticket_log WHERE gmail_msg_id = ? LIMIT 1'
    ).bind(m.id).first();
    if (exists) continue;

    const msgRes = await fetch(`${GMAIL_API_BASE}/messages/${m.id}?format=full`, {
      headers: { Authorization: 'Bearer ' + accessToken }
    });
    if (!msgRes.ok) continue;
    const msg = await msgRes.json();
    const emailDate = msg.internalDate ? new Date(parseInt(msg.internalDate)).toISOString() : null;

    const html = extractGmailHtmlBody(msg.payload);
    const tickets = parseFkQcTicketEmailBody(html);

    for (const t of tickets) {
      const existingRow = await env.DB.prepare(
        'SELECT items_json, receipt_shortage_json FROM fk_ledger WHERE consignment_no = ?'
      ).bind(t.consignment_no).first();

      if (existingRow) {
        let items = [];
        try { items = JSON.parse(existingRow.items_json || '[]'); } catch (e) {}
        let shortage = [];
        try { shortage = JSON.parse(existingRow.receipt_shortage_json || '[]'); } catch (e) {}

        // Build a full per-item array (every item gets an entry, same
        // convention the manual QC review UI uses) — start from whatever's
        // already on file, then upsert just this ticket's SKU on top.
        const bySku = {};
        shortage.forEach(s => { bySku[s.sku] = s; });
        items.forEach(it => {
          if (!bySku[it.sku]) bySku[it.sku] = { sku: it.sku, model: it.model, rejectQty: 0, reason: '' };
        });
        bySku[t.sku] = {
          sku: t.sku,
          model: (bySku[t.sku] && bySku[t.sku].model) || t.sku,
          rejectQty: t.reject_qty,
          reason: t.reason
        };

        await env.DB.prepare(
          `UPDATE fk_ledger SET receipt_shortage_json = ?, updated_at = datetime('now') WHERE consignment_no = ?`
        ).bind(JSON.stringify(Object.values(bySku)), t.consignment_no).run();
        updated++;
      } else {
        unmatched++;
      }

      await env.DB.prepare(`
        INSERT INTO fk_qc_ticket_log (gmail_msg_id, consignment_no, sku, reject_qty, reason, matched, email_date, detected_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, datetime('now'))
        ON CONFLICT(gmail_msg_id, consignment_no, sku) DO NOTHING
      `).bind(m.id, t.consignment_no, t.sku, t.reject_qty, t.reason, existingRow ? 1 : 0, emailDate).run();
    }

    newEmails++;
  }

  return { checked: messages.length, newEmails, updated, unmatched };
}

// ══════════════════════════════════════════════════════════════════
// FLIPKART GATEPASS SYNC — Supabase mirror (uc_gatepass), scheduled
// ══════════════════════════════════════════════════════════════════
// Reads UC gate passes to Flipkart FBF live from the Supabase mirror
// (fkGatepassRecords) and writes gp_number into any matching fk_ledger row. Deliberately CLOSED-only — an open/pending
// gatepass can still change, so only a closed one is treated as final
// enough to record. Never creates a new fk_ledger row (same rule as the
// email watchers) — a consignment not yet in the Ledger is skipped, not
// backfilled with a bare row.
// Flipkart FBF gate passes with their consignment number (the number in the
// reference) — rows without one are skipped.
async function fkGatepassRecords(env) {
  return (await ucGatepassesLive(env, 'FK-FBF'))
    .map(g => Object.assign(g, { consignment_no: gpRefNumber(g.reference) }))
    .filter(g => g.consignment_no);
}

async function syncFkGatepasses(env) {
  await ensureFkLedgerTable(env.DB);
  const data = { records: await fkGatepassRecords(env) };

  let updated = 0, unmatched = 0, skippedNotClosed = 0;
  for (const rec of data.records) {
    if (rec.status !== 'CLOSED') { skippedNotClosed++; continue; }
    if (!rec.consignment_no || !rec.gatepass_code) continue;

    const existingCn = await env.DB.prepare(
      'SELECT consignment_no FROM fk_ledger WHERE consignment_no = ?'
    ).bind(rec.consignment_no).first();

    if (existingCn) {
      // `IS NOT` skips the write when gp_number is already this value —
      // this runs every 15 min, and rewriting unchanged rows was burning
      // ~9,500 D1 rows_written/day for nothing.
      const upd = await env.DB.prepare(
        `UPDATE fk_ledger SET gp_number = ?, updated_at = datetime('now') WHERE consignment_no = ? AND gp_number IS NOT ?`
      ).bind(rec.gatepass_code, rec.consignment_no, rec.gatepass_code).run();
      if (upd.meta && upd.meta.changes) updated++;
    } else {
      unmatched++;
    }
  }

  return { checked: data.records.length, updated, unmatched, skippedNotClosed };
}

// ══════════════════════════════════════════════════════════════════
// LABEL GENERATOR — Table Bootstrap
// ══════════════════════════════════════════════════════════════════
async function ensureLibTable(DB) {
  await DB.prepare(`CREATE TABLE IF NOT EXISTS sku_library (
    model_name   TEXT PRIMARY KEY,
    category     TEXT,
    mrp          TEXT,
    brand        TEXT DEFAULT 'tomahawk',
    sales        TEXT,
    dims         TEXT,
    mfgdate      TEXT,
    fk_skus_json TEXT DEFAULT '[]',
    updated_at   TEXT DEFAULT (datetime('now'))
  )`).run();
}

// ══════════════════════════════════════════════════════════════════
// FLIPKART LABEL GENERATOR — Table Bootstrap
// ══════════════════════════════════════════════════════════════════
async function ensureFkLedgerTable(DB) {
  await DB.prepare(`CREATE TABLE IF NOT EXISTS fk_ledger (
    consignment_no    TEXT PRIMARY KEY,
    dc_date           TEXT DEFAULT '',
    appointment_date  TEXT DEFAULT '',
    warehouse         TEXT DEFAULT '',
    no_of_sku         INTEGER DEFAULT 0,
    total_qty         INTEGER DEFAULT 0,
    send_qty          INTEGER DEFAULT 0,
    received_qty      INTEGER DEFAULT NULL,
    status            TEXT DEFAULT '',
    items_json        TEXT DEFAULT '[]',
    shortage_json     TEXT DEFAULT '[]',
    receipt_shortage_json TEXT DEFAULT '[]',
    created_at        TEXT DEFAULT (datetime('now')),
    updated_at        TEXT DEFAULT (datetime('now'))
  )`).run();
  const migrations = [
    `ALTER TABLE fk_ledger ADD COLUMN items_json    TEXT DEFAULT '[]'`,
    `ALTER TABLE fk_ledger ADD COLUMN shortage_json TEXT DEFAULT '[]'`,
    `ALTER TABLE fk_ledger ADD COLUMN receipt_shortage_json TEXT DEFAULT '[]'`,
    `ALTER TABLE fk_ledger ADD COLUMN qc_pass_qty INTEGER DEFAULT NULL`,
    `ALTER TABLE fk_ledger ADD COLUMN gp_number TEXT DEFAULT NULL`
  ];
  for (const sql of migrations) {
    try { await DB.prepare(sql).run(); } catch(e) { /* column already exists — safe to ignore */ }
  }
}

async function ensureFkWarehouseMapTable(DB) {
  await DB.prepare(`CREATE TABLE IF NOT EXISTS fk_warehouse_map (
    pincode        TEXT PRIMARY KEY,
    warehouse_name TEXT NOT NULL,
    updated_at     TEXT DEFAULT (datetime('now'))
  )`).run();
}

async function ensureFkMetaTable(DB) {
  await DB.prepare(`CREATE TABLE IF NOT EXISTS fk_meta (
    key   TEXT PRIMARY KEY,
    value TEXT DEFAULT ''
  )`).run();
}

// ══════════════════════════════════════════════════════════════════
// AMAZON LABEL GENERATOR — own tables, isolated from fk_ledger/fk_meta
// ══════════════════════════════════════════════════════════════════
// The Amazon app started life as a straight copy of the Flipkart Label
// Generator's HTML/CSS/JS for its visual template — but it must NOT
// share Flipkart's backend tables, or the two apps would silently read
// and overwrite each other's live data. Schema is identical to
// fk_ledger for now (same field names like "consignment_no") since
// this is still just the template stage; expect these to get
// Amazon-specific field names (e.g. shipment/appointment IDs) once the
// actual FBA workflow is built out.
async function ensureAzLedgerTable(DB) {
  await DB.prepare(`CREATE TABLE IF NOT EXISTS az_ledger (
    consignment_no    TEXT PRIMARY KEY,
    dc_date           TEXT DEFAULT '',
    appointment_date  TEXT DEFAULT '',
    warehouse         TEXT DEFAULT '',
    no_of_sku         INTEGER DEFAULT 0,
    total_qty         INTEGER DEFAULT 0,
    send_qty          INTEGER DEFAULT 0,
    received_qty      INTEGER DEFAULT NULL,
    status            TEXT DEFAULT '',
    items_json        TEXT DEFAULT '[]',
    shortage_json     TEXT DEFAULT '[]',
    receipt_shortage_json TEXT DEFAULT '[]',
    created_at        TEXT DEFAULT (datetime('now')),
    updated_at        TEXT DEFAULT (datetime('now'))
  )`).run();
}

async function ensureAzMetaTable(DB) {
  await DB.prepare(`CREATE TABLE IF NOT EXISTS az_meta (
    key   TEXT PRIMARY KEY,
    value TEXT DEFAULT ''
  )`).run();
}

// ══════════════════════════════════════════════════════════════════
// GATE PASS — Table Bootstrap
// ══════════════════════════════════════════════════════════════════
async function ensureGpTables(DB) {
  await DB.batch([
    DB.prepare(`CREATE TABLE IF NOT EXISTS gp_image_cache (
      uc_sku     TEXT PRIMARY KEY,
      image_url  TEXT NOT NULL,
      updated_at TEXT DEFAULT (datetime('now'))
    )`),
    DB.prepare(`CREATE TABLE IF NOT EXISTS sku_map (
      uc_sku         TEXT PRIMARY KEY,
      internal_sku   TEXT,
      pcs_per_carton INTEGER,
      image_url      TEXT,
      category       TEXT,
      source         TEXT DEFAULT 'inline'
    )`),
    DB.prepare(`CREATE TABLE IF NOT EXISTS box_counters (
      key  TEXT PRIMARY KEY,
      seq  INTEGER DEFAULT 0
    )`),
    DB.prepare(`CREATE TABLE IF NOT EXISTS gp_bw_images (
      uc_sku        TEXT PRIMARY KEY,
      bw_image_url  TEXT NOT NULL,
      bw_source_url TEXT NOT NULL DEFAULT '',
      updated_at    TEXT DEFAULT (datetime('now'))
    )`)
  ]);
}

// ══════════════════════════════════════════════════════════════════
// SKU MASTER — Table Bootstrap
// ══════════════════════════════════════════════════════════════════
async function ensureSkuMasterTable(DB) {
  await DB.prepare(`CREATE TABLE IF NOT EXISTS sku_master (
    uc_sku        TEXT PRIMARY KEY,
    internal_sku  TEXT,
    category      TEXT,
    qty_per_box   INTEGER,
    image_url     TEXT,
    bw_image_url  TEXT,
    bw_source_url TEXT,
    updated_at    TEXT DEFAULT (datetime('now')),
    updated_by    TEXT DEFAULT ''
  )`).run();
}

async function upsertSkuMaster(DB, r) {
  if (!r || !r.ucSku) return;
  await DB.prepare(`
    INSERT INTO sku_master (uc_sku, internal_sku, category, qty_per_box, image_url, bw_image_url, bw_source_url, updated_at, updated_by)
    VALUES (?, ?, ?, ?, ?, ?, ?, datetime('now'), ?)
    ON CONFLICT(uc_sku) DO UPDATE SET
      internal_sku  = COALESCE(excluded.internal_sku, sku_master.internal_sku),
      category      = COALESCE(excluded.category, sku_master.category),
      qty_per_box   = COALESCE(excluded.qty_per_box, sku_master.qty_per_box),
      image_url     = COALESCE(excluded.image_url, sku_master.image_url),
      bw_image_url  = COALESCE(excluded.bw_image_url, sku_master.bw_image_url),
      bw_source_url = COALESCE(excluded.bw_source_url, sku_master.bw_source_url),
      updated_at    = excluded.updated_at,
      updated_by    = excluded.updated_by
  `).bind(
    r.ucSku,
    r.internalSku != null ? r.internalSku : null,
    r.category != null ? r.category : null,
    r.qtyPerBox != null ? r.qtyPerBox : null,
    r.imageUrl != null ? r.imageUrl : null,
    r.bwImageUrl != null ? r.bwImageUrl : null,
    r.bwSourceUrl != null ? r.bwSourceUrl : null,
    r.updatedBy || ''
  ).run();
}

async function ensureGpSettingsTable(DB) {
  await DB.prepare(`CREATE TABLE IF NOT EXISTS gp_settings (
    key        TEXT PRIMARY KEY,
    value      TEXT DEFAULT '',
    updated_at TEXT DEFAULT (datetime('now'))
  )`).run();
}

// ══════════════════════════════════════════════════════════════════
// UC SKU LIST CACHE — Table Bootstrap
// ══════════════════════════════════════════════════════════════════
async function ensureUcSkuCacheTable(DB) {
  await DB.prepare(`CREATE TABLE IF NOT EXISTS uc_sku_cache (
    key        TEXT PRIMARY KEY,
    value      TEXT DEFAULT '[]',
    updated_at TEXT DEFAULT (datetime('now'))
  )`).run();
}

// ══════════════════════════════════════════════════════════════════
// RETURNS VERIFIER — Table Bootstrap
// One row per submitted returns slip. items_json = [{ sku, qty }] with
// repeated SKUs already merged (that's exactly what the CSV contains).
// ══════════════════════════════════════════════════════════════════
async function ensureReturnsSlipsTable(DB) {
  await DB.prepare(`CREATE TABLE IF NOT EXISTS returns_slips (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    slip_date  TEXT NOT NULL,
    items_json TEXT NOT NULL DEFAULT '[]',
    line_count INTEGER DEFAULT 0,
    total_qty  INTEGER DEFAULT 0,
    created_by TEXT,
    created_at TEXT DEFAULT (datetime('now'))
  )`).run();
  // UC push tracking (SK's UC Push Panel). Added after the table first
  // shipped, so add any missing column in place — safe to re-run.
  //   uc_status: 'pending' (verified, not pushed) | 'queued' (Push clicked,
  //   waiting for SK's UC push) | 'pushing' (script picked it up) |
  //   'pushed' | 'partial' (some SKUs added, others failed — do the failed
  //   ones manually in UC, then Mark done) | 'failed' (nothing added)
  const cols = await DB.prepare('PRAGMA table_info(returns_slips)').all();
  const have = new Set((cols.results || []).map(c => c.name));
  const add = [
    ["uc_status", "TEXT DEFAULT 'pending'"],
    ["uc_requested_by", "TEXT"],
    ["uc_requested_at", "TEXT"],
    ["uc_pushed_at", "TEXT"],
    ["uc_message", "TEXT"],
    ["uc_claimed_at", "TEXT"],  // when SK's script picked it up ('pushing')
    ["uc_failed_json", "TEXT"], // [{ sku, qty, error }] SKUs UC rejected — to be added manually
    ["return_no", "TEXT"],      // RTN/MMYY/NNN (also the UC PO number); older slips: NULL -> RTN-00001 style
    ["uc_steps_json", "TEXT"],  // { po, grn, qc, putaway } each 'done' | 'failed' | 'manual'
    ["uc_po_code", "TEXT"]      // PO code as created in UC
  ];
  for (const [name, def] of add) {
    if (!have.has(name)) await DB.prepare('ALTER TABLE returns_slips ADD COLUMN ' + name + ' ' + def).run();
  }
}

// Slip photos live in their own table so listing slips stays light.
// One compressed JPEG (base64) per slip, ~100–250 KB.
async function ensureReturnsSlipPhotosTable(DB) {
  await DB.prepare(`CREATE TABLE IF NOT EXISTS returns_slip_photos (
    slip_id    INTEGER PRIMARY KEY,
    mime       TEXT DEFAULT 'image/jpeg',
    data_b64   TEXT NOT NULL,
    created_at TEXT DEFAULT (datetime('now'))
  )`).run();
}

// ══════════════════════════════════════════════════════════════════
// STOCK TAKING — Table Bootstrap
// ══════════════════════════════════════════════════════════════════
async function ensureStockTables(DB) {
  await DB.batch([
    DB.prepare(`CREATE TABLE IF NOT EXISTS stock_master (
      id TEXT PRIMARY KEY, sku TEXT NOT NULL, name TEXT,
      qty INTEGER NOT NULL DEFAULT 0, box_num INTEGER DEFAULT 1,
      counted_by TEXT, date TEXT, notes TEXT, saved INTEGER DEFAULT 1,
      created_at TEXT DEFAULT (datetime('now')), updated_at TEXT
    )`),
    DB.prepare(`CREATE TABLE IF NOT EXISTS stock_loose (
      id TEXT PRIMARY KEY, sku TEXT UNIQUE NOT NULL, name TEXT,
      qty INTEGER NOT NULL DEFAULT 0, location TEXT, date TEXT,
      created_at TEXT DEFAULT (datetime('now')), updated_at TEXT
    )`),
    DB.prepare(`CREATE TABLE IF NOT EXISTS stock_uc_disable (
      id TEXT PRIMARY KEY, sku TEXT NOT NULL, note TEXT, date TEXT,
      created_at TEXT DEFAULT (datetime('now'))
    )`),
    DB.prepare(`CREATE TABLE IF NOT EXISTS stock_settings (
      key TEXT PRIMARY KEY, value TEXT, updated_at TEXT
    )`),
    DB.prepare(`CREATE TABLE IF NOT EXISTS bin_allotment (
      sku TEXT PRIMARY KEY, bin TEXT
    )`)
  ]);
}

// ══════════════════════════════════════════════════════════════════
// SCANNER — Table Bootstrap
// ══════════════════════════════════════════════════════════════════
async function ensureScannerTables(DB) {
  await DB.batch([
    DB.prepare(`CREATE TABLE IF NOT EXISTS scanner_users (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      username TEXT UNIQUE NOT NULL, password TEXT NOT NULL,
      role TEXT NOT NULL DEFAULT 'user',
      created_at TEXT DEFAULT (datetime('now'))
    )`),
    DB.prepare(`CREATE TABLE IF NOT EXISTS scanner_sessions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'active',
      created_by TEXT NOT NULL, created_at TEXT DEFAULT (datetime('now')), closed_at TEXT
    )`),
    DB.prepare(`CREATE TABLE IF NOT EXISTS scanner_records (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      session_id INTEGER NOT NULL, sku TEXT NOT NULL, qty INTEGER NOT NULL,
      type TEXT NOT NULL, scanned_by TEXT NOT NULL,
      scanned_at TEXT DEFAULT (datetime('now')),
      box_id TEXT DEFAULT ''
    )`)
  ]);
  try { await DB.prepare(`ALTER TABLE scanner_records ADD COLUMN box_id TEXT DEFAULT ''`).run(); } catch(e) { /* column already exists — safe to ignore */ }
  const adminExists = await DB.prepare("SELECT id FROM scanner_users WHERE username = 'admin'").first();
  if (!adminExists) {
    await DB.prepare("INSERT INTO scanner_users (username, password, role) VALUES ('admin', 'tomahawk@2026', 'admin')").run();
  }
}

// ══════════════════════════════════════════════════════════════════
// BLINKIT INVOICE — Table Bootstrap
// ══════════════════════════════════════════════════════════════════
async function ensureBlinkitTables(DB) {
  await DB.batch([
    DB.prepare(`CREATE TABLE IF NOT EXISTS blinkit_invoices (
      id            INTEGER PRIMARY KEY AUTOINCREMENT,
      ro_number     TEXT UNIQUE NOT NULL,
      inv_number    TEXT NOT NULL,
      seq           INTEGER DEFAULT 1,
      warehouse     TEXT DEFAULT '',
      inv_date      TEXT DEFAULT '',
      inv_html      TEXT DEFAULT '',
      sku_count     INTEGER DEFAULT 0,
      total_qty     INTEGER DEFAULT 0,
      items_json    TEXT DEFAULT '[]',
      received_qty  INTEGER DEFAULT NULL,
      received_at   TEXT DEFAULT '',
      status_note   TEXT DEFAULT '',
      created_at    TEXT DEFAULT (datetime('now'))
    )`),
    DB.prepare(`CREATE TABLE IF NOT EXISTS blinkit_meta (
      key   TEXT PRIMARY KEY,
      value TEXT DEFAULT ''
    )`),
    DB.prepare(`CREATE TABLE IF NOT EXISTS blinkit_credit_notes (
      id          INTEGER PRIMARY KEY AUTOINCREMENT,
      cn_number   TEXT UNIQUE NOT NULL,
      inv_number  TEXT NOT NULL,
      ro_number   TEXT DEFAULT '',
      reason      TEXT DEFAULT '',
      items_json  TEXT DEFAULT '[]',
      total_qty   INTEGER DEFAULT 0,
      amount      REAL DEFAULT 0,
      cn_html     TEXT DEFAULT '',
      dn_id       TEXT DEFAULT '',
      created_at  TEXT DEFAULT (datetime('now'))
    )`),
    // Discrepancy Notes — Blinkit's own record of a short/rejected RO, uploaded
    // as a PDF from their Seller Hub. Kept separately from blinkit_credit_notes
    // (1 DN can in principle arrive without ever producing a CN, e.g. if one
    // already existed for the invoice) with a back-link once a CN is generated.
    DB.prepare(`CREATE TABLE IF NOT EXISTS blinkit_dn (
      id            INTEGER PRIMARY KEY AUTOINCREMENT,
      dn_id         TEXT UNIQUE NOT NULL,
      ro_number     TEXT DEFAULT '',
      inv_number    TEXT DEFAULT '',
      dn_date       TEXT DEFAULT '',
      items_json    TEXT DEFAULT '[]',
      total_qty     INTEGER DEFAULT 0,
      total_amount  REAL DEFAULT 0,
      cn_number     TEXT DEFAULT '',
      created_at    TEXT DEFAULT (datetime('now'))
    )`)
  ]);
  const migrations = [
    `ALTER TABLE blinkit_invoices ADD COLUMN sku_count    INTEGER DEFAULT 0`,
    `ALTER TABLE blinkit_invoices ADD COLUMN total_qty    INTEGER DEFAULT 0`,
    `ALTER TABLE blinkit_invoices ADD COLUMN items_json   TEXT DEFAULT '[]'`,
    `ALTER TABLE blinkit_invoices ADD COLUMN received_qty INTEGER DEFAULT NULL`,
    `ALTER TABLE blinkit_invoices ADD COLUMN received_at  TEXT DEFAULT ''`,
    `ALTER TABLE blinkit_invoices ADD COLUMN status_note  TEXT DEFAULT ''`,
    `ALTER TABLE blinkit_credit_notes ADD COLUMN dn_id    TEXT DEFAULT ''`,
  ];
  for (const sql of migrations) {
    try { await DB.prepare(sql).run(); } catch(e) { /* column already exists — safe to ignore */ }
  }
}

// ══════════════════════════════════════════════════════════════════
// STOCK ALERT — Table Bootstrap
// ══════════════════════════════════════════════════════════════════
async function ensureSaTables(DB) {
  await DB.batch([
    DB.prepare(`CREATE TABLE IF NOT EXISTS sa_qty_overrides (
      sku_code    TEXT PRIMARY KEY,
      name        TEXT DEFAULT '',
      qty_per_box INTEGER DEFAULT 0,
      confirmed   INTEGER DEFAULT 0,
      updated_at  TEXT DEFAULT (datetime('now'))
    )`),
    DB.prepare(`CREATE TABLE IF NOT EXISTS sa_archived_skus (
      sku_code    TEXT PRIMARY KEY,
      archived_at TEXT DEFAULT (datetime('now'))
    )`),
    DB.prepare(`CREATE TABLE IF NOT EXISTS sa_recqty_overrides (
      sku_code   TEXT PRIMARY KEY,
      rec_qty    INTEGER DEFAULT 0,
      updated_at TEXT DEFAULT (datetime('now'))
    )`),
    DB.prepare(`CREATE TABLE IF NOT EXISTS sa_settings (
      key        TEXT PRIMARY KEY,
      value      TEXT DEFAULT '',
      updated_at TEXT DEFAULT (datetime('now'))
    )`),
    DB.prepare(`CREATE TABLE IF NOT EXISTS sa_g4_box_counts (
      sku_code   TEXT PRIMARY KEY,
      total_box  INTEGER DEFAULT 0,
      updated_at TEXT DEFAULT (datetime('now'))
    )`)
  ]);
  // Migration for existing D1 instances created before the `confirmed`
  // column existed — CREATE TABLE IF NOT EXISTS above won't add it to an
  // already-existing sa_qty_overrides table, so ALTER it in separately.
  try { await DB.prepare(`ALTER TABLE sa_qty_overrides ADD COLUMN confirmed INTEGER DEFAULT 0`).run(); } catch(e) { /* column already exists — safe to ignore */ }
  // Rec. Qty unit: 'pcs' (default, all older rows) or 'box' (× UC Pieces Per Carton)
  try { await DB.prepare(`ALTER TABLE sa_recqty_overrides ADD COLUMN rec_unit TEXT DEFAULT 'pcs'`).run(); } catch(e) { /* column already exists — safe to ignore */ }
}

// ══════════════════════════════════════════════════════════════════
// RETURNS MANAGER — Helpers
// ══════════════════════════════════════════════════════════════════
async function upsertReturn(DB, r) {
  return DB.prepare(`
    INSERT INTO returns (
      id, tracking, order_id, product, sku, qty, price, date, platform,
      return_reason, condition, status, claim_needed, claim_ref,
      claim_resolution, claim_approved_amt, claim_note, putaway, maint_done,
      maint_result, repair_status, repairer_name, handed_over_at,
      received_from_repairer_at, trash_reason, trashed_at, note, fnsku,
      removal_order_id, disposition, fba_qty, actual_sku, sug_cond,
      sub_reason, customer_comment, return_status, fsn,
      created_at, processed_at, resolved_at, updated_at
    ) VALUES (
      ?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,datetime('now')
    )
    ON CONFLICT(id) DO UPDATE SET
      tracking=excluded.tracking, order_id=excluded.order_id,
      product=excluded.product, sku=excluded.sku, qty=excluded.qty,
      price=excluded.price, date=excluded.date, platform=excluded.platform,
      return_reason=excluded.return_reason, condition=excluded.condition,
      status=excluded.status, claim_needed=excluded.claim_needed,
      claim_ref=excluded.claim_ref, claim_resolution=excluded.claim_resolution,
      claim_approved_amt=excluded.claim_approved_amt, claim_note=excluded.claim_note,
      putaway=excluded.putaway, maint_done=excluded.maint_done,
      maint_result=excluded.maint_result, repair_status=excluded.repair_status,
      repairer_name=excluded.repairer_name, handed_over_at=excluded.handed_over_at,
      received_from_repairer_at=excluded.received_from_repairer_at,
      trash_reason=excluded.trash_reason, trashed_at=excluded.trashed_at,
      note=excluded.note, fnsku=excluded.fnsku,
      removal_order_id=excluded.removal_order_id, disposition=excluded.disposition,
      fba_qty=excluded.fba_qty, actual_sku=excluded.actual_sku,
      sug_cond=excluded.sug_cond, sub_reason=excluded.sub_reason,
      customer_comment=excluded.customer_comment, return_status=excluded.return_status,
      fsn=excluded.fsn, processed_at=excluded.processed_at,
      resolved_at=excluded.resolved_at, updated_at=datetime('now')
  `).bind(
    r.id, r.tracking||null, r.orderId||null, r.product||null, r.sku||null,
    r.qty||1, r.price||null, r.date||null, r.platform||'Flipkart B2C',
    r.returnReason||null, r.condition||null, r.status||'Return Pending',
    r.claimNeeded?1:0, r.claimRef||null, r.claimResolution||null,
    r.claimApprovedAmt||null, r.claimNote||null,
    r.putaway?1:0, r.maintDone?1:0, r.maintResult||null,
    r.repairStatus||null, r.repairerName||null, r.handedOverAt||null,
    r.receivedFromRepairerAt||null, r.trashReason||null, r.trashedAt||null,
    r.note||null, r.fnsku||null, r.removalOrderId||null, r.disposition||null,
    r.fbaQty||null, r.actualSku||null, r.sugCond||null, r.subReason||null,
    r.customerComment||null, r.returnStatus||null, r.fsn||null,
    r.createdAt||new Date().toISOString(), r.processedAt||null, r.resolvedAt||null
  ).run();
}

async function upsertFba(DB, r) {
  return DB.prepare(`
    INSERT INTO fba_returns (id, tracking, order_id, request_date, carrier, ship_status, disposition, platform, status, lines_count, data, created_at, processed_at, updated_at)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,datetime('now'))
    ON CONFLICT(id) DO UPDATE SET
      tracking=excluded.tracking, status=excluded.status,
      ship_status=excluded.ship_status, disposition=excluded.disposition,
      data=excluded.data, updated_at=datetime('now')
  `).bind(
    r.id, r.tracking||null, r.orderId||null, r.requestDate||null,
    r.carrier||null, r.shipStatus||null, r.disposition||null,
    r.platform||'Amazon FBA', r.status||null,
    (r.lines||[]).length, JSON.stringify(r),
    r.createdAt||new Date().toISOString(), r.processedAt||null
  ).run();
}

function rowToReturn(row) {
  return {
    id: row.id, tracking: row.tracking, orderId: row.order_id,
    product: row.product, sku: row.sku, qty: row.qty,
    price: row.price, date: row.date, platform: row.platform,
    returnReason: row.return_reason, condition: row.condition, status: row.status,
    claimNeeded: row.claim_needed === 1, claimRef: row.claim_ref||'',
    claimResolution: row.claim_resolution||'',
    claimApprovedAmt: row.claim_approved_amt||'', claimNote: row.claim_note||'',
    putaway: row.putaway === 1, maintDone: row.maint_done === 1,
    maintResult: row.maint_result||'', repairStatus: row.repair_status||'',
    repairerName: row.repairer_name||'', handedOverAt: row.handed_over_at||'',
    receivedFromRepairerAt: row.received_from_repairer_at||'',
    trashReason: row.trash_reason||'', trashedAt: row.trashed_at||'',
    note: row.note||'', fnsku: row.fnsku||'', removalOrderId: row.removal_order_id||'',
    disposition: row.disposition||'', fbaQty: row.fba_qty||'',
    actualSku: row.actual_sku||'', sugCond: row.sug_cond||'',
    subReason: row.sub_reason||'', customerComment: row.customer_comment||'',
    returnStatus: row.return_status||'', fsn: row.fsn||'',
    createdAt: row.created_at||'', processedAt: row.processed_at||'',
    resolvedAt: row.resolved_at||''
  };
}

// ══════════════════════════════════════════════════════════════════
// INSTAMART — Marketplace-Shipments/Instamart/
// Self-contained: every Instamart action is handled here and nowhere
// else. Uses its own instamart_* tables. The ONLY shared state with
// Blinkit is the invoice counter (blinkit_meta.inv_seq) — both apps
// draw from one ITH/2526/NNN series, by decision (24-Sep-2026).
// Called once from fetch() right after auth; returns null for any
// action that isn't an Instamart one so normal routing continues.
// ══════════════════════════════════════════════════════════════════
const IM_INV_PREFIX = 'ITH/2526/'; // must match Blinkit's invGetNextNumber() FY string

async function ensureInstamartTables(DB) {
  await DB.batch([
    // One row per uploaded PO. items_json = parsed PO lines.
    // Ledger state (appointment / manual status / received qty / note)
    // lives here too, so it exists before an invoice is raised.
    DB.prepare(`CREATE TABLE IF NOT EXISTS instamart_po (
      po_number         TEXT PRIMARY KEY,
      po_date           TEXT DEFAULT '',
      expected_date     TEXT DEFAULT '',
      expiry_date       TEXT DEFAULT '',
      pod_name          TEXT DEFAULT '',
      bill_name         TEXT DEFAULT '',
      bill_addr         TEXT DEFAULT '',
      bill_gstin        TEXT DEFAULT '',
      ship_name         TEXT DEFAULT '',
      ship_addr         TEXT DEFAULT '',
      ship_gstin        TEXT DEFAULT '',
      items_json        TEXT DEFAULT '[]',
      sku_count         INTEGER DEFAULT 0,
      total_qty         INTEGER DEFAULT 0,
      grand_total       REAL DEFAULT 0,
      file_name         TEXT DEFAULT '',
      appointment_date  TEXT DEFAULT '',
      manual_status     TEXT DEFAULT '',
      received_qty      INTEGER DEFAULT NULL,
      status_note       TEXT DEFAULT '',
      created_at        TEXT DEFAULT (datetime('now')),
      updated_at        TEXT DEFAULT (datetime('now'))
    )`),
    DB.prepare(`CREATE TABLE IF NOT EXISTS instamart_invoices (
      id           INTEGER PRIMARY KEY AUTOINCREMENT,
      po_number    TEXT UNIQUE NOT NULL,
      inv_number   TEXT UNIQUE NOT NULL,
      seq          INTEGER DEFAULT 0,
      inv_date     TEXT DEFAULT '',
      pod_name     TEXT DEFAULT '',
      sku_count    INTEGER DEFAULT 0,
      total_qty    INTEGER DEFAULT 0,
      grand_total  REAL DEFAULT 0,
      items_json   TEXT DEFAULT '[]',
      inv_html     TEXT DEFAULT '',
      created_at   TEXT DEFAULT (datetime('now'))
    )`),
    DB.prepare(`CREATE TABLE IF NOT EXISTS instamart_credit_notes (
      id          INTEGER PRIMARY KEY AUTOINCREMENT,
      cn_number   TEXT UNIQUE NOT NULL,
      inv_number  TEXT NOT NULL,
      po_number   TEXT DEFAULT '',
      reason      TEXT DEFAULT '',
      items_json  TEXT DEFAULT '[]',
      total_qty   INTEGER DEFAULT 0,
      amount      REAL DEFAULT 0,
      cn_html     TEXT DEFAULT '',
      created_at  TEXT DEFAULT (datetime('now'))
    )`),
    DB.prepare(`CREATE TABLE IF NOT EXISTS instamart_meta (
      key   TEXT PRIMARY KEY,
      value TEXT DEFAULT ''
    )`)
  ]);
}

// Highest invoice sequence already used anywhere in the shared series:
// the Blinkit counter, every Blinkit invoice row, every Instamart row.
// Taking the max of all three means a stale counter can never hand out
// a number that's already on a saved invoice.
async function imMaxSharedSeq(DB) {
  await ensureBlinkitTables(DB); // blinkit_meta / blinkit_invoices must exist before we read them
  const meta = await DB.prepare("SELECT value FROM blinkit_meta WHERE key = 'inv_seq' LIMIT 1").first();
  const bk   = await DB.prepare('SELECT MAX(seq) AS m FROM blinkit_invoices').first();
  const im   = await DB.prepare('SELECT MAX(seq) AS m FROM instamart_invoices').first();
  return Math.max(
    parseInt((meta && meta.value) || '0') || 0,
    (bk && bk.m) || 0,
    (im && im.m) || 0
  );
}

function imInvNumber(seq) { return IM_INV_PREFIX + String(seq).padStart(3, '0'); }

async function handleInstamart(method, act, url, body, env) {
  if (!act || !/^im[A-Z]/.test(act)) return null;
  const DB = env.DB;
  await ensureInstamartTables(DB);

  // ── GET ─────────────────────────────────────────────────────────
  if (method === 'GET') {

    // Everything the ledger needs in one round-trip (HTML blobs excluded).
    if (act === 'imLoadAll') {
      const [pos, invs, cns] = await Promise.all([
        DB.prepare('SELECT * FROM instamart_po ORDER BY po_date DESC, created_at DESC').all(),
        DB.prepare('SELECT id, po_number, inv_number, seq, inv_date, pod_name, sku_count, total_qty, grand_total, items_json, created_at FROM instamart_invoices ORDER BY id DESC').all(),
        DB.prepare('SELECT id, cn_number, inv_number, po_number, reason, items_json, total_qty, amount, created_at FROM instamart_credit_notes ORDER BY id DESC').all()
      ]);
      return json({ ok: true, pos: pos.results || [], invoices: invs.results || [], creditNotes: cns.results || [] });
    }

    // Provisional next number, for the form/preview only. The real
    // number is assigned inside imSaveInv at confirm time.
    if (act === 'imGetInvSeq') {
      const max = await imMaxSharedSeq(DB);
      return json({ ok: true, seq: max, next: imInvNumber(max + 1) });
    }

    if (act === 'imGetInvHtml') {
      const inv = url.searchParams.get('inv');
      if (!inv) return json({ ok: false, error: 'missing inv' }, 400);
      const row = await DB.prepare('SELECT inv_html FROM instamart_invoices WHERE inv_number = ? LIMIT 1').bind(inv).first();
      return json({ ok: true, inv_html: row ? (row.inv_html || '') : '' });
    }

    if (act === 'imGetCnHtml') {
      const cn = url.searchParams.get('cn');
      if (!cn) return json({ ok: false, error: 'missing cn' }, 400);
      const row = await DB.prepare('SELECT cn_html FROM instamart_credit_notes WHERE cn_number = ? LIMIT 1').bind(cn).first();
      return json({ ok: true, cn_html: row ? (row.cn_html || '') : '' });
    }

    if (act === 'imLibLoad') {
      const row = await DB.prepare("SELECT value FROM instamart_meta WHERE key = 'sku_lib' LIMIT 1").first();
      return json({ ok: true, data: row ? (row.value || '{}') : '{}' });
    }

    // UC gate passes to Instamart, live from the Supabase mirror. po_number is
    // the first 6+ digit run in the reference. Shape used by the PO Ledger:
    // { po_number, gatePassCode, status, total_qty, items:[{sku, qty}] }.
    if (act === 'imGetGatepass') {
      try {
        const records = (await ucGatepassesLive(env, 'Instamart')).map(g => ({
          po_number: gpRefNumber(g.reference), gatePassCode: g.gatepass_code, status: g.status,
          type: g.type, facility: g.facility, reference: g.reference, created: g.created,
          total_qty: g.quantity, items: g.items
        }));
        return json({ ok: true, source: 'supabase', records });
      } catch (e) {
        return json({ ok: false, error: e.message, records: [] }, 502);
      }
    }

    return null;
  }

  // ── POST ────────────────────────────────────────────────────────
  if (method === 'POST') {
    const b = body || {};

    // Insert or refresh a parsed PO. Ledger state (appointment, status,
    // received, note) is never touched here, so re-uploading the same PDF
    // is safe. Once invoiced, the PO's lines are frozen.
    if (act === 'imSavePO') {
      const p = b.po || {};
      if (!p.po_number) return json({ ok: false, error: 'po_number required' }, 400);
      const inv = await DB.prepare('SELECT inv_number FROM instamart_invoices WHERE po_number = ? LIMIT 1').bind(p.po_number).first();
      const existing = await DB.prepare('SELECT po_number FROM instamart_po WHERE po_number = ? LIMIT 1').bind(p.po_number).first();
      if (existing && inv) return json({ ok: true, status: 'invoiced', inv_number: inv.inv_number });
      await DB.prepare(`
        INSERT INTO instamart_po (po_number, po_date, expected_date, expiry_date, pod_name,
          bill_name, bill_addr, bill_gstin, ship_name, ship_addr, ship_gstin,
          items_json, sku_count, total_qty, grand_total, file_name)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(po_number) DO UPDATE SET
          po_date = excluded.po_date, expected_date = excluded.expected_date,
          expiry_date = excluded.expiry_date, pod_name = excluded.pod_name,
          bill_name = excluded.bill_name, bill_addr = excluded.bill_addr, bill_gstin = excluded.bill_gstin,
          ship_name = excluded.ship_name, ship_addr = excluded.ship_addr, ship_gstin = excluded.ship_gstin,
          items_json = excluded.items_json, sku_count = excluded.sku_count,
          total_qty = excluded.total_qty, grand_total = excluded.grand_total,
          file_name = excluded.file_name, updated_at = datetime('now')
      `).bind(
        p.po_number, p.po_date || '', p.expected_date || '', p.expiry_date || '', p.pod_name || '',
        p.bill_name || '', p.bill_addr || '', p.bill_gstin || '',
        p.ship_name || '', p.ship_addr || '', p.ship_gstin || '',
        typeof p.items_json === 'string' ? p.items_json : JSON.stringify(p.items || []),
        p.sku_count || 0, p.total_qty || 0, p.grand_total || 0, p.file_name || ''
      ).run();
      return json({ ok: true, status: existing ? 'updated' : 'created' });
    }

    // Ledger edits: appointment_date, manual_status ('', 'picked_up',
    // 'cancelled'), received_qty, status_note. Only the keys sent change.
    if (act === 'imUpdatePO') {
      const po = b.po_number;
      if (!po) return json({ ok: false, error: 'po_number required' }, 400);
      const allowed = ['appointment_date', 'manual_status', 'received_qty', 'status_note'];
      const sets = [], vals = [];
      allowed.forEach(k => {
        if (b.fields && Object.prototype.hasOwnProperty.call(b.fields, k)) {
          let v = b.fields[k];
          if (k === 'received_qty') v = (v === '' || v == null) ? null : parseInt(v);
          if (k === 'manual_status' && !['', 'picked_up', 'cancelled'].includes(v)) v = '';
          sets.push(k + ' = ?'); vals.push(v);
        }
      });
      if (!sets.length) return json({ ok: false, error: 'nothing to update' }, 400);
      await DB.prepare('UPDATE instamart_po SET ' + sets.join(', ') + ", updated_at = datetime('now') WHERE po_number = ?")
        .bind(...vals, po).run();
      return json({ ok: true });
    }

    // Remove a PO that was uploaded by mistake. Refused once invoiced —
    // an invoice number in the shared series must never be orphaned.
    if (act === 'imDeletePO') {
      const po = b.po_number;
      if (!po) return json({ ok: false, error: 'po_number required' }, 400);
      const inv = await DB.prepare('SELECT inv_number FROM instamart_invoices WHERE po_number = ? LIMIT 1').bind(po).first();
      if (inv) return json({ ok: false, error: 'PO already invoiced as ' + inv.inv_number + ' — cannot delete' });
      await DB.prepare('DELETE FROM instamart_po WHERE po_number = ?').bind(po).run();
      return json({ ok: true });
    }

    // Assign the next number in the shared ITH/2526 series and save.
    // The browser sends the invoice HTML with the token {{INV_NO}} in
    // place of the number; it's filled in here, after allocation, so the
    // stored PDF always matches the ledger. UNIQUE(inv_number) + the
    // cross-check against blinkit_invoices guard against a clash if a
    // Blinkit invoice is being saved at the same moment; we retry.
    if (act === 'imSaveInv') {
      const d = b;
      if (!d.po_number) return json({ ok: false, error: 'po_number required' }, 400);
      if (!d.inv_html_template || d.inv_html_template.indexOf('{{INV_NO}}') === -1)
        return json({ ok: false, error: 'inv_html_template with {{INV_NO}} required' }, 400);

      const dup = await DB.prepare('SELECT inv_number FROM instamart_invoices WHERE po_number = ? LIMIT 1').bind(d.po_number).first();
      if (dup) return json({ ok: false, duplicate: true, inv_number: dup.inv_number, error: 'PO already invoiced as ' + dup.inv_number });

      for (let attempt = 0; attempt < 5; attempt++) {
        const seq = (await imMaxSharedSeq(DB)) + 1 + attempt;
        const invNo = imInvNumber(seq);
        const clash = await DB.prepare('SELECT 1 FROM blinkit_invoices WHERE inv_number = ? LIMIT 1').bind(invNo).first();
        if (clash) continue;
        const html = d.inv_html_template.split('{{INV_NO}}').join(invNo);
        try {
          await DB.prepare(`
            INSERT INTO instamart_invoices (po_number, inv_number, seq, inv_date, pod_name, sku_count, total_qty, grand_total, items_json, inv_html)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          `).bind(d.po_number, invNo, seq, d.inv_date || '', d.pod_name || '',
                  d.sku_count || 0, d.total_qty || 0, d.grand_total || 0,
                  d.items_json || '[]', html).run();
        } catch (e) {
          const again = await DB.prepare('SELECT inv_number FROM instamart_invoices WHERE po_number = ? LIMIT 1').bind(d.po_number).first();
          if (again) return json({ ok: false, duplicate: true, inv_number: again.inv_number, error: 'PO already invoiced as ' + again.inv_number });
          continue; // inv_number taken by a concurrent save — try the next one
        }
        // Advance the shared counter (never backwards) so Blinkit's next
        // invGetNextNumber() starts after this one.
        await DB.prepare(`
          INSERT INTO blinkit_meta (key, value) VALUES ('inv_seq', ?)
          ON CONFLICT(key) DO UPDATE SET value = CASE
            WHEN CAST(blinkit_meta.value AS INTEGER) >= CAST(excluded.value AS INTEGER) THEN blinkit_meta.value
            ELSE excluded.value END
        `).bind(String(seq)).run();
        return json({ ok: true, inv_number: invNo, seq, inv_html: html });
      }
      return json({ ok: false, error: 'Could not allocate an invoice number — please retry' }, 409);
    }

    // One credit note per invoice: CN/2526/NNN mirrors the invoice suffix
    // (same convention as Blinkit), so CN <-> invoice is unambiguous.
    if (act === 'imSaveCN') {
      const c = b;
      if (!c.cn_number || !c.inv_number) return json({ ok: false, error: 'cn_number and inv_number required' }, 400);
      const exists = await DB.prepare('SELECT cn_number FROM instamart_credit_notes WHERE cn_number = ? LIMIT 1').bind(c.cn_number).first();
      if (exists) return json({ ok: false, duplicate: true, error: 'Credit note ' + c.cn_number + ' already exists' });
      await DB.prepare(`
        INSERT INTO instamart_credit_notes (cn_number, inv_number, po_number, reason, items_json, total_qty, amount, cn_html)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      `).bind(c.cn_number, c.inv_number, c.po_number || '', c.reason || '',
              c.items_json || '[]', c.total_qty || 0, c.amount || 0, c.cn_html || '').run();
      return json({ ok: true });
    }

    if (act === 'imLibSave') {
      if (typeof b.data !== 'string') return json({ ok: false, error: 'data must be a JSON string' }, 400);
      await DB.prepare(`
        INSERT INTO instamart_meta (key, value) VALUES ('sku_lib', ?)
        ON CONFLICT(key) DO UPDATE SET value = excluded.value
      `).bind(b.data).run();
      return json({ ok: true });
    }

    return null;
  }
  return null;
}

// ══════════════════════════════════════════════════════════════════
// G4 STOCK — our own gatepass for the G4 warehouse (TomahawkHub)
// (/G4-Stock/, Nov 2026)
//
// Read side: Supabase API mirror only (G4/E3 stock, bundles, UC gatepasses).
// Our gatepasses: D1 tables g4_gatepasses + g4_gatepass_items.
// Push to UC: goes through SK's UC API (Worker secrets SK_UC_API_URL +
// SK_UC_API_KEY). Until those are set, g4gpPush answers "not configured"
// and the team uses the "Download UC CSV" button instead.
//
// Status flow:  draft → pushing → pushed   (or draft → discarded)
// Once pushed, the live UC status (CREATED / CLOSED / …) is read back from
// Supabase uc_gatepass by the UC gatepass code.
// ══════════════════════════════════════════════════════════════════

// Destinations the team ships to from G4. 'Other' takes a free party code.
const G4GP_DESTINATIONS = {
  'E3':         { party: 'industrialtoolsandhardware', type: 'STOCK_TRANSFER', label: 'E3 · Stock transfer' },
  'Amazon-FBA': { party: 'Amazon-FBA', type: 'NON_RETURNABLE', label: 'Amazon FBA' },
  'FK-FBF':     { party: 'FK-FBF',     type: 'NON_RETURNABLE', label: 'Flipkart FBF' },
  'Blinkit':    { party: 'Blinkit',    type: 'NON_RETURNABLE', label: 'Blinkit' },
  'Instamart':  { party: 'Instamart',  type: 'NON_RETURNABLE', label: 'Instamart' },
  'VLDD':       { party: 'VLDD',       type: 'NON_RETURNABLE', label: 'VLDD' },
  'ITC':        { party: 'ITC',        type: 'NON_RETURNABLE', label: 'ITC' }
};
const G4GP_TYPES = ['STOCK_TRANSFER', 'NON_RETURNABLE', 'RETURNABLE', 'RETURN_TO_VENDOR'];
const G4GP_FACILITY = 'TomahawkHub';

async function ensureG4GpTables(DB) {
  await DB.batch([
    DB.prepare(`CREATE TABLE IF NOT EXISTS g4_gatepasses (
      id          INTEGER PRIMARY KEY AUTOINCREMENT,
      local_code  TEXT,
      status      TEXT NOT NULL DEFAULT 'draft',
      dest_key    TEXT,
      to_party    TEXT,
      gp_type     TEXT,
      reference   TEXT DEFAULT '',
      purpose     TEXT DEFAULT '',
      total_qty   INTEGER DEFAULT 0,
      total_lines INTEGER DEFAULT 0,
      created_by  TEXT,
      created_at  TEXT DEFAULT (datetime('now')),
      updated_at  TEXT DEFAULT (datetime('now')),
      uc_code     TEXT,
      pushed_by   TEXT,
      pushed_at   TEXT,
      last_error  TEXT
    )`),
    DB.prepare(`CREATE TABLE IF NOT EXISTS g4_gatepass_items (
      id        INTEGER PRIMARY KEY AUTOINCREMENT,
      gp_id     INTEGER NOT NULL,
      line_no   INTEGER,
      sku       TEXT NOT NULL,
      qty       INTEGER NOT NULL,
      ppc       INTEGER,
      from_bundle TEXT
    )`),
    DB.prepare(`CREATE INDEX IF NOT EXISTS idx_g4gp_items_gp ON g4_gatepass_items (gp_id)`),
    // UC SKU -> Internal SKU links for G4 box labels. Kept separate from
    // sku_master on purpose (its internal_sku column isn't fully accurate).
    DB.prepare(`CREATE TABLE IF NOT EXISTS g4_sku_link (
      uc_sku       TEXT PRIMARY KEY,
      internal_sku TEXT NOT NULL,
      updated_by   TEXT,
      updated_at   TEXT DEFAULT (datetime('now'))
    )`)
  ]);
}

// Live G4 stock + bundles + qty already on open UC gatepasses at G4.
async function g4gpLiveData(env) {
  const [inv, bundleRows, openRows, todayRows, poRows] = await Promise.all([
    supabaseRpcJson(env, 'stock_alert_inventory'),
    g4gpSupabasePaged(env, 'uc_bundle_composition?select=parent_sku,child_sku,quantity_per_unit'),
    // Open G4 gatepasses, PLUS completed (CLOSED) G4 → E3 stock transfers from the last
    // 30 days — since 3-Dec-2026 SK's API completes transfers at once, so they sit
    // CLOSED while E3 still has to receive them (filtered on receivedQuantity below).
    g4gpSupabasePaged(env, 'uc_gatepass?select=gatepass_code,sku,quantity,to_party,gp_type,status,created_at,rcv:raw->item->>receivedQuantity&facility=eq.G4' +
      '&or=(status.in.(CREATED,RETURN_AWAITED),and(gp_type.eq.STOCK_TRANSFER,status.eq.CLOSED,created_at.gte.' + new Date(Date.now() - 30 * 86400000).toISOString().slice(0, 10) + '))'),
    // Gatepasses made at G4 today (IST) — for the Stock Transfer card
    g4gpSupabasePaged(env, 'uc_gatepass?select=gatepass_code,created_at&facility=eq.G4&gp_type=eq.STOCK_TRANSFER&created_at=gte.' +
      encodeURIComponent(new Date(Date.parse(new Date(Date.now() + 19800000).toISOString().slice(0, 10) + 'T00:00:00Z') - 19800000).toISOString())).catch(() => []),
    // Inward pending = G4 purchase orders not yet received (GRN) in UC
    g4gpSupabasePaged(env, 'uc_purchase_orders?select=po_code,sku,quantity,received_quantity,pending_quantity,po_created,vendor_code,po_status&facility=eq.G4&po_status=not.in.(COMPLETE,CANCELLED,CLOSED)&pending_quantity=gt.0')
      .catch(() => null)
  ]);
  let inward = null;
  if (poRows) {
    const pos = new Set(), skus = new Set(), vendors = new Set(); let qty = 0, oldest = null;
    poRows.forEach(r => {
      pos.add(r.po_code); if (r.sku) skus.add(r.sku); if (r.vendor_code) vendors.add(r.vendor_code);
      qty += Number(r.pending_quantity) || 0;
      if (r.po_created && (!oldest || r.po_created < oldest)) oldest = r.po_created;
    });
    // Per-PO list (newest first) with its SKU lines, for the Open POs card
    const byPo = new Map();
    poRows.forEach(r => {
      let p = byPo.get(r.po_code);
      if (!p) { p = { po: r.po_code, vendor: r.vendor_code || '', created: r.po_created, status: r.po_status, ordered: 0, received: 0, pending: 0, lines: [] }; byPo.set(r.po_code, p); }
      const o = Number(r.quantity) || 0, rc = Number(r.received_quantity) || 0, pd = Number(r.pending_quantity) || 0;
      p.ordered += o; p.received += rc; p.pending += pd;
      p.lines.push({ sku: r.sku, ordered: o, received: rc, pending: pd });
    });
    const poList = [...byPo.values()].sort((a, b) => String(b.created || '').localeCompare(String(a.created || '')));
    inward = { qty, pos: pos.size, skus: skus.size, vendors: vendors.size, oldest, poList };
  }
  const bundles = {};
  bundleRows.forEach(b => {
    if (!b.parent_sku || !b.child_sku) return;
    (bundles[b.parent_sku] = bundles[b.parent_sku] || []).push({ sku: b.child_sku, qty: Number(b.quantity_per_unit) || 1 });
  });
  const openGp = {};
  const openMap = new Map();   // In Transit: open G4 gatepasses, one entry each
  openRows.forEach(g => {
    const q = Number(g.quantity) || 0;
    // A completed transfer has already left G4 in UC — only open ones are taken off G4,
    // and a completed one only counts as pending while E3 hasn't received all of it.
    const closed = g.status === 'CLOSED';
    if (closed && (Number(g.rcv) || 0) >= q) return;
    if (g.sku && !closed) openGp[g.sku] = (openGp[g.sku] || 0) + q;
    // Stock Transfer focus: only G4 → E3 stock transfers count as "pending transfer"
    if (g.gp_type !== 'STOCK_TRANSFER') return;
    const rc = Math.min(q, Number(g.rcv) || 0);
    let o = openMap.get(g.gatepass_code);
    if (!o) { o = { code: g.gatepass_code, to_party: g.to_party || '', type: g.gp_type, status: g.status, closed, created: g.created_at, qty: 0, received: 0, pending: 0, lines: [] }; openMap.set(g.gatepass_code, o); }
    o.qty += q; o.received += rc; o.pending += q - rc;
    if (g.sku) o.lines.push({ sku: g.sku, qty: q, received: rc, pending: q - rc });
  });
  const openList = [...openMap.values()].sort((a, b) => String(a.created || '').localeCompare(String(b.created || '')));
  const todayCodes = new Map();
  (todayRows || []).forEach(r => { if (!todayCodes.has(r.gatepass_code) || r.created_at > todayCodes.get(r.gatepass_code)) todayCodes.set(r.gatepass_code, r.created_at); });
  const todayGp = { count: todayCodes.size, last: [...todayCodes.values()].sort().pop() || null };
  const stock = (inv.rows || []).map(r => ({
    sku: r.skuCode, name: r.name || '', cat: r.categoryCode || '', enabled: r.enabled !== false,
    g4: Number(r.G4_stock) || 0, e3: Number(r.E3_stock) || 0,
    ppc: r.piecesPerCarton && /^\d+$/.test(String(r.piecesPerCarton)) ? Number(r.piecesPerCarton) : null
  }));
  return { stock, bundles, openGp, openList, todayGp, inward, syncedAt: inv.syncedAt || null };
}

async function g4gpSupabasePaged(env, path) {
  if (!env.SUPABASE_URL || !env.SUPABASE_SECRET_KEY) throw new Error('Supabase not configured on Worker');
  const base = env.SUPABASE_URL.replace(/\/$/, '') + '/rest/v1/' + path;
  const out = [];
  for (let from = 0; from < 50000; from += 1000) {
    const r = await fetch(base + '&limit=1000&offset=' + from, { headers: supabaseHeaders(env) });
    if (!r.ok) throw new Error('Supabase ' + path.split('?')[0] + ' ' + r.status);
    const rows = await r.json();
    out.push(...rows);
    if (rows.length < 1000) break;
  }
  return out;
}

// Qty per SKU on OUR drafts not yet in UC (so two drafts can't both claim
// the same G4 stock). excludeId = the draft being edited.
async function g4gpDraftReserved(DB, excludeId) {
  const rows = await DB.prepare(`
    SELECT i.sku, SUM(i.qty) AS qty FROM g4_gatepass_items i
    JOIN g4_gatepasses g ON g.id = i.gp_id
    WHERE g.status IN ('draft','pushing') AND g.id != ?
    GROUP BY i.sku`).bind(excludeId || 0).all();
  const m = {};
  (rows.results || []).forEach(r => { m[r.sku] = Number(r.qty) || 0; });
  return m;
}

// Cleans the item list: trims SKUs, drops zero lines, merges duplicates.
function g4gpCleanItems(items) {
  const merged = new Map();
  (Array.isArray(items) ? items : []).forEach(it => {
    const sku = String((it && it.sku) || '').trim();
    const qty = Math.floor(Number(it && it.qty) || 0);
    if (!sku || qty <= 0) return;
    const prev = merged.get(sku);
    if (prev) prev.qty += qty;
    else merged.set(sku, { sku, qty, ppc: Number(it.ppc) || null, from_bundle: it.from_bundle ? String(it.from_bundle) : null });
  });
  return [...merged.values()];
}

// Problems that must stop a push: unknown / disabled / placeholder /
// bundle SKUs, and qty above what G4 really has free.
function g4gpBlockers(items, live, draftReserved) {
  const bySku = new Map(live.stock.map(s => [s.sku, s]));
  const errs = [];
  items.forEach(it => {
    const s = bySku.get(it.sku);
    if (/^(block|unlinked|bundle)-/i.test(it.sku)) errs.push(it.sku + ': placeholder SKU');
    else if (!s) errs.push(it.sku + ': not found in UC');
    else if (!s.enabled) errs.push(it.sku + ': disabled in UC');
    else if (live.bundles[it.sku]) errs.push(it.sku + ': bundle SKU — add its components');
    else {
      const free = s.g4 - (draftReserved[it.sku] || 0);
      if (it.qty > free) errs.push(it.sku + ': qty ' + it.qty + ' > G4 free ' + Math.max(free, 0));
    }
  });
  return errs;
}

async function g4gpGetFull(DB, id) {
  const gp = await DB.prepare('SELECT * FROM g4_gatepasses WHERE id = ?').bind(id).first();
  if (!gp) return null;
  const items = await DB.prepare('SELECT sku, qty, ppc, from_bundle, line_no FROM g4_gatepass_items WHERE gp_id = ? ORDER BY line_no, id').bind(id).all();
  gp.items = items.results || [];
  return gp;
}

// Returns a Response for g4gp* actions, or null if the action isn't ours.
// ══════════════════════════════════════════════════════════════════
// CUSTOMER LOGIN — mobile-first OTP for tomahawk.tools (19-Nov-2026)
// Used by /pages/login(-test) and /pages/my-orders(-test) on the website.
//
//   POST { action:'otpSend',   mobile:'98xxxxxxxx' }  or { email:'a@b.in' }
//   POST { action:'otpVerify', mobile | email, code:'123456' }
//        → { ok, token, expires_at, customer:{ mobile, email } }
//   GET  ?action=custSession   (header X-Customer-Session: <token>)
//   POST { action:'custLogout' } (same header)
//   GET  ?action=custOrders    (same header) → the customer's website orders
//
// Codes: 6 digits, valid 10 min, stored only as a SHA-256 hash.
// Limits: resend after 30 s · max 3 codes per mobile/email per 15 min ·
//   max 20 codes per IP per hour · 5 wrong tries locks that mobile/email
//   for 15 min. Replies never say whether an account exists.
// Session: 30 days, in D1 cust_sessions (separate from staff tm_sessions).
//
// Sending:
//   email  → Resend, from no-reply@tomahawk.tools (sendNoReplyEmail).
//   mobile → WhatsApp via Zoho Desk (same number as support), template
//            CUST_OTP_WA_TEMPLATE. Same route as the service-request WhatsApp:
//            find/create Desk contact → write code to "Login Code" field →
//            apply template → initiateSession → clear the field.
//            Template body must use ${Contacts.Login Code}.
//   Mode: Worker var CUST_OTP_WA_MODE = 'off' | 'test' (default — only
//         SR_WA_TEST_PHONES get a WhatsApp) | 'live'.
// ══════════════════════════════════════════════════════════════════
const CUST_OTP_WA_TEMPLATE = 'tomahawk_login_otp';
const CUST_OTP_TTL_MIN = 10;
const CUST_OTP_RESEND_SEC = 30;
const CUST_OTP_MAX_PER_15 = 3;
const CUST_OTP_MAX_PER_IP_HR = 20;
const CUST_OTP_MAX_TRIES = 5;
const CUST_OTP_LOCK_MIN = 15;
const CUST_SESSION_DAYS = 30;

async function ensureCustLoginTables(DB) {
  await DB.batch([
    DB.prepare(`CREATE TABLE IF NOT EXISTS cust_otp (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      ident TEXT NOT NULL,            -- 'm:9876543210' or 'e:name@mail.com'
      code_hash TEXT NOT NULL,
      created_at INTEGER NOT NULL,    -- ms
      expires_at INTEGER NOT NULL,    -- ms
      tries INTEGER DEFAULT 0,
      used INTEGER DEFAULT 0,
      ip TEXT,
      sent_ok INTEGER DEFAULT 0,
      send_note TEXT
    )`),
    DB.prepare('CREATE INDEX IF NOT EXISTS idx_cust_otp_ident ON cust_otp (ident, created_at)'),
    DB.prepare(`CREATE TABLE IF NOT EXISTS cust_otp_lock (ident TEXT PRIMARY KEY, until INTEGER NOT NULL)`),
    DB.prepare(`CREATE TABLE IF NOT EXISTS cust_sessions (
      token_hash TEXT PRIMARY KEY,
      mobile TEXT DEFAULT '',
      email TEXT DEFAULT '',
      created_at TEXT DEFAULT (datetime('now')),
      expires_at TEXT NOT NULL,
      last_seen TEXT
    )`)
  ]);
}

// mobile / email from the request body → { ident, mobile, email } or null
function custIdent(b) {
  const mobile = normPhone(b && b.mobile);
  const email = String((b && b.email) || '').trim().toLowerCase();
  if (mobile) return { ident: 'm:' + mobile, mobile, email: '' };
  if (email && validEmail(email) && email.length <= 120) return { ident: 'e:' + email, mobile: '', email };
  return null;
}
async function custCodeHash(env, ident, code) {
  return sha256Hex((env.CUST_OTP_PEPPER || 'tomahawk-cust-otp') + '|' + ident + '|' + code);
}
function custOtpCode() {
  // 6 digits, uniform (rejection sampling avoids modulo bias)
  const buf = new Uint32Array(1);
  let n;
  do { crypto.getRandomValues(buf); n = buf[0]; } while (n >= 4294000000);
  return String(n % 1000000).padStart(6, '0');
}
function custLockMsg(until, now) {
  return { ok: false, status: 429, code: 'locked', retry_after: Math.ceil((until - now) / 1000),
    error: 'Too many wrong codes. Please try again in ' + Math.ceil((until - now) / 60000) + ' minutes.' };
}

async function custOtpSend(env, b, ip) {
  const id = custIdent(b);
  if (!id) return { ok: false, status: 400, code: 'bad_input', error: b && b.email != null ? 'Enter a valid email address.' : 'Enter a valid 10-digit mobile number.' };
  await ensureCustLoginTables(env.DB);
  const now = Date.now();

  const lock = await env.DB.prepare('SELECT until FROM cust_otp_lock WHERE ident = ?').bind(id.ident).first();
  if (lock && lock.until > now) return custLockMsg(lock.until, now);
  const last = await env.DB.prepare('SELECT created_at FROM cust_otp WHERE ident = ? ORDER BY created_at DESC LIMIT 1').bind(id.ident).first();
  if (last && now - last.created_at < CUST_OTP_RESEND_SEC * 1000) {
    const wait = Math.ceil((CUST_OTP_RESEND_SEC * 1000 - (now - last.created_at)) / 1000);
    return { ok: false, status: 429, code: 'too_soon', retry_after: wait, error: 'Please wait ' + wait + ' seconds before asking for a new code.' };
  }
  const recent = await env.DB.prepare('SELECT COUNT(*) AS n FROM cust_otp WHERE ident = ? AND created_at > ?').bind(id.ident, now - 15 * 60000).first();
  if (recent && recent.n >= CUST_OTP_MAX_PER_15) {
    return { ok: false, status: 429, code: 'too_many', retry_after: 900, error: 'Too many codes asked. Please try again in 15 minutes.' };
  }
  const ipCount = await env.DB.prepare('SELECT COUNT(*) AS n FROM cust_otp WHERE ip = ? AND created_at > ?').bind(ip, now - 3600000).first();
  if (ipCount && ipCount.n >= CUST_OTP_MAX_PER_IP_HR) {
    return { ok: false, status: 429, code: 'too_many', retry_after: 3600, error: 'Too many codes asked from this connection. Please try again later.' };
  }

  const code = custOtpCode();
  const ins = await env.DB.prepare('INSERT INTO cust_otp (ident, code_hash, created_at, expires_at, ip) VALUES (?, ?, ?, ?, ?)')
    .bind(id.ident, await custCodeHash(env, id.ident, code), now, now + CUST_OTP_TTL_MIN * 60000, ip).run();
  const rowId = ins.meta && ins.meta.last_row_id;

  let sent = { sent: false, error: 'not sent' };
  try {
    sent = id.mobile ? await custSendWhatsAppOtp(env, id.mobile, code) : await custSendEmailOtp(env, id.email, code);
  } catch (e) { sent = { sent: false, error: e.message }; }
  await env.DB.prepare('UPDATE cust_otp SET sent_ok = ?, send_note = ? WHERE id = ?')
    .bind(sent.sent ? 1 : 0, String(sent.error || sent.skipped || 'ok').slice(0, 300), rowId).run();
  if (Math.random() < 0.05) await env.DB.prepare('DELETE FROM cust_otp WHERE created_at < ?').bind(now - 2 * 86400000).run();

  if (!sent.sent) {
    console.error('otpSend failed', id.ident.slice(0, 2), sent.error || sent.skipped);
    return { ok: false, status: 503, code: 'send_failed',
      error: id.mobile ? "We couldn't send the code on WhatsApp right now. Please try email instead, or try again in a few minutes."
                       : "We couldn't send the code to your email right now. Please try again in a few minutes." };
  }
  return { ok: true, channel: id.mobile ? 'whatsapp' : 'email', expires_in: CUST_OTP_TTL_MIN * 60, resend_after: CUST_OTP_RESEND_SEC };
}

async function custOtpVerify(env, b) {
  const id = custIdent(b);
  const code = String((b && b.code) || '').replace(/\D/g, '');
  if (!id || code.length !== 6) return { ok: false, status: 400, code: 'bad_input', error: 'Enter the 6-digit code.' };
  await ensureCustLoginTables(env.DB);
  const now = Date.now();
  const lock = await env.DB.prepare('SELECT until FROM cust_otp_lock WHERE ident = ?').bind(id.ident).first();
  if (lock && lock.until > now) return custLockMsg(lock.until, now);
  const row = await env.DB.prepare('SELECT * FROM cust_otp WHERE ident = ? AND used = 0 AND sent_ok = 1 ORDER BY created_at DESC LIMIT 1').bind(id.ident).first();
  if (!row || row.expires_at < now) return { ok: false, status: 400, code: 'expired', error: 'This code has expired. Please ask for a new one.' };

  if ((await custCodeHash(env, id.ident, code)) !== row.code_hash) {
    const tries = (row.tries || 0) + 1;
    await env.DB.prepare('UPDATE cust_otp SET tries = ? WHERE id = ?').bind(tries, row.id).run();
    if (tries >= CUST_OTP_MAX_TRIES) {
      await env.DB.batch([
        env.DB.prepare('UPDATE cust_otp SET used = 1 WHERE ident = ? AND used = 0').bind(id.ident),
        env.DB.prepare('INSERT INTO cust_otp_lock (ident, until) VALUES (?, ?) ON CONFLICT(ident) DO UPDATE SET until = excluded.until')
          .bind(id.ident, now + CUST_OTP_LOCK_MIN * 60000)
      ]);
      return custLockMsg(now + CUST_OTP_LOCK_MIN * 60000, now);
    }
    return { ok: false, status: 400, code: 'wrong_code', tries_left: CUST_OTP_MAX_TRIES - tries, error: 'That code is not right. ' + (CUST_OTP_MAX_TRIES - tries) + ' tries left.' };
  }

  // Single use: only the request that flips used 0 → 1 gets a session
  const claim = await env.DB.prepare('UPDATE cust_otp SET used = 1 WHERE id = ? AND used = 0').bind(row.id).run();
  if (!claim.meta || !claim.meta.changes) return { ok: false, status: 400, code: 'expired', error: 'This code has already been used. Please ask for a new one.' };
  await env.DB.prepare('DELETE FROM cust_otp_lock WHERE ident = ?').bind(id.ident).run();

  const token = genToken();
  const expires = new Date(now + CUST_SESSION_DAYS * 86400000).toISOString();
  await env.DB.prepare("INSERT INTO cust_sessions (token_hash, mobile, email, expires_at, last_seen) VALUES (?, ?, ?, ?, datetime('now'))")
    .bind(await sha256Hex(token), id.mobile, id.email, expires).run();
  return { ok: true, token, expires_at: expires, customer: { mobile: id.mobile, email: id.email } };
}

// X-Customer-Session header (or ?cs=) → { mobile, email, token_hash } or null
async function custResolveSession(request, env) {
  let token = request.headers.get('X-Customer-Session') || new URL(request.url).searchParams.get('cs') || '';
  token = String(token).trim();
  if (!/^[a-f0-9]{64}$/.test(token)) return null;
  await ensureCustLoginTables(env.DB);
  const th = await sha256Hex(token);
  const s = await env.DB.prepare('SELECT * FROM cust_sessions WHERE token_hash = ?').bind(th).first();
  if (!s) return null;
  if (new Date(s.expires_at).getTime() < Date.now()) {
    await env.DB.prepare('DELETE FROM cust_sessions WHERE token_hash = ?').bind(th).run();
    return null;
  }
  if (Math.random() < 0.1) await env.DB.prepare("UPDATE cust_sessions SET last_seen = datetime('now') WHERE token_hash = ?").bind(th).run();
  return { mobile: s.mobile || '', email: s.email || '', token_hash: th, expires_at: s.expires_at };
}

// The customer's website orders: matched by the mobile OR email they logged in with.
// Email → Shopify order search. Mobile → Shopify customer search (needs read_customers);
// plus a scan of the latest 250 orders' phone fields for guest checkouts.
async function custOrders(env, cust) {
  if (!shopifyConfigured(env)) return { ok: false, status: 503, code: 'not_configured', error: 'Orders are not available right now.' };
  const FIELDS = `id name createdAt cancelledAt email phone displayFinancialStatus displayFulfillmentStatus paymentGatewayNames
    totalPriceSet { shopMoney { amount } }
    shippingAddress { phone } billingAddress { phone }
    lineItems(first: 20) { nodes { title variantTitle quantity sku image { url(transform: { maxWidth: 200 }) } } }
    fulfillments(first: 5) { status trackingInfo(first: 1) { company number url } }`;
  const found = new Map();
  const add = list => (list || []).forEach(o => { if (o && o.id) found.set(o.id, o); });
  const notes = [];
  const trusted = new Set();   // orders of the Shopify customer whose phone matched

  if (cust.email) {
    const d = await shopifyGql(env, `query($q: String!) { orders(first: 50, sortKey: CREATED_AT, reverse: true, query: $q) { nodes { ${FIELDS} } } }`,
      { q: 'email:' + JSON.stringify(cust.email) });
    add(d && d.orders && d.orders.nodes);
  }
  if (cust.mobile) {
    let viaCustomers = false;
    try {
      const d = await shopifyGql(env, `query($q: String!) { customers(first: 5, query: $q) { nodes { id phone
        orders(first: 50, sortKey: CREATED_AT, reverse: true) { nodes { ${FIELDS} } } } } }`, { q: 'phone:+91' + cust.mobile });
      ((d && d.customers && d.customers.nodes) || [])
        .filter(c => normPhone(c.phone) === cust.mobile)
        .forEach(c => ((c.orders && c.orders.nodes) || []).forEach(o => { trusted.add(o.id); add([o]); }));
      viaCustomers = true;
    } catch (e) { notes.push('customer search unavailable: ' + e.message.slice(0, 120)); }
    // Guest checkouts (and stores without read_customers): match the phone on recent orders
    const d2 = await shopifyGql(env, `{ orders(first: 250, sortKey: CREATED_AT, reverse: true) { nodes { ${FIELDS} } } }`);
    add(((d2 && d2.orders && d2.orders.nodes) || []).filter(o =>
      [o.phone, o.shippingAddress && o.shippingAddress.phone, o.billingAddress && o.billingAddress.phone].map(normPhone).includes(cust.mobile)));
    if (!viaCustomers) notes.push('mobile matched on the latest 250 orders only');
  }

  // Safety net: keep only orders whose email / phone really match this login
  const ok = o => trusted.has(o.id) || (cust.email && String(o.email || '').toLowerCase() === cust.email) ||
    (cust.mobile && [o.phone, o.shippingAddress && o.shippingAddress.phone, o.billingAddress && o.billingAddress.phone].map(normPhone).includes(cust.mobile));
  const orders = [...found.values()]
    .filter(ok)
    .sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)))
    .map(o => {
      const amount = Number(o.totalPriceSet && o.totalPriceSet.shopMoney && o.totalPriceSet.shopMoney.amount) || 0;
      const live = (o.fulfillments || []).filter(f => String(f.status || '').toUpperCase() !== 'CANCELLED');
      const t = live[0] && (live[0].trackingInfo || [])[0];
      return {
        order: o.name, number: String(o.name).replace(/\D/g, ''), created_at: o.createdAt,
        cancelled: !!o.cancelledAt, amount, foc: amount === 0,
        payment: (o.paymentGatewayNames || []).some(g => /cod|cash on delivery/i.test(g)) ? 'cod' : 'prepaid',
        financial_status: o.displayFinancialStatus, fulfillment_status: o.displayFulfillmentStatus,
        shipped: live.length > 0,
        courier: t ? t.company || '' : '', awb: t ? t.number || '' : '', track_url: t ? t.url || '' : '',
        items: ((o.lineItems && o.lineItems.nodes) || []).map(li => ({ title: li.title, variant: li.variantTitle || '', qty: li.quantity, sku: li.sku || '', image: (li.image && li.image.url) || '' }))
      };
    });
  return { ok: true, customer: { mobile: cust.mobile, email: cust.email }, orders, ...(notes.length ? { notes } : {}) };
}

async function custSendEmailOtp(env, email, code) {
  const text = [
    code + ' is your Tomahawk login code.', '',
    'It is valid for ' + CUST_OTP_TTL_MIN + ' minutes. Do not share it with anyone — Tomahawk will never ask for it.', '',
    "If you didn't try to log in, you can ignore this email.", '', '— Tomahawk Tools · tomahawk.tools'
  ].join('\n');
  const html = '<div style="font-family:Arial,sans-serif;font-size:15px;color:#222">' +
    '<p>Your Tomahawk login code is</p><p style="font-size:30px;font-weight:700;letter-spacing:6px;margin:8px 0 16px">' + code + '</p>' +
    '<p>It is valid for ' + CUST_OTP_TTL_MIN + ' minutes. Do not share it with anyone — Tomahawk will never ask for it.</p>' +
    '<p style="color:#777">If you didn\'t try to log in, you can ignore this email.</p><p style="color:#777">— Tomahawk Tools · tomahawk.tools</p></div>';
  await sendNoReplyEmail(env, { to: email, subject: code + ' is your Tomahawk login code', text, html });
  return { sent: true };
}

// Finds the OTP template's ID in Zoho Desk (cached in tm_settings).
async function custOtpTemplateId(env, cfg, force) {
  const KEY = 'zoho_desk_otp_template';
  if (!force) {
    const row = await env.DB.prepare('SELECT value FROM tm_settings WHERE key = ?').bind(KEY).first();
    if (row && row.value) return row.value;
  }
  for (const type of ['TEMPLATE', 'TEMPLATE_MESSAGE', 'WHATSAPP_TEMPLATE', 'CANNED', 'CANNED_MESSAGE']) {
    for (let page = 0, from = 0; page < 6; page++, from += 50) {
      const tp = await zdCall(env, 'GET', '/im/cannedMessages', { orgId: cfg.orgId,
        query: { departmentId: String(cfg.departmentId || ''), type, from: String(from), limit: '50' } });
      const list = (tp.json && tp.json.data) || [];
      const hit = list.find(t => Object.values(t).some(v => typeof v === 'string' && v.trim().toLowerCase() === CUST_OTP_WA_TEMPLATE));
      if (hit) {
        await env.DB.prepare("INSERT INTO tm_settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value")
          .bind(KEY, String(hit.id)).run();
        return String(hit.id);
      }
      if (!tp.ok || list.length < 50) break;
    }
  }
  throw new Error('template "' + CUST_OTP_WA_TEMPLATE + '" not found in Zoho Desk (not created / not approved yet?)');
}

async function custSendWhatsAppOtp(env, mobile, code) {
  const mode = String(env.CUST_OTP_WA_MODE || 'test').toLowerCase();
  if (mode === 'off') return { sent: false, skipped: 'whatsapp off' };
  if (mode !== 'live' && SR_WA_TEST_PHONES.indexOf(mobile) === -1) return { sent: false, skipped: 'test mode' };
  const logId = 'OTP:…' + mobile.slice(-4);     // never log the full number or the code
  const mask = s => String(s).split(code).join('******');
  let step = 'setup', contactId = null, kCode = null, orgId = null;
  const trace = {};
  try {
    const cfg = await zdWaSetup(env);
    orgId = cfg.orgId;
    const templateId = await custOtpTemplateId(env, cfg);
    step = 'contact';
    const contact = await zdFindOrCreateContact(env, orgId, { phone: mobile, name: '' });
    contactId = contact.id;
    step = 'field';
    const full = await zdCall(env, 'GET', '/contacts/' + contactId, { orgId });
    const keys = Object.keys((full.json && full.json.cf) || {});
    kCode = keys.find(k => /login.?code|otp/i.test(k));
    if (!kCode) throw new Error('contact custom field "Login Code" not found (cf keys: ' + keys.join(', ') + ')');
    const upd = await zdCall(env, 'PATCH', '/contacts/' + contactId, { orgId, body: { cf: { [kCode]: code } } });
    if (!upd.ok) throw new Error('contact update ' + upd.status);
    step = 'apply';
    const ap = await zdCall(env, 'POST', '/im/cannedMessages/' + templateId + '/apply', { orgId, query: { contactId: String(contactId), language: 'en' } });
    if (!ap.ok) throw new Error('apply ' + ap.status + ': ' + JSON.stringify(ap.json).slice(0, 200));
    // Any placeholder left (Zoho sometimes returns the raw template) → the code
    const message = String(ap.json.message || ap.json.displayMessage || '').replace(/\$\{[^}]+\}|\{\{\s*1\s*\}\}/g, code);
    if (!message || message.indexOf(code) === -1) throw new Error('apply returned no usable message text');
    step = 'send';
    const id = String(templateId);
    // Copy-code button: Meta wants the code as the button value too → try urlMessage = code first.
    const variants = [{ tag: 'num-id+btn', numeric: true, btn: true }, { tag: 'str-id+btn', numeric: false, btn: true }, { tag: 'num-id', numeric: true, btn: false }];
    let sent = null;
    trace.sendTries = [];
    for (const v of variants) {
      const body = { receiverId: '+91' + mobile, receiverType: 'PHONENUMBER', cannedMessageId: id, language: 'en', message };
      if (v.btn) body.urlMessage = code;
      const raw = JSON.stringify(body);
      const rawBody = v.numeric ? raw.replace('"cannedMessageId":"' + id + '"', '"cannedMessageId":' + id) : raw;
      sent = await zdCall(env, 'POST', '/im/channels/' + cfg.channelId + '/initiateSession', { orgId, rawBody });
      trace.sendTries.push({ tag: v.tag, status: sent.status, reply: mask(JSON.stringify(sent.json).slice(0, 200)) });
      if (sent.ok) { trace.winner = v.tag; break; }
    }
    if (!sent.ok) throw new Error('initiateSession ' + sent.status);
    await srWaLog(env, logId, true, 'otp-sent', JSON.stringify(trace));
    return { sent: true };
  } catch (e) {
    await srWaLog(env, logId, false, 'otp-' + step, mask(e.message) + ' | ' + JSON.stringify(trace));
    return { sent: false, error: step + ': ' + mask(e.message) };
  } finally {
    // Don't leave the code sitting on the Desk contact
    if (contactId && kCode && orgId) {
      try { await zdCall(env, 'PATCH', '/contacts/' + contactId, { orgId, body: { cf: { [kCode]: '' } } }); } catch (e) { /* best effort */ }
    }
  }
}

// Logged-in customers skip the "enter your mobile" step (19-Nov-2026): on these
// public actions a valid X-Customer-Session fills in the verified mobile/email,
// so the existing "order phone must match" checks work unchanged. A mobile
// login always overrides whatever phone the page sent (it's locked on screen).
const CUST_SESSION_FILL = new Set(['drnLookup', 'warrantyClaimSubmit', 'warrantyRegister', 'orderCancel', 'orderTrack']);
async function custFillFromSession(act, request, body, url, env) {
  if (!CUST_SESSION_FILL.has(act)) return;
  if (!request.headers.get('X-Customer-Session')) return;
  const c = await custResolveSession(request, env);
  if (!c) return;
  if (body) {
    if (c.mobile) body.phone = c.mobile;
    if (c.email && !body.email) body.email = c.email;
    body._cust_login = true;
  } else if (url && c.mobile) {
    url.searchParams.set('phone', c.mobile);   // GET orderTrack
  }
}

// Router for the customer-login actions. Returns a Response, or null if not ours.
async function handleCustomerLogin(act, request, body, env) {
  const ip = request.headers.get('CF-Connecting-IP') || 'unknown';
  const send = r => json(r, r.ok ? 200 : (r.status || 400));
  try {
    if (request.method === 'POST' && act === 'otpSend') return send(await custOtpSend(env, body || {}, ip));
    if (request.method === 'POST' && act === 'otpVerify') {
      if (!(await warrantyRateOk(env.DB, 'otpv:' + ip, 60))) return json({ ok: false, code: 'rate_limited', error: 'Too many tries — please try again in an hour.' }, 429);
      return send(await custOtpVerify(env, body || {}));
    }
    if (act === 'custSession') {
      const c = await custResolveSession(request, env);
      return c ? json({ ok: true, customer: { mobile: c.mobile, email: c.email }, expires_at: c.expires_at }) : json({ ok: false, code: 'no_session', error: 'Please log in.' }, 401);
    }
    if (request.method === 'POST' && act === 'custLogout') {
      const c = await custResolveSession(request, env);
      if (c) await env.DB.prepare('DELETE FROM cust_sessions WHERE token_hash = ?').bind(c.token_hash).run();
      return json({ ok: true });
    }
    if (act === 'custOrders') {
      const c = await custResolveSession(request, env);
      if (!c) return json({ ok: false, code: 'no_session', error: 'Please log in.' }, 401);
      if (!(await warrantyRateOk(env.DB, 'corders:' + ip, 120))) return json({ ok: false, code: 'rate_limited', error: 'Too many requests — please try again later.' }, 429);
      return send(await custOrders(env, c));
    }
  } catch (e) {
    console.error('customer login', act, e.message);
    return json({ ok: false, code: 'error', error: 'Something went wrong — please try again.' }, 500);
  }
  return null;
}

async function handleG4Gatepass(act, body, url, env, user) {
  if (!act || act.indexOf('g4gp') !== 0) return null;
  await ensureG4GpTables(env.DB);
  const who = (user && (user.display_name || user.username)) || 'unknown';
  const pushReady = !!(skPushUrl(env) && env.SK_UC_API_KEY);

  // ── Everything the page needs in one call ──
  if (act === 'g4gpLoad') {
    const [live, list] = await Promise.all([
      g4gpLiveData(env),
      env.DB.prepare(`SELECT * FROM g4_gatepasses WHERE status != 'discarded' OR updated_at > datetime('now','-30 days')
                      ORDER BY id DESC LIMIT 300`).all()
    ]);
    const gps = list.results || [];
    // Live UC status for pushed gatepasses
    const codes = gps.filter(g => g.uc_code).map(g => g.uc_code);
    const ucStatus = {};
    if (codes.length) {
      try {
        const rows = await g4gpSupabasePaged(env, 'uc_gatepass?select=gatepass_code,status&gatepass_code=in.(' +
          codes.map(c => '"' + String(c).replace(/"/g, '') + '"').join(',') + ')');
        rows.forEach(r => { ucStatus[r.gatepass_code] = r.status; });
      } catch (e) { /* status column just stays blank */ }
    }
    gps.forEach(g => { g.uc_status = g.uc_code ? (ucStatus[g.uc_code] || null) : null; });
    return json({ ok: true, ...live, draftReserved: await g4gpDraftReserved(env.DB, 0),
      gatepasses: gps, destinations: G4GP_DESTINATIONS, types: G4GP_TYPES, pushReady });
  }

  // ── G4 box labels: UC SKU -> Internal SKU links (asked once per SKU, then reused) ──
  if (act === 'g4gpLinkList') {
    const r = await env.DB.prepare('SELECT uc_sku, internal_sku FROM g4_sku_link').all();
    return json({ ok: true, rows: r.results || [] });
  }
  if (act === 'g4gpLinkSave') {
    const links = (body && Array.isArray(body.links)) ? body.links : [];
    const clean = links.map(l => ({ uc: String(l.uc_sku || '').trim(), sku: String(l.internal_sku || '').trim().toUpperCase() }))
      .filter(l => l.uc && l.sku);
    if (!clean.length) return json({ ok: false, error: 'No links to save' });
    await env.DB.batch(clean.map(l => env.DB.prepare(
      `INSERT INTO g4_sku_link (uc_sku, internal_sku, updated_by, updated_at) VALUES (?, ?, ?, datetime('now'))
       ON CONFLICT(uc_sku) DO UPDATE SET internal_sku = excluded.internal_sku, updated_by = excluded.updated_by, updated_at = datetime('now')`
    ).bind(l.uc, l.sku, who)));
    return json({ ok: true, saved: clean.length });
  }

  // ── UC gatepasses created at G4 (from the Supabase mirror) — for printing in our format ──
  // g4gpUcRecent: last 45 days, one row per gatepass. g4gpUcGet: one gatepass with its lines.
  if (act === 'g4gpUcLive') {
    try {
      const sk = await g4gpSkFetch(env);           // SK's endpoint first
      if (sk) return json({ ok: true, today: !!sk.today, gatepasses: sk.gatepasses || [] });
      return json({ ok: true, ...(await g4gpUcLatest(env)) });   // else direct UC login, if set
    }
    catch (e) { return json({ ok: false, notConfigured: !!e.notConfigured, error: e.message }); }
  }
  if (act === 'g4gpUcRecent') {
    const since = new Date(Date.now() - 45 * 86400000).toISOString();
    const rows = await g4gpSupabasePaged(env, 'uc_gatepass?select=gatepass_code,status,gp_type,to_party,sku,quantity,created_at' +
      '&facility=eq.G4&created_at=gte.' + encodeURIComponent(since) + '&order=created_at.desc');
    const by = new Map();
    rows.forEach(r => {
      let g = by.get(r.gatepass_code);
      if (!g) { g = { code: r.gatepass_code, status: r.status, type: r.gp_type, to_party: r.to_party, created: r.created_at, lines: 0, qty: 0 }; by.set(r.gatepass_code, g); }
      g.lines++; g.qty += Number(r.quantity) || 0;
    });
    return json({ ok: true, gatepasses: [...by.values()] });
  }
  if (act === 'g4gpUcGet') {
    const code = String((body && body.code) || url.searchParams.get('code') || '').trim();
    if (!code) return json({ ok: false, error: 'Gatepass code required' });
    let rows = await g4gpSupabasePaged(env, 'uc_gatepass?select=gatepass_code,facility,status,gp_type,to_party,sku,quantity,created_at,synced_at,raw' +
      '&gatepass_code=ilike.' + encodeURIComponent(code));
    if (!rows.length) {
      // Not synced yet — ask UC live through SK's endpoint (if set up)
      try {
        const sk = await g4gpSkFetch(env, code);
        if (sk && sk.gatepasses && sk.gatepasses[0]) return json({ ok: true, gatepass: sk.gatepasses[0] });
      } catch (e) { return json({ ok: false, error: e.message }); }
      return json({ ok: false, error: 'Gatepass ' + code + ' not found in the UC sync yet (sync runs every ~15 min)' });
    }
    const g0 = (rows[0].raw && rows[0].raw.gatepass) || {};
    const items = rows.map(r => {
      const it = (r.raw && r.raw.item) || {};
      return { sku: r.sku, name: it.itemTypeName || '', hsn: it.hsnCode || '', qty: Number(r.quantity) || 0,
        received: it.receivedQuantity == null ? null : Number(it.receivedQuantity), status: it.gatePassItemStatus || r.status };
    });
    return json({ ok: true, gatepass: {
      code: rows[0].gatepass_code, facility: rows[0].facility, status: rows[0].status, type: rows[0].gp_type,
      to_party: rows[0].to_party, to_party_code: g0.toPartyCode || '', reference: g0.reference || '',
      created: rows[0].created_at, synced: rows[0].synced_at, items } });
  }

  if (act === 'g4gpGet') {
    const id = Number((body && body.id) || url.searchParams.get('id'));
    const gp = await g4gpGetFull(env.DB, id);
    if (!gp) return json({ ok: false, error: 'Gatepass not found' }, 404);
    return json({ ok: true, gatepass: gp });
  }

  // ── Create / update a draft ──
  if (act === 'g4gpSave') {
    const b = body || {};
    const items = g4gpCleanItems(b.items);
    if (!items.length) return json({ ok: false, error: 'Add at least one SKU' });
    const dest = G4GP_DESTINATIONS[b.destKey];
    const toParty = dest ? dest.party : String(b.toParty || '').trim();
    const gpType = dest ? dest.type : (G4GP_TYPES.includes(b.gpType) ? b.gpType : 'NON_RETURNABLE');
    if (!toParty) return json({ ok: false, error: 'Destination party is required' });
    const totalQty = items.reduce((a, i) => a + i.qty, 0);
    let id = Number(b.id) || 0;
    if (id) {
      const cur = await env.DB.prepare('SELECT status FROM g4_gatepasses WHERE id = ?').bind(id).first();
      if (!cur) return json({ ok: false, error: 'Gatepass not found' }, 404);
      if (cur.status !== 'draft') return json({ ok: false, error: 'Only drafts can be edited (this one is ' + cur.status + ')' });
      await env.DB.prepare(`UPDATE g4_gatepasses SET dest_key=?, to_party=?, gp_type=?, reference=?, purpose=?,
        total_qty=?, total_lines=?, updated_at=datetime('now'), last_error=NULL WHERE id=?`)
        .bind(b.destKey || 'Other', toParty, gpType, String(b.reference || ''), String(b.purpose || ''), totalQty, items.length, id).run();
      await env.DB.prepare('DELETE FROM g4_gatepass_items WHERE gp_id = ?').bind(id).run();
    } else {
      const r = await env.DB.prepare(`INSERT INTO g4_gatepasses (status, dest_key, to_party, gp_type, reference, purpose,
        total_qty, total_lines, created_by) VALUES ('draft',?,?,?,?,?,?,?,?)`)
        .bind(b.destKey || 'Other', toParty, gpType, String(b.reference || ''), String(b.purpose || ''), totalQty, items.length, who).run();
      id = r.meta.last_row_id;
      await env.DB.prepare('UPDATE g4_gatepasses SET local_code = ? WHERE id = ?').bind('G4-' + String(id).padStart(5, '0'), id).run();
    }
    await env.DB.batch(items.map((it, n) => env.DB.prepare(
      'INSERT INTO g4_gatepass_items (gp_id, line_no, sku, qty, ppc, from_bundle) VALUES (?,?,?,?,?,?)')
      .bind(id, n + 1, it.sku, it.qty, it.ppc, it.from_bundle)));
    return json({ ok: true, gatepass: await g4gpGetFull(env.DB, id) });
  }

  if (act === 'g4gpDiscard') {
    const id = Number(body && body.id);
    const cur = await env.DB.prepare('SELECT status FROM g4_gatepasses WHERE id = ?').bind(id).first();
    if (!cur) return json({ ok: false, error: 'Gatepass not found' }, 404);
    if (cur.status !== 'draft') return json({ ok: false, error: 'Only drafts can be discarded here — a pushed gatepass is discarded in UC' });
    await env.DB.prepare("UPDATE g4_gatepasses SET status='discarded', updated_at=datetime('now') WHERE id=?").bind(id).run();
    return json({ ok: true });
  }

  // ── Push a draft to UC through SK's API ──
  // Expected contract (to agree with SK):
  //   POST SK_UC_API_URL   Authorization: Bearer SK_UC_API_KEY
  //   { facility, type, toPartyCode, reference, purpose, externalRef,
  //     items:[{ skuCode, quantity, inventoryType, unitPrice }] }
  //   → { ok:true, gatepassCode:"GP…", status:"COMPLETE" }  |  { ok:false, error:"…" }
  // Since 3-Dec-2026 SK accepts STOCK_TRANSFER (G4 → E3 only, good stock): it checks G4
  // stock, creates, adds items and completes. Same externalRef again = safe retry
  // (finished one comes back as is; a half-done one is only finished off).
  if (act === 'g4gpPush') {
    if (!pushReady) return json({ ok: false, notConfigured: true,
      error: 'UC push not set up yet — waiting for SK\'s API details. Use "Download UC CSV" for now.' });
    const id = Number(body && body.id);
    const gp = await g4gpGetFull(env.DB, id);
    if (!gp) return json({ ok: false, error: 'Gatepass not found' }, 404);
    if (gp.status !== 'draft') return json({ ok: false, error: 'Already ' + gp.status + (gp.uc_code ? ' (' + gp.uc_code + ')' : '') });

    // Re-check against live G4 stock right before pushing
    const live = await g4gpLiveData(env);
    const blockers = g4gpBlockers(gp.items, live, await g4gpDraftReserved(env.DB, id));
    if (blockers.length) return json({ ok: false, error: 'Fix before pushing', blockers });

    // Lock it so a double click can't create two UC gatepasses
    const lock = await env.DB.prepare("UPDATE g4_gatepasses SET status='pushing', updated_at=datetime('now') WHERE id=? AND status='draft'").bind(id).run();
    if (!lock.meta || !lock.meta.changes) return json({ ok: false, error: 'Push already in progress' });

    let res, data;
    try {
      res = await fetch(skPushUrl(env), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer ' + env.SK_UC_API_KEY },
        body: JSON.stringify({
          facility: G4GP_FACILITY, type: gp.gp_type, toPartyCode: gp.to_party,
          reference: gp.reference || '', purpose: gp.purpose || '', externalRef: gp.local_code,
          items: gp.items.map(i => ({ skuCode: i.sku, quantity: i.qty, inventoryType: 'GOOD_INVENTORY', unitPrice: 100 }))
        })
      });
      data = await res.json().catch(() => ({}));
    } catch (e) { data = { ok: false, error: 'Could not reach SK\'s API: ' + e.message }; }

    const code = data && (data.gatepassCode || data.gatePassCode || data.code);
    if (res && res.ok && data.ok !== false && code) {
      await env.DB.prepare(`UPDATE g4_gatepasses SET status='pushed', uc_code=?, pushed_by=?, pushed_at=datetime('now'),
        last_error=NULL, updated_at=datetime('now') WHERE id=?`).bind(String(code), who, id).run();
      return json({ ok: true, ucCode: String(code), ucStatus: data.status || 'CREATED', gatepass: await g4gpGetFull(env.DB, id) });
    }
    let err = (data && (data.error || data.message)) || ('HTTP ' + (res ? res.status : '—'));
    // SK's API returns the exact shortfall when G4 is short — show it as sent
    const short = data && (data.shortfall || data.shortfalls || data.short || data.details);
    if (short) err += ' — ' + (typeof short === 'string' ? short : JSON.stringify(short));
    await env.DB.prepare("UPDATE g4_gatepasses SET status='draft', last_error=?, updated_at=datetime('now') WHERE id=?").bind(String(err).slice(0, 500), id).run();
    return json({ ok: false, error: 'UC push failed: ' + err });
  }

  return json({ ok: false, error: 'Unknown G4 action: ' + act }, 400);
}

// ── Direct Unicommerce API (G4 Stock "Fetch latest from UC") ──
// Needs Worker secrets UC_USERNAME + UC_PASSWORD (a UC admin user with access
// to TomahawkHub). Tenant defaults to industrialtoolsandhardware.unicommerce.com.
// Token is cached at the edge until shortly before it expires.
async function ucApiToken(env) {
  if (!env.UC_USERNAME || !env.UC_PASSWORD) {
    const e = new Error('Live UC fetch not connected yet — waiting for the key from Shikhar (Worker secret SK_UC_GP_KEY)'); e.notConfigured = true; throw e;
  }
  const base = 'https://' + (env.UC_TENANT || 'industrialtoolsandhardware') + '.unicommerce.com';
  const cache = caches.default, key = new Request('https://cache.internal/uc-api-token-v1');
  const hit = await cache.match(key);
  if (hit) { const t = await hit.json(); if (t && t.token) return { base, token: t.token }; }
  const r = await fetch(base + '/oauth/token?grant_type=password&client_id=my-trusted-client&username=' +
    encodeURIComponent(env.UC_USERNAME) + '&password=' + encodeURIComponent(env.UC_PASSWORD));
  const d = await r.json().catch(() => ({}));
  if (!r.ok || !d.access_token) throw new Error('UC login failed: ' + (d.error_description || d.error || r.status));
  const ttl = Math.max(60, Math.min(3600, (Number(d.expires_in) || 600) - 120));
  await cache.put(key, new Response(JSON.stringify({ token: d.access_token }), { headers: { 'Content-Type': 'application/json', 'Cache-Control': 'max-age=' + ttl } }));
  return { base, token: d.access_token };
}
async function ucApiPost(env, path, facility, payload) {
  const { base, token } = await ucApiToken(env);
  const r = await fetch(base + path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Authorization': 'bearer ' + token, 'Facility': facility },
    body: JSON.stringify(payload)
  });
  const d = await r.json().catch(() => ({}));
  if (!r.ok || d.successful === false) {
    const msg = (d.errors && d.errors[0] && (d.errors[0].description || d.errors[0].message)) || d.message || ('HTTP ' + r.status);
    throw new Error('UC ' + path.split('/').pop() + ': ' + msg);
  }
  return d;
}
// IST date-time string UC expects, e.g. 2026-11-07T00:00:00
function ucIstStamp(ms) {
  return new Date(ms + 5.5 * 3600000).toISOString().slice(0, 19);
}
// Latest G4 gatepasses straight from UC: up to 3 made today (IST); if none
// today, the single most recent one from the last 30 days. With items.
async function g4gpUcLatest(env) {
  const now = Date.now();
  const istMidnight = Date.parse(ucIstStamp(now).slice(0, 10) + 'T00:00:00Z') - 5.5 * 3600000;
  const search = (fromMs) => ucApiPost(env, '/services/rest/v1/purchase/gatepass/search', G4GP_FACILITY,
    { fromDate: ucIstStamp(fromMs), toDate: ucIstStamp(now + 3600000) });
  let res = await search(istMidnight), today = true;
  let els = (res.elements || []).filter(e => e.statusCode !== 'DISCARDED');
  if (!els.length) { res = await search(now - 30 * 86400000); today = false; els = (res.elements || []).filter(e => e.statusCode !== 'DISCARDED'); }
  els.sort((a, b) => (Number(b.created) || 0) - (Number(a.created) || 0));
  const pick = els.slice(0, today ? 3 : 1);
  if (!pick.length) return { today, gatepasses: [] };
  const full = await ucApiPost(env, '/services/rest/v1/purchase/gatepass/get', G4GP_FACILITY, { gatePassCodes: pick.map(e => e.code) });
  const byCode = new Map((full.elements || []).map(e => [e.code, e]));
  const gatepasses = pick.map(e => {
    const f = byCode.get(e.code) || e;
    // UC can return one DTO per unit/shelf — merge lines by SKU
    const items = new Map();
    (f.gatePassItemDTOs || []).forEach(it => {
      const sku = it.itemTypeSKU || it.itemCode; if (!sku) return;
      const cur = items.get(sku) || { sku, name: it.itemTypeName || '', hsn: it.hsnCode || '', qty: 0, received: 0 };
      cur.qty += Number(it.quantity) || 0; cur.received += Number(it.receivedQuantity) || 0;
      items.set(sku, cur);
    });
    return {
      code: f.code, status: f.statusCode || e.statusCode, type: f.type || e.type,
      to_party: f.toPartyName || e.toParty || '', to_party_code: '', reference: f.reference || e.reference || '',
      created: f.created ? new Date(Number(f.created)).toISOString() : null, username: f.username || e.username || '',
      source: 'uc-live', items: [...items.values()]
    };
  });
  return { today, gatepasses };
}

// SK's read-only UC gatepass lookup (team.tomahawk.tools, Nov 2026).
// Worker secret SK_UC_GP_KEY (Bearer key from Shikhar); SK_UC_GP_URL optional.
// Same response shape as g4gpUcLatest(). Returns null if not configured.
async function g4gpSkFetch(env, code) {
  const key = env.SK_UC_GP_KEY || env.G4_KEY;   // either secret name works
  if (!key) return null;
  const base = env.SK_UC_GP_URL || 'https://team.tomahawk.tools/uc/g4-gatepasses';
  const r = await fetch(base + (code ? '?code=' + encodeURIComponent(code) : ''), {
    headers: { 'Authorization': 'Bearer ' + key, 'Accept': 'application/json' }
  });
  const d = await r.json().catch(() => ({ ok: false, error: 'Bad response from SK API (HTTP ' + r.status + ')' }));
  if (!d.ok) throw new Error('SK API: ' + (d.error || ('HTTP ' + r.status)));
  (d.gatepasses || []).forEach(g => { g.source = 'uc-live'; g.items = g.items || []; });
  return d;
}


// ══ SHOPIFY ORDERS — courier shipments + RTO (16-Nov-2026) ═══════════
// Customer Care → Shopify Orders page. Website (Shopify) orders shipped by
// Delhivery or Ekart, mainly to see parcels coming back to us (RTO) and why.
//   1. shopShipSync  — copies fulfillments (AWB + courier) of the last 60
//      days from the Supabase mirror into D1 shopify_shipments, with the
//      order's COD flag, amount, items and Unicommerce package status.
//   2. shopShipTrack — live courier tracking for shipments not finished yet
//      (stage, failed attempts, RTO reason + date). Each AWB at most every
//      2 hours (cron) — the page's Refresh button forces it.
//   3. Customer name / city / phone from Shopify for RTO + failed-attempt
//      parcels only (small set, cached).
// The team marks an RTO parcel Received when it reaches the warehouse.
const SHOP_SHIP_DAYS = 60;

const ensureShopShipTable = onceEnsure('ensureShopShipTable', async function ensureShopShipTable_run(DB) {
  await DB.prepare(`CREATE TABLE IF NOT EXISTS shopify_shipments (
    awb TEXT PRIMARY KEY, courier TEXT, order_id TEXT, order_name TEXT, shipped_at TEXT,
    is_cod INTEGER, amount REAL, items TEXT, order_cancelled INTEGER DEFAULT 0,
    cust_name TEXT, city TEXT, phone TEXT, cust_checked INTEGER DEFAULT 0,
    track_stage TEXT, track_status TEXT, attempts INTEGER DEFAULT 0, rto_reason TEXT, rto_at TEXT,
    last_scan TEXT, scan_info TEXT, tracked_at TEXT, uc_status TEXT, synced_at TEXT,
    received_at TEXT, received_by TEXT)`).run();
  // order_id index — without it the customer-name UPDATE ... WHERE order_id = ?
  // scanned the whole table per row (3.5M rows read/day, 26-Nov-2026).
  await DB.prepare('CREATE INDEX IF NOT EXISTS idx_shopship_order ON shopify_shipments (order_id)').run();
});

function shopShipCourier(c) {
  const s = String(c || '').toLowerCase();
  if (/delhivery/.test(s)) return 'Delhivery';
  if (/ekart/.test(s)) return 'Ekart';
  return null;
}

async function shopShipSync(env) {
  if (!env.SUPABASE_URL || !env.SUPABASE_SECRET_KEY) return { synced: 0, note: 'Supabase not configured' };
  await ensureShopShipTable(env.DB);
  const base = env.SUPABASE_URL.replace(/\/$/, '') + '/rest/v1/';
  const get = async path => {
    const r = await fetch(base + path, { headers: supabaseHeaders(env) });
    if (!r.ok) throw new Error('Supabase ' + path.split('?')[0] + ' ' + r.status);
    return r.json();
  };
  const since = new Date(Date.now() - SHOP_SHIP_DAYS * 864e5).toISOString();
  const fl = await get('shopify_fulfillments?select=order_id,order_name,status,courier,tracking_number,created_at' +
    '&status=eq.success&tracking_number=not.is.null&created_at=gte.' + encodeURIComponent(since) + '&order=created_at.desc&limit=2000');
  const rows = (fl || []).map(f => ({ ...f, c: shopShipCourier(f.courier), awb: String(f.tracking_number || '').trim() }))
    .filter(f => f.c && /^[A-Za-z0-9]{6,40}$/.test(f.awb));
  if (!rows.length) return { synced: 0 };
  const ids = [...new Set(rows.map(r => String(r.order_id)).filter(x => /^\d+$/.test(x)))];
  const orders = {}, items = {}, ucByAwb = {}, ucByOrder = {};
  for (let i = 0; i < ids.length; i += 120) {
    const inList = 'in.(' + ids.slice(i, i + 120).join(',') + ')';
    const [os, its, pk] = await Promise.all([
      get('shopify_orders?select=order_id,name,is_cod,current_total_price,total_price,cancelled_at&order_id=' + inList),
      get('shopify_order_items?select=order_id,title,quantity,current_quantity&order_id=' + inList),
      get('uc_shipping_packages?select=sale_order_code,status,awb:raw->>trackingNumber&sale_order_code=' + inList).catch(() => [])
    ]);
    (os || []).forEach(o => { orders[String(o.order_id)] = o; });
    (its || []).forEach(it => {
      const q = it.current_quantity == null ? Number(it.quantity) : Number(it.current_quantity);
      if (q > 0) (items[String(it.order_id)] = items[String(it.order_id)] || []).push((q > 1 ? q + ' × ' : '') + it.title);
    });
    (pk || []).forEach(p => {
      if (p.awb) ucByAwb[String(p.awb)] = p.status;
      (ucByOrder[String(p.sale_order_code)] = ucByOrder[String(p.sale_order_code)] || []).push(p.status);
    });
  }
  const now = new Date().toISOString();
  const stmts = rows.map(f => {
    const o = orders[String(f.order_id)] || {};
    const uc = ucByAwb[f.awb] || ((ucByOrder[String(f.order_id)] || []).length === 1 ? ucByOrder[String(f.order_id)][0] : null);
    return env.DB.prepare(`INSERT INTO shopify_shipments (awb, courier, order_id, order_name, shipped_at, is_cod, amount, items, order_cancelled, uc_status, synced_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(awb) DO UPDATE SET courier = excluded.courier, order_id = excluded.order_id, order_name = excluded.order_name,
        shipped_at = excluded.shipped_at, is_cod = excluded.is_cod, amount = excluded.amount, items = excluded.items,
        order_cancelled = excluded.order_cancelled, uc_status = COALESCE(excluded.uc_status, shopify_shipments.uc_status), synced_at = excluded.synced_at`)
      .bind(f.awb, f.c, String(f.order_id), o.name || f.order_name || null, f.created_at || null,
        o.is_cod ? 1 : 0, Number(o.current_total_price != null ? o.current_total_price : o.total_price) || 0,
        (items[String(f.order_id)] || []).join(', ').slice(0, 400), o.cancelled_at ? 1 : 0, uc || null, now);
  });
  for (let i = 0; i < stmts.length; i += 80) await env.DB.batch(stmts.slice(i, i + 80));
  return { synced: stmts.length };
}

// Scans normalised to {t, s, d, l}, oldest first.
function shopShipRto(list, stage) {
  const sc = (list || []).filter(x => x && x.t).sort((a, b) => a.t - b.t);
  const txt = x => (x.s + ' ' + x.d).toLowerCase();
  const isRto = x => /\brto\b|return to origin|returned to (origin|shipper|seller)|return accepted|rt-/.test(txt(x));
  // courier housekeeping lines that are not a reason ("Call placed to consignee", "Dispatched for RTO")
  const notReason = x => /call placed|dispatched|out for delivery|bagged|in transit|shipment (picked|received)|\brto\b|return/i.test(x.s + ' ' + x.d);
  const first = sc.find(isRto);
  const before = first ? sc.filter(x => x.t <= first.t) : sc;
  const und = before.filter(x => /undeliver|not delivered|delivery attempt failed|consignee|customer (not|refused|denied|unavailable|wants)|refused|address|door ?lock|premises closed|cod amount|not reachable|unreachable|out of (delivery|service) area|future delivery|reschedul/.test(txt(x))
    && !notReason(x));
  const pick = und.filter(x => x.d && !/^undelivered$/i.test(x.d.trim())).pop() || und[und.length - 1];
  let reason = pick ? (pick.d || pick.s) : null;
  if (!reason && first && /rto|return/i.test(stage || '')) reason = first.d || first.s;
  const days = new Set(und.map(x => new Date(x.t + 19800000).toISOString().slice(0, 10))).size;
  const last = sc[sc.length - 1];
  return {
    rto_at: first ? new Date(first.t).toISOString() : null,
    reason: reason ? String(reason).replace(/\s+/g, ' ').trim().slice(0, 160) : null,
    attempts: days,
    last: last ? JSON.stringify({ t: last.t, s: String(last.s).slice(0, 80), d: String(last.d).slice(0, 120), l: String(last.l).slice(0, 80) }) : null
  };
}

async function shopShipTrack(env, force, ekartMax) {
  await ensureShopShipTable(env.DB);
  const due = force ? "AND (tracked_at IS NULL OR tracked_at < datetime('now', '-10 minutes'))"
                    : "AND (tracked_at IS NULL OR tracked_at < datetime('now', '-2 hours'))";
  const pickRows = async (courier, limit) => ((await env.DB.prepare(`SELECT awb FROM shopify_shipments
    WHERE courier = ? AND received_at IS NULL AND (track_stage IS NULL OR track_stage NOT IN ('Delivered','RTO Delivered','Cancelled','Lost')) ${due}
    ORDER BY tracked_at IS NOT NULL, tracked_at LIMIT ${limit}`).bind(courier).all()).results || []).map(r => r.awb);
  const upd = (awb, d, info, sumInfo) => env.DB.prepare(`UPDATE shopify_shipments SET track_stage = ?, track_status = ?, attempts = ?,
      rto_reason = COALESCE(?, rto_reason), rto_at = COALESCE(rto_at, ?), last_scan = ?, scan_info = ?, tracked_at = datetime('now') WHERE awb = ?`)
    .bind(d.stage, d.rawStatus, Math.max(info.attempts, d.reattempts ? d.reattempts + 1 : 0), info.reason, info.rto_at, info.last, sumInfo, awb);
  const stmts = [];
  // Delhivery — 50 AWBs per call
  if (env.DELHIVERY_API_TOKEN) {
    const wbs = await pickRows('Delhivery', 150);
    const base = env.DELHIVERY_BASE_URL || 'https://track.delhivery.com';
    for (let i = 0; i < wbs.length; i += 50) {
      try {
        const r = await fetch(base + '/api/v1/packages/json/?waybill=' + wbs.slice(i, i + 50).join(','), { headers: { 'Authorization': 'Token ' + env.DELHIVERY_API_TOKEN } });
        const j = await r.json();
        ((j && j.ShipmentData) || []).forEach(sd => {
          const s = sd && sd.Shipment; if (!s || !s.AWB) return;
          const d = deriveDelhiveryStage(s, 'forward');
          const list = (s.Scans || []).map(x => x.ScanDetail || x).map(x => {
            const iso = istToIso(x.ScanDateTime || x.StatusDateTime);
            return { t: iso ? Date.parse(iso) : 0, s: String(x.Scan || x.Status || ''), d: String(x.Instructions || ''), l: String(x.ScannedLocation || x.StatusLocation || '') };
          });
          stmts.push(upd(String(s.AWB), d, shopShipRto(list, d.stage), delhiveryScanInfo(s)));
        });
      } catch (e) { console.warn('shopShipTrack delhivery', e.message); }
    }
  }
  // Ekart — one public track call each, 10 at a time
  const eks = await pickRows('Ekart', ekartMax || 30);
  for (let i = 0; i < eks.length; i += 10) {
    await Promise.all(eks.slice(i, i + 10).map(async awb => {
      try {
        const r = await fetch(ekartBase(env) + '/api/v1/track/' + encodeURIComponent(awb));
        const j = await r.json();
        if (!j || !j.track) return;
        const d = deriveEkartStage(j.track, 'forward');
        const list = (j.track.details || []).map(x => ({ t: Number(x.ctime) || 0, s: String(x.status || ''), d: String(x.desc || ''), l: String(x.location || '') }));
        stmts.push(upd(awb, d, shopShipRto(list, d.stage), ekartScanInfo(j.track)));
      } catch (e) { /* skip this one */ }
    }));
  }
  for (let i = 0; i < stmts.length; i += 80) await env.DB.batch(stmts.slice(i, i + 80));
  return { tracked: stmts.length };
}

// Customer name / city / phone for every order — straight from the Shopify
// Admin API (the mirror has no names). One paged orders query (250 per page)
// covers the whole window, so it costs 1–3 calls. Runs before tracking so it
// never loses out on the Worker's per-call request budget.
async function shopShipCustomers(env) {
  if (!shopifyConfigured(env)) return { custError: 'Shopify API not configured on the Worker' };
  // Look up ONLY the orders still missing a name, directly by ID (27-Nov-2026).
  // Before: it paged the last 90 days of orders and rewrote every one each run
  // (6.5k UPDATEs/day); a fixed page limit could also skip some orders.
  const ids = [...new Set(((await env.DB.prepare("SELECT order_id FROM shopify_shipments WHERE cust_checked = 0").all()).results || [])
    .map(r => String(r.order_id || '')))];
  if (!ids.length) return { names: 0 };
  const numeric = ids.filter(x => /^\d+$/.test(x));
  const stmts = [];
  const setName = (id, name, city, phone) => stmts.push(env.DB.prepare(
    'UPDATE shopify_shipments SET cust_name = ?, city = ?, phone = ?, cust_checked = 1 WHERE order_id = ?').bind(name, city, phone, id));
  try {
    // Up to 300 orders per run (3 calls); anything left is picked up next run.
    for (let k = 0; k < numeric.length && k < 300; k += 100) {
      const part = numeric.slice(k, k + 100);
      const data = await shopifyGql(env, `query($ids: [ID!]!) {
        nodes(ids: $ids) { ... on Order { id shippingAddress { name city province phone } billingAddress { name } } } }`,
        { ids: part.map(x => 'gid://shopify/Order/' + x) });
      const found = {};
      ((data && data.nodes) || []).forEach(n => { if (n && n.id) found[String(n.id).split('/').pop()] = n; });
      part.forEach(id => {
        const n = found[id];
        if (!n) { setName(id, null, null, null); return; }   // not in Shopify (deleted etc.) — stop retrying it
        const a = n.shippingAddress || {};
        const name = a.name || (n.billingAddress && n.billingAddress.name) || null;   // no customer{} — needs read_customers
        setName(id, name, [a.city, a.province].filter(Boolean).join(', ') || null, a.phone || null);
      });
    }
  } catch (e) { console.warn('shopShipCustomers', e.message); return { custError: e.message.slice(0, 200), names: 0 }; }
  // Non-numeric order IDs can't be looked up in Shopify — mark them checked.
  ids.filter(x => !/^\d+$/.test(x)).forEach(id => stmts.push(env.DB.prepare('UPDATE shopify_shipments SET cust_checked = 1 WHERE order_id = ?').bind(id)));
  for (let i = 0; i < stmts.length; i += 80) await env.DB.batch(stmts.slice(i, i + 80));
  return { names: stmts.length };
}

async function shopShipRefresh(env, force, trackOnly) {
  const out = {};
  if (!trackOnly) {
    try { Object.assign(out, await shopShipSync(env)); } catch (e) { out.syncError = e.message; }
    Object.assign(out, await shopShipCustomers(env));
  }
  try { Object.assign(out, await shopShipTrack(env, force, trackOnly ? 40 : 30)); } catch (e) { out.trackError = e.message; }
  await env.DB.prepare("INSERT OR REPLACE INTO tm_settings (key, value) VALUES ('shop_ship_refreshed', ?)").bind(new Date().toISOString()).run().catch(() => {});
  // Still waiting for a first / fresh track (the page keeps calling while this is > 0)
  const left = await env.DB.prepare(`SELECT COUNT(*) AS n FROM shopify_shipments WHERE received_at IS NULL
    AND (track_stage IS NULL OR track_stage NOT IN ('Delivered','RTO Delivered','Cancelled','Lost'))
    AND (tracked_at IS NULL OR tracked_at < datetime('now', '-10 minutes'))`).first().catch(() => null);
  out.left = left ? left.n : 0;
  return out;
}

async function shopShipList(env) {
  await ensureShopShipTable(env.DB);
  const rows = (await env.DB.prepare(`SELECT awb, courier, order_id, order_name, shipped_at, is_cod, amount, items, order_cancelled,
      cust_name, city, phone, track_stage, track_status, attempts, rto_reason, rto_at, last_scan, tracked_at, uc_status, received_at, received_by
    FROM shopify_shipments WHERE shipped_at >= ? ORDER BY shipped_at DESC`).bind(new Date(Date.now() - SHOP_SHIP_DAYS * 864e5).toISOString()).all()).results || [];
  const st = await env.DB.prepare("SELECT value FROM tm_settings WHERE key = 'shop_ship_refreshed'").first().catch(() => null);
  return { ok: true, rows, refreshed_at: st ? st.value : null, days: SHOP_SHIP_DAYS };
}

// ══════════════════════════════════════════════════════════════════
// MAIL BOT — automatic replies to customer emails in Zoho Desk (25-Nov-2026)
// ══════════════════════════════════════════════════════════════════
// Runs on the */15 cron. Picks up new EMAIL tickets (support@tomahawk.tools),
// and — one reply type at a time — answers the ones it is sure about.
// Type 1 (live first): ORDER CANCELLATION. The bot never cancels anything:
// customers cancel themselves on the Track Order page. The bot only looks
// up the order's current state and sends one of CX1–CX6.
//   CX1 can still cancel → steps for the Track Order page (+ refund line if prepaid)
//   CX2 already handed to the courier → can't cancel, live tracking link
//   CX3 already cancelled → refund line (prepaid only)
//   CX4 delivered → can't cancel, delivery issue page
//   CX5 Amazon / Flipkart order → cancel in that app
//   CX6 order missing / not found / not theirs → Track Order page (OTP shows all orders)
// Anything mixed or unclear is SKIPPED (no reply) and stays with the team.
// Every ticket the bot looks at goes into D1 bot_reply_log; the Customer
// Care → Bot Replies page shows them for Good / Average / Bad review.
// Settings (tm_settings 'mailbot_settings', changed on the Bot Replies page):
//   mode: off | dryrun (log the reply, send nothing) | test (send only to
//   test emails, dry-run the rest) | live (send to everyone).
//   start_at: tickets created before this are never touched.
// Needs Worker secret ZOHO_DESK_REFRESH_TOKEN with Desk.tickets.ALL added.
// ══════════════════════════════════════════════════════════════════
const MB_TRACK_LINK = 'https://tomahawk.tools/pages/track-order';
const MB_DRN_LINK = 'https://tomahawk.tools/pages/delivery-issue';
const MB_FROM_EMAIL = 'support@tomahawk.tools';
const MB_MAX_PER_RUN = 5;          // tickets handled per cron tick (subrequest budget — AI drafts + history lookups)
const MB_MODES = ['off', 'dryrun', 'test', 'live'];

const ensureMailBotTable = onceEnsure('ensureMailBotTable', async function ensureMailBotTable_run(DB) {
  await DB.prepare(`CREATE TABLE IF NOT EXISTS bot_reply_log (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    ticket_id TEXT UNIQUE, ticket_number TEXT, ticket_created TEXT,
    customer_name TEXT, customer_email TEXT, subject TEXT, mail_text TEXT,
    reply_type TEXT, template TEXT, order_no TEXT, order_info TEXT,
    reply_text TEXT, result TEXT, skip_reason TEXT, error TEXT,
    rating TEXT, rating_note TEXT, rated_by TEXT, rated_at TEXT,
    processed_at TEXT DEFAULT (datetime('now'))
  )`).run();
  // backfill = 1 → a ticket that was already open before the bot started (never sent)
  for (const col of ['backfill INTEGER DEFAULT 0', 'sent_by TEXT', 'sent_at TEXT', 'closed_at TEXT', 'template_version INTEGER',
      'zoho_id TEXT', 'thread_count INTEGER', 'bot_thread_ids TEXT', 'bot_replies INTEGER DEFAULT 0', 'followup TEXT', 'ticket_kind TEXT', 'prev_ticket TEXT', 'priority TEXT', 'history TEXT', 'ai_note TEXT']) {   // added 25-Nov-2026
    try { await DB.prepare('ALTER TABLE bot_reply_log ADD COLUMN ' + col).run(); } catch (e) { /* already there */ }
  }
});
const MB_BACKFILL_DAYS = 30;       // old OPEN tickets this recent are checked too (log only, 25-Nov-2026)

async function mbGetSettings(env) {
  const row = await env.DB.prepare("SELECT value FROM tm_settings WHERE key = 'mailbot_settings'").first().catch(() => null);
  let s = {};
  try { s = row && row.value ? JSON.parse(row.value) : {}; } catch (e) { s = {}; }
  if (!MB_MODES.includes(s.mode)) s.mode = 'dryrun';     // safe default: log only, never send
  // Test emails are set on the Bot Replies page (Test mode) — none built in.
  if (!Array.isArray(s.test_emails)) s.test_emails = [];
  if (!s.start_at) {                                       // first run: ignore every older ticket
    s.start_at = new Date().toISOString();
    await mbSaveSettings(env, s);
  }
  return s;
}
async function mbSaveSettings(env, s) {
  await env.DB.prepare("INSERT INTO tm_settings (key, value) VALUES ('mailbot_settings', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value")
    .bind(JSON.stringify(s)).run();
}

// Zoho Desk org ID — reuses the WhatsApp setup cache when it exists.
async function mbOrgId(env) {
  for (const key of ['zoho_desk_org_id', 'zoho_desk_wa_setup']) {
    const row = await env.DB.prepare('SELECT value FROM tm_settings WHERE key = ?').bind(key).first().catch(() => null);
    if (row && row.value) {
      try { const v = JSON.parse(row.value); if (v && v.orgId) return v.orgId; } catch (e) { /* plain value */ }
      if (/^\d+$/.test(row.value)) return row.value;
    }
  }
  const orgs = await zdCall(env, 'GET', '/organizations');
  const list = (orgs.json && orgs.json.data) || [];
  if (!list.length) throw new Error('Zoho Desk organizations ' + orgs.status + ': ' + JSON.stringify(orgs.json).slice(0, 200));
  const org = list.find(o => /tomahawk/i.test((o.portalName || '') + ' ' + (o.companyName || ''))) || list[0];
  await env.DB.prepare("INSERT INTO tm_settings (key, value) VALUES ('zoho_desk_org_id', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value")
    .bind(JSON.stringify({ orgId: org.id })).run();
  return org.id;
}

// ── Text helpers ──
function mbHtmlToText(html) {
  return String(html || '')
    .replace(/<(br|\/p|\/div|\/li|\/tr|\/h\d)\b[^>]*>/gi, '\n')
    .replace(/<style[\s\S]*?<\/style>|<script[\s\S]*?<\/script>/gi, '')
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'")
    .replace(/[ \t]+/g, ' ').replace(/\n\s*\n\s*\n+/g, '\n\n').trim();
}
// Drop the quoted earlier mail ("On … wrote:", "-----Original Message-----", "From: …").
function mbStripQuoted(text) {
  const cut = String(text || '').search(/\n\s*(On .{5,200}wrote:|-{2,}\s*Original Message|From:\s.+\n\s*(Sent|Date):)/i);
  return (cut > 0 ? text.slice(0, cut) : text).trim();
}
function mbEscHtml(s) { return String(s == null ? '' : s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c])); }
function mbDate(iso) {
  const d = new Date(iso);
  return isNaN(d) ? '' : d.toLocaleDateString('en-IN', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'Asia/Kolkata' });
}
function mbMoney(n) { const v = Number(n || 0), d = v % 1 ? 2 : 0; return '₹' + v.toLocaleString('en-IN', { minimumFractionDigits: d, maximumFractionDigits: d }); }
function mbFirstName(s) {
  const f = String(s || '').trim().split(/\s+/)[0] || '';
  return /^[a-z][a-z.'-]{1,30}$/i.test(f) ? f.charAt(0).toUpperCase() + f.slice(1).toLowerCase() : '';
}
// "TOMAHAWK® KLL-16A … | 4D … | 2 Batteries" → text before the first " | ".
function mbProductName(items) {
  const list = (items || []).filter(i => i && i.title);
  if (!list.length) return 'your product';
  const first = String(list[0].title).split(' | ')[0].trim();
  return list.length > 1 ? first + ' + ' + (list.length - 1) + ' more item' + (list.length > 2 ? 's' : '') : first;
}

// ── Step 1: is this a plain cancellation request? ──
// Returns '' when it is, otherwise the reason it was skipped.
function mbCancelSkipReason(subject, text) {
  const all = (subject + '\n' + text);
  if (!/\bcancel/i.test(all)) return 'Not a cancellation mail';
  if (/\b(return|replace|replacement|exchange|damaged?|defective|broken|not working|warranty|repair|missing|wrong (item|product)|not received|did ?n[o']?t receive)\b/i.test(all))
    return 'Cancellation mixed with another issue';
  if (/\bwhy\b|cancel+ed by (you|seller|tomahawk)|without (my|asking)|re-?order|order again/i.test(all))
    return 'Customer asks about a cancellation, not for one';
  if (/refund/i.test(all) && /(not|still|yet|when).{0,30}refund|refund.{0,30}(not|still|yet|status)/i.test(all))
    return 'Refund status question';
  return '';
}

// ── Step 2: which order? ──
function mbExtractOrders(subject, text) {
  const all = subject + '\n' + text;
  const amazon = [...new Set((all.match(/\b\d{3}-\d{7}-\d{7}\b/g) || []))];
  const flipkart = [...new Set((all.match(/\bOD\d{15,20}\b/gi) || []).map(x => x.toUpperCase()))];
  const cleaned = all.replace(/\b\d{3}-\d{7}-\d{7}\b/g, ' ').replace(/\bOD\d{15,20}\b/gi, ' ');
  const web = new Set();
  let m;
  const reHash = /#\s?(\d{4,5})\b/g;
  while ((m = reHash.exec(cleaned))) web.add(m[1]);
  const reWord = /\border\s*(?:no\.?|number|id)?\s*(?:is\s*)?[:\-#]?\s*(\d{4,5})\b/gi;
  while ((m = reWord.exec(cleaned))) web.add(m[1]);
  return { web: [...web], amazon, flipkart,
    mentionsAmazon: /\bamazon\b/i.test(all), mentionsFlipkart: /\bflipkart\b/i.test(all) };
}

const MB_ORDER_FIELDS = `id name createdAt cancelledAt email phone displayFinancialStatus paymentGatewayNames
  shippingAddress { name phone }
  totalPriceSet { shopMoney { amount } }
  lineItems(first: 5) { nodes { title quantity } }
  fulfillments(first: 10) { status displayStatus deliveredAt createdAt }
  refunds(first: 5) { createdAt totalRefundedSet { shopMoney { amount } } }`;

async function mbShopifyOrderByNumber(env, num) {
  const d = await shopifyGql(env, `query($q: String!) { orders(first: 5, query: $q) { nodes { ${MB_ORDER_FIELDS} } } }`, { q: 'name:' + num });
  return ((d && d.orders && d.orders.nodes) || []).find(x => String(x.name).replace(/\D/g, '') === String(num)) || null;
}
async function mbShopifyOrdersByEmail(env, email) {
  const d = await shopifyGql(env, `query($q: String!) { orders(first: 10, query: $q, sortKey: CREATED_AT, reverse: true) { nodes { ${MB_ORDER_FIELDS} } } }`,
    { q: 'email:"' + email.replace(/"/g, '') + '"' });
  return ((d && d.orders && d.orders.nodes) || []).filter(o => String(o.email || '').toLowerCase() === email);
}

// Order state in the same terms the Track Order page / orderCancel() use.
function mbOrderState(o) {
  const live = (o.fulfillments || []).filter(f => String(f.status || '').toUpperCase() !== 'CANCELLED');
  const delivered = live.length && live.every(f => f.deliveredAt || String(f.displayStatus || '').toUpperCase() === 'DELIVERED');
  const isCod = (o.paymentGatewayNames || []).some(g => /cod|cash on delivery/i.test(g));
  const fin = String(o.displayFinancialStatus || '').toUpperCase();
  const refunded = (o.refunds || []).reduce((s, r) => s + (Number(r.totalRefundedSet && r.totalRefundedSet.shopMoney && r.totalRefundedSet.shopMoney.amount) || 0), 0);
  const lastRefund = (o.refunds || []).map(r => r.createdAt).filter(Boolean).sort().pop() || null;
  return {
    state: o.cancelledAt ? 'cancelled' : delivered ? 'delivered' : live.length ? 'shipped' : 'open',
    isCod, paid: !isCod && ['PAID', 'PARTIALLY_PAID', 'PARTIALLY_REFUNDED', 'REFUNDED'].includes(fin),
    amount: Number(o.totalPriceSet && o.totalPriceSet.shopMoney && o.totalPriceSet.shopMoney.amount) || 0,
    refunded, lastRefund,
    deliveredAt: delivered ? (live.map(f => f.deliveredAt).filter(Boolean).sort().pop() || null) : null
  };
}

// ── Step 3: pick CX1–CX6 and write the reply ──
// Returns { template, order_no, order_info, lines } or { skip }.
async function mbBuildCancelReply(env, t) {
  const ids = mbExtractOrders(t.subject, t.text);
  if (ids.web.length > 1) return { skip: 'More than one order number in the mail (' + ids.web.map(n => '#' + n).join(', ') + ')' };
  if (!shopifyConfigured(env)) return { skip: 'Shopify not configured on the Worker' };

  let order = null, how = '';
  if (ids.web.length === 1) {
    order = await mbShopifyOrderByNumber(env, ids.web[0]);
    how = 'number in mail';
    if (order && String(order.email || '').toLowerCase() !== t.email) {
      // Order exists but belongs to another email — never reveal its state.
      return { template: 'CX6', order_no: '#' + ids.web[0], order_info: 'Order found but its email (' + (order.email || 'none') + ") doesn't match the sender",
        name: mbFirstName(t.contactName), lines: null };
    }
  }
  if (!order && !ids.web.length && (ids.amazon.length || ids.flipkart.length || ids.mentionsAmazon || ids.mentionsFlipkart)) {
    const platform = (ids.amazon.length || (ids.mentionsAmazon && !ids.mentionsFlipkart)) ? 'Amazon' : 'Flipkart';
    return { template: 'CX5', order_no: ids.amazon[0] || ids.flipkart[0] || '', order_info: platform + ' order', platform, name: mbFirstName(t.contactName) };
  }
  if (!order && !ids.web.length) {
    // No number: use the sender's only recent (60 days) not-cancelled website order.
    const since = Date.now() - 60 * 864e5;
    const recent = (await mbShopifyOrdersByEmail(env, t.email)).filter(o => new Date(o.createdAt).getTime() >= since && !o.cancelledAt);
    if (recent.length === 1) { order = recent[0]; how = 'only open order on sender email'; }
    else return { template: 'CX6', order_no: '', order_info: recent.length ? recent.length + ' open orders on this email — not sure which' : 'No order number, no open order on this email',
      name: mbFirstName(t.contactName) };
  }
  if (!order) return { template: 'CX6', order_no: '#' + ids.web[0], order_info: 'Order not found in Shopify', name: mbFirstName(t.contactName) };

  const st = mbOrderState(order);
  // Name from the Zoho contact — the Shopify app may read only phone + email, not names.
  const name = mbFirstName(t.contactName);
  const product = mbProductName(order.lineItems && order.lineItems.nodes);
  const info = order.name + ' · ' + ({ open: 'not yet with courier', shipped: 'with courier', delivered: 'delivered', cancelled: 'cancelled' })[st.state] +
    ' · ' + (st.isCod ? 'COD' : st.paid ? 'Prepaid' : 'Payment ' + String(order.displayFinancialStatus || '').toLowerCase()) +
    ' · ' + mbMoney(st.amount) + (how ? ' · found by ' + how : '');
  const base = { order_no: order.name, order_info: info, name, product, st, order };
  if (st.state === 'open') return { ...base, template: 'CX1' };
  if (st.state === 'shipped') return { ...base, template: 'CX2' };
  if (st.state === 'delivered') return { ...base, template: 'CX4' };
  return { ...base, template: 'CX3' };
}

// The reply wording (agreed 25-Nov-2026). Returns an array of paragraphs.
// ── Reply texts (editable, versioned — 25-Nov-2026) ──
// Each reply type's middle part lives in D1 bot_reply_templates (newest active
// version wins), falling back to these defaults (= version 1). "Hi {name}," and
// "Thanks & Regards," are added around it. A blank line starts a new paragraph;
// paragraphs whose fill-ins are all empty are dropped (e.g. {prepaid_line} on COD).
const MB_DEFAULT_TEXTS = {
  CX1: 'Your order {order_no} for {product} hasn\'t been dispatched yet, so you can cancel it yourself in a few seconds:\n\n' +
       '1. Open {track_link}\n2. Enter your order number {order_no} and your mobile number\n3. Click "Cancel order" at the bottom of the order details\n4. Confirm with the OTP sent to your WhatsApp\n\n{prepaid_line}',
  CX2: 'Your order {order_no} has already been picked up by our courier partner, so it can no longer be cancelled. You can follow its live status here: {track_link}',
  CX3: 'Your order {order_no} is already cancelled. {refund_line}',
  CX4: 'Our records show order {order_no} was delivered{delivered_on}, so it can\'t be cancelled. If there\'s an issue with the product, you can report it here within 7 days of delivery: {drn_link}',
  CX5: 'This order was placed on {platform}, so it can only be cancelled from the "Your Orders" section of the {platform} app.',
  CX6: 'We couldn\'t find the order from your mail. You can see and cancel your website orders yourself here: {track_link}. Just verify your mobile number with the WhatsApp OTP to see all your orders.',
  AR1: 'Thank you for writing to us. To help you quickly, please reply to this mail with one of these:\n\n' +
       '• Your order ID — website order like #3370, Amazon order like 402-1234567-1234567, or Flipkart order like OD123456789012345678\n' +
       '• Or your request ID, if you have already raised a request (like WRN-261121-01)',
  // AI1 = the instructions the free AI follows when it drafts a reply (editable / improvable like a reply text)
  AI1: 'Write a short, polite, helpful email reply in simple Indian English (or Hinglish if the customer wrote in Hindi/Hinglish).\n\n' +
       'Answer only what the customer asked, using ONLY the facts given (order facts, request status, earlier conversation). If a fact is missing, ask for it or say the team will check and update within 1 working day.\n\n' +
       'Never promise a refund, return, replacement, free part, discount or a date that is not in the facts. Tomahawk does not accept returns as standard; issues within 7 days of delivery go through the delivery issue page; warranty is 6 months from purchase with one free claim per order, raised on the service request page.\n\n' +
       'If the customer is upset, start with a sincere apology in one line. Do not repeat what our team already told them; build on it.\n\n' +
       'Useful links: Track order https://tomahawk.tools/pages/track-order · Service request (warranty / repair) https://tomahawk.tools/pages/service-request · Delivery issue https://tomahawk.tools/pages/delivery-issue · Track a request https://tomahawk.tools/pages/track-request'
};
// Fill-ins each reply type may use (the editor and the AI suggestion are checked against this).
const MB_FILL_INS = {
  CX1: ['order_no', 'product', 'track_link', 'prepaid_line', 'amount'],
  CX2: ['order_no', 'product', 'track_link'],
  CX3: ['order_no', 'product', 'refund_line', 'amount'],
  CX4: ['order_no', 'product', 'delivered_on', 'drn_link'],
  CX5: ['order_no', 'platform'],
  CX6: ['track_link'],
  AR1: [],
  AI1: []
};
// Fill-ins a reply must keep (removing them would break the reply's purpose).
const MB_REQUIRED_FILL_INS = { CX1: ['order_no', 'track_link'], CX2: ['order_no', 'track_link'], CX3: ['order_no', 'refund_line'],
  CX4: ['order_no', 'drn_link'], CX5: ['platform'], CX6: ['track_link'], AR1: [], AI1: [] };

async function ensureMbTemplateTable(DB) {
  await DB.prepare(`CREATE TABLE IF NOT EXISTS bot_reply_templates (
    id INTEGER PRIMARY KEY AUTOINCREMENT, template TEXT NOT NULL, version INTEGER NOT NULL, body TEXT NOT NULL,
    source TEXT, created_by TEXT, created_at TEXT DEFAULT (datetime('now')), active INTEGER DEFAULT 1
  )`).run();
}
// → { CX1: { version, body }, … } — active D1 version, else the default as v1.
async function mbTemplates(env) {
  await ensureMbTemplateTable(env.DB);
  const rows = (await env.DB.prepare('SELECT template, version, body FROM bot_reply_templates WHERE active = 1').all()).results || [];
  const out = {};
  Object.keys(MB_DEFAULT_TEXTS).forEach(k => { out[k] = { version: 1, body: MB_DEFAULT_TEXTS[k] }; });
  rows.forEach(r => { if (out[r.template] && r.version >= out[r.template].version) out[r.template] = { version: r.version, body: r.body }; });
  return out;
}
function mbFillIns(body) { return [...new Set((String(body).match(/\{([a-z_]+)\}/g) || []).map(x => x.slice(1, -1)))]; }
// Problems with a reply text, or '' when it's fine.
function mbCheckTemplate(code, body) {
  if (!MB_DEFAULT_TEXTS[code]) return 'Unknown reply type';
  const b = String(body || '').trim();
  if (b.length < 15) return 'The reply text is too short.';
  if (b.length > 2000) return 'The reply text is too long (max 2000 characters).';
  const bad = mbFillIns(b).filter(f => !MB_FILL_INS[code].includes(f));
  if (bad.length) return 'Unknown fill-in: ' + bad.map(f => '{' + f + '}').join(', ') + '. Allowed: ' + (MB_FILL_INS[code].map(f => '{' + f + '}').join(', ') || 'none');
  const missing = MB_REQUIRED_FILL_INS[code].filter(f => !b.includes('{' + f + '}'));
  if (missing.length) return 'Keep ' + missing.map(f => '{' + f + '}').join(', ') + ' — the reply needs it.';
  if (code !== 'AI1' && (/^\s*(hi|hello|dear)\b/i.test(b) || /(thanks|regards)\s*,?\s*$/i.test(b))) return 'Leave out the greeting and the "Thanks & Regards" — they are added automatically.';
  return '';
}
// Renders greeting + body + sign-off into paragraphs.
function mbRender(tpl, name, vars) {
  const paras = String(tpl.body).split(/\n\s*\n/).map(p => {
    const used = mbFillIns(p);
    const filled = p.replace(/\{([a-z_]+)\}/g, (m, k) => (vars[k] != null ? String(vars[k]) : ''));
    // Drop a paragraph that is only fill-ins and they all came out empty
    if (used.length && !filled.replace(/\s+/g, '').length) return '';
    return filled.replace(/[ \t]+$/gm, '').replace(/ {2,}/g, ' ').trim();
  }).filter(Boolean);
  return ['Hi' + (name ? ' ' + name : '') + ','].concat(paras, ['Thanks & Regards,']);
}
function mbCancelText(r, T) {
  const st = r.st || {};
  const vars = {
    order_no: r.order_no || '', product: r.product || 'your product', platform: r.platform || '',
    track_link: MB_TRACK_LINK, drn_link: MB_DRN_LINK, amount: st.amount ? mbMoney(st.amount) : '',
    prepaid_line: st.paid ? 'Once cancelled, ' + mbMoney(st.amount) + ' will be refunded to your original payment method within 7–10 working days.' : '',
    refund_line: st.refunded > 0 ? 'A refund of ' + mbMoney(st.refunded) + ' was processed on ' + mbDate(st.lastRefund) + '.'
      : st.paid ? 'Your refund will be processed within 7–10 working days.' : '',
    delivered_on: st.deliveredAt ? ' on ' + mbDate(st.deliveredAt) : ''
  };
  return mbRender(T[r.template] || T.CX6, r.name, vars);
}
// ── Reply type 2 (25-Nov-2026): AR1 — ask for the order ID / request ID ──
// Any customer mail with no order ID and no request ID, from a sender who has no
// website order with us (those are left for the team — we can already see them).
// The ticket stays OPEN after this reply: the customer answers on the same ticket.
const MB_REQUEST_ID_RE = /\b(WRN|SRN|DRN|NV|WN|SN)-?\d{6}-?\d{1,3}\b/i;
const MB_SYSTEM_SENDER_RE = /no-?reply|mailer-daemon|postmaster|notification|judge\.me|shopify|amazon\.|flipkart\.|delhivery|ekart|unicommerce|@tomahawk\.tools$/i;
function mbHasReference(subject, text) {
  const all = subject + '\n' + text;
  const ids = mbExtractOrders(subject, text);
  if (ids.web.length || ids.amazon.length || ids.flipkart.length) return true;
  if (MB_REQUEST_ID_RE.test(all)) return true;
  // Flipkart order without "OD", AWB / tracking numbers: any 12+ digit number
  return /\b\d{12,22}\b/.test(all.replace(/\s/g, ' '));
}
function mbAskRefText(name, T) { return mbRender(T.AR1, name, {}); }
// Replies that keep the ticket open after sending (the customer needs to answer).
const MB_KEEP_OPEN = ['AR1', 'AI1'];   // AI drafts: the team decides when to close

function mbParasToHtml(paras) {
  return paras.map(p => '<p>' + mbEscHtml(p).replace(/(https:\/\/[^\s<]+)/g, '<a href="$1">$1</a>').replace(/\n/g, '<br>') + '</p>').join('');
}
// Email that actually goes out (25-Nov-2026): the reply text, then the full Zoho
// signature saved on the Bot Replies page in place of the short "Regards…" block.
// Zoho does not add the agent signature to replies sent through its API.
// Customer Care signature (agreed 25-Nov-2026). The page shows only "Thanks & Regards,".
const MB_SIGNATURE_HTML = '<p>Thanks &amp; Regards,<br>Team TOMAHAWK&reg; Tools — Customer Care<br>' +
  'WhatsApp: +91 89289 49415<br>Email: <a href="mailto:support@tomahawk.tools">support@tomahawk.tools</a><br>' +
  'Mon–Sat, 9:00 AM – 5:00 PM<br><a href="https://www.tomahawk.tools">www.tomahawk.tools</a></p>';
function mbComposeHtml(replyText, s) {
  const paras = String(replyText || '').split(/\n\n/);
  if (/^(Thanks & )?Regards,/i.test(paras[paras.length - 1] || '')) paras.pop();   // old rows had a short sign-off too
  return mbParasToHtml(paras) + MB_SIGNATURE_HTML;
}
// Pasted signature HTML: drop scripts / event handlers / javascript: links.
function mbCleanSignature(html) {
  return String(html || '').slice(0, 20000)
    .replace(/<(script|style|iframe|object|embed)[\s\S]*?<\/\1>/gi, '')
    .replace(/<(script|iframe|object|embed)\b[^>]*>/gi, '')
    .replace(/\son\w+\s*=\s*("[^"]*"|'[^']*'|[^\s>]+)/gi, '')
    .replace(/(href|src)\s*=\s*(["'])\s*javascript:[^"']*\2/gi, '$1="#"')
    .trim();
}

// ── Zoho Desk: ticket text ──
async function mbTicketText(env, orgId, ticketId) {
  const t = await zdCall(env, 'GET', '/tickets/' + ticketId, { orgId });
  let html = (t.json && t.json.description) || '';
  if (!mbHtmlToText(html)) {
    const th = await zdCall(env, 'GET', '/tickets/' + ticketId + '/threads', { orgId });
    const first = ((th.json && th.json.data) || []).filter(x => x.direction === 'in')
      .sort((a, b) => String(a.createdTime).localeCompare(String(b.createdTime)))[0];
    if (first) {
      const one = await zdCall(env, 'GET', '/tickets/' + ticketId + '/threads/' + first.id, { orgId });
      html = (one.json && (one.json.content || one.json.summary)) || first.summary || '';
    }
  }
  return mbStripQuoted(mbHtmlToText(html)).slice(0, 4000);
}

// ── Whole conversation (25-Nov-2026) ─────────────────────────────
// Threads oldest → newest; 'in' = customer, 'out' = us. The bot decides from the
// customer's LATEST message (earlier ones only help find an order number) and
// never steps in once a team member has written on the ticket.
async function mbConversation(env, orgId, ticketId) {
  const th = await zdCall(env, 'GET', '/tickets/' + ticketId + '/threads', { orgId, query: { limit: '50' } });
  const list = ((th.json && th.json.data) || []).slice().sort((x, y) => String(x.createdTime).localeCompare(String(y.createdTime)));
  const ins = list.filter(x => x.direction === 'in'), outs = list.filter(x => x.direction === 'out');
  let latestText = '', latestAtt = [];
  const last = ins[ins.length - 1];
  if (last) {
    const one = await zdCall(env, 'GET', '/tickets/' + ticketId + '/threads/' + last.id, { orgId });
    latestText = mbStripQuoted(mbHtmlToText((one.json && (one.json.content || one.json.summary)) || last.summary || ''));
    latestAtt = (one.json && one.json.attachments) || [];
  }
  if (!latestText && ins.length <= 1) latestText = await mbTicketText(env, orgId, ticketId);
  const olderText = ins.slice(0, -1).map(x => mbHtmlToText(x.summary || '')).join('\n');
  return { list, ins, outs, latestText: latestText.slice(0, 4000), olderText: olderText.slice(0, 3000), count: list.length || (ins.length + outs.length), attachments: latestAtt };
}
// Our team's replies = 'out' threads the bot did not send (bot thread ids, or within 3 min of a bot send).
function mbTeamReplies(conv, botIds, botSentAt) {
  const ids = new Set(botIds || []);
  const sentMs = botSentAt ? new Date(String(botSentAt).replace(' ', 'T') + (/[zZ]|[+-]\d\d:?\d\d$/.test(botSentAt) ? '' : 'Z')).getTime() : 0;
  return conv.outs.filter(o => {
    if (ids.has(String(o.id))) return false;
    const ms = new Date(o.createdTime).getTime();
    return !(sentMs && ms >= sentMs - 60000 && ms <= sentMs + 180000);
  });
}

// Works out the reply for one ticket (no sending). Used by the cron and by "Test a ticket".
async function mbDecide(env, orgId, tk) {
  const contact = tk.contact || {};
  const email = String(tk.email || contact.email || '').trim().toLowerCase();
  const out = {
    ticket_id: String(tk.id), ticket_number: String(tk.ticketNumber || ''), ticket_created: tk.createdTime || null,
    customer_name: [contact.firstName, contact.lastName].filter(Boolean).join(' ') || '', customer_email: email,
    subject: String(tk.subject || '').slice(0, 300), mail_text: '', reply_type: 'other', template: '', order_no: '', order_info: '',
    reply_text: '', reply_html: '', skip_reason: '', thread_count: null
  };
  if (!email || /no-?reply|mailer-daemon|postmaster|@tomahawk\.tools$/i.test(email)) { out.skip_reason = 'System / internal sender'; return out; }
  const conv = await mbConversation(env, orgId, tk.id);
  out.thread_count = conv.count;
  out.mail_text = (conv.ins.length > 1 ? '[Latest of ' + conv.ins.length + ' mails from the customer]\n' : '') + conv.latestText;
  if (conv.outs.length) {
    out.skip_reason = 'Team already replied on this ticket — left for the team';
    return out;
  }
  const d = await mbClassify(env, out, contact, conv.latestText, conv.olderText);
  return mbMaybeAi(env, orgId, tk, d, contact, conv);
}
// Picks the reply from the customer's text (latest message; older ones help find the order).
async function mbClassify(env, out, contact, latest, older) {
  const text = latest + (older ? '\n' + older : '');
  const skip = mbCancelSkipReason(out.subject, latest);
  if (skip === 'Not a cancellation mail') return mbDecideAskRef(env, Object.assign(out, { mail_text: out.mail_text || latest }), contact, text);
  if (skip) { out.skip_reason = skip; out.reply_type = 'cancellation'; return out; }
  out.reply_type = 'cancellation';
  const T = await mbTemplates(env);
  const r = await mbBuildCancelReply(env, { subject: out.subject, text, email: out.customer_email, contactName: contact.firstName || out.customer_name });
  if (r.skip) { out.skip_reason = r.skip; return out; }
  const paras = mbCancelText(r, T);
  Object.assign(out, { template: r.template, template_version: (T[r.template] || {}).version || 1, order_no: r.order_no || '', order_info: r.order_info || '',
    reply_text: paras.join('\n\n'), reply_html: mbParasToHtml(paras) });
  return out;
}

// Once the bot's reply is sent the Zoho ticket is closed (25-Nov-2026). A failed close
// never undoes the send — it's retried on the next cron run (mbCloseSent).
async function mbCloseTicket(env, orgId, ticketId) {
  const r = await zdCall(env, 'PATCH', '/tickets/' + ticketId, { orgId, body: { status: 'Closed' } });
  if (!r.ok) throw new Error('Zoho close ' + r.status + ': ' + JSON.stringify(r.json).slice(0, 200));
}
async function mbMarkClosed(env, orgId, ticketId) {
  try {
    await mbCloseTicket(env, orgId, ticketId);
    await env.DB.prepare("UPDATE bot_reply_log SET closed_at = datetime('now') WHERE COALESCE(zoho_id, ticket_id) = ?").bind(String(ticketId)).run();
    return true;
  } catch (e) { console.error('mailbot close', ticketId, e.message); return false; }
}
// Sent but not closed yet (close failed, or sent before auto-close existed) → close now.
async function mbCloseSent(env, orgId) {
  const rows = (await env.DB.prepare("SELECT COALESCE(zoho_id, ticket_id) AS zid FROM bot_reply_log WHERE result = 'sent' AND closed_at IS NULL AND COALESCE(template, '') NOT IN ('AR1') AND COALESCE(followup, '') = '' LIMIT 10").all()).results || [];
  for (const r of rows) await mbMarkClosed(env, orgId, r.zid);
}

// AR1 — no order ID / request ID in the mail → ask for it (see MB_REQUEST_ID_RE above).
async function mbDecideAskRef(env, out, contact, fullText) {
  const body = fullText || out.mail_text;
  const all = out.subject + '\n' + body;
  if (MB_SYSTEM_SENDER_RE.test(out.customer_email)) { out.skip_reason = 'Automatic / system mail'; return out; }
  if (/left a \d star review|review request|newsletter|unsubscribe/i.test(all)) { out.skip_reason = 'Automatic / system mail'; return out; }
  if (!body.trim()) { out.skip_reason = 'Empty mail'; return out; }
  if (mbHasReference(out.subject, body)) { out.skip_reason = 'Mail has an order / request ID — left for the team'; return out; }
  if (shopifyConfigured(env)) {
    const orders = await mbShopifyOrdersByEmail(env, out.customer_email);
    if (orders.length) {
      out.skip_reason = 'Sender has ' + orders.length + ' website order' + (orders.length > 1 ? 's' : '') + ' (' + orders.slice(0, 3).map(o => o.name).join(', ') + ') — left for the team';
      return out;
    }
  }
  const T = await mbTemplates(env);
  const paras = mbAskRefText(mbFirstName(contact.firstName || out.customer_name), T);
  Object.assign(out, { reply_type: 'missing_reference', template: 'AR1', template_version: T.AR1.version, order_info: 'No order ID / request ID in the mail',
    reply_text: paras.join('\n\n'), reply_html: mbParasToHtml(paras) });
  return out;
}

// After a bot reply goes out: remember its Zoho thread (so it's never mistaken for a team reply).
async function mbRememberSend(env, rowId, sendJson, threadCount) {
  const row = await env.DB.prepare('SELECT bot_thread_ids FROM bot_reply_log WHERE id = ?').bind(rowId).first();
  let ids = []; try { ids = JSON.parse((row && row.bot_thread_ids) || '[]'); } catch (e) { ids = []; }
  if (sendJson && sendJson.id) ids.push(String(sendJson.id));
  await env.DB.prepare('UPDATE bot_reply_log SET bot_thread_ids = ?, bot_replies = COALESCE(bot_replies, 0) + 1, thread_count = ? WHERE id = ?')
    .bind(JSON.stringify(ids), threadCount == null ? null : threadCount, rowId).run();
}

async function mbSendReply(env, orgId, ticketId, to, html) {
  const r = await zdCall(env, 'POST', '/tickets/' + ticketId + '/sendReply', { orgId,
    body: { channel: 'EMAIL', to, fromEmailAddress: MB_FROM_EMAIL, contentType: 'html', content: html } });
  if (!r.ok) throw new Error('Zoho sendReply ' + r.status + ': ' + JSON.stringify(r.json).slice(0, 300));
  return r.json;
}

// Cron entry: look at new email tickets and answer what we can.
async function mbRun(env, opts) {
  const r = await mbRunInner(env, opts || {});
  if (r && r.mode !== 'off') {
    try {
      await env.DB.prepare("INSERT INTO tm_settings (key, value) VALUES ('mailbot_last_run', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value")
        .bind(JSON.stringify({ at: new Date().toISOString(), handled: r.handled || 0, left: r.left || 0, zoho_open: r.zoho_open, ok: !!r.ok, error: r.error || '', manual: !!(opts && opts.max) })).run();
    } catch (e) { /* never block the run */ }
  }
  return r;
}
async function mbRunInner(env, opts) {
  await ensureMailBotTable(env.DB);
  mbAiBudget = opts.max ? 3 : 2;
  // A run that was cut off can leave rows on 'working' — free them for a retry
  await env.DB.prepare("DELETE FROM bot_reply_log WHERE result = 'working' AND processed_at < datetime('now', '-10 minutes')").run();
  const s = await mbGetSettings(env);
  if (s.mode === 'off' && !opts.force) return { ok: true, mode: 'off', handled: 0 };
  if (!env.ZOHO_DESK_REFRESH_TOKEN) return { ok: false, error: 'ZOHO_DESK_REFRESH_TOKEN secret missing' };
  const orgId = await mbOrgId(env);
  await mbCloseSent(env, orgId);
  const list = await zdCall(env, 'GET', '/tickets', { orgId, query: { from: '0', limit: '50', sortBy: '-createdTime', include: 'contacts' } });
  if (!list.ok) throw new Error('Zoho tickets list ' + list.status + ': ' + JSON.stringify(list.json).slice(0, 300));
  const startMs = new Date(s.start_at).getTime();
  const isEmail = t => /email/i.test(t.channel || '');
  const fresh = ((list.json && list.json.data) || [])
    .filter(t => isEmail(t) && new Date(t.createdTime).getTime() >= startMs);
  // Old tickets still OPEN from the last MB_BACKFILL_DAYS days (created before the bot
  // started): logged for review only — never sent, the team may already have replied.
  let old = [], zohoOpen = null;
  const openList = await zdCall(env, 'GET', '/tickets', { orgId, query: { from: '0', limit: '100', status: 'Open', sortBy: '-createdTime', include: 'contacts' } });
  if (openList.ok) {
    zohoOpen = ((openList.json && openList.json.data) || []).filter(isEmail).length;   // = Zoho's "Email Cases" open count
    const sinceMs = Date.now() - MB_BACKFILL_DAYS * 864e5;
    old = ((openList.json && openList.json.data) || []).filter(t => {
      const ms = new Date(t.createdTime).getTime();
      return isEmail(t) && ms < startMs && ms >= sinceMs;
    });
  } else console.warn('mailbot open list', openList.status, JSON.stringify(openList.json).slice(0, 200));
  const all = fresh.concat(old);
  const seen = new Set();
  for (let i = 0; i < all.length; i += 50) {
    const part = all.slice(i, i + 50);
    ((await env.DB.prepare('SELECT ticket_id FROM bot_reply_log WHERE ticket_id IN (' + part.map(() => '?').join(',') + ')')
      .bind(...part.map(t => String(t.id))).all()).results || []).forEach(r => seen.add(r.ticket_id));
  }
  // New mails first (oldest first), then the old open backlog — MB_MAX_PER_RUN in total.
  const oldIds = new Set(old.map(t => String(t.id)));
  const todo = fresh.filter(t => !seen.has(String(t.id))).reverse()
    .concat(old.filter(t => !seen.has(String(t.id))).reverse())
    .slice(0, Math.min(20, opts.max || MB_MAX_PER_RUN));

  let handled = 0;
  for (const tk of todo) {
    // Claim the ticket first so two runs can never answer it twice.
    const claim = await env.DB.prepare("INSERT OR IGNORE INTO bot_reply_log (ticket_id, ticket_number, result) VALUES (?, ?, 'working')")
      .bind(String(tk.id), String(tk.ticketNumber || '')).run();
    if (!claim.meta || !claim.meta.changes) continue;
    let d = null, result = 'skipped', error = '';
    const backfill = oldIds.has(String(tk.id));
    let fu = null;
    try {
      d = await mbDecide(env, orgId, tk);
      try { fu = await mbDetectFollowUpTicket(env, orgId, tk, d.customer_email); } catch (e) { console.warn('mailbot followup check', tk.id, e.message); }
      if (d.reply_text) {
        const send = !backfill && !fu && d.template !== 'AI1' && (s.mode === 'live' || (s.mode === 'test' && s.test_emails.map(x => String(x).toLowerCase()).includes(d.customer_email)));
        if (send) {
          d.sendJson = await mbSendReply(env, orgId, tk.id, d.customer_email, mbComposeHtml(d.reply_text, s)); result = 'sent';
        }
        else result = 'dry_run';
      }
    } catch (e) {
      if (e instanceof MbAiDefer) {   // retry next run
        await env.DB.prepare("DELETE FROM bot_reply_log WHERE ticket_id = ? AND result = 'working'").bind(String(tk.id)).run();
        continue;
      }
      result = 'error'; error = String(e.message || e).slice(0, 500); console.error('mailbot', tk.id, error);
    }
    d = d || { customer_email: tk.email || '', subject: tk.subject || '' };
    await env.DB.prepare(`UPDATE bot_reply_log SET ticket_created = ?, customer_name = ?, customer_email = ?, subject = ?, mail_text = ?,
        reply_type = ?, template = ?, order_no = ?, order_info = ?, reply_text = ?, result = ?, skip_reason = ?, error = ?, backfill = ?, template_version = ?, processed_at = datetime('now')
      WHERE ticket_id = ?`).bind(tk.createdTime || null, d.customer_name || '', d.customer_email || '', d.subject || '', d.mail_text || '',
        d.reply_type || 'other', d.template || '', d.order_no || '', d.order_info || '', d.reply_text || '', result, d.skip_reason || '', error, backfill ? 1 : 0,
        d.template_version || null, String(tk.id)).run();
    await env.DB.prepare('UPDATE bot_reply_log SET ticket_kind = ?, prev_ticket = ?, priority = ?, history = ?, ai_note = ? WHERE ticket_id = ?')
      .bind(fu ? 'followup' : 'new', fu ? (fu.prev_ticket || null) : null, d.priority || null, d.history || null, d.ai_note || null, String(tk.id)).run();
    if (result === 'sent') {
      const rid = await env.DB.prepare('SELECT id FROM bot_reply_log WHERE ticket_id = ?').bind(String(tk.id)).first();
      if (rid) await mbRememberSend(env, rid.id, d.sendJson, d.thread_count != null ? d.thread_count + 1 : null);
      if (!MB_KEEP_OPEN.includes(d.template)) await mbMarkClosed(env, orgId, tk.id);
    } else if (d.thread_count != null) {
      await env.DB.prepare('UPDATE bot_reply_log SET thread_count = ? WHERE ticket_id = ?').bind(d.thread_count, String(tk.id)).run();
    }
    handled++;
  }
  // Follow-ups: customer wrote again on a ticket the bot answered → see mbFollowUp().
  const byId = {};
  ((list.json && list.json.data) || []).concat((openList.ok && openList.json && openList.json.data) || []).forEach(t => { byId[String(t.id)] = t; });
  handled += await mbFollowUps(env, orgId, s, byId);
  const left = fresh.concat(old).filter(t => !seen.has(String(t.id))).length - handled;
  return { ok: true, mode: s.mode, handled, left: Math.max(0, left), zoho_open: zohoOpen };
}

// ══ FREE AI DRAFTS (25-Nov-2026) — Cloudflare Workers AI, no API key ══════════
// For customer mails the rules can't answer (product questions, complaints, mixed
// issues, warranty / delivery questions …) the free Workers AI writes a DRAFT.
// AI drafts (template AI1) are NEVER sent automatically, in any mode — the team
// reviews, edits if needed, rates and clicks "Send to customer".
// Before drafting, the bot gathers facts so the AI can't invent them:
//   • the customer's other tickets + our earlier replies (by customer email)
//   • the website order (Shopify) when the mail has an order number
//   • the service request (WRN/SRN/DRN/NV) status from our own D1
//   • order / request IDs read from an attached image (vision model)
// The AI's instructions are the editable "AI1" text on the Bot Replies page.
const MB_AI_TEXT_MODELS = ['@cf/meta/llama-3.3-70b-instruct-fp8-fast', '@cf/meta/llama-3.1-8b-instruct'];
const MB_AI_VISION_MODEL = '@cf/meta/llama-4-scout-17b-16e-instruct';
const MB_UPSET_RE = /\b(appal\w*|worst|pathetic|disgust\w*|horrible|terrible|fraud|cheat\w*|scam|useless|done waiting|no response|radio silence|consumer (court|forum)|legal action|complain\w* to|unacceptable|frustrat\w*|angry|irritat\w*|bakwas|dhokha|ghatiya)\b/i;
// Skips the AI never takes over (nothing to answer, or the team owns it).
const MB_AI_NO_DRAFT_RE = /^(System \/ internal sender|Automatic \/ system mail|Empty mail|Team already replied)/i;

// AI drafts are slow, so only a few per run; the rest wait for the next run (not lost).
let mbAiBudget = 2;
class MbAiDefer extends Error {}
async function mbMaybeAi(env, orgId, tk, d, contact, conv) {
  const upset = MB_UPSET_RE.test((d.subject || '') + '\n' + (conv.latestText || ''));
  if (upset) d.priority = 'upset';
  if (!env.AI) return d;
  if (MB_AI_NO_DRAFT_RE.test(d.skip_reason || '')) return d;
  // Rule replies stay — except "send your order ID" to an upset customer (needs a human tone)
  if (d.reply_text && !(d.template === 'AR1' && upset)) return d;
  if (mbAiBudget <= 0) throw new MbAiDefer('AI budget for this run used');
  mbAiBudget--;
  try { return await mbAiDraft(env, orgId, tk, d, contact, conv); }
  catch (e) { console.error('mailbot ai', tk.id, e.message); d.ai_note = 'AI draft failed: ' + String(e.message).slice(0, 160); return d; }
}

// Customer's other tickets (same email, last 90 days) + the last few messages on each.
async function mbCustomerHistory(env, orgId, email, currentId) {
  if (!email) return { numbers: [], text: '' };
  const r = await zdCall(env, 'GET', '/tickets/search', { orgId, query: { email, limit: '20' } });
  const since = Date.now() - 90 * 864e5;
  const others = ((r.json && r.json.data) || []).filter(t => String(t.id) !== String(currentId) && new Date(t.createdTime).getTime() >= since)
    .sort((a, b) => String(b.createdTime).localeCompare(String(a.createdTime))).slice(0, 3);
  const parts = [];
  for (const t of others) {
    const th = await zdCall(env, 'GET', '/tickets/' + t.id + '/threads', { orgId, query: { limit: '20' } });
    const list = ((th.json && th.json.data) || []).slice().sort((x, y) => String(x.createdTime).localeCompare(String(y.createdTime))).slice(-4);
    parts.push('Ticket #' + t.ticketNumber + ' "' + (t.subject || '') + '" (' + String(t.createdTime || '').slice(0, 10) + ', ' + (t.status || '') + '):\n' +
      list.map(x => '  ' + (x.direction === 'out' ? 'US' : 'CUSTOMER') + ': ' + mbHtmlToText(x.summary || '').slice(0, 300)).join('\n'));
  }
  return { numbers: others.map(t => String(t.ticketNumber)), text: parts.join('\n\n').slice(0, 3500) };
}

// Order / request IDs read from attached images (first 2 images, ≤ 3 MB each).
async function mbIdsFromImages(env, attachments) {
  const imgs = (attachments || []).filter(a => /\.(png|jpe?g|webp|gif)$/i.test(a.name || '') && (!a.size || Number(a.size) <= 3 * 1024 * 1024) && a.href).slice(0, 2);
  const found = [];
  for (const a of imgs) {
    const r = await fetch(a.href, { headers: { Authorization: 'Zoho-oauthtoken ' + (await zdToken(env)) } });
    if (!r.ok) continue;
    const buf = new Uint8Array(await r.arrayBuffer());
    let bin = ''; for (let i = 0; i < buf.length; i += 0x8000) bin += String.fromCharCode.apply(null, buf.subarray(i, i + 0x8000));
    const mime = /\.png$/i.test(a.name) ? 'image/png' : /\.webp$/i.test(a.name) ? 'image/webp' : /\.gif$/i.test(a.name) ? 'image/gif' : 'image/jpeg';
    const out = await env.AI.run(MB_AI_VISION_MODEL, {
      messages: [{ role: 'user', content: [
        { type: 'text', text: 'Look at this image. List every order ID, request ID (like WRN-261121-01, SRN-, DRN-, NV-), Amazon order ID (402-1234567-1234567), Flipkart order ID (OD…) and courier tracking/AWB number you can read. Reply with JSON only: {"ids":["…"]}. If none, {"ids":[]}.' },
        { type: 'image_url', image_url: { url: 'data:' + mime + ';base64,' + btoa(bin) } }
      ] }], max_tokens: 300, temperature: 0
    });
    const m = String((out && out.response) || '').match(/\{[\s\S]*\}/);
    try { (JSON.parse(m ? m[0] : '{}').ids || []).forEach(x => { x = String(x).trim(); if (x.length >= 4 && x.length <= 40) found.push(x); }); } catch (e) { /* ignore */ }
  }
  return [...new Set(found)];
}

// Facts the AI may use: website order (only if it belongs to the sender) + request status.
// FACTS the AI may use — always the CURRENT state, checked at draft time (25-Nov-2026):
//   website order (Shopify) + live courier tracking (Delhivery / Ekart) for each shipment
//   service request (WRN/SRN/DRN/NV) + live tracking of its pickup and send-back
// No order no. in the mail → the customer's recent website orders by email.
// No request ID in the mail → the customer's open requests by email / mobile.
async function mbOrderFacts(env, o, match) {
  const facts = [];
  const st = mbOrderState(o);
  facts.push('Website order ' + o.name + ': placed ' + mbDate(o.createdAt) + ', Shopify status: ' +
    ({ open: 'not yet handed to the courier (customer can cancel on the Track Order page)', shipped: 'handed to the courier', delivered: 'delivered' + (st.deliveredAt ? ' on ' + mbDate(st.deliveredAt) : ''), cancelled: 'cancelled' })[st.state] +
    ', ' + (st.isCod ? 'COD' : st.paid ? 'prepaid' : 'payment ' + String(o.displayFinancialStatus || '').toLowerCase()) + ', ' + mbMoney(st.amount) +
    ', items: ' + mbProductName(o.lineItems && o.lineItems.nodes) + (st.refunded > 0 ? ', refunded ' + mbMoney(st.refunded) + ' on ' + mbDate(st.lastRefund) : '') + '.');
  if (match) facts.push('Note for the team: order ' + o.name + ' is on a different email — matched by ' + match + '.');
  const ships = (await env.DB.prepare('SELECT awb, courier, track_stage, attempts, rto_reason FROM shopify_shipments WHERE order_name IN (?, ?)')
    .bind(o.name, String(o.name).replace('#', '')).all().catch(() => ({ results: [] }))).results || [];
  for (const sh of ships.slice(0, 2)) {
    const lt = await mbLiveTrack(env, sh.awb, sh.courier, 'forward').catch(() => null);
    facts.push('Courier tracking checked right now for ' + o.name + ' (' + (sh.courier || 'courier') + ' AWB ' + sh.awb + '): ' + mbTrackLine(lt, sh.track_stage) +
      (sh.attempts ? ', delivery attempts: ' + sh.attempts : '') + (sh.rto_reason ? ', reason given: ' + sh.rto_reason : '') + '.');
  }
  if (!ships.length && st.state === 'shipped') facts.push('No courier tracking found yet for ' + o.name + '.');
  return facts;
}
async function mbRequestFacts(env, row) {
  let leg = '';
  try {
    const { rev, fwd } = await srCaseLegs(env.DB, row.case_id);
    if (rev) {
      const lt = !rev.received_at && rev.waybill && rev.courier !== 'Self-ship' ? await mbLiveTrack(env, rev.waybill, rev.courier, 'reverse').catch(() => null) : null;
      leg = ' Pickup' + (rev.waybill ? ' (' + (rev.courier || 'Delhivery') + ' AWB ' + rev.waybill + ')' : '') + ': ' +
        (rev.received_at ? 'product received at our service centre on ' + mbDate(rev.received_at) : mbTrackLine(lt, rev.track_stage || 'booked')) + '.';
    } else leg = ' No pickup booked yet.';
    if (fwd) {
      const lt = fwd.waybill && !fwd.delivered_at ? await mbLiveTrack(env, fwd.waybill, fwd.courier, 'forward').catch(() => null) : null;
      leg += ' Sent back' + (fwd.waybill ? ' (' + (fwd.courier || 'Delhivery') + ' AWB ' + fwd.waybill + ')' : '') + ': ' +
        (fwd.delivered_at ? 'delivered to the customer on ' + mbDate(fwd.delivered_at) : mbTrackLine(lt, fwd.track_stage || 'booked')) + '.';
    }
  } catch (e) { /* ignore */ }
  return 'Request ' + row.claim_id + ' (' + (row.product || '') + '), raised ' + mbDate(row.created_at) + ', status: ' + (row.status || 'new') + '.' + leg;
}
async function mbFactsFor(env, text, email, name) {
  const facts = [];
  const ids = mbExtractOrders('', text);
  if (ids.web.length >= 1 && shopifyConfigured(env)) {
    for (const num of ids.web.slice(0, 2)) {
      const o = await mbShopifyOrderByNumber(env, num);
      // Same customer? Email first; else the name or a mobile in the mail matches the order
      const sameEmail = o && String(o.email || '').toLowerCase() === email;
      const match = o && !sameEmail ? mbSameCustomer(o, name, text) : '';
      if (o && (sameEmail || match)) facts.push(...await mbOrderFacts(env, o, match));
      else if (o) facts.push('Order #' + num + ' exists but is not on this customer\'s email — do not share its details; ask them to confirm the order number and mobile number.');
      else facts.push('No website order #' + num + ' was found.');
    }
  } else if (!ids.amazon.length && !ids.flipkart.length && email && shopifyConfigured(env)) {
    // No order no. in the mail → their recent website orders (last 60 days)
    const recent = (await mbShopifyOrdersByEmail(env, email).catch(() => [])).filter(o => Date.now() - new Date(o.createdAt).getTime() < 60 * 864e5).slice(0, 2);
    if (recent.length) {
      facts.push('No order number in the mail. This customer\'s recent website orders (same email):');
      for (const o of recent) facts.push(...await mbOrderFacts(env, o, ''));
    }
  }
  if (ids.amazon.length) facts.push('Amazon order ' + ids.amazon[0] + ' — returns/refunds/cancellation go through Amazon; warranty/repair through our service request page.');
  if (ids.flipkart.length) facts.push('Flipkart order ' + ids.flipkart[0] + ' — returns/refunds/cancellation go through Flipkart; warranty/repair through our service request page.');
  const rq = (text.match(/\b(WRN|SRN|DRN|NV)-?\d{6}-?\d{1,3}\b/i) || [])[0];
  if (rq) {
    const id = rq.toUpperCase().replace(/^([A-Z]+)-?(\d{6})-?(\d+)$/, '$1-$2-$3');
    const row = await env.DB.prepare('SELECT claim_id, status, product, case_id, created_at FROM warranty_claims WHERE claim_id = ? OR prev_claim_id = ?').bind(id, id).first().catch(() => null);
    facts.push(row ? await mbRequestFacts(env, row) : 'Request ' + id + ' was not found in our system.');
  } else {
    // No request ID in the mail → this customer's requests by email or a mobile in the mail (last 90 days)
    const mob = ((String(text).match(/(?:\+?91[\s-]?)?[6-9]\d{4}[\s-]?\d{5}/) || [])[0] || '').replace(/\D/g, '').slice(-10);
    const rowsQ = await env.DB.prepare(`SELECT claim_id, status, product, case_id, created_at FROM warranty_claims
      WHERE (LOWER(email) = ? OR (? != '' AND SUBSTR(REPLACE(phone, ' ', ''), -10) = ?)) AND created_at >= datetime('now', '-90 days')
      ORDER BY created_at DESC LIMIT 2`).bind(email || '-', mob, mob).all().catch(() => ({ results: [] }));
    const rows = rowsQ.results || [];
    if (rows.length) {
      facts.push('No request ID in the mail. This customer\'s service / warranty requests (matched by email or mobile):');
      for (const row of rows) facts.push(await mbRequestFacts(env, row));
    }
  }
  return facts;
}

// Does an order on another email belong to this customer? → 'name' / 'mobile' / ''
function mbSameCustomer(o, name, text) {
  const a = o.shippingAddress || {};
  const digits = s => String(s || '').replace(/\D/g, '').slice(-10);
  const phones = [digits(a.phone), digits(o.phone)].filter(p => p.length === 10);
  const inMail = (String(text || '').match(/(?:\+?91[\s-]?)?[6-9]\d{4}[\s-]?\d{5}/g) || []).map(digits);
  if (phones.some(p => inMail.includes(p))) return 'mobile';
  const words = s => String(s || '').toLowerCase().replace(/[^a-z ]+/g, ' ').split(/\s+/).filter(w => w.length > 2);
  const mine = words(name), theirs = words(a.name);
  if (mine.length && theirs.length && mine[0] === theirs[0] && (mine.length < 2 || theirs.length < 2 || mine.some(w => w !== mine[0] && theirs.includes(w)))) return 'name';
  return '';
}
// One AWB, tracked live right now → { stage, status, last: {t, s, l} } or null
async function mbLiveTrack(env, awb, courier, direction) {
  if (!awb) return null;
  if (/ekart/i.test(courier || '')) {
    const r = await fetch(ekartBase(env) + '/api/v1/track/' + encodeURIComponent(awb));
    const j = await r.json();
    if (!j || !j.track) return null;
    const d = deriveEkartStage(j.track, direction);
    const list = (j.track.details || []).map(x => ({ t: Number(x.ctime) || 0, s: String(x.desc || x.status || ''), l: String(x.location || '') })).sort((a, b) => b.t - a.t);
    return { stage: d.stage, status: d.rawStatus, last: list[0] || null };
  }
  if (!env.DELHIVERY_API_TOKEN) return null;
  const base = env.DELHIVERY_BASE_URL || 'https://track.delhivery.com';
  const r = await fetch(base + '/api/v1/packages/json/?waybill=' + encodeURIComponent(awb), { headers: { 'Authorization': 'Token ' + env.DELHIVERY_API_TOKEN } });
  const j = await r.json();
  const sh = ((j && j.ShipmentData) || [])[0]; const s = sh && sh.Shipment;
  if (!s) return null;
  const d = deriveDelhiveryStage(s, direction);
  const list = (s.Scans || []).map(x => x.ScanDetail || x).map(x => {
    const iso = istToIso(x.ScanDateTime || x.StatusDateTime);
    return { t: iso ? Date.parse(iso) : 0, s: String(x.Instructions || x.Scan || x.Status || ''), l: String(x.ScannedLocation || x.StatusLocation || '') };
  }).sort((a, b) => b.t - a.t);
  return { stage: d.stage, status: d.rawStatus, last: list[0] || null };
}
function mbTrackLine(lt, fallbackStage) {
  if (!lt) return (fallbackStage || 'status not available') + ' (last saved status)';
  const l = lt.last;
  return lt.stage + (l && l.t ? ' — last update "' + l.s + '"' + (l.l ? ' at ' + l.l : '') + ' on ' +
    new Date(l.t).toLocaleString('en-IN', { timeZone: 'Asia/Kolkata', day: 'numeric', month: 'short', year: 'numeric', hour: 'numeric', minute: '2-digit' }) : '');
}

async function mbAiDraft(env, orgId, tk, d, contact, conv, guide) {
  const notes = [];
  let text = (conv.latestText || '') + (conv.olderText ? '\n' + conv.olderText : '');
  // IDs from attached images (only when the text has none)
  if (!mbHasReference(d.subject || '', text) && (conv.attachments || []).length) {
    const ids = await mbIdsFromImages(env, conv.attachments).catch(() => []);
    if (ids.length) { text += '\n[IDs read from the attached image: ' + ids.join(', ') + ']'; notes.push('Read from attached image: ' + ids.join(', ')); }
  }
  const hist = await mbCustomerHistory(env, orgId, d.customer_email, tk.id).catch(() => ({ numbers: [], text: '' }));
  if (hist.numbers.length) d.history = hist.numbers.join(',');
  const facts = await mbFactsFor(env, text + '\n' + (d.subject || ''), d.customer_email, [contact.firstName, contact.lastName].filter(Boolean).join(' ') || d.customer_name).catch(() => []);
  const T = await mbTemplates(env);
  const lessons = await mbLessonsFor(env, (d.subject || '') + '\n' + (conv.latestText || '')).catch(() => []);
  if (lessons.length) notes.push('Used ' + lessons.length + ' team lesson' + (lessons.length > 1 ? 's' : ''));
  const prompt = [
    'You are drafting an email reply for TOMAHAWK Tools customer care (an Indian power-tools brand). A team member will review it before it is sent.',
    '', 'INSTRUCTIONS:', T.AI1.body, '',
    guide ? 'OUR TEAM\'S NOTE FOR THIS REPLY (most important — it tells you what happened and what to answer; follow it exactly, it overrides the other instructions and facts):\n' + guide + '\n' : '',
    lessons.length ? 'LESSONS FROM OUR TEAM (similar past mails — follow how and why the team replied):\n' + lessons.map((l, i) =>
      (i + 1) + '. Customer wrote: ' + String(l.mail_text || '').slice(0, 400).replace(/\s+/g, ' ') + '\n   Team replied: ' + String(l.reply_text || '').slice(0, 600).replace(/\s+/g, ' ') +
      '\n   Why: ' + l.reason).join('\n') + '\n' : '',
    'FORMAT: no greeting line and no sign-off (they are added automatically). Plain text, short paragraphs separated by a blank line, no markdown.',
    'Answer in EXACTLY this format, nothing else:\nUPSET: yes or no\nTEAM: one line on what our team must check (or "none")\nDRAFT:\n<the reply text>',
    'STATUS RULE: courier tracking and request status in the FACTS were checked right now. If they differ from what the customer says or from the Shopify status, trust the live tracking and tell the customer the current status plainly (e.g. "As per the courier, your order was delivered on 24 Nov at 3:10 pm").',
    '', 'FACTS (the only facts you may use):', facts.length ? facts.map(f => '- ' + f).join('\n') : '- No order or request facts found.',
    '', 'EARLIER TICKETS FROM THIS CUSTOMER:', hist.text || 'None.',
    '', 'SUBJECT: ' + (d.subject || ''), '', 'CUSTOMER\'S LATEST MAIL:', (conv.latestText || '').slice(0, 2500),
    conv.olderText ? '\nEARLIER MAILS ON THIS TICKET:\n' + conv.olderText.slice(0, 1500) : ''
  ].join('\n');
  let raw = '', lastErr = '';
  for (const model of MB_AI_TEXT_MODELS) {
    try {
      const out = await env.AI.run(model, { messages: [{ role: 'user', content: prompt }], max_tokens: 700, temperature: 0.2 });
      raw = String((out && out.response) || '').trim();
      if (raw) break;
    } catch (e) { lastErr = e.message; }
  }
  if (!raw) throw new Error(lastErr || 'empty AI answer');
  // Parse "UPSET: … / TEAM: … / DRAFT: …" (falls back to JSON or the whole answer)
  let j = null;
  const mU = raw.match(/UPSET:\s*(yes|no|true|false)/i), mT = raw.match(/TEAM:\s*(.+)/i), mD = raw.match(/DRAFT:\s*([\s\S]+)$/i);
  if (mD) j = { upset: mU ? /yes|true/i.test(mU[1]) : false, needs_team: mT && !/^none\b/i.test(mT[1].trim()) ? mT[1].trim() : '', draft: mD[1] };
  else { try { const m = raw.match(/\{[\s\S]*\}/); j = m ? JSON.parse(m[0]) : null; } catch (e) { j = null; } }
  if (!j) {   // JSON with an unquoted draft, e.g. {"upset": true, "draft": We apologise …}
    const md = raw.match(/"draft"\s*:\s*"?([\s\S]*?)"?\s*(,\s*"needs_team"[\s\S]*)?\}?\s*$/i);
    j = { upset: /"upset"\s*:\s*true/i.test(raw), draft: md ? md[1] : raw.replace(/^\{|\}$/g, '') };
  }
  let draft = String(j.draft || '').replace(/\\n/g, '\n').trim()
    .replace(/^(hi|hello|dear)\b[^\n]*\n+/i, '').replace(/\n+(thanks|regards|thank you|warm regards|best regards)[\s\S]*$/i, '').trim();
  if (!draft) throw new Error('AI gave no draft');
  if (j.upset === true) d.priority = 'upset';
  if (j.needs_team) notes.push('Check: ' + String(j.needs_team).slice(0, 200));
  // Flag promises the AI isn't allowed to make on its own
  if (/\b(we (will|shall) (refund|replace|send you a new)|full refund|refund (has been|will be) (initiated|processed)|replacement (will be|has been) (sent|dispatched))\b/i.test(draft))
    notes.push('⚠ Draft mentions a refund / replacement — confirm before sending');
  const paras = ['Hi' + (mbFirstName(contact.firstName || d.customer_name) ? ' ' + mbFirstName(contact.firstName || d.customer_name) : '') + ','].concat(
    draft.split(/\n\s*\n/).map(x => x.trim()).filter(Boolean), ['Thanks & Regards,']);
  return Object.assign(d, { template: 'AI1', template_version: T.AI1.version, reply_type: 'ai_draft', reply_text: paras.join('\n\n'),
    reply_html: mbParasToHtml(paras), order_info: d.order_info || (facts[0] || ''), skip_reason: '', ai_note: notes.join(' · ') });
}

// ── Follow-up TICKETS (25-Nov-2026) ─────────────────────────────
// A NEW Zoho ticket that continues an earlier conversation: the customer replied to
// one of our mails (subject "Re:" / "Fwd:"). For these the bot only DRAFTS — never sends on its own
// (even in Live); the team reviews and uses "Send to customer". Training phase.
async function mbDetectFollowUpTicket(env, orgId, tk, email) {
  // 25-Nov-2026: only a REPLY to one of our mails counts (the reply history is on the
  // ticket). A customer simply having other tickets with us does not make it a follow-up.
  const isReply = /^\s*(re|fwd?|fw)\s*:/i.test(String(tk.subject || ''));
  return isReply ? { prev_ticket: '', why: 'reply subject' } : null;
}

// ── Follow-ups (25-Nov-2026) ─────────────────────────────────────
// A ticket the bot replied to gets new threads (Zoho's threadCount went up):
//  - a team member wrote            → followup 'team_replied', the bot stays out
//  - customer answered AR1          → decide again on that answer (max 2 bot replies
//                                      per ticket; still no order ID → team)
//  - customer replied to any other  → followup 'customer_replied', left for the team
// Each follow-up is its own log row "<ticket id>:2" (zoho_id = the ticket), so it
// can be rated and sent like any other reply.
const MB_MAX_BOT_REPLIES = 2;
async function mbFollowUps(env, orgId, s, byId) {
  const rows = (await env.DB.prepare(`SELECT * FROM bot_reply_log WHERE result = 'sent' AND zoho_id IS NULL
      AND COALESCE(followup, '') = '' AND processed_at > datetime('now', '-30 days') ORDER BY id DESC LIMIT 60`).all()).results || [];
  let n = 0;
  for (const row of rows) {
    const tk = byId[row.ticket_id];
    if (!tk || tk.threadCount == null) continue;
    const tc = Number(tk.threadCount);
    if (row.thread_count == null) {   // first look after a manual send: just set the baseline
      await env.DB.prepare('UPDATE bot_reply_log SET thread_count = ? WHERE id = ?').bind(tc, row.id).run();
      continue;
    }
    if (tc <= row.thread_count) continue;
    try { await mbFollowUp(env, orgId, s, row, tk); }
    catch (e) {
      if (e instanceof MbAiDefer) { await env.DB.prepare('UPDATE bot_reply_log SET thread_count = ? WHERE id = ?').bind(row.thread_count, row.id).run(); break; }
      console.error('mailbot followup', row.ticket_id, e.message);
    }
    if (++n >= 4) break;
  }
  return n;
}
async function mbFollowUp(env, orgId, s, row, tk) {
  const conv = await mbConversation(env, orgId, row.ticket_id);
  let botIds = []; try { botIds = JSON.parse(row.bot_thread_ids || '[]'); } catch (e) { botIds = []; }
  await env.DB.prepare('UPDATE bot_reply_log SET thread_count = ? WHERE id = ?').bind(conv.count, row.id).run();
  const sentMs = row.sent_at ? new Date(String(row.sent_at).replace(' ', 'T') + 'Z').getTime() : new Date(String(row.processed_at).replace(' ', 'T') + 'Z').getTime();
  const team = mbTeamReplies(conv, botIds, row.sent_at || row.processed_at).filter(o => new Date(o.createdTime).getTime() > sentMs - 60000);
  if (team.length) {
    await env.DB.prepare("UPDATE bot_reply_log SET followup = 'team_replied' WHERE id = ?").bind(row.id).run();
    return;
  }
  const newIns = conv.ins.filter(x => new Date(x.createdTime).getTime() > sentMs);
  if (!newIns.length) return;
  const childId = row.ticket_id + ':2';
  const exists = await env.DB.prepare('SELECT id FROM bot_reply_log WHERE ticket_id = ?').bind(childId).first();
  if (exists) { await env.DB.prepare("UPDATE bot_reply_log SET followup = 'customer_replied' WHERE id = ?").bind(row.id).run(); return; }
  const contact = tk.contact || {};
  const base = {
    ticket_id: childId, ticket_number: row.ticket_number, ticket_created: newIns[newIns.length - 1].createdTime, customer_name: row.customer_name,
    customer_email: row.customer_email, subject: row.subject, mail_text: conv.latestText, reply_type: 'followup', template: '', order_no: '', order_info: '',
    reply_text: '', skip_reason: '', thread_count: conv.count
  };
  let d = base, result = 'skipped', status = 'customer_replied';
  if (row.template === 'AR1' && (row.bot_replies || 1) < MB_MAX_BOT_REPLIES) {
    // Customer answered "send us your order ID" → decide again on their answer
    d = await mbClassify(env, Object.assign({}, base, { reply_type: 'other' }), contact, conv.latestText, conv.olderText);
    if (d.template !== 'AR1' && !d.reply_text) d = await mbMaybeAi(env, orgId, tk, d, contact, conv);
    if (d.template === 'AR1' || !d.reply_text) {
      d.reply_text = ''; d.template = '';
      d.skip_reason = 'Customer replied to "send your order ID"' + (d.skip_reason ? ' — ' + d.skip_reason : '') + ' — left for the team';
    } else status = 'bot_answered';
  } else {
    // Any other follow-up: the free AI drafts an answer for the team (never sent automatically)
    d = await mbMaybeAi(env, orgId, tk, Object.assign({}, base, { reply_type: 'followup', skip_reason: 'Customer replied after the bot' }), contact, conv);
    if (!d.reply_text) d.skip_reason = 'Customer replied after the bot' + (row.template ? ' (' + row.template + ')' : '') + ' — left for the team';
  }
  if (d.reply_text) {
    const send = d.template !== 'AI1' && (s.mode === 'live' || (s.mode === 'test' && s.test_emails.map(x => String(x).toLowerCase()).includes(row.customer_email)));
    result = send ? 'sent' : 'dry_run';
    if (send) d.sendJson = await mbSendReply(env, orgId, row.ticket_id, row.customer_email, mbComposeHtml(d.reply_text, s));
  }
  await env.DB.prepare(`INSERT OR IGNORE INTO bot_reply_log (ticket_id, zoho_id, ticket_number, ticket_created, customer_name, customer_email, subject, mail_text,
      reply_type, template, order_no, order_info, reply_text, result, skip_reason, error, backfill, template_version)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'followup', ?, ?, ?, ?, ?, ?, '', 0, ?)`).bind(childId, row.ticket_id, row.ticket_number, d.ticket_created || null,
      row.customer_name || '', row.customer_email || '', row.subject || '', conv.latestText || '', d.template || '', d.order_no || '', d.order_info || '',
      d.reply_text || '', result, d.skip_reason || '', d.template_version || null).run();
  await env.DB.prepare('UPDATE bot_reply_log SET priority = ?, history = ?, ai_note = ? WHERE ticket_id = ?').bind(d.priority || null, d.history || null, d.ai_note || null, childId).run();
  await env.DB.prepare('UPDATE bot_reply_log SET followup = ? WHERE id = ?').bind(result === 'sent' || status === 'bot_answered' ? 'bot_answered' : 'customer_replied', row.id).run();
  if (result === 'sent') {
    const c = await env.DB.prepare('SELECT id FROM bot_reply_log WHERE ticket_id = ?').bind(childId).first();
    if (c) await mbRememberSend(env, c.id, d.sendJson, conv.count + 1);
    if (!MB_KEEP_OPEN.includes(d.template)) await mbMarkClosed(env, orgId, row.ticket_id);
  }
}

// "Test a ticket" on the Bot Replies page: shows what the bot would reply. Never sends, never logs.
async function mbTestTicket(env, ticketNumber) {
  const num = String(ticketNumber || '').replace(/\D/g, '');
  if (!num) return { ok: false, error: 'Enter a ticket number, e.g. 10823' };
  const orgId = await mbOrgId(env);
  mbAiBudget = Math.max(mbAiBudget, 1);   // a test / preview always gets its AI draft
  const r = await zdCall(env, 'GET', '/tickets/search', { orgId, query: { ticketNumber: num, limit: '1' } });
  const tk = ((r.json && r.json.data) || [])[0];
  if (!tk) return { ok: false, error: 'Ticket #' + num + ' not found (Zoho ' + r.status + ')' };
  if (!tk.contact && tk.contactId) {
    const c = await zdCall(env, 'GET', '/contacts/' + tk.contactId, { orgId });
    if (c.ok) tk.contact = c.json;
  }
  const d = await mbDecide(env, orgId, tk);
  delete d.reply_html;
  // Already in the log? Say so, so the page can show its state (and not offer a second send).
  await ensureMailBotTable(env.DB);
  const logged = await env.DB.prepare('SELECT id, result, sent_by, sent_at FROM bot_reply_log WHERE ticket_id = ?').bind(String(tk.id)).first();
  if (logged) Object.assign(d, { log_id: logged.id, logged_result: logged.result, sent_by: logged.sent_by, sent_at: logged.sent_at });
  return { ok: true, test: d };
}

// ── Reply texts page data: current text, each version's ratings, Average/Bad notes ──
async function mbTemplateOverview(env) {
  await ensureMailBotTable(env.DB);
  const T = await mbTemplates(env);
  const hist = (await env.DB.prepare('SELECT template, version, body, source, created_by, created_at FROM bot_reply_templates ORDER BY template, version DESC').all()).results || [];
  const stats = (await env.DB.prepare(`SELECT template, COALESCE(template_version, 1) AS version, COUNT(*) AS replies,
      SUM(rating = 'good') AS good, SUM(rating = 'average') AS average, SUM(rating = 'bad') AS bad
    FROM bot_reply_log WHERE template != '' AND result IN ('sent', 'dry_run') GROUP BY template, COALESCE(template_version, 1)`).all()).results || [];
  const notes = (await env.DB.prepare(`SELECT template, COALESCE(template_version, 1) AS version, rating, rating_note, ticket_number, rated_by, rated_at
    FROM bot_reply_log WHERE rating IN ('average', 'bad') AND COALESCE(rating_note, '') != '' ORDER BY rated_at DESC LIMIT 200`).all()).results || [];
  const list = Object.keys(MB_DEFAULT_TEXTS).map(code => ({
    code, version: T[code].version, body: T[code].body, fill_ins: MB_FILL_INS[code], required: MB_REQUIRED_FILL_INS[code],
    history: hist.filter(h => h.template === code),
    stats: stats.filter(x => x.template === code),
    notes: notes.filter(x => x.template === code)
  }));
  return { ok: true, templates: list };
}
async function mbSaveTemplate(env, code, body, source, who) {
  const problem = mbCheckTemplate(code, body);
  if (problem) return { ok: false, error: problem };
  const T = await mbTemplates(env);
  if (String(body).trim() === String(T[code].body).trim()) return { ok: false, error: 'No change from the current text.' };
  const version = T[code].version + 1;
  await env.DB.batch([
    env.DB.prepare('UPDATE bot_reply_templates SET active = 0 WHERE template = ?').bind(code),
    env.DB.prepare('INSERT INTO bot_reply_templates (template, version, body, source, created_by, active) VALUES (?, ?, ?, ?, ?, 1)')
      .bind(code, version, String(body).trim(), source === 'ai' ? 'ai' : 'edit', who)
  ]);
  return { ok: true, template: code, version };
}
// "Suggest a better reply": Workers AI rewrites the reply text from the team's
// Average / Bad notes. Only a suggestion — an admin must click "Use this" to save it.
async function mbSuggestTemplate(env, code) {
  if (!MB_DEFAULT_TEXTS[code]) return { ok: false, error: 'Unknown reply type' };
  if (!env.AI) return { ok: false, error: 'Workers AI not available on this Worker' };
  const T = await mbTemplates(env);
  const notes = (await env.DB.prepare(`SELECT rating, rating_note FROM bot_reply_log WHERE template = ? AND rating IN ('average', 'bad')
    AND COALESCE(rating_note, '') != '' ORDER BY rated_at DESC LIMIT 20`).bind(code).all()).results || [];
  if (!notes.length) return { ok: false, error: 'No Average / Bad notes for ' + code + ' yet — rate a few replies first.' };
  const fills = MB_FILL_INS[code];
  const prompt = [
    'You improve one customer-care email reply for TOMAHAWK Tools, an Indian power-tools brand.',
    'Rewrite the REPLY TEXT below so it fixes the TEAM NOTES. Keep it short, polite, clear Indian English.',
    'Rules:',
    '- Keep every {fill_in} exactly as written; only these fill-ins exist: ' + (fills.map(f => '{' + f + '}').join(', ') || 'none') + '. Never invent new ones.',
    '- Must keep: ' + (MB_REQUIRED_FILL_INS[code].map(f => '{' + f + '}').join(', ') || 'nothing special') + '.',
    '- No greeting and no sign-off (they are added automatically).',
    '- Do not promise anything not in the text: no refunds, returns, replacements, dates or discounts that are not already there.',
    '- Use a blank line between paragraphs. Plain text only, no markdown.',
    '', 'REPLY TEXT:', T[code].body, '', 'TEAM NOTES:',
    ...notes.map(n => '- (' + n.rating + ') ' + n.rating_note),
    '', 'Answer with the new reply text only.'
  ].join('\n');
  const out = await env.AI.run('@cf/meta/llama-3.1-8b-instruct', { messages: [{ role: 'user', content: prompt }], max_tokens: 700, temperature: 0.3 });
  let text = String((out && out.response) || '').trim()
    .replace(/^```[a-z]*\s*|```$/g, '').replace(/^(here is|here's)[^\n]*\n+/i, '').trim();
  // Strip a greeting / sign-off the model added anyway
  text = text.replace(/^(hi|hello|dear)\b[^\n]*\n+/i, '').replace(/\n+(thanks|regards|thank you|warm regards)[\s\S]*$/i, '').trim();
  const problem = mbCheckTemplate(code, text);
  return { ok: true, template: code, current: T[code].body, suggestion: text, problem, notes_used: notes.length };
}

// "Send to customer" on the Bot Replies page (25-Nov-2026): sends a reply the bot
// only logged (dry run / old open ticket), or a "Test a ticket" result, through Zoho
// on the same ticket. Works in every mode. Never sends the same ticket twice.
async function mbManualSend(env, user, b) {
  await ensureMailBotTable(env.DB);
  const s = await mbGetSettings(env);
  const orgId = await mbOrgId(env);
  const who = (user && user.username) || 'admin';
  let row = null;
  if (b && b.id) row = await env.DB.prepare('SELECT * FROM bot_reply_log WHERE id = ?').bind(parseInt(b.id, 10) || 0).first();
  else if (b && b.ticket) {
    // From "Test a ticket": work the reply out again now (fresh order state), then log it.
    const t = await mbTestTicket(env, b.ticket);
    if (!t.ok) return t;
    const d = t.test;
    if (d.log_id) row = await env.DB.prepare('SELECT * FROM bot_reply_log WHERE id = ?').bind(d.log_id).first();
    else {
      if (!d.reply_text) return { ok: false, error: 'The bot has no reply for this ticket — ' + (d.skip_reason || 'left for the team') };
      await env.DB.prepare(`INSERT OR IGNORE INTO bot_reply_log (ticket_id, ticket_number, ticket_created, customer_name, customer_email, subject, mail_text,
          reply_type, template, order_no, order_info, reply_text, result, skip_reason, error, backfill, template_version)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'dry_run', '', '', 0, ?)`).bind(d.ticket_id, d.ticket_number, d.ticket_created || null, d.customer_name || '',
          d.customer_email || '', d.subject || '', d.mail_text || '', d.reply_type || 'cancellation', d.template || '', d.order_no || '', d.order_info || '', d.reply_text,
          d.template_version || null).run();
      await env.DB.prepare('UPDATE bot_reply_log SET priority = ?, history = ?, ai_note = ? WHERE ticket_id = ?').bind(d.priority || null, d.history || null, d.ai_note || null, d.ticket_id).run();
      row = await env.DB.prepare('SELECT * FROM bot_reply_log WHERE ticket_id = ?').bind(d.ticket_id).first();
    }
  }
  if (!row) return { ok: false, error: 'Reply not found' };
  // Team edited the reply on the page (25-Nov-2026) — send their text, and keep it on the log
  const edited = b && typeof b.reply_text === 'string' ? b.reply_text.trim().slice(0, 5000) : '';
  if (edited && row.result !== 'sent' && edited !== row.reply_text) {
    await env.DB.prepare('UPDATE bot_reply_log SET reply_text = ? WHERE id = ?').bind(edited, row.id).run();
    row.reply_text = edited;
  }
  if (row.result === 'sent') return { ok: false, error: 'Already sent' + (row.sent_by ? ' by ' + row.sent_by : '') + '.' };
  if (!row.reply_text || !row.customer_email) return { ok: false, error: 'No reply to send for this ticket.' };
  // Claim it first — a double click can never send twice.
  const claim = await env.DB.prepare("UPDATE bot_reply_log SET result = 'sending' WHERE id = ? AND result IN ('dry_run', 'error')").bind(row.id).run();
  if (!claim.meta || !claim.meta.changes) return { ok: false, error: 'This reply is already being sent.' };
  try {
    row.sendJson = await mbSendReply(env, orgId, row.zoho_id || row.ticket_id, row.customer_email, mbComposeHtml(row.reply_text, s));
  } catch (e) {
    await env.DB.prepare('UPDATE bot_reply_log SET result = ?, error = ? WHERE id = ?').bind(row.result, String(e.message || e).slice(0, 500), row.id).run();
    return { ok: false, error: e.message };
  }
  await env.DB.prepare(`UPDATE bot_reply_log SET result = 'sent', error = '', sent_by = ?, sent_at = datetime('now') WHERE id = ?`).bind(who, row.id).run();
  await mbRememberSend(env, row.id, row.sendJson, null);   // thread count re-read on the next run
  if (row.zoho_id) await env.DB.prepare("UPDATE bot_reply_log SET followup = 'bot_answered' WHERE ticket_id = ?").bind(row.zoho_id).run();
  // Team clicked Send → close the Zoho ticket (AI drafts too). Only "send your order ID" (AR1) stays open. (25-Nov-2026)
  const closed = row.template === 'AR1' ? null : await mbMarkClosed(env, orgId, row.zoho_id || row.ticket_id);
  const done = await env.DB.prepare('SELECT id, result, sent_by, sent_at, closed_at FROM bot_reply_log WHERE id = ?').bind(row.id).first();
  return { ok: true, row: done, closed };
}

// Every OPEN email ticket in Zoho Desk (= Zoho's "Email Cases" view), newest first,
// with what the bot did on each (latest bot_reply_log row) — or null if not checked yet.
// ── Team lessons (25-Nov-2026): a reply the team wrote/edited + WHY. The AI gets the
// most similar ones (shared words) as examples, so next time it drafts the same way.
async function mbEnsureLessons(db) {
  await db.prepare(`CREATE TABLE IF NOT EXISTS bot_lessons (id INTEGER PRIMARY KEY AUTOINCREMENT, log_id INTEGER, ticket_number TEXT,
    subject TEXT, mail_text TEXT, reply_text TEXT, reason TEXT NOT NULL, by_user TEXT, created_at TEXT DEFAULT (datetime('now')))`).run();
}
const MB_STOP = new Set('the and for you your our with this that have has was were are not but from they them will would could please kindly order sir madam dear thanks thank regards hello also just what when where which there here been into about more some than then only very can any all'.split(' '));
function mbWords(t) {
  return new Set(String(t || '').toLowerCase().replace(/[^a-z0-9 ]+/g, ' ').split(/\s+/).filter(w => w.length > 3 && !MB_STOP.has(w) && !/^\d+$/.test(w)));
}
async function mbLessonsFor(env, text) {
  await mbEnsureLessons(env.DB);
  const all = (await env.DB.prepare('SELECT * FROM bot_lessons ORDER BY id DESC LIMIT 300').all()).results || [];
  const w = mbWords(text);
  return all.map(l => {
    const lw = mbWords((l.subject || '') + ' ' + (l.mail_text || '') + ' ' + (l.reason || ''));
    let n = 0; lw.forEach(x => { if (w.has(x)) n++; });
    return { l, n };
  }).filter(x => x.n >= 2).sort((a, b) => b.n - a.n).slice(0, 5).map(x => x.l);
}
async function mbLearn(env, user, b) {
  await mbEnsureLessons(env.DB);
  const reason = String(b.reason || '').trim(), reply = String(b.reply_text || '').trim();
  if (reason.length < 20) return { ok: false, error: 'Write the reason in at least 20 characters.' };
  if (!reply) return { ok: false, error: 'Reply is empty.' };
  const row = await env.DB.prepare('SELECT id, ticket_number, subject, mail_text FROM bot_reply_log WHERE id = ?').bind(parseInt(b.id, 10) || 0).first();
  if (!row) return { ok: false, error: 'Reply not found' };
  const r = await env.DB.prepare(`INSERT INTO bot_lessons (log_id, ticket_number, subject, mail_text, reply_text, reason, by_user) VALUES (?, ?, ?, ?, ?, ?, ?) RETURNING *`)
    .bind(row.id, row.ticket_number || '', row.subject || '', String(row.mail_text || '').slice(0, 3000), reply.slice(0, 5000), reason.slice(0, 1000),
      (user && user.username) || 'admin').first();
  return { ok: true, lesson: r };
}
// ↻ Redraft (25-Nov-2026): work the reply out again NOW — fresh order + live courier
// tracking + request status + team lessons — and replace the unsent draft on the log.
async function mbRedraft(env, b) {
  await ensureMailBotTable(env.DB);
  const row = await env.DB.prepare('SELECT * FROM bot_reply_log WHERE id = ?').bind(parseInt(b.id, 10) || 0).first();
  if (!row) return { ok: false, error: 'Reply not found' };
  if (['sent', 'sending'].includes(row.result)) return { ok: false, error: 'Already sent — nothing to redraft.' };
  const orgId = await mbOrgId(env);
  const t = await zdCall(env, 'GET', '/tickets/' + (row.zoho_id || row.ticket_id), { orgId, query: { include: 'contacts' } });
  if (!t.ok) return { ok: false, error: 'Zoho ticket ' + t.status };
  const tk = t.json;
  if (!tk.contact && tk.contactId) { const c = await zdCall(env, 'GET', '/contacts/' + tk.contactId, { orgId }); if (c.ok) tk.contact = c.json; }
  mbAiBudget = 3;
  const guide = String(b.guide || '').trim().slice(0, 1500);
  let d;
  if (guide) {
    // "Tell the bot" (25-Nov-2026): the team says what happened + what to answer → AI writes
    // the draft from that, even on tickets the bot skipped or the team already replied to.
    const contact = tk.contact || {};
    const conv = await mbConversation(env, orgId, tk.id);
    d = { ticket_id: String(tk.id), ticket_number: String(tk.ticketNumber || ''), customer_name: [contact.firstName, contact.lastName].filter(Boolean).join(' ') || row.customer_name || '',
      customer_email: String(tk.email || contact.email || row.customer_email || '').trim().toLowerCase(), subject: String(tk.subject || '').slice(0, 300),
      mail_text: row.mail_text, reply_type: 'other', template: '', order_no: '', order_info: '', reply_text: '', skip_reason: '' };
    if (!env.AI) return { ok: false, error: 'AI not available' };
    d = await mbAiDraft(env, orgId, tk, d, contact, conv, guide);
    d.ai_note = ('Team note: ' + guide.slice(0, 200) + (d.ai_note ? ' · ' + d.ai_note : '')).slice(0, 500);
  } else d = await mbDecide(env, orgId, tk);
  if (!d.reply_text) return { ok: false, error: 'The bot has no reply for this ticket — ' + (d.skip_reason || d.ai_note || 'left for the team') };
  await env.DB.prepare(`UPDATE bot_reply_log SET reply_text = ?, template = ?, template_version = ?, reply_type = ?, order_no = ?, order_info = ?,
      ai_note = ?, priority = ?, history = ?, skip_reason = '', error = '', processed_at = datetime('now'), result = CASE WHEN result IN ('error', 'skipped') THEN 'dry_run' ELSE result END
    WHERE id = ?`).bind(d.reply_text, d.template || '', d.template_version || null, d.reply_type || '', d.order_no || '', d.order_info || '',
      d.ai_note || null, d.priority || null, d.history || null, row.id).run();
  return { ok: true, row: await env.DB.prepare('SELECT * FROM bot_reply_log WHERE id = ?').bind(row.id).first() };
}

// Refine a reply the team typed: same meaning and facts, simple polite English.
async function mbRefine(env, b) {
  if (!env.AI) return { ok: false, error: 'AI not available' };
  const text = String(b.text || '').trim();
  if (!text) return { ok: false, error: 'Type a reply first.' };
  const prompt = ['You polish a customer-care email reply written by a team member of TOMAHAWK Tools (Indian power-tools brand).',
    'Rules: keep the SAME meaning, facts, numbers, links and promises — add nothing new, remove nothing important. Fix grammar and spelling.',
    'Easy, simple, polite Indian English that reads like a real person, not a template. Keep it short. Keep the first line (e.g. "Hi Name,") and the last line (e.g. "Thanks & Regards,") exactly as they are.',
    'Plain text, short paragraphs separated by a blank line, no markdown. Answer with ONLY the polished reply.',
    '', 'CUSTOMER MAIL (for context):', String(b.mail || '').slice(0, 2000), '', 'REPLY TO POLISH:', text.slice(0, 4000)].join('\n');
  let out = '', lastErr = '';
  for (const model of MB_AI_TEXT_MODELS) {
    try { const r = await env.AI.run(model, { messages: [{ role: 'user', content: prompt }], max_tokens: 800, temperature: 0.2 }); out = String((r && r.response) || '').trim(); if (out) break; }
    catch (e) { lastErr = e.message; }
  }
  if (!out) return { ok: false, error: lastErr || 'AI gave no answer' };
  return { ok: true, text: out.replace(/^(here is|here's)[^\n]*:\s*\n+/i, '').trim() };
}

async function mbThread(env, ticketId) {
  if (!/^\d+$/.test(ticketId)) return { ok: false, error: 'Bad ticket id' };
  const orgId = await mbOrgId(env);
  const th = await zdCall(env, 'GET', '/tickets/' + ticketId + '/threads', { orgId, query: { limit: '50' } });
  if (!th.ok) return { ok: false, error: 'Zoho threads ' + th.status };
  const list = ((th.json && th.json.data) || []).slice().sort((x, y) => String(x.createdTime).localeCompare(String(y.createdTime))).slice(-20);
  const out = [];
  for (let i = 0; i < list.length; i += 5) {
    await Promise.all(list.slice(i, i + 5).map(async (t, k) => {
      let text = '';
      try { const one = await zdCall(env, 'GET', '/tickets/' + ticketId + '/threads/' + t.id, { orgId }); text = mbStripQuoted(mbHtmlToText((one.json && (one.json.content || one.json.summary)) || '')); }
      catch (e) { /* fall back to the summary */ }
      out[i + k] = { dir: t.direction, from: (t.author && (t.author.name || t.author.email)) || t.fromEmailAddress || '', at: t.createdTime,
        channel: t.channel || '', text: (text || mbHtmlToText(t.summary || '')).slice(0, 4000) };
    }));
  }
  return { ok: true, threads: out.filter(Boolean) };
}

async function mbZohoOpen(env) {
  await ensureMailBotTable(env.DB);
  if (!env.ZOHO_DESK_REFRESH_TOKEN) return { ok: false, error: 'ZOHO_DESK_REFRESH_TOKEN secret missing' };
  const orgId = await mbOrgId(env);
  const res = await zdCall(env, 'GET', '/tickets', { orgId, query: { from: '0', limit: '100', status: 'Open', sortBy: '-createdTime', include: 'contacts' } });
  if (!res.ok) return { ok: false, error: 'Zoho tickets list ' + res.status };
  const list = ((res.json && res.json.data) || []).filter(t => /email/i.test(t.channel || ''));
  const bot = {};
  for (let i = 0; i < list.length; i += 50) {
    const part = list.slice(i, i + 50);
    ((await env.DB.prepare('SELECT ticket_id, result, template, rating, ticket_kind, prev_ticket FROM bot_reply_log WHERE ticket_id IN (' + part.map(() => '?').join(',') + ') ORDER BY id')
      .bind(...part.map(t => String(t.id))).all()).results || []).forEach(r => { bot[r.ticket_id] = r; });
  }
  const tickets = list.map(t => {
    const c = t.contact || {};
    return { id: String(t.id), number: t.ticketNumber, subject: t.subject || '', created: t.createdTime,
      name: [c.firstName, c.lastName].filter(Boolean).join(' ') || t.contactName || '', email: c.email || t.email || '',
      bot: bot[String(t.id)] || null };
  });
  return { ok: true, tickets };
}

async function mbList(env, days) {
  await ensureMailBotTable(env.DB);
  const s = await mbGetSettings(env);
  const rows = (await env.DB.prepare(`SELECT id, ticket_id, ticket_number, ticket_created, customer_name, customer_email, subject, mail_text,
      reply_type, template, order_no, order_info, reply_text, result, skip_reason, error, rating, rating_note, rated_by, rated_at, processed_at, backfill, sent_by, sent_at, closed_at, template_version, zoho_id, followup, bot_replies, ticket_kind, prev_ticket, priority, history, ai_note
    FROM bot_reply_log WHERE processed_at >= datetime('now', ?) ORDER BY processed_at DESC, id DESC LIMIT 1000`).bind('-' + days + ' days').all()).results || [];
  const lr = await env.DB.prepare("SELECT value FROM tm_settings WHERE key = 'mailbot_last_run'").first().catch(() => null);
  let lastRun = null; try { lastRun = lr && lr.value ? JSON.parse(lr.value) : null; } catch (e) { lastRun = null; }
  return { ok: true, rows, settings: mbPublicSettings(s), last_run: lastRun, days };
}
function mbPublicSettings(s) {
  return { mode: s.mode, start_at: s.start_at, test_emails: s.test_emails, signature_html: s.signature_html || '' };
}

// ═══════════════════════════════════════════════════════════════════
// LISTING CONTROL (/Listing-Control/) — lc* actions (30-Nov-2026)
// ───────────────────────────────────────────────────────────────────
// VLDD tab. We sell on Amazon from two Seller Flex nodes in ONE account:
//   XDQP — linked to UC (AMAZON_FLEX_API_XDQP): orders + stock sync on their own.
//   VLDD — NOT linked to UC. When a SKU has a problem on XDQP (UC mapping,
//          listing, inbound, or not listed on XDQP) we put "parking" stock
//          up on VLDD so the listing stays live, pack those orders from E3,
//          and reduce UC stock by hand with a gatepass. Once the problem is
//          fixed the VLDD stock is removed (shows as VendorReturns).
// Goal: zero orders on VLDD = every SKU is live on XDQP.
//
// Source: Amazon inventory ledger in the Supabase mirror (SK's sync),
// fulfillment_center = 'VLDD'. Event types seen: Receipts (+, stock put
// up), Shipments (−, customer orders), VendorReturns (−, stock removed).
// The ledger runs ~1 day behind Amazon.
//
// D1 (ours): lc_vldd_issue — reason / note / fixed flag per seller SKU
//            lc_vldd_gp    — which order dates already have a UC gatepass
// ═══════════════════════════════════════════════════════════════════

const LC_VLDD_REASONS = ['uc_mapping', 'listing', 'inbound', 'not_on_xdqp'];

async function ensureLcTables(DB) {
  await DB.batch([
    DB.prepare(`CREATE TABLE IF NOT EXISTS lc_vldd_issue (
      msku       TEXT PRIMARY KEY,
      reason     TEXT,
      note       TEXT,
      fixed_at   TEXT,
      updated_by TEXT,
      updated_at TEXT DEFAULT (datetime('now'))
    )`),
    DB.prepare(`CREATE TABLE IF NOT EXISTS lc_vldd_gp (
      event_date    TEXT PRIMARY KEY,
      gatepass_code TEXT,
      units         INTEGER,
      done_by       TEXT,
      done_at       TEXT DEFAULT (datetime('now'))
    )`),
    // Linkings review: who confirmed that a seller SKU → UC SKU link is right.
    // Stays confirmed only while the link in UC is still to the same UC SKU.
    DB.prepare(`CREATE TABLE IF NOT EXISTS lc_link_review (
      seller_sku   TEXT PRIMARY KEY,
      uniware_sku  TEXT,
      confirmed_by TEXT,
      confirmed_at TEXT DEFAULT (datetime('now'))
    )`),
    // One row per "Create gatepass in UC" click (lock + history).
    DB.prepare(`CREATE TABLE IF NOT EXISTS lc_vldd_push (
      ext_ref       TEXT PRIMARY KEY,
      dates_json    TEXT,
      lines_json    TEXT,
      status        TEXT,          -- pushing | done | failed | partial
      gatepass_code TEXT,
      error         TEXT,
      created_by    TEXT,
      created_at    TEXT DEFAULT (datetime('now')),
      updated_at    TEXT DEFAULT (datetime('now'))
    )`)
  ]);
}

// UC party / facility for VLDD gatepasses (same as the team's hand-made ones:
// toPartyCode VLDD "Amazon VLDD", NON_RETURNABLE, from E3).
const LC_VLDD_PARTY = 'VLDD';
const LC_VLDD_FACILITY = 'industrialtoolsandhardware'; // E3

// VLDD gatepasses already in UC (hand-made or ours), grouped by India date
// they were created. Hand-made ones are made the same day as the orders,
// so a gatepass on date D covers D's VLDD orders.
async function lcVlddUcGatepasses(env, since) {
  const rows = await supabaseGetAll(env, 'uc_gatepass?select=gatepass_code,facility,status,quantity,created_at' +
    '&to_party=eq.' + encodeURIComponent('Amazon VLDD') + '&created_at=gte.' + since + '&order=created_at.asc,id.asc');
  const by = {};
  rows.forEach(r => {
    if (/^(CANCELLED|DISCARDED)$/i.test(r.status || '')) return;
    const d = new Date(Date.parse(r.created_at) + 330 * 60000).toISOString().slice(0, 10);
    const e = by[d] = by[d] || { codes: [], qty: 0 };
    if (e.codes.indexOf(r.gatepass_code) === -1) e.codes.push(r.gatepass_code);
    e.qty += Number(r.quantity) || 0;
  });
  return by;
}

// Days between two YYYY-MM-DD strings (b − a).
function lcDays(a, b) { return Math.round((Date.parse(b) - Date.parse(a)) / 86400000); }

// Pure: VLDD ledger rows → one summary per seller SKU + daily order lines.
// Kept separate from the fetches so it can be tested on its own.
//   rows: [{ msku, asin, title, event_type, event_date, event_time, quantity }]
//   today: 'YYYY-MM-DD' (India date)
function lcVlddSummarise(rows, today) {
  const by = new Map();
  const orders = new Map(); // 'date|msku' -> qty
  rows.forEach(r => {
    const k = r.msku; if (!k) return;
    let s = by.get(k);
    if (!s) { s = { msku: k, asin: r.asin || '', title: r.title || '', events: [] }; by.set(k, s); }
    if (r.title && !s.title) s.title = r.title;
    if (r.asin && !s.asin) s.asin = r.asin;
    s.events.push(r);
    if (r.event_type === 'Shipments') {
      const ok = r.event_date + '|' + k;
      orders.set(ok, (orders.get(ok) || 0) + Math.abs(Number(r.quantity) || 0));
    }
  });

  const skus = [];
  by.forEach(s => {
    let lastRec = null, lastRem = null, lastOrd = null, received = 0;
    let o1 = 0, o7 = 0, o30 = 0;
    s.events.forEach(e => {
      const t = e.event_time || e.event_date, q = Number(e.quantity) || 0;
      if (e.event_type === 'Receipts') { received += q; if (!lastRec || t > lastRec) lastRec = t; }
      else if (e.event_type === 'VendorReturns') { if (!lastRem || t > lastRem) lastRem = t; }
      else if (e.event_type === 'Shipments') {
        if (!lastOrd || t > lastOrd) lastOrd = t;
        const age = lcDays(e.event_date, today), u = Math.abs(q);
        if (age <= 2) o1 += u;          // last 3 days (ledger runs 1–2 days behind)
        if (age <= 7) o7 += u;
        if (age <= 30) o30 += u;
      }
    });
    // Estimated VLDD stock = everything since the last removal, never below 0.
    // (No per-node stock API — the ledger is all we have; label it "est.")
    let est = 0;
    s.events.forEach(e => { const t = e.event_time || e.event_date; if (!lastRem || t > lastRem) est += Number(e.quantity) || 0; });
    est = Math.max(0, est);

    const stockUp = !!lastRec && (!lastRem || lastRec > lastRem);
    const ordersAfterRemoval = !!lastRem && !!lastOrd && lastOrd > lastRem;
    const recentOrder = !!lastOrd && lcDays(String(lastOrd).slice(0, 10), today) <= 30;
    const open = stockUp || (ordersAfterRemoval && recentOrder);

    skus.push({
      msku: s.msku, asin: s.asin, title: s.title,
      received, est_stock: est, o1, o7, o30,
      last_receipt: lastRec, last_removal: lastRem, last_order: lastOrd,
      open, orders_after_removal: ordersAfterRemoval && recentOrder
    });
  });

  const orderLines = [];
  orders.forEach((qty, k) => { const [date, msku] = k.split('|'); orderLines.push({ date, msku, qty }); });
  orderLines.sort((a, b) => a.date < b.date ? 1 : a.date > b.date ? -1 : a.msku.localeCompare(b.msku));
  return { skus, orderLines };
}

async function lcVlddLoad(env) {
  await ensureLcTables(env.DB);
  const today = new Date(Date.now() + 330 * 60000).toISOString().slice(0, 10); // India date
  const since = new Date(Date.now() - 200 * 86400000).toISOString().slice(0, 10);

  const [ledger, skuMap, xdqp, listings, invData, bundleRows, items, issues, gpDone, lastSync, ucGp, pushes] = await Promise.all([
    supabaseGetAll(env, 'amz_inventory_ledger?select=msku,asin,title,event_type,event_date,event_time,quantity' +
      '&fulfillment_center=eq.VLDD&event_date=gte.' + since + '&order=event_time.asc,id.asc'),
    supabaseGetAll(env, 'rpc/amz_uc_sku_map?select=seller_sku,uniware_sku'),
    supabaseGetAll(env, 'uc_channel_listings?select=seller_sku,uniware_sku,status_code&channel_name=eq.AMAZON_FLEX_API_XDQP'),
    supabaseGetAll(env, 'amz_listings?select=seller_sku,asin,item_name,status'),
    supabaseRpcJson(env, 'stock_alert_inventory'),
    supabaseGetAll(env, 'uc_bundle_composition?select=parent_sku,child_sku,quantity_per_unit'),
    supabaseGetAll(env, 'uc_item_types?select=sku,enabled'),
    env.DB.prepare('SELECT * FROM lc_vldd_issue').all(),
    env.DB.prepare('SELECT * FROM lc_vldd_gp').all(),
    fetch(env.SUPABASE_URL.replace(/\/$/, '') + '/rest/v1/sync_runs?select=finished_at&source=eq.amz_inventory_ledger&status=eq.ok&order=id.desc&limit=1',
      { headers: supabaseHeaders(env) }).then(r => r.ok ? r.json() : []).catch(() => []),
    lcVlddUcGatepasses(env, new Date(Date.now() - 75 * 86400000).toISOString().slice(0, 10)).catch(() => ({})),
    env.DB.prepare(`SELECT ext_ref, dates_json, status, gatepass_code, error, created_by, created_at FROM lc_vldd_push
      WHERE created_at > datetime('now','-75 days') ORDER BY created_at DESC`).all()
  ]);

  const { skus, orderLines } = lcVlddSummarise(ledger, today);
  const ucOf = new Map(skuMap.map(m => [m.seller_sku, m.uniware_sku]));
  const xdOf = new Map(xdqp.map(x => [x.seller_sku, x]));
  const lsOf = new Map(listings.map(l => [l.seller_sku, l.status]));
  const e3Of = new Map(((invData && invData.rows) || []).map(r => [r.skuCode, Number(r.E3_stock) || 0]));
  const issueOf = new Map((issues.results || []).map(i => [i.msku, i]));

  skus.forEach(s => {
    const x = xdOf.get(s.msku);
    // XDQP link in UC: linked / unlinked / placeholder (Block-*, Unlinked-*) / none
    s.xdqp = !x ? 'none' : (x.status_code !== 'LINKED' ? 'unlinked'
      : /^(block|unlinked)/i.test(x.uniware_sku || '') ? 'placeholder' : 'linked');
    s.uc_sku = ucOf.get(s.msku) || '';
    s.listing = lsOf.get(s.msku) || '';
    s.e3 = s.uc_sku && e3Of.has(s.uc_sku) ? e3Of.get(s.uc_sku) : null;
    const iss = issueOf.get(s.msku);
    s.reason = iss ? iss.reason || '' : '';
    s.note = iss ? iss.note || '' : '';
    s.fixed_at = iss ? iss.fixed_at || null : null;
    s.updated_by = iss ? iss.updated_by || '' : '';
    s.updated_at = iss ? iss.updated_at || '' : '';
    // Fixed earlier, but VLDD stock went up again after that → treat as not fixed
    if (s.fixed_at && s.last_receipt && s.last_receipt > s.fixed_at.replace(' ', 'T') + 'Z') s.fixed_at = null;
  });

  // Unlinked SKUs on XDQP (UC → Listings → Unlinked, channel AMAZON_FLEX_API_XDQP).
  // Name/ASIN from Amazon listings; VLDD est. stock if the SKU is parked there.
  const vlddOf = new Map(skus.map(s => [s.msku, s]));
  const lsFull = new Map(listings.map(l => [l.seller_sku, l]));
  const unlinked = xdqp.filter(x => x.status_code === 'UNLINKED').map(x => {
    const l = lsFull.get(x.seller_sku) || {}, v = vlddOf.get(x.seller_sku);
    return { seller_sku: x.seller_sku, asin: l.asin || '', title: l.item_name || '', listing: l.status || '',
      vldd_stock: v && v.open ? v.est_stock : 0, o30: v ? v.o30 : 0 };
  }).sort((a, b) => (b.o30 - a.o30) || (b.vldd_stock - a.vldd_stock) || a.seller_sku.localeCompare(b.seller_sku));
  // amz_listings has no item_name for these — take the title from the Amazon catalog
  const needAsin = [...new Set(unlinked.filter(u => !u.title && u.asin).map(u => u.asin))];
  if (needAsin.length) {
    const cat = await supabaseGetAll(env, 'amz_catalog?select=asin,title&asin=in.(' + needAsin.map(encodeURIComponent).join(',') + ')').catch(() => []);
    const tOf = new Map(cat.map(c => [c.asin, c.title]));
    unlinked.forEach(u => { if (!u.title) u.title = tOf.get(u.asin) || ''; });
  }

  return {
    today, skus, unlinked,
    orderLines: orderLines.filter(o => lcDays(o.date, today) <= 60),
    bundles: bundleRows,
    // For the gatepass builder: every UC SKU (enabled flag) + E3 free stock
    ucItems: items.map(i => [i.sku, i.enabled === false || i.enabled === 'false' ? 0 : 1]),
    e3: Object.fromEntries(e3Of),
    gpDone: gpDone.results || [],
    // UC gatepasses to VLDD by created date, minus the ones our button made
    // (those are tied to their order dates in gpDone instead).
    gpUc: (function () {
      const ours = new Set((gpDone.results || []).map(g => g.gatepass_code));
      const out = {};
      Object.keys(ucGp).forEach(d => {
        const codes = ucGp[d].codes.filter(c => !ours.has(c));
        if (codes.length) out[d] = { codes, qty: ucGp[d].qty };
      });
      return out;
    })(),
    pushes: pushes.results || [],
    pushReady: !!(skPushUrl(env) && env.SK_UC_API_KEY),
    reasons: LC_VLDD_REASONS,
    syncedAt: (lastSync && lastSync[0] && lastSync[0].finished_at) || null
  };
}

// ── LINKINGS REVIEW ──────────────────────────────────────────────
// Goal: an Amazon listing sold "with 1 battery" must be linked to the UC SKU
// that ships 1 battery (same for Ah). We read battery count + Ah from the
// text on both sides and flag differences; the team confirms each link.

// Pure: battery count / Ah from free text (titles, SKU codes, UC names).
//   "1.5 Ah x 2", "2 x 1.5Ah", "2 Batteries", "dual battery", SKU tags "-2B-", "_1B", "-2p"
function lcBattParse(text) {
  const t = ' ' + String(text || '').toLowerCase().replace(/[_]/g, ' ') + ' ';
  let count = null, ah = null, m;
  if ((m = t.match(/(\d+(?:\.\d+)?)\s*ah\s*[x×*]\s*(\d)\b/))) { ah = +m[1]; count = +m[2]; }
  else if ((m = t.match(/\b(\d)\s*[x×*]\s*(\d+(?:\.\d+)?)\s*ah\b/))) { count = +m[1]; ah = +m[2]; }
  if (count == null && (m = t.match(/\b(\d)\s*(?:x\s*)?(?:nos?\.?\s*|pcs?\.?\s*)?(?:\d+(?:\.\d+)?\s*ah\s*)?batter(?:y|ies)/))) count = +m[1];
  if (count == null && (m = t.match(/[x×]\s*(\d)\s*batter/))) count = +m[1];
  if (count == null && /\b(single|one)\s+batter/.test(t)) count = 1;
  if (count == null && /\b(two|dual|double|twin)\s+batter/.test(t)) count = 2;
  if (count == null && (m = t.match(/[\s-](\d)[bp](?=[\s-])/))) count = +m[1];        // SKU tag 2B / 2p
  if (count == null && /(tool only|bare tool|batter(y|ies)\s+(?:and|&)?\s*(?:charger\s+)?not included|without battery\s*(?:and|&)\s*charger)/.test(t)) count = 0;
  if (ah == null && (m = t.match(/(?:^|[^\dm.])(\d+(?:\.\d+)?)\s*ah\b/))) ah = +m[1];
  const has = count != null || ah != null || /batter/.test(t);
  return { count, ah, has };
}

// Fill gaps in `a` from `b` (title first, then SKU code).
function lcBattMerge(a, b) {
  return { count: a.count != null ? a.count : b.count, ah: a.ah != null ? a.ah : b.ah, has: a.has || b.has };
}

// mismatch | same | unknown | nobatt | placeholder
function lcLinkVerdict(uc, a, u) {
  if (!uc || /^(block|unlinked)/i.test(uc)) return 'placeholder';
  if (!a.has && !u.has) return 'nobatt';
  if (a.count != null && u.count != null && a.count !== u.count) return 'mismatch';
  if (a.ah != null && u.ah != null && Math.abs(a.ah - u.ah) > 0.05) return 'mismatch';
  if (a.count != null && u.count != null) return 'same';
  if (a.count == null && u.count == null && a.ah != null && u.ah != null) return 'same'; // e.g. spare batteries
  return 'unknown';
}

async function lcLinkLoad(env) {
  await ensureLcTables(env.DB);
  const since = new Date(Date.now() - 30 * 86400000).toISOString().slice(0, 10);
  const [links, listings, catalog, items, bundles, daily, reviews] = await Promise.all([
    supabaseGetAll(env, 'uc_channel_listings?select=seller_sku,uniware_sku&channel_name=eq.AMAZON_FLEX_API_XDQP&status_code=eq.LINKED'),
    supabaseGetAll(env, 'amz_listings?select=seller_sku,asin,item_name,status'),
    supabaseGetAll(env, 'amz_catalog?select=asin,title'),
    supabaseGetAll(env, 'uc_item_types?select=sku,name'),
    supabaseGetAll(env, 'uc_bundle_composition?select=parent_sku,child_sku,quantity_per_unit'),
    supabaseGetAll(env, 'amz_orders_daily?select=sku,units&order_date=gte.' + since).catch(() => []),
    env.DB.prepare('SELECT * FROM lc_link_review').all()
  ]);
  const lsOf = new Map(listings.map(l => [l.seller_sku, l]));
  const catOf = new Map(catalog.map(c => [c.asin, c.title]));
  const nameOf = new Map(items.map(i => [i.sku, i.name]));
  const kids = new Map();
  bundles.forEach(b => { if (!kids.has(b.parent_sku)) kids.set(b.parent_sku, []); kids.get(b.parent_sku).push({ sku: b.child_sku, qty: Number(b.quantity_per_unit) || 1 }); });
  const units30 = new Map();
  daily.forEach(d => units30.set(d.sku, (units30.get(d.sku) || 0) + (Number(d.units) || 0)));
  const revOf = new Map((reviews.results || []).map(v => [v.seller_sku, v]));
  const shared = new Map();
  links.forEach(l => shared.set(l.uniware_sku, (shared.get(l.uniware_sku) || 0) + 1));

  const rows = links.map(l => {
    const ls = lsOf.get(l.seller_sku) || {};
    const title = ls.item_name || catOf.get(ls.asin) || '';
    const a = lcBattMerge(lcBattParse(title), lcBattParse(l.seller_sku));
    const ucName = nameOf.get(l.uniware_sku) || '';
    const parts = kids.get(l.uniware_sku) || null;
    let u = lcBattMerge(lcBattParse(l.uniware_sku), lcBattParse(ucName));
    if (parts) {
      // Bundle: count the battery children (TBA-…/…Battery…) — that is what actually ships
      const bat = parts.filter(p => /batter|^t?p?ba-/i.test(p.sku));
      if (bat.length) {
        const ah = lcBattParse(bat[0].sku).ah;
        u = { count: bat.reduce((x, p) => x + p.qty, 0), ah: ah != null ? ah : u.ah, has: true };
      }
    }
    const rv = revOf.get(l.seller_sku);
    return {
      seller_sku: l.seller_sku, asin: ls.asin || '', title, listing: ls.status || '',
      uc_sku: l.uniware_sku || '', uc_name: ucName, parts,
      a_count: a.count, a_ah: a.ah, u_count: u.count, u_ah: u.ah,
      verdict: lcLinkVerdict(l.uniware_sku, a, u),
      shared: shared.get(l.uniware_sku) || 1,
      o30: units30.get(l.seller_sku) || 0,
      confirmed_by: rv && rv.uniware_sku === l.uniware_sku ? rv.confirmed_by : null,
      confirmed_at: rv && rv.uniware_sku === l.uniware_sku ? rv.confirmed_at : null
    };
  });
  return { links: rows };
}

async function handleListingControl(act, body, url, env, user) {
  if (!act || act.indexOf('lc') !== 0 || !/^lc[A-Z]/.test(act)) return null;
  await ensureLcTables(env.DB);
  const who = (user && (user.display_name || user.username)) || 'unknown';

  if (act === 'lcVlddLoad') {
    try { return json(Object.assign({ ok: true }, await lcVlddLoad(env))); }
    catch (e) { return json({ ok: false, error: e.message }, 502); }
  }

  if (act === 'lcLinkLoad') {
    try { return json(Object.assign({ ok: true }, await lcLinkLoad(env))); }
    catch (e) { return json({ ok: false, error: e.message }, 502); }
  }

  // Confirm (or undo) one link: { seller_sku, uniware_sku, confirm: true|false }
  if (act === 'lcLinkConfirm') {
    const sku = String((body && body.seller_sku) || '').trim();
    if (!sku) return json({ ok: false, error: 'seller_sku required' }, 400);
    if (body.confirm === false) {
      await env.DB.prepare('DELETE FROM lc_link_review WHERE seller_sku = ?').bind(sku).run();
      return json({ ok: true });
    }
    const uc = String(body.uniware_sku || '').trim();
    if (!uc) return json({ ok: false, error: 'uniware_sku required' }, 400);
    await env.DB.prepare(`INSERT INTO lc_link_review (seller_sku, uniware_sku, confirmed_by, confirmed_at) VALUES (?, ?, ?, datetime('now'))
      ON CONFLICT(seller_sku) DO UPDATE SET uniware_sku=excluded.uniware_sku, confirmed_by=excluded.confirmed_by, confirmed_at=excluded.confirmed_at`)
      .bind(sku, uc, who).run();
    return json({ ok: true, confirmed_by: who });
  }

  // Save reason / note / fixed for one seller SKU. fixed: true | false
  if (act === 'lcVlddTag') {
    const msku = String((body && body.msku) || '').trim();
    if (!msku) return json({ ok: false, error: 'msku required' }, 400);
    const reason = String((body && body.reason) || '').trim();
    if (reason && LC_VLDD_REASONS.indexOf(reason) === -1) return json({ ok: false, error: 'Unknown reason' }, 400);
    const note = String((body && body.note) || '').slice(0, 500);
    const fixed = !!(body && body.fixed);
    await env.DB.prepare(`INSERT INTO lc_vldd_issue (msku, reason, note, fixed_at, updated_by, updated_at)
      VALUES (?, ?, ?, CASE WHEN ? THEN datetime('now') ELSE NULL END, ?, datetime('now'))
      ON CONFLICT(msku) DO UPDATE SET reason = excluded.reason, note = excluded.note,
        fixed_at = CASE WHEN ? THEN COALESCE(lc_vldd_issue.fixed_at, datetime('now')) ELSE NULL END,
        updated_by = excluded.updated_by, updated_at = datetime('now')`)
      .bind(msku, reason, note, fixed ? 1 : 0, who, fixed ? 1 : 0).run();
    return json({ ok: true });
  }

  // ── Create the VLDD gatepass in UC (SK's push API), one click ──
  // body: { dates:[YYYY-MM-DD], lines:[{ sku, qty }] } — lines are the UC SKUs
  // the page built with the VLDD rules (overrides, bundles) and showed for review.
  // SK's side checks live stock (short → nothing created) and de-dupes on
  // externalRef, so a retry never makes a second gatepass.
  if (act === 'lcVlddGpCreate') {
    if (!(skPushUrl(env) && env.SK_UC_API_KEY)) return json({ ok: false, notConfigured: true, error: 'UC push not set up (SK_UC_API_KEY missing)' });
    const dates = Array.from(new Set(((body && body.dates) || []).map(d => String(d).slice(0, 10)).filter(d => /^\d{4}-\d{2}-\d{2}$/.test(d)))).sort();
    const lines = ((body && body.lines) || []).map(l => ({ sku: String(l.sku || '').trim(), qty: Math.round(Number(l.qty)) }))
      .filter(l => l.sku && l.qty > 0);
    if (!dates.length) return json({ ok: false, error: 'Pick at least one day' }, 400);
    if (!lines.length || lines.length > 300) return json({ ok: false, error: 'No gatepass lines' }, 400);
    if (lines.some(l => /^(block|unlinked)/i.test(l.sku))) return json({ ok: false, error: 'Placeholder SKU in the list — fix it first' }, 400);

    // Days already covered by our own pushes → refuse (no double deduction)
    const already = (await env.DB.prepare(`SELECT event_date, gatepass_code FROM lc_vldd_gp WHERE event_date IN (${dates.map(() => '?').join(',')})`)
      .bind(...dates).all()).results || [];
    if (already.length) return json({ ok: false, error: 'Already done: ' + already.map(a => a.event_date + ' (' + a.gatepass_code + ')').join(', ') });

    // Same days + same lines → same externalRef → SK returns the existing gatepass.
    const extRef = 'LC-VLDD-' + dates[0].replace(/-/g, '') + (dates.length > 1 ? '-' + dates[dates.length - 1].replace(/-/g, '') + '-' + dates.length : '');
    await env.DB.prepare(`UPDATE lc_vldd_push SET status='failed', error=COALESCE(error,'Interrupted'), updated_at=datetime('now')
      WHERE status='pushing' AND updated_at < datetime('now','-5 minutes')`).run();
    const prev = await env.DB.prepare('SELECT status FROM lc_vldd_push WHERE ext_ref = ?').bind(extRef).first();
    if (prev && prev.status === 'pushing') return json({ ok: false, error: 'Already being created — wait a moment and refresh' });
    if (prev && prev.status === 'done') return json({ ok: false, error: 'Already created for these days' });
    await env.DB.prepare(`INSERT INTO lc_vldd_push (ext_ref, dates_json, lines_json, status, created_by) VALUES (?, ?, ?, 'pushing', ?)
      ON CONFLICT(ext_ref) DO UPDATE SET lines_json=excluded.lines_json, status='pushing', error=NULL, created_by=excluded.created_by, updated_at=datetime('now')`)
      .bind(extRef, JSON.stringify(dates), JSON.stringify(lines), who).run();

    const label = 'VLDD orders ' + (dates.length > 1 ? dates[0] + ' to ' + dates[dates.length - 1] : dates[0]);
    let res, data;
    try {
      res = await fetch(skPushUrl(env), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer ' + env.SK_UC_API_KEY },
        body: JSON.stringify({
          facility: LC_VLDD_FACILITY, type: 'NON_RETURNABLE', toPartyCode: LC_VLDD_PARTY,
          reference: label, purpose: label, externalRef: extRef,
          items: lines.map(l => ({ skuCode: l.sku, quantity: l.qty, inventoryType: 'GOOD_INVENTORY', unitPrice: 100 }))
        })
      });
      data = await res.json().catch(() => ({}));
    } catch (e) { data = { ok: false, error: 'Could not reach SK\'s API: ' + e.message }; }

    const code = data && (data.gatepassCode || data.gatePassCode || data.code);
    if (res && res.ok && data.ok !== false && code) {
      const per = (body && body.units) || {};
      await env.DB.batch([
        env.DB.prepare(`UPDATE lc_vldd_push SET status='done', gatepass_code=?, error=NULL, updated_at=datetime('now') WHERE ext_ref=?`).bind(String(code), extRef),
        ...dates.map(d => env.DB.prepare(`INSERT INTO lc_vldd_gp (event_date, gatepass_code, units, done_by, done_at) VALUES (?, ?, ?, ?, datetime('now'))
          ON CONFLICT(event_date) DO UPDATE SET gatepass_code=excluded.gatepass_code, units=excluded.units, done_by=excluded.done_by, done_at=datetime('now')`)
          .bind(d, String(code), Number(per[d]) || 0, who))
      ]);
      return json({ ok: true, gatepassCode: String(code) });
    }
    const err = String((data && (data.error || data.message)) || ('HTTP ' + (res ? res.status : '—'))).slice(0, 500);
    // A code in a failed reply = gatepass half-filled in UC; pressing Create again adds the missing items.
    await env.DB.prepare(`UPDATE lc_vldd_push SET status=?, gatepass_code=?, error=?, updated_at=datetime('now') WHERE ext_ref=?`)
      .bind(code ? 'partial' : 'failed', code ? String(code) : null, err, extRef).run();
    return json({ ok: false, partial: !!code, error: 'UC push failed: ' + err + (code ? ' (gatepass ' + code + ' is half-filled in UC — press Create again to finish it)' : '') });
  }

  // Mark order dates as deducted in UC (gatepass made). undo: true clears them.
  if (act === 'lcVlddGpMark') {
    const dates = ((body && body.dates) || []).map(d => String(d).slice(0, 10)).filter(d => /^\d{4}-\d{2}-\d{2}$/.test(d));
    if (!dates.length) return json({ ok: false, error: 'dates required' }, 400);
    if (body && body.undo) {
      await env.DB.batch(dates.map(d => env.DB.prepare('DELETE FROM lc_vldd_gp WHERE event_date = ?').bind(d)));
      return json({ ok: true, cleared: dates.length });
    }
    const code = String((body && body.gatepass_code) || '').trim();
    if (!code) return json({ ok: false, error: 'gatepass_code required' }, 400);
    const units = (body && body.units) || {};
    await env.DB.batch(dates.map(d => env.DB.prepare(`INSERT INTO lc_vldd_gp (event_date, gatepass_code, units, done_by, done_at)
      VALUES (?, ?, ?, ?, datetime('now')) ON CONFLICT(event_date) DO UPDATE SET gatepass_code = excluded.gatepass_code,
      units = excluded.units, done_by = excluded.done_by, done_at = datetime('now')`).bind(d, code, Number(units[d]) || 0, who)));
    return json({ ok: true, saved: dates.length });
  }

  return null;
}
