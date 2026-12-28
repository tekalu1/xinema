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

type Probe = { width: number; height: number; fps: number; duration?: number }

/** ffmpeg の出力を Node の中に溜める上限。描く先の 2 コマ分か 16 MiB の大きい方。 */
function bufferLimitBytes(width: number, height: number): number {
  return Math.max(16 * 1024 * 1024, width * height * 4 * 2)
}

/** ffprobe で大きさ・コマの速さ・長さを調べる。 */
async function probe(src: string): Promise<Probe> {
  const s = (
    await ffprobeJson<{ streams?: { width?: number; height?: number; avg_frame_rate?: string; duration?: string }[] }>(src, [
      '-select_streams', 'v:0', '-show_entries', 'stream=width,height,avg_frame_rate,duration',
    ])
  ).streams?.[0]
  if (!s?.width || !s.height) throw new Error(`動画の流れが見つからない: ${src}`)
  const [num, den] = (s.avg_frame_rate ?? '0/1').split('/').map(Number)
  const fps = num && den ? num / den : 0
  if (!(fps > 0)) throw new Error(`動画のコマの速さが分からない: ${src}`)
  const d = Number(s.duration)
  return { width: s.width, height: s.height, fps, duration: Number.isFinite(d) ? d : undefined }
}

class FfmpegVideoSource implements VideoSource {
  readonly width: number
  readonly height: number
  readonly duration?: number
  private readonly src: string
  private readonly fps: number
  private child?: ChildProcess
  private readonly children = new Set<ChildProcess>()
  private outW = 0
  private outH = 0
  /** 今の流れの始めに相当する、元の動画のコマ番号。 */
  private baseFrame = 0
  /** 今の流れで取り出したコマの数。 */
  private emitted = 0
  private chunks: Buffer[] = []
  private pendingBytes = 0
  private ended = false
  private canvas?: Canvas
  private ctx?: SKRSContext2D
  private waiters: { need: number; ok: () => void; fail: (e: unknown) => void }[] = []
  private streamError: unknown
  private disposed = false
  /** 同じ動画への `seek` を順番にする（同じ時刻に 2 本走らせない）。 */
  private tail: Promise<void> = Promise.resolve()

  private constructor(src: string, p: Probe) {
    this.src = src
    this.width = p.width
    this.height = p.height
    this.fps = p.fps
    this.duration = p.duration
  }

  static async open(src: string): Promise<FfmpegVideoSource> {
    return new FfmpegVideoSource(src, await probe(src))
  }

  /** 直前に `seek` でそろえた絵（Skia の canvas）。 */
  get image(): unknown {
    return this.emitted > 0 ? this.canvas : undefined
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
    let want = Math.max(0, Math.floor(seconds * this.fps + 1e-4))
    if (this.duration !== undefined) want = Math.min(want, Math.ceil(this.duration * this.fps) - 1)
    const idx = want - this.baseFrame
    if (this.emitted > 0 && idx === this.emitted - 1 && w === this.outW && h === this.outH) return
    if (!this.child || (this.ended && idx >= this.emitted) || w !== this.outW || h !== this.outH || idx < this.emitted) {
      this.startStream(want, w, h)
    }
    // ほしいコマ（baseFrame + idx）まで順に読み進める
    while (this.emitted <= want - this.baseFrame) {
      if (!(await this.readFrame())) break
    }
  }

  /** 半コマ手前を指定すると、ffmpeg が最初に返す絵は指定したコマ。 */
  private startStream(first: number, w: number, h: number): void {
    this.stopChild()
    const from = Math.max(0, (first - 0.5) / this.fps)
    this.baseFrame = first
    this.emitted = 0
    this.chunks = []
    this.pendingBytes = 0
    this.ended = false
    this.streamError = undefined
    this.outW = w
    this.outH = h
    const args = [
      '-v', 'error',
      '-ss', from.toFixed(6),
      '-i', this.src,
      '-an', '-sn',
      // 途中から読んだ絵を時刻 0 にそろえ、半コマの空白を埋めるための複製を防ぐ。
      '-vf', `${first > 0 ? 'setpts=PTS-STARTPTS,' : ''}scale=${w}:${h}`,
      '-f', 'rawvideo',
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
    let errText = ''
    child.stderr?.on('data', (c: Buffer) => {
      errText += c.toString('utf8')
      if (errText.length > 4000) errText = errText.slice(-4000)
    })
    child.stdout?.on('data', (c: Buffer) => {
      if (!alive()) return
      this.chunks.push(c)
      this.pendingBytes += c.length
      this.gateOutput()
      this.flush()
    })
    child.stdout?.on('end', () => {
      if (!alive()) return
      this.ended = true
      this.flush()
    })
    const fail = (e: unknown) => {
      if (!alive()) return
      if (!this.streamError) this.streamError = e instanceof Error ? e : new Error(String(e) || errText)
      this.ended = true
      this.flush()
    }
    child.on('error', fail)
    child.on('close', (code) => {
      if (!alive()) return
      if (code && !this.streamError && !this.ended) {
        this.streamError = new Error(`ffmpeg が終了した（code ${code}）: ${errText.trim()}`)
      }
      this.ended = true
      this.flush()
    })
  }

  /** 受け取りが描画より速いときは ffmpeg の stdout を止め、コマを消費したらまた開ける。 */
  private gateOutput(): void {
    const stdout = this.child?.stdout
    if (!stdout) return
    if (this.pendingBytes >= bufferLimitBytes(this.outW, this.outH)) stdout.pause()
    else stdout.resume()
  }

  private flush(): void {
    const rest = this.waiters
    this.waiters = []
    for (const w of rest) {
      if (this.streamError) w.fail(this.streamError)
      else if (this.pendingBytes >= w.need || this.ended) w.ok()
      else this.waiters.push(w)
    }
  }

  /** stdout から 1 コマ分（outW×outH×4 バイト）を読み、内部の canvas に載せる。 */
  private async readFrame(): Promise<boolean> {
    const need = this.outW * this.outH * 4
    while (this.pendingBytes < need && !this.ended) {
      await new Promise<void>((ok, fail) => this.waiters.push({ need, ok, fail }))
    }
    if (this.streamError) throw this.streamError
    if (this.pendingBytes < need) return false
    // 受け取った断片をそのまま 1 コマへ写す。`pending` へ毎回 concat すると、
    // 1 コマが数 MB の動画では受け取り全体が二乗の時間になる。
    const frame = Buffer.allocUnsafe(need)
    let rest = need
    let at = 0
    while (rest > 0) {
      const head = this.chunks[0]
      if (!head) return false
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
    this.emitted++
    return true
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
    for (const w of this.waiters.splice(0)) w.ok()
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
