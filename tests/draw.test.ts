import { before, test } from 'node:test'
import assert from 'node:assert/strict'
import { fileURLToPath } from 'node:url'
import { createCanvas } from '@napi-rs/canvas'
import { composition, drawFrame, effect, fitRect, gradientLine, group, image, linearGradient, path, prepareFrame, rect, shrinkFactor, text, video } from '../src/index.ts'
import type { AssetStore, Composition } from '../src/index.ts'
import { createFrameCanvas, loadAssets, nodePlatform } from '../src/node.ts'
import { noAssets, scan, shoot } from './helpers/pixels.ts'

const FONT = fileURLToPath(new URL('./fixtures/XinemaTestSans-Black.ttf', import.meta.url))
const fonts = [{ family: 'Test', src: FONT, weight: 900 }]

const gray = '#808080'
const isWhite = (r: number, g: number, b: number) => r > 235 && g > 235 && b > 235
const isRed = (r: number, g: number, b: number) => r > 200 && g < 60 && b < 60
const isGreen = (r: number, g: number, b: number) => g > 200 && r < 60 && b < 60
const isDark = (r: number, g: number, b: number) => r < 90 && g < 90 && b < 90

const one = <P>(c: Omit<Parameters<typeof composition<P>>[0], 'duration' | 'fps'>) =>
  composition<P>({ fps: 30, duration: 1, ...c })

let assets: AssetStore
before(async () => {
  const probe = one({ width: 10, height: 10, fonts, render: () => rect({ fill: '#000' }) })
  const loaded = await loadAssets(probe, {}, nodePlatform)
  assert.deepEqual(loaded.failures, [])
  assets = loaded
})

test('group view は画面まるごとの絵を四角に縮めて置き、外を切る', () => {
  const picture = [
    rect({ fill: '#ff0000' }),
    // 画面の外へはみ出す形。縮めた四角の外へ漏れない。
    rect({ x: -50, y: 0, width: 100, height: 60, fill: '#00ff00' }),
  ]
  const shot = (view: Parameters<typeof group>[1], background = '#000000') => shoot(one({
    width: 100, height: 60, background, render: () => group(picture, view),
  }), {}, 0)
  const small = shot({ view: { x: 40, y: 20, width: 50, height: 30 } })
  assert.deepEqual(small.px(50, 30), [0, 255, 0, 255], '左半分は縮んだ緑')
  assert.deepEqual(small.px(80, 30), [255, 0, 0, 255], '右半分は縮んだ赤')
  for (const [x, y] of [[20, 30], [95, 30], [60, 10], [60, 55]] as const) {
    assert.deepEqual(small.px(x, y), [0, 0, 0, 255], `四角の外 ${x},${y}`)
  }
  // contain は余りを透明のまま残し、cover は四角いっぱいに切り取る。
  const contain = shot({ view: { x: 0, y: 0, width: 100, height: 30 } })
  assert.deepEqual(contain.px(10, 15), [0, 0, 0, 255])
  const cover = shot({ view: { x: 0, y: 0, width: 100, height: 30, fit: 'cover' } })
  assert.deepEqual(cover.px(10, 15), [0, 255, 0, 255])
  assert.deepEqual(cover.px(90, 15), [255, 0, 0, 255])
  assert.deepEqual(cover.px(90, 45), [0, 0, 0, 255])
  // 共通の指定は四角を枠にする。
  const faded = shot({ view: { x: 40, y: 20, width: 50, height: 30 }, scale: 0.5, opacity: 0.5 })
  assert.deepEqual(faded.px(42, 22), [0, 0, 0, 255])
  assert.ok(Math.abs(faded.px(70, 35)[0] - 128) <= 1)
  // 画面の外の四角は何も描かない。
  assert.deepEqual(shot({ view: { x: 200, width: 10, height: 10 } }).px(50, 30), [0, 0, 0, 255])
})

