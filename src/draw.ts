// 描く。Canvas2D の API だけを使うので、ブラウザーの <canvas> でも Node の Skia（@napi-rs/canvas）でも同じコードが動く。
import type { Composition } from './composition.ts'
import { compositionMeta, resolveFrame } from './composition.ts'
import type { DrawNode, EffectNode, GroupView, ImageNode, LinearGradient, ModelNode, Paint, PathNode, RadialGradient, RectNode, TextNode, VideoNode, Common } from './nodes.ts'
import { pathBounds, pathPieces } from './path-length.ts'
import type { AssetStore } from './assets.ts'
import { modelTimeAt, videoTimeAt } from './assets.ts'

/** 描くのに使う Canvas2D の部分（DOM の CanvasRenderingContext2D と Skia のどちらも満たす）。 */
export interface Canvas2D {
  save(): void
  restore(): void
  translate(x: number, y: number): void
  scale(x: number, y: number): void
  rotate(radians: number): void
  beginPath(): void
  moveTo(x: number, y: number): void
  lineTo(x: number, y: number): void
  arcTo(x1: number, y1: number, x2: number, y2: number, radius: number): void
  closePath(): void
  rect(x: number, y: number, w: number, h: number): void
  clip(): void
  fill(path?: never): void
  stroke(path?: never): void
  fillRect(x: number, y: number, w: number, h: number): void
  fillText(text: string, x: number, y: number): void
  strokeText(text: string, x: number, y: number): void
  measureText(text: string): { width: number }
  drawImage(image: never, dx: number, dy: number, dw: number, dh: number): void
  createLinearGradient(x0: number, y0: number, x1: number, y1: number): { addColorStop(offset: number, color: string): void }
  createRadialGradient(x0: number, y0: number, r0: number, x1: number, y1: number, r1: number): { addColorStop(offset: number, color: string): void }
  setLineDash(segments: number[]): void
  lineDashOffset: number
  globalAlpha: number
  fillStyle: unknown
  strokeStyle: unknown
  lineWidth: number
  lineJoin: 'round' | 'bevel' | 'miter'
  font: string
  textAlign: 'left' | 'right' | 'center' | 'start' | 'end'
  textBaseline: 'alphabetic' | 'top' | 'hanging' | 'middle' | 'ideographic' | 'bottom'
  shadowColor: string
  shadowBlur: number
  shadowOffsetX: number
  shadowOffsetY: number
}

type Box = { x: number; y: number; w: number; h: number }

/** `cover`・`contain`・`fill` で、素材を枠のどこにどの大きさで置くか。既定は枠の中心で、`focus` で寄せる。 */
export function fitRect(
  fit: 'cover' | 'contain' | 'fill',
  srcW: number,
  srcH: number,
  box: Box,
  focus: readonly [number, number] = [0.5, 0.5],
): Box {
  if (fit === 'fill') return { ...box }
  const k = fit === 'cover' ? Math.max(box.w / srcW, box.h / srcH) : Math.min(box.w / srcW, box.h / srcH)
  const w = srcW * k
  const h = srcH * k
  // 中央に置いてから寄せる（中央のときは足す値が 0 で、位置の計算は丸めまで変わらない）。
  const x = box.x + (box.w - w) / 2 + (box.w - w) * (focus[0] - 0.5)
  const y = box.y + (box.h - h) / 2 + (box.h - h) * (focus[1] - 0.5)
  return { x, y, w, h }
}

/** CSS の linear-gradient と同じ向きで、枠いっぱいの線を決める。 */
export function gradientLine(angleDeg: number, box: Box): [number, number, number, number] {
  const a = (angleDeg * Math.PI) / 180
  const dx = Math.sin(a)
  const dy = -Math.cos(a)
  const half = (Math.abs(box.w * dx) + Math.abs(box.h * dy)) / 2
  const cx = box.x + box.w / 2
  const cy = box.y + box.h / 2
  return [cx - dx * half, cy - dy * half, cx + dx * half, cy + dy * half]
}

function paintOf(ctx: Canvas2D, paint: Paint, box: Box): unknown {
  if (typeof paint === 'string') return paint
  return paint.type === 'radial' ? radialOf(ctx, paint, box) : gradientOf(ctx, paint, box)
}

function gradientOf(ctx: Canvas2D, g: LinearGradient, box: Box) {
  const [x0, y0, x1, y1] = gradientLine(g.angle, box)
  const grad = ctx.createLinearGradient(x0, y0, x1, y1)
  for (const [offset, color] of g.stops) grad.addColorStop(offset, color)
  return grad
}

/** 放射のグラデーションの円（中心と、内側・外側の半径）。半径は枠の半対角線を 1 とする。 */
function radialCircle(g: RadialGradient, box: Box): { cx: number; cy: number; r0: number; r1: number } {
  const [fx, fy] = g.center ?? [0.5, 0.5]
  const unit = Math.hypot(box.w, box.h) / 2
  return { cx: box.x + box.w * fx, cy: box.y + box.h * fy, r0: Math.max(0, g.inner ?? 0) * unit, r1: Math.max(0, g.radius ?? 1) * unit }
}

function radialOf(ctx: Canvas2D, g: RadialGradient, box: Box) {
  const { cx, cy, r0, r1 } = radialCircle(g, box)
  const grad = ctx.createRadialGradient(cx, cy, r0, cx, cy, r1)
  for (const [offset, color] of g.stops) grad.addColorStop(offset, color)
  return grad
}

function roundedRectPath(ctx: Canvas2D, x: number, y: number, w: number, h: number, r: number) {
  const k = Math.max(0, Math.min(r, w / 2, h / 2))
  ctx.beginPath()
  if (k === 0) {
    ctx.rect(x, y, w, h)
    return
  }
  ctx.moveTo(x + k, y)
  ctx.arcTo(x + w, y, x + w, y + h, k)
  ctx.arcTo(x + w, y + h, x, y + h, k)
  ctx.arcTo(x, y + h, x, y, k)
  ctx.arcTo(x, y, x + w, y, k)
  ctx.closePath()
}

/** 共通の指定（移動・回転・拡大・透明度）を掛ける。呼び出し側が save / restore する。 */
function applyCommon(ctx: Canvas2D, c: Common, box: Box, anchor?: [number, number]) {
  if (c.translate) ctx.translate(c.translate[0], c.translate[1])
  const [fx, fy] = c.origin ?? [0.5, 0.5]
  const ox = anchor ? anchor[0] : box.x + box.w * fx
  const oy = anchor ? anchor[1] : box.y + box.h * fy
  const [sx, sy] = c.scale === undefined ? [1, 1] : typeof c.scale === 'number' ? [c.scale, c.scale] : c.scale
  const rotate = c.rotate ?? 0
  if (sx !== 1 || sy !== 1 || rotate !== 0) {
    ctx.translate(ox, oy)
    if (rotate !== 0) ctx.rotate((rotate * Math.PI) / 180)
    if (sx !== 1 || sy !== 1) ctx.scale(sx, sy)
    ctx.translate(-ox, -oy)
  }
  if (c.opacity !== undefined) ctx.globalAlpha *= c.opacity
}

type Env = {
  width: number
  height: number
  fps: number
  frame: number
  modelSlot: number
  videoTimes?: Map<string, number[]>
  assets: AssetStore
  /** 出力画布に対する倍率。1 が本来の大きさ。 */
  scale: number
  /** 出力画布の大きさ（px）。オフスクリーンと効果はこの大きさで処理する。 */
  pixelWidth: number
  pixelHeight: number
}

/** `drawFrame` / `prepareFrame` の縮小描画。`scale` は出力画布の倍率（既定 1）。 */
export type FrameDrawOptions = {
  readonly scale?: number
}

function frameScale(options: FrameDrawOptions | undefined): number {
  const scale = options?.scale ?? 1
  if (!Number.isFinite(scale) || scale <= 0) throw new Error(`drawFrame: scale は正の数 (${scale})`)
  return scale
}

function makeEnv<P>(comp: Composition<P>, props: P, frame: number, assets: AssetStore, scale: number): Env {
  const { width, height, fps } = compositionMeta(comp, props)
  return {
    width,
    height,
    fps,
    frame,
    modelSlot: 0,
    assets,
    scale,
    pixelWidth: Math.max(1, Math.round(width * scale)),
    pixelHeight: Math.max(1, Math.round(height * scale)),
  }
}

/** 縮小したオフスクリーンに、論理座標の場面を写す。 */
function drawScaled(ctx: Canvas2D, env: Env, x: number, y: number, draw: () => void): void {
  if (!x && !y && env.scale === 1) {
    draw()
    return
  }
  ctx.save()
  if (x || y) ctx.translate(x, y)
  ctx.scale(env.scale, env.scale)
  draw()
  ctx.restore()
}

