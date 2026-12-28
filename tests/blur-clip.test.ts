import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createCanvas } from '@napi-rs/canvas'
import '../src/node.ts'
import { composition, drawFrame, group, image, path, rect, text } from '../src/index.ts'
import { noAssets, useFullBlur } from './helpers/pixels.ts'

const picture = createCanvas(20, 20)
picture.getContext('2d').fillRect(1, 2, 15, 14)
const style = { font: 'sans-serif', size: 24 }
const shadow = text('AB', { ...style, blur: 8, color: '#000', translate: [3, 4] })
const shape = rect({ x: 140, y: 100, width: 38, height: 30, fill: '#fe7654', blur: 5 })

const cases = {
  particles: group([
    group([path('M 152.3 83 Q 167 76 157 92 Z', { fill: '#ffe' })], { blur: 2.52, opacity: 0.4 }),
    group([path('M -4 12 L 6 9 L 3 21 Z', { fill: '#cff' })], { blur: 0.42 }),
    group([path('M 91 270 L 101 270 L 96 280 Z', { fill: '#fff' })], { blur: 8 }),
  ]),
  movedPath: group([path('M -50 100 L -60 120 L -30 130 Z', { fill: '#fff', translate: [80, 0] })], { blur: 5 }),
  shadow: group([shadow, text('AB', style)]),
  edge: text('AB', { ...style, blur: 3, x: 2, y: 0 }),
  vertical: text('ABC', { ...style, vertical: true, blur: 4 }),
  overlap: group([shadow, { ...shadow, opacity: 0.45, translate: [9, 6] }]),
  transformed: group([group([shape], { rotate: 21 })], { scale: 1.23, opacity: 0.6 }),
  nested: group([group([shape, shadow], { blur: 4 })], { translate: [2.5, -1.25] }),
  image: image('fixture', { x: 110, y: 80, width: 60, height: 60, blur: 6 }),
}

for (const [name, node] of Object.entries(cases)) {
  test(`blur clip matches the full surface: ${name}`, () => {
    const comp = composition({ width: 360, height: 260, fps: 30, duration: 1, background: '#456789', render: () => node })
    let clips = 0
    function render(full: boolean) {
      const canvas = createCanvas(360, 260)
      const ctx = canvas.getContext('2d')
      if (full) useFullBlur(canvas)
      if (!full && name === 'particles') {
        const Layer = canvas.constructor as new (w: number, h: number) => typeof canvas
        canvas.constructor = class extends Layer {
          data(): never { throw new Error('unexpected full layer readback') }
        }
      }
      const clip = ctx.clip.bind(ctx)
      ctx.clip = () => { clips++; clip() }
      drawFrame(ctx, comp, {}, 0, { ...noAssets, image: () => picture })
      return Buffer.from(canvas.data())
    }
    const expected = render(true)
    assert.equal(clips, 0)
    assert.ok(render(false).equals(expected))
    assert.ok(clips > 0)
  })
}

// Count pixels, not surfaces or time: the sum does not depend on the machine or on layer reuse.
test('blurred particles in transformed groups allocate only their small work areas', () => {
  const particles = Array.from({ length: 30 }, (_, i) => {
    const x = 40 + (i % 6) * 43
    const y = 30 + Math.floor(i / 6) * 38
    return group([path(`M ${x} ${y} L ${x + 9} ${y + 2} L ${x + 4} ${y + 12} Z`, { fill: '#fff' })], { blur: 2 + (i % 7) })
  })
  const node = group([group(particles, { rotate: 21, scale: 1.35, translate: [22, 9] })])
  const comp = composition({ width: 360, height: 260, fps: 30, duration: 1, render: () => node })
  const canvas = createCanvas(360, 260)
  const ctx = canvas.getContext('2d')
  let pixels = 0
  const Layer = canvas.constructor as new (w: number, h: number) => typeof canvas
  canvas.constructor = class extends Layer {
    constructor(w: number, h: number) {
      super(w, h)
      pixels += w * h
    }
  }
  drawFrame(ctx, comp, {}, 0, noAssets)
  // 30 full-frame layers would be at least 30 * 360 * 260 = 2,808,000 pixels.
  assert.ok(pixels > 0 && pixels < 300_000, `layer pixels: ${pixels}`)
})

// A reduced scale rounds the layer size, so layers are pasted slightly off 1:1.
test('cropping keeps a blurred path pixel-exact when the scale rounds the layer size', () => {
  const wave = path('M -200 800 L 300 760 L 800 730 L 1100 700 L 1400 680 L 1700 650 L 2120 630 L 2120 1200 L -200 1200 Z', { fill: '#fff' })
  const render = (children: Parameters<typeof group>[0]) => {
    const comp = composition({ width: 1920, height: 1080, fps: 30, duration: 1, background: '#123456', render: () => group(children, { blur: 5 }) })
    // The layer is 499x281 (1920x1080 at 0.26), pasted at 1.0004 of its size.
    const canvas = createCanvas(499, 281)
    drawFrame(canvas.getContext('2d'), comp, {}, 0, noAssets, { scale: 0.26 })
    return Buffer.from(canvas.data())
  }
  const transparent = rect({ width: 1920, height: 1080, fill: 'rgba(0,0,0,0)' })
  assert.ok(render([wave]).equals(render([wave, transparent])))
})

test('cropping keeps a distant rotated blurred path pixel-exact', () => {
  const speck = path('M -1240 880 L -1224 884 L -1224 892 L -1240 895 L -1256 892 L -1256 884 Z', { fill: 'rgba(255,255,255,0.8)' })
  const effect = { blur: 5, rotate: -11, origin: [-0.6, 0.8] as [number, number], translate: [1400, -1000] as [number, number] }
  const wrap = (children: Parameters<typeof group>[0]) => group([group(children, effect)], { rotate: 21, scale: 1.35, translate: [22, 9] })
  const render = (node: ReturnType<typeof wrap>) => {
    const comp = composition({ width: 360, height: 260, fps: 30, duration: 1, background: '#123456', render: () => node })
    const canvas = createCanvas(360, 260)
    drawFrame(canvas.getContext('2d'), comp, {}, 0, noAssets)
    return Buffer.from(canvas.data())
  }
  const transparent = rect({ width: 360, height: 260, fill: 'rgba(0,0,0,0)' })
  assert.ok(render(wrap([speck])).equals(render(wrap([speck, transparent]))))
})

// Cropped layers come in many sizes. Replaced ones are kept, so drawing the same sizes again is free.
test('layers of changing sizes are not allocated again on the next draw', () => {
  const tiles = Array.from({ length: 24 }, (_, i) =>
    group([path(`M ${10 + (i % 6) * 55} ${12 + Math.floor(i / 6) * 60} h ${8 + i} l -4 ${9 + (i % 5) * 4} Z`, { fill: '#fff' })], { blur: 2 }))
  const comp = composition({ width: 360, height: 260, fps: 30, duration: 1, render: () => group(tiles) })
  const canvas = createCanvas(360, 260)
  const ctx = canvas.getContext('2d')
  let pixels = 0
  const Layer = canvas.constructor as new (w: number, h: number) => typeof canvas
  canvas.constructor = class extends Layer {
    constructor(w: number, h: number) {
      super(w, h)
      pixels += w * h
    }
  }
  drawFrame(ctx, comp, {}, 0, noAssets)
  const first = pixels
  drawFrame(ctx, comp, {}, 0, noAssets)
  assert.ok(first > 0 && pixels - first < first / 10, `layer pixels: ${first}, then ${pixels - first}`)
})
