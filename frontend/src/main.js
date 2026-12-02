import './style.css';

const DHIKR = ['سُبْحَانَ اللَّهِ', 'الْحَمْدُ لِلَّهِ', 'أَسْتَغْفِرُ اللَّهَ', 'اللَّهُ أَكْبَرُ', 'سُبْحَانَ اللَّهِ وَبِحَمْدِهِ'];
const $ = (id) => document.getElementById(id);
const cv = $('c');
const ctx = cv.getContext('2d');

// crypto.randomUUID needs a secure context; fall back so plain-HTTP test deployments still work.
function uuid() {
  if (crypto.randomUUID) return crypto.randomUUID();
  const b = crypto.getRandomValues(new Uint8Array(16));
  b[6] = (b[6] & 0x0f) | 0x40; b[8] = (b[8] & 0x3f) | 0x80;
  const h = [...b].map((x) => x.toString(16).padStart(2, '0')).join('');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

let participantId;
try {
  participantId = localStorage.getItem('athar.participant');
  if (!participantId) { participantId = uuid(); localStorage.setItem('athar.participant', participantId); }
} catch { participantId = participantId || uuid(); }

let strokes = [], cur = null, busy = false, score = 0, target = null;
let submissionId = null;            // stays the same across retries of one drawing => server dedupes
let drawStart = 0, pointerType = null, lastDhikr = -1, popTimer = null;

async function api(path, opts) {
  const res = await fetch(path, opts);
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
  return data;
}

function setState(s) {
  score = s.score; $('score').textContent = score;
  target = s.nextDigit; $('digit').textContent = target;
}

async function loadState(exclude) {
  const qs = new URLSearchParams({ participantId });
  if (exclude !== undefined && exclude !== null) qs.set('exclude', exclude);
  try {
    setState(await api(`/api/state?${qs}`));
    $('err').textContent = '';
  } catch {
    $('err').textContent = 'Connecting…';
    setTimeout(() => loadState(exclude), 3000);
  }
}

/* ---------- Canvas ---------- */
function size() {
  const r = cv.parentNode.getBoundingClientRect(), d = window.devicePixelRatio || 1;
  cv.width = Math.round(r.width * d); cv.height = Math.round(r.height * d);
  ctx.setTransform(d, 0, 0, d, 0, 0); redraw();
}
function brush() {
  ctx.lineCap = 'round'; ctx.lineJoin = 'round';
  ctx.lineWidth = Math.max(6, cv.clientWidth / 60);
  ctx.strokeStyle = ctx.fillStyle = '#14201f';
}
function drawStroke(s) {
  brush(); const p = s.pts;
  if (p.length === 1) { ctx.beginPath(); ctx.arc(p[0].x, p[0].y, ctx.lineWidth / 2, 0, 6.283); ctx.fill(); return; }
  ctx.beginPath(); ctx.moveTo(p[0].x, p[0].y);
  for (let i = 1; i < p.length - 1; i++) ctx.quadraticCurveTo(p[i].x, p[i].y, (p[i].x + p[i + 1].x) / 2, (p[i].y + p[i + 1].y) / 2);
  ctx.lineTo(p[p.length - 1].x, p[p.length - 1].y); ctx.stroke();
}
function redraw() {
  ctx.clearRect(0, 0, cv.clientWidth, cv.clientHeight);
  strokes.forEach(drawStroke); if (cur) drawStroke(cur);
}
const pos = (e) => { const r = cv.getBoundingClientRect(); return { x: e.clientX - r.left, y: e.clientY - r.top }; };

cv.addEventListener('pointerdown', (e) => {
  if (busy) return; e.preventDefault(); cv.setPointerCapture(e.pointerId);
  if (!strokes.length) drawStart = performance.now();
  pointerType = e.pointerType; cur = { pts: [pos(e)] }; redraw();
});
cv.addEventListener('pointermove', (e) => {
  if (!cur) return; e.preventDefault();
  (e.getCoalescedEvents ? e.getCoalescedEvents() : [e]).forEach((ev) => cur.pts.push(pos(ev))); redraw();
});
const end = () => { if (cur) { strokes.push(cur); cur = null; redraw(); $('err').textContent = ''; } };
cv.addEventListener('pointerup', end); cv.addEventListener('pointercancel', end);
cv.addEventListener('touchmove', (e) => e.preventDefault(), { passive: false });

function resetDrawing() { strokes = []; submissionId = null; redraw(); }
$('undo').onclick = () => { if (!busy) { strokes.pop(); if (!strokes.length) submissionId = null; redraw(); } };
$('clear').onclick = () => { if (!busy) resetDrawing(); };

function exportImage() {
  const o = document.createElement('canvas'); o.width = cv.width; o.height = cv.height;
  const c = o.getContext('2d'); c.fillStyle = '#fff'; c.fillRect(0, 0, o.width, o.height); c.drawImage(cv, 0, 0);
  return o.toDataURL('image/png');
}

/* ---------- Dhikr popup (non-blocking, auto-dismiss) ---------- */
function showPop() {
  let n; do { n = Math.floor(Math.random() * DHIKR.length); } while (n === lastDhikr);
  lastDhikr = n; $('popTxt').textContent = DHIKR[n];
  const p = $('pop'); clearTimeout(popTimer); p.classList.add('on');
  popTimer = setTimeout(() => p.classList.remove('on'), 3000);
}

/* ---------- Submit ---------- */
$('submit').onclick = async () => {
  if (busy) return;
  if (!strokes.length) { $('err').textContent = 'Write the digit first.'; return; }
  if (target === null) { $('err').textContent = 'Connecting…'; return; }
  busy = true; $('submit').disabled = true; $('err').textContent = '';
  submissionId = submissionId || uuid();
  try {
    const data = await api('/api/submissions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        submissionId, participantId, targetDigit: target, image: exportImage(),
        strokeCount: strokes.length, drawMs: Math.round(performance.now() - drawStart), pointerType,
      }),
    });
    resetDrawing();
    setState(data);   // score + next digit come from the server, only after a confirmed save
    showPop();
  } catch {
    $('err').textContent = 'Could not save. Your drawing is kept, please try again.';
  } finally {
    busy = false; $('submit').disabled = false;
  }
};

/* ---------- Layout: Hadith cards go below the writing area on small screens ---------- */
function order() {
  const app = document.querySelector('.app'), main = document.querySelector('.main');
  if (matchMedia('(max-width:1000px)').matches) { app.appendChild($('left')); app.appendChild($('right')); }
  else { app.insertBefore($('left'), main); app.appendChild($('right')); }
}
addEventListener('resize', () => { order(); size(); });
addEventListener('orientationchange', () => setTimeout(size, 200));
order(); size(); loadState();
if (window.ResizeObserver) new ResizeObserver(size).observe(cv.parentNode);
