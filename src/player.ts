// ブラウザーの <canvas> に場面を再生する（ブラウザー専用。React を使わない側）。
// 時計は performance.now()。描く時間に引きずられず、遅れたらコマ番号を飛ばす。音は扱わない（2b の Web Audio が `on(...)` を聞いてつなぐ）。
import type { Composition } from './composition.ts'
import { compositionMeta, secondsToFrames } from './composition.ts'
import type { AssetFailure, ImageSource, LoadedAssets, Platform } from './assets.ts'
import { loadAssets } from './assets.ts'
import { browserPlatform } from './browser-platform.ts'
import { drawFrame } from './draw.ts'
import type { Canvas2D } from './draw.ts'

export type PlayerOptions = {
  /** 最後まで行ったら最初へ戻って続ける。既定は false（止まって `ended`）。 */
  loop?: boolean
  /** 再生の速さ（1 が等倍、正の数）。既定 1。 */
  playbackRate?: number
  /** 素材の読み込み方。既定は `browserPlatform`。 */
  platform?: Platform
}

/**
 * - `frame`: 描いたとき。引数は描いたコマ（`setProps` の描き直しでも出る）
 * - `play`・`pause`: 時計が動き出した／止めた。引数は、そのときのコマ
 * - `seek`: `seek()` を呼んだ。引数は移った先のコマ
 * - `ended`: ループしない再生が最後まで行った。1 回の到達で 1 回だけ出る（`pause` は出ない）
 */
export type PlayerEvent = 'frame' | 'play' | 'pause' | 'seek' | 'ended'
export type PlayerListener = (frame: number) => void

export interface Player<P> {
  /** 素材を読み終えて最初のコマを描いたら解決する。読めない素材があっても解決する（`failures` に残る）。 */
  readonly ready: Promise<void>
  /** 今のコマ（0 始まり）。 */
  readonly frame: number
  /** 再生中（`play()` を呼んだ後、`pause()` か最後まで行くまで）。素材の読み込み中に `play()` したときも true。 */
  readonly playing: boolean
  /** 全体のコマ数。 */
  readonly duration: number
  readonly failures: readonly AssetFailure[]
  loop: boolean
  playbackRate: number
  /** 再生を始める。最後まで行って止まっていたら最初から。素材の読み込み中なら、読み終わってから時計が動く。 */
  play(): void
  pause(): void
  /** コマへ移る（範囲に丸める）。再生中なら、そこから続ける。 */
  seek(frame: number): void
  /** props を替える。新しい素材を読み終えたら描き直す。続けて呼ぶと、最後の呼び出しだけが反映される。 */
  setProps(props: P): Promise<void>
  /** イベントを聞く。戻り値は解除する関数。 */
  on(event: PlayerEvent, fn: PlayerListener): () => void
  /** 時計を止めてイベントを捨てる。canvas はそのまま。 */
  destroy(): void
}

/** 同じ素材を `setProps` のたびに読み直さないよう、読めたものを覚える Platform。失敗は覚えない。 */
function memoPlatform(inner: Platform): Platform {
  const images = new Map<string, Promise<ImageSource>>()
  const fonts = new Map<string, Promise<void>>()
  return {
    loadImage(src) {
      let p = images.get(src)
      if (!p) {
        p = inner.loadImage(src)
        images.set(src, p)
        p.catch(() => images.delete(src))
      }
      return p
    },
    loadFont(font) {
      const key = JSON.stringify([font.family, font.src, font.weight ?? 400, font.style ?? 'normal'])
      let p = fonts.get(key)
      if (!p) {
        p = inner.loadFont(font)
        fonts.set(key, p)
        p.catch(() => fonts.delete(key))
      }
      return p
    },
  }
}

