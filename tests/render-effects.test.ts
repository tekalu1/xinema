// 非等方スケール・縦書き・EffectNode（画面仕上げ）・高速 grain/glow/rgb・動的 fonts の単体試験。
import { before, test } from 'node:test'
import assert from 'node:assert/strict'
import { fileURLToPath } from 'node:url'
import { createCanvas, ImageData } from '@napi-rs/canvas'
import { composition, compositionFonts, effect, group, linearGradient, rect, text } from '../src/index.ts'
import type { AssetStore, FontSpec } from '../src/index.ts'
import { loadAssets, nodePlatform } from '../src/node.ts'
import { scan, shoot } from './helpers/pixels.ts'

const FONT = fileURLToPath(new URL('./fixtures/XinemaTestSans-Black.ttf', import.meta.url))
const fonts = [{ family: 'Test', src: FONT, weight: 900 }]

const one = <P>(c: Omit<Parameters<typeof composition<P>>[0], 'duration' | 'fps'>) =>
  composition<P>({ fps: 30, duration: 1, ...c })

let assets: AssetStore
before(async () => {
  const probe = one({ width: 10, height: 10, fonts, render: () => rect({ fill: '#000' }) })
  const loaded = await loadAssets(probe, {}, nodePlatform)
  assert.deepEqual(loaded.failures, [])
  assets = loaded
})

const isWhite = (r: number, g: number, b: number) => r > 220 && g > 220 && b > 220
const isRed = (r: number, g: number, b: number) => r > 200 && g < 60 && b < 60
const isGreen = (r: number, g: number, b: number) => g > 200 && r < 60 && b < 60

test('scale [sx, sy]: 縦と横を別の倍率で拡大・縮小できる（数値は従来どおり等方）', () => {
  const base = { x: 40, y: 40, width: 20, height: 20, fill: '#ff0000' }
  const stretched = shoot(one({ width: 120, height: 120, render: () => rect({ ...base, scale: [3, 0.5] }) }), {}, 0)
  const bb = scan(stretched, isRed)
  assert.deepEqual([bb.x0, bb.y0, bb.width, bb.height], [20, 45, 60, 10])

  const iso = shoot(one({ width: 120, height: 120, render: () => rect({ ...base, scale: 2 }) }), {}, 0)
  const isoTuple = shoot(one({ width: 120, height: 120, render: () => rect({ ...base, scale: [2, 2] }) }), {}, 0)
  assert.deepEqual(iso.data, isoTuple.data)
})

test('TextNode.vertical: 1 字ずつ縦に積み、長音・括弧は 90° 回転する', () => {
  const horiz = scan(shoot(one({
    width: 300, height: 300, fonts,
    render: () => text('ABCD', { font: 'Test', size: 40, x: 150, y: 150 }),
  }), {}, 0, assets), isWhite)
  const vert = scan(shoot(one({
    width: 300, height: 300, fonts,
    render: () => text('ABCD', { font: 'Test', size: 40, x: 150, y: 150, vertical: true }),
  }), {}, 0, assets), isWhite)
  assert.ok(horiz.width > horiz.height, `横書きは横長 ${horiz.width}x${horiz.height}`)
  assert.ok(vert.height > vert.width * 2, `縦書きは縦長 ${vert.width}x${vert.height}`)
  assert.ok(Math.abs((vert.y0 + vert.y1) / 2 - 150) < 15, 'align: center は縦の中心に揃う')

  // 長音（-）は 90° 回転して縦長になる
  const dashH = scan(shoot(one({
    width: 120, height: 120, fonts,
    render: () => text('-', { font: 'Test', size: 80, x: 60, y: 60 }),
  }), {}, 0, assets), isWhite)
  const dashV = scan(shoot(one({
    width: 120, height: 120, fonts,
    render: () => text('-', { font: 'Test', size: 80, x: 60, y: 60, vertical: true }),
  }), {}, 0, assets), isWhite)
  assert.ok(dashH.width > dashH.height, `横のハイフンは横長 ${dashH.width}x${dashH.height}`)
  assert.ok(dashV.height > dashV.width, `縦書きのハイフンは回転して縦長 ${dashV.width}x${dashV.height}`)
})

