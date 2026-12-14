// Events Pulse data endpoint (formerly Director's Pulse).
// Checks the password, then fetches the Apps Script API with the secret key.
// Netlify environment variables:
//   DASH_PASSWORD, PULSE_API_URL, PULSE_API_KEY   (required)
//   OPS_PASSWORD                                   (optional) ops team login, no money
//   PILOT_PASSWORD                                 (optional) Marwah + Seb test login: everything + Slack
//   SLACK_BOT_TOKEN                                (optional) xoxb-... from the Events Pulse Slack app
//   SLACK_INVITE_EMAILS                            (optional) comma list, invited to every channel the tool creates
//   ANTHROPIC_API_KEY                              (optional) for the Summarize button on a Slack channel
//
// Login: the password is sent once (?login=1) and swapped for a signed token, so no device stores a password.
// Tokens are role.expiryMs.signature, signed with PULSE_API_KEY + that role's password: changing a password
// in Netlify logs out every device that used the old one. 30 days with remember me, 12 hours without.
//
// Three logins:
//   DASH_PASSWORD  -> leadership: everything
//   OPS_PASSWORD   -> ops team: every dollar amount, payment, discount, Money tab and Menu tab removed HERE, on the server
//   PILOT_PASSWORD -> leadership view (Slack is now on every login; ops can read and summarize but not create channels)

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
  // SLACK_INVITE_EMAILS can be separated by commas, semicolons or spaces; SLACK_INVITE_EMAIL_1, _2 ... also work
  const extra = Object.keys(process.env).filter(k => /^SLACK_INVITE_EMAIL_\d+$/.test(k)).map(k => process.env[k]);
  const emails = [process.env.SLACK_INVITE_EMAILS || ''].concat(extra).join(' ').split(/[\s,;]+/).map(s => s.trim()).filter(s => s.indexOf('@') > 0);
  const users = [];
  for (const em of emails) {
    try { users.push((await slack('users.lookupByEmail', { email: em })).user.id); } catch (e) { /* not in this workspace yet */ }
  }
  if (users.length) { try { await slack('conversations.invite', { channel: ch.id, users: users.join(',') }, true); } catch (e) { /* already in */ } }
  return { id: ch.id, name: ch.name };
}
// What the dashboard and the summary need to know about an attachment
function fileInfo(f) {
  const tr = f.transcription && f.transcription.preview && f.transcription.preview.content;
  const kind = /^image\//.test(f.mimetype || '') ? 'image' : /^(audio|video)\//.test(f.mimetype || '') || f.subtype === 'slack_audio' ? 'audio'
    : /pdf/.test(f.mimetype || '') ? 'pdf' : 'doc';
  return { id: f.id, name: f.name || f.title || 'file', kind: kind, mime: f.mimetype || '', size: f.size || 0,
    link: f.permalink || '', thumb: !!(f.thumb_360 || f.thumb_480), transcript: tr || '', preview: (f.preview || f.plain_text || '').slice(0, 4000) };
}
// Download a Slack file with the bot token (Slack files are private), as base64
async function slackFileBytes(id, thumb) {
  const token = process.env.SLACK_BOT_TOKEN;
  const info = (await slack('files.info', { file: String(id).replace(/[^A-Z0-9]/gi, '') })).file;
  const url = thumb ? (info.thumb_720 || info.thumb_480 || info.thumb_360 || info.url_private) : info.url_private;
  const res = await fetch(url, { headers: { Authorization: 'Bearer ' + token } });
  if (!res.ok) throw new Error('Could not download ' + info.name);
  const buf = Buffer.from(await res.arrayBuffer());
  const mime = thumb && url !== info.url_private ? 'image/' + (/\.png($|\?)/i.test(url) ? 'png' : 'jpeg') : (info.mimetype || 'application/octet-stream');
  if (/text\/html/.test(res.headers.get('content-type') || '')) throw new Error('Slack sent a login page: add the files:read permission to the Slack app and reinstall it');
  return { mime: mime, data: buf.toString('base64'), bytes: buf.length, name: info.name };
}

async function slackHistory(channel, limit) {
  const ch = String(channel || '').replace(/[^A-Z0-9]/gi, '');
  const j = await slack('conversations.history', { channel: ch, limit: String(limit || 100) });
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
    msgs.push({ who: who, ts: Number(m.ts) * 1000, raw: m.ts, at: Number((m.edited && m.edited.ts) || m.ts) * 1000, text: m.text || '', files: (m.files || []).map(fileInfo), bot: !!m.bot_id });
  }
  msgs.reverse();   // oldest first, like Slack
  // The latest "Events Pulse summary" the bot posted is the shared summary every login sees
  const isSum = m => m.bot && /^Events Pulse summary/.test(m.text);
  const sums = msgs.filter(isSum);
  let last = sums[sums.length - 1];
  if (!last) {
    // Older than the messages we fetched: the summary is pinned, so look there (needs pins:read; skipped if not granted)
    try {
      const p = (await slack('pins.list', { channel: ch })).items || [];
      const pm = p.map(i => i.message).filter(x => x && x.bot_id && /^Events Pulse summary/.test(x.text || ''))[0];
      if (pm) last = { text: pm.text, ts: Number(pm.ts) * 1000, raw: pm.ts, at: Number((pm.edited && pm.edited.ts) || pm.ts) * 1000 };
    } catch (e) { /* no pins permission yet */ }
  }
  return { channel: ch, messages: msgs.filter(m => !isSum(m)), extraSummaries: sums.slice(0, -1).map(m => m.raw),
    summary: last ? { text: last.text.replace(/^Events Pulse summary[^\n]*\n/, ''), ts: last.ts, raw: last.raw, at: last.at, head: last.text.split('\n')[0] } : null };
}

