import * as THREE from '../../vendor/three.module.min.js';
import { PI, V3, roundedPath } from './constants-math.js';
import { makeBeamTexture, makeRadialTexture } from './textures-env.js';

export function createSceneKit(trackTexture, extraMaterials, extraGeometries) {
  const mat = (color, props = {}) => {
    const material = new THREE.MeshStandardMaterial({
      color,
      roughness: 0.45,
      metalness: 0.02,
      ...props
    });
    extraMaterials.add(material);
    return material;
  };

  const physical = (color, props = {}) => {
    const material = new THREE.MeshPhysicalMaterial({
      color,
      roughness: 0.3,
      ...props
    });
    extraMaterials.add(material);
    return material;
  };

  const basic = (color, props = {}) => {
    const material = new THREE.MeshBasicMaterial({
      color,
      ...props
    });
    extraMaterials.add(material);
    return material;
  };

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
  extraMaterials.add(glass);

  const glowTexture = trackTexture(makeRadialTexture('255,255,255'));
  const shadowTexture = trackTexture(makeRadialTexture('94,73,106', 0.75));
  const beamTexture = trackTexture(makeBeamTexture());
  const sharedSphere = new THREE.SphereGeometry(1, 28, 20);
  const sharedSmallSphere = new THREE.SphereGeometry(1, 16, 12);
  extraGeometries.add(sharedSphere);
  extraGeometries.add(sharedSmallSphere);

  function group(parent, x = 0, y = 0, z = 0) {
    const g = new THREE.Group();
    g.position.set(x, y, z);
    parent.add(g);
    return g;
  }

  function mesh(parent, geometry, material, x = 0, y = 0, z = 0, shadowFlag = true) {
    const m = new THREE.Mesh(geometry, material);
    m.position.set(x, y, z);
    m.castShadow = shadowFlag && !material.transparent;
    m.receiveShadow = shadowFlag;
    parent.add(m);
    return m;
  }

  function sphere(parent, material, x, y, z, sx, sy = sx, sz = sx, small = false) {
    const m = mesh(parent, small ? sharedSmallSphere : sharedSphere, material, x, y, z);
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
    return mesh(parent, plateGeometry(w, h, d, r, bevel, segments), material, x, y, z);
  }

  function slab(parent, material, w, depth, h, r, x, y, z, bevel = 0.024, segments = 4) {
    const m = plate(parent, material, w, depth, h, r, x, y, z, bevel, segments);
    m.rotation.x = -PI / 2;
    return m;
  }

  function cylinder(parent, material, rt, rb, h, x, y, z, segments = 40) {
    return mesh(parent, new THREE.CylinderGeometry(rt, rb, h, segments), material, x, y, z);
  }

  function lathe(parent, material, profile, x, y, z, segments = 48) {
    const geometry = new THREE.LatheGeometry(
      profile.map(([r, h]) => new THREE.Vector2(r, h)),
      segments
    );
    return mesh(parent, geometry, material, x, y, z);
  }

  function torus(parent, material, radius, tubeRadius, x, y, z, flat = false, segments = 64) {
    const m = mesh(parent, new THREE.TorusGeometry(radius, tubeRadius, 10, segments), material, x, y, z);
    if (flat) m.rotation.x = -PI / 2;
    return m;
  }

  function tube(parent, material, points, radius = 0.02, segments = 20) {
    const curve = new THREE.CatmullRomCurve3(points.map(p => (p.isVector3 ? p : new V3(...p))));
    return mesh(parent, new THREE.TubeGeometry(curve, segments, radius, 8, false), material);
  }

  function capsule(parent, material, radius, length, x = 0, y = 0, z = 0) {
    return mesh(
      parent,
      new THREE.CapsuleGeometry(radius, Math.max(0.001, length), 6, 16),
      material,
      x,
      y,
      z
    );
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
    return mesh(parent, new THREE.TubeGeometry(curve, 180, radius, 8, true), material);
  }

  return {
    mat,
    physical,
    basic,
    porcelain,
    plaster,
    ivory,
    lavender,
    indigo,
    bezel,
    oak,
    brass,
    champagne,
    sage,
    paper,
    skin,
    hairDark,
    eyeMat,
    catchlight,
    blush,
    glass,
    glowTexture,
    shadowTexture,
    beamTexture,
    group,
    mesh,
    sphere,
    plateGeometry,
    plate,
    slab,
    cylinder,
    lathe,
    torus,
    tube,
    capsule,
    sprite,
    shadow,
    perimeter
  };
}

export function setupStudioLights(scene) {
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
}

export function disposeStudioScene({
  scene,
  renderer,
  envTarget,
  trackedTextures,
  extraMaterials,
  extraGeometries
}) {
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
  extraMaterials.clear();
  extraGeometries.clear();

  envTarget?.dispose();
  scene?.clear();
  renderer?.dispose();
}
