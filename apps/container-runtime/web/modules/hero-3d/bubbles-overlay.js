import { BEATS, V3, clamp } from './constants-math.js';

function overlap(a, b, gap = 0) {
  return (
    a.x < b.x + b.w + gap &&
    a.x + a.w + gap > b.x &&
    a.y < b.y + b.h + gap &&
    a.y + a.h + gap > b.y
  );
}

export function createBubblesOverlay({ dom, camera, agents }) {
  const { bubble, roleEls, stems, stem, stemShadow, stemDot } = dom;

  const projected = new V3();
  const vectorA = new V3();
  const agentHeads = agents.map(() => new V3());
  const projHeads = agents.map(() => ({ x: 0, y: 0 }));
  const anchorScreen = { x: 0, y: 0 };
  const roleSizes = agents.map(() => ({ w: 76, h: 24 }));
  const roleBoxes = [];
  const headBoxes = [];
  const bubbleBox = { x: 0, y: 0, w: 0, h: 0 };

  let bubbleW = 240;
  let bubbleH = 70;
  let bubbleMetricsDirty = true;
  let lastBubbleState = [];

  // Cache last DOM writes to avoid redundant layout/style churn on static frames.
  let lastBubbleTransform = '';
  let lastStemPath = '';
  let lastStemCx = '';
  let lastStemCy = '';
  let lastStemsOpacity = '';
  const lastRoleOpacity = agents.map(() => '');
  const lastRoleTransform = agents.map(() => '');

  function projectPoint(v, result, width, height) {
    projected.copy(v).project(camera);
    result.x = (projected.x * 0.5 + 0.5) * width;
    result.y = (-projected.y * 0.5 + 0.5) * height;
    return result;
  }

  function markMetricsDirty() {
    bubbleMetricsDirty = true;
    lastBubbleTransform = '';
    lastStemPath = '';
    lastStemCx = '';
    lastStemCy = '';
    lastStemsOpacity = '';
    lastRoleOpacity.fill('');
    lastRoleTransform.fill('');
  }

  function update({ beat, width, height, mobile }) {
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
      projectPoint(agentHeads[i], projHeads[i], width, height);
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
    projectPoint(vectorA, anchorScreen, width, height);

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
    const nextBubbleTransform = `translate3d(${bx}px,${by}px,0)`;
    if (nextBubbleTransform !== lastBubbleTransform) {
      bubble.style.transform = nextBubbleTransform;
      lastBubbleTransform = nextBubbleTransform;
    }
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
      const cx = x1.toFixed(2);
      const cy = y1.toFixed(2);
      const opacity = y1 > y0 + 4 ? '1' : '0';

      if (path !== lastStemPath) {
        stem.setAttribute('d', path);
        stemShadow.setAttribute('d', path);
        lastStemPath = path;
      }
      if (cx !== lastStemCx) {
        stemDot.setAttribute('cx', cx);
        lastStemCx = cx;
      }
      if (cy !== lastStemCy) {
        stemDot.setAttribute('cy', cy);
        lastStemCy = cy;
      }
      if (stems && opacity !== lastStemsOpacity) {
        stems.style.opacity = opacity;
        lastStemsOpacity = opacity;
      }
    }

    roleBoxes.length = 0;
    lastBubbleState = [
      {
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
      }
    ];

    agents.forEach((agent, i) => {
      const el = roleEls[i];

      // The speech card already identifies the active speaker.
      // Explicitly reset opacity when crossing the desktop breakpoint.
      if (i === beat || width < 760 || mobile) {
        if (lastRoleOpacity[i] !== '0') {
          el.style.opacity = '0';
          lastRoleOpacity[i] = '0';
        }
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
        if (lastRoleOpacity[i] !== '0') {
          el.style.opacity = '0';
          lastRoleOpacity[i] = '0';
        }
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

      const blockedByHead = headBoxes.some((box, j) =>
        overlap(chosen, box, j === i ? 2 : 5)
      );

      if (
        overlap(chosen, bubbleBox, 7) ||
        roleBoxes.some(box => overlap(chosen, box, 6)) ||
        blockedByHead
      ) {
        if (lastRoleOpacity[i] !== '0') {
          el.style.opacity = '0';
          lastRoleOpacity[i] = '0';
        }
        return;
      }

      roleBoxes.push(chosen);
      const nextTransform = `translate3d(${chosen.x}px,${chosen.y}px,0)`;
      if (lastRoleTransform[i] !== nextTransform) {
        el.style.transform = nextTransform;
        lastRoleTransform[i] = nextTransform;
      }
      if (lastRoleOpacity[i] !== '0.83') {
        el.style.opacity = '0.83';
        lastRoleOpacity[i] = '0.83';
      }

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

  function getLastBubbles() {
    return lastBubbleState.map(b => ({ ...b }));
  }

  return { markMetricsDirty, update, getLastBubbles };
}
