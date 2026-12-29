// React の入口（`xinema/react`）。核と `xinema` の入口には React を入れない。`react` は optional の peerDependency。
// 操作部品（再生ボタンなど）は付けない。操作は `ref` の再生機から呼ぶ。
import { forwardRef, useImperativeHandle, useLayoutEffect, useRef } from 'react'
import type { CSSProperties, ForwardedRef, ReactElement, Ref } from 'react'
import type { Composition } from './composition.ts'
import type { AssetFailure, Platform } from './assets.ts'
import { createPlayer } from './player.ts'
import type { AssetProgress } from './progressive.ts'
import type { Player, PlayerAudioOption, PlayerOptions, PlayerPreloadOption } from './player.ts'

export type PreviewProps<P> = {
  comp: Composition<P>
  props: P
  loop?: boolean
  /** 再生の速さ（1 が等倍、正の数）。既定 1。1 以外のときは音は鳴らさない（消音）。 */
  playbackRate?: number
  /** 再生中だけ描画倍率を下げる。表示寸法は CSS で指定する。 */
  playbackScale?: number
  /** 素材を読み終えたら再生を始める。 */
  autoPlay?: boolean
  platform?: Platform
  /**
   * 音の鳴らし方。既定は鳴らさない（`false`）。
   * `AudioContext` を渡すとそれで鳴らし、`true` で内部作成する。
   * ブラウザーの自動再生の規則で `AudioContext` が止まっているときは、呼ぶ側（利用者の操作の中）で `ctx.resume()` を行う前提。
   * `playbackRate` が `1` 以外のときは音を鳴らさない（消音）。
   */
  audio?: PlayerAudioOption<P>
  /** 素材の先読み（同時に読む数）。 */
  preload?: PlayerPreloadOption
  /** 音のバイト列の取り方。`Player` の `audioLoad` と同じ。再生機を作るときの値を使う。 */
  audioLoad?: PlayerOptions<P>['audioLoad']
  className?: string
  /** canvas の大きさは場面の大きさ（画素）。見た目の大きさは CSS で決める。 */
  style?: CSSProperties
}

/** `ref` から呼べる操作。`Player` と同じ名前で、player が作られる前に呼んでも安全。 */
export type PreviewHandle<P> = {
  /** 今の再生機（canvas が付く前と外した後は null）。 */
  readonly player: Player<P> | null
  readonly ready: Promise<void>
  readonly frame: number
  readonly playing: boolean
  /** 音がそろうのを待って、時計を止めている。 */
  readonly waiting: boolean
  readonly duration: number
  /** 素材の読み込みの進み具合。 */
  readonly progress: AssetProgress
  /** 読み込みに失敗した素材。 */
  readonly failures: readonly AssetFailure[]
  play(): void
  pause(): void
  seek(frame: number): void
  on: Player<P>['on']
}

type Deferred = { promise: Promise<void>; resolve: () => void; reject: (e: unknown) => void }
const defer = (): Deferred => {
  let resolve!: () => void
  let reject!: (e: unknown) => void
  const promise = new Promise<void>((a, b) => {
    resolve = a
    reject = b
  })
  promise.catch(() => {})
  return { promise, resolve, reject }
}

function PreviewInner<P>(p: PreviewProps<P>, ref: ForwardedRef<PreviewHandle<P>>) {
  const canvasRef = useRef<HTMLCanvasElement>(null)
  const playerRef = useRef<Player<P> | null>(null)
  const latest = useRef(p)
  latest.current = p
  const readyRef = useRef<Deferred>(defer())
  // 購読は player を作り直しても残す（外す関数を覚えておいて付け替える）
  const subs = useRef<{ event: Parameters<Player<P>['on']>[0]; fn: Parameters<Player<P>['on']>[1]; off?: () => void }[]>([])

  useImperativeHandle(
    ref,
    (): PreviewHandle<P> => ({
      get player() {
        return playerRef.current
      },
      get ready() {
        return readyRef.current.promise
      },
      get frame() {
        return playerRef.current?.frame ?? 0
      },
      get playing() {
        return playerRef.current?.playing ?? false
      },
      get waiting() {
        return playerRef.current?.waiting ?? false
      },
      get duration() {
        return playerRef.current?.duration ?? 0
      },
      get progress() {
        return playerRef.current?.progress ?? { loaded: 0, total: 0 }
      },
      get failures() {
        return playerRef.current?.failures ?? []
      },
      play: () => playerRef.current?.play(),
      pause: () => playerRef.current?.pause(),
      seek: (f) => playerRef.current?.seek(f),
      on(event, fn) {
        const sub: (typeof subs.current)[number] = { event, fn, off: playerRef.current?.on(event, fn) }
        subs.current.push(sub)
        return () => {
          sub.off?.()
          subs.current = subs.current.filter((s) => s !== sub)
        }
      },
    }),
    [],
  )

  // comp・platform・audio が替わったら作り直す。props・loop・playbackRate は作り直さずに替える。
  useLayoutEffect(() => {
    const canvas = canvasRef.current
    if (!canvas) return
    const cur = latest.current
    const player = createPlayer(canvas, p.comp, cur.props, {
      ...(cur.loop !== undefined && { loop: cur.loop }),
      ...(cur.playbackRate !== undefined && { playbackRate: cur.playbackRate }),
      ...(p.platform && { platform: p.platform }),
      ...(p.audio !== undefined && { audio: p.audio }),
      ...(p.preload && { preload: p.preload }),
      ...(cur.audioLoad && { audioLoad: cur.audioLoad }),
      ...(p.playbackScale !== undefined && { playbackScale: p.playbackScale }),
    })
    playerRef.current = player
    for (const s of subs.current) s.off = player.on(s.event, s.fn)
    const d = readyRef.current
    player.ready.then(d.resolve, d.reject)
    if (cur.autoPlay) player.play()
    return () => {
      player.destroy()
      playerRef.current = null
      readyRef.current = defer()
      for (const s of subs.current) delete s.off
    }
  }, [p.comp, p.platform, p.audio, p.playbackScale])

  const first = useRef(true)
  useLayoutEffect(() => {
    if (first.current) {
      first.current = false
      return
    }
    void playerRef.current?.setProps(p.props)
  }, [p.props])

  useLayoutEffect(() => {
    const player = playerRef.current
    if (player && p.loop !== undefined) player.loop = p.loop
  }, [p.loop])
  useLayoutEffect(() => {
    const player = playerRef.current
    if (player && p.playbackRate !== undefined) player.playbackRate = p.playbackRate
  }, [p.playbackRate])

  return <canvas ref={canvasRef} className={p.className} style={p.style} />
}

/**
 * 場面を canvas で再生する。`ref` で `play()`・`pause()`・`seek()` などを呼べる。
 * `comp` は作り直さないこと（`useMemo` か モジュールの定数に置く。替わると再生機を作り直す）。
 */
export const Preview = forwardRef(PreviewInner) as <P>(
  props: PreviewProps<P> & { ref?: Ref<PreviewHandle<P>> },
) => ReactElement

export { createPlayer } from './player.ts'
export type { Player, PlayerAudioOption, PlayerEvent, PlayerListener, PlayerOptions } from './player.ts'
