// Director's Pulse data endpoint.
// Checks the password, then fetches the Apps Script API with the secret key.
// Netlify environment variables: DASH_PASSWORD, PULSE_API_URL, PULSE_API_KEY, and OPS_PASSWORD (optional)
//
// Two logins:
//   DASH_PASSWORD -> leadership: everything, as before
//   OPS_PASSWORD  -> ops team: events, staffing, menus and checklists. Every dollar amount, payment,
//                    discount, the Money tab and the Menu tab are removed HERE, on the server,
//                    so they never reach the ops person's browser.

const crypto = require('crypto');

function same(a, b) {
  const x = Buffer.from(String(a));
  const y = Buffer.from(String(b));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}

const reply = (code, obj) => ({
  statusCode: code,
  headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' },
  body: typeof obj === 'string' ? obj : JSON.stringify(obj),
});

// ---------- ops view: strip money ----------
const MONEY_FIELDS = ['total', 'paid', 'balance', 'nextDue', 'nextAmount', 'overdue', 'discount', 'discountPct', 'discountLines',
  'payments', 'depositRequired'];
const MONEY_FLAG = /\$|overdue|overpaid|nothing paid|owed|discount|payment|deposit/i;
const MONEY_DOC = /invoice|contract|proposal|payment|receipt/i;

function opsFlags(flags) {
  return (flags || []).filter(f => f.kind === 'ops' || !MONEY_FLAG.test(f.text || ''));
}
function opsEvent(e) {
  const o = Object.assign({}, e);
  MONEY_FIELDS.forEach(k => { delete o[k]; });
  o.flags = opsFlags(e.flags);
  if (Array.isArray(o.lines)) o.lines = o.lines.map(l => [l[0], l[1], l[2]]);            // category, description, quantity only
  if (Array.isArray(o.docLinks)) o.docLinks = o.docLinks.filter(l => !MONEY_DOC.test(String(l[0])));
  return o;
}
function opsPayload(data) {
  if (data.id || data.name && !data.events) return Object.assign(opsEvent(data), { role: 'ops' });   // ?id= detail
  const events = (data.events || []).map(opsEvent);
  const counted = events.filter(e => e.bucket !== 'Tasting');
  const red = counted.filter(e => e.flags.some(f => f.level === 'red')).length;
  const amber = counted.filter(e => !e.flags.some(f => f.level === 'red') && e.flags.some(f => f.level === 'amber')).length;
  const s = data.summary || {};
  return {
    role: 'ops',
    generatedAt: data.generatedAt, dataPulledAt: data.dataPulledAt, today: data.today, through: data.through,
    summary: { events: s.events, tastings: s.tastings, byGroup: s.byGroup, red: red, amber: amber },
    events: events,
    checklist: data.checklist || null,   // Seb's task list for the team packets (no money in it)
    // search rows: [id, name, date, group, bucket, status, manager, total, account, contact] -> total blanked
    search: (data.search || []).map(r => [r[0], r[1], r[2], r[3], r[4], r[5], r[6], 0, r[8], r[9]]),
  };
}

exports.handler = async (event) => {
  const { DASH_PASSWORD, OPS_PASSWORD, PULSE_API_URL, PULSE_API_KEY } = process.env;
  if (!DASH_PASSWORD || !PULSE_API_URL || !PULSE_API_KEY) {
    return reply(500, { error: 'Site is missing its settings. Check the Netlify environment variables.' });
  }

  const pw = event.headers['x-pulse-password'] || '';
  let role = null;
  if (same(pw, DASH_PASSWORD)) role = 'admin';
  else if (OPS_PASSWORD && same(pw, OPS_PASSWORD)) role = 'ops';
  if (!role) {
    await new Promise(r => setTimeout(r, 400)); // slow down guessing
    return reply(401, { error: 'Wrong password' });
  }

  const q = event.queryStringParameters || {};
  const fresh = q.fresh === '1' ? '&fresh=1' : '';
  const id = q.id ? '&id=' + encodeURIComponent(String(q.id).replace(/[^0-9]/g, '')) : '';
  const url = PULSE_API_URL + '?key=' + encodeURIComponent(PULSE_API_KEY) + fresh + id;

  try {
    const res = await fetch(url, { redirect: 'follow' });
    const text = await res.text();
    if (!res.ok || text.trim().startsWith('<')) {
      return reply(502, { error: 'Could not reach the data. Check the Apps Script deployment.' });
    }
    const data = JSON.parse(text);
    if (data.error) return reply(502, { error: 'Data source said: ' + data.error });
    if (role === 'ops') return reply(200, opsPayload(data));
    return reply(200, text);
  } catch (e) {
    return reply(502, { error: 'Could not reach the data: ' + e.message });
  }
};
