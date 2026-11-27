const http = require('http');
const https = require('https');
const fs = require('fs');
const path = require('path');

const API_KEY = process.env.ANTHROPIC_API_KEY;
const PORT = process.env.PORT || 3000;

// Beveiligingsinstellingen. Alles is aan te passen met omgevingsvariabelen op de host.
function envInt(name, fallback) {
  const n = parseInt(process.env[name], 10);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}
// Extra toegestane websites, gescheiden door komma's (bijvoorbeeld https://reflectx.buas.nl).
// De tool zelf (zelfde adres als de server) is altijd toegestaan.
const ALLOWED_ORIGINS = (process.env.ALLOWED_ORIGINS || '')
  .split(',').map(s => s.trim().replace(/\/$/, '')).filter(Boolean);
const RATE_LIMIT_MAX = envInt('RATE_LIMIT_MAX', 200);                    // verzoeken per IP adres per venster
const RATE_LIMIT_WINDOW_MS = envInt('RATE_LIMIT_WINDOW_MIN', 10) * 60000; // lengte van het venster
const MAX_BODY_BYTES = envInt('MAX_BODY_BYTES', 100000);                 // totale grootte van een verzoek
const MAX_SYSTEM_CHARS = envInt('MAX_SYSTEM_CHARS', 30000);              // lengte van de systeemprompt
const MAX_MESSAGES_CHARS = envInt('MAX_MESSAGES_CHARS', 30000);          // lengte van de studenttekst
const MAX_MESSAGES = 10;
// Aantal proxies tussen de student en deze server die het IP adres van de student toevoegen.
// Op Render is dat naar verwachting 2 (Cloudflare en de Render load balancer); controleer dit na het live zetten.
const TRUST_PROXY_HOPS = envInt('TRUST_PROXY_HOPS', 2);

// Bepaalt of een verzoek vanaf een andere website komt. Zonder Origin header (bijvoorbeeld curl)
// kan dat niet worden vastgesteld; daarvoor zijn de limiet per IP en de maximale lengte.
function originAllowed(req) {
  const origin = req.headers.origin;
  if (!origin) return true;
  let host;
  try { host = new URL(origin).host; } catch (e) { return false; }
  if (host === req.headers.host) return true;
  return ALLOWED_ORIGINS.includes(origin.replace(/\/$/, ''));
}

function clientIp(req) {
  const xff = String(req.headers['x-forwarded-for'] || '').split(',').map(s => s.trim()).filter(Boolean);
  if (xff.length) {
    // Tel vanaf de rechterkant: links kan de gebruiker zelf invullen, rechts voegen de proxies toe.
    const i = xff.length - TRUST_PROXY_HOPS;
    return xff[i >= 0 ? i : 0];
  }
  return req.socket.remoteAddress || 'onbekend';
}

// Eenvoudige limiet in het geheugen: niets wordt opgeslagen en alles verdwijnt bij een herstart.
const hits = new Map();
function rateLimited(ip) {
  const now = Date.now();
  const recent = (hits.get(ip) || []).filter(t => now - t < RATE_LIMIT_WINDOW_MS);
  if (recent.length >= RATE_LIMIT_MAX) {
    hits.set(ip, recent);
    return Math.ceil((RATE_LIMIT_WINDOW_MS - (now - recent[0])) / 1000);
  }
  recent.push(now);
  hits.set(ip, recent);
  return 0;
}
setInterval(() => {
  const now = Date.now();
  for (const [ip, times] of hits) {
    if (!times.some(t => now - t < RATE_LIMIT_WINDOW_MS)) hits.delete(ip);
  }
}, 60000).unref();

function sendJson(res, status, obj, extraHeaders) {
  res.writeHead(status, Object.assign({ 'Content-Type': 'application/json' }, extraHeaders));
  res.end(JSON.stringify(obj));
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', chunk => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) { reject(new Error('too_large')); return; }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString()));
    req.on('error', reject);
  });
}

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

