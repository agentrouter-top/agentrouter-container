import { BEATS } from './constants-math.js';

const SVG_NS = 'http://www.w3.org/2000/svg';

function el(tag, attrs = null, children = []) {
  const node = document.createElement(tag);
  if (attrs) {
    for (const [key, value] of Object.entries(attrs)) {
      if (key === 'className') node.className = value;
      else if (key === 'textContent') node.textContent = value;
      else if (key === 'hidden') node.hidden = Boolean(value);
      else node.setAttribute(key, String(value));
    }
  }
  for (const child of children) {
    node.append(typeof child === 'string' ? document.createTextNode(child) : child);
  }
  return node;
}

function svgEl(tag, attrs = null, children = []) {
  const node = document.createElementNS(SVG_NS, tag);
  if (attrs) {
    for (const [key, value] of Object.entries(attrs)) {
      node.setAttribute(key, String(value));
    }
  }
  for (const child of children) node.append(child);
  return node;
}

export function ensureStageMarkup(stage) {
  if (
    stage.querySelector('.h3d-canvas') &&
    stage.querySelector('.h3d-bubble') &&
    stage.querySelectorAll('.h3d-role-tag').length === 4 &&
    stage.querySelectorAll('.stage-step-btn').length === 4
  ) {
    return;
  }

  const canvas = el('canvas', { className: 'h3d-canvas', 'aria-hidden': 'true' });

  const pill = el('div', { className: 'h3d-studio-pill' }, [
    el('span', { className: 'h3d-live-dot' }),
    el('span', { textContent: '专属专业工作环境 · 多 Agent 实时协同' })
  ]);

  const hintIcon = svgEl(
    'svg',
    { viewBox: '0 0 20 20', fill: 'none', width: '16', height: '16' },
    [
      svgEl('path', {
        d: 'M4 6.5C1 8 1 11.5 4.5 13S14 15 17 12M4 6.5v4M4 6.5 8 7M16 5.5C13 4 9 4 7 4.5M16 5.5l-1 3M16 5.5l-3-1',
        stroke: 'currentColor',
        'stroke-width': '1.35',
        'stroke-linecap': 'round',
        'stroke-linejoin': 'round'
      })
    ]
  );

  const hint = el('div', { className: 'h3d-hint' }, [hintIcon, '拖动可旋转视角']);

  const stemsSvg = svgEl('svg', { class: 'h3d-stems' }, [
    svgEl('path', { class: 'h3d-stem-shadow' }),
    svgEl('path', { class: 'h3d-stem' }),
    svgEl('circle', { class: 'h3d-stem-dot', r: '3' })
  ]);

  const roleTags = BEATS.map((b, i) =>
    el('span', { className: 'h3d-role-tag', 'data-role': i, textContent: b.role })
  );

  const bubble = el('div', { className: 'h3d-bubble', 'data-tone': 'indigo' }, [
    el('div', { className: 'h3d-bubble-tag' }),
    el('div', { className: 'h3d-bubble-text' })
  ]);

  const bubbles = el('div', { className: 'h3d-bubbles' }, [stemsSvg, ...roleTags, bubble]);
  const overlay = el('div', { className: 'h3d-overlay', 'aria-hidden': 'true' }, [
    pill,
    hint,
    bubbles
  ]);

  const fallback = el('div', { className: 'h3d-fallback', hidden: true }, [
    el('div', { className: 'h3d-fallback-mark', textContent: '序' }),
    el('strong', { textContent: '专属标书智能交付空间' }),
    el('p', { textContent: '审标拆解、合规复检、专业修订与成稿交付，协同有序。' })
  ]);

  const stepButtons = BEATS.map((b, i) =>
    el('button', { type: 'button', className: 'stage-step-btn', 'data-stage-step': i }, [
      el('span', { className: 'h3d-step-no', textContent: `0${i + 1}` }),
      el('span', { textContent: b.label }),
      el('span', { className: 'h3d-step-bar' })
    ])
  );
  const nav = el('nav', { id: 'tw-steps', 'aria-label': '标书智能交付流程' }, stepButtons);
  const sr = el('span', { className: 'h3d-sr', 'aria-live': 'polite' });

  stage.replaceChildren(canvas, overlay, fallback, nav, sr);
}

export function queryStageElements(stageEl) {
  const stepEls = [...stageEl.querySelectorAll('.stage-step-btn')];
  return {
    canvas: stageEl.querySelector('.h3d-canvas'),
    bubble: stageEl.querySelector('.h3d-bubble'),
    bubbleTag: stageEl.querySelector('.h3d-bubble-tag'),
    bubbleText: stageEl.querySelector('.h3d-bubble-text'),
    roleEls: [...stageEl.querySelectorAll('.h3d-role-tag')],
    stepEls,
    stepBars: stepEls.map(node => node.querySelector('.h3d-step-bar')),
    stems: stageEl.querySelector('.h3d-stems'),
    stem: stageEl.querySelector('.h3d-stem'),
    stemShadow: stageEl.querySelector('.h3d-stem-shadow'),
    stemDot: stageEl.querySelector('.h3d-stem-dot'),
    fallback: stageEl.querySelector('.h3d-fallback'),
    liveRegion: stageEl.querySelector('.h3d-sr')
  };
}

export function createChromeUpdater({ stageEl, dom, options, onBubbleContentChange }) {
  let displayedBeat = -1;

  function updateChrome(beat, localT, { reducedMotion, debugPose, notify = true }) {
    if (displayedBeat !== beat) {
      displayedBeat = beat;
      const data = BEATS[beat];

      stageEl.dataset.beat = String(beat);
      stageEl.dataset.tone = data.tone;
      dom.bubble.dataset.tone = data.tone;
      dom.bubbleTag.textContent = data.tag;
      dom.bubbleText.textContent = data.text;
      onBubbleContentChange?.();

      dom.stepEls.forEach((stepEl, i) => {
        stepEl.classList.toggle('is-active', i === beat);
        if (i === beat) stepEl.setAttribute('aria-current', 'step');
        else stepEl.removeAttribute('aria-current');
      });

      if (dom.liveRegion) dom.liveRegion.textContent = `${data.tag}：${data.text}`;

      if (!reducedMotion && !debugPose && typeof dom.bubble.animate === 'function') {
        dom.bubble.getAnimations().forEach(a => a.cancel());
        dom.bubble.animate(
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

    dom.stepBars.forEach((bar, i) => {
      if (bar) {
        bar.style.transform = `scaleX(${i === beat ? localT : i < beat ? 1 : 0})`;
      }
    });
  }

  return { updateChrome };
}
