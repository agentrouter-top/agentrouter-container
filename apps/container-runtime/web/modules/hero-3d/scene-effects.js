import * as THREE from '../../vendor/three.module.min.js';
import { TAU, V3, seededRandom } from './constants-math.js';

export function buildEffects(world, kit, { jadeGlow }) {
  const { basic, group, mesh, sphere, sprite } = kit;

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
    const curve = new THREE.QuadraticBezierCurve3(...points.map(p => new V3(...p)));
    const root = group(world);
    const line = mesh(
      root, new THREE.TubeGeometry(curve, 48, 0.015, 8, false),
      ribbonMat, 0, 0, 0, false
    );
    line.castShadow = line.receiveShadow = false;
    line.renderOrder = 3;

    const beads = Array.from({ length: 5 }, (_, i) => {
      const b = sphere(root, i % 2 ? beadMat : beadWhite, 0, 0, 0, 0.042, 0.042, 0.042, true);
      b.castShadow = b.receiveShadow = false;

      const glow = sprite(b, i % 2 ? 0x8a7af2 : 0xb6a4ff, 4.8, 0, 0, 0, 0.56);
      glow.material.depthWrite = false;
      glow.renderOrder = 4;
      return b;
    });
    return { root, line, curve, beads, pathIndex };
  });

  const particleRand = seededRandom(20254);
  const coralParticle = basic(0xe8634f, { blending: THREE.NormalBlending, toneMapped: false });
  const amberParticle = basic(0xf29a42, { blending: THREE.NormalBlending, toneMapped: false });
  const mintParticle = basic(0x239c8b, { blending: THREE.NormalBlending, toneMapped: false });
  const lilacParticle = basic(0x6252cc, { blending: THREE.NormalBlending, toneMapped: false });
  const pearlParticle = basic(0xe6ad37, { blending: THREE.NormalBlending, toneMapped: false });

  function particleSet(count, materials, minSize = 0.012, maxSize = 0.03) {
    const root = group(world);
    const dots = Array.from({ length: count }, (_, i) => {
      const obj = sphere(root, materials[i % materials.length], 0, 0, 0, 0.02, 0.02, 0.02, true);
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
  const sparkles = particleSet(22, [mintParticle, lilacParticle, pearlParticle], 0.024, 0.042);
  const confetti = particleSet(25, [mintParticle, pearlParticle, jadeGlow]);

  return { ribbonMat, ribbons, motes, sparkles, confetti };
}
