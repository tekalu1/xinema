// 素材（画像・フォント・動画・3D モデル）の読み込み。読み込み方は動く場所（ブラウザー・Node）の Platform が受け持つ。
import type { Composition, FontSpec } from './composition.ts'
import { collectImageSources, collectModelSources, collectVideoSources, compositionMeta, renderTree, resolveNodes } from './composition.ts'
import type { ModelCamera, ModelLight, Node, VideoNode, ModelNode } from './nodes.ts'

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

export type ModelRenderOptions = {
  readonly clip?: string | number
  readonly camera?: ModelCamera
  readonly light?: ModelLight
  readonly color?: string
  readonly loop?: boolean
  /** 同じコマの中での出番（描く側が使い回す画布を分ける）。ライブラリ内部で使う。 */
  readonly slot?: number
}

/**
 * 3D モデルの実体。`render` はその時刻・大きさの絵を返す（`drawImage` に渡せるもの）。
 * 同じ GLB の形・質感は実体の中で使い回し、使い終わったら `dispose` で手放す。
 */
export interface ModelSource {
  render(seconds: number, target: { width: number; height: number }, options?: ModelRenderOptions): Promise<unknown>
  dispose(): void | Promise<void>
}

/** 動く場所ごとの読み込み。`loadVideo` / `loadModel` が無い Platform では、動画・3D は代わりの枠で描く。 */
export interface Platform {
  loadImage(src: string): Promise<ImageSource>
  loadFont(font: FontSpec): Promise<void>
  loadVideo?(src: string): Promise<VideoSource>
  loadModel?(src: string): Promise<ModelSource>
  /** Platform が持つ資源（3D の描画器など）を閉じる。Platform を作った側が、使い終えたら呼ぶ。 */
  close?(): Promise<void>
}

export interface AssetStore {
  /** 読み込めた画像。失敗したものは undefined（描くときに代わりの表示になる）。 */
  image(src: string): ImageSource | undefined
  /** 読み込めた動画。失敗したものは undefined（描くときに代わりの表示になる）。 */
  video(src: string): VideoSource | undefined
  /** 今読み込まれている 3D モデル。 */
  model?(src: string): ModelSource | undefined
  /** prepareFrame がそのコマの 3D を読むための内部の口。 */
  prepareModel?(src: string, frame: number): Promise<ModelSource | undefined>
  /** prepareFrame が置いた 3D の絵を drawFrame が取るための内部の口。 */
  modelImage?(frame: number, slot: number): unknown
  setModelImage?(frame: number, slot: number, image: unknown): void
}

export type AssetFailure = { kind: 'image' | 'font' | 'video' | 'model'; src: string; error: unknown }

export type LoadedAssets = AssetStore & {
  readonly failures: readonly AssetFailure[]
  /** 場面に動画ノードがあるか（再生機が描く前に時刻合わせが要るかの目印）。 */
  readonly hasVideo: boolean
  /** 場面に 3D モデルがあるか。 */
  readonly hasModel: boolean
  /** 描く前に非同期の準備が要るか。 */
  readonly needsPrepare: boolean
  /** 読み込んだ素材（動画のデコーダー・3D の GPU 資源など）を全部止める。描き終えたら呼ぶ。 */
  dispose(): Promise<void>
}

/** 走査が 1 回に使ってよい時間（ms）。超えたら一度ホストへ返して、画面の描画や入力を通す。 */
const SCAN_SLICE_MS = 8
const MODEL_KEEP_BEHIND_FRAMES = 2
const yieldToHost = () => new Promise<void>((resolve) => setTimeout(resolve, 0))

type ModelInterval = { first: number; last: number }
export type AssetSourceUsage = {
  images: Set<string>
  videos: Set<string>
  /** 3D モデルごとの、見えるコマの区間（両端を含む・全体のコマ番号）。 */
  models: Map<string, ModelInterval[]>
}

function addModelInterval(models: Map<string, ModelInterval[]>, src: string, first: number, last: number): void {
  if (last < first) return
  const list = models.get(src) ?? []
  list.push({ first, last })
  models.set(src, list)
}

