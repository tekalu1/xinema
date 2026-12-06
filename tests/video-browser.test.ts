// 動画ノード: ブラウザー（Chrome の <video>+canvas）と Node（ffmpeg→Skia）で、同じコマが同じ見た目になるか比べる。
// 動画の圧縮・デコードの差を許すため、SSIM の下限は 0.97。Chrome が無い環境では飛ばす（CI の Linux では走る）。
import { after, before, test } from 'node:test'
import assert from 'node:assert/strict'
import { spawn, spawnSync, type ChildProcess } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { createServer, type Server } from 'node:http'
import { stripTypeScriptTypes } from 'node:module'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { composition, video } from '../src/index.ts'
import { loadAssets, nodePlatform, prepareFrame } from '../src/node.ts'
import { scan, shoot, shotFromPng, ssim } from './helpers/pixels.ts'
import { hasFfmpeg, isBlue, isGreen, isRed, makeColorVideo } from './helpers/video.ts'

const ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)))
const FRAMES = [5, 15, 25] // 赤・緑・青のそれぞれの中ほど
const PREDS = [isRed, isGreen, isBlue]
const THRESHOLD = 0.97
const ff = hasFfmpeg()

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
  await post(out)
} catch (e) {
  await post({ error: String(e && e.stack || e) })
}
</script>`

const chrome = findChrome()
const skip = !ff ? 'ffmpeg が見つからない' : chrome ? false : 'Chrome が見つからない'
let dir: string
let clip: string
let server: Server
let base: string
let child: ChildProcess | undefined
let resolveResult: (v: { error?: string; failures: string[]; frames: Record<string, string>; diag?: Record<string, unknown> }) => void
const result = new Promise<Parameters<typeof resolveResult>[0]>((r) => {
  resolveResult = r
})

before(async () => {
  if (skip) return
  dir = await mkdtemp(join(tmpdir(), 'xinema-video-browser-'))
  clip = join(dir, 'clip.mp4')
  await makeColorVideo(clip)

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
      if (url.pathname === '/clip.mp4') {
        const buf = await readFile(clip)
        const range = /^bytes=(\d+)-(\d*)$/.exec(req.headers.range ?? '')
        if (range) {
          const start = Number(range[1])
          const end = range[2] ? Math.min(Number(range[2]), buf.length - 1) : buf.length - 1
          res.writeHead(206, {
            'content-type': 'video/mp4',
            'content-range': `bytes ${start}-${end}/${buf.length}`,
            'accept-ranges': 'bytes',
            'cache-control': 'no-store',
          })
          return res.end(buf.subarray(start, end + 1))
        }
        res.writeHead(200, { 'content-type': 'video/mp4', 'accept-ranges': 'bytes', 'cache-control': 'no-store' })
        return res.end(buf)
      }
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

test('動画ノード: ブラウザーと Node で同じコマが同じ見た目になる（SSIM）', { skip, timeout: 120_000 }, async (t) => {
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
      `${base}/?frames=${FRAMES.join(',')}`,
    ],
    { stdio: 'ignore' },
  )
  const timer = new Promise<never>((_, rej) => setTimeout(() => rej(new Error('Chrome から結果が来ない（90 秒）')), 90_000).unref())
  const got = await Promise.race([result, timer])
  assert.equal(got.error, undefined, got.error)
  assert.deepEqual(got.failures, [], 'ブラウザーで素材の読み込みに失敗')
  t.diagnostic(`diag: ${JSON.stringify(got.diag)}`)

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
})
