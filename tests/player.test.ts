// ブラウザー（Chrome headless）で createPlayer と <Preview> を確かめる。
// Chrome が見つからないときは飛ばす（CI の Linux には入っている）。ページは 1 回だけ開き、中で場面を順に走らせて結果をまとめて返す。
import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { build } from 'esbuild'
import { createCanvas } from '@napi-rs/canvas'
import { loadAssets, nodePlatform } from '../src/node.ts'
import { makeScene, sampleProps } from './helpers/scene.ts'
import { bgPng, scan, shoot, shotFromPng, ssim } from './helpers/pixels.ts'
import { findChrome, ROOT, runInChrome, type Served } from './helpers/chrome.ts'
import { hasFfmpeg, isBlue, isGreen, isRed, makeColorVideo } from './helpers/video.ts'

const FONT = join(ROOT, 'tests', 'fixtures', 'XinemaTestSans-Black.ttf')
const SEEK_FRAMES = [20, 160, 299]
const THRESHOLD = 0.97

const solidPng = (color: string): Buffer => {
  const c = createCanvas(16, 16)
  const ctx = c.getContext('2d')
  ctx.fillStyle = color
  ctx.fillRect(0, 0, 16, 16)
  return c.toBuffer('image/png')
}

// ページの中の道具。小さい場面（64×36・30fps）で、左半分を props.color で塗る。
const PRELUDE = `
import { composition, rect, image, video } from '/src/index.ts'
import { createPlayer, browserPlatform } from '/src/browser.ts'
export const wait = (ms) => new Promise((r) => setTimeout(r, ms))
export const busy = (ms) => { const t = performance.now(); while (performance.now() - t < ms); }
export const post = (o) => fetch('/result', { method: 'POST', body: JSON.stringify(o) })
export const small = (duration) => composition({
  width: 64, height: 36, fps: 30, background: '#000000',
  duration: (p) => p.frames ?? duration,
  render: (p) => { if (globalThis.__slow) busy(globalThis.__slow); return rect({ x: 0, y: 0, width: 32, height: 36, fill: p.color }) },
})
export const newCanvas = (comp) => { const c = document.createElement('canvas'); c.width = comp.width; c.height = comp.height; return c }
export const pixel = (canvas, x, y) => Array.from(canvas.getContext('2d').getImageData(x, y, 1, 1).data)
export const until = async (fn, ms) => { const t = performance.now(); while (performance.now() - t < ms) { if (fn()) return true; await wait(20) } return false }
export { composition, rect, image, video, createPlayer, browserPlatform }
`

