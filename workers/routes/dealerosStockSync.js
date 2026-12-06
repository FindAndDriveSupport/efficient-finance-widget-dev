/**
 * dealerosStockSync.js — keeps vehicle_stock in step with the DealerOS listings feed.
 *
 *   • syncVehicleStock(env, { dryRun })  — called by the daily cron and by the manual route.
 *   • handleStockSyncNow(request, ctx, jsonResponse) — POST /api/admin/sync-stock
 *       header  X-Tracking-Key: <TRACKING_API_KEY>
 *       ?dry=1  fetches + maps but writes nothing (use this first).
 *
 * Secrets / vars (Cloudflare dashboard, worker "efficient-finance-widget"):
 *   DEALEROS_TOKEN             secret  — DealerOS bearer token (never in code)
 *   DEALEROS_BASE_URL          var     — e.g. https://api.dealeros.co.za  (default)
 *   DEALEROS_DEALERSHIP_IDS    var     — optional, comma list e.g. "2748"; empty = everything the token can see
 *
 * Needs migration 0016 (vehicle_stock.synced_at).
 * Rows present in the feed are inserted/updated; rows NOT in the feed are deleted
 * (they are sold/removed) — unless the feed looks wrong (empty, or would remove most of the stock).
 */

const DEFAULT_BASE = 'https://api.dealeros.co.za';
const KEEP_UPPER = new Set(['BMW', 'GWM', 'BYD', 'MG', 'GMC', 'DFSK', 'JAC', 'FAW', 'KTM', 'VW']);
const MAX_PAGES = 20;
const BATCH = 25;

function tidyMake(s) {
  const t = String(s || '').trim();
  if (!t) return '';
  return t
    .split(/([\s-]+)/)
    .map((w) => {
      if (!w || /^[\s-]+$/.test(w)) return w;
      const u = w.toUpperCase();
      return KEEP_UPPER.has(u) ? u : u.charAt(0) + u.slice(1).toLowerCase();
    })
    .join('');
}

const toInt = (v) => {
  const n = Number(v);
  return Number.isFinite(n) ? Math.round(n) : null;
};
const toText = (v) => {
  const t = String(v ?? '').trim();
  return t === '' ? null : t;
};

export function mapListing(l) {
  const vehicleNo = toText(l && l.stock_number);
  const make = tidyMake(l && l.make);
  const model = toText(l && l.model);
  if (!vehicleNo || !make || !model) return { skip: 'incomplete' };
  const price = toInt(l.retail_price);
  if (!price || price <= 0) return { skip: 'no_price' };
  return {
    row: {
      vehicle_no: vehicleNo,
      reg_no: toText(l.registration_number) || '',
      year: toInt(l.year),
      make,
      model,
      mmcode: toText(l.mmcode),
      vin_number: toText(l.vin_number),
      colour: toText(l.colour),
      mileage: toInt(l.mileage),
      selling_price: price,
      department: String(l.new_used || '').trim().toUpperCase() === 'NEW' ? 'New' : 'Used',
      stock_in_date: l.in_stock_date ? String(l.in_stock_date).slice(0, 10) : null,
    },
  };
}

async function fetchPage(env, page) {
  const base = String(env.DEALEROS_BASE_URL || DEFAULT_BASE).replace(/\/+$/, '');
  const url = `${base}/api/listings/list${page > 1 ? `?page=${page}` : ''}`;
  const res = await fetch(url, {
    headers: { Authorization: `Bearer ${env.DEALEROS_TOKEN}`, Accept: 'application/json' },
    signal: AbortSignal.timeout(25000),
  });
  if (!res.ok) throw new Error(`DealerOS returned HTTP ${res.status}`);
  const json = await res.json();
  if (!json || json.success === false || !Array.isArray(json.data)) {
    throw new Error('DealerOS response had no data array');
  }
  return json;
}

async function fetchAllListings(env) {
  if (!env.DEALEROS_TOKEN) throw new Error('DEALEROS_TOKEN is not set');
  const first = await fetchPage(env, 1);
  let data = first.data;
  // The docs mention paging but show no fields; follow Laravel-style paging only if the response advertises it.
  const lastPage = Number((first.meta && first.meta.last_page) || first.last_page || 1);
  for (let p = 2; p <= Math.min(lastPage, MAX_PAGES); p++) {
    data = data.concat((await fetchPage(env, p)).data);
  }
  return { data, pages: Math.min(lastPage, MAX_PAGES) };
}

