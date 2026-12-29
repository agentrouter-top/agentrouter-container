import {
  AXIS_Y, CHARACTER_SPECS, PI, TAU, V3,
  clamp, cos, mix, sin, smooth
} from './constants-math.js';

export function createAgentsAnimator({ doc, agentRefs, sparkles }) {
  const { agents, tablet, tabletGlow, stylus, nibGlow } = agentRefs;

  const vectorA = new V3();
  const vectorB = new V3();
  const vectorC = new V3();
  const vectorD = new V3();
  const vectorE = new V3();
  const penTip = new V3();
  const penHand = new V3();
  const penDirection = new V3();
  const targetHand = new V3();
  const restTip = new V3();

  function positionSegment(obj, from, to, nominalLength) {
    vectorA.subVectors(to, from);
    const len = Math.max(0.001, vectorA.length());
    obj.position.copy(from).lerp(to, 0.5);
    obj.quaternion.setFromUnitVectors(AXIS_Y, vectorA.multiplyScalar(1 / len));
    obj.scale.y = len / nominalLength;
  }

  // Shoulder, elbow and wrist are independent pivots. The elbow bends
  // outward while the wrist follows a smooth, table-safe target.
  function solveArm(agent, arm, handTarget, lift = 0) {
    const s = arm.side;
    const start = vectorB
      .set(s * 0.30, 0.577, 0.012)
      .applyQuaternion(agent.body.quaternion)
      .add(agent.body.position);
    const end = handTarget;
    const middle = vectorC.copy(start).lerp(end, 0.48);
    middle.x += s * (0.105 + lift * 0.025);
    middle.z += 0.055;
    middle.y = Math.max(1.325, middle.y - 0.096 + lift * 0.085);

    arm.shoulder.position.copy(start);
    arm.elbow.position.copy(middle).sub(start);
    arm.wrist.position.copy(end).sub(middle);

    vectorD.set(0, 0, 0);
    positionSegment(arm.upper, vectorD, arm.elbow.position, 0.399);
    positionSegment(arm.forearm, vectorD, arm.wrist.position, 0.354);

    arm.cuff.position.copy(arm.wrist.position).multiplyScalar(0.78);
    arm.cuff.quaternion.copy(arm.forearm.quaternion);
    arm.hand.scale.y = 0.095 + 0.013 * lift;
  }

  return function animateAgents(b, t, time) {
    const envelope = smooth(0, 0.15, t) * (1 - smooth(0.81, 1, t));
    const reject = b === 1 ? smooth(0.015, 0.14, t) * (1 - smooth(0.53, 0.835, t)) : 0;
    const writing = b === 2 ? smooth(0.01, 0.16, t) * (1 - smooth(0.85, 1, t)) : 0;
    const verified = b === 3 ? smooth(0.1, 0.32, t) * (1 - smooth(0.83, 1, t)) : 0;

    agents.forEach((agent, i) => {
      const own = i === b ? envelope : 0;
      const attentive = (b === 2 && i < 2) || (b === 0 && i !== 0);
      const breath = sin(time * 1.88 + i * 1.31);
      const lean =
        0.035 + 0.082 * own + (attentive ? 0.058 * envelope : 0) + (i === 1 ? reject * 0.07 : 0);

      agent.body.rotation.x = lean + breath * 0.008;
      agent.body.rotation.z = sin(time * 1.14 + i) * 0.009;
      agent.body.position.y = 0.865 + breath * 0.009;
      agent.body.position.z = 0.015 + lean * 0.3;

      const shake = i === 1 ? reject * sin(t * 32) * 0.24 : 0;
      const nod =
        b === 3 && (i === 1 || i === 3)
          ? verified * (0.095 + 0.115 * sin(t * 26 + i * 0.3))
          : 0;
      const look = b === 0 && i !== 0 ? -0.13 * envelope : b === 2 && i < 2 ? 0.11 * envelope : 0;

      agent.head.rotation.y =
        agent.face - agent.yaw + shake + look + sin(time * 0.92 + i * 1.7) * 0.018;
      agent.head.rotation.x =
        0.028 + own * 0.055 + nod + (i === 2 ? writing * 0.13 : 0) + sin(time * 1.45 + i) * 0.012;
      agent.head.rotation.z = (i % 2 ? -1 : 1) * 0.025 + (i === 1 ? reject * 0.065 : 0);

      const interval = 3.05 + i * 0.37;
      const phase = (time + 0.61 + i * 1.13) % interval;
      const blink = smooth(0, 0.065, phase) * (1 - smooth(0.065, 0.157, phase));
      agent.face = CHARACTER_SPECS[i].face;
      agent.faceRig.pupils.forEach(p => {
        p.scale.y = 1 - blink * 0.94;
        p.position.y = 0.014 + 0.006 * sin(time * 1.2 + i);
      });

      agent.root.updateMatrixWorld(true);
      agent.arms.forEach((arm, armIndex) => {
        const s = arm.side;
        const wave = sin(time * 2.7 + i + s);
        let hx = s * 0.302;
        let hy = 1.387 + 0.016 * wave;
        let hz = 0.495;
        let lift = 0;

        if (i === 0 && armIndex === 1) {
          hx = 0.24;
          hy = 1.455 + own * 0.105 + wave * 0.014;
          hz = 0.505;
          lift = own * 0.65;
        } else if (i === 0) {
          hx = -0.233 + own * 0.107;
          hy = 1.417 + own * (0.166 + 0.054 * sin(t * TAU * 2));
          hz = 0.537 + own * 0.22;
          lift = own;
        } else if (i === 1 && armIndex === 0) {
          hx = -0.312 - reject * 0.105;
          hy = 1.411 + reject * (0.494 + 0.04 * sin(t * 22));
          hz = 0.51 - reject * 0.155;
          lift = reject;
        } else if (i === 1) {
          hy += verified * 0.135;
          hz += verified * 0.075;
          lift = verified * 0.55;
        } else if (i === 2 && armIndex === 0) {
          hx = -0.279;
          hy = 1.49;
          hz = 0.515;

          const rowT = clamp((t - 0.075) / 0.85, 0, 0.999);
          const row = Math.floor(rowT * 4);
          const sweep = (rowT * 4) % 1;
          const tipLocal = vectorE.set(
            -0.245 + 0.625 * (0.5 - 0.5 * cos(PI * sweep)),
            0.121 - row * 0.125 + 0.012 * sin(sweep * TAU),
            0.048
          );
          doc.localToWorld(tipLocal);
          restTip.set(-0.35, 1.47, 0.82);
          agent.root.localToWorld(restTip);
          penTip.copy(restTip).lerp(tipLocal, writing);

          // Reach diagonally across the forward-left page with the nib
          // attached to the paper and the shaft above its visible surface.
          penDirection
            .set(mix(0.22, 0.78, writing), mix(0.61, 0.65, writing), mix(-0.76, 0.055, writing))
            .normalize();
          penHand.copy(penTip).addScaledVector(penDirection, 0.326);
          agent.root.worldToLocal(penHand);
          hx = penHand.x;
          hy = Math.max(1.342, penHand.y);
          hz = penHand.z;

          stylus.position.copy(penTip);
          stylus.quaternion.setFromUnitVectors(AXIS_Y, penDirection);
          nibGlow.material.opacity = 0.3 + writing * (0.60 + 0.10 * sin(t * 74));
          lift = writing * 0.92;
        } else if (i === 2) {
          hx = 0.295;
          hy += writing * 0.063;
          hz += writing * 0.081;
        } else if (i === 3 && armIndex === 0) {
          hx = -0.275 + verified * 0.095;
          hy = 1.437 + verified * (0.166 + 0.038 * sin(t * 22));
          hz = 0.49 + verified * 0.137;
          lift = verified;
        } else if (i === 3) {
          hx = 0.321;
          hy += verified * 0.106;
          hz += verified * 0.095;
          lift = verified * 0.5;
        }

        targetHand.set(hx, Math.max(1.337, hy), hz);
        solveArm(agent, arm, targetHand, lift);
      });
    });

    tablet.rotation.z = -0.13 + (b === 0 ? envelope * 0.08 : 0);
    tabletGlow.material.opacity =
      0.16 + (b === 0 ? envelope * (0.27 + 0.07 * sin(time * 4)) : 0);

    sparkles.root.visible = writing > 0.001;
    if (sparkles.root.visible) {
      sparkles.dots.forEach(p => {
        const q = (p.phase + t * 3.3 * p.speed) % 1;
        p.obj.position.copy(penTip);
        p.obj.position.x += cos(p.angle + q * 2.4) * p.radius * q;
        p.obj.position.z += 0.035 + sin(p.angle + q * 2.4) * p.radius * q * 0.42;
        p.obj.position.y += 0.04 + q * (0.29 + p.radius);
        p.obj.scale.setScalar(p.size * sin(PI * q) * writing);
      });
    }
  };
}
