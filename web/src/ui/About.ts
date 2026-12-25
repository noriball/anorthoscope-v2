import { DEFAULT_PARAMS, SITE_ROOT, BASE_OMEGA, TRIM_HEIGHT, TRIM_OFFSET, type Params } from "../config";
import { Simulation } from "../engine/Simulation";
import { t, type TranslationKey } from "../i18n";
import { pictureFromURL, type Picture } from "../images";
import { drawDemo } from "./drawDemo";
import deviceSvg from "../assets/anorthoscope.svg?raw";

/** 解説用の絵。5倍に引き伸ばした花（1つ描いてあり、1:4 の回転で5つに見える） */
const SAMPLE_URL = `${SITE_ROOT}data/01.png`;
/** 解説の背景。黒いスリット板が見分けられるよう、本体より明るいグレーにする（CSS へは --about-bg で渡す） */
const BG = "#4a4c54";
const SEEN_KEY = "anortho.about.v1";

interface Step {
  title: TranslationKey;
  body: TranslationKey;
  hint?: TranslationKey;
  /** 図の種類：装置の線画 / 左右の円 / 見える像だけ */
  figure: "device" | "pair" | "right";
  /** 左の円の説明（省略時は「円盤の絵」） */
  capLeft?: TranslationKey;
  params?: Partial<Params>;
  /** この回転数だけスリットが回ったら最初からやり直す（1本のスリットで像ができる様子を繰り返す） */
  loopTurns?: number;
  /** スリットの円盤が上から降りてきて、左の絵に重なる */
  drop?: boolean;
  /** エンジンの代わりに、作図の実演を左右の円に描く */
  drawing?: boolean;
}

/** 円盤が降りる動き（秒）：絵だけを見せる → 降りる → あとは重なったまま */
const DROP = { wait: 2.2, down: 1.4 };

/** 円盤の下がり具合（0=上に隠れている、1=絵に重なっている） */
function dropPosition(t: number): number {
  const x = Math.min(1, Math.max(0, (t - DROP.wait) / DROP.down));
  return x * x * (3 - 2 * x);
}

/** 解説での残像の薄れ方。背景がグレーで像がぼやけやすいので、本体の初期値より長く残す */
const FADE = 0.006;

const STEPS: Step[] = [
  { title: "about.what.title", body: "about.what.body", figure: "device" },
  {
    title: "about.compare.title",
    body: "about.compare.body",
    figure: "pair",
    params: { showGuideLines: false, fadeAlpha: FADE },
    drop: true,
  },
  {
    title: "about.how.title",
    body: "about.how.body",
    figure: "pair",
    capLeft: "about.capSlit",
    // 左は黒い円盤で覆い、すき間からだけ絵が見えるようにする。1本だけで一周ぶん溜まるよう、残像は消さない
    params: { numSlits: 1, fadeAlpha: 0, slitPlate: true },
    loopTurns: 1.15,
  },
  { title: "about.why.title", body: "about.why.body", hint: "about.why.hint", figure: "right", params: { fadeAlpha: FADE } },
  // 開き方の案内は、操作ガイドの表と同じ文を使う
  { title: "about.draw.title", body: "about.draw.body", hint: "guide.rows.draw.location", figure: "pair", drawing: true },
];

/** 初めての人向けの解説「アノーソスコープとは？」（5画面）。図は本体と同じエンジンで動かす */
export class About {
  private readonly root = document.createElement("div");
  private readonly left = document.createElement("canvas");
  private readonly right = document.createElement("canvas");
  /** 2画面目で上から降りてくる、4本スリットの黒い円盤 */
  private readonly plate = document.createElement("canvas");
  private readonly stillMotion = matchMedia("(prefers-reduced-motion: reduce)");
  private readonly sims: { sim: Simulation; canvas: HTMLCanvasElement; side: "left" | "right" }[];
  private readonly q = <T extends HTMLElement>(s: string) => this.root.querySelector(s) as T;
  private picture: Picture | null = null;
  private step = 0;
  private elapsed = 0;
  private landed = false;
  private raf = 0;
  private returnFocus: HTMLElement | null = null;

