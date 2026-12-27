import { ThinkingLevel } from '@google/genai';
import { getGenAI, isQuotaError, recordQuotaRequest, sanitizeText } from './gemini-client.js';

const FLASH_STORAGE_KEY = 'jarvis_working_flash_model';
const FALLBACK_FLASH_MODELS = [
  'gemini-flash-latest',
  'gemini-2.5-flash',
  'gemini-flash-lite-latest',
  'gemini-2.5-flash-lite',
];

const EXCLUDE_RE = /(?:live|audio|image|tts|embedding|transcribe|translate)/i;
const MIN_FLASH_INTERVAL_MS = 6000;
const RETRY_503_DELAYS_MS = [2000, 5000];

const sleep = ms => new Promise(r => setTimeout(r, ms));

function is503Error(err) {
  const code = Number(err?.code || err?.status || 0);
  const text = `${err?.message || ''}`.toLowerCase();
  return code === 503 || text.includes('503') || text.includes('unavailable') || text.includes('overloaded');
}

function isThinkingConfigError(err) {
  const code = Number(err?.code || err?.status || 0);
  const text = `${err?.message || ''}`.toLowerCase();
  return (
    (code === 400 || text.includes('invalid_argument') || text.includes('400')) &&
    (text.includes('thinking') || text.includes('budget') || text.includes('level'))
  );
}

function classifyFlashTier(name) {
  const lower = name.toLowerCase();
  const isLite = lower.includes('flash-lite');
  const isPreview = lower.includes('preview') || lower.includes('exp');
  if (!isLite && !isPreview) return 0;
  if (!isLite && isPreview) return 1;
  if (isLite && !isPreview) return 2;
  return 3;
}

function getSavedFlashModel() {
  try {
    return localStorage.getItem(FLASH_STORAGE_KEY) || '';
  } catch {
    return '';
  }
}

function saveWorkingFlashModel(model) {
  try {
    localStorage.setItem(FLASH_STORAGE_KEY, model);
  } catch {}
}

function clearSavedFlashModel(model) {
  try {
    if (localStorage.getItem(FLASH_STORAGE_KEY) === model) {
      localStorage.removeItem(FLASH_STORAGE_KEY);
    }
  } catch {}
}

