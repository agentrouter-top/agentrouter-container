import { canvasRoundRect, clamp, makeCanvas } from './constants-math.js';
import { makeTexture } from './textures-env.js';

export function createDocumentPainter(type, index = 0) {
  const canvas = makeCanvas(512, 640);
  const ctx = canvas.getContext('2d');
  const texture = makeTexture(canvas);
  const font = '"PingFang SC","Microsoft YaHei","Noto Sans SC",sans-serif';

  function rect(x, y, w, h, color, radius = 0) {
    ctx.fillStyle = color;
    if (radius) {
      canvasRoundRect(ctx, x, y, w, h, radius);
      ctx.fill();
    } else {
      ctx.fillRect(x, y, w, h);
    }
  }

  function text(str, x, y, size, color, weight = 500, maxWidth = 440) {
    ctx.font = `${weight} ${size}px ${font}`;
    ctx.fillStyle = color;
    ctx.textBaseline = 'middle';
    ctx.fillText(str, x, y, maxWidth);
  }

  function draw(state = 'A', progress = 0, pulse = 0) {
    ctx.clearRect(0, 0, 512, 640);
    ctx.save();
    canvasRoundRect(ctx, 2, 2, 508, 636, 24);
    ctx.clip();

    rect(0, 0, 512, 640, '#FFFEFC');
    rect(0, 0, 512, 96, '#322B54');
    rect(0, 94, 512, 5, '#C5B8EF');

    if (type === 'source') {
      text(`招标文件 · P.${14 + index}`, 33, 50, 31, '#FFFFFF', 700);
      text('招标采购文件  /  评审标准', 34, 137, 19, '#786F90', 600);
      rect(34, 167, 130, 12, '#7161AF', 5);

      for (let i = 0; i < 8; i++) {
        rect(
          34,
          204 + i * 26,
          [431, 393, 436, 345, 415, 384, 429, 299][i],
          9,
          i % 3 === 0 ? '#B0ADC3' : '#D1CFDB',
          4
        );
      }

      rect(27, 428, 458, 78, '#FFF0D8', 17);
      rect(27, 428, 7, 78, '#DEA052', 3);
      text('评分项 4.2 · 15人驻场', 48, 468, 27, '#9E6028', 700, 413);

      rect(35, 535, 405, 9, '#D9D5E0', 4);
      rect(35, 559, 316, 9, '#D9D5E0', 4);
      text(`SOURCE  /  ${14 + index}`, 35, 607, 15, '#9189A7', 600);
    } else {
      text('第 3.2 节 · 运维保障矩阵', 27, 50, 29, '#FFFFFF', 700, 458);
      text('技术方案  /  SERVICE LEVEL AGREEMENT', 29, 130, 17, '#736A89', 600);
      rect(30, 155, 452, 2, '#E4DFEB');

      if (state === 'A') {
        for (let i = 0; i < 7; i++) {
          rect(
            33,
            183 + 27 * i,
            [424, 397, 436, 365, 422, 388, 321][i],
            10,
            i % 3 ? '#D0CCDB' : '#AFA8C1',
            5
          );
        }
        rect(25, 390, 462, 116, pulse > 0.5 ? '#FFE1D6' : '#FFECE6', 16);
        rect(25, 390, 8, 116, '#E87461', 4);
        text('原稿: 远程巡检 / 4h响应 ⚠ 偏离', 44, 431, 23, '#AD4437', 700, 429);
        text('关键响应参数与招标文件不一致', 44, 471, 19, '#B86350', 500, 420);
        rect(33, 544, 410, 9, '#DCD7E4', 4);
        rect(33, 569, 315, 9, '#DCD7E4', 4);
        text('REVIEW  /  03.2', 33, 608, 15, '#9B90A9', 600);
      } else {
        const p = state === 'C' ? 1 : progress;
        const rows = [
          ['服务模式', '本地驻场 15人'],
          ['值守时间', '7×24 小时'],
          ['响应时限', '15min 响应'],
          ['到场时限', '30min 到场']
        ];

        rect(29, 178, 454, 53, '#EEEAF8', 10);
        text('服务指标', 44, 204, 21, '#53477E', 700);
        text('承诺标准', 219, 204, 21, '#53477E', 700);

        rows.forEach((row, i) => {
          const y = 236 + i * 56;
          const q = clamp(p * 4.2 - i, 0, 1);
          rect(30, y, 452, 53, i % 2 ? '#F6F4F9' : '#FBFAFD', 4);
          text(row[0], 44, y + 26, 20, '#635D76', 500);

          if (q > 0) {
            ctx.save();
            ctx.beginPath();
            ctx.rect(211, y + 2, 260 * q, 50);
            ctx.clip();
            text(row[1], 218, y + 26, 22, '#337C76', 700, 252);
            ctx.restore();
          }
          if (q > 0 && q < 1 && state === 'B') {
            rect(213 + 245 * q, y + 11, 4, 30, '#5D55C2', 2);
            rect(209, y + 47, 259 * q, 3, '#62BAAE', 1);
          }
        });

        rect(30, 469, 452, 38, '#EDF6F4', 8);
        text(
          '本地驻场 15人 · 7×24 · 15min响应 · 30min到场',
          38,
          488,
          17,
          '#397D68',
          600,
          437
        );

        if (state === 'C') {
          ctx.save();
          ctx.translate(256, 563);
          ctx.rotate(-0.035);
          rect(-191, -35, 382, 70, '#DDF4E9', 18);
          ctx.strokeStyle = '#4B9C80';
          ctx.lineWidth = 3;
          canvasRoundRect(ctx, -191, -35, 382, 70, 18);
          ctx.stroke();
          text('复检 100% 通过 ✓', -151, 1, 30, '#267157', 800, 320);
          ctx.restore();
        } else {
          rect(31, 535, 450, 11, '#E8E4F2', 5);
          rect(31, 535, 450 * p, 11, '#6D5BAE', 5);
          text(`LIVE EDIT  /  ${Math.round(p * 100)}%`, 33, 582, 20, '#6755A9', 700);
        }
      }
    }
    ctx.restore();
    texture.needsUpdate = true;
  }

  draw();
  return { texture, draw };
}