  constructor() {
    const dark = deviceSvg.replace("--ink:#222;--paper:#fff", `--ink:#f4f4f7;--paper:${BG}`);
    this.root.id = "about";
    this.root.className = "hidden";
    this.root.style.setProperty("--about-bg", BG);
    this.root.innerHTML = `
      <div class="about-panel" role="dialog" aria-modal="true" aria-labelledby="about-title">
        <button class="about-close" type="button" aria-label="${t("common.close")}">×</button>
        <div class="about-figure">
          <img class="about-device" alt="" src="data:image/svg+xml,${encodeURIComponent(dark)}" />
          <figure class="about-left"><figcaption></figcaption></figure>
          <figure class="about-right"><figcaption>${t("about.capSeen")}</figcaption></figure>
        </div>
        <div class="about-text" aria-live="polite">
          <h1 id="about-title"></h1>
          <p class="about-body"></p>
          <p class="about-hint"></p>
        </div>
        <div class="about-nav">
          <button class="about-back" type="button">${t("about.back")}</button>
          <div class="about-dots" aria-hidden="true">${STEPS.map(() => "<i></i>").join("")}</div>
          <button class="about-next" type="button"></button>
        </div>
      </div>`;
    this.plate.className = "about-plate";
    this.q(".about-left").prepend(this.left, this.plate);
    this.q(".about-right").prepend(this.right);
    this.sims = [
      { sim: new Simulation(this.left), canvas: this.left, side: "left" },
      { sim: new Simulation(this.right), canvas: this.right, side: "right" },
    ];

    this.root.addEventListener("click", (e) => {
      if (e.target === this.root) this.hide();
    });
    this.q(".about-close").addEventListener("click", () => this.hide());
    this.q(".about-back").addEventListener("click", () => this.go(this.step - 1));
    this.q(".about-next").addEventListener("click", () => this.next());
    this.root.addEventListener("keydown", (e) => this.onKey(e));
    window.addEventListener("resize", () => {
      if (this.isOpen) this.restart();
    });
    document.body.append(this.root);
  }

  get isOpen(): boolean {
    return !this.root.classList.contains("hidden");
  }

  /** 初めて開いた人にだけ表示する */
  showOnFirstVisit(): void {
    try {
      if (localStorage.getItem(SEEN_KEY)) return;
    } catch {
      return; // 記録できない環境では毎回出てしまうため、自動では出さない
    }
    this.show();
  }

  show(): void {
    this.returnFocus = document.activeElement as HTMLElement | null;
    this.root.classList.remove("hidden");
    this.go(0);
    this.q(".about-next").focus();
    if (!this.picture) {
      pictureFromURL(SAMPLE_URL, "about")
        .then((p) => {
          this.picture = p;
          if (this.isOpen) this.restart();
        })
        .catch((err) => console.error("解説の絵の読み込みに失敗しました", err));
    }
    let last = performance.now();
    const loop = (now: number) => {
      const dt = Math.min(Math.max(now - last, 0) / 1000, 0.05);
      last = now;
      this.frame(dt);
      this.raf = requestAnimationFrame(loop);
    };
    cancelAnimationFrame(this.raf);
    this.raf = requestAnimationFrame(loop);
  }

  hide(): void {
    if (!this.isOpen) return;
    this.root.classList.add("hidden");
    cancelAnimationFrame(this.raf);
    try {
      localStorage.setItem(SEEN_KEY, "1");
    } catch {
      /* 記録できなくても閉じられればよい */
    }
    this.returnFocus?.focus?.();
  }

  private next(): void {
    if (this.step === STEPS.length - 1) this.hide();
    else this.go(this.step + 1);
  }

  private go(i: number): void {
    this.step = Math.min(STEPS.length - 1, Math.max(0, i));
    const s = STEPS[this.step];
    this.q("h1").textContent = t(s.title);
    this.q(".about-body").textContent = t(s.body);
    this.q(".about-hint").textContent = s.hint ? t(s.hint) : "";
    this.q(".about-figure").dataset.figure = s.figure;
    this.q(".about-next").textContent = t(this.step === STEPS.length - 1 ? "about.try" : "about.next");
    // 場所を保ったまま消す（最初の画面で「次へ」の位置がずれないように）
    this.q(".about-back").style.visibility = this.step === 0 ? "hidden" : "";
    this.root.querySelectorAll(".about-dots i").forEach((d, k) => d.classList.toggle("on", k === this.step));
    if (this.step === 0 && document.activeElement === this.q(".about-back")) this.q(".about-next").focus();
    this.restart();
  }

  private params(): Params {
    return { ...DEFAULT_PARAMS, ...STEPS[this.step].params };
  }

  private visible(side: "left" | "right"): boolean {
    const f = STEPS[this.step].figure;
    return f === "pair" || f === side;
  }

