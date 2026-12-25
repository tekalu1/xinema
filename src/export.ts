// 動画の書き出し（Node 専用）。描いたコマの生の画素を ffmpeg の rawvideo の標準入力へ流す。
// 書き出しは一時ファイルにして、全部終わってから `out` に置き換える（途中で失敗・中断しても `out` が壊れない）。
import { spawn } from 'node:child_process'
import { rename, rm, writeFile, mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import type { Composition } from './composition.ts'
import { compositionMeta } from './composition.ts'
import { nodePlatform, createFrameCanvas } from './node.ts'
import type { LoadedAssets, Platform } from './assets.ts'
import { loadAssets } from './assets.ts'
import { audioTracks } from './audio.ts'
import { aacEncodeArgs, aacInputFilterForFile, renderAudio } from './export-audio.ts'
import { ffprobeJson, head } from './ffprobe.ts'
import { drawFrame, prepareFrame } from './draw.ts'

export type Encoder = 'auto' | 'nvenc' | 'x264'

export type RenderVideoOptions = {
  /** 書き出し先（mp4）。既にあれば、全部終わってから置き換える。 */
  out: string
  /** 書き出すコマの範囲 `[from, to)`（0 始まり・半開き）。省くと全部。範囲ごとに分けた mp4 は `joinChunks` でつなげる。 */
  range?: readonly [number, number]
  /** エンコーダー。`auto`（既定）は NVENC が使えれば使い、だめなら x264。 */
  encoder?: Encoder
  /**
   * 音の扱い。
   * - 文字列: 既にある音声ファイルのパスを映像に mux する。
   * - `false`: 音を入れない（場面に `sound`・`video({ muted: false })` があっても無音）。
   * - 省略: `range` が無く、場面の木に音（`audioTracks`）があれば自動で `renderAudio` して mux する。`range` があるときは自動で付けない。
   */
  audio?: string | false
  /** 書き出したコマ数／全体を受け取る。 */
  onProgress?: (done: number, total: number) => void
  /** 中断の合図。残った ffmpeg のプロセスと一時ファイルは消す。 */
  signal?: AbortSignal
  /** 素材の読み込み方。3D を使うときは `xinema/node-3d` の Platform を渡す。 */
  platform?: Platform
  /** 動画・3D・素材エラーのない時だけ、先に描いたコマを受け取る。
   * 全体のコマ番号と終了位置（含まない）で呼ぶ。返す RGBA は以後変更しない。undefined なら通常描画。
   * 先読みの中止と資源の解放は呼び出し側が行う。 */
  framePixels?: (frame: number, end: number) => Promise<Uint8Array> | undefined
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

async function probeAudioInfo(file: string): Promise<{ codecName?: string; sampleRate?: number; duration?: number }> {
  const parsed = await ffprobeJson<{ streams?: { codec_name?: string; sample_rate?: string; duration?: string }[] }>(file, [
    '-select_streams', 'a:0', '-show_entries', 'stream=codec_name,sample_rate,duration',
  ])
  const stream = parsed.streams?.[0]
  const sampleRate = Number(stream?.sample_rate)
  const duration = Number(stream?.duration)
  return {
    codecName: stream?.codec_name,
    sampleRate: Number.isFinite(sampleRate) && sampleRate > 0 ? sampleRate : undefined,
    duration: Number.isFinite(duration) && duration > 0 ? duration : undefined,
  }
}

/** コマ `from` から `to` の手前までを描いて `out`（mp4）に書き出す。 */
export async function renderVideo<P>(comp: Composition<P>, props: P, opts: RenderVideoOptions): Promise<void> {
  const { width, height, fps, durationInFrames } = compositionMeta(comp, props)
  const [from, to] = opts.range ?? [0, durationInFrames]
  if (!Number.isInteger(from) || !Number.isInteger(to) || from < 0 || to > durationInFrames || from >= to) {
    throw new Error(`renderVideo: range は 0 <= from < to <= ${durationInFrames} の整数 (${JSON.stringify(opts.range)})`)
  }
  if (opts.signal?.aborted) throw new RenderAbortError()
  if (opts.range && typeof opts.audio === 'string') {
    throw new Error('renderVideo: range と audio は一緒に渡せない（音は範囲をつないだ後に付ける）')
  }

  const kind = await pickEncoder(opts.encoder ?? 'auto')
  const total = to - from
  // `out` と同じ場所に一時ファイルを作る（置き換えが rename で済むように）
  const tmp = join(dirname(opts.out), `.xinema-${process.pid}-${Math.random().toString(36).slice(2)}.mp4`)
  let audioTmp: string | undefined
  let assets: LoadedAssets | undefined
  let disposed = false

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
    const assetsPromise = loadAssets(comp, props, opts.platform ?? nodePlatform)
    assetsPromise.then(
      (a) => {
        if (disposed) void a.dispose()
      },
      () => {},
    )
    assets = await Promise.race([assetsPromise, aborted])
    const { canvas, ctx } = createFrameCanvas(comp, props)
    if (opts.signal?.aborted) throw new RenderAbortError()

    let audioPath: string | undefined
    let externalAudioFilter: string | undefined
    if (typeof opts.audio === 'string') {
      audioPath = opts.audio
      const info = await probeAudioInfo(opts.audio)
      if (!info.sampleRate) throw new Error(`renderVideo: 音のサンプルレートを読めない (${opts.audio})`)
      externalAudioFilter = await Promise.race([aacInputFilterForFile(opts.audio, info.sampleRate, opts.signal), aborted])
    } else if (opts.audio !== false && !opts.range && audioTracks(comp, props).length > 0) {
      audioTmp = join(dirname(opts.out), `.xinema-${process.pid}-${Math.random().toString(36).slice(2)}.m4a`)
      await Promise.race([renderAudio(comp, props, { out: audioTmp, signal: opts.signal }), aborted])
      if (opts.signal?.aborted) throw new RenderAbortError()
      audioPath = audioTmp
    }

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
    if (audioPath) {
      args.push('-i', audioPath)
      if (audioPath === audioTmp) {
        args.push('-c:a', 'copy', '-t', String(total / fps))
      } else {
        const filters = [...(externalAudioFilter ? [externalAudioFilter] : []), `apad=whole_dur=${total / fps}`]
        args.push('-af', filters.join(','), ...aacEncodeArgs(), '-t', String(total / fps))
      }
    }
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
      if (opts.signal?.aborted) throw new RenderAbortError()
      if (assets.needsPrepare) {
        await Promise.race([prepareFrame(comp, props, f, assets), aborted])
        if (opts.signal?.aborted) throw new RenderAbortError()
      }
      const pending = !assets.needsPrepare && !assets.failures.length && opts.framePixels?.(f, to)
      let buf: Uint8Array
      if (pending) {
        // 中止待ちの Promise は書き出しの最後まで race の結果を保持する。
        // 完了だけを競わせ、画素は元の Promise から受け取る。
        await Promise.race([pending.then(() => {}), aborted])
        buf = await pending
        if (buf.byteLength !== width * height * 4) throw new Error('renderVideo: RGBA の大きさが違います')
      } else {
        drawFrame(ctx, comp, props, f, assets)
        // 次のコマを描く間に前の画素が変わらないよう、画素は写してから渡す
        buf = Buffer.from(canvas.data())
      }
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
    disposed = true
    opts.signal?.removeEventListener('abort', onAbort)
    await assets?.dispose()
    await rm(tmp, { force: true })
    if (audioTmp) {
      await rm(audioTmp, { force: true })
      await rm(`${audioTmp}.part`, { force: true })
    }
  }
}

export type JoinChunksOptions = {
  /** つないだ映像に mux する音声ファイルのパス（映像の長さに合わせて pad・切り詰めする）。 */
  audio?: string
}

function runFfmpeg(args: string[]): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const p = spawn('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', ...args], { stdio: ['ignore', 'ignore', 'pipe'] })
    const stderr: Buffer[] = []
    p.stderr!.on('data', (d: Buffer) => stderr.push(d))
    p.on('error', reject)
    p.on('close', (code) => (code === 0 ? resolve() : reject(new Error(`ffmpeg が ${code} で終わった: ${Buffer.concat(stderr).toString('utf8').trim()}`))))
  })
}

