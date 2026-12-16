// Blocks requests that a website could make through the user's browser.
// The hub has no authentication; this only stops cross-site and DNS-rebinding requests.
const cfg = require('./config');

// Wraps bare IPv6 addresses in brackets, as they appear in URLs and Host headers.
const urlHost = h => (h.includes(':') && !h.startsWith('[') ? `[${h}]` : h);

function ownOrigins({ HOST, PORT, HUB_URL }) {
  const urls = ['127.0.0.1', 'localhost', urlHost(HOST)].map(h => `http://${h}:${PORT}`);
  urls.push(HUB_URL);
  const origins = new Set();
  for (const u of urls) {
    try { origins.add(new URL(u).origin); } catch { /* unusable HUB_HOST or HUB_URL */ }
  }
  return origins;
}

const ORIGINS = ownOrigins(cfg);
const HOSTS = new Set([...ORIGINS].map(o => new URL(o).host));

const deny = (res, error) => res.status(403).json({ error });

// Every response, including 403s. Clicks inside a framed dashboard are same-origin, so the checks
// below can't catch clickjacking.
function denyFraming(req, res, next) {
  res.set({ 'X-Frame-Options': 'DENY', 'Content-Security-Policy': "frame-ancestors 'none'" });
  next();
}

// Every route. A rebinding attack reaches the hub with the attacker's hostname in Host.
function checkHost(req, res, next) {
  if (!HOSTS.has(String(req.headers.host || '').toLowerCase())) return deny(res, 'host not allowed');
  next();
}

// All of /api, including GET: reading an inbox consumes its messages.
// Non-browser clients (hooks, board-mcp, PowerShell) send neither header and pass.
// Some cross-site GETs (e.g. <img>) have no Origin, so Sec-Fetch-Site is checked too.
function checkOrigin(req, res, next) {
  const { origin, 'sec-fetch-site': site } = req.headers;
  if (origin !== undefined && !ORIGINS.has(origin.toLowerCase())) return deny(res, 'origin not allowed');
  if (site !== undefined && site !== 'same-origin' && site !== 'none') return deny(res, 'cross-site request not allowed');
  next();
}

module.exports = { denyFraming, checkHost, checkOrigin, ownOrigins };
