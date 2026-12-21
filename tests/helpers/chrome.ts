// 試験用: Chrome（headless）で 1 つのページを開き、ページが POST した結果を受け取る。
// ページは `/` で配る HTML。`/src/*.ts` と `/tests/helpers/*.ts` は型を剥がして配る。結果は `fetch('/result', { method: 'POST', body: JSON.stringify(...) })`。
import { spawn, spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { createServer } from 'node:http'
import { stripTypeScriptTypes } from 'node:module'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

export const ROOT = resolve(fileURLToPath(new URL('../..', import.meta.url)))

export function findChrome(): string | undefined {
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

/** ページで配るファイル（パス → 種類と中身）。 */
export type Served = { type: string; body: string | Buffer }

/** ページを開いて、ページが `/result` に POST した JSON を返す。終わったら Chrome・サーバー・一時フォルダーを片づける。 */
export async function runInChrome<T>(
  chrome: string,
  opts: { page: string; path?: string; files?: Record<string, Served>; timeoutMs?: number; softwareWebGL?: boolean },
): Promise<T> {
  const dir = await mkdtemp(join(tmpdir(), 'xinema-chrome-'))
  let resolveResult!: (v: T) => void
  const result = new Promise<T>((r) => {
    resolveResult = r
  })
  const server = createServer((req, res) => {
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
        resolveResult(JSON.parse(Buffer.concat(chunks).toString('utf8')) as T)
        return
      }
      if (url.pathname === '/') return send(200, 'text/html; charset=utf-8', opts.page)
      const served = opts.files?.[url.pathname]
      if (served) {
        if (Buffer.isBuffer(served.body)) {
          const range = /^bytes=(\d+)-(\d*)$/.exec(req.headers.range ?? '')
          if (range) {
            const start = Number(range[1])
            const end = range[2] ? Math.min(Number(range[2]), served.body.length - 1) : served.body.length - 1
            res.writeHead(206, {
              'content-type': served.type,
              'content-range': `bytes ${start}-${end}/${served.body.length}`,
              'accept-ranges': 'bytes',
              'cache-control': 'no-store',
            })
            return res.end(served.body.subarray(start, end + 1))
          }
          res.writeHead(200, { 'content-type': served.type, 'accept-ranges': 'bytes', 'cache-control': 'no-store' })
          return res.end(served.body)
        }
        return send(200, served.type, served.body)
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
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  const child = spawn(
    chrome,
    [
      '--headless=new',
      '--disable-gpu',
      // GPU のない Linux では Chrome 159 以降、WebGL のソフトウェア描画は明示的に許可する。
      ...(opts.softwareWebGL ? ['--enable-unsafe-swiftshader'] : []),
      '--no-sandbox',
      '--no-first-run',
      '--no-default-browser-check',
      // 画面に出ていない扱いで rAF が間引かれないように
      '--disable-renderer-backgrounding',
      '--disable-background-timer-throttling',
      '--disable-backgrounding-occluded-windows',
      `--user-data-dir=${join(dir, 'profile')}`,
      '--window-size=1200,2000',
      `${base}${opts.path ?? '/'}`,
    ],
    { stdio: 'ignore' },
  )
  const timeoutMs = opts.timeoutMs ?? 90_000
  let timer: NodeJS.Timeout | undefined
  try {
    const timeout = new Promise<never>((_, rej) => {
      timer = setTimeout(() => rej(new Error(`Chrome から結果が来ない（${timeoutMs / 1000} 秒）`)), timeoutMs)
    })
    return await Promise.race([result, timeout])
  } finally {
    clearTimeout(timer)
    if (child.pid) {
      if (process.platform === 'win32') spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'])
      else child.kill('SIGKILL')
    }
    server.close()
    server.closeAllConnections()
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }).catch(() => {})
  }
}