const PLAYER_PAGE = `<!doctype html><meta charset="utf-8"><title>xinema player</title>
<script type="module">
import { wait, post, small, newCanvas, pixel, until, composition, rect, image, video, createPlayer, browserPlatform } from '/prelude.js'
import { makeScene, sampleProps } from '/tests/helpers/scene.ts'
const result = {}
try {
  {
    const comp = small(60), canvas = newCanvas(comp)
    const pl = createPlayer(canvas, comp, { color: '#ff0000' }, { playbackScale: 0.5 })
    await pl.ready
    const size = () => [canvas.width, canvas.height]
    result.scales = [size()]
    pl.play()
    result.scales.push(size())
    if (pixel(canvas, 8, 9)[0] !== 255 || pixel(canvas, 24, 9)[0] !== 0) throw Error('scaled content')
    pl.pause()
    result.scales.push(size())
    pl.seek(58)
    pl.play()
    if (!await until(() => !pl.playing, 3000)) throw Error('did not end')
    result.scales.push(size())
    pl.destroy()
  }
  // seek(n) の絵
  {
    const comp = makeScene('/font.ttf'); const props = sampleProps('/bg.png'); const canvas = newCanvas(comp)
    const pl = createPlayer(canvas, comp, props)
    await pl.ready
    result.seek = { failures: pl.failures.length, frames: {} }
    for (const f of ${JSON.stringify(SEEK_FRAMES)}) { pl.seek(f); result.seek.frames[f] = { frame: pl.frame, png: canvas.toDataURL('image/png') } }
    pl.destroy()
  }
  // 再生 → 止める → 再開
  {
    const comp = small(90); const pl = createPlayer(newCanvas(comp), comp, { color: '#ff0000' })
    const log = []; const ev = []
    pl.on('frame', (f) => log.push(f)); pl.on('play', (f) => ev.push('play' + f)); pl.on('pause', (f) => ev.push('pause' + f))
    await pl.ready
    pl.play(); await wait(500); pl.pause()
    const f1 = pl.frame; const n1 = log.length
    await wait(300)
    const held = pl.frame; const heldCount = log.length
    pl.play(); await wait(500); pl.pause()
    result.resume = { log, f1, n1, held, heldCount, ev, final: pl.frame }
    pl.destroy()
  }
  // ループ・ended・もう一度 play
  {
    const comp = small(12); const canvas = newCanvas(comp)
    const pl = createPlayer(canvas, comp, { color: '#ff0000' }, { loop: true })
    const log = []; let ended = 0
    pl.on('frame', (f) => log.push(f)); pl.on('ended', () => ended++)
    await pl.ready
    pl.play(); await wait(1200); pl.pause()
    result.loop = { log, ended, playing: pl.playing }
    pl.destroy()

    const pl2 = createPlayer(newCanvas(comp), comp, { color: '#ff0000' })
    const ev = []; let ended2 = 0
    pl2.on('ended', () => { ended2++; ev.push('ended') }); pl2.on('pause', () => ev.push('pause'))
    await pl2.ready
    pl2.play(); await until(() => ended2 > 0, 3000); await wait(400)
    const afterEnd = { ended: ended2, frame: pl2.frame, playing: pl2.playing }
    pl2.play()
    const restartFrame = pl2.frame; await until(() => ended2 > 1, 3000)
    result.once = { afterEnd, restartFrame, ended: ended2, ev }
    pl2.destroy()
  }
  // 描くのが重くても、時計どおりに進む（コマは飛ぶ）
  {
    const comp = small(240); const pl = createPlayer(newCanvas(comp), comp, { color: '#ff0000' })
    const log = []; pl.on('frame', (f) => log.push(f))
    await pl.ready
    globalThis.__slow = 100
    log.length = 0
    const t0 = performance.now(); pl.play(); await wait(1200)
    const t1 = performance.now(); const frame = pl.frame; pl.pause(); globalThis.__slow = 0
    result.heavy = { elapsed: (t1 - t0) / 1000, frame, log }
    pl.destroy()
  }
  // 読めない素材
  {
    const comp = composition({
      width: 64, height: 36, fps: 30, duration: 10, background: '#000000',
      fonts: [{ family: 'Nope', src: '/nope.ttf' }],
      render: () => image('/nope.png', { fit: 'fill', alt: 'x' }),
    })
    const canvas = newCanvas(comp); const pl = createPlayer(canvas, comp, {})
    await pl.ready
    pl.seek(3)
    result.missing = { failures: pl.failures.map((f) => f.kind), frame: pl.frame, px: pixel(canvas, 32, 6) }
    pl.destroy()
  }
  // setProps
  {
    const comp = small(30); const canvas = newCanvas(comp); const pl = createPlayer(canvas, comp, { color: '#ff0000' })
    await pl.ready
    const seen = [pixel(canvas, 8, 18)]
    await pl.setProps({ color: '#00ff00' }); seen.push(pixel(canvas, 8, 18))
    const p1 = pl.setProps({ color: '#0000ff' }); const p2 = pl.setProps({ color: '#ffff00' })
    await Promise.all([p1, p2]); seen.push(pixel(canvas, 8, 18))
    pl.seek(20)
    await pl.setProps({ color: '#ffffff', frames: 5 })
    result.setProps = { seen, frame: pl.frame, duration: pl.duration, white: pixel(canvas, 8, 18) }
    pl.destroy()

    const imgComp = composition({ width: 16, height: 16, fps: 30, duration: 5, render: (p) => image(p.src, { fit: 'fill' }) })
    const c2 = newCanvas(imgComp); const pl2 = createPlayer(c2, imgComp, { src: '/red.png' })
    await pl2.ready
    const a = pixel(c2, 8, 8)
    await pl2.setProps({ src: '/blue.png' })
    result.setPropsImage = { a, b: pixel(c2, 8, 8), failures: pl2.failures.length }
    pl2.destroy()

    // 素材が同じ props の替わりでは読み直さない。変わった素材だけ読む。render は 1 回の読み込みで 1 回
    const loads = []
    const counting = { ...browserPlatform, loadImage: (src) => { loads.push(src); return browserPlatform.loadImage(src) } }
    let renders = 0
    const cComp = composition({
      width: 16, height: 16, fps: 30, duration: 90, background: '#000000',
      render: (p) => { renders++; return [image(p.src, { fit: 'fill' }), rect({ x: 0, y: 0, width: p.w, height: 4, fill: '#ffffff' })] },
    })
    const c3 = newCanvas(cComp); const pl3 = createPlayer(c3, cComp, { src: '/red.png', w: 4 }, { platform: counting })
    await pl3.ready
    const rendersAfterReady = renders
    await pl3.setProps({ src: '/red.png', w: 8 })
    await pl3.setProps({ src: '/red.png', w: 12 })
    const afterSame = [...loads]
    await pl3.setProps({ src: '/blue.png', w: 12 })
    const afterChange = [...loads]
    await pl3.setProps({ src: '/red.png', w: 12 }) // 前に使っていた素材へ戻すと、もう捨てているので読み直す
    result.setPropsCache = { afterSame, afterChange, afterBack: [...loads], failures: pl3.failures.length, rendersAfterReady, rendersTotal: renders, px: pixel(c3, 8, 12) }
    pl3.destroy()
  }
  // 素材の読み込み中に play() しても、読み終わってから進み、止めたあと動かない
  {
    const comp = composition({ width: 16, height: 16, fps: 30, duration: 60, render: () => image('/slow.png', { fit: 'fill' }) })
    const pl = createPlayer(newCanvas(comp), comp, {})
    const log = []; pl.on('frame', (f) => log.push(f))
    pl.play()
    const early = { playing: pl.playing, drawn: log.length }
    await pl.ready; await wait(200)
    pl.destroy(); const n = log.length; await wait(200)
    result.early = { early, advanced: log.length > 1, afterDestroy: log.length - n }
  }
  // 動画の背景: seek(5 / 15 / 25) で赤・緑・青が描かれ、destroy で <video> が片づく
  if (new URLSearchParams(location.search).get('video') === '1') {
    const comp = composition({ width: 64, height: 48, fps: 10, duration: 30, render: () => video('/clip.mp4') })
    const canvas = newCanvas(comp)
    const pl = createPlayer(canvas, comp, {})
    await pl.ready
    const seekAndRead = async (f) => {
      const done = new Promise((r) => {
        const off = pl.on('frame', (drawn) => { if (drawn === f) { off(); r() } })
      })
      pl.seek(f)
      await done
      return pixel(canvas, 32, 24)
    }
    const frames = {
      5: await seekAndRead(5),
      15: await seekAndRead(15),
      25: await seekAndRead(25),
    }
    const videosBefore = document.querySelectorAll('video').length
    pl.destroy()
    await wait(50)
    const videosAfter = document.querySelectorAll('video').length
    result.videoSeek = { failures: pl.failures.length, frames, videosBefore, videosAfter }
  }
  // 再生機の音: play / pause / seek / playbackRate / setProps / loop の戻り / ended
  {
    const makeMock = (calls, id) => {
      let playing = false
      return {
        start(f = 0) { playing = true; calls.push([id, 'start', f]) },
        stop() { playing = false; calls.push([id, 'stop']) },
        seek(f) { calls.push([id, 'seek', f, playing]) },
        get playing() { return playing },
        failures: [],
      }
    }
    const calls = []
    let seqId = 0
    const comp = small(60)
    const pl = createPlayer(newCanvas(comp), comp, { color: '#ff0000' }, {
      audio: (_c, p) => makeMock(calls, 'a' + (++seqId) + ':' + p.color),
    })
    await pl.ready
    pl.play()
    pl.seek(5)
    pl.pause()
    pl.seek(8)
    pl.play()
    pl.playbackRate = 2
    const afterRate2 = calls.length
    pl.playbackRate = 1
    await pl.setProps({ color: '#00ff00' })
    pl.destroy()

    // loop の戻り: 最後から最初に戻るときに seek が呼ばれる
    const loopCalls = []
    const loopFrames = []
    const shortComp = small(10)
    const plLoop = createPlayer(newCanvas(shortComp), shortComp, { color: '#ff0000' }, {
      loop: true,
      audio: () => makeMock(loopCalls, 'loop'),
    })
    plLoop.on('frame', (f) => loopFrames.push(f))
    await plLoop.ready
    plLoop.play()
    await wait(1100)
    plLoop.pause()
    plLoop.destroy()

    // ended: ループ無しで最後まで行くと stop が呼ばれる
    const endCalls = []
    const plEnd = createPlayer(newCanvas(shortComp), shortComp, { color: '#ff0000' }, {
      audio: () => makeMock(endCalls, 'end'),
    })
    let ended = false
    plEnd.on('ended', () => { ended = true })
    await plEnd.ready
    plEnd.play()
    await until(() => ended, 3000)
    plEnd.destroy()

    result.audio = { calls, afterRate2, loopCalls, loopFrames, endCalls, ended }
  }
} catch (e) { result.error = String((e && e.stack) || e) }
await post(result)
</script>`