export function createPlayer<P>(
  canvas: HTMLCanvasElement,
  comp: Composition<P>,
  props: P,
  options: PlayerOptions = {},
): Player<P> {
  const platform = memoPlatform(options.platform ?? browserPlatform)
  const ctx = canvas.getContext('2d') as unknown as Canvas2D | null
  if (!ctx) throw new Error('createPlayer: canvas の 2d コンテキストが取れない')

  let curProps = props
  let assets: LoadedAssets | undefined
  let fps = comp.fps
  let duration = compositionMeta(comp, props).durationInFrames
  let frame = 0
  let loop = options.loop ?? false
  let rate = checkRate(options.playbackRate ?? 1)
  let wantPlay = false // play() が呼ばれている
  let clockOn = false // 時計が動いている
  let startTime = 0
  let startFrame = 0
  let raf = 0
  let destroyed = false
  let propsToken = 0
  const listeners: Record<PlayerEvent, Set<PlayerListener>> = {
    frame: new Set(),
    play: new Set(),
    pause: new Set(),
    seek: new Set(),
    ended: new Set(),
  }

  const emit = (e: PlayerEvent, f: number) => {
    for (const fn of [...listeners[e]]) fn(f)
  }
  const lastFrame = () => Math.max(0, duration - 1)
  const clamp = (f: number) => Math.min(lastFrame(), Math.max(0, Math.floor(Number.isFinite(f) ? f : 0)))

  const applySize = (width: number, height: number) => {
    if (canvas.width !== width) canvas.width = width
    if (canvas.height !== height) canvas.height = height
  }
  applySize(comp.width, comp.height)

  const draw = () => {
    if (!assets) return
    drawFrame(ctx, comp, curProps, frame, assets)
    emit('frame', frame)
  }

  const stopClock = () => {
    clockOn = false
    if (raf) cancelAnimationFrame(raf)
    raf = 0
  }
  const rebase = () => {
    startTime = performance.now()
    startFrame = frame
  }
  const startClock = () => {
    if (clockOn || destroyed) return
    if (!loop && frame >= lastFrame() && duration > 0) frame = 0 // 最後まで行って止まっていたら最初から
    clockOn = true
    rebase()
    emit('play', frame)
    draw()
    raf = requestAnimationFrame(tick)
  }

  const tick = () => {
    raf = 0
    if (!clockOn || destroyed) return
    try {
      const elapsed = (performance.now() - startTime) / 1000
      const target = startFrame + secondsToFrames(elapsed * rate, fps)
      if (duration <= 0 || (!loop && target > lastFrame())) {
        // 最後のコマを見せて止まる
        const end = lastFrame()
        const changed = end !== frame
        frame = end
        if (changed) draw()
        stopClock()
        wantPlay = false
        emit('ended', frame)
        return
      }
      const next = loop ? target % duration : target
      if (next !== frame) {
        frame = next
        draw()
      }
    } catch (e) {
      stopClock()
      wantPlay = false
      throw e
    }
    raf = requestAnimationFrame(tick)
  }

  const load = async (p: P): Promise<LoadedAssets> => loadAssets(comp, p, platform)

  const ready = load(props).then((a) => {
    if (destroyed) return
    assets = a
    draw()
    if (wantPlay) startClock()
  })
  ready.catch(() => {}) // 呼び出し側が見ないときの unhandled rejection を避ける

  return {
    ready,
    get frame() {
      return frame
    },
    get playing() {
      return wantPlay
    },
    get duration() {
      return duration
    },
    get failures() {
      return assets?.failures ?? []
    },
    get loop() {
      return loop
    },
    set loop(v: boolean) {
      loop = v
    },
    get playbackRate() {
      return rate
    },
    set playbackRate(v: number) {
      rate = checkRate(v)
      if (clockOn) rebase()
    },
    play() {
      if (destroyed || wantPlay) return
      wantPlay = true
      if (assets) startClock()
    },
    pause() {
      if (!wantPlay) return
      wantPlay = false
      if (clockOn) {
        stopClock()
        emit('pause', frame)
      }
    },
    seek(f) {
      if (destroyed) return
      frame = clamp(f)
      if (clockOn) rebase()
      draw()
      emit('seek', frame)
    },
    async setProps(next) {
      if (destroyed) return
      const token = ++propsToken
      const a = await load(next)
      if (destroyed || token !== propsToken) return
      curProps = next
      assets = a
      duration = compositionMeta(comp, next).durationInFrames
      fps = comp.fps
      frame = Math.min(frame, lastFrame())
      applySize(comp.width, comp.height)
      if (clockOn) rebase()
      draw()
    },
    on(event, fn) {
      listeners[event].add(fn)
      return () => {
        listeners[event].delete(fn)
      }
    },
    destroy() {
      if (destroyed) return
      destroyed = true
      wantPlay = false
      stopClock()
      for (const s of Object.values(listeners)) s.clear()
    },
  }
}

function checkRate(v: number): number {
  if (!(v > 0) || !Number.isFinite(v)) throw new Error(`playbackRate は正の数 (${v})`)
  return v
}
