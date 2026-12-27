import { Type } from '@google/genai';

const POLL_INTERVAL_MS = 2000;
const SETTLE_DELAY_MS = 2000;
const MIN_CHECK_GAP_MS = 8000;
const AUTO_OFF_MS = 5 * 60 * 1000;
const THUMB_W = 160;
const THUMB_H = 90;
const DIFF_LEVEL_THRESHOLD = 24;
const DIFF_CELL_THRESHOLD = 3;

const MISTAKE_SCHEMA = {
  type: Type.OBJECT,
  properties: {
    mistake: { type: Type.BOOLEAN },
    wrong_value: { type: Type.STRING },
    correct_value: { type: Type.STRING },
    message: { type: Type.STRING },
  },
  required: ['mistake', 'wrong_value', 'correct_value', 'message'],
};

const MISTAKE_PROMPT =
  'Look only at the document on screen and ignore the Jarvis panel. Check it for calculation mistakes: wrong totals, sums, percentages, or numbers that don\'t add up. Return { mistake: boolean, wrong_value: string, correct_value: string, message: one short sentence naming the wrong number and the correct value }.';

function blobToBase64(blob) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onloadend = () => {
      const dataUrl = String(reader.result || '');
      const comma = dataUrl.indexOf(',');
      resolve(comma >= 0 ? dataUrl.slice(comma + 1) : '');
    };
    reader.onerror = reject;
    reader.readAsDataURL(blob);
  });
}

function normalizePair(wrong, correct) {
  const norm = s =>
    String(s || '')
      .trim()
      .toLowerCase()
      .replace(/,/g, '')
      .replace(/\s+/g, ' ');
  return `${norm(wrong)}->${norm(correct)}`;
}