type Frames = Record<string, { frame: number; png: string }>
type PlayerResult = {
  error?: string
  scales: number[][]
  seek: { failures: number; frames: Frames }
  resume: { log: number[]; f1: number; n1: number; held: number; heldCount: number; ev: string[]; final: number }
  loop: { log: number[]; ended: number; playing: boolean }
  once: { afterEnd: { ended: number; frame: number; playing: boolean }; restartFrame: number; ended: number; ev: string[] }
  heavy: { elapsed: number; frame: number; log: number[] }
  missing: { failures: string[]; frame: number; px: number[] }
  setProps: { seen: number[][]; frame: number; duration: number; white: number[] }
  setPropsImage: { a: number[]; b: number[]; failures: number }
  setPropsCache: { afterSame: string[]; afterChange: string[]; afterBack: string[]; failures: number; rendersAfterReady: number; rendersTotal: number; px: number[] }
  early: { early: { playing: boolean; drawn: number }; advanced: boolean; afterDestroy: number }
  videoSeek?: { failures: number; frames: Record<string, number[]>; videosBefore: number; videosAfter: number }
  audio: {
    calls: unknown[][]
    afterRate2: number
    loopCalls: unknown[][]
    loopFrames: number[]
    endCalls: unknown[][]
    ended: boolean
  }
}

