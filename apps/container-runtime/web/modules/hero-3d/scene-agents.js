import * as THREE from '../../vendor/three.module.min.js';
import { CHARACTER_SPECS, PI, TAU } from './constants-math.js';

export function buildAgents(world, kit, { lightMat2, jadeGlow }) {
  const {
    mat, physical, basic, ivory, indigo, bezel, brass, champagne, sage, skin,
    hairDark, eyeMat, catchlight, blush, glass, group, mesh, sphere, plate, slab,
    cylinder, lathe, torus, tube, capsule, sprite, shadow
  } = kit;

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
    slab(chair, chairShell, 0.92, 0.84, 0.136, 0.34, 0, 0.737, -0.012, 0.042);
    sphere(chair, chairFabric, 0, 0.824, 0.015, 0.465, 0.116, 0.416);

    const back = group(chair, 0, 1.125, -0.35);
    back.rotation.x = -0.15;
    plate(back, chairShell, 0.925, 0.91, 0.135, 0.325, 0, 0, 0, 0.044, 5);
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
      sphere(chair, chairFabric, s * 0.441, 1.067, 0.02, 0.067, 0.045, 0.21);
    });
    return chair;
  }

  function makeHair(head, index, material) {
    const hair = group(head);
    const cap = mesh(
      hair,
      new THREE.SphereGeometry(0.369, 40, 26, 0, TAU, 0, 1.24),
      material, 0, 0.024, -0.018
    );
    cap.scale.set(1.04, 1.035, 1.015);
    cap.rotation.x = -0.15;

    sphere(hair, material, 0, 0.074, -0.152, 0.375, 0.309, 0.247);

    if (index === 0) {
      const sweep = sphere(hair, material, -0.055, 0.263, 0.115, 0.323, 0.136, 0.234);
      sweep.rotation.z = 0.19;
      const fringe = sphere(hair, material, -0.173, 0.198, 0.225, 0.194, 0.081, 0.113);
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
        const lock = sphere(hair, material, s * 0.305, 0.021, 0.009, 0.101, 0.254, 0.173);
        lock.rotation.z = s * 0.115;
      });
      sphere(hair, material, 0.08, 0.353, -0.14, 0.176, 0.166, 0.17);
      const band = torus(hair, brass, 0.132, 0.013, 0.08, 0.306, -0.14, true);
      band.rotation.z = 0.15;
      const fringe = sphere(hair, material, -0.116, 0.253, 0.185, 0.234, 0.098, 0.142);
      fringe.rotation.z = 0.24;
    } else if (index === 2) {
      for (let j = 0; j < 3; j++) {
        const lock = sphere(
          hair, material,
          -0.123 + j * 0.106, 0.272 + j * 0.019, 0.138 - j * 0.015,
          0.223, 0.102, 0.194
        );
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
      const lock = sphere(hair, material, 0.137, 0.243, 0.168, 0.24, 0.119, 0.154);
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
      sphere(head, blush, s * 0.213, -0.075, 0.269, 0.061, 0.026, 0.016);

      const pivot = group(eyes, s * 0.126, 0.014, 0.325);
      pivot.rotation.y = s * 0.24;
      sphere(pivot, eyeMat, 0, 0, 0.008, 0.039, 0.058, 0.028);
      sphere(pivot, catchlight, -0.01, 0.021, 0.034, 0.011, 0.012, 0.006, true);
      sphere(pivot, catchlight, 0.01, -0.014, 0.034, 0.005, 0.005, 0.004, true);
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
        const rim = torus(glasses, titanium, 0.107, 0.011, s * 0.132, 0, 0.01, false, 44);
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
    const thumb = sphere(wrist, skin, -side * 0.062, 0.031, 0.041, 0.045, 0.047, 0.054, true);
    return { shoulder, upper, elbow, forearm, cuff, wrist, hand, thumb, side };
  }

  const agents = CHARACTER_SPECS.map((spec, index) => {
    const root = group(world, spec.x, 0, spec.z);
    root.rotation.y = spec.yaw;
    shadow(root, 0, 0.023, 0, 1.36, 1.29, 0.37);
    makeChair(root);

    const coat = physical(spec.coat, {
      roughness: 0.56,
      sheen: 0.28,
      sheenColor: new THREE.Color(index === 3 ? 0xfff4dc : 0xb3adc7)
    });
    const hairMat =
      index === 0 ? hairDark : physical(spec.hair, { roughness: 0.34, clearcoat: 0.28 });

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

    const collar = torus(
      body, index === 3 ? sage : ivory,
      0.176, index === 3 ? 0.052 : 0.033, 0, 0.706, 0.012, true
    );
    collar.scale.y = 0.87;

    [-1, 1].forEach(s => {
      const lapel = sphere(
        body, index === 3 ? sage : coat,
        s * 0.095, 0.58, 0.251, 0.053, 0.147, 0.029
      );
      lapel.rotation.z = -s * 0.45;
    });

    for (let i = 0; i < 2; i++) {
      sphere(body, brass, 0, 0.384 - i * 0.15, 0.252, 0.018, 0.018, 0.012, true);
    }

    if (index === 3) {
      const scarf = sphere(body, sage, 0.119, 0.492, 0.257, 0.066, 0.191, 0.032);
      scarf.rotation.z = 0.29;
      sphere(body, brass, -0.173, 0.569, 0.238, 0.03, 0.03, 0.017, true);
    }

    // A subtle seated leg silhouette beneath the conference surface.
    [-1, 1].forEach(s => {
      const thigh = capsule(root, indigo, 0.116, 0.245, s * 0.155, 0.885, 0.214);
      thigh.rotation.x = PI / 2;
      const shin = capsule(root, indigo, 0.083, 0.37, s * 0.157, 0.524, 0.407);
      shin.rotation.x = -0.12;
      sphere(root, bezel, s * 0.157, 0.224, 0.482, 0.112, 0.089, 0.182);
    });

    const head = group(body, 0, 1.073, 0.021);
    const faceRig = makeFace(head, index);
    makeHair(head, index, hairMat);

    const arms = [-1, 1].map(s => makeArm(root, coat, s));
    const speakerAnchor = group(head, 0, 0, 0);
    const roleAnchor = group(root, 0, 1.125, -0.055);

    return {
      index,
      ...spec,
      root,
      body,
      head,
      faceRig,
      arms,
      speakerAnchor,
      roleAnchor
    };
  });

  // Tablet and stylus are attached to their respective hand rigs.
  const tablet = group(agents[0].arms[1].wrist, 0.015, 0.083, 0.042);
  tablet.rotation.set(-0.32, -0.48, -0.13);

  const tabletGlass = glass.clone();
  tabletGlass.opacity = 0.88;
  tabletGlass.color.set(0xded4ff);

  plate(tablet, bezel, 0.377, 0.492, 0.035, 0.063, 0, 0, 0, 0.011);
  plate(tablet, tabletGlass, 0.346, 0.455, 0.027, 0.048, 0, 0, 0.021, 0.009);

  const tabletInk = basic(0x8f7ce5, { toneMapped: false });
  for (let i = 0; i < 4; i++) {
    plate(
      tablet, tabletInk, [0.217, 0.258, 0.189, 0.235][i],
      0.015, 0.006, 0.006, -0.012, 0.11 - i * 0.06, 0.039, 0.002
    );
  }
  torus(tablet, lightMat2, 0.042, 0.008, 0.086, -0.14, 0.042);
  const tabletGlow = sprite(tablet, 0xb6a3ff, 0.87, 0, 0, 0.055, 0.26);

  const stylus = group(world);
  const stylusGlass = glass.clone();
  stylusGlass.opacity = 0.92;
  stylusGlass.color.set(0xd5f5ee);
  cylinder(stylus, stylusGlass, 0.028, 0.023, 0.422, 0, 0.255, 0, 20);
  cylinder(stylus, champagne, 0.03, 0.03, 0.063, 0, 0.213, 0, 20);
  cylinder(stylus, jadeGlow, 0.023, 0.004, 0.069, 0, 0.0345, 0, 20);
  sphere(stylus, ivory, 0, 0.471, 0, 0.029, 0.036, 0.029, true);
  const nibGlow = sprite(stylus, 0x7af2d2, 0.32, 0, 0.004, 0, 0.54);

  return { agents, tablet, tabletGlow, stylus, nibGlow };
}