test('group view の中のぼかしと影は、絵と同じ割合で縮む', () => {
  const content = () => [group([rect({ x: 80, y: 0, width: 80, height: 120, fill: '#ffffff' })], { blur: 8 })]
  const full = shoot(one({ width: 160, height: 120, render: content }), {}, 0)
  const half = shoot(one({ width: 160, height: 120, render: () => group(content(), { view: { width: 80, height: 60 } }) }), {}, 0)
  // 原寸の (2x, 2y) と、半分の view の (x, y) はほぼ同じ明るさ。
  for (const x of [34, 38, 40, 42, 46]) {
    assert.ok(Math.abs(half.px(x, 30)[0] - full.px(x * 2, 60)[0]) <= 24, `x=${x} ${half.px(x, 30)[0]} ${full.px(x * 2, 60)[0]}`)
  }
})

test('per-frame filters and stable text reveal', () => {
  const shot = (fx: Parameters<typeof group>[1], frame = 0) => shoot(one({
    width: 100, height: 60, render: () => group([rect({ width: 50, fill: gray })], fx),
  }), {}, frame)
  assert.ok(shot({ blur: 4 }).px(52, 20)[0] > 0)
  assert.deepEqual(shot({ rgb: 4 }).px(48, 20), [0, 128, 128, 255])
  assert.ok(shot({ glow: 50 }).px(20, 20)[0] > 128)
  assert.deepEqual(shot({ grain: 30 }).data, shot({ grain: 30 }).data)
  assert.notDeepEqual(shot({ grain: 30 }).data, shot({ grain: 30 }, 1).data)
  const reveal = (visibleChars: number) => shoot(one({
    width: 100, height: 60, fonts, render: () => text('AA', { font: 'Test', size: 30, visibleChars }),
  }), {}, 0, assets)
  assert.equal(scan(reveal(0), isWhite).count, 0)
  assert.ok(scan(reveal(1), isWhite).count > 0)
  assert.equal(scan(reveal(1), isWhite).x0, scan(reveal(2), isWhite).x0)
})

test('drawFrame scale: 縮めた画布に論理座標の場面を写し、効果も縮めた画素で処理する', async () => {
  const comp = one({
    width: 100,
    height: 100,
    render: () => group([rect({ x: 20, y: 20, width: 40, height: 40, fill: '#ff0000' })], { blur: 4 }),
  })
  const { canvas, ctx } = createFrameCanvas(comp, {}, { scale: 0.5 })
  assert.deepEqual([canvas.width, canvas.height], [50, 50])
  drawFrame(ctx, comp, {}, 0, noAssets, { scale: 0.5 })
  const data = new Uint8ClampedArray(canvas.data())
  const shot = { width: 50, height: 50, data, px: (x: number, y: number) => {
    const i = (y * 50 + x) * 4
    return [data[i] as number, data[i + 1] as number, data[i + 2] as number, data[i + 3] as number] as [number, number, number, number]
  } }
  const red = scan(shot, isRed)
  assert.ok(red.count > 100, `縮めた赤い面がある ${JSON.stringify(red)}`)
  assert.ok(Math.abs((red.x0 + red.x1) / 2 - 19.5) <= 2 && Math.abs((red.y0 + red.y1) / 2 - 19.5) <= 2, JSON.stringify(red))

  const effected = one({ width: 80, height: 60, background: '#c0c0c0', render: () => video('unused.mp4') })
  let target: { width: number; height: number } | undefined
  const store: AssetStore = {
    image: () => undefined,
    video: () => ({
      width: 80,
      height: 60,
      seek: async (_seconds, t) => {
        target = t
      },
      dispose: () => {},
    }),
  }
  await prepareFrame(effected, {}, 0, store, { scale: 0.5 })
  assert.deepEqual(target, { width: 40, height: 30 })

  const vig = one({ width: 80, height: 60, background: '#c0c0c0', render: () => effect({ vignette: 1 }) })
  const small = createFrameCanvas(vig, {}, { scale: 0.5 })
  drawFrame(small.ctx, vig, {}, 0, noAssets, { scale: 0.5 })
  const vd = new Uint8ClampedArray(small.canvas.data())
  const vpx = (x: number, y: number) => vd[(y * small.canvas.width + x) * 4] as number
  assert.ok(vpx(20, 15) > 150, `中央は明るい ${vpx(20, 15)}`)
  assert.ok(vpx(1, 1) < 80, `角は暗い ${vpx(1, 1)}`)
})

