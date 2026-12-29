import * as THREE from '../../vendor/three.module.min.js';
import { PI, TAU, V3, cos, seededRandom, sin } from './constants-math.js';
import { makeTerrazzo } from './textures-env.js';

export function buildArchitecture(world, kit, trackTexture) {
  const {
    mat, physical, basic, porcelain, plaster, ivory, oak, brass, champagne, sage,
    glass, beamTexture, group, mesh, sphere, plate, slab, cylinder, lathe, torus,
    tube, sprite, shadow, perimeter
  } = kit;

  // Floating porcelain architecture.
  const architecture = group(world);
  shadow(architecture, 0.13, -0.66, 0.18, 13.2, 9.2, 0.42);
  shadow(architecture, 0, -0.49, 0, 11.1, 7.6, 0.27);

  slab(architecture, porcelain, 10.6, 7.2, 0.42, 1.15, 0, -0.21, 0, 0.115, 6);

  const trimMat = physical(0xc9c0f2, {
    roughness: 0.23,
    emissive: 0xb6a7eb,
    emissiveIntensity: 0.32
  });

  perimeter(architecture, trimMat, 10.53, 7.13, 1.11, 0.023, -0.242);
  perimeter(architecture, champagne, 10.30, 6.90, 1.02, 0.009, -0.361);

  const rugMap = trackTexture(makeTerrazzo());
  const rugMat = mat(0xffffff, { map: rugMap, roughness: 0.78, metalness: 0 });

  const rug = cylinder(architecture, rugMat, 1, 1, 0.015, 0, 0.0075, 0.1, 96);
  rug.scale.set(3.92, 1, 2.53);

  const rugEdge = torus(
    architecture, mat(0xd8c5ae, { roughness: 0.7 }),
    1, 0.004, 0, 0.018, 0.1, true, 112
  );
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
    const a = PI - (i / 40) * PI;
    archPoints.push([archX + cos(a) * archR, archSpring + sin(a) * archR, 0.11]);
  }

  archPoints.push([archX + archR, archBase, 0.11]);
  tube(wall, champagne, archPoints, 0.031, 64);

  [-0.72, 0, 0.72].forEach(dx => {
    const top = archSpring + Math.sqrt(archR * archR - dx * dx);
    const h = top - archBase;
    cylinder(wall, champagne, 0.013, 0.013, h, archX + dx, archBase + h / 2, 0.046, 12);
  });

  tube(wall, champagne, [
    [archX - archR, archSpring, 0.055],
    [archX, archSpring, 0.055],
    [archX + archR, archSpring, 0.055]
  ], 0.014, 8);

  slab(wall, ivory, 3.22, 0.36, 0.105, 0.08, archX, 0.418, 0.08, 0.028);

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
    const beam = mesh(
      architecture,
      new THREE.PlaneGeometry(i ? 0.74 : 1.13, 4.8),
      material, -1.55 + i * 1.12, 1.77, -2.32, false
    );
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
    const a = (i / 24) * TAU;
    tube(plant, porcelain, [
      [cos(a) * 0.315, 0.08, sin(a) * 0.315],
      [cos(a) * 0.344, 0.28, sin(a) * 0.344],
      [cos(a) * 0.376, 0.62, sin(a) * 0.376]
    ], 0.009, 8);
  }

  cylinder(plant, mat(0x80624e, { roughness: 0.95 }), 0.328, 0.32, 0.035, 0, 0.681, 0);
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
      const q = 0.4 + (j / (count - 1)) * 0.59;
      const la = a + (j % 2 ? 1.16 : -1.16) + plantRand() * 0.4;
      const branch = new V3(x * q, h * q, z * q);
      const end = branch.clone().add(
        new V3(cos(la) * 0.18, 0.09 + plantRand() * 0.08, sin(la) * 0.18)
      );

      tube(foliage, stemMat, [
        branch,
        branch.clone().lerp(end, 0.5).add(new V3(0, 0.035, 0)),
        end
      ], 0.007, 6);

      const leaf = sphere(
        foliage, leafMats[(i + j) % 4], end.x, end.y, end.z,
        0.091 + plantRand() * 0.035, 0.215 + plantRand() * 0.065, 0.043
      );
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
    slab(shelf, i % 2 ? oak : porcelain, 2.12, 0.83, 0.092, 0.15, 0, y, 0, 0.025);
  });

  const binderMats = [0x322b54, 0x6d5bae, 0x3d7a8a, 0xe8e1d8, 0x397d68]
    .map(c => mat(c, { roughness: 0.48 }));

  function binder(parent, x, bottom, z, w, h, material, tilt = 0) {
    const b = group(parent, x, bottom, z);
    b.rotation.z = tilt;
    plate(b, material, w, h, 0.39, Math.min(0.035, w * 0.22), 0, h / 2, 0, 0.012);
    plate(b, ivory, w * 0.56, 0.105, 0.012, 0.01, 0, h * 0.73, 0.202, 0.003);
    plate(b, brass, w * 0.58, 0.015, 0.013, 0.004, 0, h * 0.25, 0.202, 0.003);
    torus(b, champagne, Math.min(0.025, w * 0.18), 0.007, 0, h * 0.4, 0.207, false, 20);
  }

  for (let i = 0; i < 7; i++) {
    binder(
      shelf, -0.76 + i * 0.2, 0.212, 0.02, 0.168,
      0.49 + 0.055 * sin(i * 1.6), binderMats[i % 5], i === 6 ? -0.12 : 0
    );
  }

  for (let i = 0; i < 4; i++) {
    binder(
      shelf, -0.72 + i * 0.215, 0.962, 0.015, 0.18,
      0.54 - i * 0.022, binderMats[(i + 2) % 5], i === 3 ? -0.1 : 0
    );
  }

  for (let i = 0; i < 3; i++) {
    const volume = slab(
      shelf, binderMats[(i + 1) % 5],
      0.61, 0.42, 0.095, 0.035, 0.53, 1.015 + i * 0.102, 0.03, 0.014
    );
    volume.rotation.z = i * 0.035;
  }

  cylinder(shelf, champagne, 0.15, 0.2, 0.07, -0.50, 1.746, 0.02);
  sphere(shelf, brass, -0.5, 1.991, 0.02, 0.225);
  torus(shelf, ivory, 0.248, 0.024, -0.5, 2.0, 0.02).rotation.y = 0.45;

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

  return { architecture, beams, foliage, leafData, lampGlow, shelfOrb };
}
