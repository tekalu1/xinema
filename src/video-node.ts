// Node での動画の読み込み。ffmpeg を 1 本常駐させて rawvideo を前から順に読み、
// 前へ戻るとき（シーク）だけ ffmpeg を開き直す。出力の大きさは描く先に合わせて ffmpeg 側で縮める。
import { spawn, type ChildProcess } from 'node:child_process'
import { createCanvas, type Canvas, type SKRSContext2D } from '@napi-rs/canvas'
import type { VideoSource } from './assets.ts'
import { ffprobeJson } from './ffprobe.ts'

/** いま生きている ffmpeg の数（試験で「描き終えたら残らない」を確かめる）。 */
let activeFfmpeg = 0
export function activeFfmpegProcesses(): number {
  return activeFfmpeg
}

type Probe = { width: number; height: number; duration?: number; timestamp: (pts: number) => number }

/** 時刻の目盛りが粗いときだけ、丸める前のコマの境界を復元する。単位はマイクロ秒。 */
function timestampReader(timeBase?: string, rate?: string): Probe['timestamp'] {
  const [num, den] = (timeBase ?? '').split('/').map(Number)
  const [fps, divisor] = (rate ?? '').split('/').map(Number)
  if (!num || !den || !fps || !divisor) return pts => pts
  const halfTick = 500_000 * num / den
  const step = 1_000_000 * divisor / fps
  return pts => {
    // 一律に半目盛り早めると、毎秒 29.97 コマを 30 コマで読むときに次の絵が早く出る。
    const boundary = Math.round(Math.round(pts / step) * step)
    return Math.abs(boundary - pts) <= halfTick ? boundary : pts
  }
}

/** ffmpeg の出力を Node の中に溜める上限。描く先の 2 コマ分か 16 MiB の大きい方。 */
function bufferLimitBytes(width: number, height: number): number {
  return Math.max(16 * 1024 * 1024, width * height * 4 * 2)
}

/** ffprobe で大きさ・長さを調べる。 */
async function probe(src: string): Promise<Probe> {
  const s = (
    await ffprobeJson<{ streams?: {
      width?: number; height?: number; duration?: string
      time_base?: string; avg_frame_rate?: string; r_frame_rate?: string
    }[] }>(src, [
      '-select_streams', 'v:0', '-show_entries', 'stream=width,height,duration,time_base,avg_frame_rate,r_frame_rate',
    ])
  ).streams?.[0]
  if (!s?.width || !s.height) throw new Error(`動画の流れが見つからない: ${src}`)
  const d = Number(s.duration)
  const timestamp = timestampReader(s.time_base, s.avg_frame_rate === s.r_frame_rate ? s.r_frame_rate : undefined)
  return { width: s.width, height: s.height, duration: Number.isFinite(d) ? d : undefined, timestamp }
}

class FfmpegVideoSource implements VideoSource {
  readonly width: number
  readonly height: number
  readonly duration?: number
  private readonly src: string
  private readonly timestamp: Probe['timestamp']
  private child?: ChildProcess
  private readonly children = new Set<ChildProcess>()
  private outW = 0
  private outH = 0
  /** 次に読む絵の表示時刻（マイクロ秒）。画素と同じ順番で届く。 */
  private timestamps: number[] = []
  private current?: number
  private chunks: Buffer[] = []
  private pendingBytes = 0
  private ended = false
  private canvas?: Canvas
  private ctx?: SKRSContext2D
  private wake?: () => void
  private streamError: unknown
  private disposed = false
  /** 同じ動画への `seek` を順番にする（同じ時刻に 2 本走らせない）。 */
  private tail: Promise<void> = Promise.resolve()

  private constructor(src: string, p: Probe) {
    this.src = src
    this.timestamp = p.timestamp
    this.width = p.width
    this.height = p.height
    this.duration = p.duration
  }

  static async open(src: string): Promise<FfmpegVideoSource> {
    return new FfmpegVideoSource(src, await probe(src))
  }

  /** 直前に `seek` でそろえた絵（Skia の canvas）。 */
  get image(): unknown {
    return this.current !== undefined ? this.canvas : undefined
  }

  seek(seconds: number, target?: { width: number; height: number }): Promise<void> {
    const job = this.tail.then(() => this.seekNow(seconds, target))
    this.tail = job.catch(() => {})
    return job
  }

  private async seekNow(seconds: number, target?: { width: number; height: number }): Promise<void> {
    if (this.disposed) return
    const w = Math.max(1, Math.round(target?.width ?? this.width))
    const h = Math.max(1, Math.round(target?.height ?? this.height))
    const last = this.duration === undefined ? Infinity : Math.ceil(this.duration * 1e6) - 1
    const want = Math.max(0, Math.min(Math.round(seconds * 1e6), last))
    // 最初は直前の短い区間だけを画素に変換し、長い静止区間のときだけ遡る。
    let from = Math.max(0, want - 100_000)
    if (!this.child || w !== this.outW || h !== this.outH || (this.current !== undefined && want < this.current)) {
      this.startStream(from, w, h)
    }
    // 次の絵がまだ先なら、間隔が長くても現在の絵を保つ。
    while (!this.disposed) {
      if (this.streamError) throw this.streamError
      const next = this.timestamps[0]
      if (next !== undefined && this.current !== undefined && next > want) return
      // 最初の絵が指定時刻より先か、末尾の絵を過ぎていたら、読む範囲を広げる。
      if (this.current === undefined && from > 0 && (next === undefined ? this.ended : next > want)) {
        from = Math.max(0, from - Math.max(1_000_000, want - from))
        this.startStream(from, w, h)
        continue
      }
      if (next !== undefined && this.pendingBytes >= w * h * 4) {
        this.timestamps.shift()
        this.readFrame()
        this.current = next
      } else if (this.ended) {
        if (next !== undefined || this.pendingBytes) throw new Error('動画の表示時刻と画素の数が合わない')
        return
      } else {
        await new Promise<void>(resolve => { this.wake = resolve })
        this.wake = undefined
      }
    }
  }