test('TextNode.vertical: 複数行は右から左に並び、align・visibleChars・runs・stroke・shrinkToFit が効く', () => {
  // 複数行: 1 行目（赤）が右、2 行目（緑）が左
  const multi = shoot(one({
    width: 300, height: 300, fonts,
    render: () => text([{ text: 'AA', color: '#ff0000' }, { text: 'BB', color: '#00ff00' }], {
      font: 'Test', size: 50, x: 150, y: 150, vertical: true,
    }),
  }), {}, 0, assets)
  const red = scan(multi, isRed)
  const green = scan(multi, isGreen)
  assert.ok(red.count > 200 && green.count > 200)
  assert.ok(red.x0 > green.x1, `1 行目(赤 ${red.x0})が 2 行目(緑 ${green.x1})より右`)

  // align: left は y から下へ、right は y まで上へ
  const topAlign = scan(shoot(one({
    width: 200, height: 300, fonts,
    render: () => text('AAA', { font: 'Test', size: 40, x: 100, y: 150, align: 'left', vertical: true }),
  }), {}, 0, assets), isWhite)
  const botAlign = scan(shoot(one({
    width: 200, height: 300, fonts,
    render: () => text('AAA', { font: 'Test', size: 40, x: 100, y: 150, align: 'right', vertical: true }),
  }), {}, 0, assets), isWhite)
  assert.ok(topAlign.y0 >= 145 && topAlign.y1 > 240, `left は下に伸びる ${topAlign.y0}..${topAlign.y1}`)
  assert.ok(botAlign.y1 <= 155 && botAlign.y0 < 60, `right は上に伸びる ${botAlign.y0}..${botAlign.y1}`)

  // visibleChars: 先頭字の位置が変わらずに増える
  const rev = (visibleChars: number) => scan(shoot(one({
    width: 200, height: 300, fonts,
    render: () => text('ABCD', { font: 'Test', size: 40, x: 100, y: 150, vertical: true, visibleChars }),
  }), {}, 0, assets), isWhite)
  assert.equal(rev(0).count, 0)
  assert.ok(rev(1).count > 0)
  assert.equal(rev(1).y0, rev(3).y0)
  assert.ok(rev(3).y1 > rev(1).y1 + 50)

  // runs + stroke
  const runs = shoot(one({
    width: 200, height: 300, fonts,
    render: () => text([{ runs: [{ text: 'A', color: '#ff0000' }, { text: 'B', color: '#00ff00' }] }], {
      font: 'Test', size: 50, x: 100, y: 150, vertical: true, stroke: { width: 8, color: '#ffffff' },
    }),
  }), {}, 0, assets)
  const rRun = scan(runs, isRed)
  const gRun = scan(runs, isGreen)
  assert.ok(rRun.y1 < gRun.y0, '1 文字目が上、2 文字目が下')
  assert.ok(scan(runs, isWhite).count > 100, '縁取りが描かれる')

  // shrinkToFit + maxWidth
  const shrunk = scan(shoot(one({
    width: 200, height: 400, fonts,
    render: () => text('ABCDEFGH', { font: 'Test', size: 60, x: 100, y: 200, vertical: true, maxWidth: 180, shrinkToFit: true }),
  }), {}, 0, assets), isWhite)
  assert.ok(shrunk.height <= 185, `maxWidth に収まる ${shrunk.height}`)
})