const chrome = findChrome()
const ff = hasFfmpeg()
const skip = chrome ? false : 'Chrome が見つからない'

let dir: string | undefined
let bgPath: string
let ran: Promise<PlayerResult> | undefined
const getResult = (): Promise<PlayerResult> =>
  (ran ??= (async () => {
    dir = await mkdtemp(join(tmpdir(), 'xinema-player-'))
    bgPath = join(dir, 'bg.png')
    await writeFile(bgPath, bgPng())
    const files: Record<string, Served> = {
      '/prelude.js': { type: 'text/javascript', body: PRELUDE },
      '/font.ttf': { type: 'font/ttf', body: await readFile(FONT) },
      '/bg.png': { type: 'image/png', body: await readFile(bgPath) },
      '/red.png': { type: 'image/png', body: solidPng('#ff0000') },
      '/blue.png': { type: 'image/png', body: solidPng('#0000ff') },
      '/slow.png': { type: 'image/png', body: solidPng('#00ff00') },
    }
    if (ff) {
      const clipPath = join(dir, 'clip.mp4')
      await makeColorVideo(clipPath)
      files['/clip.mp4'] = { type: 'video/mp4', body: await readFile(clipPath) }
    }
    return runInChrome<PlayerResult>(chrome as string, {
      page: PLAYER_PAGE,
      path: ff ? '/?video=1' : '/',
      files,
    })
  })())

