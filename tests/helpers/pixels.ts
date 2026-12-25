import { createCanvas, loadImage, type Canvas } from '@napi-rs/canvas'
import type { Composition } from '../../src/index.ts'
import { compositionMeta, drawFrame } from '../../src/index.ts'
import type { AssetStore, Canvas2D } from '../../src/index.ts'

export const noAssets: AssetStore = { image: () => undefined, video: () => undefined }

// Reference renderer: offscreen layers without raw pixels always use the full filter surface.
export function useFullBlur(canvas: Canvas) {
  const Layer = canvas.constructor as new (w: number, h: number) => typeof canvas
  canvas.constructor = class extends Layer {}
  Object.defineProperty(canvas.constructor.prototype, 'data', { value: undefined })
}

export type Shot = {
  width: number
  height: number
  /** RGBA の画素（行ごとに並ぶ）。 */
  data: Uint8ClampedArray
  px(x: number, y: number): [number, number, number, number]
}

/** Node（Skia）でコマを描いて画素を返す。 */
export function shoot<P>(comp: Composition<P>, props: P, frame: number, assets: AssetStore = noAssets): Shot {
  const { width, height } = compositionMeta(comp, props)
  const canvas = createCanvas(width, height)
  const ctx = canvas.getContext('2d') as unknown as Canvas2D
  drawFrame(ctx, comp, props, frame, assets)
  const data = new Uint8ClampedArray(canvas.data())
  return {
    width,
    height,
    data,
    px: (x, y) => {
      const i = (y * width + x) * 4
      return [data[i] as number, data[i + 1] as number, data[i + 2] as number, data[i + 3] as number]
    },
  }
}

/** PNG の画素を Shot にする（ブラウザーが書き出した画像との比較用）。 */
export async function shotFromPng(png: Buffer): Promise<Shot> {
  const img = await loadImage(png)
  const canvas = createCanvas(img.width, img.height)
  const ctx = canvas.getContext('2d')
  ctx.drawImage(img, 0, 0)
  const { width, height } = img
  const data = new Uint8ClampedArray(ctx.getImageData(0, 0, width, height).data)
  return {
    width,
    height,
    data,
    px: (x, y) => {
      const i = (y * width + x) * 4
      return [data[i] as number, data[i + 1] as number, data[i + 2] as number, data[i + 3] as number]
    },
  }
}

/** 条件に合う画素の数と、囲む枠。 */
export function scan(shot: Shot, pred: (r: number, g: number, b: number) => boolean) {
  let count = 0
  let x0 = Infinity
  let y0 = Infinity
  let x1 = -1
  let y1 = -1
  let sy = 0
  for (let y = 0; y < shot.height; y++) {
    for (let x = 0; x < shot.width; x++) {
      const i = (y * shot.width + x) * 4
      if (pred(shot.data[i] as number, shot.data[i + 1] as number, shot.data[i + 2] as number)) {
        count++
        sy += y
        if (x < x0) x0 = x
        if (x > x1) x1 = x
        if (y < y0) y0 = y
        if (y > y1) y1 = y
      }
    }
  }
  return { count, x0, y0, x1, y1, width: x1 - x0 + 1, height: y1 - y0 + 1, cy: count ? sy / count : 0 }
}

/** 輝度のブロック SSIM（8×8 の窓を 4 画素ずつずらして平均）。1 が同一。 */
export function ssim(a: Shot, b: Shot): number {
  if (a.width !== b.width || a.height !== b.height) throw new Error('大きさが違う')
  const { width: w, height: h } = a
  const lum = (s: Shot) => {
    const out = new Float64Array(w * h)
    for (let i = 0; i < w * h; i++) {
      out[i] = 0.299 * (s.data[i * 4] as number) + 0.587 * (s.data[i * 4 + 1] as number) + 0.114 * (s.data[i * 4 + 2] as number)
    }
    return out
  }
  const la = lum(a)
  const lb = lum(b)
  const C1 = (0.01 * 255) ** 2
  const C2 = (0.03 * 255) ** 2
  const win = 8
  const step = 4
  let total = 0
  let n = 0
  for (let y = 0; y + win <= h; y += step) {
    for (let x = 0; x + win <= w; x += step) {
      let ma = 0
      let mb = 0
      for (let j = 0; j < win; j++) {
        for (let i = 0; i < win; i++) {
          const k = (y + j) * w + x + i
          ma += la[k] as number
          mb += lb[k] as number
        }
      }
      ma /= win * win
      mb /= win * win
      let va = 0
      let vb = 0
      let cov = 0
      for (let j = 0; j < win; j++) {
        for (let i = 0; i < win; i++) {
          const k = (y + j) * w + x + i
          const da = (la[k] as number) - ma
          const db = (lb[k] as number) - mb
          va += da * da
          vb += db * db
          cov += da * db
        }
      }
      const m = win * win - 1
      va /= m
      vb /= m
      cov /= m
      total += ((2 * ma * mb + C1) * (2 * cov + C2)) / ((ma * ma + mb * mb + C1) * (va + vb + C2))
      n++
    }
  }
  return total / n
}

/** 試験の背景に使う決まった絵（540×960 の縦長の PNG）。 */
export function bgPng(): Buffer {
  const c = createCanvas(540, 960)
  const ctx = c.getContext('2d')
  const g = ctx.createLinearGradient(0, 0, 540, 960)
  g.addColorStop(0, '#1f6feb')
  g.addColorStop(0.5, '#d946ef')
  g.addColorStop(1, '#f59e0b')
  ctx.fillStyle = g
  ctx.fillRect(0, 0, 540, 960)
  ctx.fillStyle = 'rgba(255,255,255,0.35)'
  for (let i = 0; i < 6; i++) ctx.fillRect(40 + i * 80, 100 + i * 120, 120, 120)
  return c.toBuffer('image/png')
}
