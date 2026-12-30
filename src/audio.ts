// 音の置き方。音は描画の木と同じ時間の区間（seq・series）の中に `sound` で置き、
// `audioTracks` が全体を見て「いつ・どれだけ・どの音量で鳴らすか」の平らな一覧にする。
// ブラウザー（./browser-audio.ts）と Node（./export-audio.ts）が、同じ一覧を鳴らす・混ぜる。
import type { Composition } from './composition.ts'
import { compositionMeta, renderTree } from './composition.ts'
import type { Node, SoundNode, VideoNode } from './nodes.ts'

export type AudioTrack = {
  readonly src: string
  /** 鳴り始める、場面全体のコマ（0 始まり）。 */
  readonly start: number
  /** 鳴ってよいコマ数（置いた区間・場面の終わりで切った長さ）。元の音が短ければ、そこで終わる（`loop` なら繰り返す）。 */
  readonly duration: number
  /** 元の音の使う範囲（秒）。`end` が無ければ最後まで。 */
  readonly trim: { readonly start: number; readonly end?: number }
  readonly loop: boolean
  /** 元の音を進める速さ（動画ノードの音。`sound` はいつも 1）。 */
  readonly playbackRate: number
  /** 「鳴り始めから数えたコマ」→ 倍率（0 以上）。コマの間は直線でつなぐ。 */
  readonly volume: (frame: number) => number
  /** 「鳴り始めから数えたコマ」→ 左右の位置（-1〜1）。無ければ元の左右のまま。 */
  readonly pan?: (frame: number) => number
  /** false なら、再生機はこの音がそろうのを待たない（`sound` の `wait`）。 */
  readonly wait?: false
}

function trackOf(node: SoundNode, start: number, end: number): AudioTrack {
  const v = node.volume ?? 1
  const volume = typeof v === 'function' ? v : () => v
  const [ts, te] = node.trim ?? [0]
  const trim = te === undefined || !Number.isFinite(te) ? { start: ts } : { start: ts, end: te }
  const track = { src: node.src, start, duration: end - start, trim, loop: node.loop ?? false, playbackRate: 1, volume }
  return { ...track, ...(node.pan && { pan: node.pan }), ...(node.wait === false && { wait: false as const }) }
}

function trackOfVideo(node: VideoNode, start: number, end: number): AudioTrack {
  const [ts, te] = node.trim ?? [0]
  const trim = te === undefined || !Number.isFinite(te) ? { start: ts } : { start: ts, end: te }
  const rate = node.playbackRate ?? 1
  if (!(rate > 0) || !Number.isFinite(rate)) throw new Error(`video: playbackRate が正しくない (${rate})`)
  return { src: node.src, start, duration: end - start, trim, loop: node.loop ?? false, playbackRate: rate, volume: () => 1 }
}

/**
 * 場面の木から、鳴らす音の一覧を作る（開始の早い順）。
 * - `seq` の中の `sound` は、区間の始まり（`from` も含めて）に合わせて開始がずれ、区間の終わり（入れ子なら一番内側）で切れる。区間の外では鳴らない。
 * - 区間が関数（`seq(n, (f) => …)`）のときは、`f = 0` で作った木の中の音を使う（音は時間で変わらない前提）。
 * - 場面の長さの外に出る部分は切る。
 */
export function audioTracks<P>(comp: Composition<P>, props: P): AudioTrack[] {
  const { durationInFrames } = compositionMeta(comp, props)
  const out: AudioTrack[] = []
  const walk = (node: Node, offset: number, end: number): void => {
    switch (node.type) {
      case 'seq': {
        const s = offset + node.from
        const e = Math.min(end, s + node.duration)
        if (e <= s) return
        walk(typeof node.child === 'function' ? node.child(0) : node.child, s, e)
        return
      }
      case 'series':
        for (const item of node.items) walk(item, offset, end)
        return
      case 'group':
        for (const c of node.children) walk(c, offset, end)
        return
      case 'sound': {
        const s = offset + (node.from ?? 0)
        if (end > s) out.push(trackOf(node, s, end))
        return
      }
      case 'video': {
        if (node.muted !== false) return
        if (end > offset) out.push(trackOfVideo(node, offset, end))
        return
      }
      default:
        return
    }
  }
  for (const n of renderTree(comp, props)) walk(n, 0, durationInFrames)
  return out.sort((a, b) => a.start - b.start)
}

/**
 * 音量の値を、鳴り始めから `count + 1` コマ分（0〜count）並べる。0 未満・数でない値は 0 にする。
 * 書き出しもブラウザーもこの値を使い、コマの間は直線でつなぐ。
 */
export function volumeSamples(track: AudioTrack, count: number): Float32Array {
  const out = new Float32Array(count + 1)
  for (let k = 0; k <= count; k++) {
    const g = track.volume(k)
    out[k] = Number.isFinite(g) && g > 0 ? g : 0
  }
  return out
}

const sameSamples = (a: Float32Array | undefined, b: Float32Array | undefined): boolean =>
  a === b || (a !== undefined && b !== undefined && a.length === b.length && a.every((v, i) => v === b[i]))

/** 2 つの一覧が同じに鳴るか（置き場所・使う範囲・コマごとの音量と左右の位置まで同じ）。 */
export function sameAudioTracks(a: readonly AudioTrack[], b: readonly AudioTrack[]): boolean {
  if (a.length !== b.length) return false
  return a.every((x, i) => {
    const y = b[i] as AudioTrack
    const count = Math.ceil(x.duration) + 1
    return x.src === y.src && x.start === y.start && x.duration === y.duration && x.loop === y.loop &&
      x.playbackRate === y.playbackRate && x.wait === y.wait &&
      x.trim.start === y.trim.start && x.trim.end === y.trim.end &&
      sameSamples(volumeSamples(x, count), volumeSamples(y, count)) &&
      sameSamples(panSamples(x, count), panSamples(y, count))
  })
}

/** 左右の位置を `volumeSamples` と同じコマの並びにする。-1〜1 に丸め、数でない値は中央にする。`pan` が無ければ undefined。 */
export function panSamples(track: AudioTrack, count: number): Float32Array | undefined {
  const { pan } = track
  if (!pan) return undefined
  const out = new Float32Array(count + 1)
  for (let k = 0; k <= count; k++) {
    const p = pan(k)
    out[k] = Number.isFinite(p) ? Math.max(-1, Math.min(1, p)) : 0
  }
  return out
}
