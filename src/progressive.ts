// 段階読み込み: 今見ているコマに近い素材から読み、そのコマに要るものがそろったら描けるようにする（ブラウザーのプレビュー用）。
// 残りは同時数を絞って後ろで読み、読み終わるたびに知らせる。3D モデルは今までどおり必要なコマで読む（数に入れない）。
import type { Composition, FontSpec } from './composition.ts'
import { compositionFonts, compositionMeta } from './composition.ts'
import type { AssetFailure, AssetStore, ModelStore, Platform } from './assets.ts'
import { collectAssetSources, createModelStore, createVideoCopies } from './assets.ts'
import type { AssetSourceUsage } from './assets.ts'

/** 読み込みの進み具合（全体の何件中何件）。3D モデルは必要になったコマで読むので数えない。 */
export type AssetProgress = { readonly loaded: number; readonly total: number }

export type ProgressiveAssetsOptions = {
  /** 読み込みをやめる合図。 */
  signal?: AbortSignal
  /** 同時に読む数。既定は 3。 */
  concurrency?: number
  /** 今見ているコマ（読み込みの順番を決める）。既定は 0。 */
  frame?: number
  /**
   * `until` が終わる（解決でも棄却でも）まで、今のコマから `lookahead` コマより離れた画像・動画の読み込みを始めない。
   * 先に届いてほしいもの（曲など）と回線を取り合わないようにする。
   */
  hold?: { until: Promise<unknown>; lookahead: number }
  /** 素材の一覧がそろったときに呼ぶ（キャッシュの参照引き継ぎなどに使う）。 */
  onUsage?: (usage: AssetSourceUsage) => void
}

export type SettledKind = 'font' | 'image' | 'video'
export type SettleListener = (kind: SettledKind, src: string) => void

export type ProgressiveAssets = AssetStore & {
  readonly failures: readonly AssetFailure[]
  /** 場面に見える動画があるか（描く前に時刻合わせが要るかの目印）。 */
  readonly hasVideo: boolean
  readonly hasModel: boolean
  readonly needsPrepare: boolean
  readonly progress: AssetProgress
  /** 作品全体の読み込みが終わった（読めない素材も含めて）。読み込みの走査が失敗したら棄却する。 */
  readonly done: Promise<void>
  /** 今見ているコマを変える。次に読む素材を、そこから近い順に選び直す。 */
  focus(frame: number): void
  /** コマ `frame` に要る画像・動画がそろったか（読めなかったものも「そろった」とみなす）。 */
  settled(frame: number): boolean
  /** コマ `frame` に要る画像・動画がそろうまで待つ。 */
  whenSettled(frame: number): Promise<void>
  /** 素材が 1 つ読み終わる（または読めないと分かる）たびに呼ぶ。戻り値は解除する関数。 */
  onSettle(fn: SettleListener): () => void
  /** 素材 `src` がコマ `frame` で見えるか（描き直すかの判断に使う）。 */
  usesAt(frame: number, kind: 'image' | 'video', src: string): boolean
  /** まだの読み込みをやめ、読んだ動画を止める。2 回目以降は何もしない。 */
  dispose(): Promise<void>
}

type Job = { kind: SettledKind; src: string; font?: FontSpec }

/** `frame` から区間までの距離（中なら 0）。 */
function distanceTo(intervals: readonly { first: number; last: number }[] | undefined, frame: number): number {
  if (!intervals) return Infinity
  let best = Infinity
  for (const it of intervals) {
    const d = frame < it.first ? it.first - frame : frame > it.last ? frame - it.last : 0
    if (d < best) best = d
  }
  return best
}

/**
 * 場面の素材を段階的に読む。`collectAssetSources` で全体を 1 回走査し（区間ごとの出番を持つ）、
 * 今のコマに近い画像・動画から同時数を絞って読む。フォントは最初に読む。
 * `settled(frame)` は、そのコマで見える画像・動画が読めた（または読めないと分かった）ときに真になる。
 */