after(async () => {
  if (ran) await ran.catch(() => {})
  if (dir) await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }).catch(() => {})
})

const timeout = 150_000

test('再生中だけ小さい画布を使い、一時停止と再生終了で原寸に戻す', { skip, timeout }, async () => {
  const got = await getResult()
  assert.equal(got.error, undefined, got.error)
  assert.deepEqual(got.scales, [[64, 36], [32, 18], [64, 36], [64, 36]])
})

test('seek(n) の絵が、Node（Skia）で同じコマを描いたものと近い（SSIM）', { skip, timeout }, async (t) => {
  const got = await getResult()
  assert.equal(got.error, undefined, got.error)
  assert.equal(got.seek.failures, 0, '素材の読み込みに失敗')
  const comp = makeScene(FONT)
  const props = sampleProps(bgPath)
  const assets = await loadAssets(comp, props, nodePlatform)
  for (const f of SEEK_FRAMES) {
    const got1 = got.seek.frames[String(f)]
    assert.equal(got1?.frame, f, `seek(${f}) の後の frame`)
    const prefix = 'data:image/png;base64,'
    if (!got1?.png.startsWith(prefix)) assert.fail(`コマ ${f} の画像が無い`)
    const web = await shotFromPng(Buffer.from(got1.png.slice(prefix.length), 'base64'))
    const node = shoot(comp, props, f, assets)
    const letters = (r: number, g: number, b: number) => (r > 240 && g > 215 && b > 240) || (r > 240 && g > 215 && b < 60)
    assert.ok(scan(web, letters).count > 1000, `コマ ${f}: 字幕が出ていない`)
    const score = ssim(web, node)
    t.diagnostic(`コマ ${f}: SSIM ${score.toFixed(4)}`)
    assert.ok(score > THRESHOLD, `コマ ${f}: SSIM ${score.toFixed(4)} が ${THRESHOLD} 以下`)
  }
})

test('再生 → 止める → 再開で、コマが戻らず・跳ばない', { skip, timeout }, async (t) => {
  const { resume: r, error } = await getResult()
  assert.equal(error, undefined, error)
  t.diagnostic(`止めたコマ ${r.f1}・最後 ${r.final}・描いた ${r.log.length} 回`)
  assert.ok(r.f1 >= 5, `0.5 秒再生したのにコマが進んでいない (${r.f1})`)
  assert.equal(r.held, r.f1, '止めている間にコマが動いた')
  assert.equal(r.heldCount, r.n1, '止めている間に描いた')
  assert.deepEqual(r.ev.map((e) => e.replace(/\d+$/, '')), ['play', 'pause', 'play', 'pause'])
  assert.equal(r.log[r.n1], r.f1, '再開の最初のコマが、止めたコマと違う')
  assert.ok(r.final > r.f1 + 5, `再開してもコマが進まない (${r.f1} → ${r.final})`)
  for (let i = 1; i < r.log.length; i++) {
    const step = (r.log[i] as number) - (r.log[i - 1] as number)
    assert.ok(step >= 0 && step <= 4, `コマが戻った・跳んだ: ${r.log[i - 1]} → ${r.log[i]}`)
  }
})

test('loop で最後から最初へ戻る。ループしなければ ended が 1 回だけ出て、止まる', { skip, timeout }, async () => {
  const { loop, once, error } = await getResult()
  assert.equal(error, undefined, error)
  const wraps = loop.log.filter((f, i) => i > 0 && f < (loop.log[i - 1] as number)).length
  assert.ok(wraps >= 2, `ループで戻った回数 ${wraps}`)
  assert.equal(Math.max(...loop.log), 11, '最後のコマまで行っていない')
  assert.equal(loop.ended, 0, 'ループなのに ended が出た')
  assert.deepEqual(once.afterEnd, { ended: 1, frame: 11, playing: false })
  assert.equal(once.restartFrame, 0, '最後まで行ったあとの play() は最初から')
  assert.equal(once.ended, 2)
  assert.deepEqual(once.ev, ['ended', 'ended'], 'ended の前後に pause は出ない')
})

