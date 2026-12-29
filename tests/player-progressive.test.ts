// 段階読み込み: 最初のコマに要る素材だけで描き始め、destroy で残りの取得が止まること。
// 未着コマはプレースホルダで描いて到着後に差し替わり、書き出し（Node/Skia）と見た目が一致すること。
// 同じ内容の画像は別 URL でも重複デコードせず、遅い音源のデコードを初回描画の条件にしないこと。
// Chrome が見つからないときは飛ばす（CI の Linux には入っている）。
import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createCanvas } from '@napi-rs/canvas'
import { composition, image, seq } from '../src/index.ts'
import { loadAssets, nodePlatform } from '../src/node.ts'
import { findChrome, runInChrome } from './helpers/chrome.ts'
import { makeSine } from './helpers/audio.ts'
import { shoot, shotFromPng, ssim } from './helpers/pixels.ts'
import type { Served } from './helpers/chrome.ts'

const solidPng = (color: string): Buffer => {
  const c = createCanvas(32, 32)
  const ctx = c.getContext('2d')
  ctx.fillStyle = color
  ctx.fillRect(0, 0, 32, 32)
  return c.toBuffer('image/png')
}

const PAGE = `<!doctype html><meta charset="utf-8"><title>xinema player progressive</title>
<script type="module">
import { composition, image, seq, sound } from '/src/index.ts'
import { browserPlatform, createPlayer } from '/src/browser.ts'
const post = (o) => fetch('/result', { method: 'POST', body: JSON.stringify(o) })
const wait = (ms) => new Promise((r) => setTimeout(r, ms))
const pixel = (c) => Array.from(c.getContext('2d').getImageData(16, 16, 1, 1).data).slice(0, 3)
const result = {}
try {
  // 1. 最初のコマは全体を待たず、遅い音源は先に取り始めるが初回描画は待たない。destroy で残りの取得を止める
  {
    const loads = []
    let aborted = 0
    let audioStartedBeforeFirst = false
    let firstDone = false
    const platform = {
      loadImage(src, signal) {
        loads.push(src)
        if (src === '/slow.png') {
          return new Promise((resolve, reject) => {
            const t = setTimeout(() => resolve(browserPlatform.loadImage(src)), 1500)
            signal?.addEventListener('abort', () => { clearTimeout(t); aborted++; reject(new Error('aborted')) }, { once: true })
          })
        }
        return browserPlatform.loadImage(src, signal)
      },
      loadFont: (f, s) => browserPlatform.loadFont(f, s),
    }
    const origFetch = window.fetch
    window.fetch = (u, ...a) => {
      if (String(u).includes('/slow.wav')) {
        if (!firstDone) audioStartedBeforeFirst = true
        return new Promise((resolve, reject) => {
          const sig = a[0]?.signal
          const t = setTimeout(() => resolve(origFetch(u, ...a)), 2000)
          sig?.addEventListener('abort', () => { clearTimeout(t); reject(new DOMException('aborted', 'AbortError')) }, { once: true })
        })
      }
      return origFetch(u, ...a)
    }
    const comp = composition({ width: 32, height: 32, fps: 30, duration: 30,
      render: () => [seq(10, image('/fast.png')), seq(20, image('/slow.png'), { from: 10 }), sound('/slow.wav')] })
    const canvas = document.createElement('canvas')
    document.body.append(canvas)
    const pl = createPlayer(canvas, comp, {}, { platform, audio: new AudioContext() })
    const t0 = performance.now()
    await new Promise((resolve) => { const off = pl.on('frame', () => { firstDone = true; off(); resolve() }) })
    const firstMs = performance.now() - t0
    const progressAtFirst = pl.progress
    const px = pixel(canvas)
    pl.destroy()
    await wait(300)
    window.fetch = origFetch
    result.firstFrame = { firstMs, progressAtFirst, px, loads: [...loads], aborted, audioStartedBeforeFirst }
  }

  // 2. 未着のコマへ seek するとプレースホルダを描き、到着後に本物の絵へ差し替わる（Node 書き出しとの一致確認用 PNG 付き）
  {
    let releaseFar
    const farGate = new Promise((r) => (releaseFar = r))
    const platform = {
      async loadImage(src, signal) {
        if (src === '/far.png') await farGate
        return browserPlatform.loadImage(src, signal)
      },
      loadFont: (f, s) => browserPlatform.loadFont(f, s),
    }
    const comp = composition({
      width: 32, height: 32, fps: 30, duration: 60,
      render: () => [
        seq(30, (f) => image('/fast.png', { fit: 'fill' })),
        seq(30, (f) => image('/far.png', { fit: 'fill', alt: 'loading' }), { from: 30 }),
      ],
    })
    const canvas = document.createElement('canvas')
    document.body.append(canvas)
    const pl = createPlayer(canvas, comp, {}, { platform, preload: { concurrency: 1 } })
    await new Promise((resolve) => { const off = pl.on('frame', () => { off(); resolve() }) })
    pl.seek(40)
    const placeholderPx = pixel(canvas)
    const redrawn = new Promise((resolve) => {
      const off = pl.on('frame', (f) => { if (f === 40) { off(); resolve() } })
    })
    releaseFar()
    await redrawn
    await pl.ready
    const afterPx = pixel(canvas)
    const farPng = canvas.toDataURL('image/png')
    pl.seek(0)
    const nearPng = canvas.toDataURL('image/png')
    pl.destroy()
    result.placeholderAndParity = { placeholderPx, afterPx, nearPng, farPng }
  }

  // 3. 同じ内容の別 URL は重複デコードせず、同じ画像実体を使い回す
  {
    const [a, b] = await Promise.all([
      browserPlatform.loadImage('/dup-a.png'),
      browserPlatform.loadImage('/dup-b.png'),
    ])
    const c = await browserPlatform.loadImage('/dup-c.png')
    result.dedup = { sameAB: a === b, sameAC: a === c, width: a.width, height: a.height }
  }
} catch (e) { result.error = String((e && e.stack) || e) }
await post(result)
</script>`