function mergeModelIntervals(models: Map<string, ModelInterval[]>): Map<string, ModelInterval[]> {
  const out = new Map<string, ModelInterval[]>()
  for (const [src, list] of models) {
    const sorted = [...list].sort((a, b) => a.first - b.first)
    const merged: ModelInterval[] = []
    for (const cur of sorted) {
      const prev = merged[merged.length - 1]
      if (prev && cur.first <= prev.last + 1) prev.last = Math.max(prev.last, cur.last)
      else merged.push({ ...cur })
    }
    out.set(src, merged)
  }
  return out
}

/**
 * 場面が使う画像・動画・3D モデルを集める。`render` は 1 回だけ呼び、時間の区間（`seq`）は
 * 「見える範囲のコマ」を持って木をたどる。3D は読み込みの窓を決めるため、見える区間も返す。
 * 長いときは途中で何度かホストへ返す（描画や入力が止まらない）。
 */
export async function collectAssetSources<P>(comp: Composition<P>, props: P): Promise<AssetSourceUsage> {
  const { durationInFrames } = compositionMeta(comp, props)
  const images = new Set<string>()
  const videos = new Set<string>()
  const models = new Map<string, ModelInterval[]>()
  if (durationInFrames <= 0) return { images, videos, models }
  const roots = renderTree(comp, props)

  let sliceStart = performance.now()
  let exact = true
  const visit = (node: Node, lo: number, hi: number, base: number): void => {
    switch (node.type) {
      case 'image':
        images.add(node.src)
        return
      case 'video':
        videos.add(node.src)
        return
      case 'model':
        addModelInterval(models, node.src, Math.max(0, base + lo), Math.min(durationInFrames - 1, base + hi - 1))
        return
      case 'group':
        for (const c of node.children) visit(c, lo, hi, base)
        return
      case 'series':
        for (const item of node.items) visit(item, lo, hi, base)
        return
      case 'seq': {
        if (!Number.isInteger(node.from) || !Number.isInteger(node.duration)) {
          exact = false
          return
        }
        const start = Math.max(lo, node.from)
        const end = Math.min(hi, node.from + node.duration)
        if (start >= end) return
        const child = node.child
        if (typeof child !== 'function') {
          visit(child, start - node.from, end - node.from, base + node.from)
          return
        }
        for (let f = start; f < end; f++) {
          const local = f - node.from
          visit(child(local), local, local + 1, base + node.from)
        }
        return
      }
      default:
        return
    }
  }
  function* walk(node: Node, lo: number, hi: number, base: number): Generator<void> {
    switch (node.type) {
      case 'image':
        images.add(node.src)
        return
      case 'video':
        videos.add(node.src)
        return
      case 'model':
        addModelInterval(models, node.src, Math.max(0, base + lo), Math.min(durationInFrames - 1, base + hi - 1))
        return
      case 'group':
        for (const c of node.children) yield* walk(c, lo, hi, base)
        return
      case 'series':
        for (const item of node.items) yield* walk(item, lo, hi, base)
        return
      case 'seq': {
        if (!Number.isInteger(node.from) || !Number.isInteger(node.duration)) {
          exact = false
          return
        }
        const start = Math.max(lo, node.from)
        const end = Math.min(hi, node.from + node.duration)
        if (start >= end) return
        const child = node.child
        if (typeof child !== 'function') {
          yield* walk(child, start - node.from, end - node.from, base + node.from)
          return
        }
        for (let f = start; f < end; f++) {
          if (performance.now() - sliceStart > SCAN_SLICE_MS) yield
          const local = f - node.from
          visit(child(local), local, local + 1, base + node.from)
        }
        return
      }
      default:
        return
    }
  }

  for (const root of roots) {
    const it = walk(root, 0, durationInFrames, 0)
    for (let r = it.next(); !r.done; r = it.next()) {
      await yieldToHost()
      sliceStart = performance.now()
    }
    if (!exact) break
  }
  if (!exact) {
    images.clear()
    videos.clear()
    models.clear()
    sliceStart = performance.now()
    for (let f = 0; f < durationInFrames; f++) {
      const nodes = resolveNodes(roots, f)
      collectImageSources(nodes, images)
      collectVideoSources(nodes, videos)
      for (const src of collectModelSources(nodes)) addModelInterval(models, src, f, f)
      if (performance.now() - sliceStart > SCAN_SLICE_MS) {
        await yieldToHost()
        sliceStart = performance.now()
      }
    }
  }
  return { images, videos, models: mergeModelIntervals(models) }
}

