// ブラウザー（Chrome）と Node（Skia）で、同じ場面コードが同じ見た目になるかを比べる。
// Chrome が見つからないときは飛ばす（CHROME_PATH で指定もできる）。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { loadAssets, nodePlatform } from '../src/node.ts'
import { makeScene, sampleProps } from './helpers/scene.ts'
import { bgPng, scan, shoot, shotFromPng, ssim } from './helpers/pixels.ts'
import { findChrome, ROOT, runInChrome } from './helpers/chrome.ts'

const FONT = join(ROOT, 'tests', 'fixtures', 'XinemaTestSans-Black.ttf')
const FRAMES = [20, 160, 299] // 1 つ目の字幕の落ち着いたあと／2 つ目の字幕の途中／最後の拡大の山
const THRESHOLD = 0.97

const PAGE = `<!doctype html><meta charset="utf-8"><title>xinema</title>
<script type="module">
import { makeScene, sampleProps } from '/tests/helpers/scene.ts'
import { browserPlatform, loadAssets, drawFrame } from '/src/browser.ts'
const post = (o) => fetch('/result', { method: 'POST', body: JSON.stringify(o) })
try {
  const frames = ${JSON.stringify(FRAMES)}
  const comp = makeScene('/font.ttf')
  const props = sampleProps('/bg.png')
  const assets = await loadAssets(comp, props, browserPlatform)
  const canvas = document.createElement('canvas')
  canvas.width = comp.width
  canvas.height = comp.height
  const ctx = canvas.getContext('2d')
  const out = { failures: assets.failures.map((f) => f.kind + ':' + f.src + ':' + String(f.error)), frames: {} }
  for (const f of frames) {
    drawFrame(ctx, comp, props, f, assets)
    out.frames[f] = canvas.toDataURL('image/png')
  }
  await post(out)
} catch (e) {
  await post({ error: String(e && e.stack || e) })
}
</script>`

const chrome = findChrome()

test(
  'ブラウザー（Chrome）と Node（Skia）で、同じ場面が同じ見た目になる（SSIM）',
  { skip: chrome ? false : 'Chrome が見つからない', timeout: 120_000 },
  async (t) => {
    const dir = await mkdtemp(join(tmpdir(), 'xinema-browser-'))
    try {
      const bgPath = join(dir, 'bg.png')
      await writeFile(bgPath, bgPng())
      const got = await runInChrome<{ error?: string; failures: string[]; frames: Record<string, string> }>(chrome as string, {
        page: PAGE,
        files: {
          '/font.ttf': { type: 'font/ttf', body: await readFile(FONT) },
          '/bg.png': { type: 'image/png', body: await readFile(bgPath) },
        },
      })
      assert.equal(got.error, undefined, got.error)
      assert.deepEqual(got.failures, [], 'ブラウザーで素材の読み込みに失敗')

      // Node 側
      const comp = makeScene(FONT)
      const props = sampleProps(bgPath)
      const assets = await loadAssets(comp, props, nodePlatform)
      assert.deepEqual(assets.failures, [], 'Node で素材の読み込みに失敗')

      for (const f of FRAMES) {
        const dataUrl = got.frames[String(f)]
        const prefix = 'data:image/png;base64,'
        if (!dataUrl?.startsWith(prefix)) assert.fail(`コマ ${f} の画像が無い`)
        const web = await shotFromPng(Buffer.from(dataUrl.slice(prefix.length), 'base64'))
        const node = shoot(comp, props, f, assets)
        // 文字が出ていない絵どうしで一致、にならないように、字幕の白・黄の文字が出ていることを確かめる
        const letters = (r: number, g: number, b: number) => (r > 240 && g > 215 && b > 240) || (r > 240 && g > 215 && b < 60)
        assert.ok(scan(node, letters).count > 1000, `コマ ${f}: Node の字幕が出ていない`)
        assert.ok(scan(web, letters).count > 1000, `コマ ${f}: ブラウザーの字幕が出ていない`)
        const score = ssim(web, node)
        t.diagnostic(`コマ ${f}: SSIM ${score.toFixed(4)}`)
        assert.ok(score > THRESHOLD, `コマ ${f}: SSIM ${score.toFixed(4)} が ${THRESHOLD} 以下`)
      }
    } finally {
      await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }).catch(() => {})
    }
  },
)
