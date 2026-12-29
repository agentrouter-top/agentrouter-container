import * as THREE from '../../vendor/three.module.min.js';
import { createAgentsAnimator } from './animate-agents.js';
import {
  BEATS, PI, V3, WHITE_COLOR,
  clamp, cos, mix, sin, smooth
} from './constants-math.js';

export function createSceneAnimator({ scene, camera, archRefs, tableRefs, agentRefs, effectRefs }) {
  const { beams, foliage, leafData, lampGlow, shelfOrb } = archRefs;
  const {
    lightMat, lightMat2, padRingA, padRingB, padGlow,
    bookStack, landingMat, landingRing, landingGlow,
    sandboxGlass, coreMaterial, crystal, crystalWire, sandboxGlow, badge,
    tenderSheets, heroPainter, doc, paperAura,
    scanner, scannerMat, laserMat,
    halo, haloMat, haloOuterMat, haloGlow
  } = tableRefs;
  const { ribbonMat, ribbons, motes, sparkles, confetti } = effectRefs;

  const animateAgents = createAgentsAnimator({ doc, agentRefs, sparkles });

  const hue = new THREE.Color();
  const hues = BEATS.map(b => new THREE.Color(b.hue));
  const desiredColor = new THREE.Color();

  const centerPos = new V3(0, 2.065, 0.13);
  const writerPos = new V3(0.24, 1.72, -0.28);
  const landingPos = new V3(1.52, 1.559, 0.63);
  const verificationPos = new V3(0.38, 1.92, 0.25);
  const cameraTarget = new V3();

  let lastDocKey = '';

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

  function setCamera({ width, height, mobile, pointer }) {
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
    const horizontalFit =
      (mobile ? 3.65 : 4.78) / Math.max(0.1, Math.tan(halfFov) * aspect) + (mobile ? 1.15 : 1.8);
    const distance =
      Math.max(preferred, verticalFit, horizontalFit) * (1 + Math.abs(pointer.yaw) * 0.055);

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
        1.28 + rise * (0.48 + (i === 1 ? 0.09 : 0)) + 0.026 * sin(time * 2.1 + i) - close * 0.07,
        0.035 + (i === 1 ? 0.225 : 0) + side * 0.036
      );
      root.rotation.set(-0.29 + 0.018 * sin(time + i), -side * 0.185, -side * 0.18 * life);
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
      const scanLife = smooth(0.03, 0.075, t) * (1 - smooth(0.60, 0.66, t));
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

      const haloLife = smooth(0.06, 0.22, t) * (1 - smooth(0.68, 0.88, t));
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

    const activeRibbon = b === 0 ? smooth(0.03, 0.17, t) * (1 - smooth(0.8, 1, t)) : 0;
    ribbonMat.opacity = activeRibbon * 0.58;

    ribbons.forEach(({ root, curve, beads, pathIndex }) => {
      root.visible = activeRibbon > 0.001;
      if (!root.visible) return;

      beads.forEach((bead, i) => {
        const u = (t * 2.5 + i / beads.length + pathIndex * 0.135) % 1;
        curve.getPoint(u, bead.position);
        const radius = 0.042 * activeRibbon * (0.72 + 0.28 * sin(PI * u));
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
        p.obj.position.x += cos(p.angle) * spread * 1.15 - p.phase * 0.18;
        p.obj.position.y += sin(p.angle) * spread * 1.22 + 0.055 * sin(t * 12 + p.angle);
        p.obj.position.z += 0.18 + sin(p.angle + t * 4) * p.radius;
        p.obj.scale.setScalar(p.size * 1.8 * life * (1 - p.phase * 0.35));
      });
    }

    return sourceLife;
  }

  function animateDelivery(b, t, time) {
    const pass = b === 3 ? smooth(0.27, 0.48, t) * (1 - smooth(0.91, 1, t)) : 0;
    const badgeLife = b === 3 ? smooth(0.49, 0.72, t) * (1 - smooth(0.905, 1, t)) : 0;
    const impact = b === 3 ? clamp((t - 0.79) * 7.5, 0, 1) : 0;
    const bounce = impact > 0 ? sin(impact * PI * 2.3) * Math.exp(-impact * 3.6) * 0.048 : 0;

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
    coreMaterial.emissiveIntensity = 0.58 + pass * (1.05 + 0.24 * sin(time * 7));
    sandboxGlass.opacity = 0.46 + pass * 0.08;
    sandboxGlow.material.opacity = 0.19 + pass * (0.38 + 0.08 * sin(time * 7));
    sandboxGlow.scale.setScalar(0.91 + pass * 0.48);

    badge.visible = badgeLife > 0.001;
    badge.scale.setScalar(Math.max(0.001, badgeLife * (1 + 0.08 * sin(PI * badgeLife))));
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

  function poseScene(beat, localT, view) {
    const b = beat;
    const t = localT;
    const time = (b + t) * 4.8;
    const prev = (b + 3) % 4;
    hue.copy(hues[prev]).lerp(hues[b], smooth(0, 0.155, t));
    lightMat.color.copy(hue);
    lightMat.emissive.copy(hue);
    desiredColor.copy(hue).lerp(WHITE_COLOR, 0.29);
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

    setCamera(view);
    animateDocuments(b, t, time);
    animateAgents(b, t, time);
    animateDelivery(b, t, time);
    scene.updateMatrixWorld(true);
  }

  function invalidateDocuments() {
    lastDocKey = '';
  }

  return { poseScene, invalidateDocuments };
}
