import { setBootHook } from './ui.js';
import { createWakeListener } from './wake.js';
import { createSpeechCaptions } from './speech-captions.js';
import { createAudioEngine } from './audio.js';
import { createGeminiLiveManager } from './gemini-live.js';
import { createFlashHelper } from './flash.js';
import { createScreenWatcher } from './screen-watch.js';
import { callHelperAction } from './helper-bridge.js';
import { closeFloatingPanel, openFloatingPanel } from './pip.js';
import { createPageViewer } from './page-viewer.js';
import { createPageBuilder, loadLastPageFromStorage, saveLastPageToStorage } from './page-builder.js';
import { createHandController } from './hands.js';

const IDLE_TIMEOUT_MS = 3 * 60 * 1000;
const SPEECH_END_DELAY_MS = 650;

const tabId = typeof crypto !== 'undefined' && crypto.randomUUID
  ? crypto.randomUUID()
  : String(Math.random());
const tabChannel = typeof BroadcastChannel !== 'undefined'
  ? new BroadcastChannel('jarvis-session')
  : null;

let isAwake = false;
let pendingSleep = false;
let announcedQuotaError = false;
let idleTimer = null;
let speechEndTimer = null;
let sleepWaitTimer = null;
let inputTranscriptBuf = '';
let lastCaptionText = '';
let lastUserCaption = { text: '', at: 0 };
let pageBuildInFlight = false;
let liveConnectedThisWake = false;
let lastSubmitIntentAt = 0;
let formState = { name: '', guests: '' };

const NUMBER_WORDS = {
  one: 1, two: 2, three: 3, four: 4, five: 5,
  six: 6, seven: 7, eight: 8, nine: 9, ten: 10,
};

function parseGuestsCount(raw) {
  if (raw == null || raw === '') return '';
  if (typeof raw === 'number' && Number.isFinite(raw)) {
    const n = Math.round(raw);
    return n >= 1 && n <= 10 ? String(n) : '';
  }
  const s = String(raw).trim().toLowerCase();
  if (NUMBER_WORDS[s]) return String(NUMBER_WORDS[s]);
  const match = s.match(/\b(\d+)\b/);
  if (match) {
    const n = Number(match[1]);
    if (n >= 1 && n <= 10) return String(n);
  }
  return '';
}

function trackSubmitIntent(text) {
  if (!text) return;
  if (/\b(submit(\s+it)?|book(\s+it|(\s+the)?\s+table)?)\b/i.test(text)) {
    lastSubmitIntentAt = Date.now();
  }
}

let sendArmedAt = 0;
let userConfirmedSendAt = 0;
let sendTranscriptBuf = '';
let lastDraft = { to: '', subject: '', body: '' };

