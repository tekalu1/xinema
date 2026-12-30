// ブラウザーの <canvas> に場面を再生する（ブラウザー専用。React を使わない側）。
// 時計は performance.now()。描く時間に引きずられず、遅れたらコマ番号を飛ばす。
// 素材は段階的に読む: 最初のコマに要るものから読み、残りは後ろで読み続ける（全部を待たずに描き始める）。
import type { Composition } from './composition.ts'
import { compositionMeta, secondsToFrames } from './composition.ts'
import type { AssetFailure, Platform } from './assets.ts'
import { createAssetCache } from './asset-cache.ts'
import { audioTracks, sameAudioTracks } from './audio.ts'
import type { AssetScope } from './asset-cache.ts'
import { createBrowserAudio } from './browser-audio.ts'
import type { BrowserAudio, BrowserAudioOptions } from './browser-audio.ts'
import { browserPlatform } from './browser-platform.ts'
import { drawFrame, prepareFrame } from './draw.ts'
import type { Canvas2D } from './draw.ts'
import { loadAssetsProgressively } from './progressive.ts'
import type { AssetProgress, ProgressiveAssets } from './progressive.ts'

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

export type PlayerPreloadOption = {
  /** 同時に読む素材の数。既定は 3。 */
  concurrency?: number
}

export type PlayerOptions<P = any> = {
  /** 最後まで行ったら最初へ戻って続ける。既定は false（止まって `ended`）。 */
  loop?: boolean
  /** 再生の速さ（1 が等倍、正の数）。既定 1。1 以外のときは音は鳴らさない（消音）。 */
  playbackRate?: number
  /** 再生中の描画倍率（0 より大きく 1 以下）。停止時は原寸。 */
  playbackScale?: number
  /** 素材の読み込み方。既定は `browserPlatform`。 */
  platform?: Platform
  /**
   * 音の鳴らし方。既定は鳴らさない（`false`）。
   * `AudioContext.resume()` は呼ぶ側（利用者の操作の中）で行う前提。`playbackRate` が 1 以外のときは消音。
   */
  audio?: PlayerAudioOption<P>
  /** 素材の先読み（同時に読む数）。 */
  preload?: PlayerPreloadOption
  /** 音のバイト列の取り方（`audio` が `true` か `AudioContext` のとき）。既定は `fetch`。呼ぶ側がほかの取得と 1 回にまとめるときに使う。 */
  audioLoad?: BrowserAudioOptions['load']
}

/**
 * - `frame`: 描いたとき。引数は描いたコマ（`setProps` の描き直しでも出る）
 * - `play`・`pause`: 時計が動き出した／止めた。引数は、そのときのコマ。音を待っている間に `pause()` したときも `pause` が出る
 * - `waiting`: `play()` の後、今のコマの音がそろうのを待って時計を止めている。そろうと `play` が出る
 * - `seek`: `seek()` を呼んだ。引数は移った先のコマ
 * - `ended`: ループしない再生が最後まで行った。1 回の到達で 1 回だけ出る（`pause` は出ない）
 */
export type PlayerEvent = 'frame' | 'play' | 'pause' | 'seek' | 'ended' | 'waiting'
export type PlayerListener = (frame: number) => void

export interface Player<P> {
  /** 素材を読み終えて最初のコマを描いたら解決する。読めない素材があっても解決する（`failures` に残る）。 */
  readonly ready: Promise<void>
  /** 今のコマ（0 始まり）。 */
  readonly frame: number
  /** 再生中（`play()` を呼んだ後、`pause()` か最後まで行くまで）。素材の読み込み中に `play()` したときも true。 */
  readonly playing: boolean
  /** `play()` の後、今のコマの音がそろうのを待っていて、時計がまだ動いていない。 */
  readonly waiting: boolean
  /** 全体のコマ数。 */
  readonly duration: number
  readonly failures: readonly AssetFailure[]
  /** 素材の読み込みの進み具合（数えた素材のうち読み終えた数）。3D モデルは必要になったコマで読むので数えない。 */
  readonly progress: AssetProgress
  loop: boolean
  playbackRate: number
  /**
   * 再生を始める。最後まで行って止まっていたら最初から。最初のコマを描くまで（素材の読み込み中）は、描いた後に時計が動く。
   * 音を鳴らす再生機は、今のコマの音がそろうまで時計を動かさない（絵だけが先に進まない）。
   */
  play(): void
  pause(): void
  /** コマへ移る（範囲に丸める）。再生中なら、そこから続ける。素材は移った先を優先して読む。 */
  seek(frame: number): void
  /**
   * props を替える。新しい素材を読み終えたら描き直す（読み込み中は前の絵のまま）。続けて呼ぶと、最後の呼び出しだけが反映される。
   * 位置と再生の状態は、差し替える時点のもの（読み込み中の `seek`・`pause` も効く。新しい尺の外なら最後のコマ）。
   * 音の中身が同じなら、鳴っている音は止めない。
   */
  setProps(props: P): Promise<void>
  /** イベントを聞く。戻り値は解除する関数。 */
  on(event: PlayerEvent, fn: PlayerListener): () => void
  /** 時計を止めてイベントを捨てる。読み込みも止める。canvas はそのまま。 */
  destroy(): void
}

