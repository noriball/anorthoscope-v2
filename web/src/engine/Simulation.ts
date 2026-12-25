import {
  BASE_OMEGA,
  FADE_MAX,
  FADE_MIN,
  STAGE_MAX_HEIGHT,
  TRIM_HEIGHT,
  TRIM_OFFSET,
  ZOOM_MAX,
  ZOOM_MIN,
  type Params,
} from "../config";
import type { Picture } from "../images";

/** 表示モード：両方 / 左のみフォーカス / 右のみフォーカス */
export type FocusMode = "both" | "left" | "right";

const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));

/**
 * アノルソスコープの描画エンジン。
 *
 * 設計上の要点（クラッシュ対策）:
 *  - 内部解像度をステージ高さ STAGE_MAX_HEIGHT で頭打ちにし、表示は CSS で拡大。
 *    プロジェクタの物理解像度に依存せず負荷が一定。
 *  - オフスクリーン Canvas を使い回す。毎フレームの getImageData / 新規確保を行わず、
 *    ストリップ抽出は drawImage のソース矩形クロップ（GPU 支援・無確保）で行う。
 *  - requestAnimationFrame の delta-time で角度を進め、フレームレート非依存。
 *
 * フォーカスモード：どちらかの円をクリックすると、その円だけをステージ全体に
 * 表示する（`setFocus`）。フォーカス中はその円のバッファをステージ全体解像度
 * （stageW x stageH）で再構築し、ドラッグでパン・ボタンでズームができる。
 * 非表示側のパネルは描画自体をスキップする（stampRightPanelOnce は this.left に
 * 依存しないため、focus='right' のとき drawLeftPanel を丸ごと省略できる）。
 */
export class Simulation {
  private readonly view: HTMLCanvasElement;
  private readonly vctx: CanvasRenderingContext2D;

  // オフスクリーンバッファ（使い回し）
  private readonly left = document.createElement("canvas");
  private readonly right = document.createElement("canvas");
  private readonly sample = document.createElement("canvas");
  private readonly plate = document.createElement("canvas"); // スリット板（黒円盤＋透明窓）
  private lctx!: CanvasRenderingContext2D;
  private rctx!: CanvasRenderingContext2D;
  private sctx!: CanvasRenderingContext2D;
  private platectx!: CanvasRenderingContext2D;

  // カスタムスリット形状（手描き、1/n のピザ型で定義。null なら既定の直線スリット）
  // 元画像は PAINT_SIZE 系の正方形キャンバスで、頂点（中心）がキャンバス中心、
  // +X 方向（角度0）へ向かって半径いっぱいに伸びる扇形として描かれている。
  private slitMaskSrc: HTMLImageElement | null = null;
  private readonly maskScaled = document.createElement("canvas"); // plateR に合わせて頂点中心でスケール済み（一辺 2*plateR の正方形）
  private maskScaledCtx!: CanvasRenderingContext2D;
  private maskScaledForPlateR = -1; // キャッシュ済み plateR（変われば再構築）
  private readonly maskScratch = document.createElement("canvas"); // stampRightPanelOnce の作業用
  private maskScratchCtx!: CanvasRenderingContext2D;
  private readonly maskTint = document.createElement("canvas"); // 赤ガイド表示用（形状を赤く着色）
  private maskTintCtx!: CanvasRenderingContext2D;

  // 内部解像度
  private stageW = 0;
  private stageH = 0;

  private picture: Picture | null = null;
  private showImage = true; // 絵を隠して（false）スリットの動きだけ見せられる
  private scale = 1; // 画像表示スケール
  private trimWidth = 0; // スリット長
  private sampleSize = 0; // sample バッファ一辺
  // 2 円の間に中央スペースを空けるための、各バッファ内での円盤中心 X/Y
  // （フォーカス中は該当パネルのみ stageW/2, stageH/2 に設定される）
  private leftCx = 0;
  private leftCy = 0;
  private rightCx = 0;
  private rightCy = 0;
  private plateR = 0; // スリット板の半径（回転画像を覆う）

  // 個別に閉じたスリット（ビットマスク）と、クリック判定用に縮小したマスクの不透明度
  private slitOffMask = 0;
  private paused = false;
  private static readonly HIT_SIZE = 256;
  private maskHitAlpha: Uint8ClampedArray | null = null;

  // 右パネルの軌跡を描き直す（rebuildRightPanel）ための記録
  private playedTime = 0; // バッファをクリアしてからの再生秒数（これより前の軌跡は無い）
  private frameDt = 1 / 60; // 再生中の1フレームの秒数。フェードはフレーム単位なので換算に使う
  private manualImageAngle = 0; // 停止後に手で回した角度（右の軌跡には含まれない）

  // 縦横モード
  private stackAxis: "horizontal" | "vertical" = "horizontal";

  // スリット板の表示/非表示クロスフェード（0=非表示, 1=表示）
  private slitPlateOpacity = 0;
  private static readonly SLIT_PLATE_FADE_SEC = 0.3;

  // 高速回転時、1フレームの回転角が大きすぎると軌跡（右パネル）に隙間＝縞が
  // 出るため、蓄積のスタンプだけ細かく分割して複数回行う（フェードは1回のみ）。
  private static readonly MAX_ANGLE_STEP = 0.025; // rad。この角度以下に刻む
  private static readonly MAX_SUBSTEPS = 24; // 上限（極端な設定でも重くなりすぎないように）

  // 一時停止中フェードの残り係数（1→0で bgColor に到達）。フェード合成は8bit丸め
  // 誤差により厳密には収束しきらないため、十分小さくなったら塗り潰して完了させる。
  // 消える速さは fadeAlpha の強さを反映しつつ、最大でも PAUSED_FADE_SECONDS_MAX 秒で
  // 完了するようにする（fadeAlpha は最大でも0.01と非常に遅いため、そのまま使うと
  // いつまでも・一周分近く待たされてしまう）。フェードが強い設定ほど短時間で消える。
  private pausedFadeFactor = 1;
  private static readonly PAUSED_FADE_DONE = 0.004; // 約 1/255。これ未満なら塗り潰す
  private static readonly PAUSED_FADE_SECONDS_MAX = 10.0; // フェードが最弱(0に近い)ときの所要時間
  private static readonly PAUSED_FADE_SECONDS_MIN = 2.0; // フェードが最強(FADE_MAX)のときの所要時間

