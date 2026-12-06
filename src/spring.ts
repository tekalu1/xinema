// ばね（減衰する調和振動）。公開の運動方程式 m·x'' + c·x' + k·(x − 1) = 0（初期は x = 0・速度 0）の閉じた解で書いた。
// 質量 m・減衰 c・硬さ k から、固有角周波数 ω0 = √(k/m)・減衰比 ζ = c / (2√(k·m)) を求め、ζ で 3 つに分ける。

export type SpringConfig = {
  /** 減衰（c）。大きいほど行き過ぎが小さい。既定 10。 */
  damping?: number
  /** 質量（m）。大きいほど動きが遅い。既定 1。 */
  mass?: number
  /** 硬さ（k）。大きいほど速く戻る。既定 100。 */
  stiffness?: number
  /** 行き過ぎを 1 で止める。 */
  overshootClamping?: boolean
}

export type SpringOptions = SpringConfig & {
  /** 1 秒のコマ数。既定 30。 */
  fps?: number
  /** 動き出すまでのコマ数。既定 0。 */
  delay?: number
  /** 0 のときの値。既定 0。 */
  from?: number
  /** 落ち着く先の値。既定 1。 */
  to?: number
  /** 指定すると、落ち着くまでの時間をこのコマ数に伸び縮みさせる。 */
  durationInFrames?: number
  /** 落ち着いたとみなす、目標との差の大きさ（0〜1 に正規化したとき）。既定 0.005。 */
  durationRestThreshold?: number
}

/** 0 から 1 へ向かう正規化したばねの位置。`t` は秒。 */
export function springPosition(t: number, config: SpringConfig = {}): number {
  if (t <= 0) return 0
  const { damping = 10, mass = 1, stiffness = 100 } = config
  const w0 = Math.sqrt(stiffness / mass)
  const zeta = damping / (2 * Math.sqrt(stiffness * mass))
  let x: number
  if (Math.abs(zeta - 1) < 1e-9) {
    // 臨界減衰
    x = 1 - Math.exp(-w0 * t) * (1 + w0 * t)
  } else if (zeta < 1) {
    // 不足減衰（行き過ぎて振動する）
    const wd = w0 * Math.sqrt(1 - zeta * zeta)
    x = 1 - Math.exp(-zeta * w0 * t) * (Math.cos(wd * t) + ((zeta * w0) / wd) * Math.sin(wd * t))
  } else {
    // 過減衰（振動せずゆっくり戻る）
    const s = Math.sqrt(zeta * zeta - 1)
    const r1 = -w0 * (zeta - s)
    const r2 = -w0 * (zeta + s)
    x = 1 - (r2 * Math.exp(r1 * t) - r1 * Math.exp(r2 * t)) / (r2 - r1)
  }
  return config.overshootClamping ? Math.min(1, x) : x
}

/** ばねが落ち着く（以後ずっと目標との差が `threshold` 以下になる）までのコマ数。 */
export function springDuration(
  config: SpringConfig = {},
  fps = 30,
  threshold = 0.005,
): number {
  // 包絡線が減っていくので、後ろから見るのではなく、十分遠くまで調べて最後に外れたコマを探す
  const limit = Math.ceil(fps * 600)
  let lastOutside = 0
  for (let f = 0; f < limit; f++) {
    if (Math.abs(1 - springPosition(f / fps, config)) > threshold) lastOutside = f
    else if (f > lastOutside + fps * 3) break
  }
  return lastOutside + 1
}

/** コマ `frame` でのばねの値。`from` から `to` へ向かい、行き過ぎることがある。 */
export function spring(frame: number, options: SpringOptions = {}): number {
  const { fps = 30, delay = 0, from = 0, to = 1, durationInFrames, durationRestThreshold = 0.005 } = options
  let t = (frame - delay) / fps
  if (durationInFrames !== undefined) {
    const natural = springDuration(options, fps, durationRestThreshold)
    t *= natural / durationInFrames
  }
  return from + (to - from) * springPosition(t, options)
}
