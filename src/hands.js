import { FilesetResolver, HandLandmarker } from '@mediapipe/tasks-vision';

const RING_CIRCUMFERENCE = 113.1;
const POINT_START_FRAMES = 3;
const POINT_STOP_FRAMES = 10;
const LOST_GRACE_MS = 600;
const DWELL_MOVE_PX = 12;
const DWELL_HOLD_MS = 1000;
const CLICK_COOLDOWN_MS = 1000;
const MAX_SCROLL_SPEED_PX = 900;

const HAND_CONNECTIONS = [
  [0, 1], [1, 2], [2, 3], [3, 4],
  [0, 5], [5, 6], [6, 7], [7, 8],
  [5, 9], [9, 10], [10, 11], [11, 12],
  [9, 13], [13, 14], [14, 15], [15, 16],
  [13, 17], [17, 18], [18, 19], [19, 20],
  [0, 17],
];

class LowPassFilter {
  constructor() {
    this.initialized = false;
    this.hat = 0;
  }
  reset() {
    this.initialized = false;
    this.hat = 0;
  }
  filter(value, alpha) {
    if (!this.initialized) {
      this.initialized = true;
      this.hat = value;
      return value;
    }
    this.hat = alpha * value + (1 - alpha) * this.hat;
    return this.hat;
  }
}

class OneEuroFilter {
  constructor({ minCutoff = 1.2, beta = 0.02, dCutoff = 1.0 } = {}) {
    this.minCutoff = minCutoff;
    this.beta = beta;
    this.dCutoff = dCutoff;
    this.x = new LowPassFilter();
    this.dx = new LowPassFilter();
    this.lastTime = null;
  }
  reset() {
    this.x.reset();
    this.dx.reset();
    this.lastTime = null;
  }
  alpha(cutoff, dt) {
    const tau = 1 / (2 * Math.PI * cutoff);
    return 1 / (1 + tau / dt);
  }
  filter(value, timestampSec) {
    if (this.lastTime == null) {
      this.lastTime = timestampSec;
      return this.x.filter(value, 1);
    }
    const dt = Math.max(1 / 120, Math.min(0.2, timestampSec - this.lastTime));
    this.lastTime = timestampSec;

    const prevX = this.x.initialized ? this.x.hat : value;
    const rawDx = (value - prevX) / dt;
    const edx = this.dx.filter(rawDx, this.alpha(this.dCutoff, dt));
    const cutoff = this.minCutoff + this.beta * Math.abs(edx);
    return this.x.filter(value, this.alpha(cutoff, dt));
  }
}

function dist2D(a, b) {
  return Math.hypot(a.x - b.x, a.y - b.y);
}

function isPointingPose(lm) {
  if (!lm || lm.length < 21) return false;
  const wrist = lm[0];
  const indexRatio = dist2D(lm[8], wrist) / Math.max(1e-5, dist2D(lm[6], wrist));
  const middleRatio = dist2D(lm[12], wrist) / Math.max(1e-5, dist2D(lm[10], wrist));
  const ringRatio = dist2D(lm[16], wrist) / Math.max(1e-5, dist2D(lm[14], wrist));
  const pinkyRatio = dist2D(lm[20], wrist) / Math.max(1e-5, dist2D(lm[18], wrist));

  return indexRatio > 1.0 && middleRatio <= 1.15 && ringRatio <= 1.15 && pinkyRatio <= 1.15;
}

function clamp(v, min, max) {
  return Math.max(min, Math.min(max, v));
}

