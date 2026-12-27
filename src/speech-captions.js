export function createSpeechCaptions({ isSpeaking, onCaption, onFinal }) {
  const SpeechRecognition = window.SpeechRecognition || window.webkitSpeechRecognition;
  const supported = Boolean(SpeechRecognition);

  let recognition = null;
  let active = false;
  let running = false;
  let backoffMs = 60;
  let hadError = false;
  let restartTimer = null;
  let watchdogTimer = null;
  let ignoreBeforeIndex = 0;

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
    rec.lang = 'en-IN';

    hadError = false;
    ignoreBeforeIndex = 0;

    rec.onstart = () => {
      if (recognition !== rec) return;
      running = true;
    };

    rec.onresult = event => {
      if (recognition !== rec || !active) return;
      backoffMs = 60;

      if (isSpeaking?.()) {
        // Ignore speech results captured while Jarvis is talking
        ignoreBeforeIndex = event.results.length;
        return;
      }

      let currentText = '';
      let lastFinal = '';
      for (let i = Math.max(ignoreBeforeIndex, event.resultIndex); i < event.results.length; i++) {
        const res = event.results[i];
        const t = (res[0]?.transcript || '').trim();
        if (!t) continue;
        currentText = t;
        if (res.isFinal) {
          lastFinal = t;
          ignoreBeforeIndex = i + 1;
        }
      }

      if (currentText) {
        onCaption?.(currentText);
      }
      if (lastFinal) {
        onFinal?.(lastFinal);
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
      scheduleRestart(hadError ? backoffMs : 60);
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
  };
}
