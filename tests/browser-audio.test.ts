// ブラウザーの音（Web Audio）の部品を、Chrome headless の OfflineAudioContext で確かめる。
// Chrome が見つからないときは飛ばす（CHROME_PATH で指定もできる）。CI（Linux）には入っている。
import { after, before, test } from 'node:test'
import assert from 'node:assert/strict'
import { spawn, spawnSync, type ChildProcess } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { createServer, type Server } from 'node:http'
import { stripTypeScriptTypes } from 'node:module'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { readFile } from 'node:fs/promises'

const ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)))
const SR = 48000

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

/** モノラル 16 ビットの wav（440 Hz・振幅 0.5）。 */
function wav(seconds: number): Buffer {
  const n = Math.round(seconds * SR)
  const buf = Buffer.alloc(44 + n * 2)
  buf.write('RIFF', 0)
  buf.writeUInt32LE(36 + n * 2, 4)
  buf.write('WAVEfmt ', 8)
  buf.writeUInt32LE(16, 16)
  buf.writeUInt16LE(1, 20) // PCM
  buf.writeUInt16LE(1, 22) // モノラル
  buf.writeUInt32LE(SR, 24)
  buf.writeUInt32LE(SR * 2, 28)
  buf.writeUInt16LE(2, 32)
  buf.writeUInt16LE(16, 34)
  buf.write('data', 36)
  buf.writeUInt32LE(n * 2, 40)
  for (let i = 0; i < n; i++) buf.writeInt16LE(Math.round(0.5 * 32767 * Math.sin((2 * Math.PI * 440 * i) / SR)), 44 + i * 2)
  return buf
}

const PAGE = `<!doctype html><meta charset="utf-8"><title>xinema audio</title>
<script type="module">
import { composition, seq, sound } from '/src/index.ts'
import { createBrowserAudio } from '/src/browser-audio.ts'
const post = (o) => fetch('/result', { method: 'POST', body: JSON.stringify(o) })
const SR = ${SR}
// 秒の窓ごとの最大の絶対値
const peaks = (data, windows) => windows.map(([a, b]) => {
  let m = 0
  for (let i = Math.round(a * SR); i < Math.round(b * SR); i++) m = Math.max(m, Math.abs(data[i]))
  return m
})
async function run(comp, seconds, windows, drive) {
  const ctx = new OfflineAudioContext(2, Math.round(seconds * SR), SR)
  const audio = await createBrowserAudio(ctx, comp, {})
  drive(audio)
  const buf = await ctx.startRendering()
  return { length: buf.length, peaks: peaks(buf.getChannelData(0), windows), failures: audio.failures.length }
}
try {
  const base = { width: 8, height: 8, fps: 30 }
  // 1.0〜2.0 秒: 前半（コマ 0〜14）は音量 0、後半は 1。2.0〜2.5 秒: そのまま鳴らす
  const scene = composition({ ...base, duration: 90, render: () => [
    seq(30, sound('/long.wav', { volume: (f) => (f < 15 ? 0 : 1) }), { from: 30 }),
    seq(15, sound('/long.wav'), { from: 60 }),
  ] })
  const out = {}
  out.a = await run(scene, 3, [[0, 0.95], [1.05, 1.45], [1.55, 1.95], [2.05, 2.45], [2.6, 3]], (a) => a.start(0))
  // 1.5 秒（コマ 45）から。途中から始めると、残りだけ鳴る
  out.b = await run(scene, 1.5, [[0.05, 0.45], [0.55, 0.95], [1.05, 1.5]], (a) => a.start(45))
  // 鳴らしている最中に seek: 古い音が残らず、新しい位置から鳴る
  out.c = await run(scene, 1, [[0.05, 0.45], [0.55, 1]], (a) => { a.start(0); a.seek(60) })
  // 止めたら鳴らない。止めたまま seek しても鳴らない
  out.d = await run(scene, 3, [[0, 3]], (a) => { a.start(0); a.stop(); a.seek(30) })
  // loop + trim: 0.25 秒の音を、区間の終わり（2 秒）まで繰り返す
  const looped = composition({ ...base, duration: 60, render: () => sound('/short.wav', { loop: true, trim: [0, 0.2] }) })
  out.e = await run(looped, 2, [[0.05, 0.15], [1.05, 1.15], [1.85, 1.95]], (a) => a.start(0))
  // 読めない音は、ほかを止めない
  const broken = composition({ ...base, duration: 30, render: () => [sound('/missing.wav'), sound('/long.wav')] })
  out.f = await run(broken, 1, [[0.05, 0.9]], (a) => a.start(0))
  await post(out)
} catch (e) {
  await post({ error: String(e && e.stack || e) })
}
</script>`

