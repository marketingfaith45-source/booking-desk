const crypto = require('crypto');
const { ImapFlow } = require('imapflow');
const { simpleParser } = require('mailparser');
const SB = process.env.SUPABASE_URL, KEY = process.env.SUPABASE_SERVICE_KEY, PW = process.env.APP_PASSWORD || '';

async function sb(path, opt = {}) {
  const r = await fetch(`${SB}/rest/v1/${path}`, { ...opt, headers: { apikey: KEY, Authorization: `Bearer ${KEY}`, 'Content-Type': 'application/json', Prefer: 'return=representation,resolution=merge-duplicates', ...(opt.headers || {}) } });
  const t = await r.text(); if (!r.ok) throw new Error(`Database: ${t.slice(0, 200)}`); return t ? JSON.parse(t) : null;
}
const getSet = async (k, d) => { const r = await sb(`desk_settings?key=eq.${k}&select=value`); return r[0] ? r[0].value : d; };
const putSet = (k, v) => sb('desk_settings', { method: 'POST', body: JSON.stringify({ key: k, value: v }) });

const DEF_TPL = [
  { key: 'confirm', label: 'Booking confirmed', text: 'Hi {first}, thank you for booking a call with ORDERE. We will call you on {date} at {time}. Talk soon!' },
  { key: 'reminder', label: 'Reminder before call', text: 'Hi {first}, just a reminder: we will call you today at {time} about your online ordering. Is this still a good time?' },
  { key: 'missed', label: 'Missed call', text: 'Hi {first}, we tried to call you just now but could not reach you. When is a good time to call back?' },
  { key: 'followup', label: 'After the call', text: 'Hi {first}, thank you for your time today. Here is the link we talked about: https://ordere.com' },
];
const PRESET = { gmail: ['imap.gmail.com', 993], outlook: ['outlook.office365.com', 993], yahoo: ['imap.mail.yahoo.com', 993] };

