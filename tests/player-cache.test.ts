// props を替える（setProps）とき、変わっていない素材は読み直さず、変わった素材だけ読むこと。
// 読み込み中は前のコマを出し続けること。使わなくなった素材は手放す（置き場が増え続けない）こと。
// Chrome が見つからないときは飛ばす（CI の Linux には入っている）。ページは 1 回だけ開き、中で場面を順に走らせる。
import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createCanvas } from '@napi-rs/canvas'
import { findChrome, runInChrome } from './helpers/chrome.ts'
import { makeSine } from './helpers/audio.ts'
import { hasFfmpeg, makeColorVideo } from './helpers/video.ts'
import type { Served } from './helpers/chrome.ts'

const solidPng = (color: string): Buffer => {
  const c = createCanvas(16, 16)
  const ctx = c.getContext('2d')
  ctx.fillStyle = color
  ctx.fillRect(0, 0, 16, 16)
  return c.toBuffer('image/png')
}

const PAGE = `<!doctype html><meta charset="utf-8"><title>xinema player cache</title>
<script type="module">
import { composition, group, image, rect, seq, sound, video } from '/src/index.ts'
import { browserPlatform, createPlayer } from '/src/browser.ts'
const post = (o) => fetch('/result', { method: 'POST', body: JSON.stringify(o) })
const wait = (ms) => new Promise((r) => setTimeout(r, ms))
const result = {}
try {
  const hasVideo = new URLSearchParams(location.search).get('video') === '1'
  const loads = { image: [], video: [], audioFetch: [] }
  let release, started
  const slow = new Promise(resolve => { release = resolve })
  const loading = new Promise(resolve => { started = resolve })
  const platform = {
    async loadImage(src) {
      loads.image.push(src)
      if (src === '/slow.png') { started(); await slow }
      return browserPlatform.loadImage(src)
    },
    loadFont: (f) => browserPlatform.loadFont(f),
    loadVideo: (src) => (loads.video.push(src), browserPlatform.loadVideo(src)),
  }
  const origFetch = window.fetch
  window.fetch = (u, ...a) => { if (String(u).includes('.wav')) loads.audioFetch.push(String(u)); return origFetch(u, ...a) }
  const reset = () => { loads.image.length = 0; loads.video.length = 0; loads.audioFetch.length = 0 }
  const pixel = (canvas, x, y) => Array.from(canvas.getContext('2d').getImageData(x, y, 1, 1).data).slice(0, 3)

  // props: { bg: 画像の URL, color: 前に重ねる色, sound: 音の URL | null, video: boolean, extra: 画像の URL | null }
  const comp = composition({
    width: 16, height: 16, fps: 30, duration: 30, background: '#000000',
    render: (p) => [
      ...(p.video ? [video('/clip.mp4', { fit: 'fill' })] : []), // 一番下（絵は画像で隠れる）
      image(p.bg, { fit: 'fill' }),
      seq(30, (f) => group([rect({ x: 0, y: 0, width: 4, height: 4, fill: p.color })])),
      ...(p.extra ? [image(p.extra, { fit: 'fill' })] : []),
      ...(p.sound ? [sound(p.sound)] : []),
    ],
  })
  const canvas = document.createElement('canvas')
  document.body.appendChild(canvas)
  const audioCtx = new AudioContext()
  const base = { bg: '/red.png', color: '#00ff00', sound: '/a.wav', video: hasVideo, extra: null }
  const pl = createPlayer(canvas, comp, base, { platform, audio: audioCtx })
  await pl.ready
  result.initial = { image: [...loads.image], video: [...loads.video], audioFetch: [...loads.audioFetch], videos: document.querySelectorAll('video').length }

  // 1. 素材が同じで props だけ替える → 何も読み直さない
  reset()
  await pl.setProps({ ...base, color: '#0000ff' })
  await pl.setProps({ ...base, color: '#ffff00' })
  result.same = { image: [...loads.image], video: [...loads.video], audioFetch: [...loads.audioFetch], videos: document.querySelectorAll('video').length, px: pixel(canvas, 1, 1) }

  // 2. 1 つだけ素材を替える → 替えたものだけ読む
  reset()
  await pl.setProps({ ...base, color: '#ffff00', extra: '/blue.png' })
  result.addOne = { image: [...loads.image], video: [...loads.video], audioFetch: [...loads.audioFetch], px: pixel(canvas, 8, 8) }

  // 3. 使わなくなった素材は手放す: 動画は <video> が消え、画像・音は次に使うとき読み直す
  reset()
  await pl.setProps({ ...base, video: false, sound: null, extra: null })
  await wait(200) // 捨てるのは非同期
  const videosAfterDrop = document.querySelectorAll('video').length
  await pl.setProps({ ...base })
  result.dropThenBack = { image: [...loads.image], video: [...loads.video], audioFetch: [...loads.audioFetch], videosAfterDrop, videosBack: document.querySelectorAll('video').length }

  // 4. 読み込み中も前のコマを出し続ける（読み終えるまで前の絵・前の props のまま、コマは進む）
  // 時計を手で進め、動画の準備を含む描画完了を待ってから次へ進む。
  let now = performance.now()
  let tick
  const raf = window.requestAnimationFrame
  window.requestAnimationFrame = fn => { tick = fn; return 1 }
  performance.now = () => now
  const drawn = []
  let painted
  pl.on('frame', f => { drawn.push(f); painted?.() })
  const nextPaint = () => new Promise(resolve => { painted = resolve })
  const first = nextPaint()
  pl.play()
  await first
  const pending = pl.setProps({ ...base, bg: '/slow.png', color: '#ff00ff' })
  await loading
  drawn.length = 0
  for (let i = 0; i < 3; i++) {
    const paint = nextPaint()
    now += 50
    tick(now)
    await paint
  }
  const during = { drawn: new Set(drawn).size, px: pixel(canvas, 8, 8), bgFrom: pixel(canvas, 12, 12) }
  const switched = nextPaint()
  release()
  await pending
  await switched
  pl.pause()
  window.requestAnimationFrame = raf
  delete performance.now
  result.whileLoading = { during, after: pixel(canvas, 12, 12), corner: pixel(canvas, 1, 1), slowLoads: loads.image.filter((s) => s === '/slow.png').length }

  // 5. 失敗は覚えない: 読めなかった画像は、次の setProps で読み直す
  reset()
  await pl.setProps({ ...base, extra: '/missing.png' })
  const failedFirst = pl.failures.map((f) => f.src)
  await pl.setProps({ ...base, extra: '/missing.png', color: '#123456' })
  result.failure = { failedFirst, loads: loads.image.filter((s) => s === '/missing.png').length }

  // 6. destroy で <video> が全部片づく
  pl.destroy()
  await wait(50)
  result.destroyed = { videos: document.querySelectorAll('video').length }
} catch (e) { result.error = String((e && e.stack) || e) }
await post(result)
</script>`