  // 蓄積される回転角
  private imageAngle = 0;
  private slitAngle = 0;

  // フォーカスモード・パン・ズーム
  private focus: FocusMode = "both";
  private panX = 0;
  private panY = 0;
  private zoomScale = 1;

  constructor(view: HTMLCanvasElement) {
    this.view = view;
    this.vctx = must(view.getContext("2d", { alpha: false }));
    this.lctx = must(this.left.getContext("2d", { alpha: false }));
    this.rctx = must(this.right.getContext("2d", { alpha: false }));
    this.sctx = must(this.sample.getContext("2d", { alpha: true }));
    this.platectx = must(this.plate.getContext("2d", { alpha: true }));
    this.maskScaledCtx = must(this.maskScaled.getContext("2d", { alpha: true }));
    this.maskScratchCtx = must(this.maskScratch.getContext("2d", { alpha: true }));
    this.maskTintCtx = must(this.maskTint.getContext("2d", { alpha: true }));
  }

  /** カスタムスリット形状を設定する（null で既定の直線スリットに戻す）。
   *  スリットが変わると右パネルに溜まった軌跡は古い形状のものになるため、
   *  適用時にバッファをクリアして再構成をやり直す。 */
  setSlitMask(dataURL: string | null): void {
    if (!dataURL) {
      this.slitMaskSrc = null;
      this.maskScaledForPlateR = -1;
      if (this.picture) this.reset();
      return;
    }
    const img = new Image();
    img.onload = () => {
      this.slitMaskSrc = img;
      this.maskScaledForPlateR = -1; // 次回参照時に再構築させる
      if (this.picture) this.reset();
    };
    img.src = dataURL;
  }

  /** 現在の plateR に合わせて頂点中心でスケール済みマスクを用意する（未設定なら null） */
  private ensureMaskCanvas(): HTMLCanvasElement | null {
    if (!this.slitMaskSrc) return null;
    if (this.maskScaledForPlateR !== this.plateR) {
      const size = Math.max(2, Math.round(this.plateR * 2));
      this.maskScaled.width = size;
      this.maskScaled.height = size;
      this.maskScaledCtx.clearRect(0, 0, size, size);
      // 元画像は「上向き」（CENTER_ANGLE=-π/2）の扇形。ここでの利用側は「+X向き（角度0）」
      // を基準とするため、頂点（キャンバス中心）を軸に +π/2 回転してから貼り付ける。
      this.maskScaledCtx.save();
      this.maskScaledCtx.translate(size / 2, size / 2);
      this.maskScaledCtx.rotate(Math.PI / 2);
      this.maskScaledCtx.translate(-size / 2, -size / 2);
      this.maskScaledCtx.drawImage(this.slitMaskSrc, 0, 0, size, size);
      this.maskScaledCtx.restore();
      this.maskScratch.width = size;
      this.maskScratch.height = size;
      this.maskTint.width = size;
      this.maskTint.height = size;
      this.maskScaledForPlateR = this.plateR;
      this.maskHitAlpha = null;
    }
    return this.maskScaled;
  }

  /** マスク形状を赤く着色して ctx の現在位置（頂点＝原点）に描く（赤ガイド用） */
  private drawTintedMask(ctx: CanvasRenderingContext2D, mask: HTMLCanvasElement): void {
    const size = mask.width;
    const tctx = this.maskTintCtx;
    tctx.clearRect(0, 0, size, size);
    tctx.drawImage(mask, 0, 0);
    tctx.globalCompositeOperation = "source-in";
    tctx.fillStyle = "rgba(240,0,0,0.85)";
    tctx.fillRect(0, 0, size, size);
    tctx.globalCompositeOperation = "source-over";
    ctx.drawImage(this.maskTint, -size / 2, -size / 2);
  }

  /** CSS 表示サイズ（px）に合わせて内部解像度を決め直す */
  resize(cssW: number, cssH: number): void {
    const dispW = Math.max(1, Math.floor(cssW));
    const dispH = Math.max(1, Math.floor(cssH));

    // 内部高さを上限で頭打ち。幅はアスペクト維持だが過大にならないよう制限
    const h = Math.min(STAGE_MAX_HEIGHT, dispH);
    const w = Math.min(Math.round((h * dispW) / dispH), STAGE_MAX_HEIGHT * 4);
    this.stageW = Math.max(2, w);
    this.stageH = Math.max(2, h);

    // 表示解像度＝内部解像度（CSS で拡大表示）
    this.view.width = this.stageW;
    this.view.height = this.stageH;

    // バッファサイズは recomputeLayout（フォーカスモードに応じて分岐）が決める
    this.recomputeLayout();
    this.reset();
    this.clampPan();
  }

  setImage(picture: Picture | null): void {
    this.picture = picture;
    this.recomputeLayout();
    this.reset();
  }

  // =========================================================
  // フォーカス・パン・ズーム
  // =========================================================
  getFocus(): FocusMode {
    return this.focus;
  }

  /** 内部ステージ高さ[px]。main.ts が CSS px ↔ ステージ px の換算に使う */
  getStageHeight(): number {
    return this.stageH;
  }

  /** 内部ステージ幅[px] */
  getStageWidth(): number {
    return this.stageW;
  }

