import { DEFAULT_PARAMS, SITE_ROOT, BASE_OMEGA, type Params } from "../config";
import { Simulation } from "../engine/Simulation";
import { t, type TranslationKey } from "../i18n";
import { pictureFromURL, type Picture } from "../images";
import deviceSvg from "../assets/anorthoscope.svg?raw";

/** 解説用の絵。5倍に引き伸ばした花（1つ描いてあり、1:4 の回転で5つに見える） */
const SAMPLE_URL = `${SITE_ROOT}data/01.png`;
const SEEN_KEY = "anortho.about.v1";

interface Step {
  title: TranslationKey;
  body: TranslationKey;
  hint?: TranslationKey;
  /** 図の種類：装置の線画 / 左右の円 / 見える像だけ */
  figure: "device" | "pair" | "right";
  params?: Partial<Params>;
  /** この回転数だけスリットが回ったら最初からやり直す（1本のスリットで像ができる様子を繰り返す） */
  loopTurns?: number;
}

const STEPS: Step[] = [
  { title: "about.what.title", body: "about.what.body", figure: "device" },
  { title: "about.compare.title", body: "about.compare.body", figure: "pair", params: { showGuideLines: false } },
  {
    title: "about.how.title",
    body: "about.how.body",
    figure: "pair",
    // 1本だけで一周ぶん溜まるよう、残像は消さない
    params: { numSlits: 1, fadeAlpha: 0 },
    loopTurns: 1.15,
  },
  { title: "about.why.title", body: "about.why.body", hint: "about.why.hint", figure: "right" },
];

/** 初めての人向けの解説「アノーソスコープとは？」（4画面）。図は本体と同じエンジンで動かす */
export class About {
  private readonly root = document.createElement("div");
  private readonly left = document.createElement("canvas");
  private readonly right = document.createElement("canvas");
  private readonly sims: { sim: Simulation; canvas: HTMLCanvasElement; side: "left" | "right" }[];
  private readonly q = <T extends HTMLElement>(s: string) => this.root.querySelector(s) as T;
  private picture: Picture | null = null;
  private step = 0;
  private elapsed = 0;
  private raf = 0;
  private returnFocus: HTMLElement | null = null;

  constructor() {
    const dark = deviceSvg.replace("--ink:#222;--paper:#fff", "--ink:#e8e8ee;--paper:#16161c");
    this.root.id = "about";
    this.root.className = "hidden";
    this.root.innerHTML = `
      <div class="about-panel" role="dialog" aria-modal="true" aria-labelledby="about-title">
        <button class="about-close" type="button" aria-label="${t("common.close")}">×</button>
        <div class="about-figure">
          <img class="about-device" alt="" src="data:image/svg+xml,${encodeURIComponent(dark)}" />
          <figure class="about-left"><figcaption>${t("about.capDisc")}</figcaption></figure>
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
    this.q(".about-left").prepend(this.left);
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
    if (!this.picture) return;
    const p = this.params();
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    for (const { sim, canvas, side } of this.sims) {
      if (!this.visible(side)) continue;
      sim.setBgColor("#16161c");
      sim.setFocus(side, p, false);
      sim.resize(canvas.clientWidth * dpr, canvas.clientHeight * dpr);
      sim.setImage(this.picture);
    }
  }

  private frame(dt: number): void {
    if (!this.picture || STEPS[this.step].figure === "device") return;
    const p = this.params();
    const { loopTurns } = STEPS[this.step];
    this.elapsed += dt;
    if (loopTurns && this.elapsed * BASE_OMEGA * p.speed > loopTurns * Math.PI * 2) {
      this.elapsed = 0;
      for (const { sim } of this.sims) sim.reset();
    }
    for (const { sim, side } of this.sims) if (this.visible(side)) sim.render(dt, p, false);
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
