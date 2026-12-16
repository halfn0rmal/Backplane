// The ONE place the repository URL is set. data-github holds an optional path within it.
const GITHUB_URL = 'https://github.com/halfn0rmal/Backplane';
document.querySelectorAll('[data-github]').forEach(a => { a.href = GITHUB_URL + a.dataset.github; });
document.querySelectorAll('[data-github-text]').forEach(el => { el.textContent = GITHUB_URL; });

// ---------- copy buttons ----------
if (navigator.clipboard) {
  document.querySelectorAll('.code').forEach(box => {
    const b = document.createElement('button');
    b.type = 'button'; b.textContent = 'Copy';
    b.addEventListener('click', async () => {
      try { await navigator.clipboard.writeText(box.querySelector('code').textContent); b.textContent = 'Copied'; }
      catch { b.textContent = 'Press Ctrl+C'; getSelection().selectAllChildren(box.querySelector('code')); }
      setTimeout(() => { b.textContent = 'Copy'; }, 1800);
    });
    box.append(b);
  });
}

// ---------- hero: messages crossing the board ----------
(() => {
  const rack = document.getElementById('rack');
  const slots = rack.querySelector('.slots'), pulses = rack.querySelector('.pulses');
  const wire = document.getElementById('wire'), button = document.getElementById('replay');
  const card = n => slots.querySelector(`[data-agent="${n}"]`);

  // set: states that change once the message lands.
  const SCRIPT = [
    { from: 'human', to: ['lead'], kind: 'order', text: 'Add shared notebooks to the notes app', set: { lead: 'working' } },
    { from: 'lead', to: ['api', 'web', 'tests'], kind: 'order', text: 'Endpoints, share dialog, role tests', set: { lead: 'idle', api: 'working', web: 'working', tests: 'working' } },
    { from: 'api', to: ['web', 'tests'], kind: 'impact', text: 'Contract: members returns role, not permission', set: {} },
    { from: 'tests', to: ['lead'], kind: 'blocker', text: 'Can viewers export a notebook?', set: { tests: 'blocked', lead: 'working' } },
    { from: 'lead', to: ['tests'], kind: 'decision', text: 'Yes, viewers can export', set: { tests: 'working', lead: 'idle' } },
    { from: 'api', to: ['reviewer'], kind: 'review', text: 'Sharing endpoints ready at 4be19d2', set: { api: 'idle', reviewer: 'working' } },
    { from: 'reviewer', to: ['lead'], kind: 'review', text: 'Approved at 4be19d2', set: { reviewer: 'idle', lead: 'working' } },
  ];

  const setState = (name, s) => { const c = card(name); c.className = `card ${s}`; c.querySelector('span').textContent = s; };
  function show(m) {
    const who = document.createElement('b'), kind = document.createElement('span');
    who.textContent = `${m.from} → ${m.to.join(', ')}`;
    kind.className = `kind ${m.kind}`; kind.textContent = m.kind;
    wire.replaceChildren(who, ' ', kind, ' ', m.text);
  }
  const land = m => Object.entries(m.set).forEach(([n, s]) => setState(n, s));

  if (matchMedia('(prefers-reduced-motion: reduce)').matches) { // still frame, mid-session
    SCRIPT.slice(0, 4).forEach(land); show(SCRIPT[3]);
    return;
  }

  const centre = n => { const c = card(n); return c.offsetLeft + c.offsetWidth / 2; };
  function send(m) {
    const top = card('lead').offsetHeight, bus = top + 34;
    m.to.forEach(n => {
      const x1 = m.from === 'human' ? 0 : centre(m.from), x2 = centre(n);
      const p = document.createElement('i');
      p.className = m.kind;
      pulses.append(p);
      const at = (x, y) => ({ transform: `translate(${x}px, ${y}px)` });
      p.animate([at(x1, m.from === 'human' ? bus : top), at(x1, bus), at(x2, bus), at(x2, top)],
        { duration: 900, easing: 'ease-in-out' }).onfinish = () => p.remove();
    });
  }

  let step = 0, timer = null;
  function next() {
    if (step >= SCRIPT.length) { timer = null; button.textContent = 'Replay'; return; }
    const m = SCRIPT[step++];
    show(m); send(m);
    setTimeout(() => land(m), 850);
    timer = setTimeout(next, 2600);
  }
  button.hidden = false;
  button.addEventListener('click', () => {
    if (timer) { clearTimeout(timer); timer = null; button.textContent = 'Play'; return; }
    if (step >= SCRIPT.length) { step = 0; slots.querySelectorAll('.card').forEach(c => setState(c.dataset.agent, 'idle')); }
    button.textContent = 'Pause';
    next();
  });
  timer = setTimeout(next, 700);
})();
