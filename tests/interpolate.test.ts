import { test } from 'node:test'
import assert from 'node:assert/strict'
import { Easing, interpolate } from '../src/index.ts'

const near = (a: number, b: number, eps = 1e-9) => assert.ok(Math.abs(a - b) <= eps, `${a} ≈ ${b}`)

test('interpolate: 2 点の線形', () => {
  near(interpolate(5, [0, 10], [0, 100]), 50)
  near(interpolate(0, [0, 10], [20, 40]), 20)
  near(interpolate(10, [0, 10], [20, 40]), 40)
  near(interpolate(2.5, [0, 10], [100, 0]), 75)
})

test('interpolate: 複数の区間', () => {
  const inp = [0, 10, 30]
  const out = [0, 100, 0]
  near(interpolate(5, inp, out), 50)
  near(interpolate(10, inp, out), 100)
  near(interpolate(20, inp, out), 50)
  near(interpolate(30, inp, out), 0)
})

test('interpolate: 範囲の外は既定で伸ばす', () => {
  near(interpolate(-5, [0, 10], [0, 100]), -50)
  near(interpolate(15, [0, 10], [0, 100]), 150)
})

test('interpolate: clamp は端で止まる', () => {
  const o = { extrapolateLeft: 'clamp', extrapolateRight: 'clamp' } as const
  near(interpolate(-5, [0, 10], [3, 7], o), 3)
  near(interpolate(99, [0, 10], [3, 7], o), 7)
})

test('interpolate: identity は入力をそのまま返す', () => {
  const o = { extrapolateLeft: 'identity', extrapolateRight: 'identity' } as const
  near(interpolate(-5, [0, 10], [3, 7], o), -5)
  near(interpolate(99, [0, 10], [3, 7], o), 99)
  near(interpolate(5, [0, 10], [3, 7], o), 5) // 中は普通に写す
})

test('interpolate: 左右で別々に決められる', () => {
  const o = { extrapolateLeft: 'clamp' } as const
  near(interpolate(-5, [0, 10], [0, 100], o), 0)
  near(interpolate(15, [0, 10], [0, 100], o), 150)
})

test('interpolate: 緩急は区間の中の 0〜1 に掛かる', () => {
  // quad: 0.5 → 0.25
  near(interpolate(5, [0, 10], [0, 100], { easing: Easing.quad }), 25)
  // 2 つ目の区間にも区間ごとに掛かる
  near(interpolate(20, [0, 10, 30], [0, 100, 0], { easing: Easing.quad }), 75)
})

test('interpolate: 範囲の外へ伸ばす分には緩急を掛けない', () => {
  near(interpolate(20, [0, 10], [0, 100], { easing: Easing.quad }), 200)
})

test('interpolate: 不正な範囲は投げる', () => {
  assert.throws(() => interpolate(0, [0, 1], [0]), /長さが違う/)
  assert.throws(() => interpolate(0, [0], [0]), /2 点以上/)
  assert.throws(() => interpolate(0, [0, 0], [0, 1]), /厳密に増える/)
  assert.throws(() => interpolate(0, [2, 1], [0, 1]), /厳密に増える/)
})

test('Easing: 端点は 0 と 1', () => {
  const list: [string, (t: number) => number][] = [
    ['linear', Easing.linear],
    ['quad', Easing.quad],
    ['cubic', Easing.cubic],
    ['poly(4)', Easing.poly(4)],
    ['sin', Easing.sin],
    ['circle', Easing.circle],
    ['back', Easing.back()],
    ['bounce', Easing.bounce],
    ['bezier', Easing.bezier(0.25, 0.1, 0.25, 1)],
    ['out(quad)', Easing.out(Easing.quad)],
    ['inOut(cubic)', Easing.inOut(Easing.cubic)],
  ]
  for (const [name, f] of list) {
    near(f(0), 0, 1e-6)
    near(f(1), 1, 1e-6)
    assert.ok(Number.isFinite(f(0.37)), name)
  }
  // exp は端点で 2^-10 ほど外れる（公開の定義どおり）
  near(Easing.exp(1), 1)
  assert.ok(Easing.exp(0) < 0.001)
})

test('Easing: out は in の鏡、inOut は 0.5 で 0.5', () => {
  near(Easing.out(Easing.quad)(0.5), 0.75)
  near(Easing.inOut(Easing.quad)(0.5), 0.5)
  near(Easing.inOut(Easing.cubic)(0.25), 0.0625)
  near(Easing.inOut(Easing.cubic)(0.75), 0.9375)
})

test('Easing.bezier: CSS の定義と一致する（linear・ease の既知の値）', () => {
  // cubic-bezier(0,0,1,1) は直線
  const lin = Easing.bezier(0, 0, 1, 1)
  for (const t of [0.1, 0.3, 0.5, 0.9]) near(lin(t), t, 1e-5)
  // CSS ease = cubic-bezier(0.25, 0.1, 0.25, 1)。x=0.5 のとき y≈0.8024
  near(Easing.bezier(0.25, 0.1, 0.25, 1)(0.5), 0.8024, 1e-3)
  // ease-in-out = (0.42, 0, 0.58, 1) は 0.5 で 0.5
  near(Easing.bezier(0.42, 0, 0.58, 1)(0.5), 0.5, 1e-5)
})

test('Easing.bounce: 床に当たって跳ね返る（終わり際で 1 を越えない）', () => {
  for (let i = 0; i <= 100; i++) {
    const v = Easing.bounce(i / 100)
    assert.ok(v >= -1e-9 && v <= 1 + 1e-9, `bounce(${i / 100}) = ${v}`)
  }
})
