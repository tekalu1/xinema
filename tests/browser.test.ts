// ブラウザー（Chrome の <canvas>）と Node（Skia）で、同じ場面コードが同じ見た目になるかを比べる。
// Chrome が見つからないときは飛ばす（CHROME_PATH で指定もできる）。
import { after, before, test } from 'node:test'
import assert from 'node:assert/strict'
import { spawn, spawnSync, type ChildProcess } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { createServer, type Server } from 'node:http'
import { stripTypeScriptTypes } from 'node:module'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createCanvas } from '@napi-rs/canvas'
import { loadAssets, nodePlatform } from '../src/node.ts'
import { makeScene, sampleProps } from './helpers/scene.ts'
import { scan, shoot, shotFromPng, ssim } from './helpers/pixels.ts'

const ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)))
const FONT = join(ROOT, 'tests', 'fixtures', 'XinemaTestSans-Black.ttf')
const FRAMES = [20, 160, 299] // 1 つ目の字幕の落ち着いたあと／2 つ目の字幕の途中／最後の拡大の山
const THRESHOLD = 0.97

function findChrome(): string | undefined {
  const fromEnv = process.env['CHROME_PATH']
  if (fromEnv && existsSync(fromEnv)) return fromEnv
  const fixed = [
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  ]
  for (const p of fixed) if (existsSync(p)) return p
  for (const name of ['google-chrome', 'google-chrome-stable', 'chromium', 'chromium-browser']) {
    const r = spawnSync(process.platform === 'win32' ? 'where' : 'which', [name], { encoding: 'utf8' })
    const first = r.status === 0 ? r.stdout.split(/\r?\n/)[0]?.trim() : ''
    if (first) return first
  }
  return undefined
}

const PAGE = `<!doctype html><meta charset="utf-8"><title>xinema</title>
<script type="module">
import { makeScene, sampleProps } from '/tests/helpers/scene.ts'
import { browserPlatform, loadAssets, drawFrame } from '/src/browser.ts'
const post = (o) => fetch('/result', { method: 'POST', body: JSON.stringify(o) })
try {
  const frames = new URLSearchParams(location.search).get('frames').split(',').map(Number)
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
let dir: string
let bgPath: string
let server: Server
let base: string
let child: ChildProcess | undefined
let resolveResult: (v: { error?: string; failures: string[]; frames: Record<string, string> }) => void
const result = new Promise<Parameters<typeof resolveResult>[0]>((r) => {
  resolveResult = r
})

before(async () => {
  if (!chrome) return
  dir = await mkdtemp(join(tmpdir(), 'xinema-browser-'))
  // 背景に使う画像（決まった絵。縦長）
  const c = createCanvas(540, 960)
  const ctx = c.getContext('2d')
  const g = ctx.createLinearGradient(0, 0, 540, 960)
  g.addColorStop(0, '#1f6feb')
  g.addColorStop(0.5, '#d946ef')
  g.addColorStop(1, '#f59e0b')
  ctx.fillStyle = g
  ctx.fillRect(0, 0, 540, 960)
  ctx.fillStyle = 'rgba(255,255,255,0.35)'
  for (let i = 0; i < 6; i++) ctx.fillRect(40 + i * 80, 100 + i * 120, 120, 120)
  bgPath = join(dir, 'bg.png')
  await writeFile(bgPath, c.toBuffer('image/png'))

  server = createServer((req, res) => {
    void (async () => {
      const url = new URL(req.url ?? '/', 'http://localhost')
      const send = (code: number, type: string, body: string | Buffer) => {
        res.writeHead(code, { 'content-type': type, 'cache-control': 'no-store' })
        res.end(body)
      }
      if (req.method === 'POST' && url.pathname === '/result') {
        const chunks: Buffer[] = []
        for await (const ch of req) chunks.push(ch as Buffer)
        send(200, 'text/plain', 'ok')
        resolveResult(JSON.parse(Buffer.concat(chunks).toString('utf8')))
        return
      }
      if (url.pathname === '/') return send(200, 'text/html; charset=utf-8', PAGE)
      if (url.pathname === '/font.ttf') return send(200, 'font/ttf', await readFile(FONT))
      if (url.pathname === '/bg.png') return send(200, 'image/png', await readFile(bgPath))
      if (/^\/(src|tests\/helpers)\/[\w.-]+\.ts$/.test(url.pathname)) {
        const file = resolve(ROOT, '.' + url.pathname)
        if (file.startsWith(ROOT + sep) && existsSync(file)) {
          const code = stripTypeScriptTypes(await readFile(file, 'utf8'), { mode: 'strip' })
          return send(200, 'text/javascript; charset=utf-8', code)
        }
      }
      send(404, 'text/plain', 'not found')
    })().catch((e: unknown) => {
      res.writeHead(500)
      res.end(String(e))
    })
  })
  await new Promise<void>((ok) => server.listen(0, '127.0.0.1', ok))
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
})

after(async () => {
  if (child?.pid) {
    if (process.platform === 'win32') spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'])
    else child.kill('SIGKILL')
  }
  server?.close()
  server?.closeAllConnections()
  if (dir) await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }).catch(() => {})
})

test(
  'ブラウザー（Chrome）と Node（Skia）で、同じ場面が同じ見た目になる（SSIM）',
  { skip: chrome ? false : 'Chrome が見つからない', timeout: 120_000 },
  async (t) => {
    const profile = join(dir, 'profile')
    child = spawn(
      chrome as string,
      [
        '--headless=new',
        '--disable-gpu',
        '--no-sandbox',
        '--no-first-run',
        '--no-default-browser-check',
        `--user-data-dir=${profile}`,
        '--window-size=1200,2000',
        `${base}/?frames=${FRAMES.join(',')}`,
      ],
      { stdio: 'ignore' },
    )
    const timer = new Promise<never>((_, rej) => setTimeout(() => rej(new Error('Chrome から結果が来ない（90 秒）')), 90_000).unref())
    const got = await Promise.race([result, timer])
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
      const letters = (r: number, g: number, b: number) => r > 240 && g > 215 && b > 240 || (r > 240 && g > 215 && b < 60)
      assert.ok(scan(node, letters).count > 1000, `コマ ${f}: Node の字幕が出ていない`)
      assert.ok(scan(web, letters).count > 1000, `コマ ${f}: ブラウザーの字幕が出ていない`)
      const score = ssim(web, node)
      t.diagnostic(`コマ ${f}: SSIM ${score.toFixed(4)}`)
      assert.ok(score > THRESHOLD, `コマ ${f}: SSIM ${score.toFixed(4)} が ${THRESHOLD} 以下`)
    }
  },
)