type Result = {
  error?: string
  firstFrame: {
    firstMs: number
    progressAtFirst: { loaded: number; total: number }
    px: number[]
    loads: string[]
    aborted: number
    audioStartedBeforeFirst: boolean
  }
  placeholderAndParity: {
    placeholderPx: number[]
    afterPx: number[]
    nearPng: string
    farPng: string
  }
  dedup: { sameAB: boolean; sameAC: boolean; width: number; height: number }
}

const chrome = findChrome()
const skip = chrome ? false : 'Chrome が見つからない'

let dir: string | undefined
let fastPath: string
let farPath: string
let ran: Promise<Result> | undefined
const getResult = (): Promise<Result> =>
  (ran ??= (async () => {
    dir = await mkdtemp(join(tmpdir(), 'xinema-player-progressive-'))
    const red = solidPng('#ff0000')
    const blue = solidPng('#0000ff')
    const green = solidPng('#00ff00')
    fastPath = join(dir, 'fast.png')
    farPath = join(dir, 'far.png')
    await writeFile(fastPath, red)
    await writeFile(farPath, blue)
    const wavPath = join(dir, 'slow.wav')
    makeSine(wavPath, { seconds: 1, sampleRate: 48000 })
    const { readFile } = await import('node:fs/promises')
    const files: Record<string, Served> = {
      '/fast.png': { type: 'image/png', body: red },
      '/slow.png': { type: 'image/png', body: blue },
      '/far.png': { type: 'image/png', body: blue },
      '/dup-a.png': { type: 'image/png', body: green },
      '/dup-b.png': { type: 'image/png', body: green },
      '/dup-c.png': { type: 'image/png', body: green },
      '/slow.wav': { type: 'audio/wav', body: await readFile(wavPath) },
    }
    return runInChrome<Result>(chrome as string, { page: PAGE, files })
  })())

after(async () => {
  if (ran) await ran.catch(() => {})
  if (dir) await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }).catch(() => {})
})

test('最初のコマは全体と音源を待たずに描き（音源は先に取り始め）、destroy で残りの取得を止める', { skip, timeout: 60_000 }, async () => {
  const r = await getResult()
  assert.equal(r.error, undefined, r.error)
  const f = r.firstFrame
  assert.ok(f.firstMs < 1000, `最初のコマに ${f.firstMs.toFixed(0)} ms かかった（全体の読み込みを待っている）`)
  assert.deepEqual(f.progressAtFirst, { loaded: 1, total: 2 }, '最初のコマを描いた時点の進み具合が違う')
  assert.deepEqual(f.px, [255, 0, 0], '最初のコマの絵が違う')
  assert.ok(f.loads.includes('/slow.png'), '後ろの素材を読み始めていない')
  assert.equal(f.aborted, 1, 'destroy しても後ろの取得が止まらない')
  assert.equal(f.audioStartedBeforeFirst, true, '音源の取得が初回描画を待っている')
})

test('未着の画像はプレースホルダで描き、到着後に差し替わって書き出し（Node/Skia）と一致する', { skip, timeout: 60_000 }, async () => {
  const r = await getResult()
  assert.equal(r.error, undefined, r.error)
  const p = r.placeholderAndParity
  // 未着時は青ではなくプレースホルダ（暗紫系）が描かれている
  assert.notDeepEqual(p.placeholderPx, [0, 0, 255], '未着なのに本物の絵になっていた')
  assert.ok((p.placeholderPx[2] as number) > 20, `プレースホルダが描かれていない: ${p.placeholderPx}`)
  assert.deepEqual(p.afterPx, [0, 0, 255], '到着後に本物の絵へ差し替わっていない')

  // 書き出し（loadAssets + nodePlatform）と試写の見た目が一致することを確認
  const comp = composition({
    width: 32, height: 32, fps: 30, duration: 60,
    render: () => [
      seq(30, () => image(fastPath, { fit: 'fill' })),
      seq(30, () => image(farPath, { fit: 'fill', alt: 'loading' }), { from: 30 }),
    ],
  })
  const nodeAssets = await loadAssets(comp, {}, nodePlatform)
  const prefix = 'data:image/png;base64,'
  for (const [frame, dataUrl] of [[0, p.nearPng], [40, p.farPng]] as const) {
    assert.ok(dataUrl.startsWith(prefix))
    const web = await shotFromPng(Buffer.from(dataUrl.slice(prefix.length), 'base64'))
    const node = shoot(comp, {}, frame, nodeAssets)
    const score = ssim(web, node)
    assert.ok(score > 0.99, `コマ ${frame}: 書き出しと試写の SSIM (${score.toFixed(4)}) が一致しない`)
  }
})

test('同じ内容の画像は別 URL でも重複デコードせず同じ実体を使い回す', { skip, timeout: 60_000 }, async () => {
  const r = await getResult()
  assert.equal(r.error, undefined, r.error)
  assert.equal(r.dedup.sameAB, true, '並列で読んだ同一内容の別 URL が同じ実体になっていない')
  assert.equal(r.dedup.sameAC, true, '続けて読んだ同一内容の別 URL が同じ実体になっていない')
  assert.deepEqual([r.dedup.width, r.dedup.height], [32, 32])
})