function boxOf(n: { x?: number | undefined; y?: number | undefined; width?: number | undefined; height?: number | undefined }, env: Env): Box {
  return { x: n.x ?? 0, y: n.y ?? 0, w: n.width ?? env.width, h: n.height ?? env.height }
}

// Reuse transparent layers per destination, including nested groups.
// Slot 0: content / effect opacity buffer, 1: mask stencil, 2: effect src copy, 3: chroma channel / grain mask, 4: 1/4 bloom,
// 5: downscaled effect blur, 6: its 1/2 step on the way to 1/4, 7: the picture of a group `view`,
// 8: a picture with its edges continued outward.
const layers = new WeakMap<Canvas2D, (CanvasRenderingContext2D | undefined)[]>()
const clamp01 = (v: number) => Math.max(0, Math.min(1, v))

function createOffscreen(ctx: Canvas2D, width: number, height: number, willReadFrequently = false): CanvasRenderingContext2D {
  const source = (ctx as unknown as CanvasRenderingContext2D).canvas
  const canvas = source.ownerDocument
    ? source.ownerDocument.createElement('canvas')
    : new (source.constructor as new (w: number, h: number) => HTMLCanvasElement)(width, height)
  if (source.ownerDocument) {
    canvas.width = width
    canvas.height = height
  }
  return (willReadFrequently ? canvas.getContext('2d', { willReadFrequently: true }) : canvas.getContext('2d'))!
}

// Cropped layers change size from node to node, and creating a canvas is slow in the browser. A
// replaced canvas waits here for the next request of its size, whatever its destination. The limits
// are for all destinations together, so nesting does not multiply them.
const MAX_SPARE_LAYERS = 32
const MAX_SPARE_PIXELS = 2 ** 22
const spareLayers: CanvasRenderingContext2D[] = []
let sparePixels = 0

// Only a canvas of the kind `createOffscreen` would make for this destination is taken.
function takeSpare(ctx: Canvas2D, width: number, height: number) {
  const source = (ctx as unknown as CanvasRenderingContext2D).canvas
  const i = spareLayers.findIndex(({ canvas }) => canvas.width === width && canvas.height === height &&
    canvas.ownerDocument === source.ownerDocument && (!!source.ownerDocument || canvas.constructor === source.constructor))
  if (i < 0) return
  sparePixels -= width * height
  return spareLayers.splice(i, 1)[0]
}

function keepSpare(layer: CanvasRenderingContext2D) {
  layers.delete(layer as unknown as Canvas2D) // Its own nested layers would not count against the limits.
  spareLayers.push(layer)
  sparePixels += layer.canvas.width * layer.canvas.height
  while (spareLayers.length > MAX_SPARE_LAYERS || sparePixels > MAX_SPARE_PIXELS) {
    const { canvas } = spareLayers.shift()!
    sparePixels -= canvas.width * canvas.height
  }
}

function layerFor(ctx: Canvas2D, width: number, height: number, slot = 0) {
  const slots = layers.get(ctx) ?? []
  layers.set(ctx, slots)
  let layer = slots[slot]
  if (!layer || layer.canvas.width !== width || layer.canvas.height !== height) {
    const spare = takeSpare(ctx, width, height)
    if (layer) keepSpare(layer)
    if (!spare) return (slots[slot] = createOffscreen(ctx, width, height))
    slots[slot] = layer = spare
  }
  layer.globalCompositeOperation = 'source-over'
  layer.globalAlpha = 1
  layer.filter = 'none'
  layer.clearRect(0, 0, width, height)
  return layer
}

type Sides = { left: number; top: number; right: number; bottom: number }

/**
 * A layer ends at the frame, but the picture does not: a filter that reads past the edge would mix in
 * transparency, and whatever is behind shows as a line along the frame. Continue the edge pixels outward.
 */
function extendEdges(ctx: Canvas2D, picture: HTMLCanvasElement, { left, top, right, bottom }: Sides) {
  const { width: w, height: h } = picture
  const width = w + left + right, height = h + top + bottom
  // As with layerPadding, avoid unbounded allocations for extreme transforms or radii.
  if (!(width <= 8192 && height <= 8192 && width * height <= 2 ** 24)) return
  const out = layerFor(ctx, width, height, 8)
  const parts = (size: number, before: number, after: number) =>
    [[0, 1, 0, before], [0, size, before, size], [size - 1, 1, before + size, after]] as const
  out.imageSmoothingEnabled = false
  for (const [sy, sh, y, dh] of parts(h, top, bottom)) {
    for (const [sx, sw, x, dw] of parts(w, left, right)) {
      if (dw > 0 && dh > 0) out.drawImage(picture, sx, sy, sw, sh, x, y, dw, dh)
    }
  }
  out.imageSmoothingEnabled = true
  return out.canvas
}

/** Reuse the downsampled layer for the result once its pixels are in the padded copy. */
function blurLayer(ctx: Canvas2D, layer: CanvasRenderingContext2D, radius: number) {
  if (!(radius > 0)) return
  const { width, height } = layer.canvas
  const pad = Math.ceil(3 * radius) + 1
  const wide = extendEdges(ctx, layer.canvas, { left: pad, top: pad, right: pad, bottom: pad })
  if (wide) layer.clearRect(0, 0, width, height)
  layer.filter = `blur(${radius}px)`
  if (wide) layer.drawImage(wide, -pad, -pad)
  else layer.drawImage(layer.canvas, 0, 0)
  layer.filter = 'none'
}