type Loads = { image: string[]; video: string[]; audioFetch: string[] }
type CacheResult = {
  error?: string
  initial: Loads & { videos: number }
  same: Loads & { videos: number; px: number[] }
  addOne: Loads & { px: number[] }
  dropThenBack: Loads & { videosAfterDrop: number; videosBack: number }
  whileLoading: {
    during: { drawn: number; px: number[]; bgFrom: number[] }
    after: number[]
    corner: number[]
    slowLoads: number
  }
  failure: { failedFirst: string[]; loads: number }
  destroyed: { videos: number }
}

const chrome = findChrome()
const ff = hasFfmpeg()
if (process.env['CI'] && !ff) throw new Error('CI に ffmpeg が無い')
const skip = chrome ? false : 'Chrome が見つからない'
const timeout = 150_000

let dir: string | undefined
let ran: Promise<CacheResult> | undefined
const getResult = (): Promise<CacheResult> =>
  (ran ??= (async () => {
    dir = await mkdtemp(join(tmpdir(), 'xinema-player-cache-'))
    const files: Record<string, Served> = {
      '/red.png': { type: 'image/png', body: solidPng('#ff0000') },
      '/blue.png': { type: 'image/png', body: solidPng('#0000ff') },
      '/slow.png': { type: 'image/png', body: solidPng('#00ff00') },
    }
    if (ff) {
      const clipPath = join(dir, 'clip.mp4')
      await makeColorVideo(clipPath)
      files['/clip.mp4'] = { type: 'video/mp4', body: await readFile(clipPath) }
      const wavPath = join(dir, 'a.wav')
      makeSine(wavPath, { seconds: 1, sampleRate: 48000 })
      files['/a.wav'] = { type: 'audio/wav', body: await readFile(wavPath) }
    }
    return runInChrome<CacheResult>(chrome as string, { page: PAGE, path: ff ? '/?video=1' : '/', files })
  })())

