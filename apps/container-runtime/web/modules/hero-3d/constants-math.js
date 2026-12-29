import * as THREE from '../../vendor/three.module.min.js';

export const TAU = Math.PI * 2;
export const PI = Math.PI;
export const V3 = THREE.Vector3;
export const WHITE_COLOR = new THREE.Color(0xffffff);
export const AXIS_Y = new V3(0, 1, 0);

export const DEFAULT_BEAT_DURATION_MS = 4800;
export const REDUCED_MOTION_LOCAL_T = 0.56;

export const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
export const mix = (a, b, t) => a + (b - a) * t;
export const smooth = (a, b, v) => {
  const t = clamp((v - a) / (b - a), 0, 1);
  return t * t * (3 - 2 * t);
};
export const sin = Math.sin;
export const cos = Math.cos;

export const BEATS = [
  {
    role: '审标拆解员',
    tag: '审标拆解员',
    text: '第 14 页评分项 4.2 缺 15 人驻场承诺',
    label: '审标拆解',
    tone: 'indigo',
    hue: 0x6c5ce7
  },
  {
    role: '合规质检',
    tag: '合规质检 · 退回重写',
    text: '第 3 章参数偏弱，与偏离表冲突，退回重写！',
    label: '退回重写',
    tone: 'reject',
    hue: 0xe06d5b
  },
  {
    role: '技术主笔',
    tag: '技术主笔 · 重写中',
    text: '收到，正在重修第 3.2 节 SLA 运维矩阵…',
    label: '并行修订',
    tone: 'writing',
    hue: 0x3d7a8a
  },
  {
    role: '交付统筹',
    tag: '交付统筹 · 复检通过',
    text: '复检 100% 通过，成稿包 v1.0 已入项目空间 ✓',
    label: '成稿交付',
    tone: 'verified',
    hue: 0x397d68
  }
];

export const CHARACTER_SPECS = [
  { x: -2.38, z: 0.92, yaw: 1.05, face: 0.72, coat: 0x322b54, hair: 0x30283d },
  { x: -1.78, z: -1.48, yaw: 0.53, face: 0.28, coat: 0x6d5bae, hair: 0x493447 },
  { x: 1.18, z: -1.56, yaw: -0.41, face: -0.24, coat: 0x3d7a8a, hair: 0x263849 },
  { x: 2.48, z: 0.72, yaw: -1.08, face: -0.77, coat: 0xf0ebe3, hair: 0x443a43 }
];

export function seededRandom(seed) {
  return () => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return seed / 4294967296;
  };
}

export function roundedPath(w, h, r, target = new THREE.Shape()) {
  r = Math.min(r, w / 2, h / 2);
  const x = -w / 2;
  const y = -h / 2;
  target.moveTo(x + r, y);
  target.lineTo(x + w - r, y);
  target.quadraticCurveTo(x + w, y, x + w, y + r);
  target.lineTo(x + w, y + h - r);
  target.quadraticCurveTo(x + w, y + h, x + w - r, y + h);
  target.lineTo(x + r, y + h);
  target.quadraticCurveTo(x, y + h, x, y + h - r);
  target.lineTo(x, y + r);
  target.quadraticCurveTo(x, y, x + r, y);
  target.closePath();
  return target;
}

export function canvasRoundRect(ctx, x, y, w, h, r) {
  r = Math.min(r, w / 2, h / 2);
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.arcTo(x + w, y, x + w, y + h, r);
  ctx.arcTo(x + w, y + h, x, y + h, r);
  ctx.arcTo(x, y + h, x, y, r);
  ctx.arcTo(x, y, x + w, y, r);
  ctx.closePath();
}

export function makeCanvas(w, h) {
  const canvas = document.createElement('canvas');
  canvas.width = w;
  canvas.height = h;
  return canvas;
}
