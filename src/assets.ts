// 素材（画像・フォント・動画）の読み込み。読み込み方は動く場所（ブラウザー・Node）の Platform が受け持つ。
import type { Composition, FontSpec } from './composition.ts'
import { collectImageSources, collectVideoSources, compositionMeta, resolveFrame } from './composition.ts'
import type { VideoNode } from './nodes.ts'

/** 画像の実体。ブラウザーでは HTMLImageElement など、Node では @napi-rs/canvas の Image。 */
export type ImageSource = { readonly width: number; readonly height: number }

/**
 * 動画の実体。`seek` で時刻を合わせると `image` に `drawImage` へ渡せる絵が入る。
 * 実体は環境ごと（Node では ffmpeg が切り出したコマ、ブラウザーでは `<video>`）。
 */
export interface VideoSource {
  /** 動画本来の大きさ。 */
  readonly width: number
  readonly height: number
  /** 動画の長さ（秒）。分からなければ undefined。 */
  readonly duration?: number
  /**
   * 時刻 `seconds`（秒）の絵をそろえる。`target` は描く先の大きさ（px）で、
   * デコードする側はこの大きさに縮めてよい（無ければ本来の大きさ）。
   */
  seek(seconds: number, target?: { width: number; height: number }): Promise<void>
  /**
   * 動画の再生に任せる（再生機用）。`seconds` 付近から `rate` の速さで進める。
   * こちらで動かしている間は `seek` はずれが小さければ合わせ直さなくてよい。
   */
  play?(seconds: number, rate?: number): Promise<void>
  /** 直前にそろえた絵（`drawImage` に渡せるもの）。まだ無ければ undefined。 */
  readonly image?: unknown
  /** 使い終わったら必ず呼ぶ（裏で動くプロセス・要素を止める）。 */
  dispose(): void | Promise<void>
}

/** 動く場所ごとの読み込み。`loadVideo` が無い Platform では、動画は代わりの枠で描く。 */
export interface Platform {
  loadImage(src: string): Promise<ImageSource>
  loadFont(font: FontSpec): Promise<void>
  loadVideo?(src: string): Promise<VideoSource>
}

export interface AssetStore {
  /** 読み込めた画像。失敗したものは undefined（描くときに代わりの表示になる）。 */
  image(src: string): ImageSource | undefined
  /** 読み込めた動画。失敗したものは undefined（描くときに代わりの表示になる）。 */
  video(src: string): VideoSource | undefined
}

export type AssetFailure = { kind: 'image' | 'font' | 'video'; src: string; error: unknown }

export type LoadedAssets = AssetStore & {
  readonly failures: readonly AssetFailure[]
  /** 場面に動画ノードがあるか（再生機が描く前に時刻合わせが要るかの目印）。 */
  readonly hasVideo: boolean
  /** 読み込んだ素材（動画のデコーダーなど）を全部止める。描き終えたら呼ぶ。 */
  dispose(): Promise<void>
}

/**
 * 場面が使う画像とフォントと動画を全部読む。全コマの木を作って使う素材を集めるので、
 * 描き始める前に 1 回だけ呼ぶ。失敗しても止まらず、`failures` に残して代わりの表示で描く。
 */
export async function loadAssets<P>(comp: Composition<P>, props: P, platform: Platform): Promise<LoadedAssets> {
  const { durationInFrames } = compositionMeta(comp, props)
  const images = new Set<string>()
  const videos = new Set<string>()
  for (let f = 0; f < durationInFrames; f++) {
    const nodes = resolveFrame(comp, props, f)
    collectImageSources(nodes, images)
    collectVideoSources(nodes, videos)
  }

  const failures: AssetFailure[] = []
  const imageMap = new Map<string, ImageSource>()
  const videoMap = new Map<string, VideoSource>()
  await Promise.all([
    ...(comp.fonts ?? []).map(async (font) => {
      try {
        await platform.loadFont(font)
      } catch (error) {
        failures.push({ kind: 'font', src: font.src, error })
      }
    }),
    ...[...images].map(async (src) => {
      try {
        imageMap.set(src, await platform.loadImage(src))
      } catch (error) {
        failures.push({ kind: 'image', src, error })
      }
    }),
    ...[...videos].map(async (src) => {
      try {
        if (!platform.loadVideo) throw new Error('この Platform は動画を読めない')
        videoMap.set(src, await platform.loadVideo(src))
      } catch (error) {
        failures.push({ kind: 'video', src, error })
      }
    }),
  ])
  return {
    image: (src) => imageMap.get(src),
    video: (src) => videoMap.get(src),
    failures,
    hasVideo: videos.size > 0,
    dispose: async () => {
      await Promise.all([...videoMap.values()].map((v) => v.dispose()))
    },
  }
}

/** コマ `localFrame`（区間の中では 0 始まり）に動画のどの時刻（秒）を出すか。 */
export function videoTimeAt(n: VideoNode, localFrame: number, fps: number, duration?: number): number {
  const start = n.trim?.[0] ?? 0
  const end = n.trim?.[1] ?? duration
  let t = start + (localFrame / fps) * (n.playbackRate ?? 1)
  if (end !== undefined && end > start) {
    const len = end - start
    if (n.loop) t = start + (((t - start) % len) + len) % len
    else t = Math.min(t, end)
  }
  return t
}
