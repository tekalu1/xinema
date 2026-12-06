import { after, before, test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { createCanvas } from '@napi-rs/canvas'
import { composition, group, image, seq } from '../src/index.ts'
import type { Platform } from '../src/index.ts'
import { loadAssets, nodePlatform } from '../src/node.ts'
import { scan, shoot } from './helpers/pixels.ts'

let dir: string
let redPng: string
before(async () => {
  dir = await mkdtemp(join(tmpdir(), 'xinema-test-'))
  // 横 40 × 縦 20 の赤い画像
  const c = createCanvas(40, 20)
  const ctx = c.getContext('2d')
  ctx.fillStyle = '#ff0000'
  ctx.fillRect(0, 0, 40, 20)
  redPng = join(dir, 'red.png')
  await writeFile(redPng, c.toBuffer('image/png'))
})
after(async () => {
  await rm(dir, { recursive: true, force: true })
})

const isRed = (r: number, g: number, b: number) => r > 200 && g < 60 && b < 60

test('loadAssets: 全コマを調べて使う画像を 1 回ずつ読む', async () => {
  const calls: string[] = []
  const platform: Platform = {
    loadImage: async (src) => {
      calls.push(src)
      return { width: 10, height: 10 }
    },
    loadFont: async () => {},
  }
  const comp = composition({
    width: 10,
    height: 10,
    fps: 30,
    duration: 12,
    render: () => [image('a.png'), group([image('b.png')]), seq(3, image('c.png'), { from: 9 }), image('a.png')],
  })
  const store = await loadAssets(comp, {}, platform)
  assert.deepEqual([...calls].sort(), ['a.png', 'b.png', 'c.png'])
  assert.equal(store.image('c.png')?.width, 10)
  assert.equal(store.image('zzz.png'), undefined)
  assert.deepEqual(store.failures, [])
})

test('loadAssets: 失敗しても止まらず、failures に残る', async () => {
  const platform: Platform = {
    loadImage: async (src) => {
      if (src === 'bad.png') throw new Error('404')
      return { width: 1, height: 1 }
    },
    loadFont: async () => {
      throw new Error('font')
    },
  }
  const comp = composition({
    width: 10,
    height: 10,
    fps: 30,
    duration: 1,
    fonts: [{ family: 'F', src: 'f.ttf' }],
    render: () => [image('bad.png'), image('ok.png')],
  })
  const store = await loadAssets(comp, {}, platform)
  assert.equal(store.image('ok.png')?.width, 1)
  assert.equal(store.image('bad.png'), undefined)
  assert.deepEqual(store.failures.map((f) => [f.kind, f.src]).sort(), [['font', 'f.ttf'], ['image', 'bad.png']])
})

test('nodePlatform: ファイルのパスと file: の画像を読む', async () => {
  const a = await nodePlatform.loadImage(redPng)
  assert.deepEqual([a.width, a.height], [40, 20])
  const b = await nodePlatform.loadImage(pathToFileURL(redPng).href)
  assert.deepEqual([b.width, b.height], [40, 20])
  await assert.rejects(nodePlatform.loadImage(join(dir, 'missing.png')))
})

test('画像: 読んだ画像を cover で枠いっぱいに描く（切れる）／contain で収める', async () => {
  const make = (fit: 'cover' | 'contain') =>
    composition({ width: 100, height: 100, fps: 30, duration: 1, render: () => image(redPng, { fit }) })
  const cover = make('cover')
  const store = await loadAssets(cover, {}, nodePlatform)
  assert.deepEqual(store.failures, [])
  const c = scan(shoot(cover, {}, 0, store), isRed)
  assert.equal(c.count, 100 * 100)
  const contain = make('contain')
  const k = scan(shoot(contain, {}, 0, store), isRed)
  // 横長なので、100×50 が中央に入る
  assert.deepEqual([k.x0, k.y0, k.width, k.height], [0, 25, 100, 50])
})

test('画像が読めなくても描ける（代わりの枠が出る）', async () => {
  const comp = composition({ width: 50, height: 50, fps: 30, duration: 1, render: () => image(join(dir, 'gone.png'), { alt: 'x' }) })
  const store = await loadAssets(comp, {}, nodePlatform)
  assert.equal(store.failures.length, 1)
  assert.equal(store.failures[0]?.kind, 'image')
  const s = shoot(comp, {}, 0, store)
  const [r, , b] = s.px(25, 10)
  assert.ok(r > 10 && b > 30)
})