  /** 左（絵）円盤の中心（ステージpx）と半径。停止中のドラッグ回転で当たり判定に使う。
   *  右（軌跡）はドラッグ操作の対象外なので、左パネルが見えている場合だけ返す。 */
  getDiscLayout(): { discs: { x: number; y: number }[]; r: number } {
    if (this.focus === "right") {
      return { discs: [], r: 0 }; // 右にフォーカス中は左が非表示＝回転できない
    }
    if (this.focus === "left") {
      return {
        discs: [{ x: this.stageW / 2 + this.panX, y: this.stageH / 2 + this.panY }],
        r: this.plateR * this.zoomScale,
      };
    }
    if (this.stackAxis === "vertical") {
      return { discs: [{ x: this.leftCx, y: this.leftCy }], r: this.plateR };
    }
    return { discs: [{ x: this.leftCx, y: this.leftCy }], r: this.plateR };
  }

  /** 停止中に絵ディスクを手で回す：画像角度を delta 進め、左パネルを残像なしで描き直す */
  rotateImageBy(delta: number, showGuideLines: boolean): void {
    this.imageAngle += delta;
    this.manualImageAngle += delta;
    if (this.picture && this.focus !== "right") {
      fillSolid(this.lctx, this.left, this.bgColor);
      this.drawLeftPanel(this.slitPlateOpacity >= 1, 1, this.bgColor);
    }
    this.composite(showGuideLines);
  }

  /** 左の円盤上の点（ステージpx）にあるスリットの番号を返す（無ければ -1）。閉じたスリットも対象。
   *  スリットは細いので tolerance（ステージpx）だけ外れても拾い、複数あれば最も近いものを選ぶ。 */
  slitAt(x: number, y: number, tolerance: number): number {
    const { discs, r } = this.getDiscLayout();
    if (!this.picture || discs.length === 0 || r <= 0) return -1;
    const zoom = r / this.plateR;
    const dx = (x - discs[0].x) / zoom;
    const dy = (y - discs[0].y) / zoom;
    if (Math.hypot(dx, dy) > this.plateR) return -1;
    const tol = tolerance / zoom;

    const n = this.currentNumSlits;
    let best = -1;
    let bestDist = Infinity;
    for (let i = 0; i < n; i++) {
      // スリット i が +X 向きになる座標系へ回す
      const a = -(this.slitAngle + (i * Math.PI * 2) / n);
      const u = dx * Math.cos(a) - dy * Math.sin(a);
      const v = dx * Math.sin(a) + dy * Math.cos(a);
      const d = this.distanceToSlit(u, v, tol);
      if (d <= tol && d < bestDist) {
        best = i;
        bestDist = d;
      }
    }
    return best;
  }

  /** 角度0のスリットと点 (u,v) の距離。カスタム形状は tol の範囲だけ探し、無ければ Infinity */
  private distanceToSlit(u: number, v: number, tol: number): number {
    const mask = this.ensureMaskCanvas();
    if (!mask) {
      const du = Math.max(TRIM_OFFSET - u, 0, u - TRIM_OFFSET - this.trimWidth);
      const dv = Math.max(Math.abs(v) - TRIM_HEIGHT / 2, 0);
      return Math.hypot(du, dv);
    }
    const size = Simulation.HIT_SIZE;
    if (!this.maskHitAlpha) {
      // 描画用マスクを直接読み出すと以後の描画が遅くなり得るため、縮小コピーから1回だけ読む
      const c = document.createElement("canvas");
      c.width = c.height = size;
      const cctx = must(c.getContext("2d", { willReadFrequently: true }));
      cctx.drawImage(mask, 0, 0, size, size);
      const data = cctx.getImageData(0, 0, size, size).data;
      this.maskHitAlpha = new Uint8ClampedArray(size * size);
      for (let i = 0; i < size * size; i++) this.maskHitAlpha[i] = data[i * 4 + 3];
    }
    const k = size / mask.width;
    const px = u * k + size / 2;
    const py = v * k + size / 2;
    const rad = Math.ceil(tol * k);
    let best = Infinity;
    for (let y = Math.max(0, Math.floor(py) - rad); y <= Math.min(size - 1, Math.floor(py) + rad); y++) {
      for (let x = Math.max(0, Math.floor(px) - rad); x <= Math.min(size - 1, Math.floor(px) + rad); x++) {
        if (this.maskHitAlpha[y * size + x] < 64) continue;
        best = Math.min(best, Math.max(0, Math.hypot(x + 0.5 - px, y + 0.5 - py) - 0.75) / k);
      }
    }
    return best;
  }

  private isSlitOff(i: number): boolean {
    return ((this.slitOffMask >> i) & 1) === 1;
  }

  /** 停止中にスリットの開閉や表示モードを変えたとき、右の軌跡を「今開いているスリットだけ」で描き直す。
   *  軌跡は全スリットぶんが1枚に焼き込まれていて1本だけ消せないため、少し前まで角度を
   *  巻き戻して再生し直す。各地点は最後に通ったスリットの像で上書きされるので、開いている
   *  スリットの最大間隔を掃く時間だけ戻れば足りる。 */
  rebuildRightPanel(params: Params): void {
    this.slitOffMask = params.slitOffMask;
    if (!this.picture || this.focus === "left") return;
    fillSolid(this.rctx, this.right, this.bgColor);

    const n = params.numSlits;
    const open: number[] = [];
    for (let i = 0; i < n; i++) if (!this.isSlitOff(i)) open.push(i);
    if (open.length === 0 || this.pausedFadeFactor < Simulation.PAUSED_FADE_DONE) return;

    const omega = Math.abs(BASE_OMEGA * params.speed);
    const maxOmega = omega * Math.max(Math.abs(params.imageRotFactor), Math.abs(params.slitRotFactor));
    const slitOmega = omega * Math.abs(params.slitRotFactor);
    let gap = 0;
    open.forEach((s, k) => {
      const next = k + 1 < open.length ? open[k + 1] : open[0] + n;
      gap = Math.max(gap, ((next - s) * Math.PI * 2) / n);
    });
    let time = Math.min(this.playedTime, slitOmega > 0 ? gap / slitOmega : 0);
    if (params.fadeAlpha > 0) {
      // フェードでほぼ見えなくなる（1%未満）より前は省く
      const frames = Math.log(0.01) / Math.log(1 - params.fadeAlpha);
      time = Math.min(time, frames * this.frameDt);
    }
    const maxSteps = Math.max(1, Math.floor(Simulation.REBUILD_MAX_STAMPS / open.length));
    const steps = clamp(Math.ceil((time * maxOmega) / Simulation.MAX_ANGLE_STEP), 1, maxSteps);
    const dt = time / steps;

    const { imageAngle, slitAngle } = this;
    this.imageAngle -= this.manualImageAngle;
    this.advance(-time, params);
    let pendingFrames = 0;
    for (let s = 0; s < steps; s++) {
      pendingFrames += dt / this.frameDt;
      const whole = Math.floor(pendingFrames);
      if (whole >= 1) {
        this.fadeRightPanel(1 - Math.pow(1 - params.fadeAlpha, whole));
        pendingFrames -= whole;
      }
      this.advance(dt, params);
      this.stampRightPanelOnce(params);
    }
    this.imageAngle = imageAngle;
    this.slitAngle = slitAngle;
    // 停止してから進んだぶんのフェードも反映する
    if (this.pausedFadeFactor < 1) this.fadeRightPanel(1 - this.pausedFadeFactor);
  }
  private static readonly REBUILD_MAX_STAMPS = 3000; // 描き直しの負荷の上限

