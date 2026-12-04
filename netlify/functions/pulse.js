// Events Pulse data endpoint (formerly Director's Pulse).
// Checks the password, then fetches the Apps Script API with the secret key.
// Netlify environment variables:
//   DASH_PASSWORD, PULSE_API_URL, PULSE_API_KEY   (required)
//   OPS_PASSWORD                                   (optional) ops team login, no money
//   PILOT_PASSWORD                                 (optional) Marwah + Seb test login: everything + Slack
//   SLACK_BOT_TOKEN                                (optional) xoxb-... from the Events Pulse Slack app
//   SLACK_INVITE_EMAILS                            (optional) comma list, invited to every channel the tool creates
//
// Three logins:
//   DASH_PASSWORD  -> leadership: everything
//   OPS_PASSWORD   -> ops team: every dollar amount, payment, discount, Money tab and Menu tab removed HERE, on the server
//   PILOT_PASSWORD -> leadership view + the Slack test (event channels and their messages)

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

// ---------- Slack (pilot login only) ----------
// Each event's channel carries "EP#<Tripleseat event id>" in its channel description, so the tool can find it again.
async function slack(method, params, post) {
  const token = process.env.SLACK_BOT_TOKEN;
  if (!token) throw new Error('SLACK_BOT_TOKEN is not set in Netlify');
  const url = 'https://slack.com/api/' + method + (post ? '' : '?' + new URLSearchParams(params));
  const res = await fetch(url, post
    ? { method: 'POST', headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json; charset=utf-8' }, body: JSON.stringify(params) }
    : { headers: { Authorization: 'Bearer ' + token } });
  const j = await res.json();
  if (!j.ok) throw new Error('Slack ' + method + ': ' + j.error);
  return j;
}
async function slackChannels() {
  const out = {};
  let cursor = '';
  do {
    const j = await slack('conversations.list', { types: 'public_channel', exclude_archived: 'true', limit: '1000', cursor: cursor });
    (j.channels || []).forEach(c => {
      const m = String((c.purpose && c.purpose.value) || '').match(/EP#(\d+)/);
      if (m) out[m[1]] = { id: c.id, name: c.name };
    });
    cursor = (j.response_metadata && j.response_metadata.next_cursor) || '';
  } while (cursor);
  return out;
}
const slug = s => String(s || '').toLowerCase().replace(/&/g, 'and').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
async function slackCreate(q) {
  const id = String(q.id || '').replace(/[^0-9]/g, '');
  if (!id) throw new Error('Missing event id');
  const existing = (await slackChannels())[id];
  if (existing) return existing;
  const d = String(q.date || '');                    // YYYY-MM-DD
  const venue = { astorian: 'ast', lt: 'lt', jackson: 'jco' }[q.group] || slug(q.group).slice(0, 6) || 'ev';
  const base = (d.slice(5, 7) + d.slice(8, 10) + '-' + slug(q.name).slice(0, 50) + '-' + venue).replace(/-+/g, '-').slice(0, 78);
  let made;
  try { made = await slack('conversations.create', { name: base }, true); }
  catch (e) {
    if (!/name_taken/.test(e.message)) throw e;
    made = await slack('conversations.create', { name: (base.slice(0, 70) + '-' + id.slice(-5)) }, true);
  }
  const ch = made.channel;
  await slack('conversations.setPurpose', { channel: ch.id, purpose: 'Events Pulse EP#' + id + ' · ' + String(q.name || '').slice(0, 120) + ' · ' + d }, true);
  const emails = String(process.env.SLACK_INVITE_EMAILS || '').split(',').map(s => s.trim()).filter(Boolean);
  const users = [];
  for (const em of emails) {
    try { users.push((await slack('users.lookupByEmail', { email: em })).user.id); } catch (e) { /* not in this workspace yet */ }
  }
  if (users.length) { try { await slack('conversations.invite', { channel: ch.id, users: users.join(',') }, true); } catch (e) { /* already in */ } }
  return { id: ch.id, name: ch.name };
}
async function slackHistory(channel) {
  const ch = String(channel || '').replace(/[^A-Z0-9]/gi, '');
  const j = await slack('conversations.history', { channel: ch, limit: '40' });
  const names = {};
  const msgs = [];
  for (const m of (j.messages || [])) {
    if (m.subtype && m.subtype !== 'bot_message' && m.subtype !== 'file_share') continue;   // skip joins, purpose changes
    let who = m.username || '';
    if (m.user) {
      if (!names[m.user]) {
        try { const u = (await slack('users.info', { user: m.user })).user; names[m.user] = (u.profile && (u.profile.display_name || u.profile.real_name)) || u.name; }
        catch (e) { names[m.user] = 'someone'; }
      }
      who = names[m.user];
    }
    msgs.push({ who: who, ts: Number(m.ts) * 1000, text: m.text || '', files: (m.files || []).map(f => f.name) });
  }
  return { channel: ch, messages: msgs.reverse() };   // oldest first, like Slack
}

exports.handler = async (event) => {
  const { DASH_PASSWORD, OPS_PASSWORD, PILOT_PASSWORD, PULSE_API_URL, PULSE_API_KEY } = process.env;
  if (!DASH_PASSWORD || !PULSE_API_URL || !PULSE_API_KEY) {
    return reply(500, { error: 'Site is missing its settings. Check the Netlify environment variables.' });
  }

  const pw = event.headers['x-pulse-password'] || '';
  let role = null;
  if (same(pw, DASH_PASSWORD)) role = 'admin';
  else if (PILOT_PASSWORD && same(pw, PILOT_PASSWORD)) role = 'pilot';
  else if (OPS_PASSWORD && same(pw, OPS_PASSWORD)) role = 'ops';
  if (!role) {
    await new Promise(r => setTimeout(r, 400)); // slow down guessing
    return reply(401, { error: 'Wrong password' });
  }

  const q = event.queryStringParameters || {};

  // Slack calls: pilot login only
  if (q.slack) {
    if (role !== 'pilot') return reply(403, { error: 'Slack is only on the pilot login' });
    try {
      if (q.slack === 'list') return reply(200, { channels: await slackChannels() });
      if (q.slack === 'create') return reply(200, { channel: await slackCreate(q) });
      if (q.slack === 'history') return reply(200, await slackHistory(q.channel));
      return reply(400, { error: 'Unknown Slack request' });
    } catch (e) { return reply(502, { error: e.message }); }
  }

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
    if (role === 'pilot') { data.role = 'pilot'; data.slackReady = !!process.env.SLACK_BOT_TOKEN; return reply(200, data); }
    return reply(200, text);
  } catch (e) {
    return reply(502, { error: 'Could not reach the data: ' + e.message });
  }
};
