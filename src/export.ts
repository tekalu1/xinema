// 動画の書き出し（Node 専用）。描いたコマの生の画素を ffmpeg の rawvideo の標準入力へ流す。
// 書き出しは一時ファイルにして、全部終わってから `out` に置き換える（途中で失敗・中断しても `out` が壊れない）。
import { spawn } from 'node:child_process'
import { rename, rm, writeFile, mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import type { Composition } from './composition.ts'
import { compositionMeta } from './composition.ts'
import { nodePlatform, createFrameCanvas } from './node.ts'
import { loadAssets } from './assets.ts'
import { drawFrame } from './draw.ts'

export type Encoder = 'auto' | 'nvenc' | 'x264'

export type RenderVideoOptions = {
  /** 書き出し先（mp4）。既にあれば、全部終わってから置き換える。 */
  out: string
  /** 書き出すコマの範囲 `[from, to)`（0 始まり・半開き）。省くと全部。範囲ごとに分けた mp4 は `joinChunks` でつなげる。 */
  range?: readonly [number, number]
  /** エンコーダー。`auto`（既定）は NVENC が使えれば使い、だめなら x264。 */
  encoder?: Encoder
  /** 既にある音声ファイルのパス。映像に mux する（音の生成はしない）。 */
  audio?: string
  /** 書き出したコマ数／全体を受け取る。 */
  onProgress?: (done: number, total: number) => void
  /** 中断の合図。残った ffmpeg のプロセスと一時ファイルは消す。 */
  signal?: AbortSignal
}

class RenderAbortError extends Error {
  constructor() {
    super('renderVideo: 中断された')
    this.name = 'AbortError'
  }
}

let nvencProbe: Promise<boolean> | undefined

/** NVENC が使えるか（小さい入力で短く試す）。結果は覚える。 */
function canUseNvenc(): Promise<boolean> {
  nvencProbe ??= new Promise<boolean>((resolve) => {
    const p = spawn('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i', 'color=c=black:s=256x256:d=0.1', '-c:v', 'h264_nvenc', '-f', 'null', '-'], { stdio: 'ignore' })
    p.on('error', () => resolve(false))
    p.on('close', (code) => resolve(code === 0))
  })
  return nvencProbe
}

async function pickEncoder(encoder: Encoder): Promise<'nvenc' | 'x264'> {
  if (encoder === 'nvenc' || encoder === 'x264') return encoder
  return (await canUseNvenc()) ? 'nvenc' : 'x264'
}

function encoderArgs(kind: 'nvenc' | 'x264'): string[] {
  return kind === 'nvenc' ? ['-c:v', 'h264_nvenc', '-preset', 'p5', '-cq', '19'] : ['-c:v', 'libx264', '-preset', 'veryfast', '-crf', '18']
}