/* ---------- Calendly email parsing ---------- */
function pick(body, labels) {
  for (const l of labels) {
    const m = body.match(new RegExp('^[ \\t]*' + l + '[ \\t]*(?::[ \\t]*\\n?|\\n)[ \\t]*(\\S.*)$', 'im'));
    if (m && m[1].trim()) return m[1].trim();
  }
  return '';
}
function parseWhen(s) {
  if (!s) return null;
  const t = s.match(/(\d{1,2}):(\d{2})\s*(am|pm)?/i);
  const d = new Date(s.replace(/\(.*?\)/g, '').replace(/^.*?-\s*/, '').replace(/^\w+day,?\s*/i, '') + ' 12:00 UTC');
  if (isNaN(d) || !t) return null;
  let h = +t[1]; if (t[3]) h = h % 12 + (/pm/i.test(t[3]) ? 12 : 0);
  // UK time: convert London wall-clock to UTC
  const guess = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate(), h, +t[2]);
  const off = new Date(guess).toLocaleString('en-GB', { timeZone: 'Europe/London', hour: '2-digit', hour12: false });
  return new Date(guess - ((+off - h + 24) % 24) * 3600e3);
}
function parseDetails(body) {
  const lines = body.split('\n').map(l => l.trim());
  const stop = /^(view event|cancel|reschedule|sent from|pro tip|powered by|download|get the|this email|you are receiving|manage notifications|\[|https?:)/i;
  let i = lines.findIndex(l => /^questions\s*:?$/i.test(l));
  let out = [];
  if (i >= 0) { for (let j = i + 1; j < lines.length && !stop.test(lines[j]); j++) out.push(lines[j]); }
  const loc = pick(body, ['Location']);
  const desc = pick(body, ['Description', 'Additional Info', 'Please share anything that will help prepare for our meeting.']);
  let t = out.join('\n').replace(/\n{3,}/g, '\n\n').trim();
  if (desc && !t.includes(desc)) t = (t ? t + '\n\n' : '') + desc;
  if (loc) t = (t ? t + '\n\n' : '') + 'Location: ' + loc;
  return t.slice(0, 2000);
}
function parseCalendly(body, subj) {
  body = body.replace(/\r/g, '');
  const when = pick(body, ['Event Date/Time', 'Date/Time', 'When']);
  let phone = pick(body, ['Phone Number', 'Phone', 'Mobile', 'Mobile Number', 'Text Reminder Number', 'WhatsApp', 'Location']);
  phone = (phone.match(/\+?[\d\s()-]{9,}/) || [''])[0].replace(/[^\d+]/g, '');
  const st = parseWhen(when);
  return {
    name: pick(body, ['Invitee', 'Invitee Name', 'Name']),
    email: (pick(body, ['Invitee Email', 'Email']).match(/[\w.+-]+@[\w.-]+/) || [''])[0],
    phone, business: pick(body, ['Business Name', 'Restaurant Name', 'Company', 'Restaurant', 'Business']),
    details: parseDetails(body),
    event: pick(body, ['Event Type', 'Event Name']) || subj.replace(/^.*?:\s*/, '').slice(0, 120),
    start_at: st ? st.toISOString() : null, start_text: st ? null : when,
  };
}

/* ---------- email sync (IMAP) ---------- */
async function syncEmail() {
  const cfg = await getSet('email', null);
  if (!cfg || !cfg.user || !cfg.pass) return { connected: false };
  const [host, port] = cfg.host ? [cfg.host, +cfg.port || 993] : PRESET[cfg.provider] || PRESET.gmail;
  const c = new ImapFlow({ host, port, secure: true, auth: { user: cfg.user, pass: cfg.pass }, logger: false });
  let added = 0, cancelled = 0;
  await c.connect();
  try {
    await c.mailboxOpen('INBOX', { readOnly: true });
    const since = new Date(Date.now() - 30 * 864e5);
    const uids = (await c.search({ since, or: [{ from: 'calendly' }, { body: 'calendly' }] }, { uid: true })) || [];
    const last = cfg.last_uid || 0;
    const todo = uids.filter(u => u > last).slice(-60);
    for (const uid of todo) {
      const msg = await c.fetchOne(String(uid), { source: true }, { uid: true });
      const m = await simpleParser(msg.source);
      const subj = m.subject || '', body = m.text || (m.html || '').replace(/<br\s*\/?>/gi, '\n').replace(/<\/(p|div|tr|td|h\d)>/gi, '\n').replace(/<[^>]+>/g, '');
      if (!/calendly/i.test(body + subj + (m.from?.text || ''))) continue;
      const b = parseCalendly(body, subj);
      if (/cancel/i.test(subj)) {
        const q = b.email ? `email=eq.${encodeURIComponent(b.email)}` : `name=eq.${encodeURIComponent(b.name)}`;
        if (b.email || b.name) { await sb(`desk_bookings?${q}&status=neq.Done`, { method: 'PATCH', body: JSON.stringify({ status: 'Cancelled' }) }); cancelled++; }
        continue;
      }
      if (!/new event|scheduled|invitee/i.test(subj + body)) continue;
      const id = 'mail-' + crypto.createHash('md5').update(m.messageId || String(uid)).digest('hex');
      const ex = await sb(`desk_bookings?id=eq.${id}&select=id`);
      if (!ex.length) { await sb('desk_bookings', { method: 'POST', body: JSON.stringify({ id, received: (m.date || new Date()).toISOString(), ...b, status: 'New' }) }); added++; }
      else if (b.details) await sb(`desk_bookings?id=eq.${id}&details=is.null`, { method: 'PATCH', body: JSON.stringify({ details: b.details }) });
    }
    if (todo.length) await putSet('email', { ...cfg, last_uid: Math.max(last, ...todo), last_sync: new Date().toISOString() });
    else await putSet('email', { ...cfg, last_sync: new Date().toISOString() });
  } finally { await c.logout().catch(() => {}); }
  return { connected: true, added, cancelled };
}

/* ---------- automatic WhatsApp (Meta WhatsApp Cloud API) ---------- */
const WA = { token: process.env.WA_TOKEN, phone: process.env.WA_PHONE_ID, confirm: process.env.WA_TPL_CONFIRM, remind: process.env.WA_TPL_REMIND, lang: process.env.WA_LANG || 'en_GB' };
const waReady = () => !!(WA.token && WA.phone);
const waNum = p => { p = String(p || '').replace(/[^\d+]/g, ''); if (p.startsWith('+')) return p.slice(1); if (p.startsWith('00')) return p.slice(2); if (p.startsWith('0')) return '44' + p.slice(1); return p; };
const ukDate = d => new Date(d).toLocaleDateString('en-GB', { weekday: 'long', day: 'numeric', month: 'long', timeZone: 'Europe/London' });
const ukTime = d => new Date(d).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit', timeZone: 'Europe/London' });
async function waSend(to, template, params) {
  const r = await fetch(`https://graph.facebook.com/v21.0/${WA.phone}/messages`, { method: 'POST', headers: { Authorization: `Bearer ${WA.token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ messaging_product: 'whatsapp', to: waNum(to), type: 'template', template: { name: template, language: { code: WA.lang }, components: [{ type: 'body', parameters: params.map(t => ({ type: 'text', text: String(t || '-') })) }] } }) });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(j.error?.message || 'WhatsApp error ' + r.status);
  return j;
}
const stamp = () => new Date().toLocaleString('en-GB', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit', timeZone: 'Europe/London' });
async function autoWhatsApp() {
  if (!waReady()) return { whatsapp: 'not set up' };
  const now = Date.now(), out = { confirm: 0, remind: 0, errors: [] };
  const open = await sb(`desk_bookings?select=*&status=not.in.(Done,Cancelled)&start_at=gte.${new Date(now - 10 * 60e3).toISOString()}&limit=500`);
  for (const b of open) {
    if (!b.phone) continue;
    const first = (b.name || '').split(' ')[0] || 'there', st = Date.parse(b.start_at);
    try {
      if (WA.confirm && !b.auto_confirm_at && now - Date.parse(b.received || 0) < 48 * 36e5) {
        await waSend(b.phone, WA.confirm, [first, ukDate(st), ukTime(st)]);
        const p = { auto_confirm_at: new Date().toISOString(), last_msg: 'Auto: booking confirmed · ' + stamp() };
        if (b.status === 'New') p.status = 'Message sent';
        await sb(`desk_bookings?id=eq.${encodeURIComponent(b.id)}`, { method: 'PATCH', body: JSON.stringify(p) }); out.confirm++;
      }
      if (WA.remind && !b.auto_remind_at && st - now <= 6 * 60e3 && st - now > -3 * 60e3) {
        await waSend(b.phone, WA.remind, [first, ukTime(st)]);
        await sb(`desk_bookings?id=eq.${encodeURIComponent(b.id)}`, { method: 'PATCH', body: JSON.stringify({ auto_remind_at: new Date().toISOString(), last_msg: 'Auto: 5-min reminder · ' + stamp() }) }); out.remind++;
      }
    } catch (e) { out.errors.push(`${b.name}: ${e.message}`); await sb(`desk_bookings?id=eq.${encodeURIComponent(b.id)}`, { method: 'PATCH', body: JSON.stringify({ last_msg: 'Auto WhatsApp failed: ' + e.message.slice(0, 120) }) }).catch(() => {}); }
  }
  return out;
}

/* ---------- auth ---------- */
const tok = () => crypto.createHash('sha256').update('desk:' + PW).digest('hex');
const authed = req => !PW || (req.headers.cookie || '').includes('desk=' + tok());

module.exports = async (req, res) => {
  const send = (c, j, h = {}) => { res.statusCode = c; res.setHeader('Content-Type', 'application/json'); Object.entries(h).forEach(([k, v]) => res.setHeader(k, v)); res.end(JSON.stringify(j)); };
  try {
    if (!SB || !KEY) return send(500, { error: 'Add SUPABASE_URL and SUPABASE_SERVICE_KEY in Vercel' });
    const route = req.query.route, M = req.method, body = typeof req.body === 'string' ? JSON.parse(req.body || '{}') : req.body || {};
    if (route === 'login' && M === 'POST') return body.password === PW ? send(200, { ok: true }, { 'Set-Cookie': `desk=${tok()}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=2592000` }) : send(401, { error: 'Wrong password' });
    if (route === 'cron') {
      const k = process.env.CRON_SECRET;
      if (!k || (req.query.key !== k && req.headers.authorization !== `Bearer ${k}`)) return send(401, { error: 'no' });
      let mail; try { mail = await syncEmail(); } catch (e) { mail = { error: e.message }; }
      return send(200, { mail, wa: await autoWhatsApp() });
    }
    if (!authed(req)) return send(401, { error: 'login' });
    if (route === 'logout') return send(200, { ok: true }, { 'Set-Cookie': 'desk=; Path=/; Max-Age=0' });

    if (route === 'state') {
      const cfg = await getSet('email', null);
      return send(200, { whatsapp_auto: waReady(), email: cfg ? { provider: cfg.provider, user: cfg.user, host: cfg.host || '', connected: !!cfg.pass, last_sync: cfg.last_sync || null, error: cfg.error || null } : null, templates: await getSet('templates', DEF_TPL) });
    }
    if (route === 'bookings') return send(200, await sb('desk_bookings?select=*&order=start_at.asc.nullslast&limit=1000'));
    if (route === 'sync' && M === 'POST') {
      try { const r = await syncEmail(); return send(200, r); }
      catch (e) { const cfg = await getSet('email', null); if (cfg) await putSet('email', { ...cfg, error: e.message, last_sync: new Date().toISOString() }); return send(200, { connected: true, error: e.responseText || e.message }); }
    }
    if (route === 'email-connect' && M === 'POST') {
      const old = await getSet('email', {}) || {};
      const cfg = { provider: body.provider, user: body.user, pass: body.pass && body.pass !== '••••••••' ? body.pass.replace(/\s/g, '') : old.pass, host: body.host || '', port: body.port || 993, last_uid: 0 };
      await putSet('email', cfg);
      try { const r = await syncEmail(); return send(200, { ok: true, ...r }); }
      catch (e) { await putSet('email', { ...cfg, pass: '' }); return send(400, { error: 'Could not log in to the email: ' + (e.responseText || e.message) }); }
    }
    if (route === 'email-disconnect' && M === 'POST') { await putSet('email', null); return send(200, { ok: true }); }
    if (route === 'templates' && M === 'POST') { await putSet('templates', body.templates || DEF_TPL); return send(200, { ok: true }); }
    if (route === 'update' && M === 'POST') {
      const allow = ['status', 'notes', 'last_msg', 'phone', 'name', 'business', 'start_at'], p = {};
      allow.forEach(k => { if (k in body) p[k] = body[k]; });
      return send(200, await sb(`desk_bookings?id=eq.${encodeURIComponent(body.id)}`, { method: 'PATCH', body: JSON.stringify(p) }));
    }
    if (route === 'add' && M === 'POST') {
      const r = { id: 'manual-' + Date.now(), event: 'Added by hand', name: body.name, email: body.email, phone: body.phone, business: body.business, start_at: body.start_at || null, notes: body.notes || '', source: 'manual' };
      return send(200, await sb('desk_bookings', { method: 'POST', body: JSON.stringify(r) }));
    }
    if (route === 'delete' && M === 'POST') { await sb(`desk_bookings?id=eq.${encodeURIComponent(body.id)}`, { method: 'DELETE' }); return send(200, { ok: true }); }
    send(404, { error: 'unknown' });
  } catch (e) { send(500, { error: e.message }); }
};
module.exports.parseCalendly = parseCalendly;
