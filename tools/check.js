// Checks the page at desktop, tablet and mobile widths: console errors, overflow, images, links.
// Usage: node tools/check.js   (writes full-page captures to .demo/)
const fs = require('fs');
const http = require('http');
const path = require('path');
const { openBrowser, sleep } = require('./cdp');
const ROOT = path.resolve(__dirname, '..'), OUT = path.join(ROOT, '.demo');
const TYPES = { '.html': 'text/html', '.css': 'text/css', '.js': 'text/javascript', '.svg': 'image/svg+xml', '.png': 'image/png' };

(async () => {
  fs.mkdirSync(OUT, { recursive: true });
  // Served under a subpath, like GitHub Pages project sites.
  const BASE = '/Backplane/';
  const server = http.createServer((q, s) => {
    if (!q.url.startsWith(BASE)) { s.writeHead(404); return s.end(); }
    const f = path.join(ROOT, decodeURIComponent(q.url.slice(BASE.length).split('?')[0]) || 'index.html');
    if (!f.startsWith(ROOT) || !fs.existsSync(f)) { s.writeHead(404); return s.end(); }
    s.writeHead(200, { 'Content-Type': TYPES[path.extname(f)] || 'application/octet-stream' }); s.end(fs.readFileSync(f));
  }).listen(0, '127.0.0.1');
  await new Promise(r => server.on('listening', r));
  const b = await openBrowser(path.join(OUT, 'check-browser'));
  let bad = 0;
  for (const [w, h, mobile] of [[1440, 900, false], [768, 1024, true], [390, 844, true], [320, 640, true]]) {
    await b.viewport(w, h, 1, mobile);
    await b.goto(`http://127.0.0.1:${server.address().port}${BASE}`, 1500);
    const r = await b.eval(`(async () => {
      const imgs = [...document.images]; imgs.forEach(i => { i.loading = 'eager'; });
      await Promise.all(imgs.map(i => i.decode().catch(() => {})));
      const links = [...new Set([...document.querySelectorAll('a[href], link[href]')].map(a => a.getAttribute('href')))];
      const broken = [], external = [];
      for (const l of links) {
        if (l.startsWith('#')) { if (!document.getElementById(l.slice(1))) broken.push(l); }
        else if (/^https?:/.test(l)) external.push(l);
        else if (!(await fetch(l)).ok) broken.push(l);
      }
      return { overflow: document.documentElement.scrollWidth - innerWidth, badImages: imgs.filter(i => !i.naturalWidth).map(i => i.src), links: links.length, broken, external };
    })()`);
    if (r.overflow > 0 || r.badImages.length || r.broken.length) bad++;
    console.log(w, JSON.stringify(r));
    await b.shot(path.join(OUT, `view-${w}.png`));
    await b.shot(path.join(OUT, `full-${w}.png`), true);
  }
  console.log('console problems so far:', b.logs.length);
  // The OS may ask for reduced motion (still frame). Test the animated path explicitly: run to the end, then replay.
  await b.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'no-preference' }] });
  await b.viewport(1440, 900);
  await b.goto(`http://127.0.0.1:${server.address().port}${BASE}`, 3900);
  await b.shot(path.join(OUT, 'motion.png'));
  await sleep(21000);
  console.log('hero button after run:', await b.eval(`document.getElementById('replay').textContent`));
  await b.eval(`document.getElementById('replay').click()`); await sleep(3000);
  console.log('hero after replay:', await b.eval(`document.getElementById('replay').textContent + ' | ' + document.getElementById('wire').textContent`));
  console.log('console problems:', b.logs.length ? b.logs : 'none');
  await b.close(); server.close();
  process.exit(bad || b.logs.length ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
