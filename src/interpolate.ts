import type { EasingFunction } from './easing.ts'

/** 範囲の外での値の決め方。extend=区間の傾きのまま伸ばす、clamp=端の値で止める、identity=入力をそのまま返す。 */
export type Extrapolate = 'extend' | 'clamp' | 'identity'

export type InterpolateOptions = {
  /** 区間ごとに掛ける緩急（区間の中の 0〜1 に掛かる）。 */
  easing?: EasingFunction
  extrapolateLeft?: Extrapolate
  extrapolateRight?: Extrapolate
}

/**
 * 入力の範囲から出力の範囲へ、区間ごとに線形（＋緩急）で写す。
 * 範囲は 2 点以上で、入力は厳密に増えること。範囲の外は既定で伸ばす（`clamp` で止める）。
 */
export function interpolate(
  input: number,
  inputRange: readonly number[],
  outputRange: readonly number[],
  options: InterpolateOptions = {},
): number {
  if (inputRange.length !== outputRange.length) {
    throw new Error(`interpolate: inputRange(${inputRange.length}) と outputRange(${outputRange.length}) の長さが違う`)
  }
  if (inputRange.length < 2) throw new Error('interpolate: 範囲は 2 点以上が要る')
  for (let i = 1; i < inputRange.length; i++) {
    if (!((inputRange[i] as number) > (inputRange[i - 1] as number))) {
      throw new Error('interpolate: inputRange は厳密に増える並びにする')
    }
  }
  const left = options.extrapolateLeft ?? 'extend'
  const right = options.extrapolateRight ?? 'extend'
  const easing = options.easing

  const first = inputRange[0] as number
  const last = inputRange[inputRange.length - 1] as number
  let seg: number
  if (input < first) {
    if (left === 'identity') return input
    if (left === 'clamp') return outputRange[0] as number
    seg = 0
  } else if (input > last) {
    if (right === 'identity') return input
    if (right === 'clamp') return outputRange[outputRange.length - 1] as number
    seg = inputRange.length - 2
  } else {
    seg = 0
    while (seg < inputRange.length - 2 && input > (inputRange[seg + 1] as number)) seg++
  }

  const i0 = inputRange[seg] as number
  const i1 = inputRange[seg + 1] as number
  const o0 = outputRange[seg] as number
  const o1 = outputRange[seg + 1] as number
  let t = (input - i0) / (i1 - i0)
  // 区間の中だけ緩急を掛ける。外へ伸ばす分は直線のまま（緩急が範囲外で暴れないように）
  if (easing && t >= 0 && t <= 1) t = easing(t)
  return o0 + (o1 - o0) * t
}
