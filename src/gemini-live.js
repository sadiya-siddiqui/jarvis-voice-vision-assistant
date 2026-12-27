import { EndSensitivity, Modality, StartSensitivity, Type } from '@google/genai';
import { GEMINI_API_KEY } from './config.js';
import { arrayBufferToBase64 } from './audio.js';
import { getGenAI, isQuotaError, recordQuotaRequest, sanitizeText } from './gemini-client.js';

const PRIMARY_MODELS = [
  'gemini-2.5-flash-native-audio-latest',
  'gemini-3.8-live',
  'gemini-3.1-flash-live-preview',
];

const MODEL_STORAGE_KEY = 'jarvis_working_live_model';
const RECONNECT_DELAYS_MS = [2000, 5000, 10000];

function isNotFoundError(errOrClose) {
  const code = Number(errOrClose?.code || errOrClose?.status || 0);
  const text = `${errOrClose?.message || ''} ${errOrClose?.reason || ''}`.toLowerCase();
  return (
    code === 404 ||
    text.includes('not found') ||
    text.includes('is not supported for bidigeneratecontent') ||
    text.includes('not_found') ||
    text.includes('unknown model')
  );
}

function buildSystemPrompt() {
  const now = new Date().toLocaleString('en-US', {
    weekday: 'long',
    year: 'numeric',
    month: 'long',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
  });
  return `You are Jarvis, a friendly, sharp voice assistant. Always listen and reply in English. The user speaks English, maybe with an accent; treat their words as English and never switch language unless they ask. Today is ${now}. Always answer when the user speaks. Use 1-3 short sentences unless asked for more. Answer well-known facts instantly from memory. Use Google Search only for news, weather, prices, scores or anything that changes over time. Never mention servers, errors, quotas, keys, pressing or clicking. When the user says goodbye, say one short goodbye line and call go_to_sleep. You can open apps and files, watch the user's screen and look at it with your tools. When a [SCREEN] message arrives, tell the user right away in one or two short sentences. You can open Gmail and write, edit and send emails in it. Never send without the user's clear OK. You can build and edit web pages with your tools. While a page is building, tell the user in a few words and wait for the ready event. If the user asks to open, show or bring back their page, use open_last_page, never build_page. You can turn hand control on and off, and fill and submit the booking form on the page with your tools.`;
}

function buildModelQueue() {
  const saved = (() => {
    try {
      return localStorage.getItem(MODEL_STORAGE_KEY) || '';
    } catch {
      return '';
    }
  })();
  const queue = [];
  if (saved) queue.push(saved);
  for (const m of PRIMARY_MODELS) {
    if (!queue.includes(m)) queue.push(m);
  }
  return queue;
}

