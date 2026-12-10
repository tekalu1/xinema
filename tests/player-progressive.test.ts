// 段階読み込み: 最初のコマに要る素材だけで描き始め、destroy で残りの取得が止まること。
// Chrome が見つからないときは飛ばす（CI の Linux には入っている）。
import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createCanvas } from '@napi-rs/canvas'
import { findChrome, runInChrome } from './helpers/chrome.ts'
import type { Served } from './helpers/chrome.ts'

const solidPng = (color: string): Buffer => {
  const c = createCanvas(16, 16)
  const ctx = c.getContext('2d')
  ctx.fillStyle = color
  ctx.fillRect(0, 0, 16, 16)
  return c.toBuffer('image/png')
}

const PAGE = `<!doctype html><meta charset="utf-8"><title>xinema player progressive</title>
<script type="module">
import { composition, image, seq } from '/src/index.ts'
import { browserPlatform, createPlayer } from '/src/browser.ts'
const post = (o) => fetch('/result', { method: 'POST', body: JSON.stringify(o) })
const wait = (ms) => new Promise((r) => setTimeout(r, ms))
const result = {}
try {
  const loads = []
  let aborted = 0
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
  const comp = composition({ width: 16, height: 16, fps: 30, duration: 30,
    render: () => [seq(10, image('/fast.png')), seq(20, image('/slow.png'), { from: 10 })] })
  const canvas = document.createElement('canvas')
  document.body.append(canvas)
  const pl = createPlayer(canvas, comp, {}, { platform })
  const t0 = performance.now()
  await new Promise((resolve) => { const off = pl.on('frame', () => { off(); resolve() }) })
  const firstMs = performance.now() - t0
  const progressAtFirst = pl.progress
  const px = Array.from(canvas.getContext('2d').getImageData(8, 8, 1, 1).data).slice(0, 3)
  pl.destroy()
  await wait(300)
  result.firstFrame = { firstMs, progressAtFirst, px, loads: [...loads], aborted }
} catch (e) { result.error = String((e && e.stack) || e) }
await post(result)
</script>`

type Result = {
  error?: string
  firstFrame: { firstMs: number; progressAtFirst: { loaded: number; total: number }; px: number[]; loads: string[]; aborted: number }
}

const chrome = findChrome()
const skip = chrome ? false : 'Chrome が見つからない'

let dir: string | undefined
let ran: Promise<Result> | undefined
const getResult = (): Promise<Result> =>
  (ran ??= (async () => {
    dir = await mkdtemp(join(tmpdir(), 'xinema-player-progressive-'))
    const files: Record<string, Served> = {
      '/fast.png': { type: 'image/png', body: solidPng('#ff0000') },
      '/slow.png': { type: 'image/png', body: solidPng('#0000ff') },
    }
    return runInChrome<Result>(chrome as string, { page: PAGE, files })
  })())

after(async () => {
  if (ran) await ran.catch(() => {})
  if (dir) await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }).catch(() => {})
})

test('最初のコマは全体を待たずに描き、destroy で残りの取得を止める', { skip, timeout: 60_000 }, async () => {
  const r = await getResult()
  assert.equal(r.error, undefined, r.error)
  const f = r.firstFrame
  assert.ok(f.firstMs < 1000, `最初のコマに ${f.firstMs.toFixed(0)} ms かかった（全体の読み込みを待っている）`)
  assert.deepEqual(f.progressAtFirst, { loaded: 1, total: 2 }, '最初のコマを描いた時点の進み具合が違う')
  assert.deepEqual(f.px, [255, 0, 0], '最初のコマの絵が違う')
  assert.ok(f.loads.includes('/slow.png'), '後ろの素材を読み始めていない')
  assert.equal(f.aborted, 1, 'destroy しても後ろの取得が止まらない')
})