test('drawFrame scale: 影と粒は、原寸で描いてから縮めた絵と同じに見える', () => {
  const shadow = { color: '#000000', blur: 24, x: 40, y: 40 }
  const letters = { font: 'Test', size: 110, weight: 900, color: '#ff0000', shadow }
  const flat = () => rect({ fill: '#808080' })
  const scenes: Record<string, () => Parameters<typeof group>[0][number] | Parameters<typeof group>[0]> = {
    横書き: () => text('HI', { ...letters, stroke: { width: 8, color: '#ffffff' } }),
    縦書き: () => text('HI', { ...letters, vertical: true }),
    図形: () => path('M100 100 H260 V260 H100 Z', { fill: '#ff0000', shadow }),
    ノードの粒: () => group([flat()], { grain: 100 }),
    効果の粒: () => [flat(), effect({ grain: 1 })],
  }
  for (const [name, render] of Object.entries(scenes)) {
    const comp = one({ width: 400, height: 400, background: '#c0c0c0', fonts, render })
    const shot = (scale: number) => {
      const { canvas, ctx } = createFrameCanvas(comp, {}, { scale })
      drawFrame(ctx, comp, {}, 0, assets, { scale })
      return { width: canvas.width, data: canvas.data() }
    }
    const full = shot(1)
    for (const factor of [2, 4]) {
      const small = shot(1 / factor)
      let sum = 0
      for (let y = 0; y < small.width; y++) {
        for (let x = 0; x < small.width; x++) {
          for (let c = 0; c < 3; c++) {
            let average = 0
            for (let dy = 0; dy < factor; dy++) {
              for (let dx = 0; dx < factor; dx++) average += full.data[((y * factor + dy) * full.width + x * factor + dx) * 4 + c] as number
            }
            sum += Math.abs(average / factor ** 2 - (small.data[(y * small.width + x) * 4 + c] as number))
          }
        }
      }
      const mean = sum / (small.width * small.width * 3)
      assert.ok(mean < 3, `${name} 1/${factor}: 画素の差の平均 ${mean.toFixed(2)}`)
    }
  }
})

test('fitRect: cover / contain / fill', () => {
  const box = { x: 0, y: 0, w: 100, h: 100 }
  // 横長 200×100 の素材
  assert.deepEqual(fitRect('cover', 200, 100, box), { x: -50, y: 0, w: 200, h: 100 })
  assert.deepEqual(fitRect('contain', 200, 100, box), { x: 0, y: 25, w: 100, h: 50 })
  assert.deepEqual(fitRect('fill', 200, 100, box), box)
  // 枠が原点でなくても中心に置く
  assert.deepEqual(fitRect('contain', 100, 200, { x: 10, y: 20, w: 100, h: 100 }), { x: 35, y: 20, w: 50, h: 100 })
})

test('image・video の focus: はみ出す分をどちらへ寄せるか（省くと中央）', () => {
  // 左半分が赤・右半分が青の 2:1 の絵を、正方形の枠に cover で置く
  const picture = createCanvas(200, 100)
  const paint = picture.getContext('2d')
  paint.fillStyle = '#ff0000'
  paint.fillRect(0, 0, 100, 100)
  paint.fillStyle = '#0000ff'
  paint.fillRect(100, 0, 100, 100)
  const loaded: AssetStore = {
    image: () => picture as never,
    video: () => ({ width: 200, height: 100, image: picture, seek: async () => {}, dispose: () => {} }),
  }
  const colors = (node: ReturnType<typeof image> | ReturnType<typeof video>) => {
    const got = shoot(one({ width: 100, height: 100, render: () => node }), {}, 0, loaded)
    return [got.px(10, 50), got.px(90, 50)]
  }
  const red = [255, 0, 0, 255]
  const blue = [0, 0, 255, 255]
  for (const make of [image, video]) {
    assert.deepEqual(colors(make('x')), [red, blue])
    assert.deepEqual(colors(make('x', { focus: [0, 0.5] })), [red, red])
    assert.deepEqual(colors(make('x', { focus: [1, 0.5] })), [blue, blue])
  }
  // contain の余りにも同じ寄せ方が効く。fill は枠そのまま
  const box = { x: 10, y: 20, w: 100, h: 100 }
  assert.deepEqual(fitRect('contain', 200, 100, box, [0.5, 1]), { x: 10, y: 70, w: 100, h: 50 })
  assert.deepEqual(fitRect('fill', 200, 100, box, [0, 0]), box)
})