/** 映像ストリームの長さ（秒）を ffprobe で読む。取れなければ format.duration。 */
async function probeVideoDuration(file: string): Promise<number> {
  const parsed = await ffprobeJson<{ streams?: { duration?: string }[]; format?: { duration?: string } }>(file, [
    '-select_streams', 'v:0', '-show_entries', 'stream=duration:format=duration',
  ])
  const d = Number(parsed.streams?.[0]?.duration ?? parsed.format?.duration)
  if (Number.isFinite(d) && d > 0) return d
  throw new Error(`joinChunks: 映像の長さを読めない (${file}) ffprobe の出力: ${head(JSON.stringify(parsed))}`)
}

/**
 * `range` で分けて書き出した mp4 を、エンコードし直さずに 1 本につなげる（concat demuxer）。
 * コーデック・大きさ・fps がそろっていること（同じ comp の範囲分けを想定）。
 * `opts.audio` を渡すと、つないだ映像に 1 回だけ音声を mux する（長さは映像ちょうど）。
 */
export async function joinChunks(files: readonly string[], out: string, opts: JoinChunksOptions = {}): Promise<void> {
  if (files.length === 0) throw new Error('joinChunks: ファイルが無い')
  if (files.length === 1 && !opts.audio) {
    await rename(files[0]!, out)
    return
  }
  const dir = await mkdtemp(join(tmpdir(), 'xinema-'))
  const list = join(dir, 'concat.txt')
  const tmp = join(dirname(out), `.xinema-${process.pid}-${Math.random().toString(36).slice(2)}.mp4`)
  try {
    let videoInput: string
    if (files.length === 1) {
      videoInput = files[0]!
    } else {
      await writeFile(list, files.map((f) => `file '${f.replace(/'/g, "'\\''")}'`).join('\n'))
      if (!opts.audio) {
        await runFfmpeg(['-f', 'concat', '-safe', '0', '-i', list, '-c', 'copy', '-movflags', '+faststart', tmp])
        await rename(tmp, out)
        return
      }
      videoInput = join(dir, 'joined.mp4')
      await runFfmpeg(['-f', 'concat', '-safe', '0', '-i', list, '-c', 'copy', videoInput])
    }
    const dur = await probeVideoDuration(videoInput)
    const audioInfo = await probeAudioInfo(opts.audio!)
    const copyAudio = audioInfo.codecName === 'aac' && audioInfo.duration !== undefined && audioInfo.duration >= dur - 0.03
    const audioArgs = copyAudio
      ? ['-c:a', 'copy']
      : await (async () => {
          if (!audioInfo.sampleRate) throw new Error(`joinChunks: 音のサンプルレートを読めない (${opts.audio})`)
          const limiter = await aacInputFilterForFile(opts.audio!, audioInfo.sampleRate)
          const filters = [...(limiter ? [limiter] : []), `apad=whole_dur=${dur}`]
          return ['-af', filters.join(','), ...aacEncodeArgs()]
        })()
    await runFfmpeg([
      '-i', videoInput,
      '-i', opts.audio!,
      '-map', '0:v:0',
      '-map', '1:a:0',
      '-c:v', 'copy',
      ...audioArgs,
      '-t', String(dur),
      '-movflags', '+faststart',
      tmp,
    ])
    await rename(tmp, out)
  } finally {
    await rm(dir, { recursive: true, force: true })
    await rm(tmp, { force: true })
  }
}