export function createHandController({ pageViewer, onStatusAction }) {
  const videoEl = document.getElementById('handVideo');
  const cursorEl = document.getElementById('handCursor');
  const cursorArcEl = document.getElementById('handCursorArc');
  const previewEl = document.getElementById('handPreview');
  const canvasEl = document.getElementById('handCanvas');
  const gestureEl = document.getElementById('handGesture');
  const fpsEl = document.getElementById('handFps');
  const previewCtx = canvasEl?.getContext('2d') || null;

  let landmarker = null;
  let preloadPromise = null;

  let active = false;
  let previewVisible = false;
  let stream = null;
  let rvfcId = null;
  let fallbackTimer = null;

  const filterX = new OneEuroFilter({ minCutoff: 1.2, beta: 0.02, dCutoff: 1.0 });
  const filterY = new OneEuroFilter({ minCutoff: 1.2, beta: 0.02, dCutoff: 1.0 });

  let pointing = false;
  let pointUpStreak = 0;
  let pointDownStreak = 0;
  let lastHandSeenAt = 0;
  let cursorX = window.innerWidth * 0.5;
  let cursorY = window.innerHeight * 0.5;

  let lastFrameAt = 0;
  let lastDetectMs = 0;
  let fpsCount = 0;
  let fpsWindowStart = 0;
  let currentFps = 0;
  let currentGesture = 'none';
  let clickLabelUntil = 0;

  // Edge scroll + dwell click state
  let scrollRemainder = 0;
  let knownScrollY = 0;
  let knownMaxY = 0;
  let lastHoverCheckAt = 0;
  let hoverInFlight = false;
  let lastClickable = false;

  let dwellAnchorX = 0;
  let dwellAnchorY = 0;
  let dwellStartedAt = 0;
  let clickCooldownUntil = 0;

  const setRingProgress = progress => {
    if (!cursorArcEl) return;
    const clamped = clamp(progress, 0, 1);
    cursorArcEl.style.strokeDashoffset = (RING_CIRCUMFERENCE * (1 - clamped)).toFixed(2);
  };

  const resetDwell = () => {
    dwellStartedAt = 0;
    setRingProgress(0);
  };

  const hideCursor = () => {
    cursorEl?.classList.remove('on');
    pageViewer?.setScrollEdge(null);
    resetDwell();
    lastClickable = false;
  };

  const showCursorAt = (x, y) => {
    if (!cursorEl) return;
    cursorEl.style.left = `${x.toFixed(1)}px`;
    cursorEl.style.top = `${y.toFixed(1)}px`;
    cursorEl.classList.add('on');
    const eye = document.getElementById('jarvisEye');
    if (eye) {
      const dx = (x / Math.max(1, window.innerWidth) - 0.5) * 22;
      const dy = (y / Math.max(1, window.innerHeight) - 0.5) * 8;
      eye.style.setProperty('--eye-x', `${dx.toFixed(1)}px`);
      eye.style.setProperty('--eye-y', `${dy.toFixed(1)}px`);
    }
  };

  const preload = () => {
    if (landmarker) return Promise.resolve(landmarker);
    if (preloadPromise) return preloadPromise;

    preloadPromise = (async () => {
      const vision = await FilesetResolver.forVisionTasks('/mediapipe');
      const baseOpts = {
        modelAssetPath: '/models/hand_landmarker.task',
        delegate: 'GPU',
      };
      const common = {
        runningMode: 'VIDEO',
        numHands: 1,
        minHandDetectionConfidence: 0.5,
        minHandPresenceConfidence: 0.5,
        minTrackingConfidence: 0.5,
      };
      try {
        landmarker = await HandLandmarker.createFromOptions(vision, {
          baseOptions: baseOpts,
          ...common,
        });
      } catch {
        landmarker = await HandLandmarker.createFromOptions(vision, {
          baseOptions: { ...baseOpts, delegate: 'CPU' },
          ...common,
        });
      }
      return landmarker;
    })().catch(err => {
      preloadPromise = null;
      throw err;
    });

    return preloadPromise;
  };

  const drawPreview = (landmarks, gesture) => {
    if (!previewVisible || !previewCtx || !canvasEl || !videoEl) return;
    const W = canvasEl.width;
    const H = canvasEl.height;

    previewCtx.save();
    previewCtx.clearRect(0, 0, W, H);
    previewCtx.translate(W, 0);
    previewCtx.scale(-1, 1);
    previewCtx.drawImage(videoEl, 0, 0, W, H);

    // Subtle mapped active box (middle 60%)
    previewCtx.strokeStyle = 'rgba(255, 79, 163, 0.28)';
    previewCtx.lineWidth = 1;
    previewCtx.strokeRect(W * 0.2, H * 0.2, W * 0.6, H * 0.6);

    if (landmarks) {
      previewCtx.strokeStyle = 'rgba(255, 79, 163, 0.85)';
      previewCtx.lineWidth = 1.5;
      for (const [a, b] of HAND_CONNECTIONS) {
        const p1 = landmarks[a];
        const p2 = landmarks[b];
        previewCtx.beginPath();
        previewCtx.moveTo(p1.x * W, p1.y * H);
        previewCtx.lineTo(p2.x * W, p2.y * H);
        previewCtx.stroke();
      }
      for (let i = 0; i < landmarks.length; i++) {
        const p = landmarks[i];
        previewCtx.fillStyle = i === 8 ? '#FF4FA3' : '#ffffff';
        previewCtx.beginPath();
        previewCtx.arc(p.x * W, p.y * H, i === 8 ? 4 : 2.2, 0, Math.PI * 2);
        previewCtx.fill();
      }
    }
    previewCtx.restore();

    if (gestureEl) gestureEl.textContent = gesture;
    if (fpsEl) fpsEl.textContent = `${currentFps} fps`;
  };

  const triggerHoverProbe = async (ix, iy, now) => {
    if (hoverInFlight || now - lastHoverCheckAt < 80) return;
    lastHoverCheckAt = now;
    hoverInFlight = true;
    try {
      const res = await pageViewer.sendCommand('hover', { x: ix, y: iy }, 600);
      if (res?.ok && res.result) {
        lastClickable = Boolean(res.result.clickable);
        if (typeof res.result.y === 'number') knownScrollY = res.result.y;
        if (typeof res.result.maxY === 'number') knownMaxY = res.result.maxY;
      }
    } finally {
      hoverInFlight = false;
    }
  };

  const handlePointerOverPage = (now, dt) => {
    const rect = pageViewer?.getFrameRect();
    if (!rect) {
      pageViewer?.setScrollEdge(null);
      resetDwell();
      lastClickable = false;
      currentGesture = now < clickLabelUntil ? 'click' : 'point';
      return;
    }

    const inside =
      cursorX >= rect.left &&
      cursorX <= rect.right &&
      cursorY >= rect.top &&
      cursorY <= rect.bottom;

    if (!inside) {
      pageViewer.setScrollEdge(null);
      resetDwell();
      lastClickable = false;
      currentGesture = now < clickLabelUntil ? 'click' : 'point';
      return;
    }

    const ix = cursorX - rect.left;
    const iy = cursorY - rect.top;
    const relY = iy / Math.max(1, rect.height);

    let scrollDir = 0;
    let depth = 0;
    if (relY < 0.3) {
      scrollDir = -1;
      depth = clamp((0.3 - relY) / 0.3, 0, 1);
    } else if (relY > 0.7) {
      scrollDir = 1;
      depth = clamp((relY - 0.7) / 0.3, 0, 1);
    }

    const canScrollDir =
      scrollDir === -1
        ? knownScrollY > 1
        : scrollDir === 1
          ? knownMaxY === 0 || knownScrollY < knownMaxY - 1
          : false;

    if (scrollDir !== 0 && canScrollDir) {
      resetDwell();
      lastClickable = false;
      pageViewer.setScrollEdge(scrollDir < 0 ? 'top' : 'bottom');
      currentGesture = 'scroll';

      // Smooth easing in and out (cubic smoothstep)
      const eased = depth * depth * (3 - 2 * depth);
      const delta = scrollDir * eased * MAX_SCROLL_SPEED_PX * dt + scrollRemainder;
      const intDelta = Math.trunc(delta);
      scrollRemainder = delta - intDelta;
      if (intDelta !== 0) {
        pageViewer.sendCommand('scrollBy', { dy: intDelta }, 500).then(res => {
          if (res?.ok && res.result) {
            knownScrollY = res.result.y;
            knownMaxY = res.result.maxY;
          }
        });
      }
      return;
    }

    // Middle 40% OR edge zone when page cannot scroll further that way -> hover + dwell click
    scrollRemainder = 0;
    pageViewer.setScrollEdge(null);
    triggerHoverProbe(ix, iy, now);

    if (now < clickCooldownUntil) {
      resetDwell();
      currentGesture = now < clickLabelUntil ? 'click' : 'point';
      return;
    }

    const moved = Math.hypot(cursorX - dwellAnchorX, cursorY - dwellAnchorY);
    if (!dwellStartedAt || moved >= DWELL_MOVE_PX) {
      dwellAnchorX = cursorX;
      dwellAnchorY = cursorY;
      dwellStartedAt = now;
      setRingProgress(0);
      currentGesture = now < clickLabelUntil ? 'click' : 'point';
      return;
    }

    if (!lastClickable) {
      dwellStartedAt = now;
      setRingProgress(0);
      currentGesture = now < clickLabelUntil ? 'click' : 'point';
      return;
    }

    const elapsed = now - dwellStartedAt;
    const progress = elapsed / DWELL_HOLD_MS;
    setRingProgress(progress);
    currentGesture = now < clickLabelUntil ? 'click' : 'point';

    if (progress >= 1) {
      clickCooldownUntil = now + CLICK_COOLDOWN_MS;
      clickLabelUntil = now + 450;
      currentGesture = 'click';
      resetDwell();

      cursorEl?.classList.add('pop');
      setTimeout(() => cursorEl?.classList.remove('pop'), 180);

      pageViewer.sendCommand('click', { x: ix, y: iy }, 800);
    }
  };

  const processFrame = nowMs => {
    if (!active || document.hidden || !videoEl || !landmarker || videoEl.readyState < 2) {
      return;
    }

    const dt = lastFrameAt ? Math.min(0.1, (nowMs - lastFrameAt) / 1000) : 1 / 30;
    lastFrameAt = nowMs;

    if (!fpsWindowStart) fpsWindowStart = nowMs;
    fpsCount += 1;
    if (nowMs - fpsWindowStart >= 500) {
      currentFps = Math.round((fpsCount * 1000) / (nowMs - fpsWindowStart));
      fpsCount = 0;
      fpsWindowStart = nowMs;
    }

    const detectTs = Math.max(lastDetectMs + 1, Math.round(nowMs));
    lastDetectMs = detectTs;
    const result = landmarker.detectForVideo(videoEl, detectTs);
    const lm = result?.landmarks?.[0] || null;
    const now = performance.now();

    if (lm) {
      if (isPointingPose(lm)) {
        pointUpStreak += 1;
        pointDownStreak = 0;
        lastHandSeenAt = now;

        if (!pointing && pointUpStreak >= POINT_START_FRAMES) {
          pointing = true;
          filterX.reset();
          filterY.reset();
          dwellAnchorX = cursorX;
          dwellAnchorY = cursorY;
          dwellStartedAt = 0;
        }

        if (pointing) {
          const tip = lm[8];
          const mirroredX = 1 - tip.x;
          const mappedX = clamp((mirroredX - 0.2) / 0.6, 0, 1) * window.innerWidth;
          const mappedY = clamp((tip.y - 0.2) / 0.6, 0, 1) * window.innerHeight;
          const tSec = nowMs / 1000;
          cursorX = clamp(filterX.filter(mappedX, tSec), 0, window.innerWidth);
          cursorY = clamp(filterY.filter(mappedY, tSec), 0, window.innerHeight);

          showCursorAt(cursorX, cursorY);
          handlePointerOverPage(now, dt);
        } else {
          currentGesture = 'none';
        }
      } else {
        pointUpStreak = 0;
        pointDownStreak += 1;
        if (pointing && pointDownStreak >= POINT_STOP_FRAMES) {
          pointing = false;
          hideCursor();
          currentGesture = 'none';
        } else if (pointing) {
          showCursorAt(cursorX, cursorY);
          currentGesture = now < clickLabelUntil ? 'click' : 'point';
        } else {
          currentGesture = 'none';
        }
      }
    } else {
      pointUpStreak = 0;
      if (pointing) {
        if (now - lastHandSeenAt <= LOST_GRACE_MS) {
          showCursorAt(cursorX, cursorY);
          currentGesture = now < clickLabelUntil ? 'click' : 'point';
        } else {
          pointing = false;
          hideCursor();
          currentGesture = 'none';
        }
      } else {
        currentGesture = 'none';
      }
    }

    drawPreview(lm, currentGesture);
  };

  const scheduleNextFrame = () => {
    if (!active || document.hidden || !videoEl) return;
    if (typeof videoEl.requestVideoFrameCallback === 'function') {
      rvfcId = videoEl.requestVideoFrameCallback((_now, metadata) => {
        rvfcId = null;
        if (!active || document.hidden) return;
        processFrame(metadata?.mediaTime ? performance.now() : performance.now());
        scheduleNextFrame();
      });
    } else {
      fallbackTimer = setTimeout(() => {
        fallbackTimer = null;
        if (!active || document.hidden) return;
        processFrame(performance.now());
        scheduleNextFrame();
      }, 33);
    }
  };

  const stopLoop = () => {
    if (rvfcId != null && videoEl && typeof videoEl.cancelVideoFrameCallback === 'function') {
      try {
        videoEl.cancelVideoFrameCallback(rvfcId);
      } catch {}
      rvfcId = null;
    }
    if (fallbackTimer) {
      clearTimeout(fallbackTimer);
      fallbackTimer = null;
    }
  };

  document.addEventListener('visibilitychange', () => {
    if (!active) return;
    if (document.hidden) {
      stopLoop();
      hideCursor();
      videoEl?.pause?.();
    } else {
      videoEl?.play?.().catch(() => {});
      scheduleNextFrame();
    }
  });

  const start = async () => {
    if (active) return { ok: true };
    await preload();

    try {
      stream = await navigator.mediaDevices.getUserMedia({
        video: {
          width: { ideal: 1280 },
          height: { ideal: 720 },
          frameRate: { ideal: 30 },
        },
      });
    } catch {
      stream = await navigator.mediaDevices.getUserMedia({
        video: {
          width: { ideal: 640 },
          height: { ideal: 480 },
          frameRate: { ideal: 30 },
        },
      });
    }

    if (!videoEl) throw new Error('Hand video element missing');
    videoEl.srcObject = stream;
    await videoEl.play();

    active = true;
    pointing = false;
    pointUpStreak = 0;
    pointDownStreak = 0;
    lastFrameAt = 0;
    fpsCount = 0;
    fpsWindowStart = 0;
    currentGesture = 'none';
    filterX.reset();
    filterY.reset();
    hideCursor();
    onStatusAction?.('Hand tracking on');

    if (!document.hidden) {
      scheduleNextFrame();
    }
    return { ok: true };
  };

  const stop = () => {
    const wasActive = active;
    active = false;
    pointing = false;
    pointUpStreak = 0;
    pointDownStreak = 0;
    currentGesture = 'none';
    stopLoop();
    hideCursor();

    if (videoEl) {
      try {
        videoEl.pause();
      } catch {}
      videoEl.srcObject = null;
    }
    if (stream) {
      stream.getTracks().forEach(t => t.stop());
      stream = null;
    }
    setPreview(false);
    if (wasActive) {
      onStatusAction?.('Hand tracking off');
    }
  };

  const setPreview = async on => {
    previewVisible = Boolean(on);
    if (previewVisible && !active) {
      await start();
    }
    if (previewEl) {
      previewEl.hidden = !previewVisible;
    }
    if (!previewVisible && previewCtx && canvasEl) {
      previewCtx.clearRect(0, 0, canvasEl.width, canvasEl.height);
    }
    return { ok: true, preview: previewVisible };
  };

  return {
    preload,
    start,
    stop,
    setPreview,
    isActive: () => active,
  };
}
