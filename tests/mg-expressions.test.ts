// MG の表現（重ね方・マスク・字間・線の進み・放射グラデーション）。コマの画素で確かめる。
import { before, test } from 'node:test'
import assert from 'node:assert/strict'
import { fileURLToPath } from 'node:url'
import { composition, group, interpolate, path, radialGradient, rect, seq, text } from '../src/index.ts'
import type { AssetStore } from '../src/index.ts'
import { loadAssets, nodePlatform } from '../src/node.ts'
import { pathLength } from '../src/path-length.ts'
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

const near = (got: readonly number[], want: readonly number[], tol = 3) => {
  want.forEach((w, i) => assert.ok(Math.abs((got[i] as number) - w) <= tol, `${got.slice(0, 3)} は ${want} に近い`))
}
const isWhite = (r: number, g: number, b: number) => r > 235 && g > 235 && b > 235
const isRed = (r: number, g: number, b: number) => r > 200 && g < 60 && b < 60
const isGreen = (r: number, g: number, b: number) => g > 200 && r < 60 && b < 60

test('blend: screen・multiply・add で下の絵と混ざる（指定が無ければ上書き）', () => {
  const stack = (blend?: 'screen' | 'multiply' | 'add', top = '#00ff00', base = '#ff0000') =>
    shoot(one({
      width: 40, height: 20,
      render: () => [
        rect({ x: 0, y: 0, width: 30, height: 20, fill: base }),
        group([rect({ x: 10, y: 0, width: 30, height: 20, fill: top })], blend ? { blend } : {}),
      ],
    }), {}, 0)
  // 重なり (20,10)・上だけ (35,10)・下だけ (5,10)
  near(stack().px(20, 10), [0, 255, 0])
  near(stack('screen').px(20, 10), [255, 255, 0])
  near(stack('screen').px(35, 10), [0, 255, 0])
  near(stack('screen').px(5, 10), [255, 0, 0])
  near(stack('multiply', '#ff8080', '#8080ff').px(20, 10), [128, 64, 128])
  near(stack('add', '#004080', '#804000').px(20, 10), [128, 128, 128])
  // 足すと 255 で止まる
  near(stack('add', '#ff8000', '#ff8000').px(20, 10), [255, 255, 0])
})

test('blend: 組み合わせた画像・入れ子の群れ・不透明度でも 1 枚に畳んでから重ねる', () => {
  // 群れの中の 2 枚が重なっても、群れ全体で 1 回だけ下の絵と混ざる（screen を 2 度かけない）
  const comp = one({
    width: 20, height: 10, background: '#400000',
    render: () => group([
      rect({ width: 20, height: 10, fill: '#004000' }),
      rect({ width: 20, height: 10, fill: '#004000' }),
    ], { blend: 'screen' }),
  })
  near(shoot(comp, {}, 0).px(5, 5), [64, 64, 0])
  // opacity と併用できる
  const half = one({
    width: 20, height: 10,
    render: () => group([rect({ fill: '#ffffff' })], { blend: 'add', opacity: 0.5 }),
  })
  near(shoot(half, {}, 0).px(5, 5), [128, 128, 128], 2)
})

test('mask: 文字・形の外を切り抜く（maskInvert で反転）', () => {
  const plain = one({ width: 200, height: 100, fonts, render: () => rect({ fill: '#ff0000' }) })
  const full = scan(shoot(plain, {}, 0, assets), isRed)
  assert.equal(full.count, 200 * 100)

  const masked = one({
    width: 200, height: 100, fonts,
    render: () => rect({ fill: '#ff0000', mask: text('MG', { font: 'Test', size: 80, x: 100, y: 50 }) }),
  })
  const s = shoot(masked, {}, 0, assets)
  const red = scan(s, isRed)
  assert.ok(red.count > 800 && red.count < full.count * 0.6, `文字の形だけ残る ${red.count}`)
  assert.ok(red.x0 > 20 && red.x1 < 180, `文字の外は切れる ${red.x0}..${red.x1}`)
  near(s.px(2, 2), [0, 0, 0])
  // 切り抜いた穴の下には、下の絵（背景）が見える
  const onBg = one({
    width: 200, height: 100, fonts, background: '#0000ff',
    render: () => rect({ fill: '#ff0000', mask: text('MG', { font: 'Test', size: 80, x: 100, y: 50 }) }),
  })
  near(shoot(onBg, {}, 0, assets).px(2, 2), [0, 0, 255])

  // 形（path）の反転: 円の中だけ抜ける
  const hole = one({
    width: 100, height: 100,
    render: () => rect({ fill: '#ff0000', mask: path('M20 50A30 30 0 1 1 80 50A30 30 0 1 1 20 50Z', { fill: '#fff' }), maskInvert: true }),
  })
  const h = shoot(hole, {}, 0)
  near(h.px(50, 50), [0, 0, 0])
  near(h.px(5, 5), [255, 0, 0])
  const keep = one({
    width: 100, height: 100,
    render: () => rect({ fill: '#ff0000', mask: path('M20 50A30 30 0 1 1 80 50A30 30 0 1 1 20 50Z', { fill: '#fff' }) }),
  })
  near(shoot(keep, {}, 0).px(50, 50), [255, 0, 0])
  near(shoot(keep, {}, 0).px(5, 5), [0, 0, 0])
})

