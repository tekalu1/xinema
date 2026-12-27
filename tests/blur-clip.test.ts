import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createCanvas } from '@napi-rs/canvas'
import '../src/node.ts'
import { composition, drawFrame, group, image, path, rect, seq, text } from '../src/index.ts'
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

test('blurred particles in transformed groups allocate only their small work areas', () => {
  const particles = (alternate: number) => Array.from({ length: 30 }, (_, i) => {
    const x = 40 + (i % 6) * 43
    const y = 30 + Math.floor(i / 6) * 38
    return group([path(`M ${x} ${y} L ${x + 9} ${y + 2} L ${x + 4} ${y + 12} Z`, { fill: '#fff' })], { blur: 2 + (i % 7) + alternate * 6 })
  })
  const node = seq(3, (f) => group([group(particles(f % 2), { rotate: 21, scale: 1.35, translate: [22, 9] })]))
  const comp = composition({ width: 360, height: 260, fps: 30, duration: 3, render: () => node })
  const canvas = createCanvas(360, 260)
  const ctx = canvas.getContext('2d')
  let surfaces = 0
  let pixels = 0
  const Layer = canvas.constructor as new (w: number, h: number) => typeof canvas
  canvas.constructor = class extends Layer {
    constructor(w: number, h: number) {
      super(w, h)
      surfaces++
      pixels += w * h
    }
  }
  const allocations = []
  for (let frame = 0; frame < 3; frame++) {
    const before = surfaces
    drawFrame(ctx, comp, {}, frame, noAssets)
    allocations.push(surfaces - before)
  }
  assert.ok(allocations[0]! <= 30, `layer surfaces: ${allocations[0]}`)
  assert.ok(allocations[1]! <= 30, `layer surfaces: ${allocations[1]}`)
  assert.equal(allocations[2], 0)
  assert.ok(pixels < 300_000, `layer pixels: ${pixels}`)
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