test('mask は親の座標で描く: そのもの自身の変形は掛からず、親の group の変形は両方に掛かる', () => {
  const mask = () => rect({ x: 0, y: 0, width: 40, height: 40, fill: '#000' })
  const box = (common: object) => rect({ x: 0, y: 0, width: 40, height: 40, fill: '#ffffff', mask: mask(), ...common })
  const shot = (node: ReturnType<typeof rect> | ReturnType<typeof group>) =>
    scan(shoot(one({ width: 100, height: 100, background: '#000000', render: () => node }), {}, 0), isWhite)
  // そのもの自身の移動: mask は動かないので、重なる所だけが残る
  const own = shot(box({ translate: [20, 0] }))
  assert.deepEqual([own.x0, own.width, own.height], [20, 20, 40])
  // 親の移動: 中身も mask も一緒に動く
  const parent = shot(group([box({})], { translate: [20, 0] }))
  assert.deepEqual([parent.x0, parent.width, parent.height], [20, 40, 40])
})

test('gradientLine: CSS の角度の向き', () => {
  const box = { x: 0, y: 0, w: 100, h: 100 }
  const near = (a: number[], b: number[]) => a.forEach((v, i) => assert.ok(Math.abs(v - (b[i] as number)) < 1e-9, `${a} vs ${b}`))
  near(gradientLine(90, box), [0, 50, 100, 50]) // 左 → 右
  near(gradientLine(180, box), [50, 0, 50, 100]) // 上 → 下
  near(gradientLine(0, box), [50, 100, 50, 0]) // 下 → 上
})

test('shrinkFactor: 収まるなら 1、はみ出すなら幅に合わせる', () => {
  assert.equal(shrinkFactor([100, 200], 300), 1)
  assert.equal(shrinkFactor([100, 600], 300), 0.5)
  assert.equal(shrinkFactor([], 300), 1)
})

test('rect: 塗りつぶしと、下地（既定は黒）', () => {
  const comp = one({ width: 100, height: 100, render: () => rect({ x: 10, y: 10, width: 30, height: 30, fill: '#ff0000' }) })
  const s = shoot(comp, {}, 0)
  assert.deepEqual(s.px(20, 20), [255, 0, 0, 255])
  assert.deepEqual(s.px(5, 5), [0, 0, 0, 255])
  assert.deepEqual(s.px(60, 60), [0, 0, 0, 255])
  const bb = scan(s, isRed)
  assert.deepEqual([bb.x0, bb.y0, bb.width, bb.height], [10, 10, 30, 30])
})

test('rect: 下地を変えられる', () => {
  const comp = one({ width: 20, height: 20, background: '#336699', render: () => [] })
  assert.deepEqual(shoot(comp, {}, 0).px(3, 3), [0x33, 0x66, 0x99, 255])
})

test('rect: 角の丸み', () => {
  const comp = one({ width: 100, height: 100, render: () => rect({ fill: '#ffffff', radius: 30 }) })
  const s = shoot(comp, {}, 0)
  assert.deepEqual(s.px(50, 50), [255, 255, 255, 255])
  assert.ok(isDark(...(s.px(1, 1).slice(0, 3) as [number, number, number])), '角は削れて下地が見える')
  assert.deepEqual(s.px(50, 1).slice(0, 3), [255, 255, 255])
})

