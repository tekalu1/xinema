// ブラウザーの <canvas> に場面を再生する（ブラウザー専用。React を使わない側）。
// 時計は performance.now()。描く時間に引きずられず、遅れたらコマ番号を飛ばす。
import type { Composition } from './composition.ts'
import { compositionMeta, secondsToFrames } from './composition.ts'
import type { AssetFailure, ImageSource, LoadedAssets, Platform } from './assets.ts'
import { loadAssets } from './assets.ts'
import { createBrowserAudio } from './browser-audio.ts'
import type { BrowserAudio } from './browser-audio.ts'
import { browserPlatform } from './browser-platform.ts'
import { drawFrame, prepareFrame } from './draw.ts'
import type { Canvas2D } from './draw.ts'

/**
 * 再生機での音の鳴らし方。
 * - `false`（または省略・既定）: 音を鳴らさない。
 * - `true`: 内部で `AudioContext` を作って鳴らす（`destroy()` で閉じる）。
 * - `BaseAudioContext`（`AudioContext` など）: 渡されたコンテキストで鳴らす（`destroy()` では閉じない）。
 * - 関数: `createBrowserAudio` の作り方（`load`・`destination` の差し替えや試験用）を自分で決める。
 *
 * 前提と制約:
 * - ブラウザーの自動再生の規則で `AudioContext` が止まっている（`suspended`）ときは、呼ぶ側が利用者の操作の中で `ctx.resume()` を行う前提。
 * - `playbackRate` が `1` 以外のときは音を鳴らさない（消音）。`1` に戻すと再生中の位置から鳴り直す。
 */
export type PlayerAudioOption<P = any> =
  | boolean
  | BaseAudioContext
  | ((comp: Composition<P>, props: P) => BrowserAudio | Promise<BrowserAudio>)

export type PlayerOptions<P = any> = {
  /** 最後まで行ったら最初へ戻って続ける。既定は false（止まって `ended`）。 */
  loop?: boolean
  /** 再生の速さ（1 が等倍、正の数）。既定 1。1 以外のときは音は鳴らさない（消音）。 */
  playbackRate?: number
  /** 素材の読み込み方。既定は `browserPlatform`。 */
  platform?: Platform
  /**
   * 音の鳴らし方。既定は鳴らさない（`false`）。
   * `AudioContext.resume()` は呼ぶ側（利用者の操作の中）で行う前提。`playbackRate` が 1 以外のときは消音。
   */
  audio?: PlayerAudioOption<P>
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
    ...(inner.loadVideo ? { loadVideo: (src: string) => inner.loadVideo!(src) } : {}),
  }
}

