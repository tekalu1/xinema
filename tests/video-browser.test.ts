// 動画ノード: ブラウザー（Chrome の <video>+canvas）と Node（ffmpeg→Skia）で、同じコマが同じ見た目になるか比べる。
// 動画の圧縮・デコードの差を許すため、SSIM の下限は 0.97。Chrome が無い環境では飛ばす（CI の Linux では走る）。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { composition, video } from '../src/index.ts'
import { loadAssets, nodePlatform, prepareFrame } from '../src/node.ts'
import { findChrome, runInChrome } from './helpers/chrome.ts'
import { scan, shoot, shotFromPng, ssim } from './helpers/pixels.ts'
import { hasFfmpeg, isBlue, isGreen, isRed, makeColorVideo } from './helpers/video.ts'

const FRAMES = [5, 15, 25] // 赤・緑・青のそれぞれの中ほど
const PREDS = [isRed, isGreen, isBlue]
const THRESHOLD = 0.97
const ff = hasFfmpeg()

const PAGE = `<!doctype html><meta charset="utf-8"><title>xinema</title>
<script type="module">
import { composition, video } from '/src/index.ts'
import { browserPlatform, loadAssets, drawFrame, prepareFrame } from '/src/browser.ts'
const post = (o) => fetch('/result', { method: 'POST', body: JSON.stringify(o) })
try {
  const frames = new URLSearchParams(location.search).get('frames').split(',').map(Number)
  const comp = composition({ width: 64, height: 48, fps: 10, duration: 30, render: () => video('/clip.mp4') })
  const assets = await loadAssets(comp, {}, browserPlatform)
  const canvas = document.createElement('canvas')
  canvas.width = comp.width
  canvas.height = comp.height
  const ctx = canvas.getContext('2d')
  const out = { failures: assets.failures.map((f) => f.kind + ':' + f.src + ':' + String(f.error)), frames: {}, diag: {} }
  for (const f of frames) {
    await prepareFrame(comp, {}, f, assets)
    const el = assets.video('/clip.mp4').el
    out.diag[f] = { ct: el.currentTime, rs: el.readyState, seeking: el.seeking, paused: el.paused }
    drawFrame(ctx, comp, {}, f, assets)
    out.frames[f] = canvas.toDataURL('image/png')
  }
  await assets.dispose()
  const pair = composition({ width: 128, height: 48, fps: 10, duration: 10, render: () => [
    video('/clip.mp4', { width: 64 }), video('/clip.mp4', { x: 64, width: 64, trim: [1] }),
  ] })
  const paired = await loadAssets(pair, {}, browserPlatform)
  try {
    canvas.width = pair.width
    await prepareFrame(pair, {}, 0, paired)
    drawFrame(ctx, pair, {}, 0, paired)
    out.frames.pair = canvas.toDataURL('image/png')
  } finally {
    await paired.dispose()
  }
  await post(out)
} catch (e) {
  await post({ error: String(e && e.stack || e) })
}
</script>`

// rVFC（絵が出た合図）が来ない環境（非表示の <video>・隠れた窓）でも、seek が長く止まらないこと。
const RVFC_PAGE = `<!doctype html><meta charset="utf-8"><title>xinema</title>
<script type="module">
import { composition, video } from '/src/index.ts'
import { browserPlatform, loadAssets, prepareFrame } from '/src/browser.ts'
const post = (o) => fetch('/result', { method: 'POST', body: JSON.stringify(o) })
try {
  HTMLVideoElement.prototype.requestVideoFrameCallback = () => 0
  const comp = composition({ width: 64, height: 48, fps: 10, duration: 30, render: () => video('/clip.mp4') })
  const assets = await loadAssets(comp, {}, browserPlatform)
  const t0 = performance.now()
  await prepareFrame(comp, {}, 15, assets)
  const ms = performance.now() - t0
  await assets.dispose()
  await post({ failures: assets.failures.length, ms })
} catch (e) {
  await post({ error: String(e && e.stack || e) })
}
</script>`

// 動画の情報がいつまでも来ないとき。src を捨てて何のイベントも起きなくし、8 秒の上限だけを 50ms に縮める。
const METADATA_PAGE = `<!doctype html><meta charset="utf-8"><title>xinema</title>
<script type="module">
import { composition, video } from '/src/index.ts'
import { browserPlatform, loadAssets } from '/src/browser.ts'
const post = (o) => fetch('/result', { method: 'POST', body: JSON.stringify(o) })
try {
  Object.defineProperty(HTMLMediaElement.prototype, 'src', { configurable: true, set() {}, get: () => '' })
  const real = window.setTimeout.bind(window)
  window.setTimeout = (fn, ms) => real(fn, ms === 8000 ? 50 : ms)
  const comp = composition({ width: 64, height: 48, fps: 10, duration: 30, render: () => video('/never.mp4') })
  const assets = await loadAssets(comp, {}, browserPlatform)
  await post({ failures: assets.failures.map((f) => String(f.error)) })
} catch (e) {
  await post({ error: String(e && e.stack || e) })
}
</script>`