function mulberry32(seed: number): () => number {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = Math.imul(a ^ (a >>> 15), 1 | a)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

const MAX_STATIC_CACHE = 4
const grainCache = new WeakMap<object, Map<string, HTMLCanvasElement[]>>()
const vignetteCache = new WeakMap<object, Map<string, HTMLCanvasElement>>()

function cacheOwner(ctx: Canvas2D): object {
  const source = (ctx as unknown as CanvasRenderingContext2D).canvas
  return source.ownerDocument ?? source.constructor
}

function grainTilesFor(ctx: Canvas2D, width: number, height: number): HTMLCanvasElement[] {
  const owner = cacheOwner(ctx)
  let map = grainCache.get(owner)
  if (!map) {
    map = new Map()
    grainCache.set(owner, map)
  }
  const tw = Math.max(1, Math.ceil(width / 2))
  const th = Math.max(1, Math.ceil(height / 2))
  const key = `${tw}x${th}`
  const hit = map.get(key)
  if (hit) return hit
  if (map.size >= MAX_STATIC_CACHE) map.delete(map.keys().next().value as string)
  const tiles: HTMLCanvasElement[] = []
  for (let k = 0; k < 6; k++) {
    const x = createOffscreen(ctx, tw, th, true)
    const id = x.createImageData(tw, th)
    const data = id.data
    const r = mulberry32(1000 + k)
    for (let i = 0; i < data.length; i += 4) {
      const v = (r() * 255) | 0
      data[i] = v
      data[i + 1] = v
      data[i + 2] = v
      data[i + 3] = 255
    }
    x.putImageData(id, 0, 0)
    tiles.push(x.canvas)
  }
  map.set(key, tiles)
  return tiles
}

/**
 * 重ねる大きさの粒。原寸で重ねる絵は、半分の大きさの粒を `fullWidth` × `fullHeight` へ伸ばしたもの。
 * 縮小描画では、それを出力の大きさへ縮める（半分ずつ縮めて画素の平均を保つので、原寸で描いてから縮めた絵と同じ強さに見える）。
 *
 * 文書を持たない canvas（Node の Skia）は拡大が重いので、原寸でも伸ばした絵を 1 回だけ作って 1:1 で重ねる。
 * 文書の canvas（ブラウザー、GPU）は拡大がほぼただで、原寸の絵を持つほうが遅いので、原寸では半分の粒をそのまま返す。
 */
function scaledGrainTilesFor(ctx: Canvas2D, fullWidth: number, fullHeight: number, width: number, height: number): HTMLCanvasElement[] {
  const full = width === fullWidth && height === fullHeight
  if (full && (ctx as unknown as CanvasRenderingContext2D).canvas.ownerDocument) return grainTilesFor(ctx, fullWidth, fullHeight)
  const owner = cacheOwner(ctx)
  const key = `${fullWidth}x${fullHeight}>${width}x${height}`
  const hit = grainCache.get(owner)?.get(key)
  if (hit) return hit
  const tiles = grainTilesFor(ctx, fullWidth, fullHeight)
  const map = grainCache.get(owner)!
  if (map.size >= MAX_STATIC_CACHE) map.delete(map.keys().next().value as string)
  const resize = (source: HTMLCanvasElement, w: number, h: number) => {
    const x = createOffscreen(ctx, w, h)
    x.drawImage(source, 0, 0, w, h)
    return x.canvas
  }
  const scaled = tiles.map((tile) => {
    let image = resize(tile, fullWidth, fullHeight)
    while (image.width > width * 2 && image.height > height * 2) image = resize(image, Math.ceil(image.width / 2), Math.ceil(image.height / 2))
    return image.width === width && image.height === height ? image : resize(image, width, height)
  })
  map.set(key, scaled)
  return scaled
}

function vignetteFor(ctx: Canvas2D, width: number, height: number): HTMLCanvasElement {
  const owner = cacheOwner(ctx)
  let map = vignetteCache.get(owner)
  if (!map) {
    map = new Map()
    vignetteCache.set(owner, map)
  }
  const key = `${width}x${height}`
  const hit = map.get(key)
  if (hit) return hit
  if (map.size >= MAX_STATIC_CACHE) map.delete(map.keys().next().value as string)
  const x = createOffscreen(ctx, width, height)
  const halfDiag = Math.hypot(width, height) / 2
  const g = x.createRadialGradient(width / 2, height / 2, halfDiag * 0.34, width / 2, height / 2, halfDiag * 1.03)
  g.addColorStop(0, 'rgba(0,0,0,0)')
  g.addColorStop(1, 'rgba(0,0,0,1)')
  x.fillStyle = g
  x.fillRect(0, 0, width, height)
  map.set(key, x.canvas)
  return x.canvas
}

function applyChroma(dest: CanvasRenderingContext2D, width: number, height: number, px: number, preserveAlpha: boolean) {
  const shift = Math.min(width - 1, Math.round(Math.abs(px)))
  if (shift < 1) return
  const key = dest as unknown as Canvas2D
  const src = layerFor(key, width, height, 2)
  src.drawImage(dest.canvas, 0, 0)
  const ch = layerFor(key, width, height, 3)
  dest.save()
  dest.globalAlpha = 1
  dest.filter = 'none'
  // Turn dest in place into the unshifted green channel (0, G, 0, 255).
  if (preserveAlpha) {
    dest.globalCompositeOperation = 'destination-over'
    dest.fillStyle = '#000000'
    dest.fillRect(0, 0, width, height)
  }
  dest.globalCompositeOperation = 'multiply'
  dest.fillStyle = '#00ff00'
  dest.fillRect(0, 0, width, height)
  const channels: readonly [string, number][] = [['#ff0000', -shift], ['#0000ff', shift]]
  for (const [color, dx] of channels) {
    ch.globalCompositeOperation = 'source-over'
    ch.fillStyle = '#000000'
    ch.fillRect(0, 0, width, height)
    ch.drawImage(src.canvas, dx, 0)
    // The strip the shift leaves open continues the edge column.
    ch.drawImage(src.canvas, dx < 0 ? width - 1 : 0, 0, 1, height, dx < 0 ? width - shift : 0, 0, shift, height)
    ch.globalCompositeOperation = 'multiply'
    ch.fillStyle = color
    ch.fillRect(0, 0, width, height)
    dest.globalCompositeOperation = 'lighter'
    dest.drawImage(ch.canvas, 0, 0)
  }
  ch.globalCompositeOperation = 'source-over'
  if (preserveAlpha) {
    dest.globalCompositeOperation = 'destination-in'
    dest.drawImage(src.canvas, 0, 0)
  }
  dest.restore()
}

/** 粒の大きさは作品の大きさ（`fullWidth` × `fullHeight`）で決める。縮小描画では、同じ粒を縮めて重ねる。 */
function applyGrain(dest: CanvasRenderingContext2D, width: number, height: number, amount: number, tileIndex: number, preserveAlpha: boolean, fullWidth = width, fullHeight = height, grid?: Box) {
  const alpha = clamp01(amount)
  if (alpha <= 0) return
  const key = dest as unknown as Canvas2D
  const { x: left, y: top, w: tileWidth, h: tileHeight } = grid ?? { x: 0, y: 0, w: width, h: height }
  const tiles = scaledGrainTilesFor(key, fullWidth, fullHeight, tileWidth, tileHeight)
  const tile = tiles[((tileIndex % tiles.length) + tiles.length) % tiles.length]!
  dest.save()
  dest.globalCompositeOperation = 'overlay'
  dest.globalAlpha = alpha
  dest.filter = 'none'
  if (preserveAlpha) {
    const aux = layerFor(key, width, height, 3)
    // Repeat the original frame's tile, anchored to the original pixel origin.
    const startX = left - Math.ceil(left / tileWidth) * tileWidth
    const startY = top - Math.ceil(top / tileHeight) * tileHeight
    for (let y = startY; y < height; y += tileHeight) {
      for (let x = startX; x < width; x += tileWidth) {
        aux.drawImage(tile, x, y, tileWidth, tileHeight)
      }
    }
    aux.globalCompositeOperation = 'destination-in'
    aux.drawImage(dest.canvas, 0, 0)
    aux.globalCompositeOperation = 'source-over'
    dest.drawImage(aux.canvas, 0, 0)
  } else {
    dest.drawImage(tile, 0, 0, width, height)
  }
  dest.restore()
}

function applyBloom(
  dest: CanvasRenderingContext2D,
  source: HTMLCanvasElement,
  width: number,
  height: number,
  amount: number,
  radius: number,
  outputWidth = width,
  outputHeight = height,
  grid?: Box,
) {
  const alpha = clamp01(amount)
  if (alpha <= 0) return
  // Preserve the original downsampling ratio and phase even for odd frame sizes.
  const fw = grid?.w ?? width
  const fh = grid?.h ?? height
  const bw = Math.max(1, Math.round(fw / 4))
  const bh = Math.max(1, Math.round(fh / 4))
  const sw = grid ? width * bw / fw : bw
  const sh = grid ? height * bh / fh : bh
  const dx = grid ? Math.ceil(grid.x * bw / fw) - grid.x * bw / fw : 0
  const dy = grid ? Math.ceil(grid.y * bh / fh) - grid.y * bh / fh : 0
  const small = layerFor(dest as unknown as Canvas2D, Math.ceil(sw + dx), Math.ceil(sh + dy), 4)
  small.drawImage(source, dx, dy, sw, sh)
  blurLayer(dest as unknown as Canvas2D, small, radius)
  dest.save()
  dest.globalCompositeOperation = 'screen'
  dest.globalAlpha *= alpha
  dest.filter = 'none'
  dest.drawImage(small.canvas, dx, dy, sw, sh, 0, 0, outputWidth, outputHeight)
  dest.restore()
}

function applySlices(dest: CanvasRenderingContext2D, width: number, height: number, amount: number, frame: number) {
  const amt = clamp01(amount)
  if (amt <= 0.001) return
  const src = layerFor(dest as unknown as Canvas2D, width, height, 2)
  src.drawImage(dest.canvas, 0, 0)
  const r = mulberry32((frame + 1) * 7919)
  dest.save()
  dest.globalCompositeOperation = 'source-over'
  dest.globalAlpha = 1
  dest.filter = 'none'
  for (let i = 0; i < 14; i++) {
    const y = Math.floor(r() * height)
    const rawH = Math.max(1, Math.floor((0.008 + r() * 0.083) * height))
    const h = Math.min(rawH, height - y)
    const dx = Math.round((r() - 0.5) * 2 * amt * width * 0.083)
    const skip = r() < 0.45
    if (i > 0 && skip) continue
    if (h <= 0 || dx === 0) continue
    dest.drawImage(src.canvas, 0, y, width, h, dx, y, width, h)
  }
  dest.restore()
}

function applyVignette(dest: CanvasRenderingContext2D, width: number, height: number, amount: number) {
  const alpha = clamp01(amount)
  if (alpha <= 0) return
  const vig = vignetteFor(dest as unknown as Canvas2D, width, height)
  dest.save()
  dest.globalCompositeOperation = 'source-over'
  dest.globalAlpha = alpha
  dest.filter = 'none'
  dest.drawImage(vig, 0, 0, width, height)
  dest.restore()
}

function applyFlash(dest: CanvasRenderingContext2D, width: number, height: number, amount: number, color = '#FFFFFF') {
  const alpha = clamp01(amount)
  if (alpha <= 0.001) return
  dest.save()
  dest.globalCompositeOperation = 'source-over'
  dest.globalAlpha = alpha
  dest.filter = 'none'
  dest.fillStyle = color
  dest.fillRect(0, 0, width, height)
  dest.restore()
}

/**
 * 画面全体のぼかし。全解像度の `filter` は重いので、半径が大きいときは縮めた層で掛けて引き伸ばす
 * （半径 4px 以上は 1/2、16px 以上は 1/4。ぼけた絵なので見え方はほぼ変わらない）。
 */
function applyBlur(dest: CanvasRenderingContext2D, width: number, height: number, radius: number) {
  if (!(radius > 0)) return
  const key = dest as unknown as Canvas2D
  const step = radius >= 16 ? 4 : radius >= 4 ? 2 : 1
  let source: HTMLCanvasElement = dest.canvas
  let w = width
  let h = height
  // 半分ずつ縮める（一度に 1/4 へ縮めると画素を飛ばして、動く絵がちらつく）。
  for (let done = 2; done < step; done *= 2) {
    w = Math.max(1, Math.round(w / 2))
    h = Math.max(1, Math.round(h / 2))
    const half = layerFor(key, w, h, 6)
    half.drawImage(source, 0, 0, w, h)
    source = half.canvas
  }
  if (step > 1) {
    w = Math.max(1, Math.round(w / 2))
    h = Math.max(1, Math.round(h / 2))
  }
  const layer = layerFor(key, w, h, step > 1 ? 5 : 2)
  layer.drawImage(source, 0, 0, w, h)
  blurLayer(key, layer, radius / step)
  dest.save()
  dest.globalCompositeOperation = 'source-over'
  dest.globalAlpha = 1
  dest.filter = 'none'
  dest.drawImage(layer.canvas, 0, 0, width, height)
  dest.restore()
}

function drawEffect(ctx: Canvas2D, node: EffectNode, env: Env): void {
  const opacity = node.opacity === undefined ? 1 : clamp01(node.opacity)
  if (opacity <= 0) return
  const { blur = 0, bloom = 0, bloomRadius = 10, chroma = 0, slices = 0, grain = 0, vignette = 0, flash = 0, flashColor } = node
  if (!(blur > 0) && !(bloom > 0) && !(Math.abs(chroma) >= 0.5) && !(slices > 0.001) && !(grain > 0) && !(vignette > 0) && !(flash > 0.001)) {
    return
  }
  const { width, height, pixelWidth, pixelHeight, frame, fps, scale } = env
  const dest = ctx as unknown as CanvasRenderingContext2D
  if (scale === 1) {
    const target = opacity < 1 ? layerFor(ctx, width, height, 0) : dest
    if (target !== dest) target.drawImage(dest.canvas, 0, 0)

    if (blur > 0) applyBlur(target, width, height, blur)
    if (bloom > 0) applyBloom(target, target.canvas, width, height, bloom, bloomRadius)
    if (Math.abs(chroma) >= 0.5) applyChroma(target, width, height, chroma, false)
    if (slices > 0.001) applySlices(target, width, height, slices, frame)
    if (grain > 0) {
      const tileIndex = Math.floor((frame * 24) / fps)
      applyGrain(target, width, height, grain, tileIndex, false)
    }
    if (vignette > 0) applyVignette(target, width, height, vignette)
    if (flash > 0.001) applyFlash(target, width, height, flash, flashColor)

    if (target !== dest) {
      dest.save()
      dest.globalCompositeOperation = 'source-over'
      dest.globalAlpha *= opacity
      dest.filter = 'none'
      dest.drawImage(target.canvas, 0, 0)
      dest.restore()
    }
    return
  }

  const target = layerFor(ctx, pixelWidth, pixelHeight, 0)
  target.drawImage(dest.canvas, 0, 0)
  if (blur > 0) applyBlur(target, pixelWidth, pixelHeight, blur * scale)
  if (bloom > 0) applyBloom(target, target.canvas, pixelWidth, pixelHeight, bloom, bloomRadius * scale)
  if (Math.abs(chroma) >= 0.5) applyChroma(target, pixelWidth, pixelHeight, chroma * scale, false)
  if (slices > 0.001) applySlices(target, pixelWidth, pixelHeight, slices, frame)
  if (grain > 0) {
    const tileIndex = Math.floor((frame * 24) / fps)
    applyGrain(target, pixelWidth, pixelHeight, grain, tileIndex, false, width, height)
  }
  if (vignette > 0) applyVignette(target, pixelWidth, pixelHeight, vignette)
  if (flash > 0.001) applyFlash(target, pixelWidth, pixelHeight, flash, flashColor)

  dest.save()
  dest.globalCompositeOperation = 'source-over'
  dest.globalAlpha *= opacity
  dest.filter = 'none'
  dest.drawImage(target.canvas, 0, 0, width, height)
  dest.restore()
}

// resolveFrame has already expanded active sequences, including those in masks.
// A view isolates its children on a separate canvas, but not its own mask.
function hasFrameEffect(node: DrawNode): boolean {
  if (node.type === 'effect') return true
  if (node.mask && hasFrameEffect(node.mask)) return true
  return node.type === 'group' && !node.view && (node.children as readonly DrawNode[]).some(hasFrameEffect)
}

// How far the destination reaches outside the frame on each side, in layer pixels (negative inside),
// and the inverse transform (a–d). A nested layer sees its actual destination, including any padding.
function frameReach(dest: CanvasRenderingContext2D, env: Env) {
  const { pixelWidth: w, pixelHeight: h, scale } = env
  const m = dest.getTransform?.()
  const dw = dest.canvas.width
  const dh = dest.canvas.height
  const det = m ? m.a * m.d - m.b * m.c : 0
  if (!m || !det || (!m.b && !m.c && !m.e && !m.f && (m.a === scale || m.a === Math.fround(scale)) && m.d === m.a && dw === w && dh === h)) {
    return { left: 0, right: 0, top: 0, bottom: 0, a: 1, b: 0, c: 0, d: 1 }
  }
  // Inverse transform from destination pixels to source pixels.
  const a = (w / env.width) * m.d / det
  const b = -(h / env.height) * m.b / det
  const c = -(w / env.width) * m.c / det
  const d = (h / env.height) * m.a / det
  const x = -a * m.e - c * m.f
  const y = -b * m.e - d * m.f
  const left = -x - Math.min(0, a * dw) - Math.min(0, c * dh)
  const right = x + Math.max(0, a * dw) + Math.max(0, c * dh) - w
  const top = -y - Math.min(0, b * dw) - Math.min(0, d * dh)
  const bottom = y + Math.max(0, b * dw) + Math.max(0, d * dh) - h
  return { left, right, top, bottom, a, b, c, d }
}

// Rounding in the transform must not count as reaching outside.
const REACH_EPSILON = 1e-6

// Keep the original pixel grid. Only extend a side where the destination reaches outside the frame;
// on the others the edge pixels continue (`extendEdges`).
function layerPadding(reach: ReturnType<typeof frameReach>, env: Env, blur: number, glow: number, rgb: number) {
  const { left, right, top, bottom, a, b, c, d } = reach
  const { pixelWidth: w, pixelHeight: h, scale } = env
  if (Math.max(left, right, top, bottom) <= REACH_EPSILON) return

  // Blur is in destination pixels, bloom in source pixels at quarter resolution.
  const halo = glow > 0 ? 3 * (blur + glow / 2) * scale + 4 : 0
  const padX = 1 + Math.abs(rgb) * scale + Math.max(halo, 3 * blur * scale * (Math.abs(a) + Math.abs(c)))
  const padY = 1 + Math.max(halo, 3 * blur * scale * (Math.abs(b) + Math.abs(d)))
  const step = glow > 0 ? 4 : 1
  const pad = (outside: number, margin: number) => outside > REACH_EPSILON ? Math.ceil((outside + margin) / step) * step : 0
  const l = pad(left, padX)
  const t = pad(top, padY)
  const width = w + l + pad(right, padX)
  const height = h + t + pad(bottom, padY)
  // Fall back to the original frame for extreme zooms (64 MiB per RGBA surface).
  if (!(width <= 8192 && height <= 8192 && width * height <= Math.min(16 * w * h, 2 ** 24))) return
  return { l, t, width, height }
}

// A single filled path needs no full-frame readback. The bounds include the control
// points (conservative for curves). Allow extra pixels for antialiasing.
function fillBounds(node: DrawNode, env?: Env) {
  if (node.type !== 'group' || node.children.length !== 1 || node.view || node.mask || node.rgb || node.grain) return
  const p = node.children[0]
  if (p?.type !== 'path' || p.stroke || p.shadow || p.viewBox || p.x || p.y ||
      p.translate || p.scale || p.rotate || p.blur || p.glow || p.grain || p.rgb || p.mask || p.blend) return
  const bounds = pathBounds(p.d)
  if (!bounds || !bounds.every(Number.isFinite)) return
  let [l, t, r, b] = bounds
  const [sx, sy] = node.scale === undefined ? [1, 1] : typeof node.scale === 'number' ? [node.scale, node.scale] : node.scale
  const rotate = node.rotate ?? 0
  if (node.translate || rotate || sx !== 1 || sy !== 1) {
    if ((rotate || sx !== 1 || sy !== 1) && !node.origin && !env) return
    const [fx, fy] = node.origin ?? [0.5, 0.5]
    const ox = (env?.width ?? 0) * fx
    const oy = (env?.height ?? 0) * fy
    const tx = node.translate?.[0] ?? 0
    const ty = node.translate?.[1] ?? 0
    const cos = Math.cos((rotate * Math.PI) / 180)
    const sin = Math.sin((rotate * Math.PI) / 180)
    const points = [[l, t], [r, t], [l, b], [r, b]].map(([x = 0, y = 0]) => {
      const dx = x - ox
      const dy = y - oy
      return [tx + ox + cos * sx * dx - sin * sy * dy, ty + oy + sin * sx * dx + cos * sy * dy]
    })
    l = Math.min(...points.map((p) => p[0] ?? 0))
    r = Math.max(...points.map((p) => p[0] ?? 0))
    t = Math.min(...points.map((p) => p[1] ?? 0))
    b = Math.max(...points.map((p) => p[1] ?? 0))
  }
  return { left: Math.floor(l) - 2, top: Math.floor(t) - 2, right: Math.ceil(r) + 2, bottom: Math.ceil(b) + 2 }
}

// Margins in layer pixels needed for output spreading beyond the content. Blur is
// in destination pixels, so use the inverse destination transform as layerPadding does.
function effectMargins({ a, b, c, d }: ReturnType<typeof frameReach>, scale: number, blur: number, glow: number, rgb: number) {
  const halo = glow > 0 ? 3 * (blur + glow / 2) * scale + 4 : 0
  return {
    x: 2 + Math.abs(rgb) * scale + Math.max(halo, 4 * blur * scale * (Math.abs(a) + Math.abs(c)) + 2),
    y: 2 + Math.max(halo, 4 * blur * scale * (Math.abs(b) + Math.abs(d)) + 2),
  }
}

// Crop a layer to the known content plus the filter halo. Cropping starts on an
// integer layer pixel, preserving the subpixel phase of the original layer grid.
function layerCrop(dest: CanvasRenderingContext2D, reach: ReturnType<typeof frameReach>, env: Env, node: DrawNode, blur: number, glow: number, rgb: number, frame: { l: number; t: number; width: number; height: number }) {
  const bounds = fillBounds(node, env)
  if (!bounds) return
  // Skia picks its sampling by image size when an upright paste is slightly off 1:1 (a rounded
  // `view` layer, for example), so a cropped layer can land a pixel aside. Keep the full layer there.
  const m = dest.getTransform?.()
  const nearUnit = (s: number) => Math.abs(Math.abs(s) - 1) > 1e-6 && Math.abs(Math.abs(s) - 1) < 0.01
  if (!m || (!m.b && !m.c && (nearUnit((m.a * env.width) / env.pixelWidth) || nearUnit((m.d * env.height) / env.pixelHeight)))) return
  const margin = effectMargins(reach, env.scale, blur, glow, rgb)
  const x0 = frame.l + bounds.left * env.scale - margin.x
  const y0 = frame.t + bounds.top * env.scale - margin.y
  const x1 = frame.l + bounds.right * env.scale + margin.x
  const y1 = frame.t + bounds.bottom * env.scale + margin.y
  const left = Math.max(0, Math.floor(x0))
  const top = Math.max(0, Math.floor(y0))
  const right = Math.min(frame.width, Math.ceil(x1))
  const bottom = Math.min(frame.height, Math.ceil(y1))
  if (right <= left || bottom <= top) return 'empty' as const
  if (left === 0 && top === 0 && right === frame.width && bottom === frame.height) return
  return {
    x: left,
    y: top,
    width: right - left,
    height: bottom - top,
    content: {
      left: frame.l + bounds.left * env.scale - left,
      top: frame.t + bounds.top * env.scale - top,
      right: frame.l + bounds.right * env.scale - left,
      bottom: frame.t + bounds.bottom * env.scale - top,
    },
  }
}

function pixelBounds(bytes: Uint8Array, width: number, height: number) {
  if (bytes.byteOffset % 4 || bytes.length !== width * height * 4) return
  const pixels = new Uint32Array(bytes.buffer, bytes.byteOffset, width * height)
  let left = width, right = 0, top = height, bottom = 0
  for (let y = 0; y < height; y++) {
    const row = y * width
    let x = 0
    while (x < width && !pixels[row + x]) x++
    if (x === width) continue
    left = Math.min(left, x)
    top = Math.min(top, y)
    bottom = y + 1
    x = width
    while (x > right && !pixels[row + x - 1]) x--
    right = Math.max(right, x)
  }
  if (!right) return
  return { left, right, top, bottom }
}

// Skia allocates the filter surface from the destination clip. Keep the original
// source and sampling transform: moving the image can change subpixel rounding.
function clipBlur(dest: CanvasRenderingContext2D, { left, right, top, bottom }: Sides, sigma: number) {
  const { a, b, c, d, e, f } = dest.getTransform()
  // Allow two source pixels for interpolation, then the blur in device pixels.
  const dx = (right - left + 4) / 2, dy = (bottom - top + 4) / 2
  const x = (left + right) / 2, y = (top + bottom) / 2
  const cx = a * x + c * y + e, cy = b * x + d * y + f
  const rx = Math.abs(a) * dx + Math.abs(c) * dy + 4 * sigma + 2
  const ry = Math.abs(b) * dx + Math.abs(d) * dy + 4 * sigma + 2
  const x0 = Math.floor(cx - rx), y0 = Math.floor(cy - ry)
  const w = Math.ceil(cx + rx) - x0, h = Math.ceil(cy + ry) - y0
  if (!(w * h < dest.canvas.width * dest.canvas.height)) return
  dest.setTransform(1, 0, 0, 1, 0, 0)
  dest.beginPath()
  dest.rect(x0, y0, w, h)
  dest.clip()
  dest.setTransform(a, b, c, d, e, f)
}

function drawNode(ctx: Canvas2D, node: DrawNode, env: Env): void {
  if (node.type === 'effect') return drawEffect(ctx, node, env)
  const { blur = 0, rgb = 0, grain = 0, glow = 0, blend, mask } = node
  if (!blur && !rgb && !grain && !glow && !blend && !mask) return drawContent(ctx, node, env)

  const { width, height, pixelWidth, pixelHeight, frame, scale } = env
  const dest = ctx as unknown as CanvasRenderingContext2D
  // drawEffect requires the original frame size and origin. Only scan on expansion.
  const reach = frameReach(dest, env)
  const expansion = layerPadding(reach, env, blur, glow, rgb)
  const frameEffect = hasFrameEffect(node)
  const padding = expansion && !frameEffect ? expansion : undefined
  const full = padding ?? { l: 0, t: 0, width: pixelWidth, height: pixelHeight }
  const crop = frameEffect || blend || glow ? undefined : layerCrop(dest, reach, env, node, blur, glow, rgb, full)
  if (crop === 'empty') return
  const { l, t, width: w, height: h } = full
  const ox = crop ? crop.x : 0
  const oy = crop ? crop.y : 0
  const cw = crop ? crop.width : w
  const ch = crop ? crop.height : h
  const layer = layerFor(ctx, cw, ch)
  drawScaled(layer as unknown as Canvas2D, env, l - ox, t - oy, () => drawContent(layer as unknown as Canvas2D, node, env))
  if (mask) {
    // Draw the mask on its own layer, then keep (or, inverted, remove) the content where the mask has alpha.
    const stencil = layerFor(ctx, cw, ch, 1)
    drawScaled(stencil as unknown as Canvas2D, env, l - ox, t - oy, () => drawNode(stencil as unknown as Canvas2D, mask, env))
    layer.save()
    layer.globalCompositeOperation = node.maskInvert ? 'destination-out' : 'destination-in'
    layer.drawImage(stencil.canvas, 0, 0)
    layer.restore()
  }
  if (rgb) applyChroma(layer, cw, ch, Math.min(pixelWidth - 1, Math.abs(rgb * scale)), true)
  const grid = padding || crop ? { x: l + ox, y: t + oy, w: pixelWidth, h: pixelHeight } : undefined
  if (grain > 0) applyGrain(layer, cw, ch, grain / 100, frame, true, width, height, grid)
  dest.save()
  if (padding) dest.translate(-l * width / pixelWidth, -t * height / pixelHeight)
  const unitX = width / pixelWidth
  const unitY = height / pixelHeight
  if (crop) dest.translate(ox * unitX, oy * unitY)
  const outW = cw * unitX
  const outH = ch * unitY
  if (blend) dest.globalCompositeOperation = blend === 'add' ? 'lighter' : blend
  if (blur > 0) {
    const sigma = blur * scale
    const pixels = layer.canvas as unknown as { data?: () => Uint8Array }
    const clips = !!pixels.data && !!dest.getTransform && sigma <= 32 && !glow && !blend &&
      dest.globalCompositeOperation === 'source-over' && unitX === 1 && unitY === 1
    const bounds = clips
      ? crop?.content ?? (!padding && scale === 1 ? fillBounds(node, env) : undefined) ?? pixelBounds(pixels.data!(), cw, ch)
      : undefined
    if (bounds && (bounds.right <= 0 || bounds.bottom <= 0 || bounds.left >= cw || bounds.top >= ch)) return dest.restore()
    // Sides where the content is cut by the frame, not by its own shape.
    const margin = effectMargins(reach, scale, blur, 0, 0)
    const side = (cut: boolean, outside: number, spread: number) =>
      cut && outside <= REACH_EPSILON ? Math.max(0, Math.ceil(outside + spread)) : 0
    const beyond = {
      left: side(ox === 0 && !(bounds && bounds.left > 0), reach.left, margin.x),
      top: side(oy === 0 && !(bounds && bounds.top > 0), reach.top, margin.y),
      right: side(ox + cw === w && !(bounds && bounds.right < cw), reach.right, margin.x),
      bottom: side(oy + ch === h && !(bounds && bounds.bottom < ch), reach.bottom, margin.y),
    }
    const extended = beyond.left || beyond.top || beyond.right || beyond.bottom
    const picture = extended ? extendEdges(ctx, layer.canvas, beyond) : undefined
    if (bounds) clipBlur(dest, bounds, sigma)
    dest.filter = `blur(${sigma}px)`
    if (picture) dest.drawImage(picture, -beyond.left * unitX, -beyond.top * unitY, picture.width * unitX, picture.height * unitY)
    else dest.drawImage(layer.canvas, 0, 0, outW, outH)
    dest.filter = 'none'
  } else dest.drawImage(layer.canvas, 0, 0, outW, outH)
  if (glow > 0) applyBloom(dest, layer.canvas, cw, ch, glow / 100, ((blur + glow / 2) / 4) * scale, outW, outH, grid)
  dest.restore()
}

/** `view` の絵の置き方。`to` は画面まるごとの絵を置く四角、`seen` はそのうち枠に入る所。何も見えなければ null。 */
function viewPlacement(view: GroupView, env: Env): { to: Box; seen: Box; k: number } | null {
  const box = boxOf(view, env)
  const to = fitRect(view.fit ?? 'contain', env.width, env.height, box)
  const x = Math.max(box.x, to.x)
  const y = Math.max(box.y, to.y)
  const w = Math.min(box.x + box.w, to.x + to.w) - x
  const h = Math.min(box.y + box.h, to.y + to.h) - y
  return w > 0 && h > 0 ? { to, seen: { x, y, w, h }, k: Math.max(to.w / env.width, to.h / env.height) } : null
}

/** 子を描く間だけ、出力の倍率を `view` の縮み分にする（3D の枠の番号は通しで数えるので、env は作り直さない）。 */
function atViewScale(env: Env, k: number, run: () => void): void {
  const { scale, pixelWidth, pixelHeight } = env
  env.scale = scale * k
  env.pixelWidth = Math.max(1, Math.round(env.width * env.scale))
  env.pixelHeight = Math.max(1, Math.round(env.height * env.scale))
  try {
    run()
  } finally {
    Object.assign(env, { scale, pixelWidth, pixelHeight })
  }
}

function drawView(ctx: Canvas2D, children: readonly DrawNode[], view: GroupView, env: Env): void {
  const placed = viewPlacement(view, env)
  if (!placed) return
  const { to, seen, k } = placed
  const width = Math.max(1, Math.round(seen.w * env.scale))
  const height = Math.max(1, Math.round(seen.h * env.scale))
  const layer = layerFor(ctx, width, height, 7)
  layer.save()
  layer.scale(width / seen.w, height / seen.h)
  layer.translate(to.x - seen.x, to.y - seen.y)
  layer.scale(to.w / env.width, to.h / env.height)
  atViewScale(env, k, () => {
    for (const c of children) drawNode(layer as unknown as Canvas2D, c, env)
  })
  layer.restore()
  ;(ctx as unknown as CanvasRenderingContext2D).drawImage(layer.canvas, seen.x, seen.y, seen.w, seen.h)
}

function drawContent(ctx: Canvas2D, node: DrawNode, env: Env): void {
  switch (node.type) {
    case 'group': {
      ctx.save()
      applyCommon(ctx, node, boxOf(node.view ?? {}, env))
      if (node.view) drawView(ctx, node.children as readonly DrawNode[], node.view, env)
      else for (const c of node.children) drawNode(ctx, c as DrawNode, env)
      ctx.restore()
      return
    }
    case 'rect':
      return drawRect(ctx, node, env)
    case 'image':
      return drawImageNode(ctx, node, env)
    case 'video':
      return drawVideoNode(ctx, node, env)
    case 'model':
      return drawModelNode(ctx, node, env)
    case 'text':
      return drawText(ctx, node, env)
    case 'path':
      return drawPath(ctx, node, env)
  }
}

/** 形の描き方（SVG の path）を解く。ブラウザーは標準の `Path2D`、Node は `./node.ts` が同じ名前で用意する。 */
function pathOf(d: string): never {
  const Ctor = (globalThis as { Path2D?: new (d: string) => unknown }).Path2D
  if (!Ctor) throw new Error('path: この環境には Path2D が無い（Node では xinema/node を先に読み込む）')
  return new Ctor(d) as never
}

/** 影を掛ける（無ければ外す）。canvas の影のぼかしと位置は変形の影響を受けないので、出力の倍率を掛ける。 */
function setShadow(ctx: Canvas2D, shadow: TextNode['shadow'], scale: number) {
  ctx.shadowColor = shadow ? shadow.color : 'transparent'
  ctx.shadowBlur = (shadow?.blur ?? 0) * scale
  ctx.shadowOffsetX = (shadow?.x ?? 0) * scale
  ctx.shadowOffsetY = (shadow?.y ?? 0) * scale
}

function drawPath(ctx: Canvas2D, n: PathNode, env: Env) {
  const box = boxOf(n, env)
  ctx.save()
  applyCommon(ctx, n, box)
  ctx.translate(box.x, box.y)
  if (n.viewBox) ctx.scale(box.w / n.viewBox[0], box.h / n.viewBox[1])
  const shape = pathOf(n.d)
  const shadow = n.shadow
  if (n.fill !== undefined) {
    if (shadow) setShadow(ctx, shadow, env.scale)
    ctx.fillStyle = paintOf(ctx, n.fill, { x: 0, y: 0, w: box.w, h: box.h })
    ctx.fill(shape)
    ctx.shadowColor = 'transparent'
  }
  if (n.stroke) {
    ctx.lineJoin = 'round'
    ctx.lineWidth = n.stroke.width
    ctx.strokeStyle = paintOf(ctx, n.stroke.color, { x: 0, y: 0, w: box.w, h: box.h })
    const progress = n.stroke.progress
    if (progress === undefined || progress >= 1) ctx.stroke(shape)
    else strokeProgress(ctx, n.d, progress)
  }
  ctx.restore()
}

/** path の線を、始点から全体の長さの `progress`（0〜1）まで描く。複数の線は続けて数え、1 本ずつ破線で切る。 */
function strokeProgress(ctx: Canvas2D, d: string, progress: number) {
  if (!(progress > 0)) return
  const pieces = pathPieces(d)
  let remaining = progress * pieces.reduce((sum, p) => sum + p.length, 0)
  for (const piece of pieces) {
    if (remaining <= 0) break
    if (remaining >= piece.length) {
      ctx.stroke(pathOf(piece.d))
    } else {
      ctx.setLineDash([remaining, piece.length + 1])
      ctx.lineDashOffset = 0
      ctx.stroke(pathOf(piece.d))
      ctx.setLineDash([])
    }
    remaining -= piece.length
  }
}

function drawRect(ctx: Canvas2D, n: RectNode, env: Env) {
  const box = boxOf(n, env)
  ctx.save()
  applyCommon(ctx, n, box)
  ctx.fillStyle = paintOf(ctx, n.fill, box)
  if (n.radius) {
    roundedRectPath(ctx, box.x, box.y, box.w, box.h, n.radius)
    ctx.fill()
  } else {
    ctx.fillRect(box.x, box.y, box.w, box.h)
  }
  ctx.restore()
}

function drawImageNode(ctx: Canvas2D, n: ImageNode, env: Env) {
  const box = boxOf(n, env)
  ctx.save()
  applyCommon(ctx, n, box)
  // 枠で切る（cover ではみ出る分を隠す）
  ctx.beginPath()
  ctx.rect(box.x, box.y, box.w, box.h)
  ctx.clip()
  const img = env.assets.image(n.src)
  if (img) {
    const r = fitRect(n.fit ?? 'cover', img.width, img.height, box, n.focus)
    ctx.drawImage(img as never, r.x, r.y, r.w, r.h)
  } else {
    drawPlaceholder(ctx, box, n.alt)
  }
  ctx.restore()
}

function drawModelNode(ctx: Canvas2D, n: ModelNode, env: Env) {
  const box = boxOf(n, env)
  const slot = env.modelSlot++
  ctx.save()
  applyCommon(ctx, n, box)
  ctx.beginPath()
  ctx.rect(box.x, box.y, box.w, box.h)
  ctx.clip()
  const frame = env.assets.modelImage?.(env.frame, slot)
  if (frame) ctx.drawImage(frame as never, box.x, box.y, box.w, box.h)
  else drawPlaceholder(ctx, box, n.alt)
  ctx.restore()
}

// 準備と描画は同じ順で木をたどる。コマごとに出てくる時刻の数だけ読み手を使う。
function videoSlot(env: Env, src: string, time: number): number {
  const times = env.videoTimes ??= new Map<string, number[]>()
  const used = times.get(src)
  if (!used) {
    times.set(src, [time])
    return 0
  }
  const index = used.indexOf(time)
  return index < 0 ? used.push(time) - 1 : index
}

function drawVideoNode(ctx: Canvas2D, n: VideoNode, env: Env) {
  const box = boxOf(n, env)
  ctx.save()
  applyCommon(ctx, n, box)
  // 枠で切る（cover ではみ出る分は隠す）
  ctx.beginPath()
  ctx.rect(box.x, box.y, box.w, box.h)
  ctx.clip()
  const main = env.assets.video(n.src)
  const slot = main && env.assets.videoCopies ? videoSlot(env, n.src, videoTimeAt(n, n.at ?? 0, env.fps, main.duration)) : 0
  const src = slot ? env.assets.videoCopies?.get(n.src, slot) : main
  const frame = src?.image
  if (src && frame) {
    const r = fitRect(n.fit ?? 'cover', src.width, src.height, box, n.focus)
    ctx.drawImage(frame as never, r.x, r.y, r.w, r.h)
  } else {
    drawPlaceholder(ctx, box, n.alt)
  }
  ctx.restore()
}

/** 素材が読めないときの代わり（グラデーションと、あれば代わりの文字）。 */
function drawPlaceholder(ctx: Canvas2D, box: Box, alt?: string) {
  ctx.fillStyle = gradientOf(ctx, { type: 'linear', angle: 160, stops: [[0, '#3a3f63'], [1, '#14162a']] }, box)
  ctx.fillRect(box.x, box.y, box.w, box.h)
  if (alt) {
    ctx.fillStyle = 'rgba(255,255,255,0.7)'
    ctx.font = `600 ${Math.round(Math.min(box.w, box.h) * 0.05)}px sans-serif`
    ctx.textAlign = 'center'
    ctx.textBaseline = 'middle'
    ctx.fillText(alt, box.x + box.w / 2, box.y + box.h / 2)
  }
}

function fontString(n: TextNode, size: number): string {
  const fam = /[",]/.test(n.font) ? n.font : `"${n.font}"`
  return `${n.weight ?? 400} ${size}px ${fam}`
}

type Line = { text: string; color: string; changes?: { start: number; color: string }[] }

function normalizeLines(n: TextNode): Line[] {
  const out: Line[] = []
  const base = n.color ?? '#ffffff'
  for (const l of n.lines) {
    const color = typeof l === 'string' ? base : (l.color ?? base)
    if (typeof l === 'string' || !('runs' in l)) {
      const text = typeof l === 'string' ? l : l.text
      for (const part of text.split('\n')) out.push({ text: part, color })
      continue
    }
    let line: Line = { text: '', color }
    for (const run of l.runs) {
      const fill = run.color ?? color
      for (const [i, part] of run.text.split('\n').entries()) {
        if (i > 0) {
          out.push(line)
          line = { text: '', color }
        }
        if (!part) continue
        if (!line.text) line.color = fill
        else if (fill !== (line.changes?.at(-1)?.color ?? line.color)) {
          line.changes ??= []
          line.changes.push({ start: line.text.length, color: fill })
        }
        line.text += part
      }
    }
    out.push(line)
  }
  return out
}

// 1 行を一度に塗り、字間・影・縁取りを単色の行と揃える。同じ位置に 2 色を置くと境目で混ざらない。
function lineFill(ctx: Canvas2D, line: Line, x: number, spacing: number) {
  if (!line.changes) return line.color
  const width = lineWidth(ctx, line.text, spacing)
  if (!width) return line.color
  const left = x - (ctx.textAlign === 'center' ? width / 2 : ctx.textAlign === 'right' ? width : 0)
  const fill = ctx.createLinearGradient(left, 0, left + width, 0)
  let color = line.color
  for (const change of line.changes) {
    const before = line.text.slice(0, change.start)
    // 色が変わるのは、前の字と次の字の間（字間の真ん中）。
    const reach = ctx.measureText(before).width + (spacing ? graphemes(before).length * spacing - spacing / 2 : 0)
    const offset = Math.max(0, Math.min(1, reach / width))
    fill.addColorStop(offset, color)
    fill.addColorStop(offset, change.color)
    color = change.color
  }
  return fill
}

/** 文字の大きさを `maxWidth` に収めるための倍率（1 以下）。 */
export function shrinkFactor(widths: readonly number[], maxWidth: number): number {
  const widest = Math.max(0, ...widths)
  return widest > maxWidth && widest > 0 ? maxWidth / widest : 1
}

const segmenter = new Intl.Segmenter()
const graphemes = (text: string): string[] => Array.from(segmenter.segment(text), part => part.segment)
const VERTICAL_ROTATE = new Set('ー―—–-−～~〜…‥＝=（）()「」『』【】〔〕［］[]｛｝{}〈〉《》＜＞<>≪≫')
const VERTICAL_PUNCT = new Set('、。')

function charColors(line: Line, chars: readonly string[]): string[] {
  if (!line.changes) return chars.map(() => line.color)
  const out: string[] = []
  let color = line.color
  let ci = 0
  let pos = 0
  for (const ch of chars) {
    while (ci < line.changes.length && line.changes[ci]!.start <= pos) {
      color = line.changes[ci]!.color
      ci++
    }
    out.push(color)
    pos += ch.length
  }
  return out
}

function drawVerticalText(ctx: Canvas2D, n: TextNode, lines: readonly Line[], x: number, y: number, align: 'left' | 'center' | 'right', scale: number) {
  let size = n.size
  const spacing0 = n.letterSpacing ?? 0
  let spacing = spacing0
  const allChars = lines.map((l) => graphemes(l.text))
  const colLen = (count: number, sz: number, sp: number) => (count === 0 ? 0 : count * sz + (count - 1) * sp)
  if (n.shrinkToFit && n.maxWidth !== undefined) {
    const k = shrinkFactor(allChars.map((c) => colLen(c.length, size, spacing0)), n.maxWidth)
    if (k < 1) {
      size = n.size * k
      spacing = spacing0 * k
    }
  }
  ctx.font = fontString(n, size)
  ctx.textAlign = 'center'
  ctx.textBaseline = 'middle'

  const colStep = size * (n.lineHeight ?? 1.05)
  const rightmostX = x + ((lines.length - 1) * colStep) / 2
  const charStep = size + spacing

  let remaining = n.visibleChars ?? Infinity
  const cols = lines.map((line, i) => {
    const chars = allChars[i]!
    const count = remaining === Infinity ? chars.length : Math.max(0, Math.min(chars.length, remaining))
    if (remaining !== Infinity) remaining -= chars.length
    const len = colLen(chars.length, size, spacing)
    const startY = align === 'center' ? y - len / 2 + size / 2 : align === 'right' ? y - len + size / 2 : y + size / 2
    return {
      colX: rightmostX - i * colStep,
      startY,
      chars: chars.slice(0, count),
      colors: charColors(line, chars).slice(0, count),
    }
  })

  const stroke = n.stroke
  const behind = stroke?.behind ?? true
  const shadowed = (on: boolean) => setShadow(ctx, on ? n.shadow : undefined, scale)
  const drawGlyph = (op: 'fillText' | 'strokeText', ch: string, gx: number, gy: number) => {
    if (VERTICAL_ROTATE.has(ch)) {
      ctx.save()
      ctx.translate(gx, gy)
      ctx.rotate(Math.PI / 2)
      ctx[op](ch, 0, 0)
      ctx.restore()
    } else if (VERTICAL_PUNCT.has(ch)) {
      ctx[op](ch, gx + size * 0.25, gy - size * 0.25)
    } else {
      ctx[op](ch, gx, gy)
    }
  }
  const strokePass = () => {
    if (!stroke) return
    ctx.lineJoin = 'round'
    ctx.lineWidth = stroke.width
    ctx.strokeStyle = stroke.color
    for (const col of cols) {
      col.chars.forEach((ch, j) => drawGlyph('strokeText', ch, col.colX, col.startY + j * charStep))
    }
  }
  const fillPass = () => {
    for (const col of cols) {
      col.chars.forEach((ch, j) => {
        ctx.fillStyle = col.colors[j]!
        drawGlyph('fillText', ch, col.colX, col.startY + j * charStep)
      })
    }
  }

  if (stroke && behind) {
    shadowed(true)
    strokePass()
    shadowed(false)
    fillPass()
  } else if (stroke) {
    shadowed(true)
    fillPass()
    shadowed(false)
    strokePass()
  } else {
    shadowed(true)
    fillPass()
  }
}

/** 1 行の幅。字間があれば、字の間（字数 - 1 か所）に足す。 */
function lineWidth(ctx: Canvas2D, text: string, spacing: number): number {
  const width = ctx.measureText(text).width
  return spacing ? width + Math.max(0, graphemes(text).length - 1) * spacing : width
}

/**
 * 1 行を描く。字間があれば 1 字ずつ置く（canvas の `letterSpacing` は Safari に無いので使わない）。
 * 字の位置は「ここまでの文字列の幅」の差で出すので、字のペアのカーニングは残る。
 */
function paintLine(ctx: Canvas2D, op: 'fillText' | 'strokeText', text: string, x: number, y: number, spacing: number) {
  if (!spacing || !text) return ctx[op](text, x, y)
  const align = ctx.textAlign
  const width = lineWidth(ctx, text, spacing)
  const left = x - (align === 'center' ? width / 2 : align === 'right' || align === 'end' ? width : 0)
  ctx.textAlign = 'left'
  let before = ''
  for (const [i, g] of graphemes(text).entries()) {
    const offset = before ? ctx.measureText(before + g).width - ctx.measureText(g).width : 0
    ctx[op](g, left + offset + i * spacing, y)
    before += g
  }
  ctx.textAlign = align
}

function drawText(ctx: Canvas2D, n: TextNode, env: Env) {
  const lines = normalizeLines(n)
  if (lines.length === 0) return
  const x = n.x ?? env.width / 2
  const y = n.y ?? env.height / 2
  const align = n.align ?? 'center'

  ctx.save()
  // 拡大・回転の中心は置いた位置
  applyCommon(ctx, n, { x, y, w: 0, h: 0 }, [x, y])

  if (n.vertical) {
    drawVerticalText(ctx, n, lines, x, y, align, env.scale)
    ctx.restore()
    return
  }

  let size = n.size
  const spacing0 = n.letterSpacing ?? 0
  let spacing = spacing0
  ctx.font = fontString(n, size)
  if (n.shrinkToFit && n.maxWidth !== undefined) {
    const k = shrinkFactor(lines.map((l) => lineWidth(ctx, l.text, spacing0)), n.maxWidth)
    if (k < 1) {
      size = n.size * k
      spacing = spacing0 * k
      ctx.font = fontString(n, size)
    }
  }
  const lineH = size * (n.lineHeight ?? 1.05)
  const top = y - ((lines.length - 1) * lineH) / 2
  ctx.textAlign = align
  ctx.textBaseline = 'middle'

  let remaining = n.visibleChars ?? Infinity
  const visible = lines.map((line) => {
    if (remaining === Infinity) return { x, text: line.text }
    const chars = graphemes(line.text)
    const text = chars.slice(0, Math.max(0, remaining)).join('')
    remaining -= chars.length
    const hidden = lineWidth(ctx, line.text, spacing) - lineWidth(ctx, text, spacing)
    return { text, x: x - hidden * (align === 'center' ? 0.5 : align === 'right' ? 1 : 0) }
  })
  const stroke = n.stroke
  const behind = stroke?.behind ?? true
  const shadowed = (on: boolean) => setShadow(ctx, on ? n.shadow : undefined, env.scale)
  const strokePass = () => {
    if (!stroke) return
    ctx.lineJoin = 'round'
    ctx.lineWidth = stroke.width
    ctx.strokeStyle = stroke.color
    visible.forEach((l, i) => paintLine(ctx, 'strokeText', l.text, l.x, top + i * lineH, spacing))
  }
  const fillPass = () => {
    lines.forEach((l, i) => {
      ctx.fillStyle = lineFill(ctx, l, x, spacing)
      paintLine(ctx, 'fillText', visible[i]!.text, visible[i]!.x, top + i * lineH, spacing)
    })
  }

  if (stroke && behind) {
    // 縁取りを先に（文字の後ろに）描く。影は縁取りの外形から落とす（CSS の drop-shadow と同じ見た目）
    shadowed(true)
    strokePass()
    shadowed(false)
    fillPass()
  } else if (stroke) {
    shadowed(true)
    fillPass()
    shadowed(false)
    strokePass()
  } else {
    shadowed(true)
    fillPass()
  }
  ctx.restore()
}

/**
 * コマ `frame`（0 始まり）を `ctx` に描く。先に下地で全面を塗る。
 * 画像・フォントは `assets`（`loadAssets` が用意する）から取る。
 */
export function drawFrame<P>(
  ctx: Canvas2D,
  comp: Composition<P>,
  props: P,
  frame: number,
  assets: AssetStore,
  options?: FrameDrawOptions,
): void {
  const scale = frameScale(options)
  const env = makeEnv(comp, props, frame, assets, scale)
  const { width, height } = env
  const bg = comp.background ?? '#000000'
  ctx.save()
  if (scale !== 1) ctx.scale(scale, scale)
  ctx.globalAlpha = 1
  ctx.shadowColor = 'transparent'
  ctx.fillStyle = paintOf(ctx, bg, { x: 0, y: 0, w: width, h: height })
  ctx.fillRect(0, 0, width, height)
  for (const node of resolveFrame(comp, props, frame)) drawNode(ctx, node, env)
  ctx.restore()
}

/**
 * コマ `frame` を描く前に、動画の絵をそのコマの時刻に合わせる（非同期）。
 * `drawFrame` の直前に呼ぶ。書き出し（2a）・再生機（2c）の両方が使う入口。
 */
export async function prepareFrame<P>(
  comp: Composition<P>,
  props: P,
  frame: number,
  assets: AssetStore,
  options?: FrameDrawOptions,
): Promise<void> {
  const env = makeEnv(comp, props, frame, assets, frameScale(options))
  const jobs: Promise<void>[] = []
  for (const node of resolveFrame(comp, props, frame)) collectPrepareJobs(node, env, jobs)
  await Promise.all(jobs)
}

function collectPrepareJobs(node: DrawNode, env: Env, jobs: Promise<void>[]): void {
  if (node.type === 'group') {
    const children = () => {
      for (const c of node.children) collectPrepareJobs(c as DrawNode, env, jobs)
    }
    if (!node.view) return children()
    // 描くときと同じ条件で数える（見えない view の中身は、3D の枠も動画の時刻合わせも要らない）。
    const placed = viewPlacement(node.view, env)
    if (placed) atViewScale(env, placed.k, children)
    return
  }
  if (node.type === 'video') {
    const src = env.assets.video(node.src)
    if (!src) return
    const box = boxOf(node, env)
    const t = videoTimeAt(node, node.at ?? 0, env.fps, src.duration)
    const target = { width: Math.max(1, Math.ceil(box.w * env.scale)), height: Math.max(1, Math.ceil(box.h * env.scale)) }
    const copies = env.assets.videoCopies
    const slot = copies ? videoSlot(env, node.src, t) : 0
    jobs.push(slot && copies ? copies.prepare(node.src, slot).then(v => v?.seek(t, target)) : src.seek(t, target))
    return
  }
  if (node.type !== 'model') return
  const slot = env.modelSlot++
  const box = boxOf(node, env)
  const target = { width: Math.max(1, Math.ceil(box.w * env.scale)), height: Math.max(1, Math.ceil(box.h * env.scale)) }
  const time = modelTimeAt(node, node.at ?? 0, env.fps)
  jobs.push(
    (async () => {
      const src = await env.assets.prepareModel?.(node.src, env.frame)
      if (!src) return
      const image = await src.render(time, target, { clip: node.clip, camera: node.camera, light: node.light, color: node.color, loop: node.loop, slot })
      env.assets.setModelImage?.(env.frame, slot, image)
    })(),
  )
}