test('mask: 群れ（子ごと）を切り、マスクの透明度（アルファ）に比例して透ける', () => {
  const comp = one({
    width: 100, height: 40,
    render: () => group(
      [rect({ x: 0, width: 50, fill: '#ff0000' }), rect({ x: 50, width: 50, fill: '#00ff00' })],
      { mask: rect({ x: 20, y: 10, width: 60, height: 20, fill: '#ffffff', opacity: 0.5 }) },
    ),
  })
  const s = shoot(comp, {}, 0)
  near(s.px(35, 20), [128, 0, 0], 3)
  near(s.px(65, 20), [0, 128, 0], 3)
  near(s.px(10, 20), [0, 0, 0])
  near(s.px(35, 5), [0, 0, 0])
})

test('mask: 拡大・回転しても、マスクはそのものと同じ動きをする', () => {
  const comp = one({
    width: 100, height: 100,
    render: () => group(
      [rect({ x: 0, y: 0, width: 100, height: 100, fill: '#ff0000' })],
      { scale: 0.5, mask: rect({ x: 0, y: 0, width: 50, height: 100, fill: '#fff' }) },
    ),
  })
  const bb = scan(shoot(comp, {}, 0), isRed)
  // 100 四方を 0.5 倍すると 25..75。その左半分 25..50 が残る
  assert.ok(Math.abs(bb.x0 - 25) <= 1 && Math.abs(bb.x1 - 49) <= 1, `${bb.x0}..${bb.x1}`)
  assert.ok(Math.abs(bb.y0 - 25) <= 1 && Math.abs(bb.y1 - 74) <= 1, `${bb.y0}..${bb.y1}`)
})

test('text letterSpacing: 字と字の間が開く・詰まる（等幅でなくても）', () => {
  const width = (letterSpacing?: number, extra: Record<string, unknown> = {}) =>
    scan(shoot(one({
      width: 400, height: 100, fonts,
      render: () => text('MIX', { font: 'Test', size: 50, x: 200, y: 50, ...(letterSpacing === undefined ? {} : { letterSpacing }), ...extra }),
    }), {}, 0, assets), isWhite)
  const base = width()
  assert.ok(base.count > 500)
  assert.equal(width(0).width, base.width, '0 は指定なしと同じ')
  // 3 文字なら間は 2 つ
  assert.ok(Math.abs(width(20).width - (base.width + 40)) <= 2, `${width(20).width} vs ${base.width + 40}`)
  assert.ok(Math.abs(width(-3).width - (base.width - 6)) <= 2)
  // 字の形は変わらない（面積はほぼ同じ）
  assert.ok(Math.abs(width(20).count - base.count) / base.count < 0.03)
  // 中央に置いたまま、左右に同じだけ広がる
  const a = width()
  const b = width(20)
  assert.ok(Math.abs((a.x0 + a.x1) - (b.x0 + b.x1)) <= 3, `中心が動く ${a.x0 + a.x1} → ${b.x0 + b.x1}`)
})

test('text letterSpacing: 縮小・字送り・縁取り・色の断片と一緒に使える', () => {
  const make = (extra: Record<string, unknown>, lines: Parameters<typeof text>[0] = 'MIXMIX') =>
    scan(shoot(one({
      width: 400, height: 100, fonts,
      render: () => text(lines, { font: 'Test', size: 50, x: 200, y: 50, letterSpacing: 10, ...extra }),
    }), {}, 0, assets), isWhite)
  const wide = make({})
  assert.ok(wide.width > 200)
  // maxWidth に収まるまで、字間ごと縮む
  const fit = make({ maxWidth: 150, shrinkToFit: true })
  assert.ok(fit.width <= 152 && fit.width >= 120, `縮んだ幅 ${fit.width}`)
  // 字送り: 出し始めの位置は字数に関わらず変わらない（字間があっても配置は先に決まる）
  const reveal = (n: number) => make({ visibleChars: n })
  assert.equal(reveal(0).count, 0)
  assert.ok(reveal(1).count > 0)
  assert.equal(reveal(1).x0, reveal(3).x0)
  assert.equal(reveal(6).width, wide.width)
  // 色の断片をまたいでも間隔は同じ
  const runs = make({}, [{ runs: [{ text: 'MIX', color: '#ffffff' }, { text: 'MIX', color: '#ffffff' }] }])
  assert.equal(runs.width, wide.width)
  // 縁取り（赤）は字間を空けても字ごとについてくる
  const stroked = shoot(one({
    width: 400, height: 100, fonts,
    render: () => text('MIX', { font: 'Test', size: 50, x: 200, y: 50, letterSpacing: 30, stroke: { width: 8, color: '#ff0000' } }),
  }), {}, 0, assets)
  assert.ok(scan(stroked, isRed).count > 300)
  assert.ok(scan(stroked, isWhite).count > 300)
})