export function createScreenWatcher({ flash, isSpeaking, onMistake, onStatusAction }) {
  const canvas = document.createElement('canvas');
  canvas.width = THUMB_W;
  canvas.height = THUMB_H;
  const ctx = canvas.getContext('2d', { willReadFrequently: true });

  let watching = false;
  let pollTimer = null;
  let settleTimer = null;
  let autoOffTimer = null;

  let lastCheckedThumb = null;
  let pendingThumb = null;
  let pendingBase64 = null;
  let lastCheckAt = 0;
  let checkInFlight = false;
  const announcedPairs = new Set();

  const clearTimers = () => {
    if (pollTimer) {
      clearTimeout(pollTimer);
      pollTimer = null;
    }
    if (settleTimer) {
      clearTimeout(settleTimer);
      settleTimer = null;
    }
    if (autoOffTimer) {
      clearTimeout(autoOffTimer);
      autoOffTimer = null;
    }
  };

  const grabFrame = async () => {
    const res = await fetch(`/jarvis/screen?t=${Date.now()}`, { cache: 'no-store' });
    if (!res.ok) throw new Error('Could not capture screen');
    const blob = await res.blob();
    const base64 = await blobToBase64(blob);
    const bitmap = await createImageBitmap(blob);
    ctx.drawImage(bitmap, 0, 0, THUMB_W, THUMB_H);
    bitmap.close();
    const pixels = ctx.getImageData(0, 0, THUMB_W, THUMB_H).data;
    const gray = new Uint8Array(THUMB_W * THUMB_H);
    for (let i = 0, p = 0; i < gray.length; i++, p += 4) {
      gray[i] = Math.round(0.299 * pixels[p] + 0.587 * pixels[p + 1] + 0.114 * pixels[p + 2]);
    }
    return { base64, gray };
  };

  const countDiffCells = (a, b) => {
    let diffs = 0;
    for (let i = 0; i < a.length; i++) {
      if (Math.abs(a[i] - b[i]) > DIFF_LEVEL_THRESHOLD) {
        diffs += 1;
        if (diffs >= DIFF_CELL_THRESHOLD) return diffs;
      }
    }
    return diffs;
  };

  const runMistakeCheck = async () => {
    if (!watching || checkInFlight || !pendingBase64) return;
    if (isSpeaking?.()) {
      // Wait briefly until Jarvis stops speaking so we don't collide
      settleTimer = setTimeout(runMistakeCheck, 1000);
      return;
    }

    const sinceLast = Date.now() - lastCheckAt;
    if (lastCheckAt > 0 && sinceLast < MIN_CHECK_GAP_MS) {
      settleTimer = setTimeout(runMistakeCheck, MIN_CHECK_GAP_MS - sinceLast);
      return;
    }

    const frameBase64 = pendingBase64;
    const frameThumb = pendingThumb;
    pendingBase64 = null;
    pendingThumb = null;
    checkInFlight = true;
    lastCheckAt = Date.now();
    lastCheckedThumb = frameThumb;

    try {
      const response = await flash.generate({
        contents: [
          {
            role: 'user',
            parts: [
              { inlineData: { mimeType: 'image/jpeg', data: frameBase64 } },
              { text: MISTAKE_PROMPT },
            ],
          },
        ],
        config: {
          responseMimeType: 'application/json',
          responseSchema: MISTAKE_SCHEMA,
        },
      });

      if (!watching) return;
      const text = response?.text || '';
      if (!text) return;
      const parsed = JSON.parse(text);
      if (!parsed?.mistake || !parsed?.message) return;

      const pairKey = normalizePair(parsed.wrong_value, parsed.correct_value);
      if (announcedPairs.has(pairKey)) return;
      announcedPairs.add(pairKey);

      onMistake?.({
        wrongValue: parsed.wrong_value || '',
        correctValue: parsed.correct_value || '',
        message: parsed.message.trim(),
      });
    } catch {
      // Shared Flash helper handles retries/quota errors
    } finally {
      checkInFlight = false;
    }
  };

  const scheduleSettleCheck = () => {
    if (settleTimer) clearTimeout(settleTimer);
    settleTimer = setTimeout(() => {
      settleTimer = null;
      runMistakeCheck();
    }, SETTLE_DELAY_MS);
  };

  const pollOnce = async () => {
    pollTimer = null;
    if (!watching) return;

    try {
      if (!isSpeaking?.()) {
        const { base64, gray } = await grabFrame();
        if (!watching) return;

        if (!lastCheckedThumb) {
          // Baseline frame when watching starts: schedule one initial check after settle
          lastCheckedThumb = gray;
          pendingBase64 = base64;
          pendingThumb = gray;
          scheduleSettleCheck();
        } else if (pendingThumb) {
          if (countDiffCells(gray, pendingThumb) >= DIFF_CELL_THRESHOLD) {
            pendingBase64 = base64;
            pendingThumb = gray;
            scheduleSettleCheck();
          }
        } else if (countDiffCells(gray, lastCheckedThumb) >= DIFF_CELL_THRESHOLD) {
          pendingBase64 = base64;
          pendingThumb = gray;
          scheduleSettleCheck();
        }
      }
    } catch {}

    if (watching) {
      pollTimer = setTimeout(pollOnce, POLL_INTERVAL_MS);
    }
  };

  const start = () => {
    if (watching) {
      if (autoOffTimer) clearTimeout(autoOffTimer);
      autoOffTimer = setTimeout(() => stop(), AUTO_OFF_MS);
      return;
    }
    watching = true;
    lastCheckedThumb = null;
    pendingThumb = null;
    pendingBase64 = null;
    lastCheckAt = 0;
    onStatusAction?.('Screen watching on');

    autoOffTimer = setTimeout(() => {
      stop();
    }, AUTO_OFF_MS);

    pollTimer = setTimeout(pollOnce, 250);
  };

  const stop = () => {
    if (!watching) return;
    watching = false;
    clearTimers();
    lastCheckedThumb = null;
    pendingThumb = null;
    pendingBase64 = null;
    onStatusAction?.('Screen watching off');
  };

  const lookAtScreen = async question => {
    onStatusAction?.('Reading your screen');
    const { base64 } = await grabFrame();
    const prompt = question
      ? `Look at the document or content on screen and ignore any small Jarvis floating panel. Answer this question clearly in 1 to 2 short sentences: ${question}`
      : 'Describe what is currently on the user\'s screen in 1 to 2 short sentences, ignoring any small Jarvis floating panel.';

    const response = await flash.generate({
      contents: [
        {
          role: 'user',
          parts: [
            { inlineData: { mimeType: 'image/jpeg', data: base64 } },
            { text: prompt },
          ],
        },
      ],
    });
    return (response?.text || '').trim();
  };

  return {
    start,
    stop,
    isWatching: () => watching,
    lookAtScreen,
    clearAnnounced: () => announcedPairs.clear(),
  };
}
