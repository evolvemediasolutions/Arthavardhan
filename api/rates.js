// Arthavardhan Gold – daily gold rate (Vercel serverless function at /api/rates)
//
// WHERE THE RATE COMES FROM (in this order):
//   1. Google Sheet – if the sheet has a row for TODAY with a 24K rate, that is shown.
//   2. IBJA        – otherwise the latest IBJA benchmark rate is shown automatically.
//   3. Backup      – if both fail: the newest row in the sheet, then rates.json.
//
// SET-UP (once): in Google Sheets click Share → "Anyone with the link" → Viewer, copy the link,
// and add it in Vercel → Settings → Environment Variables as SHEET_URL (or paste it below).
// Changes in the sheet show on the website within about 10 seconds.

const SHEET_URL = process.env.SHEET_URL || process.env.SHEET_CSV_URL || 'PASTE_YOUR_GOOGLE_SHEET_LINK_HERE';
const SHEET_TAB = process.env.SHEET_TAB || 'Rates';

// Turns a normal Google Sheets link into a live CSV link (no "Publish to web" delay)
function sheetCsvUrl(link) {
  const m = String(link).match(/\/spreadsheets\/d\/([a-zA-Z0-9-_]{20,})/);
  if (!m || /\/d\/e\//.test(link)) return link; // already a published CSV link
  return `https://docs.google.com/spreadsheets/d/${m[1]}/gviz/tq?tqx=out:csv&headers=1&sheet=${encodeURIComponent(SHEET_TAB)}&t=${Date.now()}`;
}

// IBJA is read at most every 15 minutes per server instance
let ibjaCache = { at: 0, rows: [] };
const IBJA_URL = 'https://ibjarates.com/';
const MONTHS = { jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6, jul: 7, aug: 8, sep: 9, oct: 10, nov: 11, dec: 12 };

const pad = (n) => String(n).padStart(2, '0');
const todayIST = () => new Date(Date.now() + 5.5 * 3600e3).toISOString().slice(0, 10);
const fmt = (iso, withYear) =>
  new Date(iso + 'T00:00:00Z').toLocaleDateString('en-IN', {
    day: 'numeric', month: 'short', ...(withYear ? { year: 'numeric' } : {}), timeZone: 'UTC',
  });
const num = (s) => {
  const v = parseFloat(String(s || '').replace(/[^0-9.]/g, ''));
  return isFinite(v) && v > 0 ? v : 0;
};

// Accepts 10/12/2026, 10-12-2026, 10.12.2026 (day first), 2026-12-10, 10-Dec-2026, 10 Dec 2026, Dec 10, 2026
function toISO(s) {
  s = String(s || '').trim();
  let m;
  if ((m = s.match(/^(\d{4})-(\d{1,2})-(\d{1,2})/))) return `${m[1]}-${pad(m[2])}-${pad(m[3])}`;
  if ((m = s.match(/^(\d{1,2})[\/.\-](\d{1,2})[\/.\-](\d{2,4})$/))) {
    const y = m[3].length === 2 ? '20' + m[3] : m[3];
    return `${y}-${pad(m[2])}-${pad(m[1])}`;
  }
  if ((m = s.match(/^(\d{1,2})[\s\-]+([A-Za-z]{3})[A-Za-z]*[\s\-,]+(\d{4})$/))) {
    const mo = MONTHS[m[2].toLowerCase()];
    if (mo) return `${m[3]}-${pad(mo)}-${pad(m[1])}`;
  }
  if ((m = s.match(/^([A-Za-z]{3})[A-Za-z]*\s+(\d{1,2}),?\s+(\d{4})$/))) {
    const mo = MONTHS[m[1].toLowerCase()];
    if (mo) return `${m[3]}-${pad(mo)}-${pad(m[2])}`;
  }
  return null;
}

function parseCSV(text) {
  const rows = [];
  let row = [], cell = '', q = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (q) {
      if (c === '"' && text[i + 1] === '"') { cell += '"'; i++; }
      else if (c === '"') q = false;
      else cell += c;
    } else if (c === '"') q = true;
    else if (c === ',') { row.push(cell); cell = ''; }
    else if (c === '\n' || c === '\r') {
      if (c === '\r' && text[i + 1] === '\n') i++;
      row.push(cell); rows.push(row); row = []; cell = '';
    } else cell += c;
  }
  if (cell || row.length) { row.push(cell); rows.push(row); }
  return rows;
}

