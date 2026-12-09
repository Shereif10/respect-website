/**
 * RESPECT contact endpoint for respect-solutions.com: receives the website form and sends it with Resend.
 * No dependencies (Node 18+ has fetch). Runs under pm2 on the Respect.cloud VPS; nginx proxies
 * POST /api/contact to it (location block in /etc/nginx/conf.d/respect-solutions.conf only).
 *
 * Environment (keep the key out of the repo — e.g. /home/respectweb/apps/respect-contact/.env, chmod 600):
 *   RESEND_API_KEY   Resend API key (re_…)
 *   CONTACT_TO       where requests go, comma-separated (e.g. info@respect-solutions.com)
 *   CONTACT_FROM     verified sender, e.g. "RESPECT Website <website@respect-solutions.com>"
 *   PORT             default 3010 (listens on 127.0.0.1 only)
 *
 *   node contact.mjs   (reads .env next to this file)
 */
import http from 'node:http';
import fs from 'node:fs';

// Node 18 has no --env-file: read KEY=value lines from .env next to this file (existing env wins).
const envFile = new URL('./.env', import.meta.url);
if (fs.existsSync(envFile)) {
  for (const line of fs.readFileSync(envFile, 'utf8').split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Z_]+)\s*=\s*(.*)\s*$/);
    if (m && !(m[1] in process.env)) process.env[m[1]] = m[2].replace(/^(['"])(.*)\1$/, '$2');
  }
}

const PORT = Number(process.env.PORT ?? 3010);
const { RESEND_API_KEY, CONTACT_TO, CONTACT_FROM } = process.env;
if (!RESEND_API_KEY || !CONTACT_TO || !CONTACT_FROM) {
  console.error('Missing RESEND_API_KEY, CONTACT_TO or CONTACT_FROM');
  process.exit(1);
}

const ALLOWED_ORIGINS = new Set(['https://respect-solutions.com', 'https://www.respect-solutions.com']);
const MAX_BODY = 32 * 1024;
const PHONE = /^\+?[\d\s()-]{8,20}$/;

// Simple per-IP rate limit: 5 requests / 10 minutes.
const hits = new Map();
const limited = (ip) => {
  const now = Date.now();
  const list = (hits.get(ip) ?? []).filter((t) => now - t < 10 * 60 * 1000);
  list.push(now);
  hits.set(ip, list);
  return list.length > 5;
};

const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const clip = (v, n) => String(v ?? '').trim().slice(0, n);

function send(res, status, body) {
  res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(body));
}

async function handle(req, res) {
  if (req.method !== 'POST' || !req.url?.startsWith('/api/contact')) return send(res, 404, { success: false });
  const origin = req.headers.origin;
  if (origin && !ALLOWED_ORIGINS.has(origin)) return send(res, 403, { success: false });
  const ip = String(req.headers['x-real-ip'] ?? req.headers['x-forwarded-for'] ?? req.socket.remoteAddress ?? '').split(',')[0].trim();
  if (limited(ip)) return send(res, 429, { success: false, error: 'Too many requests' });

  // Collect bytes and decode once, so multi-byte UTF-8 (Arabic, dashes) is never split across chunks.
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > MAX_BODY) return send(res, 413, { success: false });
    chunks.push(chunk);
  }
  const raw = Buffer.concat(chunks).toString('utf8');
  let data;
  try {
    data = JSON.parse(raw);
  } catch {
    return send(res, 400, { success: false });
  }
  // Honeypot: bots tick the hidden box — pretend success, send nothing.
  if (data.botcheck) return send(res, 200, { success: true });

  const f = {
    fullName: clip(data.fullName, 120),
    phone: clip(data.phone, 30),
    whatsapp: clip(data.whatsapp, 30),
    service: clip(data.service, 120),
    details: clip(data.details, 2000),
    form_source: clip(data.form_source, 120),
    page_url: clip(data.page_url, 500),
    locale: clip(data.locale, 5),
  };
  if (f.fullName.length < 2 || !PHONE.test(f.phone) || (f.whatsapp && !PHONE.test(f.whatsapp)) || !f.service) {
    return send(res, 422, { success: false, error: 'Invalid fields' });
  }

  const rows = [
    ['Name', f.fullName],
    ['Phone', f.phone],
    ['WhatsApp', f.whatsapp || '—'],
    ['Service', f.service],
    ['Sent from', f.form_source || '—'],
    ['Page', f.page_url || '—'],
    ['Language', f.locale || '—'],
    ['Details', f.details || '—'],
  ];
  const html = `<h2>New call request — ${esc(f.fullName)}</h2><table cellpadding="6" style="border-collapse:collapse;font-family:sans-serif">${rows
    .map(([k, v]) => `<tr><td style="color:#686868;vertical-align:top"><b>${k}</b></td><td style="white-space:pre-wrap">${esc(v)}</td></tr>`)
    .join('')}</table>`;
  const text = rows.map(([k, v]) => `${k}: ${v}`).join('\n');

  try {
    const r = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: { Authorization: `Bearer ${RESEND_API_KEY}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        from: CONTACT_FROM,
        to: CONTACT_TO.split(',').map((s) => s.trim()),
        subject: `New call request — ${f.fullName} — ${f.form_source || 'Website'}`,
        html,
        text,
      }),
    });
    if (!r.ok) {
      console.error('Resend error', r.status, await r.text().catch(() => ''));
      return send(res, 502, { success: false });
    }
    return send(res, 200, { success: true });
  } catch (e) {
    console.error('Resend request failed', e);
    return send(res, 502, { success: false });
  }
}

http
  .createServer((req, res) => {
    handle(req, res).catch((e) => {
      console.error(e);
      send(res, 500, { success: false });
    });
  })
  .listen(PORT, '127.0.0.1', () => console.log(`contact endpoint on 127.0.0.1:${PORT}`));