after(async () => {
  if (ran) await ran.catch(() => {})
  if (dir) await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }).catch(() => {})
})

const needFf = !ff ? 'ffmpeg が見つからない' : skip

test('setProps: 素材が同じなら、画像・動画・音を読み直さない', { skip: needFf, timeout }, async () => {
  const r = await getResult()
  assert.equal(r.error, undefined, r.error)
  assert.deepEqual(r.initial.image, ['/red.png'])
  assert.deepEqual(r.initial.video, ['/clip.mp4'])
  assert.deepEqual(r.initial.audioFetch.length, 1)
  assert.deepEqual(r.same.image, [])
  assert.deepEqual(r.same.video, [])
  assert.deepEqual(r.same.audioFetch, [])
  assert.equal(r.same.videos, 1, '<video> が増えた・減った')
  assert.deepEqual(r.same.px, [255, 255, 0], 'props の変更が描かれていない')
})

test('setProps: 変わった素材だけ読む', { skip: needFf, timeout }, async () => {
  const r = await getResult()
  assert.equal(r.error, undefined, r.error)
  assert.deepEqual(r.addOne.image, ['/blue.png'])
  assert.deepEqual(r.addOne.video, [])
  assert.deepEqual(r.addOne.audioFetch, [])
  assert.deepEqual(r.addOne.px, [0, 0, 255])
})

test('setProps: 使わなくなった素材は手放し、また使うときに読む（置き場が増え続けない）', { skip: needFf, timeout }, async () => {
  const r = await getResult()
  assert.equal(r.error, undefined, r.error)
  assert.equal(r.dropThenBack.videosAfterDrop, 0, '使わなくなった動画が残っている')
  assert.equal(r.dropThenBack.videosBack, 1)
  assert.deepEqual(r.dropThenBack.video, ['/clip.mp4'])
  assert.equal(r.dropThenBack.audioFetch.length, 1, '使わなくなった音が残っている／戻したとき 1 回で読めていない')
  // /blue.png は外した後に手放され、/red.png は残る（戻すときに読み直すのは blue のぶんだけ。今回は blue を使わないので 0）
  assert.deepEqual(r.dropThenBack.image, [])
})

test('setProps: 読み込み中も前のコマを出し続け、読み終えたら切り替わる', { skip: needFf, timeout }, async () => {
  const r = await getResult()
  assert.equal(r.error, undefined, r.error)
  const w = r.whileLoading
  assert.ok(w.during.drawn >= 3, `読み込み中にコマが進まない（${w.during.drawn}）`)
  assert.deepEqual(w.during.bgFrom, [255, 0, 0], '読み込み中に前の絵が消えた')
  assert.deepEqual(w.during.px, [255, 0, 0])
  assert.deepEqual(w.after, [0, 255, 0], '読み終えたら新しい絵になる')
  assert.deepEqual(w.corner, [255, 0, 255], '読み終えたら新しい props になる')
  assert.equal(w.slowLoads, 1)
})

test('setProps: 読めなかった素材は覚えず、次に読み直す', { skip: needFf, timeout }, async () => {
  const r = await getResult()
  assert.equal(r.error, undefined, r.error)
  assert.deepEqual(r.failure.failedFirst, ['/missing.png'])
  assert.equal(r.failure.loads, 2)
})

test('destroy で動画が全部片づく', { skip: needFf, timeout }, async () => {
  const r = await getResult()
  assert.equal(r.error, undefined, r.error)
  assert.equal(r.destroyed.videos, 0)
})
