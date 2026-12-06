// 緩急の関数。入力・出力とも 0〜1（back・bounce・bezier は途中で範囲を出る）。
// 数式は一般に知られた多項式・三角関数・3 次ベジェ（CSS の cubic-bezier と同じ定義）から書いた。

export type EasingFunction = (t: number) => number

const linear: EasingFunction = (t) => t
const quad: EasingFunction = (t) => t * t
const cubic: EasingFunction = (t) => t * t * t
const sin: EasingFunction = (t) => 1 - Math.cos((t * Math.PI) / 2)
const circle: EasingFunction = (t) => 1 - Math.sqrt(1 - t * t)
const exp: EasingFunction = (t) => 2 ** (10 * (t - 1))
const poly =
  (n: number): EasingFunction =>
  (t) =>
    t ** n

/** 戻ってから進む（行き過ぎの逆。`s` が大きいほど深く戻る）。 */
const back =
  (s = 1.70158): EasingFunction =>
  (t) =>
    t * t * ((s + 1) * t - s)

/** 床で跳ね返る（in の向きで 0 → 1）。 */
const bounce: EasingFunction = (t) => {
  const u = 1 - t
  const n1 = 7.5625
  const d1 = 2.75
  let v: number
  if (u < 1 / d1) v = n1 * u * u
  else if (u < 2 / d1) v = n1 * (u - 1.5 / d1) ** 2 + 0.75
  else if (u < 2.5 / d1) v = n1 * (u - 2.25 / d1) ** 2 + 0.9375
  else v = n1 * (u - 2.625 / d1) ** 2 + 0.984375
  return 1 - v
}

/** CSS の cubic-bezier(x1, y1, x2, y2) と同じ曲線。x から t を逆に解いて y を返す。 */
function bezier(x1: number, y1: number, x2: number, y2: number): EasingFunction {
  const cx = 3 * x1
  const bx = 3 * (x2 - x1) - cx
  const ax = 1 - cx - bx
  const cy = 3 * y1
  const by = 3 * (y2 - y1) - cy
  const ay = 1 - cy - by
  const sampleX = (t: number) => ((ax * t + bx) * t + cx) * t
  const sampleY = (t: number) => ((ay * t + by) * t + cy) * t
  const slopeX = (t: number) => (3 * ax * t + 2 * bx) * t + cx
  return (x) => {
    if (x <= 0) return 0
    if (x >= 1) return 1
    // ニュートン法で解き、外れたら二分法に落とす
    let t = x
    for (let i = 0; i < 8; i++) {
      const err = sampleX(t) - x
      if (Math.abs(err) < 1e-7) return sampleY(t)
      const d = slopeX(t)
      if (Math.abs(d) < 1e-6) break
      t -= err / d
    }
    let lo = 0
    let hi = 1
    t = x
    for (let i = 0; i < 40; i++) {
      const v = sampleX(t)
      if (Math.abs(v - x) < 1e-7) break
      if (v < x) lo = t
      else hi = t
      t = (lo + hi) / 2
    }
    return sampleY(t)
  }
}

/** 入りの関数を、終わりが緩やかな向きにする。 */
const out =
  (f: EasingFunction): EasingFunction =>
  (t) =>
    1 - f(1 - t)

/** 入りの関数を、前半は入り・後半は出の向きにつなぐ。 */
const inOut =
  (f: EasingFunction): EasingFunction =>
  (t) =>
    t < 0.5 ? f(t * 2) / 2 : 1 - f((1 - t) * 2) / 2

export const Easing = { linear, quad, cubic, poly, sin, circle, exp, back, bounce, bezier, out, inOut }
