// 非等方スケール・縦書き・EffectNode・高速 grain/glow/rgb が、ブラウザー（Chrome）と Node（Skia）で同じ見た目になるか（SSIM）。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { loadAssets, nodePlatform } from '../src/node.ts'
import { FX_PANEL, renderEffectsScene } from './helpers/render-effects-scene.ts'
import { scan, shoot, shotFromPng, ssim } from './helpers/pixels.ts'
import type { Shot } from './helpers/pixels.ts'
import { findChrome, ROOT, runInChrome } from './helpers/chrome.ts'

const FONT = join(ROOT, 'tests', 'fixtures', 'XinemaTestSans-Black.ttf')
const FRAMES = [0, 4]
const NAMES = ['scale+vertical', 'node-rgb+glow', 'node-grain', 'vertical-multi', 'effect-full']
const THRESHOLD = 0.94

const PAGE = `<!doctype html><meta charset="utf-8"><title>xinema fx</title>
<script type="module">
import { renderEffectsScene } from '/tests/helpers/render-effects-scene.ts'
import { browserPlatform, loadAssets, drawFrame } from '/src/browser.ts'
const post = (o) => fetch('/result', { method: 'POST', body: JSON.stringify(o) })
try {
  const comp = renderEffectsScene('/font.ttf')
  const assets = await loadAssets(comp, {}, browserPlatform)
  const canvas = document.createElement('canvas')
  canvas.width = comp.width
  canvas.height = comp.height
  const ctx = canvas.getContext('2d')
  const out = { failures: assets.failures.map((f) => f.kind + ':' + f.src + ':' + String(f.error)), frames: {} }
  for (const f of ${JSON.stringify(FRAMES)}) {
    drawFrame(ctx, comp, {}, f, assets)
    out.frames[f] = canvas.toDataURL('image/png')
  }
  await post(out)
} catch (e) {
  await post({ error: String(e && e.stack || e) })
}
</script>`

const crop = (s: Shot, panel: number): Shot => {
  const data = new Uint8ClampedArray(FX_PANEL * s.height * 4)
  for (let y = 0; y < s.height; y++) {
    data.set(s.data.subarray((y * s.width + panel * FX_PANEL) * 4, (y * s.width + (panel + 1) * FX_PANEL) * 4), y * FX_PANEL * 4)
  }
  return {
    width: FX_PANEL,
    height: s.height,
    data,
    px: (x, y) => {
      const i = (y * FX_PANEL + x) * 4
      return [data[i] as number, data[i + 1] as number, data[i + 2] as number, data[i + 3] as number]
    },
  }
}

const chrome = findChrome()

test(
  '非等方スケール・縦書き・EffectNode・高速 grain/glow/rgb が、Chrome と Node（Skia）で一致する（SSIM）',
  { skip: chrome ? false : 'Chrome が見つからない', timeout: 120_000 },
  async (t) => {
    const got = await runInChrome<{ error?: string; failures: string[]; frames: Record<string, string> }>(chrome as string, {
      page: PAGE,
      files: { '/font.ttf': { type: 'font/ttf', body: await readFile(FONT) } },
    })
    assert.equal(got.error, undefined, got.error)
    assert.deepEqual(got.failures, [], 'ブラウザーで素材の読み込みに失敗')

    const comp = renderEffectsScene(FONT)
    const assets = await loadAssets(comp, {}, nodePlatform)
    assert.deepEqual(assets.failures, [], 'Node で素材の読み込みに失敗')

    for (const f of FRAMES) {
      const dataUrl = got.frames[String(f)]
      const prefix = 'data:image/png;base64,'
      if (!dataUrl?.startsWith(prefix)) assert.fail(`コマ ${f} の画像が無い`)
      const web = await shotFromPng(Buffer.from(dataUrl.slice(prefix.length), 'base64'))
      const node = shoot(comp, {}, f, assets)
      NAMES.forEach((name, i) => {
        const lit = (r: number, g: number, b: number) => r > 60 || g > 60 || b > 60
        assert.ok(scan(crop(node, i), lit).count > 500, `コマ ${f} ${name}: Node の絵が出ていない`)
        assert.ok(scan(crop(web, i), lit).count > 500, `コマ ${f} ${name}: ブラウザーの絵が出ていない`)
        const score = ssim(crop(web, i), crop(node, i))
        t.diagnostic(`コマ ${f} ${name}: SSIM ${score.toFixed(4)}`)
        assert.ok(score > THRESHOLD, `コマ ${f} ${name}: SSIM ${score.toFixed(4)} が ${THRESHOLD} 以下`)
      })
    }
  },
)
