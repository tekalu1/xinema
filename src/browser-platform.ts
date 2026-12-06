// ブラウザー用の素材の読み込み。player.ts と browser.ts の両方が使う（循環を避けるため別のファイル）。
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