const CONFIRM_SEND_RE = /\b(yes|yeah|yep|yup|ok|okay|sure|confirm|send\s+it|go\s+ahead|do\s+it|please\s+send)\b/i;
const CANCEL_SEND_RE = /\b(no|nope|don't|dont|wait|hold\s+on|cancel|stop|never\s+mind|edit|change)\b/i;

function trackSendConfirmation(text) {
  if (!sendArmedAt || !text) return;
  sendTranscriptBuf = (sendTranscriptBuf + ' ' + text).slice(-200);
  if (CANCEL_SEND_RE.test(sendTranscriptBuf)) {
    userConfirmedSendAt = 0;
    return;
  }
  if (CONFIRM_SEND_RE.test(sendTranscriptBuf)) {
    userConfirmedSendAt = Date.now();
  }
}

function normalizeEmailAddress(raw) {
  return String(raw || '')
    .trim()
    .toLowerCase()
    .replace(/[,;<>()]+/g, ' ')
    .replace(/\s+at\s+/g, '@')
    .replace(/\s+dot\s+/g, '.')
    .replace(/\s+/g, '');
}

function isValidEmail(addr) {
  return /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(addr);
}

function containsGoodbyeJarvis(text) {
  if (!text) return false;
  const clean = text
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return clean.includes('goodbye jarvis');
}

function clearTimers() {
  if (idleTimer) {
    clearTimeout(idleTimer);
    idleTimer = null;
  }
  if (speechEndTimer) {
    clearTimeout(speechEndTimer);
    speechEndTimer = null;
  }
  if (sleepWaitTimer) {
    clearTimeout(sleepWaitTimer);
    sleepWaitTimer = null;
  }
}

function resetIdleTimer() {
  if (idleTimer) clearTimeout(idleTimer);
  if (!isAwake) return;
  idleTimer = setTimeout(() => {
    idleTimer = null;
    if (isAwake) goToSleep();
  }, IDLE_TIMEOUT_MS);
}

function scheduleThinkingAfterSpeech() {
  if (speechEndTimer) clearTimeout(speechEndTimer);
  if (!isAwake || audio.isSpeaking()) return;
  speechEndTimer = setTimeout(() => {
    speechEndTimer = null;
    if (!isAwake || audio.isSpeaking()) return;
    window.jarvis.endTurn();
    window.jarvis.state('thinking');
  }, SPEECH_END_DELAY_MS);
}

const audio = createAudioEngine({
  onPcmChunk: pcm => live.sendPcmChunk(pcm),
  onPlaybackStart: () => {
    if (!isAwake) return;
    if (speechEndTimer) {
      clearTimeout(speechEndTimer);
      speechEndTimer = null;
    }
    resetIdleTimer();
    window.jarvis.state('speaking');
  },
  onPlaybackIdle: () => {
    if (!isAwake || pendingSleep) return;
    window.jarvis.state('listening');
  },
  onMicSpeech: () => {
    if (!isAwake) return;
    resetIdleTimer();
    if (!audio.isSpeaking()) {
      window.jarvis.state('listening');
      scheduleThinkingAfterSpeech();
    }
  },
  onLevel: lv => {
    window.jarvis.level(lv);
  },
});

const captions = createSpeechCaptions({
  isSpeaking: () => audio.isSpeaking(),
  onCaption: text => {
    if (!isAwake) return;
    resetIdleTimer();
    lastCaptionText = text;
    lastUserCaption = { text, at: Date.now() };
    window.jarvis.you(text);
    trackSendConfirmation(text);
    trackSubmitIntent(text);
    if (containsGoodbyeJarvis(text)) {
      pendingSleep = true;
    }
    scheduleThinkingAfterSpeech();
  },
  onFinal: text => {
    if (!isAwake) return;
    lastUserCaption = { text, at: Date.now() };
    trackSendConfirmation(text);
    trackSubmitIntent(text);
    if (containsGoodbyeJarvis(text)) {
      pendingSleep = true;
    }
    scheduleThinkingAfterSpeech();
  },
});

const wakeListener = createWakeListener({
  onWake: heard => {
    wakeUp(heard);
  },
});

const handleQuotaExhausted = async () => {
  const msg = 'Free limit reached. Try again in a while.';
  await stopSessionOnly();
  window.jarvis.say(msg);
  window.jarvis.endTurn();
  window.jarvis.state('error');
  if (!announcedQuotaError && 'speechSynthesis' in window) {
    announcedQuotaError = true;
    try {
      window.speechSynthesis.cancel();
      window.speechSynthesis.speak(new SpeechSynthesisUtterance(msg));
    } catch {}
  }
};

const flash = createFlashHelper({
  onQuotaExhausted: handleQuotaExhausted,
});

const pageViewer = createPageViewer();
const pageBuilder = createPageBuilder({ flash });
const hands = createHandController({
  pageViewer,
  onStatusAction: text => {
    if (isAwake) window.jarvis.action(text);
  },
});
window.jarvis.page = pageViewer;

async function bringJarvisToFront() {
  closeFloatingPanel();
  await callHelperAction('come_back', {});
}

async function resolveSavedPage() {
  const fromStorage = loadLastPageFromStorage();
  if (fromStorage?.html) return fromStorage;
  const fromDesktop = await callHelperAction('page_load_latest', {});
  if (fromDesktop?.ok && fromDesktop?.html) {
    saveLastPageToStorage(fromDesktop.name, fromDesktop.html);
    return { name: fromDesktop.name, html: fromDesktop.html };
  }
  return null;
}

async function openSavedPageInViewer() {
  await bringJarvisToFront();
  const saved = await resolveSavedPage();
  if (!saved) {
    return { ok: false, error: 'No saved page was found yet.' };
  }
  pageViewer.show(saved.name, saved.html);
  window.jarvis.action(`Opened ${saved.name}`);
  return { ok: true, name: saved.name };
}

const screenWatcher = createScreenWatcher({
  flash,
  isSpeaking: () => audio.isSpeaking(),
  onStatusAction: text => {
    if (isAwake) window.jarvis.action(text);
  },
  onMistake: ({ message }) => {
    if (!isAwake) return;
    resetIdleTimer();
    window.jarvis.action('Calculation issue noticed');
    live.sendScreenNotice(message);
  },
});

async function handleLiveToolCall(call) {
  const name = call?.name;
  const args = call?.args || {};
  resetIdleTimer();

  if (name === 'open_app') {
    await openFloatingPanel();
    const res = await callHelperAction('open', { kind: 'app', name: args.name });
    if (res?.ok) {
      window.jarvis.action(`Opening ${args.name}`);
      return { ok: true, opened: res.opened || args.name };
    }
    return { ok: false, error: res?.error || 'Could not open that app' };
  }

  if (name === 'open_file') {
    await openFloatingPanel();
    const res = await callHelperAction('open', { kind: 'file', name: args.name });
    if (res?.ok) {
      window.jarvis.action(`Opening ${args.name}`);
      return { ok: true, opened: res.opened || args.name };
    }
    return { ok: false, error: res?.error || 'Could not open that file' };
  }

  if (name === 'come_back') {
    closeFloatingPanel();
    await callHelperAction('come_back', {});
    return { ok: true };
  }

  if (name === 'watch_screen') {
    const turnOn = Boolean(args.on);
    if (turnOn) {
      screenWatcher.start();
    } else {
      screenWatcher.stop();
    }
    return { ok: true, watching: turnOn };
  }

  if (name === 'look_at_screen') {
    const answer = await screenWatcher.lookAtScreen(args.question || '');
    return { ok: true, answer };
  }

  if (name === 'open_gmail') {
    await openFloatingPanel();
    const res = await callHelperAction('gmail_open', {}, 15000);
    if (!res?.ok) {
      return { ok: false, error: res?.error || 'Could not open Gmail.' };
    }
    if (res.needsLogin) {
      window.jarvis.action('Gmail login needed');
      return { ok: true, needsLogin: true, message: 'Please log in to Gmail once in this window.' };
    }
    window.jarvis.action('Gmail opened');
    return { ok: true, loggedIn: true };
  }

  if (name === 'write_email') {
    const to = normalizeEmailAddress(args.to_address);
    if (!isValidEmail(to)) {
      return {
        ok: false,
        invalidEmail: true,
        message: 'That email address does not look valid. Ask the user to spell it.',
      };
    }
    const subject = String(args.subject || '').trim();
    const body = String(args.body || '').trim();

    await openFloatingPanel();
    const res = await callHelperAction('gmail_write', { to, subject, body }, 15000);
    if (res?.needsLogin) {
      window.jarvis.action('Gmail login needed');
      return { ok: false, needsLogin: true, message: 'Please log in to Gmail once in this window.' };
    }
    if (!res?.ok) {
      return { ok: false, error: res?.error || 'Could not open the compose window in Gmail.' };
    }

    lastDraft = { to, subject, body };
    sendArmedAt = 0;
    userConfirmedSendAt = 0;
    window.jarvis.action(`Draft to ${to}`);
    return { ok: true, to, subject };
  }

  if (name === 'update_email') {
    const nextSubject = typeof args.subject === 'string' ? args.subject : lastDraft.subject;
    const nextBody = typeof args.body === 'string' ? args.body : lastDraft.body;

    let res = await callHelperAction(
      'gmail_update',
      { to: lastDraft.to, subject: nextSubject, body: nextBody },
      15000,
    );
    if (res?.needsReopen) {
      await openFloatingPanel();
      res = await callHelperAction(
        'gmail_write',
        { to: lastDraft.to, subject: nextSubject, body: nextBody },
        15000,
      );
    }
    if (res?.needsLogin) {
      window.jarvis.action('Gmail login needed');
      return { ok: false, needsLogin: true, message: 'Please log in to Gmail once in this window.' };
    }
    if (!res?.ok) {
      return { ok: false, error: res?.error || 'Could not update the draft in Gmail.' };
    }

    lastDraft = { ...lastDraft, subject: nextSubject, body: nextBody };
    sendArmedAt = 0;
    userConfirmedSendAt = 0;
    window.jarvis.action('Draft updated');
    return { ok: true };
  }

  if (name === 'send_email') {
    const now = Date.now();
    const withinWindow = sendArmedAt > 0 && now - sendArmedAt <= 2 * 60 * 1000;

    if (!withinWindow || args.confirmed !== true) {
      sendArmedAt = now;
      userConfirmedSendAt = 0;
      sendTranscriptBuf = '';
      return { ok: false, needsConfirmation: true, message: 'Ask the user: Ready to send it?' };
    }

    if (userConfirmedSendAt < sendArmedAt) {
      await new Promise(r => setTimeout(r, 400));
    }
    if (userConfirmedSendAt < sendArmedAt) {
      return { ok: false, needsConfirmation: true, message: 'Ask the user: Ready to send it?' };
    }

    const res = await callHelperAction('gmail_send', {}, 15000);
    if (res?.needsLogin) {
      window.jarvis.action('Gmail login needed');
      return { ok: false, needsLogin: true, message: 'Please log in to Gmail once in this window.' };
    }
    if (!res?.ok) {
      return { ok: false, error: res?.error || 'Could not send the email in Gmail.' };
    }

    sendArmedAt = 0;
    userConfirmedSendAt = 0;
    window.jarvis.action('Email sent');
    return { ok: true, sent: true, message: 'Message sent. Confirm to the user in one line.' };
  }

  if (name === 'build_page') {
    const recentWords = Date.now() - lastUserCaption.at <= 30_000 ? lastUserCaption.text : '';
    const asksToOpenSaved =
      Boolean(recentWords) &&
      /\b(open|show|bring\s+back)\b/i.test(recentWords) &&
      !/\b(build|make|create|new)\b/i.test(recentWords);

    if (asksToOpenSaved) {
      const saved = await resolveSavedPage();
      if (saved) {
        await bringJarvisToFront();
        pageViewer.show(saved.name, saved.html);
        window.jarvis.action(`Opened ${saved.name}`);
        return { ok: true, openedExisting: true, name: saved.name };
      }
    }

    if (pageBuildInFlight) {
      return { ok: false, error: 'A page build is already in progress.' };
    }

    await bringJarvisToFront();
    const description = String(args.description || '').trim();
    if (!description) {
      return { ok: false, error: 'Missing page description.' };
    }

    pageBuildInFlight = true;
    window.jarvis.action('Building the page');

    (async () => {
      try {
        const result = await pageBuilder.build(description);
        if (!isAwake) return;
        pageViewer.show(result.name, result.html);
        resetIdleTimer();
        live.sendEvent('[EVENT] Page ready');
      } catch (err) {
        if (!isAwake) return;
        live.sendEvent(`[EVENT] Page build failed: ${err?.message || 'Could not build the page.'}`);
      } finally {
        pageBuildInFlight = false;
      }
    })();

    return { ok: true, status: 'started' };
  }

  if (name === 'edit_page') {
    if (pageBuildInFlight) {
      return { ok: false, error: 'A page update is already in progress.' };
    }
    const change = String(args.change || '').trim();
    if (!change) {
      return { ok: false, error: 'Missing requested change.' };
    }

    let currentName = pageViewer.getName();
    let currentHtml = pageViewer.getCleanHtml();
    if (!currentHtml) {
      const saved = await resolveSavedPage();
      if (saved) {
        currentName = saved.name;
        currentHtml = saved.html;
      }
    }
    if (!currentHtml) {
      return { ok: false, error: 'No page is currently open to edit.' };
    }

    pageBuildInFlight = true;
    window.jarvis.action('Building the page');

    (async () => {
      try {
        const result = await pageBuilder.edit({ name: currentName, html: currentHtml, change });
        if (!isAwake) return;
        pageViewer.show(result.name, result.html);
        resetIdleTimer();
        live.sendEvent('[EVENT] Page ready');
      } catch (err) {
        if (!isAwake) return;
        live.sendEvent(`[EVENT] Page edit failed: ${err?.message || 'Could not edit the page.'}`);
      } finally {
        pageBuildInFlight = false;
      }
    })();

    return { ok: true, status: 'started' };
  }

  if (name === 'scroll_page') {
    const target = args.target || args.direction || args.section || args.direction_or_section || '';
    return await pageViewer.scroll(target);
  }

  if (name === 'close_page') {
    pageViewer.close();
    return { ok: true };
  }

  if (name === 'save_page') {
    let nameToSave = pageViewer.getName();
    let htmlToSave = pageViewer.getCleanHtml();
    if (!htmlToSave) {
      const saved = loadLastPageFromStorage();
      if (saved) {
        nameToSave = saved.name;
        htmlToSave = saved.html;
      }
    }
    if (!htmlToSave) {
      return { ok: false, error: 'No page to save yet.' };
    }
    const res = await callHelperAction('page_save', { name: nameToSave, html: htmlToSave });
    if (!res?.ok) {
      return { ok: false, error: res?.error || 'Could not save the page to Desktop.' };
    }
    window.jarvis.action('Saved to Desktop');
    return { ok: true, message: 'Saved to your Desktop', name: res.name };
  }

  if (name === 'open_last_page') {
    formState = { name: '', guests: '' };
    return await openSavedPageInViewer();
  }

  if (name === 'fill_form') {
    if (!pageViewer.isOpen()) {
      return { ok: false, error: 'No page is currently open.' };
    }
    const fieldsRes = await pageViewer.sendCommand('getFields');
    const fields = Array.isArray(fieldsRes?.result) ? fieldsRes.result : [];
    if (fields.length === 0) {
      return { ok: false, error: 'Could not find a booking form on this page.' };
    }
    await pageViewer.scroll('book a table');

    const nameField =
      fields.find(f => f.type !== 'select' && /name/i.test(`${f.name} ${f.label}`)) ||
      fields.find(f => f.type !== 'select');
    const guestsField =
      fields.find(f => f.type === 'select' || /guest|people|party|size/i.test(`${f.name} ${f.label}`)) ||
      fields.find(f => f.type === 'select');

    const incomingName = typeof args.name === 'string' ? args.name.trim() : '';
    const incomingGuests = parseGuestsCount(args.guests);

    if (incomingName || incomingGuests) {
      window.jarvis.action('Filling the form');
    }

    if (incomingName && nameField) {
      await pageViewer.sendCommand(
        'fillField',
        { name: nameField.name || nameField.label, value: incomingName },
        10000,
      );
      formState.name = incomingName;
    }

    if (incomingGuests && guestsField) {
      await pageViewer.sendCommand(
        'fillField',
        { name: guestsField.name || guestsField.label, value: incomingGuests },
        6000,
      );
      formState.guests = incomingGuests;
    }

    const missing = [];
    if (!formState.name) missing.push('name');
    if (!formState.guests) missing.push('number of people');

    if (missing.length > 0) {
      return {
        ok: true,
        filled: { ...formState },
        missing,
        message: `Ask the user for the ${missing.join(' and ')} in one short question.`,
      };
    }

    return { ok: true, filled: { ...formState }, readyToSubmit: true };
  }

  if (name === 'submit_form') {
    if (!pageViewer.isOpen()) {
      return { ok: false, error: 'No page is currently open.' };
    }
    if (Date.now() - lastSubmitIntentAt > 30_000) {
      await new Promise(r => setTimeout(r, 300));
    }
    if (Date.now() - lastSubmitIntentAt > 30_000) {
      return {
        ok: false,
        needsConfirmation: true,
        message: 'Ask the user if they want you to submit the booking.',
      };
    }

    const res = await pageViewer.sendCommand('submitForm');
    if (!res?.ok) {
      return { ok: false, error: res?.error || 'Could not submit the booking form.' };
    }

    lastSubmitIntentAt = 0;
    formState = { name: '', guests: '' };
    window.jarvis.action('Table booked');
    return { ok: true, message: 'Table booked. Confirm to the user in one short line.' };
  }

  if (name === 'hands_on') {
    try {
      await hands.start();
      return { ok: true };
    } catch (err) {
      return { ok: false, error: err?.message || 'Could not start hand tracking.' };
    }
  }

  if (name === 'hands_off') {
    hands.stop();
    return { ok: true };
  }

  if (name === 'hand_view') {
    return await hands.setPreview(Boolean(args.on));
  }

  return { ok: false, error: `Unknown tool: ${name}` };
}

const live = createGeminiLiveManager({
  audio,
  onReady: ({ isResuming }) => {
    if (!isAwake) return;
    liveConnectedThisWake = true;
    resetIdleTimer();
    const { hadSpeech } = audio.flushPreconnectBuffer(pcm => live.sendPcmChunk(pcm));
    if (!isResuming && !hadSpeech && !lastCaptionText) {
      live.sendGreetingTrigger();
    }
  },
  onOutputCaption: text => {
    if (!isAwake) return;
    resetIdleTimer();
    window.jarvis.say(text);
  },
  onInputTranscript: text => {
    if (!isAwake) return;
    resetIdleTimer();
    inputTranscriptBuf = (inputTranscriptBuf + ' ' + text).slice(-200);
    trackSendConfirmation(text);
    trackSubmitIntent(text);
    if (containsGoodbyeJarvis(inputTranscriptBuf)) {
      pendingSleep = true;
    }
  },
  onInterrupted: () => {
    if (!isAwake) return;
    if (speechEndTimer) {
      clearTimeout(speechEndTimer);
      speechEndTimer = null;
    }
    window.jarvis.endTurn();
    window.jarvis.state('listening');
  },
  onTurnComplete: async () => {
    if (!isAwake) return;
    window.jarvis.endTurn();
    inputTranscriptBuf = '';
    lastCaptionText = '';
    resetIdleTimer();
    if (pendingSleep) {
      await audio.whenPlaybackDone();
      if (isAwake) await goToSleep();
    }
  },
  onThinking: () => {
    if (!isAwake || audio.isSpeaking()) return;
    window.jarvis.state('thinking');
  },
  onGoToSleep: () => {
    if (!isAwake) return;
    pendingSleep = true;
    if (sleepWaitTimer) clearTimeout(sleepWaitTimer);
    sleepWaitTimer = setTimeout(async () => {
      sleepWaitTimer = null;
      await audio.whenPlaybackDone();
      if (isAwake) await goToSleep();
    }, 250);
  },
  onToolCall: handleLiveToolCall,
  onQuotaExhausted: handleQuotaExhausted,
  onConnectionFailed: async () => {
    await stopSessionOnly();
    window.jarvis.say("I can't reach Gemini right now.");
    window.jarvis.endTurn();
    window.jarvis.state('error');
  },
});

async function stopSessionOnly() {
  isAwake = false;
  pendingSleep = false;
  pageBuildInFlight = false;
  lastSubmitIntentAt = 0;
  formState = { name: '', guests: '' };
  sendArmedAt = 0;
  userConfirmedSendAt = 0;
  sendTranscriptBuf = '';
  lastDraft = { to: '', subject: '', body: '' };
  clearTimers();
  hands.stop();
  pageViewer.close();
  screenWatcher.stop();
  screenWatcher.clearAnnounced();
  closeFloatingPanel();
  captions.stop();
  audio.stopPlayback();
  await audio.stopMic();
  await live.stop();
}

async function wakeUp(heardText) {
  if (isAwake) return;
  isAwake = true;
  pendingSleep = false;
  liveConnectedThisWake = false;
  inputTranscriptBuf = '';
  lastCaptionText = '';

  tabChannel?.postMessage({ type: 'takeover', tabId });

  // Never run wake listener and caption recognizer at the same time
  wakeListener.stop();

  window.jarvis.wake(heardText || 'Hi Jarvis');
  resetIdleTimer();

  captions.start();
  live.start();

  try {
    await audio.startMic({
      bufferWhileConnecting: true,
      shouldBuffer: () => !liveConnectedThisWake,
    });
  } catch {
    await goToSleep();
  }
}

async function goToSleep() {
  if (!isAwake) return;
  await stopSessionOnly();
  window.jarvis.sleep();
  wakeListener.start();
}

if (tabChannel) {
  tabChannel.onmessage = event => {
    const msg = event?.data;
    if (msg?.type === 'takeover' && msg.tabId !== tabId) {
      if (isAwake) goToSleep();
    }
  };
}

const shutdownAll = () => {
  isAwake = false;
  pendingSleep = false;
  pageBuildInFlight = false;
  clearTimers();
  hands.stop();
  pageViewer.close();
  screenWatcher.stop();
  closeFloatingPanel();
  captions.stop();
  wakeListener.stop();
  audio.stopPlayback();
  audio.stopMic();
  live.stop();
};

window.addEventListener('beforeunload', shutdownAll);
window.addEventListener('pagehide', shutdownAll);

setBootHook(async () => {
  await audio.resume();
  const wakeOk = !isAwake ? wakeListener.start() : true;
  // Warm up MediaPipe Hand Landmarker in background so hands_on is instant
  hands.preload().catch(() => {});
  return {
    wakeWord: wakeOk,
  };
});