test('rect: グラデーション（左 → 右）', () => {
  const comp = one({
    width: 100,
    height: 10,
    render: () => rect({ fill: linearGradient(90, [[0, '#000000'], [1, '#ffffff']]) }),
  })
  const s = shoot(comp, {}, 0)
  const r = (x: number) => s.px(x, 5)[0]
  assert.ok(r(2) < 20)
  assert.ok(Math.abs(r(50) - 128) < 12)
  assert.ok(r(97) > 235)
  for (let x = 1; x < 100; x++) assert.ok(r(x) >= r(x - 1), `単調に明るくなる x=${x}`)
})

test('opacity: 下地と混ざる（入れ子では掛け合わさる）', () => {
  const half = one({ width: 10, height: 10, render: () => rect({ fill: '#ffffff', opacity: 0.5 }) })
  assert.ok(Math.abs(shoot(half, {}, 0).px(5, 5)[0] - 128) <= 2)
  const nested = one({ width: 10, height: 10, render: () => group([rect({ fill: '#ffffff', opacity: 0.5 })], { opacity: 0.5 }) })
  assert.ok(Math.abs(shoot(nested, {}, 0).px(5, 5)[0] - 64) <= 2)
})

test('scale・rotate・translate: 枠の中心を軸に動く', () => {
  const base = { x: 40, y: 40, width: 20, height: 20, fill: '#ff0000' }
  const big = shoot(one({ width: 100, height: 100, render: () => rect({ ...base, scale: 2 }) }), {}, 0)
  const bb = scan(big, isRed)
  assert.deepEqual([bb.x0, bb.y0, bb.width, bb.height], [30, 30, 40, 40])

  const moved = shoot(one({ width: 100, height: 100, render: () => rect({ ...base, translate: [10, -5] }) }), {}, 0)
  const mb = scan(moved, isRed)
  assert.deepEqual([mb.x0, mb.y0], [50, 35])

  // 45 度回すと外接する枠は √2 倍に広がる
  const rot = shoot(one({ width: 100, height: 100, render: () => rect({ ...base, rotate: 45 }) }), {}, 0)
  const rb = scan(rot, isRed)
  assert.ok(Math.abs(rb.width - 28) <= 3 && Math.abs(rb.height - 28) <= 3, `${rb.width}×${rb.height}`)
  assert.ok(Math.abs((rb.x0 + rb.x1) / 2 - 49.5) <= 1)
})

test('text: 縁取りは文字の後ろに回る（塗りが縁取りに削られない）', () => {
  const make = (stroke?: { width: number; color: string }) =>
    one({
      width: 400,
      height: 200,
      background: gray,
      fonts,
      render: () => text('HELLO', { font: 'Test', size: 90, weight: 900, color: '#ffffff', ...(stroke ? { stroke } : {}) }),
    })
  const plain = scan(shoot(make(), {}, 0, assets), isWhite)
  const stroked = shoot(make({ width: 16, color: '#ff0000' }), {}, 0, assets)
  const white = scan(stroked, isWhite)
  const red = scan(stroked, isRed)
  assert.ok(plain.count > 1500, `文字が描かれている ${plain.count}`)
  assert.ok(Math.abs(white.count - plain.count) / plain.count < 0.03, `塗りの面積は同じ ${white.count} vs ${plain.count}`)
  assert.ok(red.count > white.count * 0.5, '縁取りが見える')
  // 縁取りは塗りの外へはみ出す（太さの半分ほど）
  assert.ok(red.x0 < white.x0 - 5 && red.x1 > white.x1 + 5 && red.y0 < white.y0 - 5 && red.y1 > white.y1 + 5)
})

test('text: 行ごとの色と、行の並び', () => {
  const comp = one({
    width: 400,
    height: 300,
    background: gray,
    fonts,
    render: () => text([{ text: 'AAA', color: '#ff0000' }, { text: 'BBB', color: '#00ff00' }], { font: 'Test', size: 80, weight: 900 }),
  })
  const s = shoot(comp, {}, 0, assets)
  const red = scan(s, isRed)
  const green = scan(s, isGreen)
  assert.ok(red.count > 500 && green.count > 500)
  assert.ok(red.cy < green.cy, '1 行目が上')
  assert.ok(red.y1 < green.y0 + 4, '行が重ならない')
  // ブロック全体が置いた位置（中心）に収まる
  assert.ok(Math.abs((red.y0 + green.y1) / 2 - 150) < 20)
})