export function loadAssetsProgressively<P>(
  comp: Composition<P>,
  props: P,
  platform: Platform,
  options: ProgressiveAssetsOptions = {},
): ProgressiveAssets {
  const controller = new AbortController()
  const signal = controller.signal
  const videoCopies = createVideoCopies(platform, signal)
  const outer = options.signal
  const forward = () => controller.abort()
  if (outer) {
    if (outer.aborted) controller.abort()
    else outer.addEventListener('abort', forward, { once: true })
  }

  const failures: AssetFailure[] = []
  const failed = new Set<string>()
  const imageMap = new Map<string, ReturnType<Platform['loadImage']> extends Promise<infer T> ? T : never>()
  const videoMap = new Map<string, NonNullable<Awaited<ReturnType<NonNullable<Platform['loadVideo']>>>>>()
  const settleListeners = new Set<SettleListener>()
  const waiters: { frame: number; resolve: () => void }[] = []
  const concurrency = Math.max(1, Math.floor(options.concurrency ?? 3))
  let focusFrame = options.frame ?? 0
  let usage: AssetSourceUsage | undefined
  let modelStore: ModelStore | undefined
  let pending: Job[] = []
  let running = 0
  let loaded = 0
  let total = 0
  let disposed = false

  let resolveDone!: () => void
  let rejectDone!: (e: unknown) => void
  const done = new Promise<void>((resolve, reject) => {
    resolveDone = resolve
    rejectDone = reject
  })
  done.catch(() => {}) // 呼び出し側が見ないときの unhandled rejection を避ける
  let finished = false
  const finish = () => {
    if (finished) return
    finished = true
    resolveDone()
  }

  const key = (kind: SettledKind, src: string) => `${kind}:${src}`
  const isFailed = (kind: SettledKind, src: string) => failed.has(key(kind, src))

  const usesAt = (frame: number, kind: 'image' | 'video', src: string): boolean => {
    const intervals = kind === 'image' ? usage?.imageIntervals.get(src) : usage?.videoIntervals.get(src)
    return Boolean(intervals?.some((it) => frame >= it.first && frame <= it.last))
  }

  const settled = (frame: number): boolean => {
    if (!usage) return false
    for (const src of usage.images) {
      if (usesAt(frame, 'image', src) && !imageMap.has(src) && !isFailed('image', src)) return false
    }
    for (const src of usage.videos) {
      if (usesAt(frame, 'video', src) && !videoMap.has(src) && !isFailed('video', src)) return false
    }
    return true
  }

  const checkWaiters = () => {
    for (let i = waiters.length - 1; i >= 0; i--) {
      const w = waiters[i] as { frame: number; resolve: () => void }
      if (settled(w.frame)) {
        waiters.splice(i, 1)
        w.resolve()
      }
    }
  }

  const distance = (job: Job): number => {
    if (job.kind === 'font') return -1 // 文字は最初に
    return distanceTo(job.kind === 'image' ? usage?.imageIntervals.get(job.src) : usage?.videoIntervals.get(job.src), focusFrame)
  }

  const runJob = async (job: Job) => {
    try {
      if (job.kind === 'font') {
        await platform.loadFont(job.font as FontSpec, signal)
      } else if (job.kind === 'image') {
        const img = await platform.loadImage(job.src, signal)
        if (disposed || signal.aborted) return
        imageMap.set(job.src, img)
      } else {
        if (!platform.loadVideo) throw new Error('この Platform は動画を読めない')
        const v = await platform.loadVideo(job.src, signal)
        if (disposed || signal.aborted) return
        videoMap.set(job.src, v)
      }
    } catch (error) {
      if (disposed || signal.aborted) return
      failed.add(key(job.kind, job.src))
      failures.push({ kind: job.kind, src: job.src, error })
    }
    if (disposed || signal.aborted) return
    loaded++
    for (const fn of [...settleListeners]) fn(job.kind, job.src)
    checkWaiters()
  }

  let holding = Boolean(options.hold)
  const release = () => {
    holding = false
    if (usage) pump()
  }
  void options.hold?.until.then(release, release)

  const pump = () => {
    while (!disposed && !signal.aborted && running < concurrency && pending.length > 0) {
      let best = 0
      for (let i = 1; i < pending.length; i++) {
        if (distance(pending[i] as Job) < distance(pending[best] as Job)) best = i
      }
      if (holding && distance(pending[best] as Job) > (options.hold?.lookahead ?? 0)) break
      const job = pending.splice(best, 1)[0] as Job
      running++
      void runJob(job).finally(() => {
        running--
        pump()
        if (pending.length === 0 && running === 0) finish()
      })
    }
    if (pending.length === 0 && running === 0) finish()
  }

  const ensureDiscovered = (kind: 'image' | 'video', src: string) => {
    if (!usage || disposed || signal.aborted) return
    const set = kind === 'image' ? usage.images : usage.videos
    const map = kind === 'image' ? usage.imageIntervals : usage.videoIntervals
    const list = map.get(src)
    if (!list) map.set(src, [{ first: focusFrame, last: focusFrame }])
    else if (!list.some((it) => focusFrame >= it.first && focusFrame <= it.last)) {
      list.push({ first: focusFrame, last: focusFrame })
    }
    if (set.has(src)) return
    set.add(src)
    total++
    pending.push({ kind, src })
    pump()
  }

  const scan = (async () => {
    try {
      usage = await collectAssetSources(comp, props, { mode: 'sample', focusFrame })
      if (disposed || signal.aborted) return
      options.onUsage?.(usage)
      modelStore = createModelStore(usage.models, platform, failures, compositionMeta(comp, props).fps)
      if (usage.models.size > 0 && !platform.loadModel) {
        for (const src of usage.models.keys()) {
          failures.push({ kind: 'model', src, error: new Error('この Platform は 3D モデルを読めない') })
        }
      }
      const jobs: Job[] = []
      for (const font of compositionFonts(comp, props)) jobs.push({ kind: 'font', src: font.src, font })
      for (const src of usage.images) jobs.push({ kind: 'image', src })
      for (const src of usage.videos) jobs.push({ kind: 'video', src })
      total = jobs.length
      pending = jobs
      checkWaiters()
      pump()
    } catch (error) {
      for (const w of waiters.splice(0)) w.resolve()
      rejectDone(error)
    }
  })()
  void scan

  return {
    image: (src) => {
      const hit = imageMap.get(src)
      if (hit !== undefined) return hit
      ensureDiscovered('image', src)
      return undefined
    },
    videoCopies,
    video: (src) => {
      const hit = videoMap.get(src)
      if (hit !== undefined) return hit
      ensureDiscovered('video', src)
      return undefined
    },
    model: (src) => modelStore?.model(src),
    prepareModel: (src, frame) => modelStore?.prepareModel(src, frame) ?? Promise.resolve(undefined),
    modelImage: (frame, slot) => modelStore?.modelImage(frame, slot),
    setModelImage: (frame, slot, image) => modelStore?.setModelImage(frame, slot, image),
    get failures() {
      return failures
    },
    get hasVideo() {
      return (usage?.videos.size ?? 0) > 0
    },
    get hasModel() {
      return (usage?.models.size ?? 0) > 0
    },
    get needsPrepare() {
      return this.hasVideo || this.hasModel
    },
    get progress() {
      return { loaded, total }
    },
    done,
    focus(frame) {
      focusFrame = frame
      if (holding && usage) pump()
    },
    settled,
    whenSettled(frame) {
      if (disposed || settled(frame)) return Promise.resolve()
      return new Promise<void>((resolve) => waiters.push({ frame, resolve }))
    },
    onSettle(fn) {
      settleListeners.add(fn)
      return () => {
        settleListeners.delete(fn)
      }
    },
    usesAt,
    async dispose() {
      if (disposed) return
      disposed = true
      controller.abort()
      outer?.removeEventListener('abort', forward)
      // 待っているコマがあっても、中断したら解決して呼び出し側を止めない
      for (const w of waiters.splice(0)) w.resolve()
      finish()
      const videos = [...videoMap.values()]
      videoMap.clear()
      await Promise.all([...videos.map((v) => v.dispose()), videoCopies.dispose(), modelStore?.dispose()])
    },
  }
}
