// Thin public facade for the Storefront 3D Multi-Agent Studio diorama.
// Preserves 100% of exports (`createHero3DStudio`, default export), DOM hooks
// (`stageEl.__hero3d`, `window.__hero3d`), animations, visuals, and lifecycle guards
// (`document.visibilitychange`, `IntersectionObserver`, `prefers-reduced-motion`).

import { createHero3DController } from './hero-3d/studio-controller.js';

export function createHero3DStudio(stageEl, options = {}) {
  if (!(stageEl instanceof HTMLElement)) {
    throw new TypeError('createHero3DStudio requires a stage HTMLElement.');
  }

  if (stageEl.__hero3d && typeof stageEl.__hero3d.destroy === 'function') {
    stageEl.__hero3d.destroy();
  }

  return createHero3DController(stageEl, options, () => createHero3DStudio(stageEl, options));
}

export default createHero3DStudio;