test('text: 文字列の中の改行も行を分ける', () => {
  const comp = one({ width: 400, height: 300, background: gray, fonts, render: () => text('AA\nBB', { font: 'Test', size: 80, weight: 900, color: '#ffffff' }) })
  const s = shoot(comp, {}, 0, assets)
  const w = scan(s, isWhite)
  assert.ok(w.height > 100, `2 行ぶんの高さ ${w.height}`)
})

test('text: align と位置', () => {
  const at = (align: 'left' | 'center' | 'right') =>
    scan(
      shoot(
        one({ width: 400, height: 100, background: gray, fonts, render: () => text('HI', { font: 'Test', size: 60, weight: 900, color: '#ffffff', x: 200, y: 50, align }) }),
        {},
        0,
        assets,
      ),
      isWhite,
    )
  const l = at('left')
  const c = at('center')
  const r = at('right')
  assert.ok(l.x0 >= 195 && l.x0 < 215, `left ${l.x0}`)
  assert.ok(Math.abs((c.x0 + c.x1) / 2 - 200) < 8, `center ${(c.x0 + c.x1) / 2}`)
  assert.ok(r.x1 <= 205 && r.x1 > 185, `right ${r.x1}`)
})

test('text: shrinkToFit は maxWidth に収める。指定が無ければ縮めない', () => {
  const make = (shrink: boolean) =>
    one({
      width: 800,
      height: 200,
      background: gray,
      fonts,
      render: () => text('HELLOHELLOHELLO', { font: 'Test', size: 100, weight: 900, color: '#ffffff', maxWidth: 300, shrinkToFit: shrink }),
    })
  const shrunk = scan(shoot(make(true), {}, 0, assets), isWhite)
  const free = scan(shoot(make(false), {}, 0, assets), isWhite)
  assert.ok(shrunk.width <= 306, `収まる ${shrunk.width}`)
  assert.ok(shrunk.width > 250, `縮めすぎない ${shrunk.width}`)
  assert.ok(free.width > 600, `縮めない ${free.width}`)
})

test('text: 断片・行・ノードの順に色を選び、断片内の改行も行を分ける', () => {
  const render = (lines: Parameters<typeof text>[0]) => shoot(one({
    width: 400, height: 240, fonts, background: gray,
    render: () => text(lines, { font: 'Test', weight: 900, size: 60, lineHeight: 1.3, color: '#00ff00' }),
  }), {}, 0, assets)
  const plain = render(['AAA', { text: 'BBB', color: '#ff0000' }, 'CCC'])
  const runs = render([
    { runs: [{ text: 'AAA' }] },
    { color: '#ff0000', runs: [{ text: 'BBB\n' }, { text: 'CCC', color: '#00ff00' }] },
  ])
  assert.deepEqual(runs.data, plain.data)
  const mixed = render([{ color: '#ff0000', runs: [{ text: 'A' }, { text: 'BB', color: '#ffffff' }, { text: 'C' }] }])
  const red = scan(mixed, isRed)
  const white = scan(mixed, isWhite)
  assert.ok(red.count > 500 && white.count > 500)
  assert.ok(red.x0 < white.x0 && red.x1 > white.x1)
})

test('text: 色の境目でも単色と同じ位置・幅で描き、縮小後の字幅で色を切り替える', () => {
  for (const align of ['left', 'center', 'right'] as const) {
    for (const behind of [true, false]) {
      const render = (lines: Parameters<typeof text>[0]) => shoot(one({
        width: 600, height: 150, fonts, background: '#000000',
        render: () => text(lines, {
          font: 'Test', size: 100, weight: 900, align, x: 300, maxWidth: 250, shrinkToFit: true,
          stroke: { width: 4, color: '#444444', behind }, shadow: { color: '#222222', y: 5 },
        }),
      }), {}, 0, assets)
      const plain = render('WIIWWW')
      const mixed = render([{ runs: [{ text: 'WII' }, { text: 'WWW', color: '#ff0000' }] }])
      const ink = (r: number) => r > 128
      const actual = scan(mixed, ink)
      const expected = scan(plain, ink)
      assert.equal(actual.x0, expected.x0)
      assert.equal(actual.width, expected.width)
      // Skia の単色とグラデーションで輪郭のアンチエイリアスに 1px の差が出る。
      assert.ok(Math.abs(actual.y0 - expected.y0) <= 1 && Math.abs(actual.y1 - expected.y1) <= 1)
      const white = scan(mixed, isWhite)
      const red = scan(mixed, isRed)
      assert.ok(white.count > 100 && red.count > 100 && white.x1 < red.x0)
      assert.ok(red.width > 1.5 * white.width)
    }
  }
})

