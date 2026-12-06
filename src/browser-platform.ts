// ブラウザー用の素材の読み込み。player.ts と browser.ts の両方が使う（循環を避けるため別のファイル）。
import type { FontSpec } from './composition.ts'
import type { Platform, ImageSource, VideoSource } from './assets.ts'

/** seeked のあとに rVFC（絵が出た合図）を待つ上限（ミリ秒）。 */
const RVFC_WAIT_MS = 100

/** `<video>` に包んだ VideoSource。`seek` でコマを合わせ、`play` で再生に任せる（再生機用）。 */
class BrowserVideoSource implements VideoSource {
  readonly width: number
  readonly height: number
  readonly duration?: number
  private readonly el: HTMLVideoElement
  /** `play` で再生に任せている間は true（小さなずれの `seek` は合わせ直さない）。 */
  private following = false
  private tail: Promise<void> = Promise.resolve()

  private constructor(el: HTMLVideoElement) {
    this.el = el
    this.width = el.videoWidth
    this.height = el.videoHeight
    this.duration = Number.isFinite(el.duration) ? el.duration : undefined
  }

  static async open(src: string): Promise<BrowserVideoSource> {
    const el = document.createElement('video')
    el.muted = true
    el.preload = 'auto'
    el.crossOrigin = 'anonymous'
    el.src = src
    // 文書に繋がないと seek で絵が更新されない環境がある
    el.style.display = 'none'
    ;(document.body ?? document.documentElement).appendChild(el)
    try {
      await new Promise<void>((ok, fail) => {
        el.addEventListener('loadedmetadata', () => ok(), { once: true })
        el.addEventListener('error', () => fail(new Error(`動画を読めない: ${src}`)), { once: true })
      })
    } catch (e) {
      el.remove()
      throw e
    }
    return new BrowserVideoSource(el)
  }

  /** 直前に合わせた絵（`<video>` そのもの。`drawImage` に渡せる）。 */
  get image(): unknown {
    return this.el.readyState >= 2 ? this.el : undefined
  }

  seek(seconds: number): Promise<void> {
    const job = this.tail.then(() => this.seekNow(seconds))
    this.tail = job.catch(() => {})
    return job
  }

  /** その時刻の絵をピッタリ合わせる。再生に任せている間でずれが小さければ触らない。 */
  private async seekNow(seconds: number): Promise<void> {
    const el = this.el
    if (this.following && !el.paused && Math.abs(el.currentTime - seconds) < 0.25) return
    this.following = false
    if (!el.paused) el.pause()
    if (Math.abs(el.currentTime - seconds) < 1 / 60 && el.readyState >= 2) return
    el.currentTime = seconds
    await new Promise<void>((ok) => {
      let done = false
      const fin = () => {
        if (!done) {
          done = true
          ok()
        }
      }
      const rvfc = (el as HTMLVideoElement & { requestVideoFrameCallback?: (cb: () => void) => number })
        .requestVideoFrameCallback
      // seeked（時刻が合わさった）のあと、あれば rVFC（絵がそろった）を 1 回待つ。
      // rVFC は `<video>` が画面に出されないと来ないことがあり（非表示・隠れた窓）、
      // 待ち続けると保険の 4 秒まで再生が止まる。seeked の時点で絵はそろっているので、短く打ち切る。
      el.addEventListener(
        'seeked',
        () => {
          if (!rvfc) return fin()
          rvfc.call(el, fin)
          setTimeout(fin, RVFC_WAIT_MS)
        },
        { once: true },
      )
      // コールバックが来ないときの保険
      setTimeout(fin, 4000)
    })
  }

  /** 動画の再生に任せる（コマごとに seek しない）。 */
  async play(seconds: number, rate = 1): Promise<void> {
    const el = this.el
    if (Math.abs(el.currentTime - seconds) > 0.25 || el.paused) {
      this.following = false
      await this.seekNow(seconds)
    }
    el.playbackRate = rate
    this.following = true
    if (el.paused) await el.play().catch(() => {})
  }

  dispose(): void {
    const el = this.el
    this.following = false
    el.pause()
    el.removeAttribute('src')
    el.load()
    el.remove()
  }
}

/** ブラウザー用の読み込み。画像は `<img>`、フォントは `FontFace`、動画は `<video>`。 */
export const browserPlatform: Platform = {
  async loadImage(src): Promise<ImageSource> {
    const img = new Image()
    img.crossOrigin = 'anonymous'
    img.src = src
    await img.decode()
    return img
  },
  async loadFont(font: FontSpec) {
    const face = new FontFace(font.family, `url(${JSON.stringify(font.src)})`, {
      weight: String(font.weight ?? 400),
      style: font.style ?? 'normal',
    })
    await face.load()
    document.fonts.add(face)
  },
  async loadVideo(src): Promise<VideoSource> {
    return BrowserVideoSource.open(src)
  },
}