test('EffectNode: vignette・bloom・grain・chroma・slices・flash・blur が画面に掛かり、順序と不透明度を守る', () => {
  // vignette: 端が暗く、中央は元の明るさを保つ
  const vig = shoot(one({
    width: 120, height: 80, background: '#c0c0c0',
    render: () => effect({ vignette: 0.9 }),
  }), {}, 0)
  assert.ok(vig.px(60, 40)[0] > 180, `中央は明るい ${vig.px(60, 40)}`)
  assert.ok(vig.px(2, 2)[0] < 80, `角は暗い ${vig.px(2, 2)}`)

  // bloom: 明るい箱の周囲へ光がにじむ
  const noBloom = shoot(one({
    width: 160, height: 120, background: '#000000',
    render: () => rect({ x: 60, y: 40, width: 40, height: 40, fill: '#ffffff' }),
  }), {}, 0)
  const withBloom = shoot(one({
    width: 160, height: 120, background: '#000000',
    render: () => [rect({ x: 60, y: 40, width: 40, height: 40, fill: '#ffffff' }), effect({ bloom: 0.9, bloomRadius: 6 })],
  }), {}, 0)
  assert.equal(noBloom.px(52, 60)[0], 0)
  assert.ok(withBloom.px(52, 60)[0] > 20, `bloom が外へにじむ ${withBloom.px(52, 60)}`)

  // chroma: 赤が左・青が右にずれる
  const chr = shoot(one({
    width: 100, height: 60, background: '#000000',
    render: () => [rect({ x: 30, y: 10, width: 40, height: 40, fill: '#ffffff' }), effect({ chroma: 6 })],
  }), {}, 0)
  assert.ok(chr.px(27, 30)[0] > 200 && chr.px(27, 30)[2] < 20, `左端に赤 ${chr.px(27, 30)}`)
  assert.ok(chr.px(73, 30)[2] > 200 && chr.px(73, 30)[0] < 20, `右端に青 ${chr.px(73, 30)}`)

  // grain: 決定論的で、別のフレーム（24fps 切替後）では変わる
  const gComp = one({ width: 80, height: 60, background: '#808080', render: () => effect({ grain: 0.5 }) })
  assert.deepEqual(shoot(gComp, {}, 0).data, shoot(gComp, {}, 0).data)
  assert.notDeepEqual(shoot(gComp, {}, 0).data, shoot(gComp, {}, 2).data)

  // slices: 縦の線が横にずれる（決定論的）
  const sComp = one({
    width: 120, height: 80, background: '#000000',
    render: () => [rect({ x: 50, y: 0, width: 20, height: 80, fill: '#ffffff' }), effect({ slices: 1 })],
  })
  const s0 = shoot(sComp, {}, 0)
  assert.deepEqual(s0.data, shoot(sComp, {}, 0).data)
  assert.notDeepEqual(s0.data, shoot(sComp, {}, 1).data)

  // flash: 全画面に色が乗る
  const fl = shoot(one({
    width: 40, height: 40, background: '#000000',
    render: () => effect({ flash: 0.5, flashColor: '#ff0000' }),
  }), {}, 0)
  assert.ok(Math.abs(fl.px(20, 20)[0] - 128) <= 3 && fl.px(20, 20)[1] === 0)

  // blur: 境界がぼける
  const bl = shoot(one({
    width: 100, height: 60, background: '#000000',
    render: () => [rect({ x: 0, y: 0, width: 50, height: 60, fill: '#ffffff' }), effect({ blur: 6 })],
  }), {}, 0)
  assert.ok(bl.px(53, 30)[0] > 10 && bl.px(53, 30)[0] < 240, `境界がぼける ${bl.px(53, 30)}`)

  // 順序: EffectNode より後に描いたノードには掛からない
  const layered = shoot(one({
    width: 60, height: 40, background: '#000000',
    render: () => [
      rect({ x: 0, y: 0, width: 30, height: 40, fill: '#0000ff' }),
      effect({ flash: 1, flashColor: '#ffffff' }),
      rect({ x: 30, y: 0, width: 30, height: 40, fill: '#00ff00' }),
    ],
  }), {}, 0)
  assert.deepEqual(layered.px(10, 20), [255, 255, 255, 255])
  assert.deepEqual(layered.px(45, 20), [0, 255, 0, 255])

  // opacity: 0 は無変化、0.5 は半分
  const op0 = shoot(one({ width: 40, height: 40, background: '#204060', render: () => effect({ flash: 1, opacity: 0 }) }), {}, 0)
  assert.deepEqual(op0.px(20, 20), [0x20, 0x40, 0x60, 255])
  const opHalf = shoot(one({ width: 40, height: 40, background: '#000000', render: () => effect({ flash: 1, opacity: 0.5 }) }), {}, 0)
  assert.ok(Math.abs(opHalf.px(20, 20)[0] - 128) <= 3)
})

