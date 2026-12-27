import { GEMINI_API_KEY } from './config.js';

const $ = s => document.querySelector(s);
const body = document.body;
const bg = $('#bg');
const rx = $('#rx');
const wave = $('#wave');
const eyeEl = $('#jarvisEye');
const VW = 2560;
const VH = 1440;
const RX = 0.643;
const RY = 0.755;
const FL = 0.455; // reactor centre and the figure's leftmost edge (its arm), as fractions of the video frame

// Show API key reminder on page 1 when the key is missing
const keyHint = $('#keyHint');
if (keyHint) keyHint.hidden = Boolean(GEMINI_API_KEY);

// fit the video, then keep the reveal centre, the reactor light, the shade and the text column matched to the figure at any window size
const place = () => {
  const W = innerWidth;
  const H = innerHeight;
  const s = Math.max(W / VW, H / VH);
  const rw = VW * s;
  const rh = VH * s;
  const narrow = W < 900;
  const g = Math.min(120, Math.max(16, 0.083 * W));
  // on screens taller than 16:9 crop the right edge first (up to 13%), so the figure keeps clear of the text
  const ox = narrow ? (W - rw) * 0.74 : Math.max(W - rw, Math.min(0, W - 0.87 * rw));
  const oy = (H - rh) / 2;
  const fl = ox + FL * rw;
  const r = document.documentElement.style;
  r.setProperty('--ox', ox + 'px');
  r.setProperty('--fl', fl + 'px');
  r.setProperty('--col', (narrow ? W - 2 * g : Math.max(300, Math.min(580, fl - 44 - g))) + 'px');
  r.setProperty('--rx', ox + RX * rw + 'px');
  r.setProperty('--ry', oy + RY * rh + 'px');
  r.setProperty('--rs', 0.3 * rh + 'px');
};
new ResizeObserver(place).observe(document.documentElement);

// clock
const clock = $('#clock');
const tick = () => {
  const d = new Date();
  const t = d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hour12: false });
  const day = d.toLocaleDateString('en-GB', { weekday: 'short', day: '2-digit', month: 'short' }).replace(',', '').toUpperCase();
  clock.replaceChildren(t, Object.assign(document.createElement('span'), { textContent: ' · ' + day }));
};
tick();
setInterval(tick, 1000);

// state
const LABEL = { standby: 'Standby', listening: 'Listening', thinking: 'Thinking', speaking: 'Speaking', error: 'Error' };
const state = s => {
  body.dataset.s = s;
  $('.st').textContent = LABEL[s] || s;
};

// conversation feed
const feed = $('#feed');
const feedIn = $('#feedIn');
const fit = () => {
  const d = Math.min(0, feed.clientHeight - 8 - feedIn.offsetHeight);
  feedIn.style.transform = `translateY(${d}px)`;
  feed.classList.toggle('full', d < 0);
};
new ResizeObserver(fit).observe(feedIn);
new ResizeObserver(fit).observe(feed);

const el = (tag, text, cls) => Object.assign(document.createElement(tag), { textContent: text || '', className: cls || '' });
const add = (cls, label, node) => {
  if (feedIn.children.length >= 30) { // drop the oldest line without a visible jump
    feedIn.style.transition = 'none';
    feedIn.firstElementChild.remove();
    fit();
    void feedIn.offsetHeight;
    feedIn.style.transition = '';
  }
  const row = el('div', '', 'msg ' + cls);
  row.append(el('span', label), node);
  feedIn.append(row);
  return row;
};

const action = text => add('act', '', el('p', text)); // e.g. "Screen sharing on"
const note = (h, p) => {
  const d = el('div');
  d.append(el('h4', h), el('p', p));
  add('note', '', d);
};
const hold = on => [...feedIn.querySelectorAll('.note')].pop()?.classList.toggle('held', on);
const clear = () => {
  currentTurn = null;
  feedIn.replaceChildren();
  fit();
};

// voice level -> waveform + reactor (pauses while tab/window is hidden)
let extLevel = null;
let lv = 0;
let waveRaf = null;
const N = 44;
const bars = new Array(N).fill(0);
const ctx = wave.getContext('2d');
const frame = t => {
  waveRaf = null;
  if (document.hidden) return;
  const want = extLevel != null ? extLevel : 0.04;
  lv += (want - lv) * 0.25;
  bars.shift();
  bars.push(Math.min(1, lv * (0.55 + Math.random() * 0.9)));
  rx.style.setProperty('--lv', lv.toFixed(3));
  if (eyeEl) {
    eyeEl.style.setProperty('--lv', lv.toFixed(3));
    if (!eyeTargetActive) {
      const scanX = Math.sin(t / 1400) * 10;
      const scanY = Math.cos(t / 2100) * 3;
      eyeEl.style.setProperty('--eye-x', `${scanX.toFixed(1)}px`);
      eyeEl.style.setProperty('--eye-y', `${scanY.toFixed(1)}px`);
    }
  }
  const dpr = devicePixelRatio || 1;
  const W = wave.clientWidth;
  const H = wave.clientHeight;
  if (wave.width !== W * dpr) {
    wave.width = W * dpr;
    wave.height = H * dpr;
  }
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, W, H);
  const live = body.dataset.s === 'listening' || body.dataset.s === 'speaking';
  ctx.fillStyle = '#FF4FA3';
  ctx.shadowColor = 'rgba(255,79,163,.65)';
  ctx.shadowBlur = 6;
  const step = W / N;
  bars.forEach((b, i) => {
    const h = Math.max(3, (live ? b : 0.02) * H);
    ctx.globalAlpha = live ? 0.9 : 0.35;
    ctx.fillRect(i * step, (H - h) / 2, Math.max(2, step * 0.45), h);
  });
  waveRaf = requestAnimationFrame(frame);
};
let eyeTargetActive = false;
let eyeTargetTimer = null;