const chrome = findChrome()
const skip: string | false = chrome || process.env['CI'] ? false : 'Chrome が見つからない'
let dir: string
let server: Server
let base: string
let child: ChildProcess | undefined
let resolveResult: (v: Record<string, unknown>) => void
const result = new Promise<Record<string, unknown>>((r) => {
  resolveResult = r
})

before(async () => {
  if (!chrome) return
  dir = await mkdtemp(join(tmpdir(), 'xinema-browser-audio-'))
  const long = wav(2)
  const short = wav(0.25)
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
        resolveResult(JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>)
        return
      }
      if (url.pathname === '/') return send(200, 'text/html; charset=utf-8', PAGE)
      if (url.pathname === '/long.wav') return send(200, 'audio/wav', long)
      if (url.pathname === '/short.wav') return send(200, 'audio/wav', short)
      if (/^\/src\/[\w.-]+\.ts$/.test(url.pathname)) {
        const file = resolve(ROOT, '.' + url.pathname)
        if (file.startsWith(ROOT + sep) && existsSync(file)) {
          return send(200, 'text/javascript; charset=utf-8', stripTypeScriptTypes(await readFile(file, 'utf8'), { mode: 'strip' }))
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

type Run = { length: number; peaks: number[]; failures: number }

test('ブラウザーの音（Web Audio）: 長さ・開始・音量・途中から・seek・停止・ループが、OfflineAudioContext で合う', { skip, timeout: 120_000 }, async () => {
  child = spawn(
    chrome as string,
    ['--headless=new', '--disable-gpu', '--no-sandbox', '--no-first-run', '--no-default-browser-check', `--user-data-dir=${join(dir, 'profile')}`, base],
    { stdio: 'ignore' },
  )
  const timer = new Promise<never>((_, rej) => setTimeout(() => rej(new Error('Chrome から結果が来ない（90 秒）')), 90_000).unref())
  const got = (await Promise.race([result, timer])) as { error?: string } & Record<'a' | 'b' | 'c' | 'd' | 'e' | 'f', Run>
  assert.equal(got.error, undefined, got.error)
  const near = (v: number | undefined, want: number, tol = 0.02) => assert.ok(v !== undefined && Math.abs(v - want) <= tol, `${v} が ${want} ± ${tol} でない`)

  // a: 最初から。1.0〜2.0 秒の前半は音量 0、後半は 0.5。2.0〜2.5 秒も 0.5。ほかは無音
  assert.equal(got.a.length, 3 * SR)
  got.a.peaks.forEach((p, i) => near(p, [0, 0, 0.5, 0.5, 0][i] as number))
  // b: 1.5 秒から。最初の音の残り 0.5 秒（後半なので 0.5）、続けて 2 つ目の音、そのあとは無音
  assert.equal(got.b.length, 1.5 * SR)
  got.b.peaks.forEach((p, i) => near(p, [0.5, 0.5, 0][i] as number))
  // c: 鳴らしてから seek(60)。2.0 秒の位置からなので、最初の 0.5 秒だけ鳴る
  got.c.peaks.forEach((p, i) => near(p, [0.5, 0][i] as number))
  // d: 止めたら鳴らない
  near(got.d.peaks[0], 0, 0.0001)
  // e: ループ。0.2 秒の音が 2 秒まで続く
  got.e.peaks.forEach((p) => near(p, 0.5))
  // f: 読めない音があっても、ほかは鳴る。読めなかった数は報告される
  near(got.f.peaks[0], 0.5)
  assert.equal(got.f.failures, 1)
})
