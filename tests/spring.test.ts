import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spring, springDuration, springPosition } from '../src/index.ts'

const near = (a: number, b: number, eps = 1e-9) => assert.ok(Math.abs(a - b) <= eps, `${a} ≈ ${b}`)

/** 運動方程式 m·x'' + c·x' + k·(x − 1) = 0 を、細かい刻みの Runge–Kutta で数値に解く（解析解の検算）。 */
function integrate(t: number, m: number, c: number, k: number): number {
  const steps = Math.round(t / 1e-4)
  const dt = t / steps
  let x = 0
  let v = 0
  const acc = (xx: number, vv: number) => (-c * vv - k * (xx - 1)) / m
  for (let s = 0; s < steps; s++) {
    const k1x = v
    const k1v = acc(x, v)
    const k2x = v + (dt / 2) * k1v
    const k2v = acc(x + (dt / 2) * k1x, v + (dt / 2) * k1v)
    const k3x = v + (dt / 2) * k2v
    const k3v = acc(x + (dt / 2) * k2x, v + (dt / 2) * k2v)
    const k4x = v + dt * k3v
    const k4v = acc(x + dt * k3x, v + dt * k3v)
    x += (dt / 6) * (k1x + 2 * k2x + 2 * k3x + k4x)
    v += (dt / 6) * (k1v + 2 * k2v + 2 * k3v + k4v)
  }
  return x
}

test('spring: 動き出す前は 0、十分たてば 1', () => {
  near(spring(0), 0)
  near(spring(-5), 0)
  near(spring(600), 1, 1e-6)
})

test('spring: delay の分だけ遅れる', () => {
  near(spring(10, { delay: 10 }), 0)
  near(spring(25, { delay: 10 }), spring(15))
})

test('spring: from と to', () => {
  near(spring(0, { from: 50, to: 150 }), 50)
  near(spring(600, { from: 50, to: 150 }), 150, 1e-4)
  const k = spring(12)
  near(spring(12, { from: 50, to: 150 }), 50 + 100 * k)
})

test('spring: 3 つの減衰の解析解が運動方程式の数値解と合う', () => {
  const cases = [
    { name: '不足減衰', damping: 5, mass: 1, stiffness: 100 },
    { name: '臨界減衰', damping: 20, mass: 1, stiffness: 100 },
    { name: '過減衰', damping: 40, mass: 1, stiffness: 100 },
    { name: '質量が違う不足減衰', damping: 9, mass: 0.35, stiffness: 220 },
  ]
  for (const c of cases) {
    for (const t of [0.05, 0.2, 0.5, 1, 2]) {
      const exact = springPosition(t, c)
      const num = integrate(t, c.mass, c.damping, c.stiffness)
      assert.ok(Math.abs(exact - num) < 1e-4, `${c.name} t=${t}: ${exact} vs ${num}`)
    }
  }
})

test('spring: 不足減衰は行き過ぎ、臨界・過減衰は行き過ぎない', () => {
  const peak = (cfg: { damping: number }) => {
    let m = 0
    for (let f = 0; f < 300; f++) m = Math.max(m, spring(f, cfg))
    return m
  }
  assert.ok(peak({ damping: 5 }) > 1.1)
  assert.ok(peak({ damping: 20 }) <= 1 + 1e-9)
  assert.ok(peak({ damping: 40 }) <= 1 + 1e-9)
})

test('spring: overshootClamping は 1 を越えない', () => {
  for (let f = 0; f < 300; f++) assert.ok(spring(f, { damping: 5, overshootClamping: true }) <= 1 + 1e-12)
})

test('spring: 動きの初めは遅れず、連続している（0 → 少し正）', () => {
  const a = spring(1, { fps: 30 })
  assert.ok(a > 0 && a < 0.1, `${a}`)
})

test('springDuration: 落ち着いたあとはずっと閾値以内', () => {
  for (const cfg of [{ damping: 10 }, { damping: 5 }, { damping: 40 }, { damping: 9, mass: 0.35, stiffness: 220 }]) {
    const d = springDuration(cfg, 30, 0.005)
    assert.ok(d > 1 && d < 3000, `${d}`)
    for (let f = d; f < d + 120; f++) assert.ok(Math.abs(1 - springPosition(f / 30, cfg)) <= 0.005 + 1e-12)
    // 1 コマ前はまだ外れている
    assert.ok(Math.abs(1 - springPosition((d - 1) / 30, cfg)) > 0.005)
  }
})

test('spring: durationInFrames で落ち着くまでの長さを揃える', () => {
  const f1 = spring(30, { damping: 10, durationInFrames: 30 })
  const f2 = spring(60, { damping: 10, durationInFrames: 60 })
  near(f1, springPosition(springDuration({ damping: 10 }, 30, 0.005) / 30, { damping: 10 }))
  near(f2, springPosition(springDuration({ damping: 10 }, 30, 0.005) / 30, { damping: 10 }))
  // 落ち着く点で、閾値の内側に入っている
  assert.ok(Math.abs(1 - spring(30, { durationInFrames: 30 })) <= 0.005 + 1e-9)
})