test('path stroke.progress: 始点から割合だけ描く', () => {
  const line = (progress?: number) =>
    scan(shoot(one({
      width: 200, height: 40,
      render: () => path('M10 20H190', { stroke: { width: 10, color: '#00ff00', ...(progress === undefined ? {} : { progress }) } }),
    }), {}, 0), isGreen)
  assert.equal(line(0).count, 0, '0 は何も描かない')
  assert.ok(Math.abs(line(0.5).x1 - 100) <= 1, `${line(0.5).x1}`)
  assert.equal(line(0.5).x0, 10)
  assert.ok(Math.abs(line(0.25).x1 - 55) <= 1)
  assert.equal(line(1).x1, 189)
  assert.deepEqual(line(1), line(), '1 は指定なしと同じ')
  assert.deepEqual(line(2), line(), '1 を超えても全部')
})

test('path stroke.progress: 複数の線は続けて数え、曲線・円弧は長さで進む', () => {
  // 2 本（長さ 100 ずつ）。0.75 なら、1 本目は全部、2 本目は半分
  const two = shoot(one({
    width: 200, height: 100,
    render: () => path('M10 20H110M10 80H110', { stroke: { width: 6, color: '#00ff00', progress: 0.75 } }),
  }), {}, 0)
  const top = scan({ ...two, height: 50 }, isGreen)
  assert.equal(top.x1, 109)
  const bottom = scan({ ...two, data: two.data.slice(50 * 200 * 4), height: 50 }, isGreen)
  assert.ok(Math.abs(bottom.x1 - 60) <= 1, `${bottom.x1}`)

  // 円（円弧 2 つ）。半周で止めると、上半分だけが描かれる（始点は左端 → 上を回る）
  const ring = shoot(one({
    width: 120, height: 120,
    render: () => path('M10 60A50 50 0 1 1 110 60A50 50 0 1 1 10 60Z', { stroke: { width: 8, color: '#00ff00', progress: 0.5 } }),
  }), {}, 0)
  const half = scan(ring, isGreen)
  assert.ok(half.y1 < 66, `下半分は描かない ${half.y1}`)
  assert.ok(half.y0 <= 10 && half.x0 <= 8 && half.x1 >= 111)
})

test('path stroke.progress: 時間の関数（seq・interpolate）で伸びる', () => {
  const comp = composition<Record<string, never>>({
    width: 200, height: 40, fps: 30, duration: 30,
    render: () => seq(30, (f) => path('M10 20H190', {
      stroke: { width: 10, color: '#00ff00', progress: interpolate(f, [0, 29], [0, 1]) },
    })),
  })
  const ends = [0, 10, 20, 29].map((f) => scan(shoot(comp, {}, f), isGreen))
  assert.equal(ends[0]?.count, 0)
  for (let i = 1; i < ends.length; i++) assert.ok((ends[i]?.x1 as number) > (ends[i - 1]?.x1 as number), `伸びる ${ends.map((e) => e.x1)}`)
  assert.equal(ends[3]?.x1, 189)
})

