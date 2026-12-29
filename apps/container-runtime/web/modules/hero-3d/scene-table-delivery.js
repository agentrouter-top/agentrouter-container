import * as THREE from '../../vendor/three.module.min.js';
import { PI, TAU, cos, sin } from './constants-math.js';
import { createDocumentPainter } from './document-painter.js';

export function buildTableAndDelivery(world, kit, trackTexture) {
  const {
    mat, physical, basic, porcelain, indigo, bezel, brass, champagne, sage, paper,
    glass, group, mesh, sphere, plate, slab, cylinder, lathe, torus, tube, sprite,
    shadow, perimeter
  } = kit;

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

  slab(table, bezel, 4.72, 2.67, 0.075, 1.11, 0, 1.102, 0, 0.025);
  const tabletop = slab(table, glass, 4.7, 2.65, 0.11, 1.1, 0, 1.16, 0, 0.032, 6);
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
    const a = (TAU * i) / 12;
    const tick = sphere(
      pad, champagne, cos(a) * 0.677, 0.032, sin(a) * 0.677,
      0.014, 0.009, 0.014, true
    );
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
    slab(b, paper, w - 0.054, d - 0.041, 0.061, 0.018, 0.012, 0.052, 0, 0.006);
    slab(b, material, w, d, 0.021, 0.041, 0, 0.093, 0, 0.007);

    const spine = cylinder(b, material, 0.052, 0.052, d - 0.03, -w / 2 + 0.034, 0.052, 0, 24);
    spine.rotation.x = PI / 2;

    slab(b, index === 2 ? brass : champagne, 0.46, 0.025, 0.006, 0.009, 0.025, 0.107, -0.086, 0.002);
    slab(b, index === 2 ? bezel : brass, 0.26, 0.014, 0.006, 0.006, 0.025, 0.107, -0.012, 0.002);

    for (let k = 0; k < 2; k++) {
      const stripe = cylinder(
        b, brass, 0.054, 0.054, 0.019,
        -w / 2 + 0.034, 0.052, (k ? 1 : -1) * d * 0.29, 20
      );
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
  const landingRing = torus(delivery, landingMat, 0.55, 0.023, 0, 0.335, 0, true);
  const landingGlow = sprite(delivery, 0xffedd6, 1.55, 0, 0.35, 0, 0);

  // Delivery sandbox with a luminous faceted inner crystal.
  const sandbox = group(world, 1.88, 1.22, -0.15);
  sandbox.scale.setScalar(1.24);

  const sandboxGlass = glass.clone();
  sandboxGlass.opacity = 0.48;
  sandboxGlass.color.set(0xdcf1ed);

  slab(sandbox, bezel, 0.51, 0.51, 0.056, 0.088, 0, 0.03, 0, 0.015);

  const shell = plate(sandbox, sandboxGlass, 0.49, 0.49, 0.49, 0.105, 0, 0.295, 0, 0.065, 6);
  shell.renderOrder = 4;

  const coreMaterial = physical(0x3ea686, {
    emissive: 0x288265,
    emissiveIntensity: 0.65,
    metalness: 0.15,
    roughness: 0.21,
    clearcoat: 0.6
  });

  const crystal = mesh(sandbox, new THREE.OctahedronGeometry(0.155), coreMaterial, 0, 0.29, 0);

  const crystalWire = mesh(
    sandbox,
    new THREE.IcosahedronGeometry(0.185, 0),
    basic(0x2d8e71, {
      wireframe: true,
      transparent: true,
      opacity: 0.96,
      blending: THREE.NormalBlending,
      toneMapped: false
    }),
    0, 0.29, 0, false
  );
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
    const backing = plate(root, borderMat, w, h, 0.042, 0.066, 0, 0, 0, 0.013, 5);
    backing.castShadow = false;

    const faceMat = basic(0xffffff, {
      map: trackTexture(painter.texture),
      transparent: true,
      alphaTest: 0.06,
      toneMapped: false,
      depthWrite: true
    });

    const face = mesh(root, new THREE.PlaneGeometry(w - 0.024, h - 0.024), faceMat, 0, 0, 0.023, false);
    face.renderOrder = 5;
    return { root, face, backing, painter };
  }

  const tenderSheets = Array.from({ length: 3 }, (_, i) => {
    const order = [1, 0, 2][i];
    return documentCard(world, createDocumentPainter('source', order), 0.93, 1.1625);
  });

  const heroPainter = createDocumentPainter('hero');
  const documentPlate = documentCard(world, heroPainter, 1.17, 1.4625);
  const doc = documentPlate.root;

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
  const scannerPlane = mesh(scanner, new THREE.PlaneGeometry(1.36, 0.38), scannerMat, 0, 0.10, 0, false);
  scannerPlane.renderOrder = 7;

  const laserMat = basic(0xe04f3e, {
    transparent: true,
    opacity: 0.98,
    depthWrite: false,
    blending: THREE.NormalBlending,
    toneMapped: false
  });
  const laser = plate(scanner, laserMat, 1.36, 0.036, 0.012, 0.015, 0, -0.075, 0.007, 0.003);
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
    const a = (TAU * i) / 12;
    const dot = sphere(
      halo, haloOuterMat, cos(a) * 1.025, sin(a) * 1.025, 0,
      i % 3 ? 0.022 : 0.035, undefined, undefined, true
    );
    dot.castShadow = dot.receiveShadow = false;
    dot.renderOrder = 6;
  }

  return {
    lightMat, lightMat2, padRingA, padRingB, padGlow,
    bookStack, landingMat, landingRing, landingGlow,
    sandboxGlass, coreMaterial, crystal, crystalWire, sandboxGlow, badge, jadeGlow,
    tenderSheets, heroPainter, doc, paperAura,
    scanner, scannerMat, laserMat,
    halo, haloMat, haloOuterMat, haloGlow
  };
}
