import { clamp, mix } from './constants-math.js';

export function createPointerState() {
  return {
    dragging: false,
    id: -1,
    x: 0,
    y: 0,
    yaw: 0,
    pitch: 0,
    targetYaw: 0,
    targetPitch: 0,
    hoverX: 0,
    hoverY: 0
  };
}

export function isPointerMoving(pointer) {
  return (
    pointer.dragging ||
    Math.abs(pointer.yaw - pointer.hoverX) > 0.0001 ||
    Math.abs(pointer.pitch - pointer.hoverY) > 0.0001 ||
    Math.abs(pointer.targetYaw - pointer.hoverX) > 0.0001 ||
    Math.abs(pointer.targetPitch - pointer.hoverY) > 0.0001
  );
}

export function stepPointerDamping(pointer, delta) {
  const damping = 1 - Math.exp(-delta * 0.009);
  if (!pointer.dragging) {
    pointer.targetYaw = mix(pointer.targetYaw, pointer.hoverX, damping * 0.48);
    pointer.targetPitch = mix(pointer.targetPitch, pointer.hoverY, damping * 0.48);
  }
  pointer.yaw = mix(pointer.yaw, pointer.targetYaw, damping);
  pointer.pitch = mix(pointer.pitch, pointer.targetPitch, damping);
}

export function resetPointerState(pointer, canvas) {
  pointer.dragging = false;
  pointer.id = -1;
  pointer.yaw = 0;
  pointer.pitch = 0;
  pointer.targetYaw = 0;
  pointer.targetPitch = 0;
  pointer.hoverX = 0;
  pointer.hoverY = 0;
  canvas.classList.remove('is-dragging');
}

export function computeInitialInView(stageEl) {
  const rect = stageEl.getBoundingClientRect();
  const rectW = rect.width ?? rect.right - rect.left;
  const rectH = rect.height ?? rect.bottom - rect.top;
  const viewH = window.innerHeight || document.documentElement?.clientHeight || 0;
  const viewW = window.innerWidth || document.documentElement?.clientWidth || 0;
  return (
    rectW > 0 &&
    rectH > 0 &&
    rect.bottom > 0 &&
    rect.top < viewH &&
    rect.right > 0 &&
    rect.left < viewW
  );
}

export function bindStageInteractions({
  stageEl,
  canvas,
  pointer,
  motionQuery,
  runtime,
  listen,
  addCleanup,
  onContextLost,
  onContextRestored
}) {
  let intersectionObserver = null;
  let resizeObserver = null;

  // Canvas-only interaction leaves the separate navigation fully clickable.
  listen(canvas, 'pointerdown', event => {
    if (!runtime.isWebglOk() || pointer.dragging || !event.isPrimary || event.button !== 0) return;
    pointer.dragging = true;
    pointer.id = event.pointerId;
    pointer.x = event.clientX;
    pointer.y = event.clientY;
    pointer.hoverX = 0;
    pointer.hoverY = 0;
    canvas.setPointerCapture?.(event.pointerId);
    canvas.classList.add('is-dragging');
    if (!runtime.isPaused()) runtime.startLoop();
  });

  listen(canvas, 'pointermove', event => {
    if (!runtime.isWebglOk() || !event.isPrimary) return;
    if (pointer.dragging && pointer.id === event.pointerId) {
      const dx = event.clientX - pointer.x;
      const dy = event.clientY - pointer.y;
      pointer.x = event.clientX;
      pointer.y = event.clientY;
      pointer.targetYaw = clamp(pointer.targetYaw - dx * 0.0052, -0.55, 0.55);
      pointer.targetPitch = clamp(pointer.targetPitch + dy * 0.0039, -0.18, 0.24);
      if (runtime.isPaused()) {
        pointer.yaw = pointer.targetYaw;
        pointer.pitch = pointer.targetPitch;
        runtime.renderNow();
      } else {
        runtime.startLoop();
      }
    } else if (event.pointerType === 'mouse' && !runtime.isReducedMotion() && !runtime.isPaused()) {
      const rect = canvas.getBoundingClientRect();
      if (rect.width > 0 && rect.height > 0) {
        pointer.hoverX = clamp(
          ((event.clientX - rect.left) / rect.width - 0.5) * 0.105,
          -0.053,
          0.053
        );
        pointer.hoverY = clamp(
          ((event.clientY - rect.top) / rect.height - 0.5) * 0.054,
          -0.027,
          0.027
        );
        runtime.startLoop();
      }
    }
  });

  function endDrag(event) {
    if (!pointer.dragging || event.pointerId !== pointer.id) return;
    pointer.dragging = false;
    const id = pointer.id;
    pointer.id = -1;
    if (canvas.hasPointerCapture?.(id)) canvas.releasePointerCapture(id);
    canvas.classList.remove('is-dragging');
    pointer.hoverX = 0;
    pointer.hoverY = 0;
    if (!runtime.isPaused()) runtime.startLoop();
  }

  listen(canvas, 'pointerup', endDrag);
  listen(canvas, 'pointercancel', endDrag);
  listen(canvas, 'lostpointercapture', endDrag);
  listen(canvas, 'pointerleave', () => {
    if (pointer.dragging) return;
    pointer.hoverX = 0;
    pointer.hoverY = 0;
    if (!runtime.isPaused()) runtime.startLoop();
  });

  listen(canvas, 'webglcontextlost', event => {
    event.preventDefault();
    onContextLost();
  });

  listen(canvas, 'webglcontextrestored', () => {
    onContextRestored();
  });

  // Pause rendering and rAF immediately whenever hero leaves the viewport.
  if (typeof IntersectionObserver === 'function') {
    intersectionObserver = new IntersectionObserver(
      entries => {
        if (runtime.isDestroyed()) return;
        const entry = entries[entries.length - 1];
        if (!entry) return;
        const nextInView = Boolean(entry.isIntersecting && entry.intersectionRatio > 0);
        runtime.setInView(nextInView);
      },
      { threshold: [0, 0.01] }
    );
    intersectionObserver.observe(stageEl);
  }

  if (typeof ResizeObserver === 'function') {
    resizeObserver = new ResizeObserver(() => {
      if (!runtime.isDestroyed()) runtime.resize();
    });
    resizeObserver.observe(stageEl);
  } else {
    listen(window, 'resize', () => runtime.resize(), { passive: true });
  }

  // Pause GPU/CPU loop immediately when tab is backgrounded or page enters bfcache.
  listen(document, 'visibilitychange', () => {
    if (document.hidden) runtime.onHidden();
    else runtime.onVisible();
  });

  listen(window, 'pagehide', () => {
    runtime.onHidden();
  });

  listen(window, 'pageshow', event => {
    if (event?.persisted) runtime.onVisible();
  });

  // Honor live OS/browser prefers-reduced-motion changes without leaking listeners.
  if (motionQuery) {
    const motionChanged = event => {
      runtime.setReducedMotion(Boolean(event.matches));
    };
    if (typeof motionQuery.addEventListener === 'function') {
      listen(motionQuery, 'change', motionChanged);
    } else if (typeof motionQuery.addListener === 'function') {
      motionQuery.addListener(motionChanged);
      addCleanup(() => motionQuery.removeListener(motionChanged));
    }
  }

  return {
    disconnect() {
      intersectionObserver?.disconnect();
      resizeObserver?.disconnect();
      intersectionObserver = null;
      resizeObserver = null;
    }
  };
}