/** コマ `from` から `to` の手前までを描いて `out`（mp4）に書き出す。 */
export async function renderVideo<P>(comp: Composition<P>, props: P, opts: RenderVideoOptions): Promise<void> {
  const { width, height, fps, durationInFrames } = compositionMeta(comp, props)
  const [from, to] = opts.range ?? [0, durationInFrames]
  if (!Number.isInteger(from) || !Number.isInteger(to) || from < 0 || to > durationInFrames || from >= to) {
    throw new Error(`renderVideo: range は 0 <= from < to <= ${durationInFrames} の整数 (${JSON.stringify(opts.range)})`)
  }
  if (opts.signal?.aborted) throw new RenderAbortError()
  if (opts.range && opts.audio) {
    throw new Error('renderVideo: range と audio は一緒に渡せない（音は範囲をつないだ後に付ける）')
  }

  const kind = await pickEncoder(opts.encoder ?? 'auto')
  const total = to - from
  // `out` と同じ場所に一時ファイルを作る（置き換えが rename で済むように）
  const tmp = join(dirname(opts.out), `.xinema-${process.pid}-${Math.random().toString(36).slice(2)}.mp4`)

  // 中断したとき ffmpeg が生き残らないよう殺し、待っている側には AbortError で返す
  let killFFmpeg: () => void = () => {}
  let ffmpegGone: Promise<void> = Promise.resolve()
  let rejectAborted: () => void = () => {}
  const aborted = new Promise<never>((_, reject) => {
    rejectAborted = () => reject(new RenderAbortError())
    if (opts.signal?.aborted) rejectAborted()
  })
  // Promise.race に入る前に投げる道（loadAssets ・最初のコマの前の中断）でも unhandled rejection にしない
  aborted.catch(() => {})
  const onAbort = () => {
    killFFmpeg()
    rejectAborted()
  }
  opts.signal?.addEventListener('abort', onAbort, { once: true })

  try {
    // 素材は ffmpeg を起こす前に読む（読んでいる間に ffmpeg を待たせない・読み込みに失敗しても ffmpeg は要らない）
    const assets = await loadAssets(comp, props, nodePlatform)
    const { canvas, ctx } = createFrameCanvas(comp, props)
    if (opts.signal?.aborted) throw new RenderAbortError()

    const args = [
      '-hide_banner',
      '-loglevel',
      'error',
      '-y',
      '-f',
      'rawvideo',
      '-pix_fmt',
      'rgba',
      '-s',
      `${width}x${height}`,
      '-r',
      String(fps),
      '-i',
      '-',
    ]
    if (opts.audio) args.push('-i', opts.audio, '-af', `apad=whole_dur=${total / fps}`, '-c:a', 'aac', '-t', String(total / fps))
    args.push(...encoderArgs(kind), '-pix_fmt', 'yuv420p', '-movflags', '+faststart', tmp)

    const ff = spawn('ffmpeg', args, { stdio: ['pipe', 'ignore', 'pipe'] })
    killFFmpeg = () => ff.kill('SIGKILL')
    const stderr: Buffer[] = []
    ff.stderr!.on('data', (d: Buffer) => stderr.push(d))
    const ffmpegDone = new Promise<void>((resolve, reject) => {
      ff.on('error', reject)
      ff.on('close', (code) => (code === 0 ? resolve() : reject(new Error(`ffmpeg が ${code} で終わった: ${Buffer.concat(stderr).toString('utf8').trim()}`))))
    })
    // 中断で ffmpeg が先に死ぬとき、受け手が付く前に reject しても unhandled rejection にしない
    ffmpegGone = ffmpegDone.catch(() => {})
    // 中断で ffmpeg が先に死ぬと stdin への write が EPIPE で落ちる。エラーは ffmpegDone 側で受けるので、ここでは記録だけする
    let stdinError: unknown
    ff.stdin!.on('error', (e) => (stdinError = e))

    let done = 0
    for (let f = from; f < to; f++) {
      drawFrame(ctx, comp, props, f, assets)
      // 次のコマを描く間に前の画素が変わらないよう、画素は写してから渡す
      const buf = Buffer.from(canvas.data())
      if (opts.signal?.aborted) throw new RenderAbortError()
      if (stdinError) throw stdinError
      await Promise.race([
        (async () => {
          if (!ff.stdin!.write(buf)) await new Promise<void>((r) => ff.stdin!.once('drain', r))
        })(),
        aborted,
        ffmpegDone,
      ])
      done++
      opts.onProgress?.(done, total)
    }
    ff.stdin!.end()
    await Promise.race([ffmpegDone, aborted])
    await rename(tmp, opts.out)
  } catch (error) {
    killFFmpeg()
    await ffmpegGone
    throw opts.signal?.aborted ? new RenderAbortError() : error
  } finally {
    opts.signal?.removeEventListener('abort', onAbort)
    await rm(tmp, { force: true })
  }
}

/**
 * `range` で分けて書き出した mp4 を、エンコードし直さずに 1 本につなげる（concat demuxer）。
 * コーデック・大きさ・fps がそろっていること（同じ comp の範囲分けを想定）。
 */
export async function joinChunks(files: readonly string[], out: string): Promise<void> {
  if (files.length === 0) throw new Error('joinChunks: ファイルが無い')
  if (files.length === 1) {
    await rename(files[0]!, out)
    return
  }
  const dir = await mkdtemp(join(tmpdir(), 'xinema-'))
  const list = join(dir, 'concat.txt')
  const tmp = join(dirname(out), `.xinema-${process.pid}-${Math.random().toString(36).slice(2)}.mp4`)
  try {
    await writeFile(list, files.map((f) => `file '${f.replace(/'/g, "'\\''")}'`).join('\n'))
    await new Promise<void>((resolve, reject) => {
      const p = spawn('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', '-f', 'concat', '-safe', '0', '-i', list, '-c', 'copy', '-movflags', '+faststart', tmp], { stdio: ['ignore', 'ignore', 'pipe'] })
      const stderr: Buffer[] = []
      p.stderr!.on('data', (d: Buffer) => stderr.push(d))
      p.on('error', reject)
      p.on('close', (code) => (code === 0 ? resolve() : reject(new Error(`ffmpeg が ${code} で終わった: ${Buffer.concat(stderr).toString('utf8').trim()}`))))
    })
    await rename(tmp, out)
  } finally {
    await rm(dir, { recursive: true, force: true })
    await rm(tmp, { force: true })
  }
}
