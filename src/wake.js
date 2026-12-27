const EXACT_WAKE_WORDS = new Set([
  'jarvis',
  'jarvi',
  'jervis',
  'jarvas',
  'jarves',
  'jarwis',
  'javis',
  'jaris',
  'charvis',
  'garvis',
  'harvis',
  'travis',
  'davis',
  'hijarvis',
]);

const GREETING_WORDS = new Set(['hi', 'hey', 'hello']);
const FOLLOW_WORDS = new Set(['jar', 'java', 'service']);
const FUZZY_PREFIX_RE = /^(?:j|g|z|y|ch|sh)/;

function levenshtein(a, b) {
  const m = a.length;
  const n = b.length;
  if (m === 0) return n;
  if (n === 0) return m;
  const dp = Array.from({ length: n + 1 }, (_, j) => j);
  for (let i = 1; i <= m; i++) {
    let prev = dp[0];
    dp[0] = i;
    for (let j = 1; j <= n; j++) {
      const temp = dp[j];
      if (a[i - 1] === b[j - 1]) {
        dp[j] = prev;
      } else {
        dp[j] = 1 + Math.min(prev, dp[j], dp[j - 1]);
      }
      prev = temp;
    }
  }
  return dp[n];
}

function isFuzzyJarvis(raw) {
  const word = raw.replace(/[^a-z]/g, '');
  if (word.length < 4 || word.length > 8) return false;
  const dist = levenshtein(word, 'jarvis');
  if (dist <= 1) return true;
  return dist <= 2 && FUZZY_PREFIX_RE.test(word);
}

export function matchesWakeWord(text) {
  if (!text) return false;
  const clean = text
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]+/gu, ' ')
    .trim();
  if (!clean) return false;

  const words = clean.split(/\s+/).filter(Boolean);
  for (let i = 0; i < words.length; i++) {
    const w = words[i];
    if (EXACT_WAKE_WORDS.has(w)) return true;
    if (isFuzzyJarvis(w)) return true;

    if (i + 1 < words.length) {
      const next = words[i + 1];
      if (w === 'jar' && next === 'vis') return true;
      if (GREETING_WORDS.has(w) && FOLLOW_WORDS.has(next)) return true;
      const joined = w + next;
      if (EXACT_WAKE_WORDS.has(joined) || isFuzzyJarvis(joined)) return true;
    }
  }
  return false;
}

export function createWakeListener({ onWake }) {
  const SpeechRecognition = window.SpeechRecognition || window.webkitSpeechRecognition;
  const supported = Boolean(SpeechRecognition);

  let recognition = null;
  let active = false;
  let running = false;
  let backoffMs = 60;
  let hadError = false;
  let restartTimer = null;
  let watchdogTimer = null;
  let lastWakeAt = 0;
  let loggedFinalUpTo = -1;
  let resultTimes = new Map();

  const clearRestart = () => {
    if (restartTimer) {
      clearTimeout(restartTimer);
      restartTimer = null;
    }
  };

  const stopWatchdog = () => {
    if (watchdogTimer) {
      clearInterval(watchdogTimer);
      watchdogTimer = null;
    }
  };

  const scheduleRestart = delay => {
    clearRestart();
    if (!active) return;
    restartTimer = setTimeout(() => {
      restartTimer = null;
      if (active && !running) startRecognition();
    }, delay);
  };

  const startRecognition = () => {
    if (!supported || !active || running) return;
    clearRestart();

    const rec = new SpeechRecognition();
    rec.continuous = true;
    rec.interimResults = true;
    rec.maxAlternatives = 5;
    rec.lang = 'en-IN';

    hadError = false;
    loggedFinalUpTo = -1;
    resultTimes = new Map();

    rec.onstart = () => {
      if (recognition !== rec) return;
      running = true;
    };

    rec.onresult = event => {
      if (recognition !== rec || !active) return;
      const now = Date.now();
      backoffMs = 60;

      for (let i = event.resultIndex; i < event.results.length; i++) {
        const res = event.results[i];
        if (!resultTimes.has(i)) resultTimes.set(i, now);

        if (res.isFinal && i > loggedFinalUpTo) {
          loggedFinalUpTo = i;
          const finalText = res[0]?.transcript?.trim() || '';
          if (finalText) console.log('[wake] heard:', finalText);
        }
      }

      if (now - lastWakeAt < 3000) return;

      // Only inspect results from roughly the last ~4 seconds
      const recentIndices = [];
      for (let i = 0; i < event.results.length; i++) {
        const ts = resultTimes.get(i);
        if (ts != null && now - ts <= 4000) {
          recentIndices.push(i);
        }
      }

      for (const idx of recentIndices) {
        const res = event.results[idx];
        const altCount = Math.min(5, res.length);
        for (let a = 0; a < altCount; a++) {
          const transcript = (res[a]?.transcript || '').trim();
          if (!transcript) continue;
          // Limit long continuous interim buffers to the trailing ~10 words (~4 s)
          const recentWords = transcript.split(/\s+/).slice(-10).join(' ');
          if (matchesWakeWord(recentWords)) {
            lastWakeAt = now;
            const heard = (res[0]?.transcript || transcript).trim();
            stop();
            onWake?.(heard);
            return;
          }
        }
      }
    };

    rec.onerror = event => {
      if (recognition !== rec) return;
      const err = event?.error;
      if (err === 'aborted' || err === 'no-speech') return;
      hadError = true;
      backoffMs = Math.min(800, backoffMs * 2);
    };

    rec.onend = () => {
      if (recognition === rec) {
        running = false;
        recognition = null;
      }
      if (!active) return;
      const delay = hadError ? backoffMs : 60;
      scheduleRestart(delay);
    };

    recognition = rec;
    try {
      rec.start();
    } catch {
      recognition = null;
      running = false;
      hadError = true;
      backoffMs = Math.min(800, backoffMs * 2);
      scheduleRestart(backoffMs);
    }
  };

  const start = () => {
    if (!supported) return false;
    if (active) {
      if (!running && !restartTimer) startRecognition();
      return true;
    }
    active = true;
    backoffMs = 60;
    startRecognition();
    stopWatchdog();
    watchdogTimer = setInterval(() => {
      if (active && !running && !restartTimer) {
        startRecognition();
      }
    }, 1000);
    return true;
  };

  const stop = () => {
    active = false;
    clearRestart();
    stopWatchdog();
    const rec = recognition;
    recognition = null;
    running = false;
    if (rec) {
      rec.onresult = null;
      rec.onerror = null;
      rec.onend = null;
      try {
        rec.abort();
      } catch {
        try {
          rec.stop();
        } catch {}
      }
    }
  };

  return {
    supported,
    start,
    stop,
    isActive: () => active,
  };
}