// Claude reads the whole channel and pulls out what matters, checked against what Tripleseat says now
async function slackSummary(q) {
  const key = process.env.ANTHROPIC_API_KEY;
  if (!key) throw new Error('ANTHROPIC_API_KEY is not set in Netlify');
  const h = await slackHistory(q.channel, 400);
  if (!h.messages.length) return { summary: 'No messages in this channel yet.', count: 0 };
  // Nothing new since the last summary: keep it, don't spend a Claude call or touch the channel
  if (h.summary && !h.messages.some(m => !m.bot && m.ts > h.summary.at)) return { summary: h.summary.text, count: h.messages.length, unchanged: true };
  const day = ts => new Date(ts).toLocaleString('en-US', { timeZone: 'America/Chicago', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
  const att = f => f.kind === 'audio' ? (f.transcript ? '[voice note transcript: ' + f.transcript + ']' : '[voice note ' + f.name + ', no transcript: someone should listen to it]')
    : f.kind === 'image' ? '[image ' + f.name + ', attached below]'
    : f.kind === 'pdf' ? '[PDF ' + f.name + ', attached below]'
    : '[file ' + f.name + (f.preview ? ', preview text: ' + f.preview.slice(0, 1500) : ', no preview text') + ']';
  const transcript = h.messages.map(m => '[' + day(m.ts) + '] ' + m.who + ': ' + m.text + m.files.map(f => ' ' + att(f)).join('')).join('\n').slice(-60000);
  // Images and PDFs go to Claude too (newest first, capped so one call stays small)
  const blocks = [];
  const files = [].concat(...h.messages.map(m => m.files)).reverse();
  let imgs = 0, pdfs = 0;
  for (const f of files) {
    try {
      if (f.kind === 'image' && imgs < 4) {
        const b = await slackFileBytes(f.id, true);
        if (b.bytes < 3.5e6 && /image\/(jpeg|png|gif|webp)/.test(b.mime)) { blocks.push({ type: 'text', text: 'Image: ' + f.name }, { type: 'image', source: { type: 'base64', media_type: b.mime, data: b.data } }); imgs++; }
      } else if (f.kind === 'pdf' && pdfs < 1 && f.size < 4e6) {
        const b = await slackFileBytes(f.id, false);
        blocks.push({ type: 'document', source: { type: 'base64', media_type: 'application/pdf', data: b.data }, title: f.name }); pdfs++;
      }
    } catch (e) { /* skip a file we can't read; the summary still names it */ }
  }
  const facts = ['Event: ' + (q.name || ''), 'Date: ' + (q.date || ''), 'Tripleseat guest count: ' + (q.guests || 'not set'),
    'Tripleseat guaranteed count: ' + (q.guaranteed || 'not set'), 'Tripleseat times: ' + (q.start || '?') + ' to ' + (q.end || '?')].join('\n');
  const res = await fetch('https://api.anthropic.com/v1/messages', {
    method: 'POST',
    headers: { 'x-api-key': key, 'anthropic-version': '2023-06-01', 'content-type': 'application/json' },
    body: JSON.stringify({
      model: process.env.ANTHROPIC_MODEL || 'claude-haiku-5-5',
      max_tokens: 900,
      system: 'You summarize an event team\'s Slack channel for a catering and venue company. Be short and specific: names, numbers, times. ' +
        'Read any attached images and PDFs (floor plans, notes, menus, load lists, screenshots) and use what they say. ' +
        'Plain text only: no markdown, no # signs, no bold, no em dashes. Write exactly these three heading lines, each alone on its line, each followed by short lines starting with "- ", and "- None" if empty:\n' +
        'Decided\nStill open\nPut in Tripleseat\n' +
        'Under "Put in Tripleseat" list anything agreed in chat that changes the event record (guest counts, times, menu, staffing, bar, rentals, vendors), ' +
        'and flag any number in chat that disagrees with the Tripleseat facts given. Latest message wins when people changed their minds.',
      messages: [{ role: 'user', content: [{ type: 'text', text: 'Tripleseat right now:\n' + facts + '\n\nSlack channel, oldest first:\n' + transcript }].concat(blocks) }],
    }),
  });
  const j = await res.json();
  if (!res.ok) throw new Error('Claude: ' + ((j.error && j.error.message) || res.status));
  const summary = (j.content || []).map(c => c.text || '').join('').trim().replace(/^#+\s*/gm, '').replace(/\*\*/g, '');
  const when = new Date().toLocaleString('en-US', { timeZone: 'America/Chicago', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
  // One summary per channel: the first one is posted and pinned, every later one edits that same message.
  // So the chat never fills up with summaries, and Slack users find it under the channel's pins.
  const text = 'Events Pulse summary · ' + when + ' · ' + h.messages.length + (h.messages.length === 1 ? ' message' : ' messages') + (q.by ? ' · asked by ' + String(q.by).slice(0, 40) : '') + '\n' + summary;
  let keep = h.summary && h.summary.raw;
  try {
    if (keep) await slack('chat.update', { channel: h.channel, ts: keep, text: text }, true);
    else {
      keep = (await slack('chat.postMessage', { channel: h.channel, text: text, unfurl_links: false }, true)).ts;
      try { await slack('pins.add', { channel: h.channel, timestamp: keep }, true); } catch (e) { /* needs pins:write */ }
    }
  } catch (e) { /* the summary still shows on this screen */ }
  // Clean up the extra summary posts made before this change
  for (const ts of (h.extraSummaries || [])) { if (ts !== keep) { try { await slack('chat.delete', { channel: h.channel, ts: ts }, true); } catch (e) {} } }
  return { summary: summary, count: h.messages.length };
}

// ---------- login tokens ----------
const ROLES = ['admin', 'pilot', 'ops'];
const rolePassword = role => ({ admin: process.env.DASH_PASSWORD, pilot: process.env.PILOT_PASSWORD, ops: process.env.OPS_PASSWORD })[role] || '';
function sign(payload, role) {
  return crypto.createHmac('sha256', process.env.PULSE_API_KEY + '|' + rolePassword(role)).update(payload).digest('base64url');
}
function makeToken(role, exp) {
  const payload = role + '.' + Math.round(exp);
  return payload + '.' + sign(payload, role);
}
function checkToken(tok) {
  const parts = String(tok).split('.');
  if (parts.length !== 3) return '';
  const role = ROLES.indexOf(parts[0]) >= 0 ? parts[0] : '';
  if (!role || !rolePassword(role) || !(Number(parts[1]) > Date.now())) return '';   // a role whose password isn't set has no valid tokens
  return same(parts[2], sign(parts[0] + '.' + parts[1], role)) ? role : '';
}
function roleForPassword(pw) {
  // compare against every password so timing doesn't reveal which one matched
  const hits = ROLES.map(r => !!rolePassword(r) && same(pw, rolePassword(r)));
  const i = hits.indexOf(true);
  return i >= 0 ? ROLES[i] : '';
}

exports.handler = async (event) => {
  const { DASH_PASSWORD, PULSE_API_URL, PULSE_API_KEY } = process.env;
  if (!DASH_PASSWORD || !PULSE_API_URL || !PULSE_API_KEY) {
    return reply(500, { error: 'Site is missing its settings. Check the Netlify environment variables.' });
  }

  const q = event.queryStringParameters || {};
  const pw = event.headers['x-pulse-password'] || '';
  const tok = event.headers['x-pulse-token'] || '';
  // a password still works on every call, so nothing breaks while devices switch over to tokens
  const role = pw ? roleForPassword(pw) : tok ? checkToken(tok) : '';
  if (!role) {
    await new Promise(r => setTimeout(r, 400)); // slow down guessing
    return reply(401, { error: pw ? 'Wrong password' : 'Please log in again' });
  }
  if (q.login === '1') {
    const days = q.remember === '1' ? 30 : 0.5;
    return reply(200, { token: makeToken(role, Date.now() + days * 864e5), role: role });
  }

  // Slack calls: pilot login only
  if (q.slack) {
    if (q.slack === 'create' && role === 'ops') return reply(403, { error: 'Ask Marwah or Seb to create the channel' });
    try {
      if (q.slack === 'list') return reply(200, { channels: await slackChannels() });
      if (q.slack === 'create') return reply(200, { channel: await slackCreate(q) });
      if (q.slack === 'history') return reply(200, await slackHistory(q.channel));
      if (q.slack === 'summary') return reply(200, await slackSummary(q));
      if (q.slack === 'file') { const b = await slackFileBytes(q.file, q.thumb === '1'); if (b.bytes > 5e6) throw new Error('File too big to show here, open it in Slack'); return reply(200, b); }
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
    const slackReady = !!process.env.SLACK_BOT_TOKEN;
    if (role === 'ops') return reply(200, Object.assign(opsPayload(data), q.id ? {} : { slackReady: slackReady }));
    if (q.id) return reply(200, text);
    data.role = role; data.slackReady = slackReady;
    return reply(200, data);
  } catch (e) {
    return reply(502, { error: 'Could not reach the data: ' + e.message });
  }
};
