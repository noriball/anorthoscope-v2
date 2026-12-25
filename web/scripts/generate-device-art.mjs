// アノーソスコープの装置の線画（web/src/assets/anorthoscope.svg）を生成する。
//   node web/scripts/generate-device-art.mjs
// 立体の寸法を決めて平行投影しているので、角度や寸法を変えて描き直せる。
// 構造：回転の軸をはさんで手前に4本スリットの円盤（大きい滑車）、奥に絵の円盤（小さい滑車）。
// 大小の滑車の半径比が 4:1、奥のひもだけ交差しているので、絵は逆向きに4倍の速さで回る。
// 見やすさのため、2枚の円盤の間隔は実物より広げてある。
import { writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const YAW = (55 * Math.PI) / 180;
const PITCH = (9 * Math.PI) / 180;
const [cy, sy, cp, sp] = [Math.cos(YAW), Math.sin(YAW), Math.cos(PITCH), Math.sin(PITCH)];
const n = (v) => +v.toFixed(2);
/** 立体座標（x:右 y:下 z:手前、軸の高さが y=0）→ 画面 */
const P = (x, y, z) => [n(x * cy - z * sy), n(y * cp + (x * sy + z * cy) * sp)];
const path = (pts, close = true) => "M" + pts.map((p) => p.join(" ")).join("L") + (close ? "Z" : "");
/** z の位置にある、軸に垂直な面に描く */
const plane = (y, z, body) => {
  const [e, f] = P(0, y, z);
  return `<g transform="matrix(${n(cy)} ${n(sy * sp)} 0 ${n(cp)} ${e} ${f})">${body}</g>`;
};
const circle = (r, cls = "") => `<circle r="${n(r)}"${cls ? ` class="${cls}"` : ""}/>`;
/** 見える3面（上・手前・右）だけの箱 */
const box = (x0, x1, y0, y1, z0, z1) =>
  `<path d="${path([P(x0, y0, z1), P(x1, y0, z1), P(x1, y1, z1), P(x0, y1, z1)])}"/>` +
  `<path d="${path([P(x1, y0, z1), P(x1, y0, z0), P(x1, y1, z0), P(x1, y1, z1)])}"/>` +
  `<path d="${path([P(x0, y0, z1), P(x1, y0, z1), P(x1, y0, z0), P(x0, y0, z0)])}"/>`;
/** 上下の滑車とひも1組。ひもは溝（滑車の厚みの中央）に掛かるので、奥の縁と手前の面の間に描く */
const drive = (z, top, topBody, crossed) =>
  plane(WOOD_Y, z - 4, circle(WOOD)) +
  plane(0, z - 4, circle(top)) +
  belt(z, top, WOOD, crossed) +
  plane(WOOD_Y, z + 4, circle(WOOD) + circle(WOOD - 9, "thin")) +
  plane(0, z + 4, circle(top) + topBody);

const R = 150; // 円盤
const DISC_Z = 124;
const BIG = 36; // スリット円盤の滑車
const SMALL = BIG / 4; // 絵の円盤の滑車
const WOOD = 80;
const WOOD_Y = 285;
const BELT_Z = 18; // 手前と奥の滑車の、支柱からの距離
const ROD = 5; // 真ちゅうの支柱の太さの半分
const LID_Y = 160; // 柱の上のふたの上面

/** 半径 r1（軸）と r2（木の滑車）の円に掛けたひもの両端 [x, y]。side は下端の左右（1=右）、crossed なら交差掛け */
function beltEnds(r1, r2, crossed, side) {
  const a = Math.asin(((crossed ? 1 : -1) * r1 + r2) / WOOD_Y);
  const [nx, ny] = [side * Math.cos(a), -Math.sin(a)];
  const k = crossed ? -r1 : r1;
  return [
    [k * nx, k * ny],
    [r2 * nx, WOOD_Y + r2 * ny],
  ];
}
const cord = (z, p, q) => `<path class="thin" d="${path([P(...p, z), P(...q, z)], false)}"/>`;
const belt = (z, r1, r2, crossed) => [1, -1].map((side) => cord(z, ...beltEnds(r1, r2, crossed, side))).join("");
/** 右側のひものうち、柱の上のふたに重なる高さだけ。ふたより右＝見る側に近いので、ふたの後に重ねる */
const cordOverLid = (z, r1, crossed) => {
  const [p, q] = beltEnds(r1, WOOD, crossed, 1);
  const at = (y) => [p[0] + ((q[0] - p[0]) * (y - p[1])) / (q[1] - p[1]), y];
  return cord(z, at(100), at(210));
};

/** 支柱の下端。ふたの上面の中心に立つので、ふたの後に重ねる（上の切れ目には線を引かない） */
function rodFoot() {
  const [l, c, r] = [[-ROD, ROD], [ROD, ROD], [ROD, -ROD]];
  const at = ([x, z], y) => P(x, y, z);
  const top = 110;
  return (
    `<path style="stroke:none" d="${path([at(l, top), at(c, top), at(r, top), at(r, LID_Y), at(c, LID_Y), at(l, LID_Y)])}"/>` +
    `<path style="fill:none" d="${path([at(l, top), at(l, LID_Y), at(c, LID_Y), at(r, LID_Y), at(r, top)], false)}${path([at(c, top), at(c, LID_Y)], false)}"/>`
  );
}

/** 5枚花びらの花を、角度だけ5倍に引き伸ばした「歪んだ絵」 */
function stretchedFlower() {
  const at = 92;
  const warp = (x, y) => {
    const r = Math.hypot(x, y);
    const th = (Math.atan2(y, x) + Math.PI / 2) * 5 - Math.PI / 2;
    return [n(r * Math.cos(th)), n(r * Math.sin(th))];
  };
  const outline = (rad) => {
    const pts = [];
    for (let i = 0; i < 240; i++) {
      const t = (i / 240) * Math.PI * 2;
      const r = rad(t);
      pts.push(warp(r * Math.sin(t), -at - r * Math.cos(t)));
    }
    return `<path class="art" d="${path(pts)}"/>`;
  };
  return outline((t) => 26 + 18 * Math.abs(Math.cos(t * 2.5))) + outline(() => 13);
}

/** クランクの持ち手：軸と平行に手前へ突き出す円柱。plane() の中に描く。
 *  円柱の向きは回しても変わらないので、クランクの回転を .back で打ち消した中に置く */
function grip(r, len) {
  // 手前へ len 進むときの画面上のずれを、plane() の中の座標に直したもの
  const [u, v] = [(-len * sy) / cy, (len * sp) / (cp * cy)];
  const d = Math.hypot(u, v);
  const [nx, ny] = [(-v / d) * r, (u / d) * r];
  return (
    `<path d="M${n(nx)} ${n(ny)}L${n(u + nx)} ${n(v + ny)}L${n(u - nx)} ${n(v - ny)}L${n(-nx)} ${n(-ny)}A${r} ${r} 0 0 0 ${n(nx)} ${n(ny)}Z"/>` +
    `<circle cx="${n(u)}" cy="${n(v)}" r="${r}"/>`
  );
}

/** スリットの円盤をのぞく目（横顔の目）と、見る向きの矢印。回転の軸の延長線上に、軸の傾きに合わせて置く */
function viewer() {
  const [ax, ay] = P(0, 0, DISC_Z);
  const [bx, by] = P(0, 0, DISC_Z + 100);
  const slope = (by - ay) / (bx - ax);
  const eyeX = ax - 246;
  const tip = 246 - R * cy - 12; // 円盤の縁の少し手前まで
  return (
    `<g class="viewer" transform="translate(${n(eyeX)} ${n(ay + slope * (eyeX - ax))}) rotate(${n((Math.atan(slope) * 180) / Math.PI)})">` +
    `<g transform="scale(1.75)">` +
    `<path d="M20 -17C4 -17 -14 -9 -26 2C-14 10 2 13 15 13Q26 -2 17 -17"/>` +
    `<ellipse class="iris" cx="17.5" cy="-2" rx="3.6" ry="8.5"/>` +
    `<path class="line" d="M20 -17L30 -21M10 -16L17 -26M-1 -13.2L2 -24"/>` +
    `</g>` +
    `<path class="line arrow" d="M58 0H${n(tip)}M${n(tip - 13)} -9L${n(tip)} 0L${n(tip - 13)} 9"/>` +
    `</g>`
  );
}

const slits = [0, 90, 180, 270]
  .map((a) => `<rect class="slit" transform="rotate(${a})" x="22" y="-3" width="${R - 34}" height="6"/>`)
  .join("");

const parts = [
  // 台座
  box(-115, 115, 408, 432, -92, 92),
  box(-100, 100, 392, 408, -78, 78),
  // 絵の円盤（奥）と軸
  plane(0, -DISC_Z, circle(R) + `<g class="spin art-disc">${stretchedFlower()}</g>` + circle(5)),
  `<path d="${path([P(0, 0, -DISC_Z), P(0, 0, DISC_Z)], false)}" class="axle"/>`,
  // 柱の奥側、木の滑車、ひも
  box(-22, 22, 172, 392, -46, -34),
  drive(-BELT_Z, SMALL, "", true),
  // 真ちゅうの支柱
  box(-ROD, ROD, 0, LID_Y, -ROD, ROD),
  drive(BELT_Z, BIG, circle(BIG - 6, "thin"), false),
  `<path d="${path([P(0, 0, BELT_Z + 4), P(0, 0, DISC_Z)], false)}" class="axle"/>`,
  // 柱の手前側と上のふた、ハンドル
  box(-22, 22, 172, 392, 34, 46),
  box(-26, 26, LID_Y, 172, -50, 50),
  rodFoot(),
  cordOverLid(-BELT_Z, SMALL, true),
  cordOverLid(BELT_Z, BIG, false),
  plane(WOOD_Y, 54, `<g class="spin crank"><rect x="-6" y="-6" width="58" height="12" rx="6"/><g transform="translate(46 0)"><g class="spin crank back">${grip(8, 44)}</g></g></g>` + circle(4)),
  // スリットの円盤（手前）
  plane(0, DISC_Z, circle(R) + `<g class="spin slit-disc">${slits}</g>` + circle(7)),
  viewer(),
];

const SLIT_SEC = 5; // スリットの円盤が1回転する秒数。絵の円盤はその4倍の速さ（1.25秒）で、差がひと目でわかる速さにしてある
const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="-398 -170 600 632" role="img" aria-label="Anorthoscope">
<style>
svg{--ink:#222;--paper:#fff}
path,circle,rect,ellipse{fill:var(--paper);stroke:var(--ink);stroke-width:2;stroke-linejoin:round;stroke-linecap:round;vector-effect:non-scaling-stroke}
.thin{stroke-width:1.2;fill:none}
.axle{stroke-width:4;fill:none}
.art{stroke-width:1.6;fill:none}
.slit{stroke-width:1.4}
.line{fill:none}
.iris{fill:var(--ink)}
.arrow{stroke-width:3}
.spin{animation:turn linear infinite}
.slit-disc{animation-duration:${SLIT_SEC}s}
.art-disc{animation-duration:${SLIT_SEC / 4}s;animation-direction:reverse}
.crank{animation-duration:${n((SLIT_SEC * WOOD) / BIG)}s}
.back{animation-direction:reverse}
@keyframes turn{to{transform:rotate(360deg)}}
@media (prefers-reduced-motion:reduce){.spin{animation:none}}
</style>
${parts.join("\n")}
</svg>
`;
const out = fileURLToPath(new URL("../src/assets/anorthoscope.svg", import.meta.url));
writeFileSync(out, svg);
console.log(out, svg.length);