window.addEventListener('pointermove', e => {
  if (!eyeEl) return;
  eyeTargetActive = true;
  clearTimeout(eyeTargetTimer);
  const dx = ((e.clientX / Math.max(1, innerWidth)) - 0.5) * 22;
  const dy = ((e.clientY / Math.max(1, innerHeight)) - 0.5) * 8;
  eyeEl.style.setProperty('--eye-x', `${dx.toFixed(1)}px`);
  eyeEl.style.setProperty('--eye-y', `${dy.toFixed(1)}px`);
  eyeTargetTimer = setTimeout(() => {
    eyeTargetActive = false;
  }, 1800);
});

const startWave = () => {
  if (!waveRaf && !document.hidden) {
    waveRaf = requestAnimationFrame(frame);
  }
};
const syncVisibility = () => {
  if (document.hidden) {
    bg.pause();
    if (waveRaf) {
      cancelAnimationFrame(waveRaf);
      waveRaf = null;
    }
  } else {
    bg.play().catch(() => {});
    startWave();
  }
};
document.addEventListener('visibilitychange', syncVisibility);
startWave();

// wake / sleep
const flash = () => {
  rx.classList.remove('flash');
  void rx.offsetWidth;
  rx.classList.add('flash');
};

let currentTurn = null;

const wake = heard => {
  if (body.dataset.mode === 'awake') return;
  flash();
  body.dataset.mode = 'awake';
  state('listening');
  currentTurn = null;
  if (heard) add('you', 'YOU', el('p', heard)); // the wake phrase opens the conversation
};

const sleep = () => {
  if (body.dataset.mode === 'sleep') return;
  body.dataset.mode = 'sleep';
  state('standby');
  currentTurn = null;
  setTimeout(clear, 900);
};

// live captions
const updateTurn = (role, label, nextState, text) => {
  state(nextState);
  const value = text ?? '';
  if (!currentTurn || currentTurn.role !== role || !currentTurn.p.isConnected) {
    const p = el('p', value);
    add(role, label, p);
    currentTurn = { role, p };
    return;
  }
  currentTurn.p.textContent = value;
};

const you = text => updateTurn('you', 'YOU', 'listening', text);
const say = text => updateTurn('jv', 'JARVIS', 'speaking', text);
const endTurn = () => {
  currentTurn = null;
};

// helper communication for user-gesture actions
const sendHelperAction = (type, payload = {}) => {
  if (import.meta.hot) {
    import.meta.hot.send('jarvis:action', { type, ...payload });
    return true;
  }
  return false;
};

// public API for the real app: wire the wake word, Gemini, screen and hand events to these
window.jarvis = {
  state,
  wake,
  sleep,
  you,
  say,
  endTurn,
  action,
  note,
  hold,
  level: v => {
    extLevel = v;
  },
  requestGesture: expr => sendHelperAction('gesture', { expr }),
};

// boot: resume audio and verify mic + camera access
let audioCtx = null;
let booted = false;
let bootHook = null;

export const setBootHook = fn => {
  bootHook = fn;
};

const probeMedia = async constraints => {
  try {
    const stream = await navigator.mediaDevices.getUserMedia(constraints);
    stream.getTracks().forEach(t => t.stop());
    return { ok: true, error: null };
  } catch (err) {
    return { ok: false, error: err?.name || err?.message || 'Unavailable' };
  }
};

const jarvisBoot = async () => {
  booted = true;
  window.removeEventListener('keydown', onFirstKey);
  if (!document.hidden) bg.play().catch(() => {});

  let audioOk = true;
  try {
    const AudioCtx = window.AudioContext || window.webkitAudioContext;
    if (AudioCtx) {
      if (!audioCtx) audioCtx = new AudioCtx();
      if (audioCtx.state === 'suspended') await audioCtx.resume();
    }
  } catch {
    audioOk = false;
  }

  const mic = await probeMedia({ audio: true });
  const cameraPromise = probeMedia({ video: true });
  const extra = (await bootHook?.()) || {};
  const camera = await cameraPromise;

  return {
    audio: audioOk,
    mic: mic.ok,
    micError: mic.error,
    camera: camera.ok,
    cameraError: camera.error,
    hasKey: Boolean(GEMINI_API_KEY),
    ...extra,
  };
};

window.jarvisBoot = jarvisBoot;

// fallback if opened without the CDP helper
const onFirstKey = () => {
  if (!booted) jarvisBoot();
};
window.addEventListener('keydown', onFirstKey, { once: true });

(async () => {
  if (!document.hidden) bg.play().catch(() => {});
  await document.fonts.ready;
  place();
  state('standby');
})();