  /** 現在のズーム倍率。main.ts がスワイプ/パン/ピンチの判別に使う */
  getZoomScale(): number {
    return this.zoomScale;
  }

  getRotRatioAnchor(): { axis: "horizontal" | "vertical"; x: number; y: number } {
    if (this.stackAxis === "vertical") {
      // 2円の下（ステージ最下部の予約スペース）の中央
      const usableH = this.left.height + this.right.height;
      const y = usableH + (this.stageH - usableH) / 2;
      return { axis: "vertical", x: this.stageW / 2, y };
    }
    return { axis: "horizontal", x: this.stageW / 2, y: this.stageH * 0.94 };
  }

  /** 表示モードを切り替える。停止中は角度と軌跡を保ち、今見えている状態のまま描き直す
   *  （reset すると再生するまで絵が出ないため）。再生中は最初から描き直す。 */
  setFocus(mode: FocusMode, params: Params, paused: boolean): void {
    if (mode === this.focus) return;
    this.focus = mode;
    this.panX = 0;
    this.panY = 0;
    this.zoomScale = 1;
    this.recomputeLayout();
    if (!paused || !this.picture) {
      this.reset();
      return;
    }
    if (mode !== "right") {
      fillSolid(this.lctx, this.left, this.bgColor);
      this.drawLeftPanel(this.slitPlateOpacity >= 1, 1, this.bgColor);
    }
    this.rebuildRightPanel(params);
  }

  /** dx/dy はステージ内部px単位（呼び出し側で CSS px から変換済み） */
  pan(dx: number, dy: number): void {
    if (this.focus === "both") return;
    this.panX += dx;
    this.panY += dy;
    this.clampPan();
  }

  zoomBy(factor: number): void {
    if (this.focus === "both") return;
    this.zoomScale = clamp(this.zoomScale * factor, ZOOM_MIN, ZOOM_MAX);
    this.clampPan();
  }

  resetView(): void {
    if (this.focus === "both") return;
    this.panX = 0;
    this.panY = 0;
    this.zoomScale = 1;
  }

  /** ズーム後、拡大された画像が常にステージ全体を覆うようパン量を制限する */
  private clampPan(): void {
    const maxX = (this.stageW * (this.zoomScale - 1)) / 2;
    const maxY = (this.stageH * (this.zoomScale - 1)) / 2;
    this.panX = clamp(this.panX, -maxX, maxX);
    this.panY = clamp(this.panY, -maxY, maxY);
  }

  /** 画像スケール・スリット長・バッファサイズ・円盤中心を再計算（フォーカスモードで分岐） */
  private recomputeLayout(): void {
    if (!this.picture || this.stageH === 0) return;
    if (this.focus === "both") {
      this.layoutBoth();
    } else {
      this.layoutFocused(this.focus);
    }
  }

  private isPortraitStage(): boolean {
    return this.stageW < this.stageH;
  }

  /** 両方表示：軸分岐 */
  private layoutBoth(): void {
    this.stackAxis = this.isPortraitStage() ? "vertical" : "horizontal";
    if (this.stackAxis === "vertical") {
      this.layoutBothVertical();
    } else {
      this.layoutBothHorizontal();
    }
  }

  /** 両方表示（水平）：左右バッファを半幅ずつ、中央にギャップ・外側に余白 */
  private layoutBothHorizontal(): void {
    const halfW = Math.floor(this.stageW / 2);
    // stageW が奇数の場合、右バッファは stageW - halfW（= halfW+1）にして
    // 2枚の drawImage が stageW 全域を隙間なく覆うようにする（右端に bgColor の
    // 1px帯が露出するのを防ぐ）。
    const rightW = this.stageW - halfW;
    this.left.width = halfW;
    this.left.height = this.stageH;
    this.right.width = rightW;
    this.right.height = this.stageH;
    this.plate.width = halfW;
    this.plate.height = this.stageH;

    // 2 円の間に中央スペース（回転比パネル用）＋ 左右端の余白を空ける
    const gap = Math.min(380, Math.max(240, this.stageW * 0.18));
    const outerM = Math.max(28, this.stageW * 0.035); // ウィンドウ左右端の余白
    const contentW = Math.max(20, halfW - gap / 2 - outerM);
    this.leftCx = outerM + contentW / 2; // 左：外側に余白、中央側にギャップ
    this.rightCx = gap / 2 + contentW / 2; // 右：中央側にギャップ、外側に余白

    this.applyImageMetrics(contentW, this.stageH);
    this.leftCy = this.left.height / 2;
    this.rightCy = this.right.height / 2;
  }