test('描くのが重くても、時計どおりにコマが進む（コマは飛ぶ）', { skip, timeout }, async (t) => {
  const { heavy: h, error } = await getResult()
  assert.equal(error, undefined, error)
  const expected = h.elapsed * 30
  t.diagnostic(`時計 ${expected.toFixed(1)} コマ・player ${h.frame} コマ・描いた ${h.log.length} 回`)
  assert.ok(Math.abs(h.frame - expected) <= 8, `コマ ${h.frame} が時計 ${expected.toFixed(1)} から離れた`)
  assert.ok(h.log.length <= h.frame * 0.6, `描いた回数 ${h.log.length} がコマ ${h.frame} に近い（飛ばしていない）`)
  for (let i = 1; i < h.log.length; i++) assert.ok((h.log[i] as number) >= (h.log[i - 1] as number), 'コマが戻った')
})

test('読めない素材があっても ready が解決し、描ける', { skip, timeout }, async () => {
  const { missing: m, error } = await getResult()
  assert.equal(error, undefined, error)
  assert.deepEqual([...m.failures].sort(), ['font', 'image'])
  assert.equal(m.frame, 3)
  assert.ok((m.px[0] as number) + (m.px[1] as number) + (m.px[2] as number) > 60, `代わりの枠が描かれていない ${m.px}`)
})

test('setProps: 描き直す・続けて呼ぶと最後が残る・新しい素材を読む・長さが縮めばコマを丸める', { skip, timeout }, async () => {
  const { setProps: s, setPropsImage: si, error } = await getResult()
  assert.equal(error, undefined, error)
  assert.deepEqual(s.seen.map((p) => p.slice(0, 3)), [[255, 0, 0], [0, 255, 0], [255, 255, 0]])
  assert.equal(s.duration, 5)
  assert.equal(s.frame, 4)
  assert.deepEqual(s.white.slice(0, 3), [255, 255, 255])
  assert.deepEqual(si.a.slice(0, 3), [255, 0, 0])
  assert.deepEqual(si.b.slice(0, 3), [0, 0, 255])
  assert.equal(si.failures, 0)
})

test('setProps: 素材が同じなら読み直さず、変わった素材だけ読む（読み込みごとに render は 1 回）', { skip, timeout }, async () => {
  const { setPropsCache: c, error } = await getResult()
  assert.equal(error, undefined, error)
  assert.deepEqual(c.afterSame, ['/red.png'])
  assert.deepEqual(c.afterChange, ['/red.png', '/blue.png'])
  assert.deepEqual(c.afterBack, ['/red.png', '/blue.png', '/red.png'])
  assert.equal(c.failures, 0)
  assert.deepEqual(c.px.slice(0, 3), [255, 0, 0])
  // 読み込み（最初・w 2 回・src 2 回の計 5 回）ごとに render は 1 回ずつ、あとは 1 コマの描画で呼ぶ分だけ
  assert.ok(c.rendersAfterReady <= 3, `最初の読み込みで render を ${c.rendersAfterReady} 回呼んだ（全コマ分 90 回の呼び直しが残っている）`)
  assert.ok(c.rendersTotal <= 40, `render を ${c.rendersTotal} 回呼んだ`)
})

test('素材の読み込み中の play() は、読み終わってから進み、destroy 後は描かない', { skip, timeout }, async () => {
  const { early: e, error } = await getResult()
  assert.equal(error, undefined, error)
  assert.equal(e.early.playing, true)
  assert.equal(e.early.drawn, 0, '読み終わる前に描いた')
  assert.ok(e.advanced, '読み終わっても進まない')
  assert.equal(e.afterDestroy, 0, 'destroy の後にも描いた')
})

