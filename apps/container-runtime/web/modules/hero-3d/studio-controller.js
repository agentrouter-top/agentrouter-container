import {
  DEFAULT_BEAT_DURATION_MS,
  REDUCED_MOTION_LOCAL_T,
  clamp
} from './constants-math.js';
import {
  createChromeUpdater,
  ensureStageMarkup,
  queryStageElements
} from './dom-stage.js';
import {
  bindStageInteractions,
  computeInitialInView,
  createPointerState,
  isPointerMoving,
  resetPointerState,
  stepPointerDamping
} from './lifecycle-input.js';
import { mountHero3DScene } from './studio-scene-assembly.js';

export function createHero3DController(stageEl, options, recreate) {
  ensureStageMarkup(stageEl);
  const dom = queryStageElements(stageEl);
  const { canvas, bubble, stepEls, stems, fallback } = dom;

  const duration =
    Number.isFinite(options.beatDurationMs) && options.beatDurationMs > 0
      ? options.beatDurationMs
      : DEFAULT_BEAT_DURATION_MS;

  const motionQuery =
    typeof window.matchMedia === 'function'
      ? window.matchMedia('(prefers-reduced-motion: reduce)')
      : null;

  let reducedMotion = Boolean(motionQuery?.matches);
  let beat = 0;
  let localT = reducedMotion ? REDUCED_MOTION_LOCAL_T : 0;
  let paused = false;
  let debugPose = false;
  let destroyed = false;
  let inView = true;
  let webglOk = false;
  let needsRender = false;
  let raf = 0;
  let previousTime = 0;
  let width = 1;
  let height = 1;
  let mobile = false;
  let mountedScene = null;
  let observers = null;

  const cleanup = [];
  const pointer = createPointerState();

  function listen(target, type, fn, opts) {
    target.addEventListener(type, fn, opts);
    cleanup.push(() => target.removeEventListener(type, fn, opts));
  }

  const { updateChrome } = createChromeUpdater({
    stageEl,
    dom,
    options,
    onBubbleContentChange: () => mountedScene?.markBubbleMetricsDirty()
  });

  function canAnimate() {
    return (
      !destroyed &&
      webglOk &&
      inView &&
      !document.hidden &&
      !paused &&
      !debugPose &&
      (!reducedMotion || isPointerMoving(pointer))
    );
  }

  function stopLoop() {
    if (raf) cancelAnimationFrame(raf);
    raf = 0;
    previousTime = 0;
  }

  function startLoop() {
    if (!raf && canAnimate()) raf = requestAnimationFrame(frame);
  }

  function renderNow(force = false) {
    if (destroyed) return;
    updateChrome(beat, localT, { reducedMotion, debugPose });
    if (!webglOk || !mountedScene) return;
    if (force || (inView && !document.hidden)) {
      needsRender = false;
      mountedScene.draw({ beat, localT, width, height, mobile, pointer });
    } else {
      needsRender = true;
    }
  }

  function frame(now) {
    raf = 0;
    if (!canAnimate()) return;

    const delta = previousTime ? Math.min(80, now - previousTime) : 0;
    previousTime = now;

    if (!reducedMotion) {
      localT += delta / duration;
      while (localT >= 1) {
        localT -= 1;
        beat = (beat + 1) % 4;
      }
    }

    stepPointerDamping(pointer, delta);
    renderNow();

    if (!reducedMotion || isPointerMoving(pointer)) startLoop();
    else previousTime = 0;
  }

  function resize() {
    if (destroyed) return;
    width = Math.max(1, stageEl.clientWidth);
    height = Math.max(1, stageEl.clientHeight);
    mobile = width <= 600;

    if (stems) stems.setAttribute('viewBox', `0 0 ${width} ${height}`);
    if (webglOk && mountedScene) {
      mountedScene.resizeViewport({ width, height, mobile });
    }
    renderNow();
  }

  function setBeat(index, opts = {}) {
    if (destroyed) return;
    const n = Number(index);
    if (!Number.isFinite(n)) return;

    beat = ((Math.trunc(n) % 4) + 4) % 4;
    localT = Number.isFinite(opts.localT)
      ? clamp(opts.localT, 0, 1)
      : reducedMotion ? REDUCED_MOTION_LOCAL_T : 0;

    debugPose = false;
    if (opts.resume === true) paused = false;
    if (opts.pause === true) paused = true;

    previousTime = 0;
    renderNow();
    if (paused) stopLoop();
    else startLoop();
  }

  function setDebugPose(index, t = 0) {
    if (destroyed) return;
    const n = Number(index);
    if (!Number.isFinite(n)) return;

    stopLoop();
    debugPose = true;
    paused = true;
    beat = ((Math.trunc(n) % 4) + 4) % 4;
    localT = clamp(Number.isFinite(Number(t)) ? Number(t) : 0, 0, 1);

    resetPointerState(pointer, canvas);
    bubble.getAnimations?.().forEach(a => a.cancel());
    stageEl.classList.add('h3d-debug');
    renderNow(true);
  }

  function pause() {
    paused = true;
    stopLoop();
  }

  function resume() {
    if (destroyed) return;
    paused = false;
    debugPose = false;
    stageEl.classList.remove('h3d-debug');
    previousTime = 0;
    renderNow();
    startLoop();
  }

  function getState() {
    return {
      beat,
      localT,
      paused,
      webglOk,
      rendererInfo: mountedScene ? mountedScene.getLastRendererInfo() : null,
      bubbles: mountedScene ? mountedScene.getLastBubbles() : []
    };
  }

  function destroy() {
    if (destroyed) return;
    destroyed = true;
    stopLoop();
    observers?.disconnect();
    observers = null;
    cleanup.splice(0).forEach(fn => fn());
    bubble.getAnimations?.().forEach(a => a.cancel());

    if (canvas.hasPointerCapture?.(pointer.id)) canvas.releasePointerCapture(pointer.id);

    mountedScene?.dispose();
    mountedScene = null;
    webglOk = false;

    if (stageEl.__hero3d === controller) delete stageEl.__hero3d;
    if (window.__hero3d === controller) delete window.__hero3d;

    stageEl.classList.remove('h3d-ready', 'h3d-debug', 'h3d-failed');
    delete stageEl.dataset.beat;
    delete stageEl.dataset.tone;
  }

  const controller = {
    setBeat,
    getBeat: () => beat,
    pause,
    resume,
    resize,
    destroy,
    setDebugPose,
    getState
  };

  stageEl.__hero3d = controller;
  window.__hero3d = controller;

  stepEls.forEach((el, i) => {
    listen(el, 'click', () => {
      stageEl.classList.remove('h3d-debug');
      setBeat(i, { resume: true });
    });
  });

  function failGracefully(error) {
    stopLoop();
    webglOk = false;
    stageEl.classList.remove('h3d-ready');
    stageEl.classList.add('h3d-failed');
    if (fallback) fallback.hidden = false;
    updateChrome(beat, localT, { reducedMotion, debugPose, notify: false });
    console.warn('3D studio unavailable; displaying editorial fallback.', error);
  }

  try {
    mountedScene = mountHero3DScene(dom);
    webglOk = true;
    stageEl.classList.remove('h3d-failed');
    if (fallback) fallback.hidden = true;
    inView = computeInitialInView(stageEl);

    updateChrome(beat, localT, { reducedMotion, debugPose, notify: false });
    resize();
    stageEl.classList.add('h3d-ready');

    observers = bindStageInteractions({
      stageEl,
      canvas,
      pointer,
      motionQuery,
      listen,
      addCleanup: fn => cleanup.push(fn),
      runtime: {
        isDestroyed: () => destroyed,
        isWebglOk: () => webglOk,
        isPaused: () => paused,
        isReducedMotion: () => reducedMotion,
        startLoop,
        renderNow,
        resize,
        setInView(nextInView) {
          if (nextInView === inView) return;
          inView = nextInView;
          if (!inView) stopLoop();
          else {
            previousTime = 0;
            if (!paused || needsRender) renderNow();
            startLoop();
          }
        },
        onHidden() {
          stopLoop();
        },
        onVisible() {
          if (destroyed) return;
          previousTime = 0;
          if (!paused || needsRender) renderNow();
          startLoop();
        },
        setReducedMotion(matches) {
          reducedMotion = matches;
          previousTime = 0;
          if (reducedMotion) {
            resetPointerState(pointer, canvas);
            if (!debugPose) localT = REDUCED_MOTION_LOCAL_T;
            stopLoop();
            renderNow();
          } else {
            startLoop();
          }
        }
      },
      onContextLost() {
        if (!destroyed) failGracefully(new Error('WebGL context lost'));
      },
      onContextRestored() {
        if (destroyed) return;
        const prevBeat = beat;
        const prevT = localT;
        const wasPaused = paused;
        destroy();
        const next = recreate();
        if (wasPaused) next.setDebugPose(prevBeat, prevT);
        else next.setBeat(prevBeat, { localT: prevT, resume: true });
      }
    });

    if (document.fonts?.ready) {
      document.fonts.ready.then(() => {
        if (destroyed || !webglOk) return;
        mountedScene?.refreshFonts();
        renderNow();
      });
    }

    startLoop();
  } catch (error) {
    try {
      mountedScene?.dispose();
      mountedScene = null;
    } catch (disposeError) {
      console.warn('Studio resource cleanup failed:', disposeError);
    }
    failGracefully(error);
  }

  return controller;
}