test('EffectNode: 大きいぼかしは縮めて掛けても、全解像度で掛けた絵とほぼ同じ', () => {
  const scene = [
    rect({ x: 0, y: 0, width: 160, height: 120, fill: linearGradient(120, [[0, '#203050'], [1, '#c060e0']]) }),
    rect({ x: 40, y: 30, width: 60, height: 50, fill: '#ffffff' }),
    rect({ x: 120, y: 0, width: 3, height: 120, fill: '#ffd54a' }),
  ]
  const comp = (fx: number) => one({ width: 320, height: 240, render: () => (fx ? [...scene, effect({ blur: fx })] : scene) })
  const sharp = shoot(comp(0), {}, 0)
  for (const radius of [8, 24]) {
    const full = createCanvas(320, 240)
    const ctx = full.getContext('2d')
    // 画面の外は、縁の画素が続くものとしてぼかす。
    const m = radius * 4
    const wide = new ImageData(320 + m * 2, 240 + m * 2)
    for (let y = 0; y < wide.height; y++) {
      for (let x = 0; x < wide.width; x++) {
        const from = (Math.min(239, Math.max(0, y - m)) * 320 + Math.min(319, Math.max(0, x - m))) * 4
        wide.data.set(sharp.data.subarray(from, from + 4), (y * wide.width + x) * 4)
      }
    }
    const copy = createCanvas(wide.width, wide.height)
    copy.getContext('2d').putImageData(wide, 0, 0)
    ctx.filter = `blur(${radius}px)`
    ctx.drawImage(copy, -m, -m)
    const want = full.data()
    const got = shoot(comp(radius), {}, 0).data
    let sum = 0
    let max = 0
    for (let i = 0; i < got.length; i++) {
      const d = Math.abs(got[i]! - want[i]!)
      sum += d
      if (d > max) max = d
    }
    assert.ok(sum / got.length < 2, `blur ${radius}: 差の平均 ${(sum / got.length).toFixed(2)}`)
    assert.ok(max < 24, `blur ${radius}: 差の最大 ${max}`)
  }
})

test('ノード単位の grain・rgb は透明領域を汚さず、背後の絵をそのまま見せる', () => {
  const s = shoot(one({
    width: 100, height: 60, background: '#004488',
    render: () => group([rect({ x: 0, y: 0, width: 40, height: 60, fill: linearGradient(90, [[0, '#808080'], [1, '#c0c0c0']]) })], { grain: 50, rgb: 4 }),
  }), {}, 0)
  // ノードの外（x=70）は背景色のまま
  assert.deepEqual(s.px(70, 30), [0, 0x44, 0x88, 255])
})

test('composition.fonts: props に応じて読み込むフォントを関数で選べる', async () => {
  const loaded: string[] = []
  const comp = one<{ useFont: boolean }>({
    width: 20, height: 20,
    fonts: (p): readonly FontSpec[] => (p.useFont ? fonts : []),
    render: () => rect({ fill: '#000' }),
  })
  assert.equal(compositionFonts(comp, { useFont: false }).length, 0)
  assert.equal(compositionFonts(comp, { useFont: true }).length, 1)
  const platform = {
    ...nodePlatform,
    async loadFont(f: FontSpec) {
      loaded.push(f.family)
      return nodePlatform.loadFont(f)
    },
  }
  await loadAssets(comp, { useFont: false }, platform)
  assert.deepEqual(loaded, [])
  await loadAssets(comp, { useFont: true }, platform)
  assert.deepEqual(loaded, ['Test'])
})