export async function syncVehicleStock(env, { dryRun = false } = {}) {
  const started = Date.now();
  const summary = { ok: false, dryRun, fetched: 0, usable: 0, skipped: { incomplete: 0, no_price: 0, other_dealership: 0 }, inserted: 0, updated: 0, deleted: 0, deleteSkipped: false, errors: [] };
  try {
    const { data, pages } = await fetchAllListings(env);
    summary.fetched = data.length;
    summary.pages = pages;

    const allowed = String(env.DEALEROS_DEALERSHIP_IDS || '').split(',').map((s) => s.trim()).filter(Boolean);
    const byNo = new Map();
    for (const l of data) {
      if (allowed.length && !allowed.includes(String(l.dealership_id))) { summary.skipped.other_dealership++; continue; }
      const m = mapListing(l);
      if (m.skip) { summary.skipped[m.skip]++; continue; }
      byNo.set(m.row.vehicle_no, m.row);
    }
    const rows = [...byNo.values()];
    summary.usable = rows.length;

    if (rows.length === 0) throw new Error('Feed had no usable vehicles; nothing changed');
    if (dryRun) { summary.ok = true; summary.sample = rows.slice(0, 3); return summary; }

    const runId = new Date().toISOString();
    const db = env.DB;
    const existing = new Set(((await db.prepare('SELECT vehicle_no FROM vehicle_stock').all()).results || []).map((r) => r.vehicle_no));

    const upd = db.prepare(`UPDATE vehicle_stock SET reg_no=?, year=?, make=?, model=?, mmcode=?, vin_number=?, colour=?, mileage=?, selling_price=?, department=?, stock_in_date=?, synced_at=? WHERE vehicle_no=?`);
    const ins = db.prepare(`INSERT INTO vehicle_stock (vehicle_no, reg_no, year, make, model, mmcode, vin_number, colour, mileage, selling_price, department, stock_in_date, synced_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`);
    const stmtFor = (r) => existing.has(r.vehicle_no)
      ? upd.bind(r.reg_no, r.year, r.make, r.model, r.mmcode, r.vin_number, r.colour, r.mileage, r.selling_price, r.department, r.stock_in_date, runId, r.vehicle_no)
      : ins.bind(r.vehicle_no, r.reg_no, r.year, r.make, r.model, r.mmcode, r.vin_number, r.colour, r.mileage, r.selling_price, r.department, r.stock_in_date, runId);

    for (let i = 0; i < rows.length; i += BATCH) {
      const chunk = rows.slice(i, i + BATCH);
      try {
        await db.batch(chunk.map(stmtFor));
        for (const r of chunk) existing.has(r.vehicle_no) ? summary.updated++ : summary.inserted++;
      } catch (e) {
        // isolate the bad row(s) instead of losing the whole chunk
        for (const r of chunk) {
          try { await stmtFor(r).run(); existing.has(r.vehicle_no) ? summary.updated++ : summary.inserted++; }
          catch (e2) { summary.errors.push({ vehicleNo: r.vehicle_no, error: String(e2.message).slice(0, 120) }); }
        }
      }
    }

    // Remove stock that is no longer in the feed (sold). Guard against a bad/partial feed.
    const stale = (await db.prepare('SELECT COUNT(*) AS n FROM vehicle_stock WHERE synced_at IS NULL OR synced_at <> ?').bind(runId).first()).n || 0;
    const kept = rows.length - summary.errors.length;
    if (stale > 5 && stale > kept) {
      summary.deleteSkipped = true;
      summary.errors.push({ error: `Delete skipped: ${stale} rows missing from feed vs ${kept} in it` });
    } else if (stale > 0) {
      const del = await db.prepare('DELETE FROM vehicle_stock WHERE synced_at IS NULL OR synced_at <> ?').bind(runId).run();
      summary.deleted = (del.meta && del.meta.changes) || stale;
    }
    summary.ok = summary.errors.length === 0 || summary.inserted + summary.updated > 0;
    return summary;
  } catch (err) {
    summary.error = String(err.message).slice(0, 200);
    return summary;
  } finally {
    summary.ms = Date.now() - started;
    console.log(JSON.stringify({ level: summary.error ? 'error' : 'info', type: summary.error ? 'dealeros_stock_sync_failed' : 'dealeros_stock_sync', ...summary, sample: undefined }));
  }
}

function safeEqual(a, b) {
  a = String(a || ''); b = String(b || '');
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

export async function handleStockSyncNow(request, ctx, jsonResponse) {
  const { env, origin } = ctx;
  if (!env.TRACKING_API_KEY) return jsonResponse({ error: 'Not configured' }, 503, origin, env);
  if (!safeEqual(request.headers.get('X-Tracking-Key'), env.TRACKING_API_KEY)) {
    return jsonResponse({ error: 'Unauthorized' }, 401, origin, env);
  }
  const dry = new URL(request.url).searchParams.get('dry') === '1';
  const result = await syncVehicleStock(env, { dryRun: dry });
  return jsonResponse(result, result.error ? 502 : 200, origin, env);
}
