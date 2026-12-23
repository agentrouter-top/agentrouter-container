import * as THREE from '../vendor/three.module.min.js';

const TAU = Math.PI * 2;
const PI = Math.PI;
const V3 = THREE.Vector3;
const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
const mix = (a, b, t) => a + (b - a) * t;
const smooth = (a, b, v) => {
  const t = clamp((v - a) / (b - a), 0, 1);
  return t * t * (3 - 2 * t);
};
const sin = Math.sin;
const cos = Math.cos;

const BEATS = [
  {
    role: '审标拆解员',
    tag: '审标拆解员',
    text: '第 14 页评分项 4.2 缺 15 人驻场承诺',
    label: '审标拆解',
    tone: 'indigo',
    hue: 0x6c5ce7
  },
  {
    role: '合规质检',
    tag: '合规质检 · 退回重写',
    text: '第 3 章参数偏弱，与偏离表冲突，退回重写！',
    label: '退回重写',
    tone: 'reject',
    hue: 0xe06d5b
  },
  {
    role: '技术主笔',
    tag: '技术主笔 · 重写中',
    text: '收到，正在重修第 3.2 节 SLA 运维矩阵…',
    label: '并行修订',
    tone: 'writing',
    hue: 0x3d7a8a
  },
  {
    role: '交付统筹',
    tag: '交付统筹 · 复检通过',
    text: '复检 100% 通过，成稿包 v1.0 已存入文件库 ✓',
    label: '成稿交付',
    tone: 'verified',
    hue: 0x397d68
  }
];

function seededRandom(seed) {
  return () => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return seed / 4294967296;
  };
}

function roundedPath(w, h, r, target = new THREE.Shape()) {
  r = Math.min(r, w / 2, h / 2);
  const x = -w / 2;
  const y = -h / 2;
  target.moveTo(x + r, y);
  target.lineTo(x + w - r, y);
  target.quadraticCurveTo(x + w, y, x + w, y + r);
  target.lineTo(x + w, y + h - r);
  target.quadraticCurveTo(x + w, y + h, x + w - r, y + h);
  target.lineTo(x + r, y + h);
  target.quadraticCurveTo(x, y + h, x, y + h - r);
  target.lineTo(x, y + r);
  target.quadraticCurveTo(x, y, x + r, y);
  target.closePath();
  return target;
}

function canvasRoundRect(ctx, x, y, w, h, r) {
  r = Math.min(r, w / 2, h / 2);
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.arcTo(x + w, y, x + w, y + h, r);
  ctx.arcTo(x + w, y + h, x, y + h, r);
  ctx.arcTo(x, y + h, x, y, r);
  ctx.arcTo(x, y, x + w, y, r);
  ctx.closePath();
}

function makeCanvas(w, h) {
  const canvas = document.createElement('canvas');
  canvas.width = w;
  canvas.height = h;
  return canvas;
}

function makeTexture(canvas) {
  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.anisotropy = 4;
  return tex;
}

function makeRadialTexture(rgb, strength = 1) {
  const canvas = makeCanvas(256, 256);
  const ctx = canvas.getContext('2d');
  const grad = ctx.createRadialGradient(128, 128, 2, 128, 128, 127);
  grad.addColorStop(0, `rgba(${rgb},${strength})`);
  grad.addColorStop(0.38, `rgba(${rgb},${strength * 0.65})`);
  grad.addColorStop(0.72, `rgba(${rgb},${strength * 0.19})`);
  grad.addColorStop(1, `rgba(${rgb},0)`);
  ctx.fillStyle = grad;
  ctx.fillRect(0, 0, 256, 256);
  return makeTexture(canvas);
}

function makeTerrazzo() {
  const canvas = makeCanvas(768, 768);
  const ctx = canvas.getContext('2d');
  const rand = seededRandom(5921);
  ctx.fillStyle = '#EFE8DF';
  ctx.fillRect(0, 0, 768, 768);

  for (let i = 0; i < 8200; i++) {
    const x = rand() * 768;
    const y = rand() * 768;
    const r = 0.35 + rand() * 2.5;
    ctx.save();
    ctx.translate(x, y);
    ctx.rotate(rand() * TAU);
    ctx.globalAlpha = 0.08 + rand() * 0.23;
    ctx.fillStyle = ['#B9A48D', '#FFFCF7', '#CEBEAE', '#D7C6B2', '#ACA2AE'][i % 5];
    ctx.beginPath();
    ctx.ellipse(0, 0, r, r * (0.3 + rand()), 0, 0, TAU);
    ctx.fill();
    ctx.restore();
  }
  return makeTexture(canvas);
}

function makeBeamTexture() {
  const canvas = makeCanvas(128, 512);
  const ctx = canvas.getContext('2d');
  const g = ctx.createLinearGradient(0, 0, 128, 0);
  g.addColorStop(0, 'rgba(255,247,230,0)');
  g.addColorStop(0.22, 'rgba(255,247,230,.5)');
  g.addColorStop(0.5, 'rgba(255,251,236,.85)');
  g.addColorStop(0.8, 'rgba(255,247,230,.4)');
  g.addColorStop(1, 'rgba(255,247,230,0)');
  ctx.fillStyle = g;
  ctx.fillRect(0, 0, 128, 512);

  ctx.globalCompositeOperation = 'destination-in';
  const fade = ctx.createLinearGradient(0, 0, 0, 512);
  fade.addColorStop(0, 'rgba(0,0,0,0)');
  fade.addColorStop(0.22, 'rgba(0,0,0,1)');
  fade.addColorStop(0.7, 'rgba(0,0,0,.68)');
  fade.addColorStop(1, 'rgba(0,0,0,0)');
  ctx.fillStyle = fade;
  ctx.fillRect(0, 0, 128, 512);
  return makeTexture(canvas);
}

function createStudioEnvironment(renderer) {
  const studio = new THREE.Scene();
  studio.background = new THREE.Color(0xb8b4c9);

  const geometries = [];
  const materials = [];

  function panel(color, intensity, w, h, x, y, z, tx = 0, ty = 1, tz = 0) {
    const geo = new THREE.PlaneGeometry(w, h);
    const mat = new THREE.MeshBasicMaterial({
      color: new THREE.Color(color).multiplyScalar(intensity),
      side: THREE.DoubleSide,
      toneMapped: false
    });
    const mesh = new THREE.Mesh(geo, mat);
    mesh.position.set(x, y, z);
    mesh.lookAt(tx, ty, tz);
    studio.add(mesh);
    geometries.push(geo);
    materials.push(mat);
  }

  panel(0xfff1dc, 3.1, 8.5, 7.5, -1.5, 7.5, 1.5);
  panel(0xe4dcff, 1.8, 5, 7, -6.5, 3.2, 1.1);
  panel(0xd8eeff, 2.3, 5.5, 5, 4.2, 4.1, -5.8);
  panel(0xe5c5a4, 0.68, 12, 10, 0, -3.2, 0);
  panel(0xfff9f2, 1.3, 4, 5, 2.5, 3.7, 6.5);
  panel(0xeee9ff, 0.9, 3, 7, 7, 2, 0);

  const pmrem = new THREE.PMREMGenerator(renderer);
  let target;

  try {
    target = pmrem.fromScene(studio, 0.055, 0.1, 35);
  } finally {
    pmrem.dispose();
    geometries.forEach(g => g.dispose());
    materials.forEach(m => m.dispose());
    studio.clear();
  }

  return target;
}

function ensureMarkup(stage) {
  if (
    stage.querySelector('.h3d-canvas') &&
    stage.querySelector('.h3d-bubble') &&
    stage.querySelectorAll('.h3d-role-tag').length === 4 &&
    stage.querySelectorAll('.stage-step-btn').length === 4
  ) return;

  stage.innerHTML = `
    <canvas class="h3d-canvas" aria-hidden="true"></canvas>
    <div class="h3d-overlay" aria-hidden="true">
      <div class="h3d-studio-pill">
        <span class="h3d-live-dot"></span>
        <span>专属专业工作环境 · 多 Agent 实时协同</span>
      </div>
      <div class="h3d-hint">
        <svg viewBox="0 0 20 20" fill="none" width="16" height="16">
          <path d="M4 6.5C1 8 1 11.5 4.5 13S14 15 17 12M4 6.5v4M4 6.5 8 7M16 5.5C13 4 9 4 7 4.5M16 5.5l-1 3M16 5.5l-3-1" stroke="currentColor" stroke-width="1.35" stroke-linecap="round" stroke-linejoin="round"/>
        </svg>
        拖动可旋转视角
      </div>
      <div class="h3d-bubbles">
        <svg class="h3d-stems" xmlns="http://www.w3.org/2000/svg">
          <path class="h3d-stem-shadow"></path>
          <path class="h3d-stem"></path>
          <circle class="h3d-stem-dot" r="3"></circle>
        </svg>
        ${BEATS.map((b, i) => `<span class="h3d-role-tag" data-role="${i}">${b.role}</span>`).join('')}
        <div class="h3d-bubble" data-tone="indigo">
          <div class="h3d-bubble-tag"></div>
          <div class="h3d-bubble-text"></div>
        </div>
      </div>
    </div>
    <div class="h3d-fallback" hidden>
      <div class="h3d-fallback-mark">序</div>
      <strong>专属标书智能交付空间</strong>
      <p>审标拆解、合规复检、专业修订与成稿交付，协同有序。</p>
    </div>
    <nav id="tw-steps" aria-label="标书智能交付流程">
      ${BEATS.map((b, i) => `
        <button type="button" class="stage-step-btn" data-stage-step="${i}">
          <span class="h3d-step-no">0${i + 1}</span>
          <span>${b.label}</span>
          <span class="h3d-step-bar"></span>
        </button>`).join('')}
    </nav>
    <span class="h3d-sr" aria-live="polite"></span>`;
}

function documentPainter(type, index = 0) {
  const canvas = makeCanvas(512, 640);
  const ctx = canvas.getContext('2d');
  const texture = makeTexture(canvas);
  const font = '"PingFang SC","Microsoft YaHei","Noto Sans SC",sans-serif';

  function rect(x, y, w, h, color, radius = 0) {
    ctx.fillStyle = color;
    if (radius) {
      canvasRoundRect(ctx, x, y, w, h, radius);
      ctx.fill();
    } else {
      ctx.fillRect(x, y, w, h);
    }
  }

  function text(str, x, y, size, color, weight = 500, maxWidth = 440) {
    ctx.font = `${weight} ${size}px ${font}`;
    ctx.fillStyle = color;
    ctx.textBaseline = 'middle';
    ctx.fillText(str, x, y, maxWidth);
  }

  function draw(state = 'A', progress = 0, pulse = 0) {
    ctx.clearRect(0, 0, 512, 640);
    ctx.save();
    canvasRoundRect(ctx, 2, 2, 508, 636, 24);
    ctx.clip();

    rect(0, 0, 512, 640, '#FFFEFC');
    rect(0, 0, 512, 96, '#322B54');
    rect(0, 94, 512, 5, '#C5B8EF');

    if (type === 'source') {
      text(`招标文件 · P.${14 + index}`, 33, 50, 31, '#FFFFFF', 700);
      text('招标采购文件  /  评审标准', 34, 137, 19, '#786F90', 600);
      rect(34, 167, 130, 12, '#7161AF', 5);

      for (let i = 0; i < 8; i++) {
        rect(34, 204 + i * 26, [431, 393, 436, 345, 415, 384, 429, 299][i],
          9, i % 3 === 0 ? '#B0ADC3' : '#D1CFDB', 4);
      }

      rect(27, 428, 458, 78, '#FFF0D8', 17);
      rect(27, 428, 7, 78, '#DEA052', 3);
      text('评分项 4.2 · 15人驻场', 48, 468, 27, '#9E6028', 700, 413);

      rect(35, 535, 405, 9, '#D9D5E0', 4);
      rect(35, 559, 316, 9, '#D9D5E0', 4);
      text(`SOURCE  /  ${14 + index}`, 35, 607, 15, '#9189A7', 600);
    } else {
      text('第 3.2 节 · 运维保障矩阵', 27, 50, 29, '#FFFFFF', 700, 458);
      text('技术方案  /  SERVICE LEVEL AGREEMENT', 29, 130, 17, '#736A89', 600);
      rect(30, 155, 452, 2, '#E4DFEB');

      if (state === 'A') {
        for (let i = 0; i < 7; i++) {
          rect(33, 183 + 27 * i, [424, 397, 436, 365, 422, 388, 321][i],
            10, i % 3 ? '#D0CCDB' : '#AFA8C1', 5);
        }
        rect(25, 390, 462, 116,
          pulse > 0.5 ? '#FFE1D6' : '#FFECE6', 16);
        rect(25, 390, 8, 116, '#E87461', 4);
        text('原稿: 远程巡检 / 4h响应 ⚠ 偏离', 44, 431, 23, '#AD4437', 700, 429);
        text('关键响应参数与招标文件不一致', 44, 471, 19, '#B86350', 500, 420);
        rect(33, 544, 410, 9, '#DCD7E4', 4);
        rect(33, 569, 315, 9, '#DCD7E4', 4);
        text('REVIEW  /  03.2', 33, 608, 15, '#9B90A9', 600);
      } else {
        const p = state === 'C' ? 1 : progress;
        const rows = [
          ['服务模式', '本地驻场 15人'],
          ['值守时间', '7×24 小时'],
          ['响应时限', '15min 响应'],
          ['到场时限', '30min 到场']
        ];

        rect(29, 178, 454, 53, '#EEEAF8', 10);
        text('服务指标', 44, 204, 21, '#53477E', 700);
        text('承诺标准', 219, 204, 21, '#53477E', 700);

        rows.forEach((row, i) => {
          const y = 236 + i * 56;
          const q = clamp(p * 4.2 - i, 0, 1);
          rect(30, y, 452, 53, i % 2 ? '#F6F4F9' : '#FBFAFD', 4);
          text(row[0], 44, y + 26, 20, '#635D76', 500);

          if (q > 0) {
            ctx.save();
            ctx.beginPath();
            ctx.rect(211, y + 2, 260 * q, 50);
            ctx.clip();
            text(row[1], 218, y + 26, 22, '#337C76', 700, 252);
            ctx.restore();
          }
          if (q > 0 && q < 1 && state === 'B') {
            rect(213 + 245 * q, y + 11, 4, 30, '#5D55C2', 2);
            rect(209, y + 47, 259 * q, 3, '#62BAAE', 1);
          }
        });

        rect(30, 469, 452, 38, '#EDF6F4', 8);
        text('本地驻场 15人 · 7×24 · 15min响应 · 30min到场',
          38, 488, 17, '#397D68', 600, 437);

        if (state === 'C') {
          ctx.save();
          ctx.translate(256, 563);
          ctx.rotate(-0.035);
          rect(-191, -35, 382, 70, '#DDF4E9', 18);
          ctx.strokeStyle = '#4B9C80';
          ctx.lineWidth = 3;
          canvasRoundRect(ctx, -191, -35, 382, 70, 18);
          ctx.stroke();
          text('复检 100% 通过 ✓', -151, 1, 30, '#267157', 800, 320);
          ctx.restore();
        } else {
          rect(31, 535, 450, 11, '#E8E4F2', 5);
          rect(31, 535, 450 * p, 11, '#6D5BAE', 5);
          text(`LIVE EDIT  /  ${Math.round(p * 100)}%`, 33, 582, 20, '#6755A9', 700);
        }
      }
    }
    ctx.restore();
    texture.needsUpdate = true;
  }

  draw();
  return { texture, draw };
}

