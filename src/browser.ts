// ブラウザーの <canvas> で動かすための部分。Node の側は node.ts。
import type { FontSpec } from './composition.ts'
import type { Platform, ImageSource } from './assets.ts'

/** ブラウザー用の読み込み。画像は `<img>`、フォントは `FontFace`。 */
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
}

export { createBrowserAudio } from './browser-audio.ts'
export type { BrowserAudio, BrowserAudioFailure, BrowserAudioOptions } from './browser-audio.ts'
export { loadAssets } from './assets.ts'
export { drawFrame } from './draw.ts'