const chrome = findChrome()
const skip =!ff ? 'ffmpeg が見つからない' : chrome ? false : 'Chrome が見つからない'

test('動画ノード: 情報が来ない動画は、上限で読み込みの失敗にする', { skip: chrome ? false : 'Chrome が見つからない', timeout: 60_000 }, async () => {
  const got = await runInChrome<{ error?: string; failures: string[] }>(chrome as string, { page: METADATA_PAGE })
  assert.equal(got.error, undefined, got.error)
  assert.equal(got.failures.length, 1)
  assert.match(got.failures[0] as string, /動画の情報が読めない/)
})

test('動画ノード: rVFC が来なくても seek は保険の 4 秒まで待たない', { skip, timeout: 120_000 }, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'xinema-video-rvfc-'))
  try {
    const clip = join(dir, 'clip.mp4')
    await makeColorVideo(clip)
    const got = await runInChrome<{ error?: string; failures: number; ms: number }>(chrome as string, {
      page: RVFC_PAGE,
      path: '/',
      files: { '/clip.mp4': { type: 'video/mp4', body: await readFile(clip) } },
    })
    assert.equal(got.error, undefined, got.error)
    assert.equal(got.failures, 0)
    assert.ok(got.ms < 2000, `seek に ${Math.round(got.ms)}ms かかった（rVFC を待ち続けている）`)
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }).catch(() => {})
  }
})

test('動画ノード: ブラウザーと Node で同じコマが同じ見た目になる（SSIM）', { skip, timeout: 120_000 }, async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'xinema-video-browser-'))
  try {
    const clip = join(dir, 'clip.mp4')
    await makeColorVideo(clip)
    const got = await runInChrome<{ error?: string; failures: string[]; frames: Record<string, string>; diag?: Record<string, unknown> }>(
      chrome as string,
      {
        page: PAGE,
        path: `/?frames=${FRAMES.join(',')}`,
        files: { '/clip.mp4': { type: 'video/mp4', body: await readFile(clip) } },
      },
    )
    assert.equal(got.error, undefined, got.error)
    assert.deepEqual(got.failures, [], 'ブラウザーで素材の読み込みに失敗')
    t.diagnostic(`diag: ${JSON.stringify(got.diag)}`)

    const pair = await shotFromPng(Buffer.from(got.frames.pair!.split(',')[1]!, 'base64'))
    const [r, g, b] = pair.px(32, 24)
    const [r2, g2, b2] = pair.px(96, 24)
    assert.ok(isRed(r, g, b))
    assert.ok(isGreen(r2, g2, b2))

    // Node 側
    const comp = composition({ width: 64, height: 48, fps: 10, duration: 30, render: () => video(clip) })
    const assets = await loadAssets(comp, {}, nodePlatform)
    try {
      assert.deepEqual(assets.failures, [], 'Node で素材の読み込みに失敗')
      for (const [i, f] of FRAMES.entries()) {
        const dataUrl = got.frames[String(f)]
        const prefix = 'data:image/png;base64,'
        if (!dataUrl?.startsWith(prefix)) assert.fail(`コマ ${f} の画像が無い`)
        const web = await shotFromPng(Buffer.from(dataUrl.slice(prefix.length), 'base64'))
        await prepareFrame(comp, {}, f, assets)
        const node = shoot(comp, {}, f, assets)
        // 動画が出ていない絵どうしで一致、にならないように、そのコマの色が両方に出ていることを確かめる
        const pred = PREDS[i]!
        assert.ok(scan(node, pred).count > 2000, `コマ ${f}: Node の動画が出ていない`)
        const [wr, wg, wb] = web.px(32, 24)
        t.diagnostic(`コマ ${f}: web 中央 (${wr},${wg},${wb})`)
        assert.ok(scan(web, pred).count > 2000, `コマ ${f}: ブラウザーの動画が出ていない (${wr},${wg},${wb})`)
        const score = ssim(web, node)
        t.diagnostic(`コマ ${f}: SSIM ${score.toFixed(4)}`)
        assert.ok(score > THRESHOLD, `コマ ${f}: SSIM ${score.toFixed(4)} が ${THRESHOLD} 以下`)
      }
    } finally {
      await assets.dispose()
    }
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }).catch(() => {})
  }
})