export function createHero3DStudio(stageEl, options = {}) {
  if (!(stageEl instanceof HTMLElement)) {
    throw new TypeError('createHero3DStudio requires a stage HTMLElement.');
  }

  if (stageEl.__hero3d && typeof stageEl.__hero3d.destroy === 'function') {
    stageEl.__hero3d.destroy();
  }

  ensureMarkup(stageEl);

  const canvas = stageEl.querySelector('.h3d-canvas');
  const bubble = stageEl.querySelector('.h3d-bubble');
  const bubbleTag = stageEl.querySelector('.h3d-bubble-tag');
  const bubbleText = stageEl.querySelector('.h3d-bubble-text');
  const roleEls = [...stageEl.querySelectorAll('.h3d-role-tag')];
  const stepEls = [...stageEl.querySelectorAll('.stage-step-btn')];
  const stepBars = stepEls.map(el => el.querySelector('.h3d-step-bar'));
  const stems = stageEl.querySelector('.h3d-stems');
  const stem = stageEl.querySelector('.h3d-stem');
  const stemShadow = stageEl.querySelector('.h3d-stem-shadow');
  const stemDot = stageEl.querySelector('.h3d-stem-dot');
  const fallback = stageEl.querySelector('.h3d-fallback');
  const liveRegion = stageEl.querySelector('.h3d-sr');

  const duration = Number.isFinite(options.beatDurationMs) && options.beatDurationMs > 0
    ? options.beatDurationMs
    : 4800;

  const motionQuery = window.matchMedia('(prefers-reduced-motion: reduce)');
  let reducedMotion = motionQuery.matches;
  let beat = 0;
  let localT = 0;
  let paused = false;
  let debugPose = false;
  let destroyed = false;
  let inView = true;
  let webglOk = false;
  let raf = 0;
  let previousTime = 0;
  let width = 1;
  let height = 1;
  let mobile = false;
  let renderer = null;
  let scene = null;
  let camera = null;
  let envTarget = null;
  let intersectionObserver = null;
  let resizeObserver = null;
  let poseScene = null;
  let drawScene = null;
  let world = null;
  let displayedBeat = -1;
  let bubbleW = 240;
  let bubbleH = 70;
  let bubbleMetricsDirty = true;
  let lastBubbleState = [];
  let lastRendererInfo = null;

  const cleanup = [];
  const trackedTextures = new Set();
  const extraMaterials = new Set();
  const extraGeometries = new Set();

  const pointer = {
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

  function listen(target, type, fn, opts) {
    target.addEventListener(type, fn, opts);
    cleanup.push(() => target.removeEventListener(type, fn, opts));
  }

  function trackTexture(tex) {
    trackedTextures.add(tex);
    return tex;
  }

  function updateChrome(notify = true) {
    if (displayedBeat !== beat) {
      displayedBeat = beat;
      const data = BEATS[beat];

      stageEl.dataset.beat = String(beat);
      stageEl.dataset.tone = data.tone;
      bubble.dataset.tone = data.tone;
      bubbleTag.textContent = data.tag;
      bubbleText.textContent = data.text;
      bubbleMetricsDirty = true;

      stepEls.forEach((el, i) => {
        el.classList.toggle('is-active', i === beat);
        if (i === beat) el.setAttribute('aria-current', 'step');
        else el.removeAttribute('aria-current');
      });

      if (liveRegion) liveRegion.textContent = `${data.tag}：${data.text}`;

      if (!reducedMotion && !debugPose && typeof bubble.animate === 'function') {
        bubble.getAnimations().forEach(a => a.cancel());
        bubble.animate(
          [
            { opacity: 0.1, translate: '0 5px' },
            { opacity: 1, translate: '0 0' }
          ],
          { duration: 270, easing: 'cubic-bezier(.22,.8,.3,1)' }
        );
      }

      if (notify && typeof options.onBeatChange === 'function') {
        try {
          options.onBeatChange(beat);
        } catch (err) {
          console.error('Hero beat callback failed:', err);
        }
      }
    }

    stepBars.forEach((bar, i) => {
      if (bar) {
        bar.style.transform = `scaleX(${i === beat ? localT : i < beat ? 1 : 0})`;
      }
    });
  }

  function canAnimate() {
    return !destroyed && webglOk && inView && !document.hidden &&
      !paused && !debugPose;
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
    updateChrome();

    if (
      webglOk && drawScene &&
      (force || (inView && !document.hidden))
    ) {
      drawScene();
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

    const damping = 1 - Math.exp(-delta * 0.009);
    if (!pointer.dragging) {
      pointer.targetYaw = mix(pointer.targetYaw, pointer.hoverX, damping * 0.48);
      pointer.targetPitch = mix(pointer.targetPitch, pointer.hoverY, damping * 0.48);
    }

    pointer.yaw = mix(pointer.yaw, pointer.targetYaw, damping);
    pointer.pitch = mix(pointer.pitch, pointer.targetPitch, damping);

    renderNow();

    const moving = pointer.dragging ||
      Math.abs(pointer.yaw - pointer.hoverX) > 0.0001 ||
      Math.abs(pointer.pitch - pointer.hoverY) > 0.0001;

    if (!reducedMotion || moving) startLoop();
    else previousTime = 0;
  }

  function resize() {
    if (destroyed) return;
    width = Math.max(1, stageEl.clientWidth);
    height = Math.max(1, stageEl.clientHeight);
    mobile = width <= 600;

    if (stems) {
      stems.setAttribute('viewBox', `0 0 ${width} ${height}`);
    }

    bubbleMetricsDirty = true;

    if (renderer && camera && webglOk) {
      const dpr = Math.min(window.devicePixelRatio || 1, mobile ? 1.85 : 2);
      renderer.setPixelRatio(dpr);
      renderer.setSize(width, height, false);
      camera.aspect = width / height;
      camera.fov = mobile ? 39 : 31;
      camera.updateProjectionMatrix();
    }

    renderNow();
  }

  function resetPointer() {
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

  function setBeat(index, opts = {}) {
    if (destroyed) return;
    const n = Number(index);
    if (!Number.isFinite(n)) return;

    beat = ((Math.trunc(n) % 4) + 4) % 4;
    localT = Number.isFinite(opts.localT)
      ? clamp(opts.localT, 0, 1)
      : reducedMotion ? 0.56 : 0;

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

    resetPointer();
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
      rendererInfo: lastRendererInfo,
      bubbles: lastBubbleState.map(b => ({ ...b }))
    };
  }

  function disposeScene() {
    const geometries = new Set(extraGeometries);
    const materials = new Set(extraMaterials);

    if (scene) {
      scene.traverse(obj => {
        if (obj.geometry) geometries.add(obj.geometry);
        if (obj.material) {
          const list = Array.isArray(obj.material) ? obj.material : [obj.material];
          list.forEach(m => materials.add(m));
        }
        if (obj.isLight && obj.shadow) obj.shadow.dispose();
      });
    }

    materials.forEach(m => {
      Object.values(m).forEach(value => {
        if (value?.isTexture && value !== envTarget?.texture) {
          trackedTextures.add(value);
        }
      });
      m.dispose();
    });

    geometries.forEach(g => g.dispose());
    trackedTextures.forEach(t => t.dispose());
    trackedTextures.clear();

    envTarget?.dispose();
    envTarget = null;
    scene?.clear();
    renderer?.dispose();
    renderer = null;
    scene = null;
    camera = null;
    world = null;
    poseScene = null;
    drawScene = null;
  }

  function destroy() {
    if (destroyed) return;
    destroyed = true;
    stopLoop();
    intersectionObserver?.disconnect();
    resizeObserver?.disconnect();
    cleanup.splice(0).forEach(fn => fn());
    bubble.getAnimations?.().forEach(a => a.cancel());

    if (canvas.hasPointerCapture?.(pointer.id)) {
      canvas.releasePointerCapture(pointer.id);
    }

    disposeScene();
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
    updateChrome(false);
    console.warn('3D studio unavailable; displaying editorial fallback.', error);
  }

  try {
    renderer = new THREE.WebGLRenderer({
      canvas,
      antialias: true,
      alpha: true,
      powerPreference: 'high-performance',
      premultipliedAlpha: true
    });

    renderer.setClearColor(0x000000, 0);
    renderer.toneMapping = THREE.ACESFilmicToneMapping;
    renderer.toneMappingExposure = 1.06;
    renderer.outputColorSpace = THREE.SRGBColorSpace;
    renderer.shadowMap.enabled = true;
    renderer.shadowMap.type = THREE.PCFSoftShadowMap;

    scene = new THREE.Scene();
    camera = new THREE.PerspectiveCamera(31, 1, 0.08, 65);

    envTarget = createStudioEnvironment(renderer);
    const envTex = envTarget.texture;
    scene.environment = envTex;
    scene.environmentIntensity = 0.85;

    world = new THREE.Group();
    scene.add(world);

    // Geometry and material vocabulary.
    const mat = (color, props = {}) => new THREE.MeshStandardMaterial({
      color,
      roughness: 0.45,
      metalness: 0.02,
      ...props
    });

    const physical = (color, props = {}) => new THREE.MeshPhysicalMaterial({
      color,
      roughness: 0.3,
      ...props
    });

    const basic = (color, props = {}) => new THREE.MeshBasicMaterial({
      color,
      ...props
    });

    const porcelain = physical(0xfaf8fd, {
      clearcoat: 0.5,
      roughness: 0.28,
      clearcoatRoughness: 0.18
    });

    const plaster = mat(0xf4f1f8, { roughness: 0.76 });
    const ivory = physical(0xfff8ed, { clearcoat: 0.25, roughness: 0.36 });
    const lavender = mat(0xded8f0, { roughness: 0.48 });
    const indigo = mat(0x322b54, { roughness: 0.35, metalness: 0.12 });
    const bezel = physical(0x4a4173, {
      metalness: 0.36,
      roughness: 0.26,
      clearcoat: 0.4
    });
    const oak = mat(0xd6b994, { roughness: 0.42 });
    const brass = mat(0xd5b889, { metalness: 0.69, roughness: 0.26 });
    const champagne = mat(0xd6c3aa, { metalness: 0.58, roughness: 0.32 });
    const sage = mat(0x397d68, { roughness: 0.46 });
    const paper = mat(0xfffdf7, { roughness: 0.68 });
    const skin = physical(0xfff6ee, {
      clearcoat: 0.65,
      clearcoatRoughness: 0.19,
      roughness: 0.22
    });
    const hairDark = physical(0x312b45, {
      roughness: 0.33,
      clearcoat: 0.24
    });
    const eyeMat = physical(0x241e35, {
      roughness: 0.12,
      clearcoat: 0.9
    });
    const catchlight = basic(0xffffff, { toneMapped: false });
    const blush = mat(0xf4b8b0, { roughness: 0.58 });
    const glass = new THREE.MeshPhysicalMaterial({
      color: 0xf4f1fc,
      transparent: true,
      opacity: 0.78,
      roughness: 0.16,
      metalness: 0.04,
      clearcoat: 1.0,
      clearcoatRoughness: 0.1,
      sheen: 0.55,
      sheenColor: new THREE.Color(0xd7cef5),
      envMapIntensity: 1.4,
      depthWrite: false
    });

    const glowTexture = trackTexture(makeRadialTexture('255,255,255'));
    const shadowTexture = trackTexture(makeRadialTexture('94,73,106', 0.75));
    const beamTexture = trackTexture(makeBeamTexture());
    const sharedSphere = new THREE.SphereGeometry(1, 28, 20);
    const sharedSmallSphere = new THREE.SphereGeometry(1, 16, 12);
    const axisY = new V3(0, 1, 0);

    function group(parent, x = 0, y = 0, z = 0) {
      const g = new THREE.Group();
      g.position.set(x, y, z);
      parent.add(g);
      return g;
    }

    function mesh(parent, geometry, material, x = 0, y = 0, z = 0, shadow = true) {
      const m = new THREE.Mesh(geometry, material);
      m.position.set(x, y, z);
      m.castShadow = shadow && !material.transparent;
      m.receiveShadow = shadow;
      parent.add(m);
      return m;
    }

    function sphere(parent, material, x, y, z, sx, sy = sx, sz = sx, small = false) {
      const m = mesh(parent, small ? sharedSmallSphere : sharedSphere,
        material, x, y, z);
      m.scale.set(sx, sy, sz);
      return m;
    }

    function plateGeometry(w, h, d, r, bevel = 0.025, segments = 4) {
      const b = Math.max(0.0001, Math.min(bevel, d * 0.46, r * 0.7));
      const shape = roundedPath(
        Math.max(0.002, w - b * 2),
        Math.max(0.002, h - b * 2),
        Math.max(0.001, r - b)
      );
      const geo = new THREE.ExtrudeGeometry(shape, {
        depth: Math.max(0.001, d - b * 2),
        bevelEnabled: true,
        bevelThickness: b,
        bevelSize: b,
        bevelSegments: segments,
        curveSegments: 12,
        steps: 1
      });
      geo.center();
      return geo;
    }

    function plate(parent, material, w, h, d, r, x, y, z, bevel = 0.024, segments = 4) {
      return mesh(parent, plateGeometry(w, h, d, r, bevel, segments),
        material, x, y, z);
    }

    function slab(parent, material, w, depth, h, r, x, y, z, bevel = 0.024, segments = 4) {
      const m = plate(parent, material, w, depth, h, r, x, y, z, bevel, segments);
      m.rotation.x = -PI / 2;
      return m;
    }

    function cylinder(parent, material, rt, rb, h, x, y, z, segments = 40) {
      return mesh(parent, new THREE.CylinderGeometry(rt, rb, h, segments),
        material, x, y, z);
    }

    function lathe(parent, material, profile, x, y, z, segments = 48) {
      const geometry = new THREE.LatheGeometry(
        profile.map(([r, h]) => new THREE.Vector2(r, h)),
        segments
      );
      return mesh(parent, geometry, material, x, y, z);
    }

    function torus(parent, material, radius, tube, x, y, z, flat = false, segments = 64) {
      const m = mesh(parent, new THREE.TorusGeometry(radius, tube, 10, segments),
        material, x, y, z);
      if (flat) m.rotation.x = -PI / 2;
      return m;
    }

    function tube(parent, material, points, radius = 0.02, segments = 20) {
      const curve = new THREE.CatmullRomCurve3(points.map(p =>
        p.isVector3 ? p : new V3(...p)
      ));
      return mesh(parent, new THREE.TubeGeometry(curve, segments, radius, 8, false),
        material);
    }

    function capsule(parent, material, radius, length, x = 0, y = 0, z = 0) {
      return mesh(parent,
        new THREE.CapsuleGeometry(radius, Math.max(0.001, length), 6, 16),
        material, x, y, z);
    }

    function sprite(parent, color, size, x, y, z, opacity = 0.5) {
      const material = new THREE.SpriteMaterial({
        map: glowTexture,
        color,
        transparent: true,
        opacity,
        depthWrite: false,
        blending: THREE.AdditiveBlending,
        toneMapped: false
      });
      const s = new THREE.Sprite(material);
      s.position.set(x, y, z);
      s.scale.setScalar(size);
      parent.add(s);
      return s;
    }

    function shadow(parent, x, y, z, w, d, opacity = 0.32) {
      const material = basic(0xffffff, {
        map: shadowTexture,
        transparent: true,
        opacity,
        depthWrite: false,
        toneMapped: false
      });
      const m = mesh(parent, new THREE.PlaneGeometry(w, d), material, x, y, z, false);
      m.rotation.x = -PI / 2;
      return m;
    }

    function perimeter(parent, material, w, d, r, radius, y, z = 0) {
      const path = roundedPath(w, d, r);
      const pts = path.getSpacedPoints(160).map(p => new V3(p.x, y, p.y + z));
      pts.pop();
      const curve = new THREE.CatmullRomCurve3(pts, true, 'centripetal');
      return mesh(parent,
        new THREE.TubeGeometry(curve, 180, radius, 8, true), material);
    }

    // Studio lighting: broad window key and restrained warm contact shadows.
    const key = new THREE.DirectionalLight(0xfff1dd, 2.15);
    key.position.set(-4.6, 8.8, 5.1);
    key.target.position.set(0, 0.5, 0);
    key.castShadow = true;
    key.shadow.mapSize.set(1536, 1536);
    key.shadow.camera.left = -7.5;
    key.shadow.camera.right = 7.5;
    key.shadow.camera.top = 7.5;
    key.shadow.camera.bottom = -7.5;
    key.shadow.camera.near = 0.5;
    key.shadow.camera.far = 24;
    key.shadow.bias = -0.0003;
    key.shadow.normalBias = 0.018;
    key.shadow.radius = 3;
    scene.add(key, key.target);

    const rimLight = new THREE.DirectionalLight(0xdde9ff, 1.05);
    rimLight.position.set(5, 5.5, -4.5);
    scene.add(rimLight);

    const fillLight = new THREE.HemisphereLight(0xfffaff, 0xd9c4b9, 0.5);
    scene.add(fillLight);

    // Floating porcelain architecture.
    const architecture = group(world);
    shadow(architecture, 0.13, -0.66, 0.18, 13.2, 9.2, 0.42);
    shadow(architecture, 0, -0.49, 0, 11.1, 7.6, 0.27);

    slab(architecture, porcelain, 10.6, 7.2, 0.42, 1.15,
      0, -0.21, 0, 0.115, 6);

    const trimMat = physical(0xc9c0f2, {
      roughness: 0.23,
      emissive: 0xb6a7eb,
      emissiveIntensity: 0.32
    });

    perimeter(architecture, trimMat, 10.53, 7.13, 1.11, 0.023, -0.242);
    perimeter(architecture, champagne, 10.30, 6.90, 1.02, 0.009, -0.361);

    const rugMap = trackTexture(makeTerrazzo());
    const rugMat = mat(0xffffff, {
      map: rugMap,
      roughness: 0.78,
      metalness: 0
    });

    const rug = cylinder(architecture, rugMat, 1, 1, 0.015, 0, 0.0075, 0.1, 96);
    rug.scale.set(3.92, 1, 2.53);

    const rugEdge = torus(architecture, mat(0xd8c5ae, { roughness: 0.7 }),
      1, 0.004, 0, 0.018, 0.1, true, 112);
    rugEdge.scale.set(3.85, 2.47, 1);

    // Arched plaster partition with a true extruded aperture.
    const wall = group(architecture, -1.19, 0, -3.09);
    const wallShape = new THREE.Shape();
    wallShape.moveTo(-3.45, 0.04);
    wallShape.lineTo(3.15, 0.04);
    wallShape.quadraticCurveTo(3.35, 0.04, 3.35, 0.24);
    wallShape.lineTo(3.35, 2.94);
    wallShape.quadraticCurveTo(3.35, 3.35, 2.90, 3.40);
    wallShape.bezierCurveTo(1.95, 3.51, 1.12, 3.48, 0.52, 3.62);
    wallShape.bezierCurveTo(-0.90, 3.95, -2.12, 3.95, -3.01, 3.73);
    wallShape.quadraticCurveTo(-3.45, 3.61, -3.45, 3.14);
    wallShape.closePath();

    const archX = -0.57;
    const archR = 1.48;
    const archBase = 0.43;
    const archSpring = 1.87;

    function archPath(path) {
      path.moveTo(archX - archR, archBase);
      path.lineTo(archX - archR, archSpring);
      path.absarc(archX, archSpring, archR, PI, 0, true);
      path.lineTo(archX + archR, archBase);
      path.closePath();
      return path;
    }

    wallShape.holes.push(archPath(new THREE.Path()));

    const wallGeo = new THREE.ExtrudeGeometry(wallShape, {
      depth: 0.15,
      bevelEnabled: true,
      bevelSize: 0.04,
      bevelThickness: 0.04,
      bevelSegments: 6,
      curveSegments: 40
    });

    mesh(wall, wallGeo, plaster, 0, 0, -0.08);

    const windowGlass = glass.clone();
    windowGlass.color.set(0xdeddf7);
    windowGlass.opacity = 0.56;
    windowGlass.side = THREE.DoubleSide;

    const paneGeo = new THREE.ShapeGeometry(archPath(new THREE.Shape()), 48);
    mesh(wall, paneGeo, windowGlass, 0, 0, -0.095, false);

    const windowBacking = basic(0xfff9ef, {
      transparent: true,
      opacity: 0.73,
      side: THREE.DoubleSide,
      depthWrite: false
    });
    mesh(wall, paneGeo, windowBacking, 0, 0, -0.12, false);

    const archPoints = [
      [archX - archR, archBase, 0.11],
      [archX - archR, archSpring, 0.11]
    ];

    for (let i = 1; i <= 40; i++) {
      const a = PI - i / 40 * PI;
      archPoints.push([archX + cos(a) * archR, archSpring + sin(a) * archR, 0.11]);
    }

    archPoints.push([archX + archR, archBase, 0.11]);
    tube(wall, champagne, archPoints, 0.031, 64);

    [-0.72, 0, 0.72].forEach(dx => {
      const top = archSpring + Math.sqrt(archR * archR - dx * dx);
      const h = top - archBase;
      cylinder(wall, champagne, 0.013, 0.013, h,
        archX + dx, archBase + h / 2, 0.046, 12);
    });

    tube(wall, champagne, [
      [archX - archR, archSpring, 0.055],
      [archX, archSpring, 0.055],
      [archX + archR, archSpring, 0.055]
    ], 0.014, 8);

    slab(wall, ivory, 3.22, 0.36, 0.105, 0.08,
      archX, 0.418, 0.08, 0.028);

    const beams = [];
    for (let i = 0; i < 2; i++) {
      const material = basic(0xfff7e6, {
        map: beamTexture,
        transparent: true,
        opacity: i ? 0.19 : 0.25,
        blending: THREE.AdditiveBlending,
        side: THREE.DoubleSide,
        depthWrite: false,
        toneMapped: false
      });
      const beam = mesh(architecture,
        new THREE.PlaneGeometry(i ? 0.74 : 1.13, 4.8),
        material, -1.55 + i * 1.12, 1.77, -2.32, false);
      beam.rotation.z = -0.51;
      beam.rotation.x = -0.14;
      beam.renderOrder = 1;
      beams.push(beam);
    }

    // Sculpted olive tree, with fluting, individual stems and 22 leaves.
    const plant = group(architecture, -3.85, 0.01, -2.05);
    shadow(plant, 0, 0.012, 0, 1.52, 1.25, 0.36);

    lathe(plant, ivory, [
      [0, 0.02], [0.28, 0.02], [0.315, 0.05],
      [0.345, 0.18], [0.378, 0.58], [0.398, 0.66],
      [0.399, 0.71], [0.369, 0.735], [0.332, 0.72],
      [0.324, 0.65], [0.305, 0.1], [0, 0.09]
    ], 0, 0, 0);

    for (let i = 0; i < 24; i++) {
      const a = i / 24 * TAU;
      tube(plant, porcelain, [
        [cos(a) * 0.315, 0.08, sin(a) * 0.315],
        [cos(a) * 0.344, 0.28, sin(a) * 0.344],
        [cos(a) * 0.376, 0.62, sin(a) * 0.376]
      ], 0.009, 8);
    }

    cylinder(plant, mat(0x80624e, { roughness: 0.95 }),
      0.328, 0.32, 0.035, 0, 0.681, 0);
    torus(plant, champagne, 0.316, 0.012, 0, 0.066, 0, true);

    const foliage = group(plant, 0, 0.67, 0);
    const stemMat = mat(0x746c4c, { roughness: 0.7 });
    const leafMats = [0x6e8f78, 0x84a58c, 0x5a7b65, 0x9aab83]
      .map(c => physical(c, { roughness: 0.47, clearcoat: 0.15 }));

    const plantRand = seededRandom(452);
    const leafData = [];

    for (let i = 0; i < 5; i++) {
      const a = i * 2.4;
      const h = 1.12 + plantRand() * 0.65;
      const radius = i === 0 ? 0.13 : 0.32 + plantRand() * 0.23;
      const x = cos(a) * radius;
      const z = sin(a) * radius;

      tube(foliage, stemMat, [
        [0, 0, 0],
        [x * 0.16, h * 0.32, z * 0.23],
        [x * 0.63, h * 0.75, z * 0.65],
        [x, h, z]
      ], i === 0 ? 0.027 : 0.018, 18);

      const count = i < 2 ? 5 : 4;

      for (let j = 0; j < count; j++) {
        const q = 0.4 + j / (count - 1) * 0.59;
        const la = a + (j % 2 ? 1.16 : -1.16) + plantRand() * 0.4;
        const branch = new V3(x * q, h * q, z * q);
        const end = branch.clone().add(new V3(
          cos(la) * 0.18, 0.09 + plantRand() * 0.08, sin(la) * 0.18
        ));

        tube(foliage, stemMat, [
          branch,
          branch.clone().lerp(end, 0.5).add(new V3(0, 0.035, 0)),
          end
        ], 0.007, 6);

        const leaf = sphere(foliage, leafMats[(i + j) % 4],
          end.x, end.y, end.z,
          0.091 + plantRand() * 0.035,
          0.215 + plantRand() * 0.065,
          0.043);
        leaf.rotation.order = 'YXZ';
        leaf.rotation.y = -la;
        leaf.rotation.z = -0.9 + plantRand() * 0.4;
        leaf.rotation.x = 0.1 + plantRand() * 0.38;
        leafData.push({ leaf, base: leaf.rotation.z, phase: i * 2 + j });
      }
    }

    // Open architectural shelf.
    const shelf = group(architecture, 3.73, 0.015, -2.16);
    shadow(shelf, 0, 0.012, 0, 2.8, 1.55, 0.33);

    [-0.91, 0.91].forEach(x => {
      [-0.31, 0.31].forEach(z => {
        cylinder(shelf, champagne, 0.036, 0.043, 2.58, x, 1.29, z, 20);
        cylinder(shelf, brass, 0.067, 0.075, 0.065, x, 0.035, z, 20);
      });
    });

    [0.16, 0.91, 1.66, 2.45].forEach((y, i) => {
      slab(shelf, i % 2 ? oak : porcelain, 2.12, 0.83, 0.092, 0.15,
        0, y, 0, 0.025);
    });

    const binderMats = [0x322b54, 0x6d5bae, 0x3d7a8a, 0xe8e1d8, 0x397d68]
      .map(c => mat(c, { roughness: 0.48 }));

    function binder(parent, x, bottom, z, w, h, material, tilt = 0) {
      const b = group(parent, x, bottom, z);
      b.rotation.z = tilt;
      plate(b, material, w, h, 0.39, Math.min(0.035, w * 0.22),
        0, h / 2, 0, 0.012);
      plate(b, ivory, w * 0.56, 0.105, 0.012, 0.01,
        0, h * 0.73, 0.202, 0.003);
      plate(b, brass, w * 0.58, 0.015, 0.013, 0.004,
        0, h * 0.25, 0.202, 0.003);
      torus(b, champagne, Math.min(0.025, w * 0.18), 0.007,
        0, h * 0.4, 0.207, false, 20);
    }

    for (let i = 0; i < 7; i++) {
      binder(shelf, -0.76 + i * 0.2, 0.212, 0.02, 0.168,
        0.49 + 0.055 * sin(i * 1.6),
        binderMats[i % 5], i === 6 ? -0.12 : 0);
    }

    for (let i = 0; i < 4; i++) {
      binder(shelf, -0.72 + i * 0.215, 0.962, 0.015, 0.18,
        0.54 - i * 0.022, binderMats[(i + 2) % 5],
        i === 3 ? -0.1 : 0);
    }

    for (let i = 0; i < 3; i++) {
      const volume = slab(shelf, binderMats[(i + 1) % 5],
        0.61, 0.42, 0.095, 0.035, 0.53, 1.015 + i * 0.102, 0.03, 0.014);
      volume.rotation.z = i * 0.035;
    }

    cylinder(shelf, champagne, 0.15, 0.2, 0.07,
      -0.50, 1.746, 0.02);
    sphere(shelf, brass, -0.5, 1.991, 0.02, 0.225);
    torus(shelf, ivory, 0.248, 0.024, -0.5, 2.0, 0.02)
      .rotation.y = 0.45;

    const lamp = group(shelf, 0.46, 1.715, 0);
    cylinder(lamp, brass, 0.12, 0.16, 0.055, 0, 0.028, 0);
    cylinder(lamp, champagne, 0.022, 0.027, 0.31, 0, 0.21, 0);

    const lampShade = physical(0xffebc8, {
      emissive: 0xffd3a2,
      emissiveIntensity: 0.58,
      roughness: 0.36
    });

    lathe(lamp, lampShade, [
      [0, 0.55], [0.075, 0.55], [0.12, 0.53], [0.17, 0.49],
      [0.202, 0.41], [0.218, 0.35], [0.214, 0.323],
      [0.18, 0.32], [0.13, 0.36], [0, 0.37]
    ], 0, 0, 0);

    const lampGlow = sprite(lamp, 0xffd9a0, 0.86, 0, 0.405, 0.17, 0.34);

    const shelfOrb = sphere(shelf, porcelain, 0.29, 2.675, 0, 0.174);
    sphere(shelf, sage, -0.10, 2.604, 0.02, 0.1);

    // Central glass conference table and oval pedestals.
    const table = group(world, 0, 0, 0.15);

    [-1.31, 1.31].forEach(x => {
      shadow(table, x, 0.022, 0, 1.6, 1.4, 0.36);
      const leg = lathe(table, indigo, [
        [0, 0.015], [0.36, 0.015], [0.397, 0.04],
        [0.39, 0.09], [0.33, 0.135], [0.24, 0.205],
        [0.189, 0.42], [0.171, 0.76],
        [0.193, 0.91], [0.25, 1.015],
        [0.32, 1.055], [0.33, 1.10], [0, 1.10]
      ], x, 0, 0);
      leg.scale.z = 1.24;

      const foot = torus(table, champagne, 0.376, 0.027, x, 0.057, 0, true);
      foot.scale.y = 1.24;
      const collar = torus(table, brass, 0.245, 0.017, x, 1.01, 0, true);
      collar.scale.y = 1.15;
    });

    slab(table, bezel, 4.72, 2.67, 0.075, 1.11,
      0, 1.102, 0, 0.025);
    const tabletop = slab(table, glass, 4.7, 2.65, 0.11, 1.1,
      0, 1.16, 0, 0.032, 6);
    tabletop.renderOrder = 2;

    perimeter(table, bezel, 4.675, 2.625, 1.08, 0.022, 1.175);
    perimeter(table, champagne, 4.59, 2.54, 1.04, 0.008, 1.207);

    const pad = group(table, 0, 1.223, -0.04);
    const padMat = physical(0xe8e4f6, {
      clearcoat: 0.7,
      roughness: 0.2,
      metalness: 0.26
    });

    cylinder(pad, padMat, 0.72, 0.73, 0.024, 0, 0.013, 0, 72);
    const lightMat = mat(0x6c5ce7, {
      emissive: 0x6c5ce7,
      emissiveIntensity: 1.25,
      roughness: 0.23
    });
    const lightMat2 = lightMat.clone();

    const padRingA = torus(pad, lightMat, 0.62, 0.015, 0, 0.032, 0, true, 88);
    const padRingB = torus(pad, lightMat2, 0.51, 0.009, 0, 0.034, 0, true, 88);
    const padGlow = sprite(pad, 0x8f76fa, 1.85, 0, 0.06, 0, 0.22);

    for (let i = 0; i < 12; i++) {
      const a = TAU * i / 12;
      const tick = sphere(pad, champagne, cos(a) * 0.677, 0.032, sin(a) * 0.677,
        0.014, 0.009, 0.014, true);
      tick.castShadow = false;
    }

    // Hardcover delivery stack.
    const delivery = group(world, 1.52, 1.22, 0.63);
    const bookStack = group(delivery);
    const bookColors = [
      physical(0x322b54, { roughness: 0.35, clearcoat: 0.22 }),
      physical(0x705681, { roughness: 0.38, clearcoat: 0.18 }),
      physical(0xf1e8d8, { roughness: 0.39, clearcoat: 0.2 })
    ];

    const bookHeight = 0.105;

    function hardcover(parent, material, y, angle, index) {
      const b = group(parent, 0, y, 0);
      b.rotation.y = angle;
      const w = 0.83 - index * 0.025;
      const d = 0.59 - index * 0.012;

      slab(b, material, w, d, 0.021, 0.041, 0, 0.012, 0, 0.007);
      slab(b, paper, w - 0.054, d - 0.041, 0.061, 0.018,
        0.012, 0.052, 0, 0.006);
      slab(b, material, w, d, 0.021, 0.041, 0, 0.093, 0, 0.007);

      const spine = cylinder(b, material, 0.052, 0.052, d - 0.03,
        -w / 2 + 0.034, 0.052, 0, 24);
      spine.rotation.x = PI / 2;

      slab(b, index === 2 ? brass : champagne, 0.46, 0.025, 0.006,
        0.009, 0.025, 0.107, -0.086, 0.002);
      slab(b, index === 2 ? bezel : brass, 0.26, 0.014, 0.006,
        0.006, 0.025, 0.107, -0.012, 0.002);

      for (let k = 0; k < 2; k++) {
        const stripe = cylinder(b, brass, 0.054, 0.054, 0.019,
          -w / 2 + 0.034, 0.052, (k ? 1 : -1) * d * 0.29, 20);
        stripe.rotation.x = PI / 2;
      }
    }

    hardcover(bookStack, bookColors[0], 0, -0.075, 0);
    hardcover(bookStack, bookColors[1], bookHeight, 0.055, 1);
    hardcover(bookStack, bookColors[2], bookHeight * 2, -0.035, 2);

    const landingMat = basic(0xffd9ab, {
      transparent: true,
      opacity: 0,
      depthWrite: false,
      blending: THREE.AdditiveBlending
    });
    const landingRing = torus(delivery, landingMat, 0.55, 0.023,
      0, 0.335, 0, true);
    const landingGlow = sprite(delivery, 0xffedd6, 1.55, 0, 0.35, 0, 0);

    // Delivery sandbox with a luminous faceted inner crystal.
    const sandbox = group(world, 1.88, 1.22, -0.15);
    sandbox.scale.setScalar(1.24);

    const sandboxGlass = glass.clone();
    sandboxGlass.opacity = 0.48;
    sandboxGlass.color.set(0xdcf1ed);

    slab(sandbox, bezel, 0.51, 0.51, 0.056, 0.088,
      0, 0.03, 0, 0.015);

    const shell = plate(sandbox, sandboxGlass, 0.49, 0.49, 0.49, 0.105,
      0, 0.295, 0, 0.065, 6);
    shell.renderOrder = 4;

    const coreMaterial = physical(0x3ea686, {
      emissive: 0x288265,
      emissiveIntensity: 0.65,
      metalness: 0.15,
      roughness: 0.21,
      clearcoat: 0.6
    });

    const crystal = mesh(sandbox, new THREE.OctahedronGeometry(0.155),
      coreMaterial, 0, 0.29, 0);

    const crystalWire = mesh(sandbox,
      new THREE.IcosahedronGeometry(0.185, 0),
      basic(0x2d8e71, {
        wireframe: true,
        transparent: true,
        opacity: 0.96,
        blending: THREE.NormalBlending,
        toneMapped: false
      }),
      0, 0.29, 0, false);
    crystalWire.renderOrder = 5;

    const sandboxGlow = sprite(sandbox, 0x75e2bc, 0.95, 0, 0.31, 0, 0.27);
    const badge = group(sandbox, 0, 0.77, 0.04);
    const jadeGlow = mat(0x6dd5b0, {
      emissive: 0x48bb91,
      emissiveIntensity: 0.85,
      roughness: 0.24
    });
    const badgeFace = physical(0xe1f7ee, {
      roughness: 0.24,
      clearcoat: 0.7,
      emissive: 0xb3e8d6,
      emissiveIntensity: 0.3
    });

    const badgeDisc = cylinder(badge, badgeFace, 0.205, 0.205, 0.04, 0, 0, 0, 48);
    badgeDisc.rotation.x = PI / 2;
    torus(badge, jadeGlow, 0.209, 0.019, 0, 0, 0.025);
    tube(badge, sage, [
      [-0.103, -0.002, 0.038],
      [-0.042, -0.065, 0.038],
      [0.107, 0.081, 0.038]
    ], 0.021, 16);
    sprite(badge, 0x8cf3c9, 0.86, 0, 0, -0.025, 0.37);

    // Canvas-backed paper: orthogonal UVs preserve the typography.
    function documentCard(parent, painter, w, h, borderMat = porcelain) {
      const root = group(parent);
      const backing = plate(root, borderMat, w, h, 0.042, 0.066,
        0, 0, 0, 0.013, 5);
      backing.castShadow = false;

      const faceMat = basic(0xffffff, {
        map: trackTexture(painter.texture),
        transparent: true,
        alphaTest: 0.06,
        toneMapped: false,
        depthWrite: true
      });

      const face = mesh(root, new THREE.PlaneGeometry(w - 0.024, h - 0.024),
        faceMat, 0, 0, 0.023, false);
      face.renderOrder = 5;
      return { root, face, backing, painter };
    }

    const tenderSheets = Array.from({ length: 3 }, (_, i) => {
      const order = [1, 0, 2][i];
      return documentCard(world, documentPainter('source', order), 0.93, 1.1625);
    });

    const heroPainter = documentPainter('hero');
    const documentPlate = documentCard(world, heroPainter, 1.17, 1.4625);
    const doc = documentPlate.root;
    let lastDocKey = '';

    const paperAura = sprite(doc, 0xb4a3ff, 2.45, 0, 0, -0.07, 0.17);
    const scanner = group(doc, 0, 0, 0.052);
    const scannerMat = basic(0xe8634f, {
      transparent: true,
      opacity: 0.36,
      depthWrite: false,
      side: THREE.DoubleSide,
      blending: THREE.NormalBlending,
      toneMapped: false
    });
    const scannerPlane = mesh(scanner, new THREE.PlaneGeometry(1.36, 0.38),
      scannerMat, 0, 0.10, 0, false);
    scannerPlane.renderOrder = 7;

    const laserMat = basic(0xe04f3e, {
      transparent: true,
      opacity: 0.98,
      depthWrite: false,
      blending: THREE.NormalBlending,
      toneMapped: false
    });
    const laser = plate(scanner, laserMat, 1.36, 0.036, 0.012, 0.015,
      0, -0.075, 0.007, 0.003);
    laser.castShadow = false;
    laser.renderOrder = 8;
    [-1, 1].forEach(s => {
      sprite(scanner, 0xff9475, 0.25, s * 0.66, -0.075, 0.012, 0.82);
    });

    const halo = group(world, 0.38, 1.92, 0.25);
    const haloMat = basic(0x397d68, {
      transparent: true,
      opacity: 0.98,
      depthWrite: false,
      blending: THREE.NormalBlending,
      toneMapped: false
    });
    const haloOuterMat = haloMat.clone();
    haloOuterMat.color.set(0x52b794);
    haloOuterMat.opacity = 0.84;

    const haloA = torus(halo, haloMat, 0.91, 0.042, 0, 0, 0);
    const haloB = torus(halo, haloOuterMat, 1.025, 0.016, 0, 0, 0);
    haloA.castShadow = haloB.castShadow = false;
    haloA.receiveShadow = haloB.receiveShadow = false;
    haloA.renderOrder = haloB.renderOrder = 6;

    const haloGlow = sprite(halo, 0x86f0c4, 3.28, 0, 0, -0.05, 0.19);

    for (let i = 0; i < 12; i++) {
      const a = TAU * i / 12;
      const dot = sphere(halo, haloOuterMat,
        cos(a) * 1.025, sin(a) * 1.025, 0,
        i % 3 ? 0.022 : 0.035, undefined, undefined, true);
      dot.castShadow = dot.receiveShadow = false;
      dot.renderOrder = 6;
    }

    // Seated characters use a common articulated rig with individual tailoring.
    const characterSpecs = [
      { x: -2.38, z: 0.92, yaw: 1.05, face: 0.72, coat: 0x322b54, hair: 0x30283d },
      { x: -1.78, z: -1.48, yaw: 0.53, face: 0.28, coat: 0x6d5bae, hair: 0x493447 },
      { x: 1.18, z: -1.56, yaw: -0.41, face: -0.24, coat: 0x3d7a8a, hair: 0x263849 },
      { x: 2.48, z: 0.72, yaw: -1.08, face: -0.77, coat: 0xf0ebe3, hair: 0x443a43 }
    ];

    const chairFabric = physical(0xded9ed, {
      roughness: 0.59,
      sheen: 0.32,
      sheenColor: new THREE.Color(0xeae3ff)
    });
    const chairShell = physical(0xf5f2fb, { roughness: 0.34, clearcoat: 0.4 });
    const titanium = mat(0x39334e, { metalness: 0.54, roughness: 0.24 });
    const mouthMat = mat(0x965e62, { roughness: 0.55 });
    const browMat = mat(0x514052, { roughness: 0.48 });
    const hairShine = mat(0x68566b, { roughness: 0.43 });

    function makeChair(parent) {
      const chair = group(parent);
      const foot = cylinder(chair, indigo, 0.326, 0.365, 0.064, 0, 0.052, 0);
      foot.scale.z = 0.91;
      const ring = torus(chair, champagne, 0.334, 0.019, 0, 0.062, 0, true);
      ring.scale.y = 0.91;

      lathe(chair, bezel, [
        [0, 0.07], [0.19, 0.07], [0.18, 0.105],
        [0.078, 0.19], [0.068, 0.57], [0.11, 0.66],
        [0.24, 0.70], [0.25, 0.74], [0, 0.75]
      ], 0, 0, 0);

      cylinder(chair, champagne, 0.081, 0.082, 0.09, 0, 0.29, 0);
      slab(chair, chairShell, 0.92, 0.84, 0.136, 0.34,
        0, 0.737, -0.012, 0.042);
      sphere(chair, chairFabric, 0, 0.824, 0.015, 0.465, 0.116, 0.416);

      const back = group(chair, 0, 1.125, -0.35);
      back.rotation.x = -0.15;
      plate(back, chairShell, 0.925, 0.91, 0.135, 0.325,
        0, 0, 0, 0.044, 5);
      sphere(back, chairFabric, 0, 0.015, 0.065, 0.42, 0.414, 0.095);
      tube(back, champagne, [
        [-0.33, -0.23, -0.055],
        [-0.19, -0.345, -0.075],
        [0, -0.37, -0.08],
        [0.19, -0.345, -0.075],
        [0.33, -0.23, -0.055]
      ], 0.012, 18);

      [-1, 1].forEach(s => {
        tube(chair, bezel, [
          [s * 0.335, 0.72, -0.18],
          [s * 0.445, 0.87, -0.13],
          [s * 0.452, 1.036, -0.05],
          [s * 0.445, 1.058, 0.12]
        ], 0.025, 14);
        sphere(chair, chairFabric, s * 0.441, 1.067, 0.02,
          0.067, 0.045, 0.21);
      });
      return chair;
    }

    function makeHair(head, index, material) {
      const hair = group(head);
      const cap = mesh(hair,
        new THREE.SphereGeometry(0.369, 40, 26, 0, TAU, 0, 1.24),
        material, 0, 0.024, -0.018);
      cap.scale.set(1.04, 1.035, 1.015);
      cap.rotation.x = -0.15;

      sphere(hair, material, 0, 0.074, -0.152, 0.375, 0.309, 0.247);

      if (index === 0) {
        const sweep = sphere(hair, material, -0.055, 0.263, 0.115,
          0.323, 0.136, 0.234);
        sweep.rotation.z = 0.19;
        const fringe = sphere(hair, material, -0.173, 0.198, 0.225,
          0.194, 0.081, 0.113);
        fringe.rotation.z = 0.39;
        sphere(hair, material, 0.272, 0.119, 0.071, 0.089, 0.174, 0.154);
        tube(hair, hairShine, [
          [-0.24, 0.291, 0.217],
          [-0.084, 0.362, 0.213],
          [0.11, 0.366, 0.151]
        ], 0.005, 18);
      } else if (index === 1) {
        sphere(hair, material, 0, 0.01, -0.149, 0.394, 0.339, 0.272);
        [-1, 1].forEach(s => {
          const lock = sphere(hair, material, s * 0.305, 0.021, 0.009,
            0.101, 0.254, 0.173);
          lock.rotation.z = s * 0.115;
        });
        sphere(hair, material, 0.08, 0.353, -0.14, 0.176, 0.166, 0.17);
        const band = torus(hair, brass, 0.132, 0.013, 0.08, 0.306, -0.14, true);
        band.rotation.z = 0.15;
        const fringe = sphere(hair, material, -0.116, 0.253, 0.185,
          0.234, 0.098, 0.142);
        fringe.rotation.z = 0.24;
      } else if (index === 2) {
        for (let j = 0; j < 3; j++) {
          const lock = sphere(hair, material,
            -0.123 + j * 0.106, 0.272 + j * 0.019, 0.138 - j * 0.015,
            0.223, 0.102, 0.194);
          lock.rotation.z = 0.34 - j * 0.065;
          lock.rotation.y = -0.17;
        }
        sphere(hair, material, -0.286, 0.104, 0.048, 0.082, 0.166, 0.147);
        tube(hair, hairShine, [
          [-0.216, 0.302, 0.211],
          [-0.064, 0.382, 0.194],
          [0.129, 0.367, 0.161]
        ], 0.005, 15);
      } else {
        sphere(hair, material, 0, 0.012, -0.179, 0.381, 0.322, 0.266);
        const lock = sphere(hair, material, 0.137, 0.243, 0.168,
          0.24, 0.119, 0.154);
        lock.rotation.z = -0.28;
        sphere(hair, material, -0.291, 0.069, 0.032, 0.101, 0.195, 0.145);
        sphere(hair, material, 0.092, -0.085, -0.344, 0.175, 0.17, 0.139);
        torus(hair, champagne, 0.116, 0.012, 0.088, -0.049, -0.313);
        sphere(hair, brass, -0.319, -0.081, 0.103, 0.032);
      }
      return hair;
    }

    function makeFace(head, index) {
      sphere(head, skin, 0, 0, 0, 0.36, 0.367, 0.35);
      const eyes = group(head, 0, 0.001, 0);
      const pupils = [];

      [-1, 1].forEach(s => {
        sphere(head, skin, s * 0.344, -0.03, -0.004, 0.065, 0.079, 0.055);
        sphere(head, blush, s * 0.213, -0.075, 0.269,
          0.061, 0.026, 0.016);

        const pivot = group(eyes, s * 0.126, 0.014, 0.325);
        pivot.rotation.y = s * 0.24;
        sphere(pivot, eyeMat, 0, 0, 0.008, 0.039, 0.058, 0.028);
        sphere(pivot, catchlight, -0.01, 0.021, 0.034,
          0.011, 0.012, 0.006, true);
        sphere(pivot, catchlight, 0.01, -0.014, 0.034,
          0.005, 0.005, 0.004, true);
        pupils.push(pivot);

        tube(head, browMat, [
          [s * 0.076, 0.105, 0.326],
          [s * 0.126, 0.12, 0.315],
          [s * 0.173, 0.108, 0.296]
        ], 0.008, 10);
      });

      sphere(head, skin, 0, -0.049, 0.345, 0.024, 0.022, 0.018, true);
      const smile = tube(head, mouthMat, [
        [-0.05, -0.115, 0.326],
        [0, -0.131, 0.325],
        [0.05, -0.115, 0.326]
      ], 0.008, 12);

      if (index === 1) {
        const glasses = group(head, 0, 0.013, 0.349);
        [-1, 1].forEach(s => {
          const rim = torus(glasses, titanium, 0.107, 0.011,
            s * 0.132, 0, 0.01, false, 44);
          rim.rotation.y = s * 0.17;
          tube(glasses, titanium, [
            [s * 0.236, 0.015, -0.008],
            [s * 0.304, 0.017, -0.082],
            [s * 0.353, 0.012, -0.217],
            [s * 0.356, -0.013, -0.309]
          ], 0.009, 12);
        });
        tube(glasses, titanium, [
          [-0.029, 0.008, 0.018],
          [0, 0.025, 0.024],
          [0.029, 0.008, 0.018]
        ], 0.009, 10);
      }
      return { eyes, pupils, smile };
    }

    function makeArm(parent, coat, side) {
      const shoulder = group(parent);
      const upper = capsule(shoulder, coat, 0.097, 0.205);
      const elbow = group(shoulder);
      sphere(elbow, coat, 0, 0, 0, 0.096);
      const forearm = capsule(elbow, coat, 0.083, 0.188);
      const cuff = cylinder(elbow, ivory, 0.086, 0.087, 0.061, 0, 0, 0, 24);
      const wrist = group(elbow);
      const hand = sphere(wrist, skin, 0, 0, 0, 0.092, 0.095, 0.102);
      const thumb = sphere(wrist, skin, -side * 0.062, 0.031, 0.041,
        0.045, 0.047, 0.054, true);
      return { shoulder, upper, elbow, forearm, cuff, wrist, hand, thumb, side };
    }

    const agents = characterSpecs.map((spec, index) => {
      const root = group(world, spec.x, 0, spec.z);
      root.rotation.y = spec.yaw;
      shadow(root, 0, 0.023, 0, 1.36, 1.29, 0.37);
      makeChair(root);

      const coat = physical(spec.coat, {
        roughness: 0.56,
        sheen: 0.28,
        sheenColor: new THREE.Color(index === 3 ? 0xfff4dc : 0xb3adc7)
      });
      const hairMat = index === 0 ? hairDark :
        physical(spec.hair, { roughness: 0.34, clearcoat: 0.28 });

      const body = group(root, 0, 0.865, 0.015);
      const torso = lathe(body, coat, [
        [0, 0], [0.252, 0], [0.299, 0.037],
        [0.309, 0.12], [0.29, 0.245],
        [0.28, 0.35], [0.302, 0.475],
        [0.334, 0.57], [0.329, 0.624],
        [0.292, 0.685], [0.225, 0.717],
        [0.156, 0.732], [0, 0.732]
      ], 0, 0, 0);
      torso.scale.z = 0.855;

      sphere(body, ivory, 0, 0.591, 0.206, 0.148, 0.148, 0.071);
      cylinder(body, skin, 0.128, 0.146, 0.185, 0, 0.755, 0);

      const collar = torus(body, index === 3 ? sage : ivory,
        0.176, index === 3 ? 0.052 : 0.033, 0, 0.706, 0.012, true);
      collar.scale.y = 0.87;

      [-1, 1].forEach(s => {
        const lapel = sphere(body, index === 3 ? sage : coat,
          s * 0.095, 0.58, 0.251, 0.053, 0.147, 0.029);
        lapel.rotation.z = -s * 0.45;
      });

      for (let i = 0; i < 2; i++) {
        sphere(body, brass, 0, 0.384 - i * 0.15, 0.252,
          0.018, 0.018, 0.012, true);
      }

      if (index === 3) {
        const scarf = sphere(body, sage, 0.119, 0.492, 0.257,
          0.066, 0.191, 0.032);
        scarf.rotation.z = 0.29;
        sphere(body, brass, -0.173, 0.569, 0.238, 0.03, 0.03, 0.017, true);
      }

      // A subtle seated leg silhouette beneath the conference surface.
      [-1, 1].forEach(s => {
        const thigh = capsule(root, indigo, 0.116, 0.245,
          s * 0.155, 0.885, 0.214);
        thigh.rotation.x = PI / 2;
        const shin = capsule(root, indigo, 0.083, 0.37,
          s * 0.157, 0.524, 0.407);
        shin.rotation.x = -0.12;
        sphere(root, bezel, s * 0.157, 0.224, 0.482, 0.112, 0.089, 0.182);
      });

      const head = group(body, 0, 1.073, 0.021);
      const face = makeFace(head, index);
      makeHair(head, index, hairMat);

      const arms = [-1, 1].map(s => makeArm(root, coat, s));
      const speakerAnchor = group(head, 0, 0, 0);
      const roleAnchor = group(root, 0, 1.125, -0.055);

      return {
        index, ...spec, root, body, head, face, arms,
        speakerAnchor, roleAnchor
      };
    });

    // Tablet and stylus are attached to their respective hand rigs.
    const tablet = group(agents[0].arms[1].wrist, 0.015, 0.083, 0.042);
    tablet.rotation.set(-0.32, -0.48, -0.13);

    const tabletGlass = glass.clone();
    tabletGlass.opacity = 0.88;
    tabletGlass.color.set(0xded4ff);

    plate(tablet, bezel, 0.377, 0.492, 0.035, 0.063, 0, 0, 0, 0.011);
    plate(tablet, tabletGlass, 0.346, 0.455, 0.027, 0.048,
      0, 0, 0.021, 0.009);

    const tabletInk = basic(0x8f7ce5, { toneMapped: false });
    for (let i = 0; i < 4; i++) {
      plate(tablet, tabletInk, [0.217, 0.258, 0.189, 0.235][i],
        0.015, 0.006, 0.006, -0.012, 0.11 - i * 0.06, 0.039, 0.002);
    }
    torus(tablet, lightMat2, 0.042, 0.008, 0.086, -0.14, 0.042);
    const tabletGlow = sprite(tablet, 0xb6a3ff, 0.87, 0, 0, 0.055, 0.26);

    const stylus = group(world);
    const stylusGlass = glass.clone();
    stylusGlass.opacity = 0.92;
    stylusGlass.color.set(0xd5f5ee);
    const stylusBody = cylinder(stylus, stylusGlass, 0.028, 0.023, 0.422,
      0, 0.255, 0, 20);
    const stylusGrip = cylinder(stylus, champagne, 0.03, 0.03, 0.063,
      0, 0.213, 0, 20);
    const stylusNib = cylinder(stylus, jadeGlow, 0.023, 0.004, 0.069,
      0, 0.0345, 0, 20);
    sphere(stylus, ivory, 0, 0.471, 0, 0.029, 0.036, 0.029, true);
    const nibGlow = sprite(stylus, 0x7af2d2, 0.32, 0, 0.004, 0, 0.54);

    const vectorA = new V3();
    const vectorB = new V3();
    const vectorC = new V3();
    const vectorD = new V3();
    const vectorE = new V3();
    const inverseQ = new THREE.Quaternion();

    function positionSegment(obj, from, to, nominalLength) {
      vectorA.subVectors(to, from);
      const len = Math.max(0.001, vectorA.length());
      obj.position.copy(from).lerp(to, 0.5);
      obj.quaternion.setFromUnitVectors(axisY, vectorA.multiplyScalar(1 / len));
      obj.scale.y = len / nominalLength;
    }

    // Shoulder, elbow and wrist are independent pivots. The elbow bends
    // outward while the wrist follows a smooth, table-safe target.
    function solveArm(agent, arm, handTarget, lift = 0) {
      const s = arm.side;
      const start = vectorB.set(s * 0.30, 0.577, 0.012)
        .applyQuaternion(agent.body.quaternion).add(agent.body.position);
      const end = handTarget;
      const middle = vectorC.copy(start).lerp(end, 0.48);
      middle.x += s * (0.105 + lift * 0.025);
      middle.z += 0.055;
      middle.y = Math.max(1.325, middle.y - 0.096 + lift * 0.085);

      arm.shoulder.position.copy(start);
      arm.elbow.position.copy(middle).sub(start);
      arm.wrist.position.copy(end).sub(middle);

      vectorD.set(0, 0, 0);
      positionSegment(arm.upper, vectorD, arm.elbow.position, 0.399);
      positionSegment(arm.forearm, vectorD, arm.wrist.position, 0.354);

      arm.cuff.position.copy(arm.wrist.position).multiplyScalar(0.78);
      arm.cuff.quaternion.copy(arm.forearm.quaternion);
      arm.hand.scale.y = 0.095 + 0.013 * lift;
    }

    // Fine luminous data paths, with independently phased travelling beads.
    const ribbonMat = basic(0x6c5ce7, {
      transparent: true,
      opacity: 0.58,
      depthWrite: false,
      blending: THREE.NormalBlending,
      toneMapped: false
    });

    const beadMat = basic(0x5b4d96, { toneMapped: false });
    const beadWhite = basic(0x8a7af2, { toneMapped: false });
    const pathSpecs = [
      [[-1.89, 1.6, 0.78], [-1.21, 2.02, 0.43], [0, 1.34, 0.11]],
      [[0, 1.34, 0.11], [-0.81, 2.04, -0.42], [-1.49, 1.59, -1.02]],
      [[0, 1.34, 0.11], [0.63, 2.06, -0.61], [1.03, 1.59, -1.05]],
      [[0, 1.34, 0.11], [1.14, 1.94, 0.55], [2.04, 1.54, 0.67]]
    ];
    const ribbons = pathSpecs.map((points, pathIndex) => {
      const curve = new THREE.QuadraticBezierCurve3(
        ...points.map(p => new V3(...p))
      );
      const root = group(world);
      const line = mesh(root, new THREE.TubeGeometry(curve, 48, 0.015, 8, false),
        ribbonMat, 0, 0, 0, false);
      line.castShadow = line.receiveShadow = false;
      line.renderOrder = 3;

      const beads = Array.from({ length: 5 }, (_, i) => {
        const b = sphere(root, i % 2 ? beadMat : beadWhite,
          0, 0, 0, 0.042, 0.042, 0.042, true);
        b.castShadow = b.receiveShadow = false;

        const glow = sprite(b, i % 2 ? 0x8a7af2 : 0xb6a4ff,
          4.8, 0, 0, 0, 0.56);
        glow.material.depthWrite = false;
        glow.renderOrder = 4;
        return b;
      });
      return { root, line, curve, beads, pathIndex };
    });

    const particleRand = seededRandom(20254);
    const coralParticle = basic(0xe8634f, {
      blending: THREE.NormalBlending,
      toneMapped: false
    });
    const amberParticle = basic(0xf29a42, {
      blending: THREE.NormalBlending,
      toneMapped: false
    });
    const mintParticle = basic(0x239c8b, {
      blending: THREE.NormalBlending,
      toneMapped: false
    });
    const lilacParticle = basic(0x6252cc, {
      blending: THREE.NormalBlending,
      toneMapped: false
    });
    const pearlParticle = basic(0xe6ad37, {
      blending: THREE.NormalBlending,
      toneMapped: false
    });

    function particleSet(count, materials, minSize = 0.012, maxSize = 0.03) {
      const root = group(world);
      const dots = Array.from({ length: count }, (_, i) => {
        const obj = sphere(root, materials[i % materials.length],
          0, 0, 0, 0.02, 0.02, 0.02, true);
        obj.castShadow = obj.receiveShadow = false;
        return {
          obj,
          phase: particleRand(),
          angle: particleRand() * TAU,
          radius: 0.045 + particleRand() * 0.24,
          speed: 0.75 + particleRand() * 0.7,
          size: minSize + particleRand() * (maxSize - minSize)
        };
      });
      return { root, dots };
    }

    const motes = particleSet(18, [coralParticle, amberParticle, coralParticle]);
    const sparkles = particleSet(22,
      [mintParticle, lilacParticle, pearlParticle], 0.024, 0.042);
    const confetti = particleSet(25, [mintParticle, pearlParticle, jadeGlow]);

    const hue = new THREE.Color();
    const hues = BEATS.map(b => new THREE.Color(b.hue));
    const centerPos = new V3(0, 2.065, 0.13);
    const writerPos = new V3(0.24, 1.72, -0.28);
    const landingPos = new V3(1.52, 1.559, 0.63);
    const verificationPos = new V3(0.38, 1.92, 0.25);
    const penTip = new V3();
    const penHand = new V3();
    const penDirection = new V3();
    const targetHand = new V3();
    const restTip = new V3();
    const projected = new V3();
    const cameraTarget = new V3();
    const agentHeads = agents.map(() => new V3());
    const projHeads = agents.map(() => ({ x: 0, y: 0 }));
    const desiredColor = new THREE.Color();

    function flightToWriter(q, result) {
      const arcHeight = sin(PI * q);
      result.copy(centerPos).lerp(writerPos, q);
      result.y += arcHeight * 0.37;
      result.x -= arcHeight * 0.17;
      result.z += arcHeight * 0.21;
      return result;
    }

    function paintDocument(state, progress, flash) {
      const key = `${state}:${Math.round(progress * 96)}:${flash > 0.5 ? 1 : 0}`;
      if (key === lastDocKey) return;
      lastDocKey = key;
      heroPainter.draw(state, progress, flash);
    }

    function setCamera() {
      const aspect = width / height;
      const baseDist = Math.hypot(9.75, 4.02);
      const baseElevation = Math.atan2(4.02, 9.75);
      const elevation = clamp(baseElevation + pointer.pitch, 0.22, 0.66);
      const yaw = 0.026 + pointer.yaw;
      const halfFov = THREE.MathUtils.degToRad(camera.fov / 2);

      // Keep the four seats legible while bringing the desktop studio closer.
      const compact = clamp((1.8 - aspect) / 0.85, 0, 1);
      const preferred = baseDist * (mobile ? 1.16 : 0.90);
      const verticalFit = mobile ? 10.6 : 10.75;
      const horizontalFit = (mobile ? 3.65 : 4.78) /
        Math.max(0.1, Math.tan(halfFov) * aspect) + (mobile ? 1.15 : 1.8);
      const distance = Math.max(preferred, verticalFit, horizontalFit) *
        (1 + Math.abs(pointer.yaw) * 0.055);

      cameraTarget.set(0, mix(1.42, 1.48, compact), -0.16);

      camera.position.set(
        cameraTarget.x + sin(yaw) * cos(elevation) * distance,
        cameraTarget.y + sin(elevation) * distance,
        cameraTarget.z + cos(yaw) * cos(elevation) * distance
      );
      camera.lookAt(cameraTarget);
      camera.updateMatrixWorld();
    }

    function animateDocuments(b, t, time) {
      const float = sin(time * 2.12) * 0.026;
      const sourceIn = smooth(0, 0.25, t);
      const sourceOut = 1 - smooth(0.76, 1, t);
      const sourceLife = b === 0 ? sourceIn * sourceOut : 0;

      tenderSheets.forEach(({ root }, i) => {
        const side = i - 1;
        const rise = smooth(0.018 * i, 0.27 + 0.035 * i, t);
        const close = smooth(0.76, 1, t);
        const life = b === 0 ? rise * (1 - close) : 0;
        root.visible = life > 0.001;
        if (!root.visible) return;

        root.position.set(
          side * 0.58 * life,
          1.28 + rise * (0.48 + (i === 1 ? 0.09 : 0)) +
            0.026 * sin(time * 2.1 + i) - close * 0.07,
          0.035 + (i === 1 ? 0.225 : 0) + side * 0.036
        );
        root.rotation.set(
          -0.29 + 0.018 * sin(time + i),
          -side * 0.185,
          -side * 0.18 * life
        );
        root.scale.setScalar(Math.max(0.001, life * 0.84));
      });

      doc.visible = b !== 0 || t > 0.74;
      scanner.visible = false;
      halo.visible = false;
      let scale = 1;
      const arc = smooth(0.42, 0.92, t);
      const editProgress = smooth(0.085, 0.92, t);

      if (b === 0) {
        const q = smooth(0.745, 1, t);
        doc.position.copy(centerPos);
        doc.position.y += (1 - q) * -0.15 + float * q;
        doc.rotation.set(-0.29, 0.045, 0);
        scale = q;
        paintDocument('A', 0, 0);
      } else if (b === 1) {
        flightToWriter(arc, doc.position);
        doc.position.y += float;
        doc.rotation.set(
          mix(-0.29, -0.26, arc) - sin(PI * arc) * 0.17,
          mix(0.045, -0.18, arc) + sin(PI * arc) * 0.39,
          -sin(PI * arc) * 0.27 + arc * 0.04
        );
        scale = mix(1, 0.85, arc);

        // Keep the coral scan fully visible during the initial flight arc.
        const scan = smooth(0.03, 0.66, t);
        const scanLife = smooth(0.03, 0.075, t) *
          (1 - smooth(0.60, 0.66, t));
        scanner.visible = scanLife > 0.001;
        scanner.position.y = mix(0.715, -0.62, scan);
        scanner.scale.x = Math.max(0.001, scanLife);
        scannerMat.opacity = scanLife * 0.36;
        laserMat.opacity = scanLife * 0.98;
        paintDocument('A', 0, (sin(t * 38) * 0.5 + 0.5) * scanLife);
      } else if (b === 2) {
        // The page sits forward-left of the writer, clear of his portrait.
        doc.position.copy(writerPos);
        doc.position.y += float;
        doc.rotation.set(-0.26, -0.18, 0.04);
        scale = 0.85;

        if (t < 0.085) paintDocument('A', 0, 0);
        else paintDocument('B', editProgress, 0);
      } else {
        // Bring State C forward through the verification ring, then land it.
        const back = smooth(0.015, 0.395, t);
        const drop = smooth(0.49, 0.817, t);
        const layFlat = smooth(0.59, 0.817, t);
        const shrink = smooth(0.54, 0.817, t);
        const vanish = smooth(0.89, 1, t);

        doc.position.copy(writerPos).lerp(verificationPos, back);
        doc.position.y += 0.275 * sin(PI * back) + float * (1 - drop);
        doc.position.z += 0.075 * back;
        doc.position.lerp(landingPos, drop);
        doc.position.y += 0.32 * sin(PI * drop);

        doc.rotation.set(
          mix(mix(-0.26, -0.265, back), -PI / 2, layFlat),
          mix(-0.18, 0.035, back) * (1 - layFlat),
          mix(0.04, 0, back) - 0.125 * sin(PI * drop) - 0.033 * drop
        );
        scale = mix(0.88, 0.52, shrink) * (1 - vanish);
        paintDocument('C', 1, 0);

        const haloLife = smooth(0.06, 0.22, t) *
          (1 - smooth(0.68, 0.88, t));
        halo.visible = haloLife > 0.001;
        halo.position.set(0.34, 2.16, 0.24);
        halo.rotation.set(-0.29, 0.04, t * 0.75);
        halo.scale.setScalar(0.66 + 0.22 * smooth(0.06, 0.42, t));
        haloMat.opacity = 0.98 * haloLife;
        haloOuterMat.opacity = 0.84 * haloLife;
        haloGlow.material.opacity = haloLife * 0.23;
      }

      doc.scale.setScalar(Math.max(0.0001, scale));
      doc.visible = doc.visible && scale > 0.001;
      paperAura.material.color.copy(hue);
      paperAura.material.opacity = 0.12 + 0.04 * sin(time * 3.2);
      doc.updateMatrixWorld(true);

      const activeRibbon = b === 0 ? smooth(0.03, 0.17, t) *
        (1 - smooth(0.8, 1, t)) : 0;
      ribbonMat.opacity = activeRibbon * 0.58;

      ribbons.forEach(({ root, curve, beads, pathIndex }) => {
        root.visible = activeRibbon > 0.001;
        if (!root.visible) return;

        beads.forEach((bead, i) => {
          const u = (t * 2.5 + i / beads.length + pathIndex * 0.135) % 1;
          curve.getPoint(u, bead.position);
          const radius = 0.042 * activeRibbon *
            (0.72 + 0.28 * sin(PI * u));
          bead.scale.setScalar(Math.max(0.0001, radius));
        });
      });

      motes.root.visible = b === 1 && t > 0.405 && t < 0.995;
      if (motes.root.visible) {
        const life = smooth(0.405, 0.49, t) * (1 - smooth(0.87, 0.995, t));
        motes.dots.forEach(p => {
          const q = clamp(arc - p.phase * 0.48, 0, 1);
          const spread = 0.38 + p.radius * 1.15;
          flightToWriter(q, p.obj.position);

          // Keep the trail around the paper silhouette, not buried behind it.
          p.obj.position.x += cos(p.angle) * spread * 1.15 -
            p.phase * 0.18;
          p.obj.position.y += sin(p.angle) * spread * 1.22 +
            0.055 * sin(t * 12 + p.angle);
          p.obj.position.z += 0.18 + sin(p.angle + t * 4) * p.radius;
          p.obj.scale.setScalar(
            p.size * 1.8 * life * (1 - p.phase * 0.35)
          );
        });
      }

      return sourceLife;
    }

    function animateAgents(b, t, time) {
      const envelope = smooth(0, 0.15, t) * (1 - smooth(0.81, 1, t));
      const reject = b === 1 ? smooth(0.015, 0.14, t) *
        (1 - smooth(0.53, 0.835, t)) : 0;
      const writing = b === 2 ? smooth(0.01, 0.16, t) *
        (1 - smooth(0.85, 1, t)) : 0;
      const verified = b === 3 ? smooth(0.1, 0.32, t) *
        (1 - smooth(0.83, 1, t)) : 0;

      agents.forEach((agent, i) => {
        const own = i === b ? envelope : 0;
        const attentive = (b === 2 && i < 2) || (b === 0 && i !== 0);
        const breath = sin(time * 1.88 + i * 1.31);
        const lean = 0.035 + 0.082 * own +
          (attentive ? 0.058 * envelope : 0) +
          (i === 1 ? reject * 0.07 : 0);

        agent.body.rotation.x = lean + breath * 0.008;
        agent.body.rotation.z = sin(time * 1.14 + i) * 0.009;
        agent.body.position.y = 0.865 + breath * 0.009;
        agent.body.position.z = 0.015 + lean * 0.3;

        const shake = i === 1 ? reject * sin(t * 32) * 0.24 : 0;
        const nod = b === 3 && (i === 1 || i === 3)
          ? verified * (0.095 + 0.115 * sin(t * 26 + i * 0.3)) : 0;
        const look = b === 0 && i !== 0 ? -0.13 * envelope :
          b === 2 && i < 2 ? 0.11 * envelope : 0;

        agent.head.rotation.y = agent.face - agent.yaw + shake + look +
          sin(time * 0.92 + i * 1.7) * 0.018;
        agent.head.rotation.x = 0.028 + own * 0.055 + nod +
          (i === 2 ? writing * 0.13 : 0) +
          sin(time * 1.45 + i) * 0.012;
        agent.head.rotation.z = (i % 2 ? -1 : 1) * 0.025 +
          (i === 1 ? reject * 0.065 : 0);

        const interval = 3.05 + i * 0.37;
        const phase = (time + 0.61 + i * 1.13) % interval;
        const blink = smooth(0, 0.065, phase) * (1 - smooth(0.065, 0.157, phase));
        agent.face = characterSpecs[i].face;
        agent.faceRig.pupils.forEach(p => {
          p.scale.y = 1 - blink * 0.94;
          p.position.y = 0.014 + 0.006 * sin(time * 1.2 + i);
        });

        agent.root.updateMatrixWorld(true);
        agent.arms.forEach((arm, armIndex) => {
          const s = arm.side;
          const wave = sin(time * 2.7 + i + s);
          let hx = s * 0.302;
          let hy = 1.387 + 0.016 * wave;
          let hz = 0.495;
          let lift = 0;

          if (i === 0 && armIndex === 1) {
            hx = 0.24;
            hy = 1.455 + own * 0.105 + wave * 0.014;
            hz = 0.505;
            lift = own * 0.65;
          } else if (i === 0) {
            hx = -0.233 + own * 0.107;
            hy = 1.417 + own * (0.166 + 0.054 * sin(t * TAU * 2));
            hz = 0.537 + own * 0.22;
            lift = own;
          } else if (i === 1 && armIndex === 0) {
            hx = -0.312 - reject * 0.105;
            hy = 1.411 + reject * (0.494 + 0.04 * sin(t * 22));
            hz = 0.51 - reject * 0.155;
            lift = reject;
          } else if (i === 1) {
            hy += verified * 0.135;
            hz += verified * 0.075;
            lift = verified * 0.55;
          } else if (i === 2 && armIndex === 0) {
            hx = -0.279;
            hy = 1.49;
            hz = 0.515;

            const rowT = clamp((t - 0.075) / 0.85, 0, 0.999);
            const row = Math.floor(rowT * 4);
            const sweep = (rowT * 4) % 1;
            const tipLocal = vectorE.set(
              -0.245 + 0.625 * (0.5 - 0.5 * cos(PI * sweep)),
              0.121 - row * 0.125 + 0.012 * sin(sweep * TAU),
              0.048
            );
            doc.localToWorld(tipLocal);
            restTip.set(-0.35, 1.47, 0.82);
            agent.root.localToWorld(restTip);
            penTip.copy(restTip).lerp(tipLocal, writing);

            // Reach diagonally across the forward-left page with the nib
            // attached to the paper and the shaft above its visible surface.
            penDirection.set(
              mix(0.22, 0.78, writing),
              mix(0.61, 0.65, writing),
              mix(-0.76, 0.055, writing)
            ).normalize();
            penHand.copy(penTip).addScaledVector(penDirection, 0.326);
            agent.root.worldToLocal(penHand);
            hx = penHand.x;
            hy = Math.max(1.342, penHand.y);
            hz = penHand.z;

            stylus.position.copy(penTip);
            stylus.quaternion.setFromUnitVectors(axisY, penDirection);
            nibGlow.material.opacity = 0.3 +
              writing * (0.60 + 0.10 * sin(t * 74));
            lift = writing * 0.92;
          } else if (i === 2) {
            hx = 0.295;
            hy += writing * 0.063;
            hz += writing * 0.081;
          } else if (i === 3 && armIndex === 0) {
            hx = -0.275 + verified * 0.095;
            hy = 1.437 + verified * (0.166 + 0.038 * sin(t * 22));
            hz = 0.49 + verified * 0.137;
            lift = verified;
          } else if (i === 3) {
            hx = 0.321;
            hy += verified * 0.106;
            hz += verified * 0.095;
            lift = verified * 0.5;
          }

          targetHand.set(hx, Math.max(1.337, hy), hz);
          solveArm(agent, arm, targetHand, lift);
        });
      });

      tablet.rotation.z = -0.13 + (b === 0 ? envelope * 0.08 : 0);
      tabletGlow.material.opacity = 0.16 +
        (b === 0 ? envelope * (0.27 + 0.07 * sin(time * 4)) : 0);

      sparkles.root.visible = writing > 0.001;
      if (sparkles.root.visible) {
        sparkles.dots.forEach(p => {
          const q = (p.phase + t * 3.3 * p.speed) % 1;
          p.obj.position.copy(penTip);
          p.obj.position.x += cos(p.angle + q * 2.4) * p.radius * q;
          p.obj.position.z += 0.035 +
            sin(p.angle + q * 2.4) * p.radius * q * 0.42;
          p.obj.position.y += 0.04 + q * (0.29 + p.radius);
          p.obj.scale.setScalar(p.size * sin(PI * q) * writing);
        });
      }
    }

    // Retain the expressive rig separately from the numeric face yaw.
    agents.forEach((agent, i) => {
      agent.faceRig = agent.face;
      agent.face = characterSpecs[i].face;
    });

    function animateDelivery(b, t, time) {
      const pass = b === 3 ? smooth(0.27, 0.48, t) *
        (1 - smooth(0.91, 1, t)) : 0;
      const badgeLife = b === 3 ? smooth(0.49, 0.72, t) *
        (1 - smooth(0.905, 1, t)) : 0;
      const impact = b === 3 ? clamp((t - 0.79) * 7.5, 0, 1) : 0;
      const bounce = impact > 0 ? sin(impact * PI * 2.3) *
        Math.exp(-impact * 3.6) * 0.048 : 0;

      bookStack.position.y = Math.max(-0.009, bounce);
      bookStack.rotation.z = bounce * 0.19;
      landingRing.visible = impact > 0 && impact < 1;
      landingRing.scale.setScalar(0.52 + 0.74 * impact);
      landingMat.opacity = sin(impact * PI) * 0.83;
      landingGlow.material.opacity = sin(impact * PI) * 0.53;

      crystal.rotation.set(time * 0.52, time * 0.89, time * 0.31);
      crystalWire.rotation.set(-time * 0.32, time * 0.62, -time * 0.27);
      crystal.position.y = crystalWire.position.y = 0.294 + 0.016 * sin(time * 2.5);
      crystal.scale.setScalar(1 + pass * 0.16);
      coreMaterial.emissiveIntensity = 0.58 +
        pass * (1.05 + 0.24 * sin(time * 7));
      sandboxGlass.opacity = 0.46 + pass * 0.08;
      sandboxGlow.material.opacity = 0.19 + pass * (0.38 + 0.08 * sin(time * 7));
      sandboxGlow.scale.setScalar(0.91 + pass * 0.48);

      badge.visible = badgeLife > 0.001;
      badge.scale.setScalar(Math.max(0.001,
        badgeLife * (1 + 0.08 * sin(PI * badgeLife))));
      badge.position.y = 0.54 + badgeLife * (0.38 + 0.038 * sin(time * 3.5));
      badge.rotation.set(-0.21, -0.09, 0.039 * sin(time * 2.5));

      confetti.root.visible = b === 3 && t > 0.2 && t < 0.97;
      if (confetti.root.visible) {
        const life = smooth(0.2, 0.36, t) * (1 - smooth(0.8, 0.97, t));
        confetti.dots.forEach(p => {
          const q = (p.phase + t * 1.61 * p.speed) % 1;
          const x = smooth(0.49, 0.817, t);
          const r = (0.37 + p.radius * 2) * (0.6 + q * 0.6);
          p.obj.position.set(
            mix(0.38, 1.52, x) + cos(p.angle + t * 1.7) * r,
            mix(1.86, 1.45, x) + sin(p.angle) * 0.36 + q * 0.75,
            mix(0.25, 0.59, x) + sin(p.angle + t * 1.7) * r * 0.53
          );
          p.obj.scale.setScalar(p.size * life * sin(PI * q));
        });
      }
    }

    poseScene = () => {
      const b = beat;
      const t = localT;
      const time = (b + t) * 4.8;
      const prev = (b + 3) % 4;
      hue.copy(hues[prev]).lerp(hues[b], smooth(0, 0.155, t));
      lightMat.color.copy(hue);
      lightMat.emissive.copy(hue);
      desiredColor.copy(hue).lerp(new THREE.Color(0xffffff), 0.29);
      lightMat2.color.copy(desiredColor);
      lightMat2.emissive.copy(desiredColor);
      lightMat.emissiveIntensity = 0.74 + 0.26 * (1 + sin(time * 3.5));
      lightMat2.emissiveIntensity = 0.67 + 0.19 * sin(time * 3.5 + 1.1);
      padGlow.material.color.copy(hue);
      padGlow.material.opacity = 0.18 + 0.055 * sin(time * 2.7);
      padRingA.scale.setScalar(1 + sin(time * 2.9) * 0.017);
      padRingB.scale.setScalar(1 + cos(time * 2.9) * 0.033);

      foliage.rotation.z = 0.017 * sin(time * 0.92);
      foliage.rotation.x = 0.012 * sin(time * 0.72 + 1);
      leafData.forEach(({ leaf, base, phase }) => {
        leaf.rotation.z = base + 0.035 * sin(time * 1.2 + phase);
      });
      beams.forEach((m, i) => {
        m.material.opacity = (i ? 0.15 : 0.225) + sin(time * 0.55 + i) * 0.018;
      });
      lampGlow.material.opacity = 0.31 + sin(time * 1.4) * 0.02;
      shelfOrb.rotation.y = time * 0.06;

      setCamera();
      animateDocuments(b, t, time);
      animateAgents(b, t, time);
      animateDelivery(b, t, time);
      scene.updateMatrixWorld(true);
    };

    // Spatial typography remains DOM-rendered and independent of canvas DPR.
    function projectPoint(v, result) {
      projected.copy(v).project(camera);
      result.x = (projected.x * 0.5 + 0.5) * width;
      result.y = (-projected.y * 0.5 + 0.5) * height;
      return result;
    }

    function overlap(a, b, gap = 0) {
      return a.x < b.x + b.w + gap && a.x + a.w + gap > b.x &&
        a.y < b.y + b.h + gap && a.y + a.h + gap > b.y;
    }

    const anchorScreen = { x: 0, y: 0 };
    const roleScreen = { x: 0, y: 0 };
    const roleSizes = agents.map(() => ({ w: 76, h: 24 }));
    const roleBoxes = [];
    const headBoxes = [];
    const bubbleBox = { x: 0, y: 0, w: 0, h: 0 };

    function updateBubbles() {
      if (bubbleMetricsDirty) {
        bubbleW = Math.ceil(bubble.offsetWidth) || 238;
        bubbleH = Math.ceil(bubble.offsetHeight) || 68;
        roleEls.forEach((el, i) => {
          roleSizes[i].w = el.offsetWidth || 76;
          roleSizes[i].h = el.offsetHeight || 24;
        });
        bubbleMetricsDirty = false;
      }

      headBoxes.length = 0;
      agents.forEach((agent, i) => {
        agent.speakerAnchor.getWorldPosition(agentHeads[i]);
        projectPoint(agentHeads[i], projHeads[i]);
        const r = mobile ? 16 : 31;
        headBoxes.push({
          x: projHeads[i].x - r,
          y: projHeads[i].y - r,
          w: r * 2,
          h: r * 2
        });
      });

      vectorA.copy(agentHeads[beat]);
      vectorA.y += 0.72;
      projectPoint(vectorA, anchorScreen);

      const safeX = mobile ? 13 : 16;
      const safeTop = mobile ? 48 : 58;
      const safeBottom = mobile ? 74 : 86;
      const xMax = Math.max(safeX, width - bubbleW - safeX);
      const yMax = Math.max(safeTop, height - bubbleH - safeBottom);
      const speaker = projHeads[beat];
      const alignment = beat === 0 ? -0.14 : beat === 3 ? 0.14 : 0;
      let bx = clamp(anchorScreen.x - bubbleW * (0.5 + alignment), safeX, xMax);
      let by = clamp(anchorScreen.y - bubbleH - (mobile ? 12 : 8), safeTop, yMax);

      // Search upward before allowing an adjacent portrait to sit under a card.
      for (let i = 0; i < headBoxes.length; i++) {
        const box = headBoxes[i];
        if (overlap({ x: bx, y: by, w: bubbleW, h: bubbleH }, box, 5)) {
          by = clamp(Math.min(by, box.y - bubbleH - 7), safeTop, yMax);
        }
      }

      bx = Math.round(bx * 2) / 2;
      by = Math.round(by * 2) / 2;
      bubble.style.transform = `translate3d(${bx}px,${by}px,0)`;
      bubbleBox.x = bx;
      bubbleBox.y = by;
      bubbleBox.w = bubbleW;
      bubbleBox.h = bubbleH;

      if (stem && stemDot && stemShadow) {
        const x0 = clamp(speaker.x, bx + 22, bx + bubbleW - 22);
        const y0 = by + bubbleH - 1;
        const x1 = clamp(speaker.x, safeX + 3, width - safeX - 3);
        const y1 = Math.max(y0 + 3, speaker.y - (mobile ? 17 : 30));
        const bend = (y1 - y0) * 0.54;
        const path = `M${x0.toFixed(2)},${y0.toFixed(2)} C${x0.toFixed(2)},${(y0 + bend).toFixed(2)} ${x1.toFixed(2)},${(y1 - bend * 0.55).toFixed(2)} ${x1.toFixed(2)},${y1.toFixed(2)}`;
        stem.setAttribute('d', path);
        stemShadow.setAttribute('d', path);
        stemDot.setAttribute('cx', x1.toFixed(2));
        stemDot.setAttribute('cy', y1.toFixed(2));
        stems.style.opacity = y1 > y0 + 4 ? '1' : '0';
      }

      roleBoxes.length = 0;
      lastBubbleState = [{
        type: 'speech',
        beat,
        tag: BEATS[beat].tag,
        text: BEATS[beat].text,
        x: bx,
        y: by,
        width: bubbleW,
        height: bubbleH,
        anchorX: anchorScreen.x,
        anchorY: anchorScreen.y
      }];

      agents.forEach((agent, i) => {
        const el = roleEls[i];

        // The speech card already identifies the active speaker.
        // Explicitly reset opacity when crossing the desktop breakpoint.
        if (i === beat || width < 760 || mobile) {
          el.style.opacity = '0';
          return;
        }

        const { w, h } = roleSizes[i];
        const head = projHeads[i];
        const left = i < 2;
        const front = i === 0 || i === 3;
        const roleMinX = 16;
        const roleMaxX = width - 16 - w;
        const roleMinY = 58;
        const roleMaxY = height - 85 - h;

        if (roleMaxX < roleMinX || roleMaxY < roleMinY) {
          el.style.opacity = '0';
          return;
        }

        // Anchor directly beside the projected portrait, never over the
        // central tabletop, tablet, documents, or hardcover book stack.
        const desiredX = left ? head.x - w - 34 : head.x + 34;
        const desiredY = head.y + (front ? 52 : -10);
        const chosen = {
          x: clamp(Math.round(desiredX), roleMinX, roleMaxX),
          y: clamp(Math.round(desiredY), roleMinY, roleMaxY),
          w,
          h
        };

        // The intended 34px offset leaves a 3px gap beside a 31px head box.
        // Keep that clearance while rejecting collisions after clamping.
        const blockedByHead = headBoxes.some((box, j) =>
          overlap(chosen, box, j === i ? 2 : 5)
        );

        if (
          overlap(chosen, bubbleBox, 7) ||
          roleBoxes.some(box => overlap(chosen, box, 6)) ||
          blockedByHead
        ) {
          el.style.opacity = '0';
          return;
        }

        roleBoxes.push(chosen);
        el.style.transform = `translate3d(${chosen.x}px,${chosen.y}px,0)`;
        el.style.opacity = '0.83';

        lastBubbleState.push({
          type: 'role',
          index: i,
          text: BEATS[i].role,
          x: chosen.x,
          y: chosen.y,
          width: w,
          height: h
        });
      });
    }

    drawScene = () => {
      poseScene();
      renderer.render(scene, camera);
      updateBubbles();

      const info = renderer.info;
      lastRendererInfo = {
        calls: info.render.calls,
        triangles: info.render.triangles,
        lines: info.render.lines,
        points: info.render.points,
        geometries: info.memory.geometries,
        textures: info.memory.textures,
        pixelRatio: renderer.getPixelRatio(),
        width: canvas.width,
        height: canvas.height,
        webgl2: renderer.capabilities.isWebGL2
      };
    };

    webglOk = true;
    stageEl.classList.remove('h3d-failed');
    if (fallback) fallback.hidden = true;

    if (reducedMotion) localT = 0.56;

    const initialRect = stageEl.getBoundingClientRect();
    inView = initialRect.bottom > 0 && initialRect.top < window.innerHeight &&
      initialRect.right > 0 && initialRect.left < window.innerWidth;

    updateChrome(false);
    resize();
    stageEl.classList.add('h3d-ready');

    // Canvas-only interaction leaves the separate navigation fully clickable.
    listen(canvas, 'pointerdown', event => {
      if (!webglOk || pointer.dragging || !event.isPrimary || event.button !== 0) return;
      pointer.dragging = true;
      pointer.id = event.pointerId;
      pointer.x = event.clientX;
      pointer.y = event.clientY;
      pointer.hoverX = 0;
      pointer.hoverY = 0;
      canvas.setPointerCapture?.(event.pointerId);
      canvas.classList.add('is-dragging');
      if (!paused) startLoop();
    });

    listen(canvas, 'pointermove', event => {
      if (!webglOk || !event.isPrimary) return;
      if (pointer.dragging && pointer.id === event.pointerId) {
        const dx = event.clientX - pointer.x;
        const dy = event.clientY - pointer.y;
        pointer.x = event.clientX;
        pointer.y = event.clientY;
        pointer.targetYaw = clamp(pointer.targetYaw - dx * 0.0052, -0.55, 0.55);
        pointer.targetPitch = clamp(pointer.targetPitch + dy * 0.0039, -0.18, 0.24);
        if (paused) {
          pointer.yaw = pointer.targetYaw;
          pointer.pitch = pointer.targetPitch;
          renderNow();
        } else startLoop();
      } else if (event.pointerType === 'mouse' && !reducedMotion && !paused) {
        const rect = canvas.getBoundingClientRect();
        pointer.hoverX = clamp(((event.clientX - rect.left) / rect.width - 0.5) * 0.105,
          -0.053, 0.053);
        pointer.hoverY = clamp(((event.clientY - rect.top) / rect.height - 0.5) * 0.054,
          -0.027, 0.027);
        startLoop();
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
      if (!paused) startLoop();
    }

    listen(canvas, 'pointerup', endDrag);
    listen(canvas, 'pointercancel', endDrag);
    listen(canvas, 'lostpointercapture', endDrag);
    listen(canvas, 'pointerleave', () => {
      if (pointer.dragging) return;
      pointer.hoverX = 0;
      pointer.hoverY = 0;
      if (!paused) startLoop();
    });

    listen(canvas, 'webglcontextlost', event => {
      event.preventDefault();
      if (destroyed) return;
      failGracefully(new Error('WebGL context lost'));
    });

    listen(canvas, 'webglcontextrestored', () => {
      if (destroyed) return;
      const previousBeat = beat;
      const previousT = localT;
      const wasPaused = paused;
      destroy();
      const next = createHero3DStudio(stageEl, options);
      if (wasPaused) next.setDebugPose(previousBeat, previousT);
      else next.setBeat(previousBeat, { localT: previousT, resume: true });
    });

    if ('IntersectionObserver' in window) {
      intersectionObserver = new IntersectionObserver(entries => {
        if (destroyed) return;
        const entry = entries[entries.length - 1];
        inView = entry.isIntersecting && entry.intersectionRatio > 0;
        if (!inView) stopLoop();
        else {
          previousTime = 0;
          renderNow();
          startLoop();
        }
      }, { threshold: [0, 0.01] });
      intersectionObserver.observe(stageEl);
    }

    if ('ResizeObserver' in window) {
      resizeObserver = new ResizeObserver(() => {
        if (!destroyed) resize();
      });
      resizeObserver.observe(stageEl);
    } else {
      listen(window, 'resize', resize, { passive: true });
    }

    listen(document, 'visibilitychange', () => {
      if (document.hidden) stopLoop();
      else {
        previousTime = 0;
        renderNow();
        startLoop();
      }
    });

    const motionChanged = event => {
      reducedMotion = event.matches;
      previousTime = 0;
      if (reducedMotion) {
        resetPointer();
        if (!debugPose) localT = 0.56;
        stopLoop();
        renderNow();
      } else startLoop();
    };

    if (motionQuery.addEventListener) {
      listen(motionQuery, 'change', motionChanged);
    } else if (motionQuery.addListener) {
      motionQuery.addListener(motionChanged);
      cleanup.push(() => motionQuery.removeListener(motionChanged));
    }

    if (document.fonts?.ready) {
      document.fonts.ready.then(() => {
        if (destroyed || !webglOk) return;
        bubbleMetricsDirty = true;
        lastDocKey = '';
        tenderSheets.forEach(sheet => sheet.painter.draw());
        renderNow();
      });
    }

    if (!reducedMotion) startLoop();
    else renderNow();

  } catch (error) {
    try {
      disposeScene();
    } catch (disposeError) {
      console.warn('Studio resource cleanup failed:', disposeError);
    }
    failGracefully(error);
  }

  return controller;
}

export default createHero3DStudio;
