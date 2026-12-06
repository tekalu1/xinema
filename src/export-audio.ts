// 音の書き出し（Node 専用。ffmpeg が PATH に要る）。
// `audioTracks` の一覧を、各音を ffmpeg で PCM にデコード → 開始・trim・ループ・音量を掛けて混ぜ → AAC（m4a）にする。
import { spawn } from 'node:child_process'
import { rename, rm } from 'node:fs/promises'
import type { AudioTrack } from './audio.ts'
import { audioTracks, volumeSamples } from './audio.ts'
import type { Composition } from './composition.ts'
import { compositionMeta } from './composition.ts'

export type MixOptions = {
  /** 既定 48000。 */
  sampleRate?: number
  /** 書き出すコマの範囲 [from, to)（`to` を含まない。既定は場面全体）。 */
  range?: readonly [from: number, to: number]
  /** 中断の合図。動いている ffmpeg・ffprobe は止める。 */
  signal?: AbortSignal
}

export type RenderAudioOptions = MixOptions & {
  /** 書き出す m4a（AAC）のパス。一時ファイルに書いてから置き換える。 */
  out: string
  /** 既定 192（kbps）。 */
  bitrateKbps?: number
}

/** 混ぜた PCM。2 チャンネル（左右の順）を交互に並べた 32 ビット浮動小数。 */
export type MixedAudio = {
  readonly sampleRate: number
  readonly channels: 2
  /** サンプル数（1 チャンネルあたり）。 */
  readonly length: number
  readonly samples: Float32Array
}

/** コマ → サンプルの位置。累積でなく、場面の先頭からの位置で丸めるので、何コマ進んでも端数がたまらない。 */
export const sampleAt = (frame: number, sampleRate: number, fps: number): number => Math.round((frame * sampleRate) / fps)

class AudioAbortError extends Error {
  constructor() {
    super('renderAudio: 中断された')
    this.name = 'AbortError'
  }
}

function ffmpeg(args: string[], input?: Buffer, signal?: AbortSignal): Promise<Buffer> {
  if (signal?.aborted) return Promise.reject(new AudioAbortError())
  return new Promise((resolve, reject) => {
    const child = spawn('ffmpeg', ['-hide_banner', '-nostdin', '-v', 'error', ...args], { stdio: ['pipe', 'pipe', 'pipe'] })
    const out: Buffer[] = []
    const err: Buffer[] = []
    const onAbort = () => {
      child.kill('SIGKILL')
    }
    signal?.addEventListener('abort', onAbort, { once: true })
    child.stdout.on('data', (c: Buffer) => out.push(c))
    child.stderr.on('data', (c: Buffer) => err.push(c))
    child.stdin.on('error', () => {}) // ffmpeg が先に終わったときの EPIPE は終了コードで見る
    child.on('error', (e) => {
      signal?.removeEventListener('abort', onAbort)
      reject(signal?.aborted ? new AudioAbortError() : new Error(`ffmpeg を起動できない: ${e.message}`))
    })
    child.on('close', (code) => {
      signal?.removeEventListener('abort', onAbort)
      if (signal?.aborted) reject(new AudioAbortError())
      else if (code === 0) resolve(Buffer.concat(out))
      else reject(new Error(`ffmpeg が失敗した (code ${code}): ${Buffer.concat(err).toString('utf8').trim()}`))
    })
    child.stdin.end(input)
  })
}

/** 最初の音声ストリームのチャンネル数（ffprobe）。音声が無い・読めなければ投げる。 */
function channelCount(src: string, signal?: AbortSignal): Promise<number> {
  if (signal?.aborted) return Promise.reject(new AudioAbortError())
  return new Promise((resolve, reject) => {
    const child = spawn('ffprobe', ['-v', 'error', '-select_streams', 'a:0', '-show_entries', 'stream=channels', '-of', 'csv=p=0', src], {
      stdio: ['ignore', 'pipe', 'pipe'],
    })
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
      reject(signal?.aborted ? new AudioAbortError() : new Error(`ffprobe を起動できない: ${e.message}`))
    })
    child.on('close', (code) => {
      signal?.removeEventListener('abort', onAbort)
      if (signal?.aborted) return reject(new AudioAbortError())
      const n = Number(Buffer.concat(out).toString('utf8').trim())
      if (code === 0 && Number.isInteger(n) && n > 0) resolve(n)
      else reject(new Error(`ffmpeg（ffprobe）が音を読めない: ${src} ${Buffer.concat(err).toString('utf8').trim()}`))
    })
  })
}

