const SAMPLE_RATE_IN = 16000;
const SAMPLE_RATE_OUT = 24000;
const CHUNK_SAMPLES = 480; // 30 ms at 16 kHz
const BUFFER_MAX_CHUNKS = 100; // 100 * 30 ms = 3 seconds
const SPEECH_RMS_THRESHOLD = 0.018;
const ECHO_AUDIBLE_THRESHOLD = 0.014;
const SILENCE_BYTES = new Int16Array(CHUNK_SAMPLES).buffer;

export function arrayBufferToBase64(buffer) {
  const bytes = new Uint8Array(buffer);
  let binary = '';
  const step = 0x8000;
  for (let i = 0; i < bytes.length; i += step) {
    binary += String.fromCharCode(...bytes.subarray(i, i + step));
  }
  return btoa(binary);
}

function base64ToInt16(base64) {
  const binary = atob(base64);
  const len = binary.length;
  const bytes = new Uint8Array(len);
  for (let i = 0; i < len; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return new Int16Array(bytes.buffer);
}

export function createAudioEngine({ onPcmChunk, onPlaybackStart, onPlaybackIdle, onMicSpeech, onLevel }) {
  let playbackCtx = null;
  let playbackAnalyser = null;
  let playbackTimeData = null;

  let micCtx = null;
  let micStream = null;
  let micSource = null;
  let micWorklet = null;
  let micGain = null;
  let workletLoaded = false;
  let micActive = false;

  let buffering = false;
  let preconnectBuffer = [];
  let bufferHadSpeech = false;

  let nextPlayTime = 0;
  const activeSources = new Set();
  const playbackWaiters = new Set();
  let speaking = false;

  // Echo guard state per Jarvis speech turn
  let speechStartedAt = 0;
  let echoSamples = [];
  let echoBaseline = null;
  let echoGateActive = false;
  let loudSince = 0;
  let bargeInOpen = false;

  // Background-safe setTimeout level meter loop
  let levelTimer = null;
  let latestMicRms = 0;

  const ensurePlaybackCtx = async () => {
    const AudioCtx = window.AudioContext || window.webkitAudioContext;
    if (!AudioCtx) return null;
    if (!playbackCtx) {
      try {
        playbackCtx = new AudioCtx({ sampleRate: SAMPLE_RATE_OUT });
      } catch {
        playbackCtx = new AudioCtx();
      }
      playbackAnalyser = playbackCtx.createAnalyser();
      playbackAnalyser.fftSize = 256;
      playbackTimeData = new Uint8Array(playbackAnalyser.fftSize);
      playbackAnalyser.connect(playbackCtx.destination);
    }
    if (playbackCtx.state === 'suspended') {
      await playbackCtx.resume().catch(() => {});
    }
    return playbackCtx;
  };

  const ensureMicCtx = async () => {
    const AudioCtx = window.AudioContext || window.webkitAudioContext;
    if (!AudioCtx) return null;
    if (!micCtx) {
      try {
        micCtx = new AudioCtx({ sampleRate: SAMPLE_RATE_IN });
      } catch {
        micCtx = new AudioCtx();
      }
      workletLoaded = false;
    }
    if (micCtx.state === 'suspended') {
      await micCtx.resume().catch(() => {});
    }
    if (!workletLoaded) {
      await micCtx.audioWorklet.addModule('/pcm-processor.js');
      workletLoaded = true;
    }
    return micCtx;
  };

  const resumeContexts = async () => {
    if (playbackCtx && playbackCtx.state === 'suspended') {
      await playbackCtx.resume().catch(() => {});
    }
    if (micCtx && micCtx.state === 'suspended') {
      await micCtx.resume().catch(() => {});
    }
  };

  document.addEventListener('visibilitychange', () => {
    resumeContexts();
  });

  const resetEchoGuard = () => {
    speechStartedAt = 0;
    echoSamples = [];
    echoBaseline = null;
    echoGateActive = false;
    loudSince = 0;
    bargeInOpen = false;
  };

  const applyEchoGuard = (pcm, rms) => {
    if (!speaking) return pcm;

    const now = Date.now();
    const elapsed = now - speechStartedAt;

    if (elapsed < 500) {
      echoSamples.push(rms);
      return pcm;
    }

    if (echoBaseline === null) {
      if (echoSamples.length > 0) {
        const sorted = [...echoSamples].sort((a, b) => a - b);
        const idx = Math.min(sorted.length - 1, Math.floor(sorted.length * 0.8));
        echoBaseline = sorted[idx];
      } else {
        echoBaseline = 0;
      }
      echoGateActive = echoBaseline >= ECHO_AUDIBLE_THRESHOLD;
    }

    if (!echoGateActive || bargeInOpen) {
      return pcm;
    }

    const interruptThreshold = Math.max(echoBaseline * 1.75, echoBaseline + 0.016);
    if (rms >= interruptThreshold) {
      if (!loudSince) loudSince = now;
      if (now - loudSince >= 150) {
        bargeInOpen = true;
        return pcm;
      }
    } else {
      loudSince = 0;
    }

    return SILENCE_BYTES;
  };

  const startLevelLoop = () => {
    if (levelTimer) return;
    const tick = () => {
      if (!micActive && !speaking) {
        levelTimer = null;
        onLevel?.(null);
        return;
      }
      if (speaking && playbackAnalyser && playbackTimeData) {
        playbackAnalyser.getByteTimeDomainData(playbackTimeData);
        let sum = 0;
        for (let i = 0; i < playbackTimeData.length; i++) {
          const v = (playbackTimeData[i] - 128) / 128;
          sum += v * v;
        }
        const rms = Math.sqrt(sum / playbackTimeData.length);
        onLevel?.(Math.min(1, rms * 3.8));
      } else {
        onLevel?.(Math.min(1, latestMicRms * 5.5));
      }
      levelTimer = setTimeout(tick, 60);
    };
    levelTimer = setTimeout(tick, 60);
  };

  const stopLevelLoop = () => {
    if (levelTimer) {
      clearTimeout(levelTimer);
      levelTimer = null;
    }
    onLevel?.(null);
  };

  const resolvePlaybackWaiters = () => {
    for (const resolve of playbackWaiters) resolve();
    playbackWaiters.clear();
  };

  const finishPlaybackIfIdle = () => {
    if (activeSources.size > 0) return;
    if (speaking) {
      speaking = false;
      resetEchoGuard();
      onPlaybackIdle?.();
    }
    resolvePlaybackWaiters();
  };

  const startMic = async ({ bufferWhileConnecting = true, shouldBuffer } = {}) => {
    await stopMic();
    await ensurePlaybackCtx();
    const ctx = await ensureMicCtx();
    if (!ctx) throw new Error('AudioContext unavailable');

    try {
      micStream = await navigator.mediaDevices.getUserMedia({
        audio: {
          echoCancellation: true,
          noiseSuppression: true,
          autoGainControl: true,
          channelCount: 1,
        },
      });
    } catch {
      micStream = await navigator.mediaDevices.getUserMedia({
        audio: {
          echoCancellation: true,
          noiseSuppression: true,
          autoGainControl: true,
        },
      });
    }

    buffering = typeof shouldBuffer === 'function' ? Boolean(shouldBuffer()) : Boolean(bufferWhileConnecting);
    preconnectBuffer = [];
    bufferHadSpeech = false;
    micActive = true;
    latestMicRms = 0;

    micSource = ctx.createMediaStreamSource(micStream);
    micWorklet = new AudioWorkletNode(ctx, 'pcm-capture-processor');
    micGain = ctx.createGain();
    micGain.gain.value = 0;

    micWorklet.port.onmessage = event => {
      if (!micActive) return;
      const { pcm, rms } = event.data || {};
      if (!pcm) return;

      latestMicRms = rms || 0;
      if (!speaking && latestMicRms >= SPEECH_RMS_THRESHOLD) {
        onMicSpeech?.(latestMicRms);
      }

      if (buffering) {
        if (latestMicRms >= SPEECH_RMS_THRESHOLD) bufferHadSpeech = true;
        preconnectBuffer.push(pcm);
        if (preconnectBuffer.length > BUFFER_MAX_CHUNKS) {
          preconnectBuffer.shift();
        }
        return;
      }

      const gatedPcm = applyEchoGuard(pcm, latestMicRms);
      onPcmChunk?.(gatedPcm);
    };

    micSource.connect(micWorklet);
    micWorklet.connect(micGain);
    micGain.connect(ctx.destination);
    startLevelLoop();
  };

  const flushPreconnectBuffer = sendFn => {
    const chunks = preconnectBuffer;
    const hadSpeech = bufferHadSpeech;
    preconnectBuffer = [];
    bufferHadSpeech = false;
    buffering = false;
    for (const chunk of chunks) {
      sendFn(chunk);
    }
    return { hadSpeech, chunkCount: chunks.length };
  };

  const stopMic = async () => {
    micActive = false;
    buffering = false;
    preconnectBuffer = [];
    bufferHadSpeech = false;
    latestMicRms = 0;

    if (micWorklet) {
      micWorklet.port.onmessage = null;
      try {
        micWorklet.disconnect();
      } catch {}
      micWorklet = null;
    }
    if (micSource) {
      try {
        micSource.disconnect();
      } catch {}
      micSource = null;
    }
    if (micGain) {
      try {
        micGain.disconnect();
      } catch {}
      micGain = null;
    }
    if (micStream) {
      micStream.getTracks().forEach(t => t.stop());
      micStream = null;
    }
    if (!speaking) stopLevelLoop();
  };

  const playPcmBase64 = async base64 => {
    if (!base64) return;
    try {
      const ctx = await ensurePlaybackCtx();
      if (!ctx) return;
      if (ctx.state === 'suspended') await ctx.resume();

      const int16 = base64ToInt16(base64);
      if (int16.length === 0) return;

      const float32 = new Float32Array(int16.length);
      for (let i = 0; i < int16.length; i++) {
        float32[i] = int16[i] / 32768;
      }

      const audioBuffer = ctx.createBuffer(1, float32.length, SAMPLE_RATE_OUT);
      audioBuffer.copyToChannel(float32, 0);

      const source = ctx.createBufferSource();
      source.buffer = audioBuffer;
      source.connect(playbackAnalyser);

      if (!speaking) {
        speaking = true;
        speechStartedAt = Date.now();
        echoSamples = [];
        echoBaseline = null;
        echoGateActive = false;
        loudSince = 0;
        bargeInOpen = false;
        startLevelLoop();
        onPlaybackStart?.();
      }

      const now = ctx.currentTime;
      const startAt = Math.max(now + 0.015, nextPlayTime);
      nextPlayTime = startAt + audioBuffer.duration;

      activeSources.add(source);
      source.onended = () => {
        activeSources.delete(source);
        try {
          source.disconnect();
        } catch {}
        finishPlaybackIfIdle();
      };
      source.start(startAt);
    } catch {
      await resumeContexts();
    }
  };

  const stopPlayback = () => {
    nextPlayTime = 0;
    for (const source of [...activeSources]) {
      source.onended = null;
      try {
        source.stop();
      } catch {}
      try {
        source.disconnect();
      } catch {}
    }
    activeSources.clear();
    if (speaking) {
      speaking = false;
      resetEchoGuard();
      onPlaybackIdle?.();
    }
    if (!micActive) stopLevelLoop();
    resolvePlaybackWaiters();
  };

  const whenPlaybackDone = () => {
    if (activeSources.size === 0) return Promise.resolve();
    return new Promise(resolve => playbackWaiters.add(resolve));
  };

  const resume = async () => {
    await ensurePlaybackCtx();
    await ensureMicCtx().catch(() => {});
    await resumeContexts();
  };

  return {
    resume,
    startMic,
    flushPreconnectBuffer,
    stopMic,
    playPcmBase64,
    stopPlayback,
    whenPlaybackDone,
    isSpeaking: () => speaking,
  };
}