  /** 表示中の図を、今の大きさで最初から描き直す */
  private restart(): void {
    this.elapsed = 0;
    this.landed = false;
    this.plate.style.visibility = "hidden";
    this.right.style.opacity = "";
    this.q(".about-left figcaption").textContent = t(STEPS[this.step].capLeft ?? "about.capDisc");
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    if (STEPS[this.step].drawing) {
      for (const c of [this.left, this.right]) c.width = c.height = Math.round(c.clientWidth * dpr);
      return;
    }
    if (!this.picture) return;
    const p = this.params();
    for (const { sim, canvas, side } of this.sims) {
      if (!this.visible(side)) continue;
      sim.setBgColor(BG);
      sim.setFocus(side, p, false);
      sim.resize(canvas.clientWidth * dpr, canvas.clientHeight * dpr);
      sim.setImage(this.picture);
      // 黒い円盤は少しずつ現れる作りなので、切り替わりきるまで進めてから最初に戻す（絵が一瞬見えるのを防ぐ）
      sim.render(1, p, false);
      sim.reset();
    }
    this.plate.width = this.left.width;
    this.plate.height = this.left.height;
  }

  private frame(dt: number): void {
    if (STEPS[this.step].drawing) {
      this.elapsed += dt;
      drawDemo(this.left, this.right, BG, this.elapsed, this.stillMotion.matches);
      return;
    }
    if (!this.picture || STEPS[this.step].figure === "device") return;
    const p = this.params();
    const { loopTurns } = STEPS[this.step];
    this.elapsed += dt;
    if (loopTurns && this.elapsed * BASE_OMEGA * p.speed > loopTurns * Math.PI * 2) {
      this.elapsed = 0;
      for (const { sim } of this.sims) sim.reset();
    }
    for (const { sim, side } of this.sims) if (this.visible(side)) sim.render(dt, p, false);
    if (STEPS[this.step].drop) this.dropPlate(p);
  }

  /** スリットの円盤を降ろす。右の像は、円盤が重なってから見せる */
  private dropPlate(p: Params): void {
    const pos = this.stillMotion.matches ? 1 : dropPosition(this.elapsed);
    this.drawPlate(this.elapsed * BASE_OMEGA * p.speed * p.slitRotFactor, p.numSlits);
    this.plate.style.visibility = pos > 0 ? "visible" : "hidden";
    this.plate.style.transform = `translateY(calc(${1 - pos} * (-100% - 130px)))`;
    if (pos === 1 && !this.landed) {
      // 重なった瞬間から像ができ始めるように、それまでの蓄積を消す（回転の角度は保たれる）
      this.landed = true;
      this.sims[1].sim.blankBuffers(false);
      this.q(".about-left figcaption").textContent = t("about.capSlit");
    }
    this.right.style.opacity = this.landed ? "" : "0";
  }

  /** 黒い円盤に、本体と同じ寸法・角度のスリットをあける */
  private drawPlate(angle: number, slits: number): void {
    const ctx = this.plate.getContext("2d")!;
    const size = this.plate.width;
    const r = size / 2;
    ctx.clearRect(0, 0, size, size);
    ctx.save();
    ctx.translate(r, r);
    ctx.beginPath();
    ctx.arc(0, 0, r - 0.5, 0, Math.PI * 2);
    ctx.fillStyle = "#000";
    ctx.fill();
    ctx.strokeStyle = "#fff";
    ctx.stroke();
    ctx.rotate(angle);
    for (let i = 0; i < slits; i++) {
      ctx.clearRect(TRIM_OFFSET, -TRIM_HEIGHT / 2, r - TRIM_OFFSET, TRIM_HEIGHT);
      ctx.rotate((Math.PI * 2) / slits);
    }
    ctx.restore();
  }

  private onKey(e: KeyboardEvent): void {
    if (e.key === "ArrowRight" && this.step < STEPS.length - 1) this.go(this.step + 1);
    else if (e.key === "ArrowLeft") this.go(this.step - 1);
    else if (e.key === "Tab") {
      // 開いている間は、後ろの操作パネルへフォーカスを出さない
      const items = [...this.root.querySelectorAll<HTMLElement>("button")].filter(
        (b) => b.style.visibility !== "hidden",
      );
      const i = items.indexOf(document.activeElement as HTMLElement);
      items[(i + (e.shiftKey ? -1 : 1) + items.length) % items.length].focus();
      e.preventDefault();
    }
  }
}