test('text: 影は縁取りの外形から落ちる', () => {
  const comp = one({
    width: 400,
    height: 300,
    background: '#ffffff',
    fonts,
    render: () =>
      text('H', { font: 'Test', size: 100, weight: 900, color: '#ff0000', y: 120, shadow: { y: 40, blur: 0, color: '#000000' } }),
  })
  const s = shoot(comp, {}, 0, assets)
  const red = scan(s, isRed)
  const dark = scan(s, isDark)
  assert.ok(dark.count > 300, '影が出る')
  assert.ok(dark.y1 > red.y1 + 25, `影は下へずれる ${dark.y1} vs ${red.y1}`)
})

test('text: 拡大は置いた位置を中心にする', () => {
  const at = (scale: number) =>
    scan(
      shoot(
        one({ width: 400, height: 200, background: gray, fonts, render: () => text('H', { font: 'Test', size: 60, weight: 900, color: '#ffffff', scale }) }),
        {},
        0,
        assets,
      ),
      isWhite,
    )
  const a = at(1)
  const b = at(2)
  assert.ok(Math.abs(b.height / a.height - 2) < 0.1)
  assert.ok(Math.abs((a.x0 + a.x1) / 2 - (b.x0 + b.x1) / 2) <= 2)
  assert.ok(Math.abs((a.y0 + a.y1) / 2 - (b.y0 + b.y1) / 2) <= 2)
})

test('image: 画像がないとき、代わりの枠（グラデーション）を出す', () => {
  const comp: Composition<object> = one({ width: 100, height: 100, render: () => image('no-such.png', { alt: '' }) })
  const s = shoot(comp, {}, 0, noAssets)
  const [r, g, b] = s.px(50, 50)
  assert.ok(r > 10 && b > 30, `代わりの枠の色 ${r},${g},${b}`)
  // 角は上が明るく下が暗いグラデーション
  assert.ok(s.px(5, 5)[2] > s.px(95, 95)[2])
})

test('path: viewBox を枠いっぱいに写して塗り、縁取りと影を付けられる', () => {
  // 0〜100 の正方形の左半分（0,0 から 50,100）を、枠 (20,20) 100×100 に写す。
  const half = 'M0 0H50V100H0Z'
  const comp = one({
    width: 200,
    height: 200,
    render: () => path(half, { x: 20, y: 20, width: 100, height: 100, viewBox: [100, 100], fill: '#ff0000' }),
  })
  const s = shoot(comp, {}, 0)
  const bb = scan(s, isRed)
  assert.deepEqual([bb.x0, bb.y0, bb.width, bb.height], [20, 20, 50, 100])
  // viewBox が無ければ枠の左上を原点にした px のまま。縁取りだけでも描ける。
  const line = one({ width: 100, height: 100, render: () => path('M10 50H90', { stroke: { width: 10, color: '#00ff00' } }) })
  assert.ok(isGreen(...(shoot(line, {}, 0).px(50, 50).slice(0, 3) as [number, number, number])))
  // 影は形の外に落ちる。
  const shadowed = one({
    width: 100,
    height: 100,
    render: () => path('M40 20H60V40H40Z', { fill: '#ffffff', shadow: { y: 20, color: '#ff0000' } }),
  })
  const [r, g, b] = shoot(shadowed, {}, 0).px(50, 50)
  assert.ok(r > 200 && g < 60 && b < 60, `影の色 ${r},${g},${b}`)
})