  /**
   * 両方表示（垂直）：上下バッファを半高さずつ。2円の間は小さな隙間のみとし、
   * 回転比パネル用のスペースは2円の「下」（ステージ最下部）にまとめて確保する。
   */
  private layoutBothVertical(): void {
    // 回転比パネルを収める、2円の下の予約スペース
    const panelSpace = Math.min(180, Math.max(120, this.stageH * 0.17));
    // 2円の間は小さな視覚的な隙間だけでよい（パネルはもうここに来ないため）
    const gap = Math.max(14, this.stageH * 0.018);
    const outerM = Math.max(20, this.stageH * 0.03); // 上端の余白

    const usableH = Math.max(40, this.stageH - panelSpace);
    const halfH = Math.floor(usableH / 2);
    const rightH = usableH - halfH;
    this.left.width = this.stageW;
    this.left.height = halfH;
    this.right.width = this.stageW;
    this.right.height = rightH;
    this.plate.width = this.stageW;
    this.plate.height = halfH;

    const contentH = Math.max(20, halfH - gap / 2 - outerM);
    this.leftCx = this.stageW / 2;
    this.rightCx = this.stageW / 2;
    this.leftCy = outerM + contentH / 2;
    this.rightCy = gap / 2 + contentH / 2;

    const contentSize = Math.min(this.stageW, contentH);
    this.applyImageMetrics(contentSize, contentSize);
  }

  /** 単一パネルにフォーカス：そのバッファをステージ全体解像度にして中央に大きく表示 */
  private layoutFocused(which: "left" | "right"): void {
    const buf = which === "left" ? this.left : this.right;
    buf.width = this.stageW;
    buf.height = this.stageH;
    // スリット板は左パネル専用の概念だが、フォーカス中も解像度を合わせておく
    this.plate.width = this.stageW;
    this.plate.height = this.stageH;

    if (which === "left") {
      this.leftCx = this.stageW / 2;
      this.leftCy = this.stageH / 2;
    } else {
      this.rightCx = this.stageW / 2;
      this.rightCy = this.stageH / 2;
    }

    this.applyImageMetrics(this.stageW, this.stageH);
  }

  /** 画像スケール・スリット長・plateR・sample バッファサイズを計算（両モード共通） */
  private applyImageMetrics(contentW: number, contentH: number): void {
    if (!this.picture) return;
    const { width: iw, height: ih } = this.picture;
    this.scale = Math.min(contentW / iw, contentH / ih);
    const dw = iw * this.scale;
    const dh = ih * this.scale;
    this.trimWidth = Math.max(1, Math.floor(Math.min(dw, dh) / 2) - TRIM_OFFSET);
    // 円盤は画像が通常表示で占めるのと同じ大きさ（赤いガイド枠と見た目の比率を揃える）
    this.plateR = Math.min(contentW, contentH) / 2;

    // 回転した画像がはみ出さない一辺（対角）。中心にストリップ抽出領域が収まる
    const diag = Math.ceil(Math.hypot(dw, dh)) + 2 * TRIM_OFFSET;
    if (diag !== this.sampleSize) {
      this.sampleSize = diag;
      this.sample.width = diag;
      this.sample.height = diag;
    }
  }

  /** 左右の蓄積バッファを背景色で塗り潰して描き直す（角度は保持）。
   *  「絵を隠す」を停止中でも即座に反映させるために使う。 */
  blankBuffers(showGuideLines: boolean): void {
    this.playedTime = 0;
    fillSolid(this.lctx, this.left, this.bgColor);
    fillSolid(this.rctx, this.right, this.bgColor);
    this.composite(showGuideLines);
  }

  /** バッファを現在の背景色でクリアし角度を初期化 */
  reset(): void {
    this.imageAngle = 0;
    this.slitAngle = 0;
    this.playedTime = 0;
    this.manualImageAngle = 0;
    fillSolid(this.lctx, this.left, this.bgColor);
    fillSolid(this.rctx, this.right, this.bgColor);
    this.composite(false);
  }

  /**
   * 1 フレーム進める。
   * @param dt   経過秒
   * @param params 現在のパラメータ
   * @param paused 停止中か
   */
  render(dt: number, params: Params, paused: boolean): void {
    this.currentNumSlits = params.numSlits;
    this.slitOffMask = params.slitOffMask;
    this.paused = paused;
    this.showImage = params.showImage;
    this.advanceSlitPlateFade(dt, params.slitPlate);
    if (this.picture) {
      // 完全にフェードインし終わるまでは残像ありの通常描画のまま
      // （円盤オーバーレイがまだ薄いうちに、下の絵だけ先にクリップ・残像消去されるのを防ぐ）
      const useSlitClip = this.slitPlateOpacity >= 1;
      if (!paused) {
        if (dt > 0) {
          this.playedTime += dt;
          this.frameDt += (dt - this.frameDt) * 0.1;
          this.manualImageAngle = 0;
        }
        // 1フレームぶんの回転角が大きい（高速再生）ほど、蓄積スタンプの間隔が空いて
        // 軌跡に隙間＝縞が出る。フェードは1回だけ行い、スタンプ（角度の更新込み）は
        // 一定角度以下になるよう分割して複数回行うことで隙間を埋める。
        const omega = BASE_OMEGA * params.speed * dt;
        const maxFactor = Math.max(Math.abs(params.imageRotFactor), Math.abs(params.slitRotFactor));
        const totalAngle = Math.abs(omega * maxFactor);
        const steps = Math.min(
          Simulation.MAX_SUBSTEPS,
          Math.max(1, Math.ceil(totalAngle / Simulation.MAX_ANGLE_STEP)),
        );
        const showRight = this.focus !== "left";
        if (showRight) this.fadeRightPanel(params.fadeAlpha);
        const subDt = dt / steps;
        for (let i = 0; i < steps; i++) {
          this.advance(subDt, params);
          if (showRight) this.stampRightPanelOnce(params);
        }
        if (this.focus !== "right") this.drawLeftPanel(useSlitClip, params.fadeAlpha, this.bgColor);
        this.pausedFadeFactor = 1; // 再生中はリセット（次に停止したときまた最初から数える）
      } else if (params.fadeAlpha > 0) {
        // 一時停止中も、フェードが有効（0でない）なら時間経過で軌跡（右＝蓄積
        // パネル）を消していく。回転・新規スタンプは行わず、蓄積済みの内容を
        // bgColor へ溶かし込むだけ。左（絵そのもの）はフェードと無関係で、
        // 一時停止中は消えずにそのまま表示され続ける。
        if (this.focus !== "left") {
          // fadeAlpha の強さ（0=最弱～FADE_MAX=最強）を、所要時間
          // PAUSED_FADE_SECONDS_MAX～MIN 秒に線形マッピングする
          // （フェードが強い設定ほど短時間で消える。ただし最大でも MAX 秒で完了）。
          const t = clamp((params.fadeAlpha - FADE_MIN) / (FADE_MAX - FADE_MIN), 0, 1);
          const seconds =
            Simulation.PAUSED_FADE_SECONDS_MAX -
            t * (Simulation.PAUSED_FADE_SECONDS_MAX - Simulation.PAUSED_FADE_SECONDS_MIN);
          const perFrameFactor = Math.pow(Simulation.PAUSED_FADE_DONE, dt / seconds);
          this.pausedFadeFactor *= perFrameFactor;
          if (this.pausedFadeFactor < Simulation.PAUSED_FADE_DONE) {
            // 8bit丸め誤差でこれ以上は収束しないため、bgColor で完全に塗り切る
            fillSolid(this.rctx, this.right, this.bgColor);
          } else {
            this.fadeRightPanel(1 - perFrameFactor);
          }
        }
      } else {
        this.pausedFadeFactor = 1; // フェード無効(0)なら次回のためリセット
      }
    }
    this.composite(params.showGuideLines);
  }