export function createGeminiLiveManager({
  audio,
  onReady,
  onOutputCaption,
  onInputTranscript,
  onTurnComplete,
  onInterrupted,
  onThinking,
  onGoToSleep,
  onToolCall,
  onQuotaExhausted,
  onConnectionFailed,
}) {
  let activeSession = null;
  let closingPromise = null;
  let awake = false;
  let currentModel = null;
  let modelQueue = [];
  let modelIdx = 0;
  let triedModels = new Set();
  let primaryNotFoundFlags = new Map();
  let usedModelsListFallback = false;

  let resumptionHandle = null;
  let reconnectAttempts = 0;
  let reconnectTimer = null;
  let stabilityTimer = null;
  let connectGeneration = 0;

  let quotaErrorModels = new Set();
  let outputCaptionAcc = '';
  let turnHasAudio = false;

  const clearTimers = () => {
    if (reconnectTimer) {
      clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }
    if (stabilityTimer) {
      clearTimeout(stabilityTimer);
      stabilityTimer = null;
    }
  };

  const closeActiveSession = async () => {
    clearTimers();
    if (closingPromise) {
      await closingPromise;
      return;
    }
    const sess = activeSession;
    if (!sess) return;

    closingPromise = new Promise(resolve => {
      const done = () => {
        if (activeSession === sess) activeSession = null;
        closingPromise = null;
        resolve();
      };
      const fallback = setTimeout(done, 1500);
      sess._onClosedResolver = () => {
        clearTimeout(fallback);
        done();
      };
      try {
        sess.close();
      } catch {
        clearTimeout(fallback);
        done();
      }
    });
    await closingPromise;
  };

  const sendPcmChunk = arrayBuffer => {
    if (!activeSession || !awake) return;
    try {
      activeSession.sendRealtimeInput({
        audio: {
          data: arrayBufferToBase64(arrayBuffer),
          mimeType: 'audio/pcm;rate=16000',
        },
      });
    } catch {}
  };

  const sendGreetingTrigger = () => {
    if (!activeSession || !awake) return;
    try {
      activeSession.sendClientContent({
        turns: [
          {
            role: 'user',
            parts: [
              {
                text: 'The user just woke you up by saying "Hi Jarvis" and has not asked anything yet. Greet them in 3 to 5 words.',
              },
            ],
          },
        ],
        turnComplete: true,
      });
    } catch {}
  };

  const sendScreenNotice = message => {
    if (!activeSession || !awake || !message) return;
    try {
      activeSession.sendClientContent({
        turns: [
          {
            role: 'user',
            parts: [
              {
                text: `[SCREEN] ${message} Tell the user now in one or two short sentences.`,
              },
            ],
          },
        ],
        turnComplete: true,
      });
    } catch {}
  };

  const sendEvent = text => {
    if (!activeSession || !awake || !text) return;
    try {
      activeSession.sendClientContent({
        turns: [
          {
            role: 'user',
            parts: [{ text }],
          },
        ],
        turnComplete: true,
      });
    } catch {}
  };

  const fetchFallbackModels = async ai => {
    usedModelsListFallback = true;
    recordQuotaRequest('models.list');
    const pager = await ai.models.list();
    const candidates = [];
    for await (const m of pager) {
      const actions = m.supportedActions || [];
      if (!actions.includes('bidiGenerateContent')) continue;
      const name = (m.name || '').replace(/^models\//, '');
      if (!name || triedModels.has(name)) continue;
      candidates.push(name);
    }
    candidates.sort((a, b) => {
      const aNative = a.includes('native-audio') ? 0 : 1;
      const bNative = b.includes('native-audio') ? 0 : 1;
      return aNative - bNative;
    });
    return candidates;
  };

  const tryNextOrFail = async (ai, gen, lastCloseOrErr) => {
    if (!awake || gen !== connectGeneration) return;

    if (isQuotaError(lastCloseOrErr)) {
      quotaErrorModels.add(currentModel);
    }
    if (PRIMARY_MODELS.includes(currentModel) && isNotFoundError(lastCloseOrErr)) {
      primaryNotFoundFlags.set(currentModel, true);
    }

    // Remove saved model if it failed during setup or with quota/not-found
    try {
      if (localStorage.getItem(MODEL_STORAGE_KEY) === currentModel) {
        localStorage.removeItem(MODEL_STORAGE_KEY);
      }
    } catch {}

    modelIdx += 1;
    if (modelIdx < modelQueue.length) {
      await openModel(ai, gen, false);
      return;
    }

    const allThreeNotFound =
      !usedModelsListFallback &&
      PRIMARY_MODELS.every(m => primaryNotFoundFlags.get(m) === true);

    if (allThreeNotFound) {
      try {
        const extra = await fetchFallbackModels(ai);
        if (extra.length > 0) {
          modelQueue.push(...extra);
          await openModel(ai, gen, false);
          return;
        }
      } catch (err) {
        if (isQuotaError(err)) quotaErrorModels.add('models.list');
      }
    }

    const allTriedFailedWithQuota =
      triedModels.size > 0 &&
      [...triedModels].every(m => quotaErrorModels.has(m));

    if (allTriedFailedWithQuota) {
      onQuotaExhausted?.();
    } else {
      onConnectionFailed?.();
    }
  };

  const openModel = async (ai, gen, isResuming) => {
    if (!awake || gen !== connectGeneration) return;
    await closeActiveSession();
    if (!awake || gen !== connectGeneration) return;

    const model = modelQueue[modelIdx];
    if (!model) return;
    currentModel = model;
    triedModels.add(model);

    let setupComplete = false;
    let settled = false;
    let gotGoAway = false;
    outputCaptionAcc = '';
    turnHasAudio = false;

    console.log('[live] trying', model);
    recordQuotaRequest(model);

    const config = {
      responseModalities: [Modality.AUDIO],
      speechConfig: { languageCode: 'en-US' },
      realtimeInputConfig: {
        automaticActivityDetection: {
          startOfSpeechSensitivity: StartSensitivity.START_SENSITIVITY_LOW,
          endOfSpeechSensitivity: EndSensitivity.END_SENSITIVITY_HIGH,
          prefixPaddingMs: 500,
          silenceDurationMs: 600,
        },
      },
      inputAudioTranscription: {},
      outputAudioTranscription: {},
      contextWindowCompression: { slidingWindow: {} },
      sessionResumption: isResuming && resumptionHandle ? { handle: resumptionHandle } : {},
      tools: [
        { googleSearch: {} },
        {
          functionDeclarations: [
            {
              name: 'go_to_sleep',
              description: 'Put Jarvis back to sleep after saying one short goodbye line.',
              parameters: {
                type: Type.OBJECT,
                properties: {},
              },
            },
            {
              name: 'open_app',
              description: 'Open an allowed application: TextEdit, Notes, Safari, Finder, or Calculator.',
              parameters: {
                type: Type.OBJECT,
                properties: {
                  name: {
                    type: Type.STRING,
                    description: 'App name (TextEdit, Notes, Safari, Finder, or Calculator).',
                  },
                },
                required: ['name'],
              },
            },
            {
              name: 'open_file',
              description: 'Open an allowed file by short name, such as "budget".',
              parameters: {
                type: Type.OBJECT,
                properties: {
                  name: {
                    type: Type.STRING,
                    description: 'File name (for example "budget").',
                  },
                },
                required: ['name'],
              },
            },
            {
              name: 'come_back',
              description: 'Bring the Jarvis window back to the front in fullscreen and close the floating panel.',
              parameters: {
                type: Type.OBJECT,
                properties: {},
              },
            },
            {
              name: 'watch_screen',
              description: 'Turn screen watching on (true) or off (false). Call with on=false when the user says stop watching.',
              parameters: {
                type: Type.OBJECT,
                properties: {
                  on: {
                    type: Type.BOOLEAN,
                    description: 'True to start watching the screen, false to stop watching.',
                  },
                },
                required: ['on'],
              },
            },
            {
              name: 'look_at_screen',
              description: 'Look at the user\'s screen once right now and answer a question about what is visible.',
              parameters: {
                type: Type.OBJECT,
                properties: {
                  question: {
                    type: Type.STRING,
                    description: 'Question about what is currently on the screen.',
                  },
                },
                required: ['question'],
              },
            },
            {
              name: 'open_gmail',
              description: 'Open Gmail in a separate Chrome window and bring it to the front.',
              parameters: {
                type: Type.OBJECT,
                properties: {},
              },
            },
            {
              name: 'write_email',
              description: 'Draft a new email in Gmail with a clean recipient email address, short subject, and natural body.',
              parameters: {
                type: Type.OBJECT,
                properties: {
                  to_address: {
                    type: Type.STRING,
                    description: 'Recipient email address (turn spoken "dot" and "at" into "." and "@", lowercase, no spaces).',
                  },
                  subject: {
                    type: Type.STRING,
                    description: 'Short, clear email subject.',
                  },
                  body: {
                    type: Type.STRING,
                    description: 'Short, natural email body with line breaks as needed.',
                  },
                },
                required: ['to_address', 'subject', 'body'],
              },
            },
            {
              name: 'update_email',
              description: 'Update the open Gmail draft in place (e.g. shorter, more formal, or adding details).',
              parameters: {
                type: Type.OBJECT,
                properties: {
                  subject: {
                    type: Type.STRING,
                    description: 'Updated subject line.',
                  },
                  body: {
                    type: Type.STRING,
                    description: 'Updated email body.',
                  },
                },
                required: ['subject', 'body'],
              },
            },
            {
              name: 'send_email',
              description: 'Send the open Gmail draft. Call first without confirmation to prompt the user; only call with confirmed=true after the user clearly says yes, OK, or send it.',
              parameters: {
                type: Type.OBJECT,
                properties: {
                  confirmed: {
                    type: Type.BOOLEAN,
                    description: 'Set true only after the user explicitly confirmed sending.',
                  },
                },
              },
            },
            {
              name: 'build_page',
              description: 'Build a new single-file web page from a description. Never use this if the user wants to open, show, or bring back their existing page.',
              parameters: {
                type: Type.OBJECT,
                properties: {
                  description: {
                    type: Type.STRING,
                    description: 'What web page to build.',
                  },
                },
                required: ['description'],
              },
            },
            {
              name: 'edit_page',
              description: 'Edit the currently open generated web page by voice.',
              parameters: {
                type: Type.OBJECT,
                properties: {
                  change: {
                    type: Type.STRING,
                    description: 'The requested change to apply to the current page.',
                  },
                },
                required: ['change'],
              },
            },
            {
              name: 'scroll_page',
              description: 'Scroll the open web page up, down, or to a named section (such as menu, reviews, book a table, contact).',
              parameters: {
                type: Type.OBJECT,
                properties: {
                  target: {
                    type: Type.STRING,
                    description: 'Direction ("up" or "down") or section name.',
                  },
                },
                required: ['target'],
              },
            },
            {
              name: 'close_page',
              description: 'Close the generated web page viewer panel.',
              parameters: {
                type: Type.OBJECT,
                properties: {},
              },
            },
            {
              name: 'save_page',
              description: 'Save the current generated web page to the user\'s Desktop.',
              parameters: {
                type: Type.OBJECT,
                properties: {},
              },
            },
            {
              name: 'open_last_page',
              description: 'Open or bring back the last built or saved web page in the viewer without rebuilding.',
              parameters: {
                type: Type.OBJECT,
                properties: {},
              },
            },
            {
              name: 'fill_form',
              description: 'Fill the booking form on the open page with name and/or guests (1 to 10). Both parameters are optional; ask the user for whichever is missing.',
              parameters: {
                type: Type.OBJECT,
                properties: {
                  name: {
                    type: Type.STRING,
                    description: 'Guest name for the booking.',
                  },
                  guests: {
                    type: Type.INTEGER,
                    description: 'Number of people (1 to 10).',
                  },
                },
              },
            },
            {
              name: 'submit_form',
              description: 'Submit the booking form on the page. Only call this when the user explicitly says "submit it" or "book it".',
              parameters: {
                type: Type.OBJECT,
                properties: {},
              },
            },
            {
              name: 'hands_on',
              description: 'Turn on camera hand tracking so the user can point, edge-scroll, and dwell-click the page.',
              parameters: {
                type: Type.OBJECT,
                properties: {},
              },
            },
            {
              name: 'hands_off',
              description: 'Turn off hand tracking and stop the camera.',
              parameters: {
                type: Type.OBJECT,
                properties: {},
              },
            },
            {
              name: 'hand_view',
              description: 'Show or hide the small camera preview overlay with hand landmarks, FPS, and gesture.',
              parameters: {
                type: Type.OBJECT,
                properties: {
                  on: {
                    type: Type.BOOLEAN,
                    description: 'True to show the hand tracking preview, false to hide it.',
                  },
                },
                required: ['on'],
              },
            },
          ],
        },
      ],
      systemInstruction: buildSystemPrompt(),
    };

    if (model.includes('2.5')) {
      config.thinkingConfig = { thinkingBudget: 0 };
    }

    let sessionRef = null;
    try {
      sessionRef = await ai.live.connect({
        model,
        config,
        callbacks: {
          onopen: () => {},
          onmessage: msg => {
            if (!awake || gen !== connectGeneration) return;

            if (msg.setupComplete) {
              setupComplete = true;
              console.log('[live] connected', model);

              clearTimers();
              stabilityTimer = setTimeout(() => {
                if (!awake || gen !== connectGeneration || activeSession !== sessionRef) return;
                reconnectAttempts = 0;
                try {
                  localStorage.setItem(MODEL_STORAGE_KEY, model);
                } catch {}
              }, 3000);

              onReady?.({ isResuming });
            }

            if (msg.sessionResumptionUpdate?.resumable && msg.sessionResumptionUpdate.newHandle) {
              resumptionHandle = msg.sessionResumptionUpdate.newHandle;
            }

            if (msg.goAway) {
              gotGoAway = true;
              scheduleReconnect(ai, gen, true);
              try {
                sessionRef.close();
              } catch {}
              return;
            }

            const sc = msg.serverContent;
            if (sc) {
              if (sc.interrupted) {
                outputCaptionAcc = '';
                turnHasAudio = false;
                audio.stopPlayback();
                onInterrupted?.();
              }

              const inText = sc.inputTranscription?.text || sc.interimInputTranscription?.text;
              if (inText) {
                onInputTranscript?.(inText);
              }

              const outText = sc.outputTranscription?.text;
              if (outText) {
                outputCaptionAcc += outText;
                onOutputCaption?.(outputCaptionAcc.trimStart());
              }

              const parts = sc.modelTurn?.parts || [];
              for (const part of parts) {
                const mime = part.inlineData?.mimeType || '';
                if (part.inlineData?.data && (mime.startsWith('audio/') || !mime)) {
                  if (!turnHasAudio) {
                    turnHasAudio = true;
                  }
                  audio.playPcmBase64(part.inlineData.data);
                }
              }

              if (sc.turnComplete) {
                outputCaptionAcc = '';
                turnHasAudio = false;
                onTurnComplete?.();
              }
            }

            if (msg.toolCall?.functionCalls?.length) {
              (async () => {
                const responses = [];
                let shouldSleep = false;
                for (const call of msg.toolCall.functionCalls) {
                  if (call.name === 'go_to_sleep') {
                    shouldSleep = true;
                    responses.push({
                      id: call.id,
                      name: call.name,
                      response: { ok: true },
                    });
                  } else if (onToolCall) {
                    try {
                      const result = await onToolCall(call);
                      responses.push({
                        id: call.id,
                        name: call.name,
                        response: result ?? { ok: true },
                      });
                    } catch (err) {
                      responses.push({
                        id: call.id,
                        name: call.name,
                        response: { ok: false, error: err?.message || 'Tool failed' },
                      });
                    }
                  }
                }
                if (responses.length > 0 && activeSession === sessionRef && awake && gen === connectGeneration) {
                  try {
                    sessionRef.sendToolResponse({ functionResponses: responses });
                  } catch {}
                }
                if (shouldSleep) {
                  onGoToSleep?.();
                }
              })();
            }
          },
          onerror: () => {},
          onclose: e => {
            console.log('[live] close', model, 'code:', e?.code ?? 0, 'reason:', sanitizeText(e?.reason || ''));
            if (sessionRef?._onClosedResolver) {
              sessionRef._onClosedResolver();
            }
            if (activeSession === sessionRef) {
              activeSession = null;
            }
            clearTimers();

            if (!awake || gen !== connectGeneration || settled || gotGoAway) return;
            settled = true;

            // Normal close or intentional shutdown
            if (e?.code === 1000) return;

            const quotaErr = isQuotaError(e);
            const notFoundErr = isNotFoundError(e);

            if (!setupComplete || quotaErr || notFoundErr) {
              tryNextOrFail(ai, gen, e);
              return;
            }

            // Unexpected disconnect after setupComplete: reconnect silently up to 3 times
            scheduleReconnect(ai, gen, true);
          },
        },
      });

      if (!awake || gen !== connectGeneration) {
        try {
          sessionRef.close();
        } catch {}
        return;
      }

      activeSession = sessionRef;
    } catch (err) {
      console.log('[live] connect error', model, sanitizeText(err?.message || ''));
      if (!awake || gen !== connectGeneration) return;
      await tryNextOrFail(ai, gen, err);
    }
  };

  const scheduleReconnect = (ai, gen, useResumption) => {
    if (!awake || gen !== connectGeneration) return;
    if (reconnectTimer) return;
    if (reconnectAttempts >= RECONNECT_DELAYS_MS.length) {
      onConnectionFailed?.();
      return;
    }
    const delay = RECONNECT_DELAYS_MS[reconnectAttempts++];
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null;
      if (!awake || gen !== connectGeneration) return;
      openModel(ai, gen, useResumingFlag(useResumption));
    }, delay);
  };

  const useResumingFlag = flag => Boolean(flag && resumptionHandle);

  const start = async () => {
    if (!GEMINI_API_KEY) {
      onConnectionFailed?.();
      return;
    }
    awake = true;
    connectGeneration += 1;
    const gen = connectGeneration;

    await closeActiveSession();
    if (!awake || gen !== connectGeneration) return;

    modelQueue = buildModelQueue();
    modelIdx = 0;
    triedModels = new Set();
    primaryNotFoundFlags = new Map();
    quotaErrorModels = new Set();
    usedModelsListFallback = false;
    resumptionHandle = null;
    reconnectAttempts = 0;

    const ai = getGenAI();
    if (!ai) {
      onConnectionFailed?.();
      return;
    }

    await openModel(ai, gen, false);
  };

  const stop = async () => {
    awake = false;
    connectGeneration += 1;
    resumptionHandle = null;
    outputCaptionAcc = '';
    turnHasAudio = false;
    await closeActiveSession();
  };

  const notifyUserSpeechEnded = () => {
    if (awake && !audio.isSpeaking()) {
      onThinking?.();
    }
  };

  return {
    start,
    stop,
    sendPcmChunk,
    sendGreetingTrigger,
    sendScreenNotice,
    sendEvent,
    notifyUserSpeechEnded,
  };
}
