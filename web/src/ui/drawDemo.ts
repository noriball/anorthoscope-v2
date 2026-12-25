// 解説の5画面目：右の円に顔を描くと、左に歪んだ絵が同時にできていく実演。
// 作画エディタと同じ対応（右は 1/K のくり返し、左はその1つを角度方向に K 倍）で描く。
const K = 5;
const DRAW_SEC = 6;
const HOLD_SEC = 3;
const PAPER = "#fbf8f0";

interface Dot {
  /** 中心からの距離と、真上から時計回りの角度（円の半径を1とする） */
  r: number;
  a: number;
  color: string;
}

/** 顔を描く筆の跡。実際に描く順番に並んだ点 */
const DOTS: Dot[] = (() => {
  const dots: Dot[] = [];
  const stroke = (color: string, n: number, at: (u: number) => [number, number]) => {
    for (let i = 0; i <= n; i++) {
      const [x, y] = at(i / n);
      dots.push({ r: Math.hypot(x, y), a: Math.atan2(x, -y), color });
    }
  };
  const cy = -0.64;
  const arc = (r: number, from: number, to: number) => (u: number): [number, number] => {
    const th = from + (to - from) * u;
    return [r * Math.cos(th), cy + r * Math.sin(th)];
  };
  stroke("#ef7d22", 220, arc(0.25, -Math.PI / 2, Math.PI * 1.5));
  stroke("#2b2b33", 24, (u) => [-0.09, cy - 0.1 + 0.08 * u]);
  stroke("#2b2b33", 24, (u) => [0.09, cy - 0.1 + 0.08 * u]);
  stroke("#d63a5a", 100, arc(0.14, Math.PI * 0.9, Math.PI * 0.1));
  return dots;
})();

/** 円の土台を塗り、原点を中心に・半径を1にした状態で body を描く */
function onDisc(canvas: HTMLCanvasElement, bg: string, body: (ctx: CanvasRenderingContext2D) => void): void {
  const ctx = canvas.getContext("2d")!;
  const R = canvas.width / 2;
  ctx.save();
  // エンジンと共用の Canvas は不透明なので、円の外も塗る
  ctx.fillStyle = bg;
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  ctx.translate(R, R);
  ctx.scale(R, R);
  ctx.beginPath();
  ctx.arc(0, 0, 1, 0, Math.PI * 2);
  ctx.fillStyle = PAPER;
  ctx.fill();
  body(ctx);
  ctx.restore();
}

/** 筆の点を1つ打つ。stretch は角度方向の引き伸ばし（左の絵は筆の太さも伸びる） */
function dab(ctx: CanvasRenderingContext2D, d: Dot, angle: number, stretch: number): void {
  const w = 0.016;
  ctx.save();
  ctx.rotate(angle);
  ctx.fillStyle = d.color;
  ctx.beginPath();
  ctx.ellipse(0, -d.r, w * stretch, w, 0, 0, Math.PI * 2);
  ctx.fill();
  ctx.restore();
}

function pencil(ctx: CanvasRenderingContext2D, x: number, y: number): void {
  ctx.save();
  ctx.translate(x, y);
  ctx.rotate(Math.PI / 5);
  ctx.lineWidth = 0.012;
  ctx.lineJoin = "round";
  ctx.strokeStyle = "#2b2b33";
  const part = (color: string, pts: number[][]) => {
    ctx.beginPath();
    pts.forEach(([px, py]) => ctx.lineTo(px, py));
    ctx.closePath();
    ctx.fillStyle = color;
    ctx.fill();
    ctx.stroke();
  };
  part("#fff", [[0, 0], [-0.04, -0.1], [0.04, -0.1]]);
  part("#ffd23c", [[-0.04, -0.1], [0.04, -0.1], [0.04, -0.36], [-0.04, -0.36]]);
  part("#2b2b33", [[0, 0], [-0.014, -0.035], [0.014, -0.035]]);
  ctx.restore();
}

/** @param time 始めてからの秒数。描き終わって少したつと最初に戻る
 *  @param still 動かさず、描き終わった状態だけを見せる */
export function drawDemo(
  left: HTMLCanvasElement,
  right: HTMLCanvasElement,
  bg: string,
  time: number,
  still: boolean,
): void {
  const progress = still ? 1 : Math.min(1, (time % (DRAW_SEC + HOLD_SEC)) / DRAW_SEC);
  const dots = DOTS.slice(0, Math.ceil(progress * DOTS.length));

  onDisc(left, bg, (ctx) => {
    for (const d of dots) dab(ctx, d, d.a * K, K);
  });
  onDisc(right, bg, (ctx) => {
    ctx.strokeStyle = "#c9c6bd";
    ctx.lineWidth = 0.008;
    for (let i = 0; i < K; i++) {
      const th = ((i + 0.5) * Math.PI * 2) / K;
      ctx.beginPath();
      ctx.moveTo(0, 0);
      ctx.lineTo(Math.sin(th), -Math.cos(th));
      ctx.stroke();
    }
    for (const d of dots) for (let i = 0; i < K; i++) dab(ctx, d, d.a + (i * Math.PI * 2) / K, 1);
    const tip = dots[dots.length - 1];
    if (tip && progress < 1) pencil(ctx, tip.r * Math.sin(tip.a), -tip.r * Math.cos(tip.a));
  });
}