  /** スリット板の表示/非表示を SLIT_PLATE_FADE_SEC 秒かけて滑らかに切り替える */
  private advanceSlitPlateFade(dt: number, slitPlate: boolean): void {
    const target = slitPlate ? 1 : 0;
    const rate = dt / Simulation.SLIT_PLATE_FADE_SEC;
    if (this.slitPlateOpacity < target) {
      this.slitPlateOpacity = Math.min(target, this.slitPlateOpacity + rate);
    } else if (this.slitPlateOpacity > target) {
      this.slitPlateOpacity = Math.max(target, this.slitPlateOpacity - rate);
    }
  }

  private advance(dt: number, p: Params): void {
    const omega = BASE_OMEGA * p.speed * dt;
    this.imageAngle += omega * p.imageRotFactor;
    this.slitAngle += omega * p.slitRotFactor;
  }

  /** 左パネル：回転画像を描画。通常は残像フェード、スリット板モード時は残像なし */
  private drawLeftPanel(slitPlate: boolean, fadeAlpha: number, bgColor: string): void {
    const ctx = this.lctx;
    const cx = this.leftCx;
    const cy = this.leftCy;

    if (slitPlate) {
      // スリット板モード：残像なし。画像は円盤内だけに描く
      ctx.save();
      ctx.beginPath();
      ctx.arc(cx, cy, this.plateR, 0, Math.PI * 2);
      ctx.clip();
      this.drawPictureRotated(ctx, cx, cy, this.imageAngle);
      ctx.restore();
    } else {
      // 通常モード。軌跡（絵）は plateR の円の内側にしか描かれないため、円の外側は
      // 毎フレーム真の背景色で即座に塗り直す（背景色を変えた直後もすぐ反映される）。
      // 円の内側だけ従来通りゆっくりフェードして軌跡を残す。
      this.fillOutsideCircle(ctx, cx, cy, this.left.width, this.left.height, bgColor);

      ctx.save();
      ctx.beginPath();
      ctx.arc(cx, cy, this.plateR, 0, Math.PI * 2);
      ctx.clip();
      ctx.globalAlpha = fadeAlpha;
      ctx.fillStyle = bgColor;
      ctx.fillRect(0, 0, this.left.width, this.left.height);
      ctx.globalAlpha = 1;
      ctx.restore();

      this.drawPictureRotated(ctx, cx, cy, this.imageAngle);
    }
  }

  /** 右パネルの蓄積フェード（bgColor へフェード）。1フレームにつき1回だけ呼ぶこと
   *  （高速時のサブステップぶん重複させると、狙った残像の長さより早く消えてしまう）。
   *  軌跡（絵）は plateR の円の内側にしか描かれないため、円の外側は毎フレーム真の
   *  背景色で即座に塗り直す。こうすると背景色を変えた直後も、円の外はすぐに新しい
   *  色になり（軌跡自体は消えない）、円の内側だけ従来通りゆっくりフェードする。 */
  private fadeRightPanel(fadeAlpha: number): void {
    const ctx = this.rctx;
    this.fillOutsideCircle(ctx, this.rightCx, this.rightCy, this.right.width, this.right.height, this.bgColor);

    ctx.save();
    ctx.beginPath();
    ctx.arc(this.rightCx, this.rightCy, this.plateR, 0, Math.PI * 2);
    ctx.clip();
    ctx.globalAlpha = fadeAlpha;
    ctx.fillStyle = this.bgColor;
    ctx.fillRect(0, 0, this.right.width, this.right.height);
    ctx.globalAlpha = 1;
    ctx.restore();
  }

  /** cx,cy 中心・plateR 半径の円の「外側」だけを bgColor で塗る（内側は触らない）。
   *  絵・軌跡は円の内側にしか無いため、外側は毎フレーム塗り直しても失うものがなく、
   *  背景色を変えた直後もすぐに新しい色になる。 */
  private fillOutsideCircle(
    ctx: CanvasRenderingContext2D,
    cx: number,
    cy: number,
    w: number,
    h: number,
    bgColor: string,
  ): void {
    ctx.save();
    ctx.beginPath();
    ctx.rect(0, 0, w, h);
    ctx.arc(cx, cy, this.plateR, 0, Math.PI * 2);
    ctx.fillStyle = bgColor;
    ctx.fill("evenodd");
    ctx.restore();
  }

