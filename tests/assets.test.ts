import { after, before, test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { createCanvas } from '@napi-rs/canvas'
import { collectImageSources, collectVideoSources, composition, group, image, rect, resolveFrame, seq, series, video } from '../src/index.ts'
import type { Platform } from '../src/index.ts'
import { collectAssetSources } from '../src/assets.ts'
import { loadAssets, loadAssetsForFrames, nodePlatform } from '../src/node.ts'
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

test('loadAssetsForFrames: 指定したコマに見える素材だけを読み、重複と範囲外を除く', async () => {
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
    duration: 40,
    render: () => [
      image('always.png'),
      seq(10, image('early.png')),
      seq(10, image('late.png'), { from: 20 }),
      seq(5, (f) => image(`dyn${f}.png`), { from: 30 }),
    ],
  })
  const store = await loadAssetsForFrames(comp, {}, [1, 1, 2, 999], platform)
  assert.deepEqual([...calls].sort(), ['always.png', 'early.png'])
  assert.equal(store.image('late.png'), undefined)
  assert.equal(store.image('dyn0.png'), undefined)

  calls.length = 0
  await loadAssetsForFrames(comp, {}, [21, 31], platform)
  assert.deepEqual([...calls].sort(), ['always.png', 'dyn1.png', 'late.png'])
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

test('mask: 画像もマスクにでき、マスクの画像も集めて読む', async () => {
  // 40×20 の赤い画像を contain で 100×100 の中央（0,25〜100,75）に置き、その形で青い面を切り抜く
  const comp = composition({
    width: 100, height: 100, fps: 30, duration: 1,
    render: () => rect({ fill: '#0000ff', mask: image(redPng, { fit: 'contain' }) }),
  })
  assert.deepEqual([...(await collectAssetSources(comp, {})).images], [redPng])
  const store = await loadAssets(comp, {}, nodePlatform)
  assert.deepEqual(store.failures, [])
  const s = shoot(comp, {}, 0, store)
  const blue = scan(s, (r, g, b) => b > 200 && r < 60 && g < 60)
  assert.deepEqual([blue.x0, blue.y0, blue.width, blue.height], [0, 25, 100, 50])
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

test('loadAssets: render は 1 回だけ呼ぶ（コマごとに木を作り直さない）', async () => {
  let renders = 0
  const platform: Platform = { loadImage: async () => ({ width: 1, height: 1 }), loadFont: async () => {} }
  const comp = composition({
    width: 10,
    height: 10,
    fps: 30,
    duration: 600,
    render: () => {
      renders++
      return [seq(600, (f) => image(`f${f % 3}.png`))]
    },
  })
  await loadAssets(comp, {}, platform)
  assert.equal(renders, 1)
})

test('collectAssetSources: コマごとに解いて集めた素材と同じ（入れ子の seq・series・group・関数の子・動画・小数の区間）', async () => {
  const mkComp = (kind: 'int' | 'frac') => {
    const o = kind === 'frac' ? 0.5 : 0
    return composition({
      width: 10,
      height: 10,
      fps: 30,
      duration: 40,
      render: () => [
        image('bg.png'),
        seq(10, video('v0.mp4'), { from: 35 + o }), // 範囲の外にはみ出す
        seq(5, video('never.mp4'), { from: 50 }), // 場面の外
        seq(
          20,
          (f) => group([image(`a${f < 10 ? 0 : 1}.png`), seq(4, image('inner.png'), { from: 6 + o }), seq(3, (g) => image(`n${g}.png`), { from: 12 })]),
          { from: 5 },
        ),
        series([seq(8, image('s0.png')), seq(8, (f) => video(`sv${f % 2}.mp4`), { offset: 2 }), seq(8, image('s2.png'), { offset: -3 })]),
      ],
    })
  }
  for (const kind of ['int', 'frac'] as const) {
    const comp = mkComp(kind)
    const expectedImages = new Set<string>()
    const expectedVideos = new Set<string>()
    for (let f = 0; f < 40; f++) {
      const nodes = resolveFrame(comp, {}, f)
      collectImageSources(nodes, expectedImages)
      collectVideoSources(nodes, expectedVideos)
    }
    const got = await collectAssetSources(comp, {})
    assert.deepEqual([...got.images].sort(), [...expectedImages].sort(), kind)
    assert.deepEqual([...got.videos].sort(), [...expectedVideos].sort(), kind)
    assert.ok(!got.videos.has('never.mp4'))
  }
})

test('collectAssetSources: 長い走査の途中でホストへ返す（描画や入力が止まらない）', async () => {
  const busy = (ms: number) => {
    const t = performance.now()
    while (performance.now() - t < ms);
  }
  const comp = composition({
    width: 10,
    height: 10,
    fps: 30,
    duration: 12,
    render: () => seq(12, (f) => (busy(5), image(`p${f}.png`))),
  })
  let ticks = 0
  const timer = setInterval(() => ticks++, 1)
  const got = await collectAssetSources(comp, {})
  clearInterval(timer)
  assert.equal(got.images.size, 12)
  assert.ok(ticks > 0, '走査のあいだ、ほかの処理に一度も順番が回らなかった')
})

test('nodePlatform.loadImage: 同じ内容の別ファイルは重複デコードせず同じ実体を返す', async () => {
  const copyPng = join(dir, 'red-copy.png')
  const { copyFile } = await import('node:fs/promises')
  await copyFile(redPng, copyPng)
  const [a, b] = await Promise.all([nodePlatform.loadImage(redPng), nodePlatform.loadImage(copyPng)])
  assert.strictEqual(a, b)
})
