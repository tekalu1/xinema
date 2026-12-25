import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createCanvas } from '@napi-rs/canvas'
import { composition, drawFrame, effect, group, rect, seq, series } from '../src/index.ts'
import type { RectNode } from '../src/index.ts'
import { noAssets, useFullBlur } from './helpers/pixels.ts'
import { findChrome, runInChrome } from './helpers/chrome.ts'

const white = rect({ x: -70, y: -10, width: 140, height: 180, fill: '#fff' })
const mask = rect({ x: -100, y: -100, width: 400, height: 400, fill: '#000' })
const variants: Record<string, Partial<RectNode>> = {
  mask: { mask },
  maskInvert: { mask: rect({ x: 10, width: 10, fill: '#000' }), maskInvert: true },
  blur: { blur: 3 },
  glow: { glow: 20 },
  blend: { blend: 'screen' },
  rgb: { rgb: 2 },
}

function render(node: ReturnType<typeof group>, scale = 1, fixed = false) {
  const comp = composition({ width: 100, height: 100, fps: 30, duration: 1, background: '#000', render: () => node })
  const ctx = createCanvas(100 * scale, 100 * scale).getContext('2d')
  // 旧版と同じく、親の変形を層のサイズ計算に使わず、貼り付け時には使う。
  if (fixed) {
    const identity = ctx.getTransform()
    ctx.getTransform = () => identity
    // The mocked matrix cannot be used to place a device-space clip.
    useFullBlur(ctx.canvas)
  }
  drawFrame(ctx, comp, {}, 0, noAssets, { scale })
  return ctx.getImageData(0, 0, 100 * scale, 100 * scale)
}

const cases = [
  { parent: { rotate: 35 }, x: 4, y: 92 },
  { parent: { translate: [85, 15] }, x: 50, y: 50 },
  { parent: { scale: 0.55 }, x: 10, y: 60 },
] as const

const box = rect({ x: 40, y: 40, width: 20, height: 20, fill: '#fff' })
const center = rect({ x: 30, y: 30, width: 40, height: 40, fill: '#000' })
const effects = [
  { chroma: 6 }, { blur: 4 }, { bloom: 0.6 }, { vignette: 0.8 },
  { grain: 0.5 }, { chroma: 6, opacity: 0.5 }, { slices: 0.5 }, { flash: 0.5 },
]
for (const fx of effects) {
  for (const parent of [{ rotate: 10 }, { translate: [10, 0] }] as const) {
    for (const scale of [1, 0.5]) {
      test(`画面効果の全画素を保つ ${JSON.stringify(fx)} ${JSON.stringify(parent)} ×${scale}`, () => {
        const node = group([group([box, effect(fx)], { mask: center })], parent)
        assert.deepEqual(render(node, scale).data, render(node, scale, true).data)
      })
    }
  }
}

test('孫とマスクの区間内の画面効果でも層を広げない', () => {
  const nested = group([box, series([seq(1, () => effect({ blur: 4 }))])])
  for (const child of [group([nested], { mask: center }), rect({ fill: '#fff', mask: nested })]) {
    const node = group([child], { rotate: 10 })
    assert.deepEqual(render(node, 0.5).data, render(node, 0.5, true).data)
  }
})

test('別の view と区間外の画面効果は層の拡張を妨げない', () => {
  const view = group([effect({ blur: 4 })], { view: { width: 10, height: 10 } })
  const child = group([white, view, seq(1, effect({ blur: 4 }), { from: 1 })], { mask })
  const node = group([child], { translate: [50, 0] })
  assert.equal(render(node).data[50 * 400 + 20 * 4], 255)
})

for (const { parent, x, y } of cases) {
  for (const [name, fx] of Object.entries(variants)) {
    test(`${JSON.stringify(parent)} で画面に入る部分を残す / ${name}`, () => {
      const { data } = render(group([{ ...white, ...fx }], parent))
      assert.ok(data[(y * 100 + x) * 4]! > 230, String(data[(y * 100 + x) * 4]))
    })
  }
}

test('無変形と収まる拡大では全画素が固定サイズの層と一致する', () => {
  for (const scale of [1, 1.2]) {
    for (const fx of [...Object.values(variants), { grain: 60 }]) {
      const node = group([{ ...white, ...fx }], { scale })
      assert.deepEqual(render(node).data, render(node, 1, true).data)
    }
  }
})

test('粒の模様は層を左に広げても元の位置からずれない', () => {
  const gray = rect({ x: -100, width: 200, fill: '#808080', grain: 60 })
  const a = render(group([gray])).data
  const b = render(group([gray], { translate: [40, 0] })).data
  for (let y = 0; y < 100; y++) {
    const i = y * 400
    assert.deepEqual(b.slice(i + 160, i + 400), a.slice(i, i + 240))
    assert.deepEqual(b.slice(i, i + 160), a.slice(i + 240, i + 400))
  }
})

test('view 内の組とマスクの中のマスクを縮小出力する', () => {
  const nested = group([{ ...white, mask: { ...white, mask } }], { translate: [80, 0] })
  const node = group([nested], { view: { x: 10, y: 10, width: 80, height: 80 } })
  assert.equal(render(node, 0.5).data[(25 * 50 + 15) * 4], 255)
})

test('Chrome でも画面外のマスクと絵を残す', async (t) => {
  const chrome = findChrome()
  if (!chrome) return t.skip('Chrome が無い')
  const page = `<script type="module">
    import { composition, drawFrame, group } from '/src/index.ts'
    const ctx = document.createElement('canvas').getContext('2d')
    ctx.canvas.width = ctx.canvas.height = 100
    const values = []
    for (const { parent, x, y } of ${JSON.stringify(cases)}) {
      const render = () => group([${JSON.stringify({ ...white, mask })}], parent)
      drawFrame(ctx, composition({ width: 100, height: 100, fps: 30, duration: 1, render }), {}, 0, {})
      values.push(ctx.getImageData(x, y, 1, 1).data[0])
    }
    fetch('/result', { method: 'POST', body: JSON.stringify(values) })
  </script>`
  assert.deepEqual(await runInChrome(chrome, { page }), [255, 255, 255])
})

test('画面のすぐ外からにじむ光とぼかしを残す', () => {
  for (const fx of [{ blur: 6 }, { glow: 20 }]) {
    const outside = rect({ x: -62, width: 40, fill: '#fff', ...fx })
    const node = group([outside], { translate: [20, 0] })
    assert.ok(render(node).data[50 * 400]! > 0)
  }
})

test('極端な縮小では元の層に戻す', () => {
  const node = group([{ ...white, mask }], { scale: 0.05 })
  assert.deepEqual(render(node).data, render(node, 1, true).data)
})

test('回転しても端に届かない絵の画素を保つ', () => {
  for (const [name, fx] of Object.entries({ ...variants, grain: { grain: 60 } })) {
    const node = group([rect({ x: 40, y: 40, width: 20, height: 20, fill: '#898989', ...fx })], { rotate: 15 })
    for (const scale of [1, 0.95]) {
      const expected = Buffer.from(render(node, scale, true).data)
      assert.ok(Buffer.from(render(node, scale).data).equals(expected), name + ' ' + scale)
    }
  }
})
