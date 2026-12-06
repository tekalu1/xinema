// 素材（画像・フォント）の読み込み。読み込み方は動く場所（ブラウザー・Node）の Platform が受け持つ。
import type { Composition, FontSpec } from './composition.ts'
import { collectImageSources, compositionMeta, resolveFrame } from './composition.ts'

/** 画像の実体。ブラウザーでは HTMLImageElement など、Node では @napi-rs/canvas の Image。 */
export type ImageSource = { readonly width: number; readonly height: number }

/** 動く場所ごとの読み込み。 */
export interface Platform {
  loadImage(src: string): Promise<ImageSource>
  loadFont(font: FontSpec): Promise<void>
}

export interface AssetStore {
  /** 読み込めた画像。失敗したものは undefined（描くときに代わりの表示になる）。 */
  image(src: string): ImageSource | undefined
}

export type AssetFailure = { kind: 'image' | 'font'; src: string; error: unknown }

export type LoadedAssets = AssetStore & {
  readonly failures: readonly AssetFailure[]
}

/**
 * 場面が使う画像とフォントを全部読む。全コマの木を作って使う画像を集めるので、
 * 描き始める前に 1 回だけ呼ぶ。失敗しても止まらず、`failures` に残して代わりの表示で描く。
 */
export async function loadAssets<P>(comp: Composition<P>, props: P, platform: Platform): Promise<LoadedAssets> {
  const { durationInFrames } = compositionMeta(comp, props)
  const sources = new Set<string>()
  for (let f = 0; f < durationInFrames; f++) collectImageSources(resolveFrame(comp, props, f), sources)

  const failures: AssetFailure[] = []
  const images = new Map<string, ImageSource>()
  await Promise.all([
    ...(comp.fonts ?? []).map(async (font) => {
      try {
        await platform.loadFont(font)
      } catch (error) {
        failures.push({ kind: 'font', src: font.src, error })
      }
    }),
    ...[...sources].map(async (src) => {
      try {
        images.set(src, await platform.loadImage(src))
      } catch (error) {
        failures.push({ kind: 'image', src, error })
      }
    }),
  ])
  return { image: (src) => images.get(src), failures }
}
