// 素材の読み込みを、読み直しのあいだで使い回す入れ物（再生機が持つ）。
// 読み込みは「期間」（scope）ごとに行う。期間が使った素材は数え（参照の数）、どの期間からも使われなくなった画像・動画は捨てる。
// これで、props が替わっても同じ URL の素材は読み直さず、使われなくなった素材は残り続けない。
// 期間を捨てるときは、下の読み込みにも中断の合図を送る（受け取れる Platform だけが止める）。
import type { FontSpec } from './composition.ts'
import type { ImageSource, Platform, VideoSource } from './assets.ts'

type Entry<T> = {
  readonly promise: Promise<T>
  refs: number
  /** 下の読み込みをやめる（この入れ物を誰も使わなくなったとき）。 */
  readonly abort: () => void
  readonly drop: () => Promise<void>
}

const abortError = () => Object.assign(new Error('読み込みを中断した'), { name: 'AbortError' })

/** `signal` が中断したら `p` を待つのをやめる（`p` 自体は止めない）。 */
function withAbort<T>(p: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return p
  if (signal.aborted) return Promise.reject(abortError())
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(abortError())
    signal.addEventListener('abort', onAbort, { once: true })
    p.then(
      (v) => {
        signal.removeEventListener('abort', onAbort)
        resolve(v)
      },
      (e) => {
        signal.removeEventListener('abort', onAbort)
        reject(e)
      },
    )
  })
}

export interface AssetScope {
  /** この期間の読み込み。同じ URL は、入れ物にあるものを使う。 */
  readonly platform: Platform
  /** すでにキャッシュにある素材の参照をこの期間へ引き継ぐ（後ろのコマの素材が、前の期間の解放で捨てられないようにする）。 */
  retain(images: Iterable<string>, videos: Iterable<string>): void
  /** この期間が使った素材を手放す。どこからも使われなくなった画像・動画を捨てる（動画は止める）。2 回目以降は何もしない。 */
  release(): Promise<void>
}

export interface AssetCache {
  scope(): AssetScope
  /** 今、入れ物に覚えている素材の数（試験・確認用）。 */
  readonly size: { images: number; videos: number }
}

/** 動画の実体を、使う側が `dispose` しても止まらない見かけにする（止めるのは入れ物）。 */
function sharedVideo(v: VideoSource): VideoSource {
  return {
    get width() {
      return v.width
    },
    get height() {
      return v.height
    },
    get duration() {
      return v.duration
    },
    get image() {
      return v.image
    },
    seek: (seconds, target) => v.seek(seconds, target),
    ...(v.play ? { play: (seconds: number, rate?: number) => v.play!(seconds, rate) } : {}),
    dispose() {},
  }
}

/** 読めたものを覚える。失敗は覚えない（次は読み直す）。 */
export function createAssetCache(inner: Platform): AssetCache {
  const images = new Map<string, Entry<ImageSource>>()
  const videos = new Map<string, Entry<VideoSource>>()
  // フォントは場面の定義（`comp.fonts`）の数で決まるので数えず、覚え続ける
  const fonts = new Map<string, Promise<void>>()

  const make = <T>(
    map: Map<string, Entry<T>>,
    key: string,
    load: (signal: AbortSignal) => Promise<T>,
    dispose?: (v: T) => void | Promise<void>,
  ): Entry<T> => {
    const controller = new AbortController()
    const promise = load(controller.signal)
    const entry: Entry<T> = {
      promise,
      refs: 0,
      abort: () => controller.abort(),
      drop: async () => {
        if (map.get(key) === entry) map.delete(key)
        if (dispose) {
          const v = await promise.catch(() => undefined)
          if (v !== undefined) await dispose(v)
        }
      },
    }
    map.set(key, entry)
    promise.catch(() => {
      if (map.get(key) === entry) map.delete(key)
    })
    return entry
  }

  return {
    get size() {
      return { images: images.size, videos: videos.size }
    },
    scope() {
      const held = new Set<Entry<unknown>>()
      let released = false

      const hold = <T>(
        map: Map<string, Entry<T>>,
        key: string,
        load: (signal: AbortSignal) => Promise<T>,
        signal?: AbortSignal,
        dispose?: (v: T) => void | Promise<void>,
      ): Promise<T> => {
        const entry = map.get(key) ?? make(map, key, load, dispose)
        if (!held.has(entry as Entry<unknown>)) {
          held.add(entry as Entry<unknown>)
          entry.refs++
        }
        return withAbort(entry.promise, signal)
      }

      const platform: Platform = {
        loadImage(src, signal) {
          if (released) return Promise.reject(new Error('素材の読み込み期間はもう終わっている'))
          return hold(images, src, (s) => inner.loadImage(src, s), signal)
        },
        loadFont(font: FontSpec, signal?: AbortSignal) {
          const key = JSON.stringify([font.family, font.src, font.weight ?? 400, font.style ?? 'normal'])
          let p = fonts.get(key)
          if (!p) {
            p = inner.loadFont(font)
            fonts.set(key, p)
            p.catch(() => fonts.delete(key))
          }
          return withAbort(p, signal)
        },
        ...(inner.loadModel
          ? {
              // 3D はメモリを守るため入れ物に留めず、読み込み側（loadAssets）の窓に任せる
              loadModel: (src: string, signal?: AbortSignal) => {
                if (released) return Promise.reject(new Error('素材の読み込み期間はもう終わっている'))
                return inner.loadModel!(src, signal)
              },
            }
          : {}),
        ...(inner.loadVideo
          ? {
              loadVideo: (src: string, signal?: AbortSignal, independent?: boolean) => {
                if (released) return Promise.reject(new Error('素材の読み込み期間はもう終わっている'))
                if (independent) return inner.loadVideo!(src, signal, true)
                return hold(videos, src, (s) => inner.loadVideo!(src, s), signal, (v) => v.dispose()).then(sharedVideo)
              },
            }
          : {}),
      }

      const retainExisting = <T>(map: Map<string, Entry<T>>, keys: Iterable<string>) => {
        if (released) return
        for (const key of keys) {
          const entry = map.get(key)
          if (entry && !held.has(entry as Entry<unknown>)) {
            held.add(entry as Entry<unknown>)
            entry.refs++
          }
        }
      }

      return {
        platform,
        retain(imageKeys, videoKeys) {
          retainExisting(images, imageKeys)
          retainExisting(videos, videoKeys)
        },
        async release() {
          if (released) return
          released = true
          const drops: Promise<void>[] = []
          for (const entry of held) {
            if (--entry.refs === 0) {
              entry.abort()
              drops.push(entry.drop())
            }
          }
          held.clear()
          await Promise.all(drops)
        },
      }
    },
  }
}