  /** 右パネル：現在の角度で各スリットのストリップを抽出し、蓄積バッファへ重ねる（フェードなし） */
  private stampRightPanelOnce(p: Params): void {
    if (!this.picture) return;
    const ctx = this.rctx;

    const cx = this.rightCx;
    const cy = this.rightCy;
    const sc = this.sampleSize / 2; // sample バッファ中心
    const n = p.numSlits;
    const mask = this.ensureMaskCanvas();

    for (let i = 0; i < n; i++) {
      if (this.isSlitOff(i)) continue;
      const theta = (i * Math.PI * 2) / n;

      // sample バッファに、スリット方向が水平になる向きで回転画像を描画
      this.sctx.clearRect(0, 0, this.sampleSize, this.sampleSize);
      this.drawPictureRotated(
        this.sctx,
        sc,
        sc,
        this.imageAngle - this.slitAngle - theta,
      );

      // 中心から +x 側の水平ストリップを、右パネルの該当スリット位置へ配置
      ctx.save();
      ctx.translate(cx, cy);
      ctx.rotate(this.slitAngle + theta);
      if (mask) {
        // カスタムスリット形状（1/n ピザ型）：頂点＝中心を合わせて正方形領域を
        // 切り出してから、マスクの形へ絞り込む
        const size = mask.width;
        const half = size / 2;
        const sctx = this.maskScratchCtx;
        sctx.clearRect(0, 0, size, size);
        sctx.drawImage(this.sample, sc - half, sc - half, size, size, 0, 0, size, size);
        sctx.globalCompositeOperation = "destination-in";
        sctx.drawImage(mask, 0, 0);
        sctx.globalCompositeOperation = "source-over";
        ctx.drawImage(this.maskScratch, -half, -half);
      } else {
        // 既定：直線スリット（矩形ストリップをそのままコピー）
        ctx.drawImage(
          this.sample,
          sc + TRIM_OFFSET, // sx
          sc - TRIM_HEIGHT / 2, // sy
          this.trimWidth, // sw
          TRIM_HEIGHT, // sh
          TRIM_OFFSET, // dx
          -TRIM_HEIGHT / 2, // dy
          this.trimWidth, // dw
          TRIM_HEIGHT, // dh
        );
      }
      ctx.restore();
    }
  }

  private drawPictureRotated(
    ctx: CanvasRenderingContext2D,
    cx: number,
    cy: number,
    angle: number,
  ): void {
    if (!this.picture || !this.showImage) return;
    const dw = this.picture.width * this.scale;
    const dh = this.picture.height * this.scale;
    ctx.save();
    ctx.translate(cx, cy);
    ctx.rotate(angle);
    ctx.drawImage(this.picture.bitmap, -dw / 2, -dh / 2, dw, dh);
    ctx.restore();
  }

  /** 可視 Canvas を再構成：両方表示 or 単一パネルにフォーカス（パン・ズーム適用） */
  private composite(showGuides: boolean): void {
    if (this.focus === "both") {
      this.compositeBoth(showGuides);
    } else {
      this.compositeFocused(this.focus, showGuides);
    }
  }

  private compositeBoth(showGuides: boolean): void {
    const ctx = this.vctx;
    ctx.fillStyle = this.bgColor;
    ctx.fillRect(0, 0, this.stageW, this.stageH);

    let leftGx: number, leftGy: number, rightGx: number, rightGy: number;

    if (this.stackAxis === "vertical") {
      const offsetY = this.left.height;
      ctx.drawImage(this.left, 0, 0);
      ctx.drawImage(this.right, 0, offsetY);
      leftGx = this.leftCx;
      leftGy = this.leftCy;
      rightGx = this.rightCx;
      rightGy = offsetY + this.rightCy;
    } else {
      const offsetX = this.left.width;
      ctx.drawImage(this.left, 0, 0);
      ctx.drawImage(this.right, offsetX, 0);
      leftGx = this.leftCx;
      leftGy = this.leftCy;
      rightGx = offsetX + this.rightCx;
      rightGy = this.rightCy;
    }

    // スリット板（フェードイン）と赤ガイド枠（フェードアウト）をクロスフェード
    if (this.slitPlateOpacity > 0 && this.picture) {
      this.drawSlitPlate(this.leftCx, this.leftCy, this.slitPlateOpacity);
    }
    if (showGuides && this.picture && this.slitPlateOpacity < 1) {
      const guideAlpha = 1 - this.slitPlateOpacity;
      this.drawGuideLines(leftGx, leftGy, guideAlpha, true);
      this.drawGuideLines(rightGx, rightGy, guideAlpha, false);
    }
  }

  /** 単一パネルにフォーカス：そのバッファをパン・ズームしてステージ全体に表示 */
  private compositeFocused(which: "left" | "right", showGuides: boolean): void {
    const ctx = this.vctx;
    ctx.fillStyle = this.bgColor;
    ctx.fillRect(0, 0, this.stageW, this.stageH);

    const buf = which === "left" ? this.left : this.right;
    const cx = which === "left" ? this.leftCx : this.rightCx; // stageW/2（layoutFocused 済み）
    const cy = this.stageH / 2;

    ctx.save();
    ctx.translate(this.stageW / 2 + this.panX, this.stageH / 2 + this.panY);
    ctx.scale(this.zoomScale, this.zoomScale);
    ctx.translate(-cx, -cy);
    ctx.drawImage(buf, 0, 0);

    if (which === "left" && this.slitPlateOpacity > 0 && this.picture) {
      // スリット板は左パネル専用の概念（both モードと同じ扱い）
      this.drawSlitPlate(cx, cy, this.slitPlateOpacity);
    }
    if (showGuides && this.picture && (which !== "left" || this.slitPlateOpacity < 1)) {
      const guideAlpha = which === "left" ? 1 - this.slitPlateOpacity : 1;
      this.drawGuideLines(cx, cy, guideAlpha, which === "left");
    }
    ctx.restore();
  }

