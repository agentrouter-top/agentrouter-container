import * as THREE from '../../vendor/three.module.min.js';
import { createBubblesOverlay } from './bubbles-overlay.js';
import { buildAgents } from './scene-agents.js';
import { createSceneAnimator } from './scene-animator.js';
import { buildArchitecture } from './scene-architecture.js';
import { buildEffects } from './scene-effects.js';
import { createSceneKit, disposeStudioScene, setupStudioLights } from './scene-kit.js';
import { buildTableAndDelivery } from './scene-table-delivery.js';
import { createStudioEnvironment } from './textures-env.js';

export function mountHero3DScene(dom) {
  const { canvas } = dom;
  const trackedTextures = new Set();
  const extraMaterials = new Set();
  const extraGeometries = new Set();

  let renderer = null;
  let scene = null;
  let camera = null;
  let envTarget = null;
  let bubblesOverlay = null;
  let animator = null;
  let tenderSheets = [];
  let lastRendererInfo = null;

  function trackTexture(tex) {
    trackedTextures.add(tex);
    return tex;
  }

  function dispose() {
    disposeStudioScene({
      scene,
      renderer,
      envTarget,
      trackedTextures,
      extraMaterials,
      extraGeometries
    });
    envTarget = null;
    renderer = null;
    scene = null;
    camera = null;
    bubblesOverlay = null;
    animator = null;
    tenderSheets = [];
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
    scene.environment = envTarget.texture;
    scene.environmentIntensity = 0.85;

    const world = new THREE.Group();
    scene.add(world);
    setupStudioLights(scene);

    const kit = createSceneKit(trackTexture, extraMaterials, extraGeometries);
    const archRefs = buildArchitecture(world, kit, trackTexture);
    const tableRefs = buildTableAndDelivery(world, kit, trackTexture);
    const agentRefs = buildAgents(world, kit, tableRefs);
    const effectRefs = buildEffects(world, kit, tableRefs);

    tenderSheets = tableRefs.tenderSheets;
    animator = createSceneAnimator({ scene, camera, archRefs, tableRefs, agentRefs, effectRefs });
    bubblesOverlay = createBubblesOverlay({ dom, camera, agents: agentRefs.agents });
  } catch (error) {
    try {
      dispose();
    } catch (disposeError) {
      console.warn('Studio resource cleanup failed:', disposeError);
    }
    throw error;
  }

  function resizeViewport({ width, height, mobile }) {
    if (!renderer || !camera) return;
    const dpr = Math.min(window.devicePixelRatio || 1, mobile ? 1.85 : 2);
    renderer.setPixelRatio(dpr);
    renderer.setSize(width, height, false);
    camera.aspect = width / height;
    camera.fov = mobile ? 39 : 31;
    camera.updateProjectionMatrix();
    bubblesOverlay?.markMetricsDirty();
  }

  function draw({ beat, localT, width, height, mobile, pointer }) {
    if (!renderer || !scene || !camera || !animator) return;
    animator.poseScene(beat, localT, { width, height, mobile, pointer });
    renderer.render(scene, camera);
    bubblesOverlay?.update({ beat, width, height, mobile });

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
  }

  function refreshFonts() {
    bubblesOverlay?.markMetricsDirty();
    animator?.invalidateDocuments();
    tenderSheets.forEach(sheet => sheet.painter.draw());
  }

  return {
    draw,
    resizeViewport,
    refreshFonts,
    markBubbleMetricsDirty: () => bubblesOverlay?.markMetricsDirty(),
    getLastBubbles: () => (bubblesOverlay ? bubblesOverlay.getLastBubbles() : []),
    getLastRendererInfo: () => lastRendererInfo,
    dispose
  };
}