export function createPlayer<P>(
  canvas: HTMLCanvasElement,
  comp: Composition<P>,
  props: P,
  options: PlayerOptions<P> = {},
): Player<P> {
  const platform = memoPlatform(options.platform ?? browserPlatform)
  const ctx = canvas.getContext('2d') as unknown as Canvas2D | null
  if (!ctx) throw new Error('createPlayer: canvas の 2d コンテキストが取れない')

  let curProps = props
  let assets: LoadedAssets | undefined
  let audio: BrowserAudio | undefined
  let ownedAudioCtx: AudioContext | undefined
  const audioOpt = options.audio
  let fps = comp.fps
  let duration = compositionMeta(comp, props).durationInFrames
  let frame = 0
  let loop = options.loop ?? false
  let rate = checkRate(options.playbackRate ?? 1)
  let wantPlay = false // play() が呼ばれている
  let clockOn = false // 時計が動いている
  let startTime = 0
  let startFrame = 0
  let loopCount = 0
  let raf = 0
  let destroyed = false
  let propsToken = 0
  let drawToken = 0
  let preparing = false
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

  const drawNow = (targetFrame: number, targetProps: P, targetAssets: LoadedAssets) => {
    drawFrame(ctx, comp, targetProps, targetFrame, targetAssets)
    emit('frame', targetFrame)
  }

  const draw = (force = true) => {
    if (!assets || destroyed) return
    if (!assets.hasVideo) {
      drawToken++
      drawNow(frame, curProps, assets)
      return
    }
    // 再生中の tick で前のコマの動画準備がまだ終わっていなければ飛ばし、時計どおり進む
    if (!force && preparing) return
    const token = ++drawToken
    const targetFrame = frame
    const targetProps = curProps
    const targetAssets = assets
    preparing = true
    void prepareFrame(comp, targetProps, targetFrame, targetAssets).then(
      () => {
        if (token === drawToken) preparing = false
        if (destroyed || token !== drawToken || assets !== targetAssets) return
        drawNow(targetFrame, targetProps, targetAssets)
      },
      () => {
        if (token === drawToken) preparing = false
      },
    )
  }

  const stopClock = () => {
    clockOn = false
    if (raf) cancelAnimationFrame(raf)
    raf = 0
  }
  const rebase = () => {
    startTime = performance.now()
    startFrame = frame
    loopCount = 0
  }
  const startClock = () => {
    if (clockOn || destroyed) return
    if (!loop && frame >= lastFrame() && duration > 0) frame = 0 // 最後まで行って止まっていたら最初から
    clockOn = true
    rebase()
    if (rate === 1) audio?.start(frame)
    emit('play', frame)
    draw(true)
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
        if (changed) draw(true)
        stopClock()
        audio?.stop()
        wantPlay = false
        emit('ended', frame)
        return
      }
      const cycle = loop && duration > 0 ? Math.floor(target / duration) : 0
      const wrapped = cycle > loopCount
      if (wrapped) loopCount = cycle
      const next = loop ? target % duration : target
      // ループで最後から最初へ戻るとき、音にも合図を出して 2 周目以降のずれを防ぐ
      if (wrapped && rate === 1) audio?.seek(next)
      if (next !== frame) {
        frame = next
        draw(false)
      }
    } catch (e) {
      stopClock()
      audio?.stop()
      wantPlay = false
      throw e
    }
    raf = requestAnimationFrame(tick)
  }

  const loadAudio = async (p: P): Promise<BrowserAudio | undefined> => {
    if (!audioOpt) return undefined
    if (typeof audioOpt === 'function') return audioOpt(comp, p)
    const audioCtx = audioOpt === true ? (ownedAudioCtx ??= new AudioContext()) : audioOpt
    return createBrowserAudio(audioCtx, comp, p)
  }

  const load = async (p: P): Promise<{ assets: LoadedAssets; audio: BrowserAudio | undefined }> => {
    const [a, au] = await Promise.all([loadAssets(comp, p, platform), loadAudio(p)])
    return { assets: a, audio: au }
  }

  const ready = load(props).then(async ({ assets: a, audio: au }) => {
    if (destroyed) {
      au?.stop()
      await a.dispose()
      return
    }
    const initFrame = frame
    if (a.hasVideo) await prepareFrame(comp, curProps, initFrame, a)
    if (destroyed) {
      au?.stop()
      await a.dispose()
      return
    }
    assets = a
    audio = au
    if (frame === initFrame) {
      drawToken++
      drawNow(frame, curProps, a)
    } else {
      draw(true)
    }
    if (wantPlay) startClock()
    else audio?.seek(frame)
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
      const prev = rate
      rate = checkRate(v)
      if (clockOn) {
        rebase()
        if (prev === 1 && rate !== 1) audio?.stop()
        else if (prev !== 1 && rate === 1) audio?.start(frame)
      }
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
        audio?.stop()
        emit('pause', frame)
      }
    },
    seek(f) {
      if (destroyed) return
      frame = clamp(f)
      if (clockOn) rebase()
      audio?.seek(frame)
      draw(true)
      emit('seek', frame)
    },
    async setProps(next) {
      if (destroyed) return
      const token = ++propsToken
      const { assets: a, audio: au } = await load(next)
      if (destroyed || token !== propsToken) {
        au?.stop()
        await a.dispose()
        return
      }
      const nextDuration = compositionMeta(comp, next).durationInFrames
      const nextFrame = Math.min(frame, Math.max(0, nextDuration - 1))
      if (a.hasVideo) await prepareFrame(comp, next, nextFrame, a)
      if (destroyed || token !== propsToken) {
        au?.stop()
        await a.dispose()
        return
      }
      const prevAssets = assets
      const prevAudio = audio
      curProps = next
      assets = a
      audio = au
      duration = nextDuration
      fps = comp.fps
      frame = nextFrame
      applySize(comp.width, comp.height)
      prevAudio?.stop()
      if (prevAssets) void prevAssets.dispose()
      if (clockOn) {
        rebase()
        if (rate === 1) audio?.start(frame)
      } else {
        audio?.seek(frame)
      }
      drawToken++
      preparing = false
      drawNow(frame, curProps, assets)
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
      audio?.stop()
      audio = undefined
      if (ownedAudioCtx) {
        void ownedAudioCtx.close().catch(() => {})
        ownedAudioCtx = undefined
      }
      const prevAssets = assets
      assets = undefined
      if (prevAssets) void prevAssets.dispose()
      for (const s of Object.values(listeners)) s.clear()
    },
  }
}

function checkRate(v: number): number {
  if (!(v > 0) || !Number.isFinite(v)) throw new Error(`playbackRate は正の数 (${v})`)
  return v
}
