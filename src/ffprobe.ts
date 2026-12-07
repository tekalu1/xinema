// ffprobe で素材の情報を読む（Node 専用。ffprobe が PATH に要る）。
// 出力は必ず `-of json` で読む。csv・default は ffprobe の版で形が変わる（本番の ffmpeg 7.1 系では
// `-of csv=p=0` が「2,」のように末尾にカンマを付けて返し、Number(...) が NaN になって音の読み込みが落ちた）。
import { spawn } from 'node:child_process'

/** 中断（`signal`）で投げるエラー。name は呼び出し側が `AbortError` で見分ける。 */
function abortError(): Error {
  const e = new Error('ffprobe: 中断された')
  e.name = 'AbortError'
  return e
}

/** 出力の先頭だけ（改行・連続した空白は 1 つの空白に）。失敗の文言に「何を受け取ったか」を残すために使う。 */
export function head(text: string | Buffer, max = 200): string {
  const s = (typeof text === 'string' ? text : text.toString('utf8')).trim().replace(/\s+/g, ' ')
  return s.length > max ? `${s.slice(0, max)}…` : s
}

/**
 * `ffprobe -v error <args> -of json <src>` を走らせて、標準出力の JSON を返す。
 * 失敗（起動できない・終了コードが 0 でない・JSON でない）は、受け取った stderr・標準出力の先頭を文言に入れて投げる
 * （stderr が空でも、理由が消えない）。`signal` が中断したら動いている ffprobe を止めて `AbortError` で返す。
 */
export function ffprobeJson<T = unknown>(src: string, args: readonly string[], signal?: AbortSignal): Promise<T> {
  if (signal?.aborted) return Promise.reject(abortError())
  return new Promise<T>((resolve, reject) => {
    const child = spawn('ffprobe', ['-v', 'error', ...args, '-of', 'json', src], { stdio: ['ignore', 'pipe', 'pipe'] })
    const out: Buffer[] = []
    const err: Buffer[] = []
    const onAbort = () => {
      child.kill('SIGKILL')
    }
    signal?.addEventListener('abort', onAbort, { once: true })
    child.stdout.on('data', (c: Buffer) => out.push(c))
    child.stderr.on('data', (c: Buffer) => err.push(c))
    child.on('error', (e) => {
      signal?.removeEventListener('abort', onAbort)
      reject(signal?.aborted ? abortError() : new Error(`ffprobe を起動できない: ${e.message}`))
    })
    child.on('close', (code) => {
      signal?.removeEventListener('abort', onAbort)
      if (signal?.aborted) return reject(abortError())
      const stdout = Buffer.concat(out).toString('utf8')
      const stderr = Buffer.concat(err).toString('utf8')
      const received = `stderr: ${head(stderr) || '(空)'} / stdout: ${head(stdout) || '(空)'}`
      if (code !== 0) return reject(new Error(`ffprobe が失敗した (code ${code}) ${received}`))
      try {
        resolve(JSON.parse(stdout) as T)
      } catch {
        reject(new Error(`ffprobe の出力が JSON でない ${received}`))
      }
    })
  })
}

/** `-show_entries stream=channels` の JSON から、最初の流れのチャンネル数を取る。数でも数字の文字列でも受ける。無ければ undefined。 */
export function channelsOf(info: unknown): number | undefined {
  const streams = (info as { streams?: unknown } | null | undefined)?.streams
  if (!Array.isArray(streams)) return undefined
  const n = Number((streams[0] as { channels?: unknown } | null | undefined)?.channels) // 無ければ NaN
  return Number.isInteger(n) && n > 0 ? n : undefined
}

/** 最初の音声ストリームのチャンネル数。音声が無い・読めなければ投げる（理由に ffprobe の出力の先頭を入れる）。 */
export async function probeAudioChannels(src: string, signal?: AbortSignal): Promise<number> {
  let info: unknown
  try {
    info = await ffprobeJson(src, ['-select_streams', 'a:0', '-show_entries', 'stream=channels'], signal)
  } catch (e) {
    if (e instanceof Error && e.name === 'AbortError') throw e
    throw new Error(`ffmpeg（ffprobe）が音を読めない: ${src} — ${e instanceof Error ? e.message : String(e)}`)
  }
  const n = channelsOf(info)
  if (n !== undefined) return n
  throw new Error(`ffmpeg（ffprobe）が音を読めない: ${src} — 音声の流れ（channels）が無い (ffprobe の出力: ${head(JSON.stringify(info))})`)
}
