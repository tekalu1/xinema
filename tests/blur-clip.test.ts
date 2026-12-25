import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createCanvas } from '@napi-rs/canvas'
import { composition, drawFrame, group, image, rect, text } from '../src/index.ts'
import { noAssets, useFullBlur } from './helpers/pixels.ts'

const picture = createCanvas(20, 20)
picture.getContext('2d').fillRect(1, 2, 15, 14)
const style = { font: 'sans-serif', size: 24 }
const shadow = text('AB', { ...style, blur: 8, color: '#000', translate: [3, 4] })
const shape = rect({ x: 140, y: 100, width: 38, height: 30, fill: '#fe7654', blur: 5 })

const cases = {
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