  /** 左パネルに、黒い円盤＋透明のスリット窓（スリット板）を重ねる */
  private drawSlitPlate(cx: number, cy: number, alpha: number): void {
    const ctx = this.platectx;
    const n = this.currentNumSlits;
    ctx.clearRect(0, 0, this.plate.width, this.plate.height);

    // 黒い円盤
    ctx.globalCompositeOperation = "source-over";
    ctx.fillStyle = "#000";
    ctx.beginPath();
    ctx.arc(cx, cy, this.plateR, 0, Math.PI * 2);
    ctx.fill();

    // スリット窓を切り抜く（透明化）
    const mask = this.ensureMaskCanvas();
    ctx.globalCompositeOperation = "destination-out";
    ctx.save();
    ctx.translate(cx, cy);
    ctx.rotate(this.slitAngle);
    for (let i = 0; i < n; i++) {
      if (this.isSlitOff(i)) continue;
      ctx.save();
      ctx.rotate((i * Math.PI * 2) / n);
      if (mask) {
        const half = mask.width / 2;
        ctx.drawImage(mask, -half, -half);
      } else {
        ctx.fillRect(TRIM_OFFSET, -TRIM_HEIGHT / 2, this.trimWidth, TRIM_HEIGHT);
      }
      ctx.restore();
    }
    ctx.restore();
    ctx.globalCompositeOperation = "source-over";

    // 円周枠線（白色1px）
    ctx.strokeStyle = "#ffffff";
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.arc(cx, cy, this.plateR, 0, Math.PI * 2);
    ctx.stroke();

    this.vctx.globalAlpha = alpha;
    this.vctx.drawImage(this.plate, 0, 0);
    this.vctx.globalAlpha = 1;

    // 閉じたスリットは板では見えなくなるため、選び直せる停止中だけ位置を点線で示す
    if (this.paused && this.slitOffMask !== 0) {
      this.vctx.save();
      this.vctx.globalAlpha = alpha;
      this.vctx.translate(cx, cy);
      this.vctx.rotate(this.slitAngle);
      for (let i = 0; i < n; i++) {
        if (!this.isSlitOff(i)) continue;
        this.vctx.save();
        this.vctx.rotate((i * Math.PI * 2) / n);
        this.drawOffSlit(this.vctx, mask);
        this.vctx.restore();
      }
      this.vctx.restore();
    }
  }

  /** 閉じたスリットの目印（薄い赤の点線）。原点＝円の中心、+X 向き */
  private drawOffSlit(ctx: CanvasRenderingContext2D, mask: HTMLCanvasElement | null): void {
    ctx.save();
    if (mask) {
      // 曲がった形でも点線に見えるよう、スリットの形を同心円の輪で飛び飛びに切り抜いて描く
      ctx.beginPath();
      for (let r = TRIM_OFFSET; r < this.plateR; r += 10) {
        ctx.moveTo(r + 4, 0);
        ctx.arc(0, 0, r + 4, 0, Math.PI * 2);
        ctx.moveTo(r, 0);
        ctx.arc(0, 0, r, 0, Math.PI * 2);
      }
      ctx.clip("evenodd");
      ctx.globalAlpha *= 0.6;
      this.drawTintedMask(ctx, mask);
    } else {
      ctx.strokeStyle = "rgba(240,0,0,0.6)";
      ctx.lineWidth = 1;
      ctx.setLineDash([4, 6]);
      ctx.strokeRect(TRIM_OFFSET, -TRIM_HEIGHT / 2, this.trimWidth, TRIM_HEIGHT);
    }
    ctx.restore();
  }

  /** @param showOff 閉じたスリットを点線で示すか（左の円だけ。右には何も出さない） */
  private drawGuideLines(cx: number, cy: number, alpha: number, showOff: boolean): void {
    const ctx = this.vctx;
    const n = this.currentNumSlits;
    const mask = this.ensureMaskCanvas();
    ctx.save();
    ctx.globalAlpha = alpha;
    ctx.translate(cx, cy);
    ctx.rotate(this.slitAngle);
    ctx.strokeStyle = "rgba(240,0,0,0.9)";
    ctx.lineWidth = 1;
    for (let i = 0; i < n; i++) {
      const off = this.isSlitOff(i);
      if (off && !showOff) continue;
      ctx.save();
      ctx.rotate((i * Math.PI * 2) / n);
      if (off) {
        this.drawOffSlit(ctx, mask);
      } else if (mask) {
        // 実際のスリット形状（マスクの輪郭）をそのまま赤く重ねて表示する
        this.drawTintedMask(ctx, mask);
      } else {
        ctx.strokeRect(TRIM_OFFSET, -TRIM_HEIGHT / 2, this.trimWidth, TRIM_HEIGHT);
      }
      ctx.restore();
    }
    ctx.restore();
  }

  // composite 時に使用するパラメータ
  private currentNumSlits = 4;
  private bgColor = "#000000";

  setBgColor(hex: string): void {
    this.bgColor = hex;
    // バッファは即座に塗り潰さない：軌跡（残像）を消さず残すため、以降のフレームの
    // 通常の残像フェード（drawLeftPanel/fadeRightPanel の alpha=fadeAlpha 合成）に
    // 任せて、新しい背景色へ自然に馴染ませる。
  }
  getBgColor(): string {
    return this.bgColor;
  }
}

function must<T>(v: T | null): T {
  if (!v) throw new Error("2D context unavailable");
  return v;
}

function fillSolid(ctx: CanvasRenderingContext2D, c: HTMLCanvasElement, color: string): void {
  ctx.globalAlpha = 1;
  ctx.fillStyle = color;
  ctx.fillRect(0, 0, c.width, c.height);
}