function modelNeededSoon(intervals: ModelInterval[] | undefined, frame: number, lookahead: number): boolean {
  return Boolean(intervals?.some((it) => it.last >= frame && it.first <= frame + lookahead))
}

/**
 * 場面が使う画像とフォントと動画を読む。3D モデルはメモリを使いすぎないよう、この時点では読まず、
 * `prepareModel` が呼ばれたコマと少し先の分だけを読む。失敗しても止まらず、`failures` に残して代わりの表示で描く。
 */
export async function loadAssets<P>(comp: Composition<P>, props: P, platform: Platform): Promise<LoadedAssets> {
  const { fps } = compositionMeta(comp, props)
  const { images, videos, models } = await collectAssetSources(comp, props)
  const modelLookahead = Math.max(1, Math.ceil(fps / 2))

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

  if (models.size > 0 && !platform.loadModel) {
    for (const src of models.keys()) failures.push({ kind: 'model', src, error: new Error('この Platform は 3D モデルを読めない') })
  }

  const modelMap = new Map<string, ModelSource>()
  const pendingModels = new Map<string, Promise<ModelSource | undefined>>()
  const failedModels = new Set<string>()
  const modelFrames = new Map<string, unknown>()
  let disposed = false

  const dropModel = (src: string) => {
    const current = modelMap.get(src)
    if (!current) return
    modelMap.delete(src)
    void current.dispose()
  }
  const pruneModels = (frame: number) => {
    for (const src of [...modelMap.keys()]) {
      if (!modelNeededSoon(models.get(src), frame, modelLookahead + MODEL_KEEP_BEHIND_FRAMES)) dropModel(src)
    }
  }

  const prepareModel = async (src: string, frame: number): Promise<ModelSource | undefined> => {
    if (!platform.loadModel || failedModels.has(src) || disposed) return undefined
    pruneModels(frame)
    const loaded = modelMap.get(src)
    if (loaded) return loaded
    let pending = pendingModels.get(src)
    if (!pending) {
      pending = platform.loadModel(src).then(
        (source) => {
          pendingModels.delete(src)
          if (disposed || !modelNeededSoon(models.get(src), frame, modelLookahead + MODEL_KEEP_BEHIND_FRAMES)) {
            void source.dispose()
            return undefined
          }
          modelMap.set(src, source)
          return source
        },
        (error) => {
          pendingModels.delete(src)
          failedModels.add(src)
          failures.push({ kind: 'model', src, error })
          return undefined
        },
      )
      pendingModels.set(src, pending)
    }
    return pending
  }

  return {
    image: (src) => imageMap.get(src),
    video: (src) => videoMap.get(src),
    model: (src) => modelMap.get(src),
    prepareModel,
    modelImage: (frame, slot) => modelFrames.get(`${frame}:${slot}`),
    setModelImage: (frame, slot, image) => {
      for (const key of [...modelFrames.keys()]) if (!key.startsWith(`${frame}:`)) modelFrames.delete(key)
      modelFrames.set(`${frame}:${slot}`, image)
    },
    failures,
    hasVideo: videos.size > 0,
    hasModel: models.size > 0,
    needsPrepare: videos.size > 0 || models.size > 0,
    dispose: async () => {
      // 読み込み中の 3D は、読み終わったときに `disposed` を見て自分で手放す
      disposed = true
      const loadedModels = [...modelMap.values()]
      modelMap.clear()
      modelFrames.clear()
      await Promise.all([...[...videoMap.values()].map((v) => v.dispose()), ...loadedModels.map((m) => m.dispose())])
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

/** コマ `localFrame`（区間の中では 0 始まり）に 3D クリップのどの時刻（秒）を出すか。 */
export function modelTimeAt(n: ModelNode, localFrame: number, fps: number, duration?: number): number {
  let t = (n.time ?? 0) + (localFrame / fps) * (n.playbackRate ?? 1)
  if (duration !== undefined && duration > 0) {
    if (n.loop) t = ((t % duration) + duration) % duration
    else t = Math.min(Math.max(t, 0), duration)
  }
  return t
}