test('再生機（Chrome）で動画の背景のコマへ seek すると、そのコマの色になり、destroy で片づく', { skip: !ff ? 'ffmpeg が見つからない' : skip, timeout }, async () => {
  const { videoSeek: v, error } = await getResult()
  assert.equal(error, undefined, error)
  assert.ok(v, 'videoSeek の結果が無い')
  assert.equal(v.failures, 0)
  const [r5, g5, b5] = v.frames['5']!
  const [r15, g15, b15] = v.frames['15']!
  const [r25, g25, b25] = v.frames['25']!
  assert.ok(isRed(r5!, g5!, b5!), `コマ 5: 赤のはずが (${r5},${g5},${b5})`)
  assert.ok(isGreen(r15!, g15!, b15!), `コマ 15: 緑のはずが (${r15},${g15},${b15})`)
  assert.ok(isBlue(r25!, g25!, b25!), `コマ 25: 青のはずが (${r25},${g25},${b25})`)
  assert.ok(v.videosBefore >= 1, '<video> が作られていない')
  assert.equal(v.videosAfter, 0, 'destroy 後に <video> が残っている')
})

test('再生機の音: play・pause・seek・playbackRate・setProps・loop の戻り・ended で正しいコマが渡る', { skip, timeout }, async () => {
  const { audio: a, error } = await getResult()
  assert.equal(error, undefined, error)
  // ready 時の初期 seek(0) → play → start(0) → seek(5, playing=true) → pause → stop → seek(8, playing=false) → play → start(8) → playbackRate=2 → stop
  assert.deepEqual(a.calls.slice(0, a.afterRate2), [
    ['a1:#ff0000', 'seek', 0, false],
    ['a1:#ff0000', 'start', 0],
    ['a1:#ff0000', 'seek', 5, true],
    ['a1:#ff0000', 'stop'],
    ['a1:#ff0000', 'seek', 8, false],
    ['a1:#ff0000', 'start', 8],
    ['a1:#ff0000', 'stop'],
  ])
  // playbackRate=1 で再開 → setProps で古い音が止まり新しい音が start → destroy で stop
  const rest = a.calls.slice(a.afterRate2)
  assert.equal(rest[0]?.[0], 'a1:#ff0000')
  assert.equal(rest[0]?.[1], 'start')
  assert.deepEqual(rest[1], ['a1:#ff0000', 'stop'])
  assert.equal(rest[2]?.[0], 'a2:#00ff00')
  assert.equal(rest[2]?.[1], 'start')
  assert.deepEqual(rest[3], ['a2:#00ff00', 'stop'])

  // loop の戻り: 周回ごとに seek(next, playing=true) が呼ばれる
  const loopSeeks = a.loopCalls.filter((c) => c[1] === 'seek' && c[3] === true)
  const frameWraps = a.loopFrames.filter((f, i) => i > 0 && f < (a.loopFrames[i - 1] as number)).length
  assert.ok(loopSeeks.length >= 2, `loop の戻りの seek 回数が足りない (${loopSeeks.length})`)
  assert.ok(Math.abs(loopSeeks.length - frameWraps) <= 1, `loop seek ${loopSeeks.length} vs frame wraps ${frameWraps}`)
  for (const s of loopSeeks) {
    const f = s[2] as number
    assert.ok(Number.isInteger(f) && f >= 0 && f < 10, `loop の戻りのコマが範囲外 (${f})`)
  }

  // ended: 再生開始したあと、終了で stop が呼ばれる
  assert.equal(a.ended, true)
  assert.deepEqual(a.endCalls.slice(0, 3), [
    ['end', 'seek', 0, false],
    ['end', 'start', 0],
    ['end', 'stop'],
  ])
})

// --- React の <Preview> ---