// Sheet columns (any order, found by header): Date | Session | 24K | 22K | 18K
function parseSheet(text) {
  const rows = parseCSV(text).filter((r) => r.some((c) => c.trim()));
  const hi = rows.findIndex((r) => r.some((c) => /^\s*date/i.test(c)) && r.some((c) => /24/.test(c)));
  const h = hi < 0 ? [] : rows[hi].map((c) => c.toLowerCase());
  const col = (re, d) => { const i = h.findIndex((c) => re.test(c)); return i < 0 ? d : i; };
  // falls back to column order A–E: Date, Session, 24K, 22K, 18K
  const cD = col(/date/, 0), cS = col(/session/, 1), c24 = col(/24/, 2), c22 = col(/22/, 3), c18 = col(/18/, 4), cSil = col(/silver/, -1);
  const out = [];
  for (const r of rows.slice(hi + 1)) {
    const iso = toISO(r[cD]);
    const r24 = num(r[c24]);
    if (!iso || !r24) continue;
    const r22 = num(r[c22]) || Math.round((r24 * 22) / 24 * 10) / 10;
    const r21 = Math.round((r24 * 21) / 24 * 10) / 10;
    const r18 = num(r[c18]) || Math.round((r24 * 18) / 24 * 10) / 10;
    const silver = cSil >= 0 ? num(r[cSil]) : 0;
    const session = /pm/i.test(r[cS] || '') ? 'PM' : /am/i.test(r[cS] || '') ? 'AM' : '';
    out.push({ iso, session, rate24: r24, rate22: r22, rate21: r21, rate18: r18, silver });
  }
  // one row per date (the last one typed wins), oldest first
  const byDate = {};
  out.forEach((x) => (byDate[x.iso] = x));
  return Object.keys(byDate).sort().map((k) => byDate[k]);
}

function parseIbja(html) {
  const byDate = {};
  const row = /data-label="(AM|PM)"><strong>(\d{2})\/(\d{2})\/(\d{4})<\/strong><\/td>([\s\S]*?)<\/tr>/g;
  let m;
  while ((m = row.exec(html))) {
    const cell = (l) => {
      const x = m[5].match(new RegExp('data-label="' + l + '">\\s*([\\d.]+)'));
      return x ? Number(x[1]) : 0;
    };
    const iso = `${m[4]}-${m[3]}-${m[2]}`;
    const rec = { session: m[1], g999: cell('Gold 999'), g916: cell('Gold 916'), g750: cell('Gold 750'), s999: cell('Silver 999') };
    if (!rec.g999) continue;
    if (!byDate[iso] || rec.session === 'PM') byDate[iso] = rec;
  }
  return Object.keys(byDate).sort().map((iso) => ({
    iso, session: byDate[iso].session,
    rate24: Math.round(byDate[iso].g999) / 10,
    rate22: Math.round(byDate[iso].g916) / 10,
    rate21: Math.round((byDate[iso].g999 / 10) * 21 / 24 * 10) / 10,
    rate18: Math.round(byDate[iso].g750) / 10,
    silver: byDate[iso].s999 ? Math.round(byDate[iso].s999 / 100) / 10 : 0,
  }));
}

const build = (rows, source) => {
  const t = rows[rows.length - 1];
  return {
    source, date: fmt(t.iso, true), iso: t.iso, session: t.session,
    rate24: t.rate24, rate22: t.rate22, rate21: t.rate21 || Math.round((t.rate24 * 21 / 24) * 10) / 10, rate18: t.rate18, silver: t.silver || 0,
    history: rows.slice(-7).map((d) => ({ date: fmt(d.iso, false), rate24: d.rate24, rate22: d.rate22, rate18: d.rate18 })),
  };
};

async function get(url, ms = 8000) {
  try {
    const r = await fetch(url, {
      headers: { 'user-agent': 'Mozilla/5.0 (compatible; ArthavardhanGold-rates/1.0)' },
      signal: AbortSignal.timeout(ms), cache: 'no-store',
    });
    return r.ok ? await r.text() : null;
  } catch (e) { return null; }
}

async function handler(req, res) {
  const today = todayIST();
  const sheetText = /^https?:\/\//.test(SHEET_URL) ? await get(sheetCsvUrl(SHEET_URL), 6000) : null;
  const sheet = sheetText ? parseSheet(sheetText).filter((r) => r.iso <= today) : [];
  let out = null;

  if (sheet.length && sheet[sheet.length - 1].iso === today) out = build(sheet, 'sheet');
  if (!out) {
    if (Date.now() - ibjaCache.at > 5 * 60e3 || !ibjaCache.rows.length) {
      const html = await get(`${IBJA_URL}?t=${Date.now()}`);
      const rows = html ? parseIbja(html) : [];
      if (rows.length) ibjaCache = { at: Date.now(), rows };
    }
    if (ibjaCache.rows.length) out = build(ibjaCache.rows, 'ibja');
  }
  if (!out && sheet.length) out = build(sheet, 'sheet-latest');
  if (!out) {
    try {
      const host = req.headers['x-forwarded-host'] || req.headers.host;
      const j = JSON.parse((await get(`https://${host}/rates.json`)) || 'null');
      if (j && j.rate24) out = { ...j, source: 'backup' };
    } catch (e) {}
  }

  res.setHeader('Cache-Control', 'public, s-maxage=10, stale-while-revalidate=20');
  if (!out) return res.status(503).json({ error: 'Gold rates are unavailable right now.' });
  out.updated = new Date().toISOString();
  res.status(200).json(out);
}

module.exports = handler;
module.exports.parseSheet = parseSheet;
module.exports.parseIbja = parseIbja;
module.exports.toISO = toISO;
module.exports.sheetCsvUrl = sheetCsvUrl;