/** 1 つの音を、trim の範囲だけ 2 チャンネル・指定のサンプルレートの PCM にする。 */
async function decode(track: AudioTrack, sampleRate: number, signal?: AbortSignal): Promise<Float32Array> {
  const args: string[] = []
  if (track.trim.start > 0) args.push('-ss', String(track.trim.start))
  if (track.trim.end !== undefined) args.push('-t', String(track.trim.end - track.trim.start))
  // モノラルを `-ac 2` で左右に開くと、既定では -3 dB になる。音量が変わらないよう、モノラルは左右に同じ大きさで入れる。
  const mono = (await channelCount(track.src, signal)) === 1
  args.push('-i', track.src, '-vn')
  if (mono) args.push('-af', 'pan=stereo|c0=c0|c1=c0')
  args.push('-ac', '2', '-ar', String(sampleRate), '-f', 'f32le', 'pipe:1')
  const buf = await ffmpeg(args, undefined, signal)
  const view = new Float32Array(buf.buffer, buf.byteOffset, Math.floor(buf.byteLength / 4))
  return view.slice(0, view.length - (view.length % 2))
}

/** 場面の音を全部混ぜて PCM にする（無音のところは 0）。長さは場面（または `range`）の長さちょうど。 */
export async function mixAudio<P>(comp: Composition<P>, props: P, options: MixOptions = {}): Promise<MixedAudio> {
  const sampleRate = options.sampleRate ?? 48000
  if (!(Number.isInteger(sampleRate) && sampleRate > 0)) throw new Error(`mixAudio: sampleRate が正しくない (${sampleRate})`)
  const { fps, durationInFrames } = compositionMeta(comp, props)
  const [from, to] = options.range ?? [0, durationInFrames]
  if (!(Number.isInteger(from) && Number.isInteger(to) && from >= 0 && from <= to && to <= durationInFrames)) {
    throw new Error(`mixAudio: range が正しくない ([${from}, ${to}]、場面は ${durationInFrames} コマ)`)
  }
  const at = (frame: number) => sampleAt(frame, sampleRate, fps)
  const s0 = at(from)
  const length = at(to) - s0
  const mix = new Float32Array(length * 2)

  const decoded = new Map<string, Promise<Float32Array>>()
  for (const track of audioTracks(comp, props)) {
    const startS = at(track.start)
    const lo = Math.max(startS, s0)
    const hi = Math.min(at(track.start + track.duration), s0 + length)
    if (hi <= lo) continue
    const key = `${track.src}\n${track.trim.start}\n${track.trim.end ?? ''}`
    let pending = decoded.get(key)
    if (!pending) decoded.set(key, (pending = decode(track, sampleRate, options.signal)))
    const pcm = await pending
    const frames = pcm.length / 2
    if (frames === 0) continue
    const gains = volumeSamples(track, Math.ceil(track.duration) + 1)
    const perSample = fps / sampleRate
    const rate = track.playbackRate
    for (let g = lo; g < hi; g++) {
      const i = g - startS
      let l: number
      let r: number
      if (rate === 1) {
        const idx = track.loop ? i % frames : i
        if (idx >= frames) break
        l = pcm[idx * 2] as number
        r = pcm[idx * 2 + 1] as number
      } else {
        const raw = i * rate
        if (!track.loop && raw >= frames) break
        const pos = track.loop ? raw % frames : raw
        const i0 = Math.floor(pos)
        const fracPos = pos - i0
        const i1 = i0 + 1 < frames ? i0 + 1 : track.loop ? 0 : i0
        l = (pcm[i0 * 2] as number) * (1 - fracPos) + (pcm[i1 * 2] as number) * fracPos
        r = (pcm[i0 * 2 + 1] as number) * (1 - fracPos) + (pcm[i1 * 2 + 1] as number) * fracPos
      }
      const p = i * perSample
      const k = Math.floor(p)
      const frac = p - k
      const gain = (gains[k] as number) * (1 - frac) + (gains[k + 1] as number) * frac
      const o = (g - s0) * 2
      mix[o] = (mix[o] as number) + l * gain
      mix[o + 1] = (mix[o + 1] as number) + r * gain
    }
  }
  return { sampleRate, channels: 2, length, samples: mix }
}

/** 場面の音を混ぜて、AAC（m4a）で `out` に書く。混ぜた和が ±1 を超える分は切り詰める。 */
export async function renderAudio<P>(comp: Composition<P>, props: P, options: RenderAudioOptions): Promise<MixedAudio> {
  const mixed = await mixAudio(comp, props, options)
  const clipped = new Float32Array(mixed.samples.length)
  for (let i = 0; i < clipped.length; i++) clipped[i] = Math.max(-1, Math.min(1, mixed.samples[i] as number))
  const part = `${options.out}.part`
  try {
    await ffmpeg(
      [
        '-y', '-f', 'f32le', '-ar', String(mixed.sampleRate), '-ac', '2', '-i', 'pipe:0',
        '-c:a', 'aac', '-b:a', `${options.bitrateKbps ?? 192}k`, '-movflags', '+faststart', '-f', 'mp4', part,
      ],
      Buffer.from(clipped.buffer, clipped.byteOffset, clipped.byteLength),
      options.signal,
    )
    await rename(part, options.out)
  } finally {
    await rm(part, { force: true })
  }
  return mixed
}