const REACT_ENTRY = `
import { createRoot } from 'react-dom/client'
import { StrictMode, createRef } from 'react'
import { composition, rect } from ${JSON.stringify(join(ROOT, 'src', 'index.ts'))}
import { Preview } from ${JSON.stringify(join(ROOT, 'src', 'react.tsx'))}
const wait = (ms) => new Promise((r) => setTimeout(r, ms))
const until = async (fn, ms) => { const t = performance.now(); while (performance.now() - t < ms) { if (fn()) return true; await wait(20) } return false }
const post = (o) => fetch('/result', { method: 'POST', body: JSON.stringify(o) })
let renders = 0
const comp = composition({ width: 64, height: 36, fps: 30, duration: 300, background: '#000000',
  render: (p) => { renders++; return rect({ x: 0, y: 0, width: 32, height: 36, fill: p.color }) } })
const pixel = (canvas) => Array.from(canvas.getContext('2d').getImageData(8, 18, 1, 1).data).slice(0, 3)
const result = {}
try {
  const host = document.createElement('div'); document.body.append(host)
  const root = createRoot(host)
  const ref = createRef()
  const audioLog = []
  const audioFactory = (_c, p) => {
    let playing = false
    return {
      start(f = 0) { playing = true; audioLog.push(['start', p.color, f]) },
      stop() { playing = false; audioLog.push(['stop', p.color]) },
      seek(f) { audioLog.push(['seek', p.color, f, playing]) },
      get playing() { return playing },
      failures: [],
    }
  }
  const show = (color) => root.render(<StrictMode><Preview ref={ref} comp={comp} props={{ color }} audio={audioFactory} autoPlay loop /></StrictMode>)
  show('#ff0000')
  await until(() => ref.current !== null, 2000)
  await ref.current.ready
  const canvas = host.querySelector('canvas')
  result.first = { canvas: !!canvas, size: [canvas.width, canvas.height], pixel: pixel(canvas), playing: ref.current.playing, duration: ref.current.duration }
  const f0 = ref.current.frame
  await wait(300)
  result.advanced = ref.current.frame > f0
  ref.current.pause(); const held = ref.current.frame; await wait(150)
  result.paused = { playing: ref.current.playing, held: ref.current.frame === held }
  ref.current.seek(100); result.seekFrame = ref.current.frame
  show('#0000ff')
  result.recolored = await until(() => pixel(canvas).join() === '0,0,255', 3000)
  ref.current.play(); await wait(100)
  root.unmount()
  await wait(100)
  const n = renders; await wait(400)
  result.afterUnmount = { drawn: renders - n, ref: ref.current }
  result.audioLog = audioLog
} catch (e) { result.error = String((e && e.stack) || e) }
await post(result)
`

test('<Preview>: 描ける・props を替えると描き直す・外すと止まる（React 19、StrictMode）', { skip, timeout }, async () => {
  const bundle = await build({
    stdin: { contents: REACT_ENTRY, resolveDir: ROOT, loader: 'tsx', sourcefile: 'entry.tsx' },
    bundle: true,
    write: false,
    format: 'esm',
    jsx: 'automatic',
    platform: 'browser',
    logLevel: 'silent',
  })
  const code = bundle.outputFiles[0]?.text ?? ''
  const got = await runInChrome<{
    error?: string
    first: { canvas: boolean; size: number[]; pixel: number[]; playing: boolean; duration: number }
    advanced: boolean
    paused: { playing: boolean; held: boolean }
    seekFrame: number
    recolored: boolean
    afterUnmount: { drawn: number; ref: unknown }
    audioLog: unknown[][]
  }>(chrome as string, {
    page: '<!doctype html><meta charset="utf-8"><script type="module" src="/bundle.js"></script>',
    files: { '/bundle.js': { type: 'text/javascript', body: code } },
  })
  assert.equal(got.error, undefined, got.error)
  assert.deepEqual(got.first.size, [64, 36])
  assert.deepEqual(got.first.pixel, [255, 0, 0])
  assert.equal(got.first.playing, true, 'autoPlay')
  assert.equal(got.first.duration, 300)
  assert.ok(got.advanced, '再生で進まない')
  assert.deepEqual(got.paused, { playing: false, held: true })
  assert.equal(got.seekFrame, 100)
  assert.ok(got.recolored, 'props を替えても描き直されない')
  assert.equal(got.afterUnmount.drawn, 0, '外したあとも描いている')
  assert.equal(got.afterUnmount.ref, null)
  assert.ok(got.audioLog.some((e) => e[0] === 'start' && e[1] === '#ff0000'), 'autoPlay で start が呼ばれていない')
  assert.ok(got.audioLog.some((e) => e[0] === 'seek' && e[2] === 100), 'seek(100) が音に届いていない')
  assert.ok(got.audioLog.some((e) => e[0] === 'start' && e[1] === '#0000ff'), 'props 差し替え後の play で新しい音が鳴っていない')
  assert.equal(got.audioLog[got.audioLog.length - 1]?.[0], 'stop', 'unmount で音が止まっていない')
})