test('pathLength: 直線・折れ線・円弧・曲線・相対指定・閉じた線の長さ', () => {
  const close = (got: number, want: number, tol = 0.3) => assert.ok(Math.abs(got - want) <= tol, `${got} vs ${want}`)
  close(pathLength('M0 0H100'), 100, 1e-9)
  close(pathLength('M0 0L30 40'), 50, 1e-9)
  close(pathLength('M0 0h10v10h-10z'), 40, 1e-9)
  close(pathLength('M0 0H10M0 5H20'), 30, 1e-9)
  close(pathLength('M0 0 10 0 10 10'), 20, 1e-9)
  // 円: 2πr
  close(pathLength('M0 50A50 50 0 1 1 100 50A50 50 0 1 1 0 50Z'), 2 * Math.PI * 50)
  // 圧縮した円弧のフラグ（SVG の最小の書き方）
  close(pathLength('M0 50a50 50 0 11100 0a50 50 0 11-100 0'), 2 * Math.PI * 50)
  // 3 次ベジェで書いた四分円（κ = 0.5523）
  close(pathLength('M50 0C77.6 0 100 22.4 100 50'), (Math.PI * 50) / 2, 0.2)
  // 2 次ベジェ（放物線の弧長）: M0 0 Q50 100 100 0 → 約 147.89
  close(pathLength('M0 0Q50 100 100 0'), 147.894, 0.1)
  // なめらかな続き（S・T）
  assert.ok(pathLength('M0 0C10 20 20 20 30 0S50 -20 60 0') > 60)
  assert.ok(pathLength('M0 0Q10 10 20 0T40 0') > 40)
  assert.equal(pathLength(''), 0)
})

test('radial gradient: 中心から外へ。中心・半径・内側を枠の割合で決める', () => {
  const fillAt = (g: ReturnType<typeof radialGradient>) =>
    shoot(one({ width: 100, height: 100, render: () => rect({ fill: g }) }), {}, 0)
  // 半径 0.5（半対角線 70.7 の半分 ≒ 35）で白 → 赤
  const s = fillAt(radialGradient([[0, '#ffffff'], [1, '#ff0000']], { radius: 0.5 }))
  near(s.px(50, 50), [255, 255, 255], 6)
  near(s.px(2, 2), [255, 0, 0])
  const mid = s.px(50 + 17, 50)
  assert.ok(mid[1] > 90 && mid[1] < 170, `半径の半分で中間 ${mid}`)
  // 既定は中心 [0.5, 0.5]・半径 1（角まで）
  const dflt = fillAt(radialGradient([[0, '#ffffff'], [1, '#000000']]))
  assert.ok(dflt.px(50, 50)[0] > 240)
  assert.ok(dflt.px(2, 2)[0] < 20)
  assert.ok(Math.abs(dflt.px(75, 50)[0] - dflt.px(50, 75)[0]) <= 2, '縦横に同じ広がり（円）')
  // 中心をずらす
  const moved = fillAt(radialGradient([[0, '#ffffff'], [1, '#000000']], { center: [0, 0.5], radius: 0.5 }))
  assert.ok(moved.px(0, 50)[0] > 240)
  assert.ok(moved.px(99, 50)[0] < 5)
  // 内側の半径: 内側は最初の色のまま
  const inner = fillAt(radialGradient([[0, '#ffffff'], [1, '#000000']], { radius: 0.6, inner: 0.3 }))
  near(inner.px(50 + 10, 50), [255, 255, 255], 2)
  const ring = inner.px(50 + 30, 50)
  assert.ok(ring[0] > 40 && ring[0] < 215, `輪の途中 ${ring}`)
  near(inner.px(2, 2), [0, 0, 0], 3)
})

test('radial gradient: path の塗りと縁取りに使える（枠は path の枠）', () => {
  const fillPath = shoot(one({
    width: 200, height: 100,
    render: () => path('M0 0H100V100H0Z', {
      x: 100, y: 0, width: 100, height: 100, viewBox: [100, 100],
      fill: radialGradient([[0, '#ffffff'], [1, '#ff0000']], { radius: 0.5 }),
    }),
  }), {}, 0)
  near(fillPath.px(150, 50), [255, 255, 255], 6)
  near(fillPath.px(102, 2), [255, 0, 0])
  near(fillPath.px(50, 50), [0, 0, 0])

  const strokePath = shoot(one({
    width: 200, height: 40,
    render: () => path('M0 20H200', {
      stroke: { width: 10, color: radialGradient([[0, '#00ffff'], [1, '#ff00ff']], { radius: 0.5 }) },
    }),
  }), {}, 0)
  const centre = strokePath.px(100, 20)
  const edge = strokePath.px(3, 20)
  assert.ok(centre[1] > 200 && centre[0] < 40, `中心は水色 ${centre}`)
  assert.ok(edge[0] > 200 && edge[1] < 40, `端は紫 ${edge}`)
})

test('radial gradient: 文字の塗りと縁取りは色のまま（既存の見た目を変えない）', () => {
  const s = shoot(one({
    width: 200, height: 100, fonts,
    render: () => text('A', { font: 'Test', size: 80, x: 100, y: 50, color: '#ffffff', stroke: { width: 6, color: '#ff0000' } }),
  }), {}, 0, assets)
  assert.ok(scan(s, isWhite).count > 500)
  assert.ok(scan(s, isRed).count > 100)
})