export function createFlashHelper({ onQuotaExhausted } = {}) {
  let cachedCandidates = null;
  let lastCallStartedAt = 0;
  let queueTail = Promise.resolve();

  const discoverCandidates = async ai => {
    if (cachedCandidates && cachedCandidates.length > 0) {
      return cachedCandidates;
    }

    let discovered = [];
    try {
      recordQuotaRequest('models.list');
      const pager = await ai.models.list();
      for await (const m of pager) {
        const actions = m.supportedActions || [];
        if (!actions.includes('generateContent')) continue;
        const name = (m.name || '').replace(/^models\//, '');
        const lower = name.toLowerCase();
        if (!lower.includes('flash')) continue;
        if (EXCLUDE_RE.test(lower)) continue;
        if (lower.includes('lite') && !lower.includes('flash-lite')) continue;
        discovered.push(name);
      }
      discovered.sort((a, b) => {
        const tierDiff = classifyFlashTier(a) - classifyFlashTier(b);
        if (tierDiff !== 0) return tierDiff;
        const aLatest = a.includes('latest') ? 0 : 1;
        const bLatest = b.includes('latest') ? 0 : 1;
        if (aLatest !== bLatest) return aLatest - bLatest;
        return b.localeCompare(a);
      });
    } catch {
      discovered = [];
    }

    cachedCandidates = discovered.length > 0 ? discovered : [...FALLBACK_FLASH_MODELS];
    return cachedCandidates;
  };

  const buildOrderedModels = async ai => {
    const base = await discoverCandidates(ai);
    const saved = getSavedFlashModel();
    const list = [];
    if (saved && base.includes(saved)) list.push(saved);
    for (const m of base) {
      if (!list.includes(m)) list.push(m);
    }
    return list;
  };

  const thinkingConfigsForModel = model => {
    const lower = model.toLowerCase();
    if (lower.includes('gemini-3')) {
      return [
        { thinkingLevel: ThinkingLevel.MINIMAL },
        { thinkingLevel: ThinkingLevel.LOW },
        null,
      ];
    }
    return [
      { thinkingBudget: 0 },
      { thinkingLevel: ThinkingLevel.MINIMAL },
      { thinkingLevel: ThinkingLevel.LOW },
      null,
    ];
  };

  const callSingleModel = async (ai, model, { contents, config = {}, stream = false, onChunk, budget }) => {
    const thinkingVariants = thinkingConfigsForModel(model);
    let thinkingIdx = 0;
    let retries503 = 0;

    for (;;) {
      if (budget && budget.remaining <= 0) {
        throw new Error('Flash call limit reached for this request');
      }
      const thinkingConfig = thinkingVariants[thinkingIdx];
      const mergedConfig = { ...config };
      if (thinkingConfig) {
        mergedConfig.thinkingConfig = thinkingConfig;
      } else {
        delete mergedConfig.thinkingConfig;
      }

      try {
        if (budget) budget.remaining -= 1;
        recordQuotaRequest(model);
        if (stream) {
          const iter = await ai.models.generateContentStream({
            model,
            contents,
            config: mergedConfig,
          });
          let fullText = '';
          for await (const chunk of iter) {
            const partText = chunk?.text || '';
            if (partText) {
              fullText += partText;
              onChunk?.(partText, fullText);
            }
          }
          saveWorkingFlashModel(model);
          return { text: fullText };
        }
        const res = await ai.models.generateContent({
          model,
          contents,
          config: mergedConfig,
        });
        saveWorkingFlashModel(model);
        return res;
      } catch (err) {
        if (isThinkingConfigError(err) && thinkingIdx + 1 < thinkingVariants.length) {
          thinkingIdx += 1;
          continue;
        }
        if (is503Error(err) && retries503 < RETRY_503_DELAYS_MS.length) {
          if (budget && budget.remaining <= 0) throw err;
          const delay = RETRY_503_DELAYS_MS[retries503++];
          await sleep(delay);
          continue;
        }
        throw err;
      }
    }
  };

  const runNow = async ({ contents, config, stream = false, onChunk, maxCalls }) => {
    const ai = getGenAI();
    if (!ai) {
      throw new Error('Missing Gemini API key');
    }

    const candidates = await buildOrderedModels(ai);
    let allQuota = candidates.length > 0;
    let lastError = null;
    const budget = typeof maxCalls === 'number' ? { remaining: maxCalls } : null;

    for (const model of candidates) {
      if (budget && budget.remaining <= 0) break;
      try {
        return await callSingleModel(ai, model, { contents, config, stream, onChunk, budget });
      } catch (err) {
        lastError = err;
        clearSavedFlashModel(model);
        if (isQuotaError(err)) {
          continue;
        }
        allQuota = false;
        console.log('[flash] error', model, sanitizeText(err?.message || ''));
      }
    }

    if (allQuota) {
      onQuotaExhausted?.();
    }
    throw lastError || new Error('All Flash candidates failed');
  };

  const enqueue = params => {
    const task = queueTail.then(async () => {
      const elapsed = Date.now() - lastCallStartedAt;
      if (elapsed < MIN_FLASH_INTERVAL_MS) {
        await sleep(MIN_FLASH_INTERVAL_MS - elapsed);
      }
      lastCallStartedAt = Date.now();
      return runNow(params);
    });
    queueTail = task.catch(() => {});
    return task;
  };

  const generate = params => enqueue({ ...params, stream: false });
  const generateStream = (params, onChunk) => enqueue({ ...params, stream: true, onChunk });

  return {
    generate,
    generateStream,
  };
}
