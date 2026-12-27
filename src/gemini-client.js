import { GoogleGenAI } from '@google/genai';
import { GEMINI_API_KEY } from './config.js';

const QUOTA_STORAGE_KEY = 'jarvis_quota_requests';

let cachedClient = null;
let cachedKey = null;

export function getGenAI() {
  if (!GEMINI_API_KEY) return null;
  if (!cachedClient || cachedKey !== GEMINI_API_KEY) {
    cachedKey = GEMINI_API_KEY;
    cachedClient = new GoogleGenAI({
      apiKey: GEMINI_API_KEY,
      httpOptions: { apiVersion: 'v1beta' },
    });
  }
  return cachedClient;
}

export function sanitizeText(msg) {
  return String(msg || '').replace(/([?&]key=)[^&\s]+/gi, '$1***');
}

export function recordQuotaRequest(label) {
  const today = new Date().toISOString().slice(0, 10);
  let data = { date: today, count: 0 };
  try {
    const raw = localStorage.getItem(QUOTA_STORAGE_KEY);
    if (raw) {
      const parsed = JSON.parse(raw);
      if (parsed?.date === today && typeof parsed.count === 'number') {
        data = parsed;
      }
    }
  } catch {}
  data.count += 1;
  try {
    localStorage.setItem(QUOTA_STORAGE_KEY, JSON.stringify(data));
  } catch {}
  console.log('[quota]', label, `today=${data.count}`);
}

export function isQuotaError(errOrClose) {
  const code = Number(errOrClose?.code || errOrClose?.status || 0);
  const text = `${errOrClose?.message || ''} ${errOrClose?.reason || ''}`.toLowerCase();
  return (
    code === 429 ||
    text.includes('429') ||
    text.includes('resource_exhausted') ||
    text.includes('exceeded your current quota') ||
    text.includes('limit: 0')
  );
}
