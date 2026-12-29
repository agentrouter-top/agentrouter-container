import * as THREE from '../../vendor/three.module.min.js';
import { TAU, makeCanvas, seededRandom } from './constants-math.js';

export function makeTexture(canvas) {
  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.anisotropy = 4;
  return tex;
}

export function makeRadialTexture(rgb, strength = 1) {
  const canvas = makeCanvas(256, 256);
  const ctx = canvas.getContext('2d');
  const grad = ctx.createRadialGradient(128, 128, 2, 128, 128, 127);
  grad.addColorStop(0, `rgba(${rgb},${strength})`);
  grad.addColorStop(0.38, `rgba(${rgb},${strength * 0.65})`);
  grad.addColorStop(0.72, `rgba(${rgb},${strength * 0.19})`);
  grad.addColorStop(1, `rgba(${rgb},0)`);
  ctx.fillStyle = grad;
  ctx.fillRect(0, 0, 256, 256);
  return makeTexture(canvas);
}

export function makeTerrazzo() {
  const canvas = makeCanvas(768, 768);
  const ctx = canvas.getContext('2d');
  const rand = seededRandom(5921);
  ctx.fillStyle = '#EFE8DF';
  ctx.fillRect(0, 0, 768, 768);

  for (let i = 0; i < 8200; i++) {
    const x = rand() * 768;
    const y = rand() * 768;
    const r = 0.35 + rand() * 2.5;
    ctx.save();
    ctx.translate(x, y);
    ctx.rotate(rand() * TAU);
    ctx.globalAlpha = 0.08 + rand() * 0.23;
    ctx.fillStyle = ['#B9A48D', '#FFFCF7', '#CEBEAE', '#D7C6B2', '#ACA2AE'][i % 5];
    ctx.beginPath();
    ctx.ellipse(0, 0, r, r * (0.3 + rand()), 0, 0, TAU);
    ctx.fill();
    ctx.restore();
  }
  return makeTexture(canvas);
}

export function makeBeamTexture() {
  const canvas = makeCanvas(128, 512);
  const ctx = canvas.getContext('2d');
  const g = ctx.createLinearGradient(0, 0, 128, 0);
  g.addColorStop(0, 'rgba(255,247,230,0)');
  g.addColorStop(0.22, 'rgba(255,247,230,.5)');
  g.addColorStop(0.5, 'rgba(255,251,236,.85)');
  g.addColorStop(0.8, 'rgba(255,247,230,.4)');
  g.addColorStop(1, 'rgba(255,247,230,0)');
  ctx.fillStyle = g;
  ctx.fillRect(0, 0, 128, 512);

  ctx.globalCompositeOperation = 'destination-in';
  const fade = ctx.createLinearGradient(0, 0, 0, 512);
  fade.addColorStop(0, 'rgba(0,0,0,0)');
  fade.addColorStop(0.22, 'rgba(0,0,0,1)');
  fade.addColorStop(0.7, 'rgba(0,0,0,.68)');
  fade.addColorStop(1, 'rgba(0,0,0,0)');
  ctx.fillStyle = fade;
  ctx.fillRect(0, 0, 128, 512);
  return makeTexture(canvas);
}

export function createStudioEnvironment(renderer) {
  const studio = new THREE.Scene();
  studio.background = new THREE.Color(0xb8b4c9);

  const geometries = [];
  const materials = [];

  function panel(color, intensity, w, h, x, y, z, tx = 0, ty = 1, tz = 0) {
    const geo = new THREE.PlaneGeometry(w, h);
    const mat = new THREE.MeshBasicMaterial({
      color: new THREE.Color(color).multiplyScalar(intensity),
      side: THREE.DoubleSide,
      toneMapped: false
    });
    const mesh = new THREE.Mesh(geo, mat);
    mesh.position.set(x, y, z);
    mesh.lookAt(tx, ty, tz);
    studio.add(mesh);
    geometries.push(geo);
    materials.push(mat);
  }

  panel(0xfff1dc, 3.1, 8.5, 7.5, -1.5, 7.5, 1.5);
  panel(0xe4dcff, 1.8, 5, 7, -6.5, 3.2, 1.1);
  panel(0xd8eeff, 2.3, 5.5, 5, 4.2, 4.1, -5.8);
  panel(0xe5c5a4, 0.68, 12, 10, 0, -3.2, 0);
  panel(0xfff9f2, 1.3, 4, 5, 2.5, 3.7, 6.5);
  panel(0xeee9ff, 0.9, 3, 7, 7, 2, 0);

  const pmrem = new THREE.PMREMGenerator(renderer);
  let target;

  try {
    target = pmrem.fromScene(studio, 0.055, 0.1, 35);
  } finally {
    pmrem.dispose();
    geometries.forEach(g => g.dispose());
    materials.forEach(m => m.dispose());
    studio.clear();
  }

  return target;
}