type Session = {
  readonly loader: ProgressiveAssets
  readonly controller: AbortController
  readonly scope: AssetScope
  stopWatching: () => void
  dispose(): Promise<void>
}

export function createPlayer<P>(
  canvas: HTMLCanvasElement,
  comp: Composition<P>,
  props: P,
  options: PlayerOptions<P> = {},
): Player<P> {
  // 同じ素材を `setProps` のたびに読み直さないよう、画像・動画・フォントは入れ物で使い回す（使われなくなった画像・動画は捨てる）
  const playbackScale = options.playbackScale ?? 1
  if (!(playbackScale > 0 && playbackScale <= 1)) throw new Error('playbackScale must be in (0, 1]')
  const cache = createAssetCache(options.platform ?? browserPlatform)
  const ctx = canvas.getContext('2d') as unknown as Canvas2D | null
  if (!ctx) throw new Error('createPlayer: canvas の 2d コンテキストが取れない')

  let curProps = props
  let session: Session | undefined
  let pendingSession: Session | undefined
  let assets: ProgressiveAssets | undefined
  let audio: BrowserAudio | undefined
  let audioController: AbortController | undefined // 今の音の読み込みをやめる合図（音は期間より長く使うことがある）
  let ownedAudioCtx: AudioContext | undefined
  const audioOpt = options.audio
  // デコード済みの音も使い回す（`setProps` のたびに fetch とデコードをやり直さない。使われなくなった音は外す）
  const audioCache = new Map<string, Promise<AudioBuffer>>()
  let fps = comp.fps
  let duration = compositionMeta(comp, props).durationInFrames
  let frame = 0
  let loop = options.loop ?? false
  let rate = checkRate(options.playbackRate ?? 1)
  let wantPlay = false // play() が呼ばれている
  let clockOn = false // 時計が動いている
  let holding = false // 音がそろうのを待っている
  let audioListed = false // 鳴らす音の一覧ができた（どの音を待つか分かる）
  let markAudioListed!: () => void
  const audioList = new Promise<void>((resolve) => (markAudioListed = resolve))
  let startTime = 0
  let startFrame = 0
  let loopCount = 0
  let raf = 0
  let destroyed = false
  let propsToken = 0
  let drawToken = 0
  let preparing = false
  let firstDrawn = false
  let redrawQueued = false
  let resolveFirstDraw!: () => void
  let rejectFirstDraw!: (e: unknown) => void
  const firstDraw = new Promise<void>((resolve, reject) => {
    resolveFirstDraw = resolve
    rejectFirstDraw = reject
  })
  firstDraw.catch(() => {}) // 呼び出し側が見ないときの unhandled rejection を避ける
  const listeners: Record<PlayerEvent, Set<PlayerListener>> = {
    frame: new Set(),
    play: new Set(),
    pause: new Set(),
    seek: new Set(),
    ended: new Set(),
    waiting: new Set(),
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

  const drawOptions = () => clockOn && playbackScale < 1 ? { scale: playbackScale } : undefined
  const drawNow = (targetFrame: number, targetProps: P, targetAssets: ProgressiveAssets) => {
    const options = drawOptions()
    if (playbackScale < 1) {
      const scale = options?.scale ?? 1
      applySize(Math.max(1, Math.round(comp.width * scale)), Math.max(1, Math.round(comp.height * scale)))
    }
    drawFrame(ctx, comp, targetProps, targetFrame, targetAssets, options)
    emit('frame', targetFrame)
    if (!firstDrawn) {
      firstDrawn = true
      resolveFirstDraw()
      if (wantPlay && !clockOn) startClock()
    }
  }

  /** 今のコマを描く。動画などの準備が要るときは、描き終える（か別の描きに譲る）と解決する。`evenOnFailure` は準備に失敗しても描く。 */
  const draw = (force = true, evenOnFailure = false): Promise<void> | undefined => {
    if (!assets || destroyed) return
    if (!assets.needsPrepare) {
      drawToken++
      preparing = false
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
    const drawPrepared = () => {
      if (token === drawToken) preparing = false
      if (destroyed || token !== drawToken || assets !== targetAssets) return
      drawNow(targetFrame, targetProps, targetAssets)
    }
    return prepareFrame(comp, targetProps, targetFrame, targetAssets, drawOptions()).then(drawPrepared, () => {
      if (evenOnFailure) drawPrepared()
      else if (token === drawToken) preparing = false
    })
  }

  // 読めた素材が今のコマに出るものなら、まとめて 1 回だけ描き直す
  const scheduleRedraw = () => {
    if (redrawQueued) return
    redrawQueued = true
    queueMicrotask(() => {
      redrawQueued = false
      if (!destroyed && firstDrawn) draw(true)
    })
  }

  const watch = (s: Session) => {
    s.stopWatching = s.loader.onSettle((kind, src) => {
      if (destroyed || session !== s || !firstDrawn) return
      if ((kind === 'image' || kind === 'video') && !s.loader.usesAt(frame, kind, src)) return
      scheduleRedraw()
    })
  }

  const createSession = (p: P, holdUntil?: Promise<unknown>): Session => {
    const controller = new AbortController()
    const scope = cache.scope()
    const loader = loadAssetsProgressively(comp, p, scope.platform, {
      signal: controller.signal,
      ...(options.preload?.concurrency !== undefined && { concurrency: options.preload.concurrency }),
      frame,
      // 曲を待たせないように、近くに出ない絵と動画は、始めの音がそろってから読む
      ...(holdUntil && { hold: { until: holdUntil, lookahead: Math.round(fps) } }),
      onUsage: (u) => scope.retain(u.images, u.videos),
    })
    let disposed: Promise<void> | undefined
    return {
      loader,
      controller,
      scope,
      stopWatching: () => {},
      dispose: () => (disposed ??= loader.dispose().then(() => scope.release())),
    }
  }

  const drawFirstFrame = async (s: Session) => {
    while (!destroyed && session === s) {
      const target = frame
      s.loader.focus(target)
      await s.loader.whenSettled(target)
      if (destroyed || session !== s) return
      if (frame !== target) continue
      if (s.loader.needsPrepare) await prepareFrame(comp, curProps, target, s.loader)
      if (destroyed || session !== s) return
      if (frame !== target) continue
      drawToken++
      preparing = false
      drawNow(target, curProps, s.loader)
      return
    }
  }

  /** 時計の今の位置（小数のコマ）。描くのが止まっていて `frame` が古くても、遅れて読めた音を合う位置から鳴らす。 */
  const clockFrame = () => {
    if (!clockOn) return frame
    const target = startFrame + ((performance.now() - startTime) / 1000) * rate * fps
    if (loop && duration > 0) return target % duration
    return Math.min(target, lastFrame())
  }

  const loadAudio = async (p: P, signal?: AbortSignal): Promise<BrowserAudio | undefined> => {
    if (!audioOpt) return undefined
    if (typeof audioOpt === 'function') return audioOpt(comp, p)
    const audioCtx = audioOpt === true ? (ownedAudioCtx ??= new AudioContext()) : audioOpt
    return createBrowserAudio(audioCtx, comp, p, {
      cache: audioCache,
      ...(signal && { signal }),
      ...(options.audioLoad && { load: options.audioLoad }),
      frame: clockFrame,
      background: true,
      concurrency: 3,
    })
  }

  let holdImagesUntil!: (until: unknown) => void
  const startAudio = new Promise<unknown>((resolve) => (holdImagesUntil = resolve))
  const initial = createSession(props, audioOpt ? startAudio : undefined)
  session = initial
  assets = initial.loader
  watch(initial)

  // 描く前に props が差し替わっていたら、最初の絵は差し替えた側が描く（その前に ready を解決しない）
  void drawFirstFrame(initial).then(() => {
    if (session === initial) resolveFirstDraw()
  }, rejectFirstDraw)

  // 音の取得は最初のコマを待たずに始める（再生を押してすぐ鳴らせるように）。最初のコマは音を待たずに描く。
  const initialAudio = loadAudio(props, initial.controller.signal)
  holdImagesUntil(initialAudio.then((au) => au?.whenReady?.(frame)))
  // 一覧ができたら（読めなくても）再生機が持つ。先に props が差し替わっていたら、新しい音はそちらが持つ
  void initialAudio
    .catch(() => undefined)
    .then((au) => {
      if (destroyed || session !== initial) {
        au?.stop()
        return
      }
      audio = au
      audioController = initial.controller
      // 等倍でないと時計は音を待たずに動くので、一覧より先に等倍へ戻していたら、ここから鳴らす
      if (!clockOn) audio?.seek(frame)
      else if (rate === 1) audio?.start(clockFrame())
      audioListed = true
      markAudioListed()
    })

  const ready = (async () => {
    await firstDraw
    if (destroyed) return
    await initialAudio.catch(() => undefined)
    if (destroyed || session !== initial) return
    await Promise.all([initial.loader.done, audio?.done])
    if (destroyed || session !== initial) return
    if (!clockOn && wantPlay) startClock()
  })()
  ready.catch(() => {}) // 呼び出し側が見ないときの unhandled rejection を避ける

  const stopClock = () => {
    clockOn = false
    if (raf) cancelAnimationFrame(raf)
    raf = 0
  }
  /** 時計を、位置 `at`（小数のコマでもよい）が今になるように合わせ直す。 */
  const rebase = (at = frame) => {
    startFrame = Math.floor(at)
    startTime = performance.now() - ((at - startFrame) / (rate * fps)) * 1000
    loopCount = 0
  }
  // 待てる（`whenReady` がある）音だけを待つ
  const audioReady = () => !audioOpt || rate !== 1 || (audioListed && (!audio?.whenReady || audio.ready?.(frame) !== false))
  const holdForAudio = () => {
    if (!holding) {
      holding = true
      emit('waiting', frame)
    }
    const at = frame
    void audioList
      .then(() => audio?.whenReady?.(at))
      .then(() => {
        if (wantPlay && !clockOn) startClock()
      })
  }

  function startClock() {
    if (clockOn || destroyed) return
    if (!loop && frame >= lastFrame() && duration > 0) frame = 0 // 最後まで行って止まっていたら最初から
    if (!audioReady()) {
      holdForAudio()
      return
    }
    holding = false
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
        session?.loader.focus(frame)
        if (changed && playbackScale === 1) draw(true)
        stopClock()
        audio?.stop()
        wantPlay = false
        if (playbackScale < 1) draw(true)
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
        session?.loader.focus(frame)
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

  /** 次の props でも同じに鳴るなら、今の音（鳴っている途中ならそのまま鳴らし続ける）。読めなかった音があれば作り直す。 */
  const keptAudio = (next: P): BrowserAudio | undefined => {
    if (!audio || typeof audioOpt === 'function' || audio.failures.length) return undefined
    return sameAudioTracks(audioTracks(comp, curProps), audioTracks(comp, next)) ? audio : undefined
  }

  return {
    ready,
    get frame() {
      return frame
    },
    get playing() {
      return wantPlay
    },
    get waiting() {
      return holding
    },
    get duration() {
      return duration
    },
    get failures() {
      return assets?.failures ?? []
    },
    get progress() {
      return (pendingSession ?? session)?.loader.progress ?? { loaded: 0, total: 0 }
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
      } else if (holding) {
        startClock() // 等倍でなければ鳴らさないので、待たない
      }
    },
    play() {
      if (destroyed || wantPlay) return
      wantPlay = true
      if (firstDrawn) startClock()
    },
    pause() {
      if (!wantPlay) return
      wantPlay = false
      if (holding) {
        holding = false
        emit('pause', frame)
      } else if (clockOn) {
        stopClock()
        audio?.stop()
        if (playbackScale < 1) draw(true)
        emit('pause', frame)
      }
    },
    seek(f) {
      if (destroyed) return
      frame = clamp(f)
      if (clockOn) rebase()
      session?.loader.focus(frame)
      audio?.seek(frame)
      if (firstDrawn) draw(true)
      emit('seek', frame)
      if (holding) startClock() // 移った先の音がそろっていれば、待たずに始める
    },
    async setProps(next) {
      if (destroyed) return
      const token = ++propsToken
      const stale = pendingSession
      pendingSession = undefined
      if (stale) {
        stale.controller.abort()
        void stale.dispose()
      }
      const nextDuration = compositionMeta(comp, next).durationInFrames
      // 待つ間も時計は進み、人は頭出し・一時停止する。位置は覚えず、使うたびに読む
      const position = () => Math.min(Math.round(clockFrame()), Math.max(0, nextDuration - 1))
      const superseded = () => destroyed || token !== propsToken
      // 差し替えた期間も、新しい音が今の位置でそろうまで遠い素材を待たせる（開いた直後の差し替えで外れないように）
      let holdUntil!: (until: unknown) => void
      const s = createSession(next, audioOpt ? new Promise<unknown>((resolve) => (holdUntil = resolve)) : undefined)
      pendingSession = s
      // 読む間に今の位置が素材のまだ無い所へ進んだら、そこもそろえてから替える
      for (;;) {
        const at = position()
        s.loader.focus(at)
        await s.loader.whenSettled(at)
        if (superseded()) {
          await s.dispose()
          return
        }
        if (!s.loader.settled(at) || s.loader.settled(position())) break
      }
      // 先に今のコマの動画・3D を用意しておく（差し替えた直後の描き直しを短くする）
      if (s.loader.needsPrepare) await prepareFrame(comp, next, position(), s.loader, drawOptions()).catch(() => {})
      if (superseded()) {
        await s.dispose()
        return
      }
      const au = await (async () => keptAudio(next) ?? loadAudio(next, s.controller.signal))().catch(() => undefined)
      if (superseded()) {
        if (au !== audio) au?.stop()
        await s.dispose()
        return
      }
      holdUntil?.(au?.whenReady?.(position()))
      // ここから先は待たない。今の位置は、前の尺で読んでから差し替える
      const now = clockFrame()
      const sameAudio = au !== undefined && au === audio
      const sameDuration = nextDuration === duration
      const prev = session
      const prevAudio = audio
      pendingSession = undefined
      session = s
      assets = s.loader
      audio = au
      if (!sameAudio) audioController = s.controller
      curProps = next
      duration = nextDuration
      fps = comp.fps
      // 新しい尺の外にいたら最後のコマ。中なら、時計の小数の位置も保つ
      const at = now < duration ? now : lastFrame()
      frame = clockOn ? Math.min(Math.round(at), lastFrame()) : clamp(frame)
      audioListed = true
      markAudioListed()
      if (playbackScale === 1) applySize(comp.width, comp.height)
      watch(s)
      prev?.stopWatching()
      if (!sameAudio) prevAudio?.stop()
      if (!clockOn) {
        audio?.seek(frame)
      } else if (!sameAudio || !sameDuration) {
        // 音も尺も同じなら、時計にも鳴っている音にも触らない
        rebase(at)
        // 同じ音が同じ位置で鳴り続けられるなら、鳴らし直さない
        if (rate === 1 && (!sameAudio || at !== now)) audio?.start(at)
      }
      // 動画は、用意したコマから時計が先へ進んでいることがある。今のコマを合わせてから描く（それまで前の絵のまま）
      const drawn = draw(true, true)
      if (holding) holdForAudio() // 差し替わった音がそろうのを待ち直す
      // 前の期間を手放し終えてから返す（次の setProps が同じ素材を読み直さずに済むように）
      if (prev) await prev.dispose()
      await drawn?.catch((e: unknown) => {
        rejectFirstDraw(e)
        throw e
      })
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
      resolveFirstDraw() // 描く前にやめても ready は解決する
      stopClock()
      audio?.stop()
      audio = undefined
      audioController?.abort()
      audioCache.clear()
      if (ownedAudioCtx) {
        void ownedAudioCtx.close().catch(() => {})
        ownedAudioCtx = undefined
      }
      const current = session
      session = undefined
      assets = undefined
      const pending = pendingSession
      pendingSession = undefined
      if (current) {
        current.controller.abort()
        void current.dispose()
      }
      if (pending && pending !== current) {
        pending.controller.abort()
        void pending.dispose()
      }
      for (const s of Object.values(listeners)) s.clear()
    },
  }
}

function checkRate(v: number): number {
  if (!(v > 0) || !Number.isFinite(v)) throw new Error(`playbackRate は正の数 (${v})`)
  return v
}
