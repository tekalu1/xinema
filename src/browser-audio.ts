// ブラウザーで音を鳴らす部品（Web Audio）。`audioTracks` の一覧をそのまま鳴らす。
// 時計は持たない。再生機（プレーヤー）が `start(frame)`・`stop()`・`seek(frame)` を呼ぶ。
import { audioTracks, volumeSamples } from './audio.ts'
import type { AudioTrack } from './audio.ts'
import type { Composition } from './composition.ts'
import { compositionMeta } from './composition.ts'

export type BrowserAudioOptions = {
  /** 音のバイト列の取り方。既定は `fetch`。 */
  load?: (src: string) => Promise<ArrayBuffer>
  /** つなぎ先。既定は `ctx.destination`。 */
  destination?: AudioNode
  /**
   * デコード済みの音の置き場（URL → 音）。同じ置き場を渡して `createBrowserAudio` を呼び直すと、
   * 同じ URL は読み直さずに使い回す（同じ URL は同じ中身とみなす）。呼ぶたびに、今回使わない URL は置き場から外す（増え続けない）。
   * 同じ `ctx` で使うこと。
   */
  cache?: Map<string, Promise<AudioBuffer>>
}

export type BrowserAudioFailure = { src: string; error: unknown }

export type BrowserAudio = {
  /** コマ `frame`（既定は直前の位置）から鳴らし始める。鳴っていれば鳴らし直す。 */
  start(frame?: number): void
  /** 止める（位置は残る）。 */
  stop(): void
  /** 位置を移す。鳴っていれば、その位置から鳴らし直す。 */
  seek(frame: number): void
  readonly playing: boolean
  /** 読み込めなかった音（その音だけ鳴らさず、ほかは鳴る）。 */
  readonly failures: readonly BrowserAudioFailure[]
}

/**
 * 場面の音を読み込み（デコード）、鳴らす準備をする。`ctx` は `AudioContext` でも `OfflineAudioContext` でもよい。
 * ブラウザーの自動再生の規則で `ctx` が止まっているときは、呼ぶ側が `ctx.resume()` する。
 */
export async function createBrowserAudio<P>(
  ctx: BaseAudioContext,
  comp: Composition<P>,
  props: P,
  options: BrowserAudioOptions = {},
): Promise<BrowserAudio> {
  const { fps } = compositionMeta(comp, props)
  const tracks = audioTracks(comp, props)
  const load = options.load ?? (async (src: string) => (await (await fetch(src)).arrayBuffer()))
  const destination = options.destination ?? ctx.destination

  const failures: BrowserAudioFailure[] = []
  const buffers = new Map<string, AudioBuffer>()
  const srcs = new Set(tracks.map((t) => t.src))
  const cache = options.cache
  await Promise.all(
    [...srcs].map(async (src) => {
      try {
        let decoded = cache?.get(src)
        if (!decoded) {
          const p = (async () => ctx.decodeAudioData(await load(src)))()
          decoded = p
          if (cache) {
            cache.set(src, p)
            p.catch(() => {
              if (cache.get(src) === p) cache.delete(src) // 失敗は覚えない
            })
          }
        }
        buffers.set(src, await decoded)
      } catch (error) {
        failures.push({ src, error })
      }
    }),
  )
  if (cache) for (const src of [...cache.keys()]) if (!srcs.has(src)) cache.delete(src)

  const volumes = new Map<AudioTrack, Float32Array>()
  const live = new Set<{ source: AudioBufferSourceNode; gain: GainNode }>()
  let position = 0
  let playing = false

  const release = (item: { source: AudioBufferSourceNode; gain: GainNode }) => {
    live.delete(item)
    item.source.onended = null
    try {
      item.source.stop()
    } catch {
      // まだ始まっていない・もう終わっている
    }
    item.source.disconnect()
    item.gain.disconnect()
  }

  const stop = () => {
    for (const item of [...live]) release(item)
    playing = false
  }

  const start = (frame: number = position) => {
    stop()
    position = frame
    playing = true
    const now = ctx.currentTime
    const cur = frame / fps
    for (const track of tracks) {
      const buffer = buffers.get(track.src)
      if (!buffer) continue
      const tStart = track.start / fps
      const cap = track.duration / fps
      const elapsed = cur - tStart // 負なら、まだ鳴り始めていない
      if (elapsed >= cap) continue
      const into = Math.max(0, elapsed)
      const remaining = cap - into
      const trimStart = Math.min(track.trim.start, buffer.duration)
      const trimEnd = Math.min(track.trim.end ?? buffer.duration, buffer.duration)
      const trimLen = trimEnd - trimStart
      if (!(trimLen > 0)) continue
      const rate = track.playbackRate
      const srcInto = into * rate
      if (!track.loop && srcInto >= trimLen) continue

      const source = ctx.createBufferSource()
      source.buffer = buffer
      if (rate !== 1) source.playbackRate.value = rate
      const when = now + Math.max(0, -elapsed)
      if (track.loop) {
        source.loop = true
        source.loopStart = trimStart
        source.loopEnd = trimEnd
        source.start(when, trimStart + (srcInto % trimLen), remaining)
      } else {
        source.start(when, trimStart + srcInto, Math.min(remaining, (trimLen - srcInto) / rate))
      }

      // 音量: コマごとの値を、コマの間は直線でつなぐ
      let vs = volumes.get(track)
      if (!vs) volumes.set(track, (vs = volumeSamples(track, Math.ceil(track.duration) + 1)))
      const gain = ctx.createGain()
      const k0 = Math.floor(into * fps)
      const frac = into * fps - k0
      const g0 = (vs[k0] as number) * (1 - frac) + (vs[k0 + 1] as number) * frac
      gain.gain.setValueAtTime(g0, now)
      if (vs.some((v) => v !== vs[0])) {
        for (let k = k0 + 1; k <= Math.ceil(track.duration); k++) {
          gain.gain.linearRampToValueAtTime(vs[k] as number, now + (tStart + k / fps - cur))
        }
      }
      source.connect(gain).connect(destination)
      const item = { source, gain }
      live.add(item)
      source.onended = () => release(item)
    }
  }

  return {
    start,
    stop,
    seek(frame) {
      if (playing) start(frame)
      else position = frame
    },
    get playing() {
      return playing
    },
    failures,
  }
}
