// 一面を塗った絵にぼかし・にじみ・色ずれを掛けても、画面の縁に線が出ない（縁の画素が中央と同じ）。
// 層は画面の大きさなので、縁の外を透明として混ぜると、後ろの絵が縁に透ける。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createCanvas } from '@napi-rs/canvas'
import '../src/node.ts'
import { composition, drawFrame, rect } from '../src/index.ts'
import { shoot } from './helpers/pixels.ts'
import { edgeAssets, edgeCases, edgeGap, HEIGHT, WIDTH } from './helpers/frame-edge-scene.ts'
import { findChrome, runInChrome } from './helpers/chrome.ts'

const picture = createCanvas(16, 9)
picture.getContext('2d').fillStyle = '#4060a0'
picture.getContext('2d').fillRect(0, 0, 16, 9)

for (const [name, nodes] of Object.entries(edgeCases)) {
  test(`縁の画素が内側と同じ: ${name}`, () => {
    const comp = composition({ width: WIDTH, height: HEIGHT, fps: 30, duration: 1, background: '#fff', render: () => nodes })
    for (const scale of [1, 0.5]) {
      const canvas = createCanvas(WIDTH * scale, HEIGHT * scale)
      drawFrame(canvas.getContext('2d'), comp, {}, 0, edgeAssets(picture), { scale })
      assert.equal(edgeGap(canvas.data(), canvas.width, canvas.height), 0, `scale ${scale}`)
    }
  })
}

test('画面の端まで塗った側だけ色が続き、画面内にある絵の端はぼける', () => {
  const comp = composition({
    width: WIDTH, height: HEIGHT, fps: 30, duration: 1, background: '#fff',
    render: () => rect({ x: 0, y: 0, width: WIDTH / 2, height: HEIGHT, fill: '#000', blur: 6 }),
  })
  const { px } = shoot(comp, {}, 0)
  const y = HEIGHT / 2
  assert.equal(px(0, y)[0], 0)
  assert.equal(px(WIDTH - 1, y)[0], 255)
  assert.ok(px(WIDTH / 2 - 1, y)[0] > 0)
  assert.ok(px(WIDTH / 2, y)[0] < 255)
})

test('Chrome でも縁の画素が内側と同じ', async (t) => {
  const chrome = findChrome()
  if (!chrome) return t.skip('Chrome が無い')
  const page = `<script type="module">
    const post = value => fetch('/result', { method: 'POST', body: JSON.stringify(value) })
    try {
      const { composition, drawFrame } = await import('/src/index.ts')
      const { edgeAssets, edgeCases, edgeGap, WIDTH, HEIGHT } = await import('/tests/helpers/frame-edge-scene.ts')
      const picture = document.createElement('canvas')
      picture.width = 16; picture.height = 9
      const p = picture.getContext('2d'); p.fillStyle = '#4060a0'; p.fillRect(0, 0, 16, 9)
      const result = {}
      for (const [name, nodes] of Object.entries(edgeCases)) {
        const canvas = document.createElement('canvas')
        canvas.width = WIDTH; canvas.height = HEIGHT
        const comp = composition({ width: WIDTH, height: HEIGHT, fps: 30, duration: 1, background: '#fff', render: () => nodes })
        const ctx = canvas.getContext('2d')
        drawFrame(ctx, comp, {}, 0, edgeAssets(picture))
        result[name] = edgeGap(ctx.getImageData(0, 0, WIDTH, HEIGHT).data, WIDTH, HEIGHT)
      }
      await post(result)
    } catch (e) { await post({ error: String(e) }) }
  </script>`
  const result = await runInChrome<Record<string, number> | { error: string }>(chrome, { page })
  if ('error' in result) assert.fail(String(result.error))
  assert.deepEqual(Object.keys(result), Object.keys(edgeCases))
  // ブラウザーの丸めだけ許す。
  for (const [name, gap] of Object.entries(result)) assert.ok(gap <= 2, `${name}: ${gap}`)
})