async function callAnthropic(payload, retries = 3) {
  for (let attempt = 1; attempt <= retries; attempt++) {
    const result = await new Promise((resolve, reject) => {
      const body = JSON.stringify(payload);
      const options = {
        hostname: 'api.anthropic.com',
        path: '/v1/messages',
        method: 'POST',
        timeout: 30000,
        headers: {
          'Content-Type': 'application/json',
          'x-api-key': API_KEY,
          'anthropic-version': '2023-06-01',
          'Content-Length': Buffer.byteLength(body)
        }
      };
      const req = https.request(options, (res) => {
        const chunks = [];
        res.on('data', chunk => chunks.push(chunk));
        res.on('end', () => {
          const result = Buffer.concat(chunks).toString();
          console.log(`Anthropic status: ${res.statusCode} (attempt ${attempt})`);
          resolve({ status: res.statusCode, body: result });
        });
      });
      req.on('timeout', () => {
        console.error('Anthropic request timed out');
        req.destroy();
        reject(new Error('Request timed out after 30s'));
      });
      req.on('error', (e) => {
        console.error('HTTPS error:', e.message);
        reject(e);
      });
      req.write(body);
      req.end();
    });

    if (result.status === 200) return result;
    if ((result.status === 529 || result.status === 500) && attempt < retries) {
      const wait = attempt * 2000;
      console.log(`Retrying in ${wait}ms...`);
      await sleep(wait);
      continue;
    }
    return result;
  }
}

const server = http.createServer(async (req, res) => {
  // Cross-origin toegang alleen voor websites in ALLOWED_ORIGINS. De tool zelf draait op
  // hetzelfde adres als deze server en heeft daarom geen CORS headers nodig.
  const origin = req.headers.origin;
  if (origin && ALLOWED_ORIGINS.includes(origin.replace(/\/$/, ''))) {
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
    res.setHeader('Vary', 'Origin');
  }

  if (req.method === 'OPTIONS') { res.writeHead(204); res.end(); return; }

  if (req.method === 'GET' && (req.url === '/' || req.url === '/index.html')) {
    try {
      const file = fs.readFileSync(path.join(__dirname, 'index.html'));
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(file);
    } catch(e) {
      res.writeHead(500); res.end('index.html not found: ' + e.message);
    }
    return;
  }

  if (req.method === 'POST' && req.url === '/api/chat') {
    console.log('POST /api/chat received');

    if (!originAllowed(req)) {
      sendJson(res, 403, { error: 'Verzoek vanaf een niet toegestane website / Request from a website that is not allowed' });
      return;
    }

    const wait = rateLimited(clientIp(req));
    if (wait) {
      sendJson(res, 429, { error: 'Te veel verzoeken, probeer het over enkele minuten opnieuw / Too many requests, please try again in a few minutes' },
        { 'Retry-After': String(wait) });
      return;
    }

    const declared = parseInt(req.headers['content-length'], 10);
    const tooLarge = () => {
      res.on('finish', () => req.destroy());
      sendJson(res, 413, { error: 'Verzoek is te groot / Request is too large' }, { Connection: 'close' });
    };
    if (declared > MAX_BODY_BYTES) { tooLarge(); return; }

    try {
      let rawBody;
      try {
        rawBody = await readBody(req);
      } catch(e) {
        if (e.message === 'too_large') { tooLarge(); return; }
        throw e;
      }
      console.log('Body length:', rawBody.length);

      let parsed;
      try {
        parsed = JSON.parse(rawBody);
      } catch(e) {
        sendJson(res, 400, { error: 'Invalid JSON: ' + e.message });
        return;
      }

      const { system, messages } = parsed || {};
      if (!system || !messages) {
        sendJson(res, 400, { error: 'Missing system or messages' });
        return;
      }

      // Alleen de vorm toestaan die de tool zelf verstuurt, met een maximale lengte.
      const validMessages = Array.isArray(messages) && messages.length >= 1 && messages.length <= MAX_MESSAGES &&
        messages.every(m => m && (m.role === 'user' || m.role === 'assistant') && typeof m.content === 'string');
      if (typeof system !== 'string' || !validMessages) {
        sendJson(res, 400, { error: 'Invalid system or messages' });
        return;
      }
      const messageChars = messages.reduce((sum, m) => sum + m.content.length, 0);
      if (system.length > MAX_SYSTEM_CHARS || messageChars > MAX_MESSAGES_CHARS) {
        sendJson(res, 413, { error: 'Tekst is te lang / Text is too long' });
        return;
      }

      if (!API_KEY) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'API key not configured' }));
        return;
      }

      const result = await callAnthropic({
        model: 'claude-sonnet-4-6',
        max_tokens: 1200,
        system,
        messages
      });

      res.writeHead(result.status, { 'Content-Type': 'application/json' });
      res.end(result.body);

    } catch(e) {
      console.error('Unhandled error:', e.message);
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: e.message }));
    }
    return;
  }

  res.writeHead(404); res.end('Not found');
});

server.listen(PORT, () => console.log(`ReflectX running on port ${PORT}`));