  private startStream(from: number, w: number, h: number): void {
    this.stopChild()
    this.timestamps = []
    this.current = undefined
    this.chunks = []
    this.pendingBytes = 0
    this.ended = false
    this.streamError = undefined
    this.outW = w
    this.outH = h
    const args = [
      '-v', 'error',
      // 途中から読んだときも動画の先頭を時刻 0 として扱う。
      '-ss', (from / 1e6).toFixed(6), '-copyts', '-start_at_zero',
      '-i', this.src, '-map', '0:v:0',
      // コマの複製・間引きを止め、画素と表示時刻を一対一にする。
      // metadata の direct 出力で、通常のログの書式やバッファリングに依存せず時刻を受け取る。
      '-vf', [
        'settb=AVTB', 'metadata=mode=add:key=timing:value=1',
        "metadata=mode=print:key=timing:file='pipe\\:2':direct=1", `scale=${w}:${h}`,
      ].join(','),
      '-fps_mode', 'passthrough', '-f', 'rawvideo',
      '-pix_fmt', 'rgba',
      'pipe:1',
    ]
    const child = spawn('ffmpeg', args, { stdio: ['ignore', 'pipe', 'pipe'] })
    this.child = child
    this.children.add(child)
    activeFfmpeg++
    // この流れが今も有効か（開き直した後の古いイベントを捨てる）
    const alive = () => this.child === child
    child.once('close', () => {
      activeFfmpeg--
      this.children.delete(child)
    })
    let partial = ''
    let errors = ''
    child.stderr.setEncoding('utf8')
    child.stderr.on('data', (chunk: string) => {
      if (!alive()) return
      const lines = (partial + chunk).split('\n')
      partial = lines.pop()!
      for (const line of lines) {
        if (line.startsWith('frame:')) {
          const match = /\bpts:\s*(-?\d+)/.exec(line)
          // 時刻を受け取るときに一度だけ補正し、途中開始・前進・巻き戻しで同じ値を使う。
          if (match) this.timestamps.push(this.timestamp(Number(match[1])))
          else this.streamError = new Error('動画の表示時刻を読み取れない')
        } else if (!line.startsWith('timing=')) {
          errors = (errors + line + '\n').slice(-4000)
        }
      }
      this.wake?.()
    })
    child.stdout.on('data', (c: Buffer) => {
      if (!alive()) return
      this.chunks.push(c)
      this.pendingBytes += c.length
      this.gateOutput()
      this.wake?.()
    })
    child.on('error', (err) => {
      if (!alive()) return
      this.streamError = err
      this.wake?.()
    })
    // stdout と stderr の両方が閉じるまで、最後の時刻が届くのを待つ。
    child.on('close', (code) => {
      if (!alive()) return
      if (code) this.streamError ??= new Error(`ffmpeg が終了した（code ${code}）: ${errors.trim()}`)
      this.ended = true
      this.wake?.()
    })
  }

  /** 受け取りが描画より速いときは ffmpeg の stdout を止め、コマを消費したらまた開ける。 */
  private gateOutput(): void {
    const stdout = this.child?.stdout
    if (!stdout) return
    if (this.pendingBytes >= bufferLimitBytes(this.outW, this.outH)) stdout.pause()
    else stdout.resume()
  }

  /** stdout から 1 コマ分（outW×outH×4 バイト）を読み、内部の canvas に載せる。 */
  private readFrame(): void {
    const need = this.outW * this.outH * 4
    // 受け取った断片をそのまま 1 コマへ写す。`pending` へ毎回 concat すると、
    // 1 コマが数 MB の動画では受け取り全体が二乗の時間になる。
    const frame = Buffer.allocUnsafe(need)
    let rest = need
    let at = 0
    while (rest > 0) {
      const head = this.chunks[0]!
      const take = Math.min(rest, head.length)
      head.copy(frame, at, 0, take)
      if (take === head.length) this.chunks.shift()
      else this.chunks[0] = head.subarray(take)
      this.pendingBytes -= take
      at += take
      rest -= take
    }
    this.gateOutput()
    if (!this.canvas || this.canvas.width !== this.outW || this.canvas.height !== this.outH) {
      this.canvas = createCanvas(this.outW, this.outH)
      this.ctx = this.canvas.getContext('2d')
    }
    const img = this.ctx!.createImageData(this.outW, this.outH)
    img.data.set(frame)
    this.ctx!.putImageData(img, 0, 0)
  }

  private stopChild(): void {
    const c = this.child
    this.child = undefined
    if (!c) return
    c.stdout?.removeAllListeners('data')
    c.kill('SIGKILL')
  }

  async dispose(): Promise<void> {
    this.disposed = true
    const alive = [...this.children]
    this.stopChild()
    for (const c of alive) {
      if (c.exitCode === null && c.signalCode === null) c.kill('SIGKILL')
    }
    this.wake?.()
    await Promise.all(
      alive.map((c) => {
        if (c.exitCode !== null || c.signalCode !== null) return Promise.resolve()
        return new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, 2000)
          timer.unref()
          c.once('close', () => {
            clearTimeout(timer)
            resolve()
          })
        })
      }),
    )
  }
}

/** ffmpeg で動画を開く。`seek` ごとに前から順にデコードし、戻るときだけ開き直す。 */
export function loadVideoWithFfmpeg(src: string): Promise<VideoSource> {
  return FfmpegVideoSource.open(src)
}
