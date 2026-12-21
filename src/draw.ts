// 描く。Canvas2D の API だけを使うので、ブラウザーの <canvas> でも Node の Skia（@napi-rs/canvas）でも同じコードが動く。
import type { Composition } from './composition.ts'
import { compositionMeta, resolveFrame } from './composition.ts'
import type { DrawNode, ImageNode, LinearGradient, ModelNode, Paint, PathNode, RadialGradient, RectNode, TextNode, VideoNode, Common } from './nodes.ts'
import { pathPieces } from './path-length.ts'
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

/** `cover`・`contain`・`fill` で、素材を枠のどこにどの大きさで置くか。枠の中心に置く。 */
export function fitRect(
  fit: 'cover' | 'contain' | 'fill',
  srcW: number,
  srcH: number,
  box: Box,
): Box {
  if (fit === 'fill') return { ...box }
  const k = fit === 'cover' ? Math.max(box.w / srcW, box.h / srcH) : Math.min(box.w / srcW, box.h / srcH)
  const w = srcW * k
  const h = srcH * k
  return { x: box.x + (box.w - w) / 2, y: box.y + (box.h - h) / 2, w, h }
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
  const scale = c.scale ?? 1
  const rotate = c.rotate ?? 0
  if (scale !== 1 || rotate !== 0) {
    ctx.translate(ox, oy)
    if (rotate !== 0) ctx.rotate((rotate * Math.PI) / 180)
    if (scale !== 1) ctx.scale(scale, scale)
    ctx.translate(-ox, -oy)
  }
  if (c.opacity !== undefined) ctx.globalAlpha *= c.opacity
}

type Env = { width: number; height: number; fps: number; frame: number; modelSlot: number; assets: AssetStore }

function boxOf(n: { x?: number | undefined; y?: number | undefined; width?: number | undefined; height?: number | undefined }, env: Env): Box {
  return { x: n.x ?? 0, y: n.y ?? 0, w: n.width ?? env.width, h: n.height ?? env.height }
}

// Reuse transparent layers per destination, including nested groups. Slot 0 holds the content, slot 1 the mask.
const layers = new WeakMap<Canvas2D, (CanvasRenderingContext2D | undefined)[]>()

function layerFor(ctx: Canvas2D, width: number, height: number, slot = 0) {
  const slots = layers.get(ctx) ?? []
  layers.set(ctx, slots)
  let layer = slots[slot]
  if (!layer || layer.canvas.width !== width || layer.canvas.height !== height) {
    const source = (ctx as unknown as CanvasRenderingContext2D).canvas
    const canvas = source.ownerDocument
      ? source.ownerDocument.createElement('canvas')
      : new (source.constructor as new (w: number, h: number) => HTMLCanvasElement)(width, height)
    if (source.ownerDocument) {
      canvas.width = width
      canvas.height = height
    }
    layer = canvas.getContext('2d', { willReadFrequently: true })!
    slots[slot] = layer
  } else layer.clearRect(0, 0, width, height)
  return layer
}

function drawNode(ctx: Canvas2D, node: DrawNode, env: Env): void {
  const { blur = 0, rgb = 0, grain = 0, glow = 0, blend, mask } = node
  if (!blur && !rgb && !grain && !glow && !blend && !mask) return drawContent(ctx, node, env)

  const { width, height, frame } = env
  const layer = layerFor(ctx, width, height)
  drawContent(layer as unknown as Canvas2D, node, env)
  if (mask) {
    // Draw the mask on its own layer, then keep (or, inverted, remove) the content where the mask has alpha.
    const stencil = layerFor(ctx, width, height, 1)
    drawNode(stencil as unknown as Canvas2D, mask, env)
    layer.save()
    layer.globalCompositeOperation = node.maskInvert ? 'destination-out' : 'destination-in'
    layer.drawImage(stencil.canvas, 0, 0)
    layer.restore()
  }
  if (rgb || grain) {
    const pixels = layer.getImageData(0, 0, width, height)
    const data = pixels.data
    const shift = Math.min(width - 1, Math.round(Math.abs(rgb)))
    let seed = frame + 1
    for (let y = 0; y < height; y++) {
      const start = y * width * 4
      // Read red ahead, blue behind (reverse traversal), before overwriting either.
      for (let x = 0; x < width && shift; x++) {
        const i = start + x * 4
        const j = start + (width - 1 - x) * 4 + 2
        const delta = Math.min(shift, width - 1 - x) * 4
        data[i] = data[i + delta]!
        data[j] = data[j - delta]!
      }
      for (let i = start; grain && i < start + width * 4; i += 4) {
        seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0
        const noise = (seed / 0x100000000 - 0.5) * grain * 2
        for (let c = i; c < i + 3; c++) data[c] = data[c]! + noise
      }
    }
    layer.putImageData(pixels, 0, 0)
  }
  const dest = ctx as unknown as CanvasRenderingContext2D
  dest.save()
  if (blend) dest.globalCompositeOperation = blend === 'add' ? 'lighter' : blend
  if (blur > 0) dest.filter = `blur(${blur}px)`
  dest.drawImage(layer.canvas, 0, 0)
  if (glow > 0) {
    dest.globalCompositeOperation = 'screen'
    dest.globalAlpha *= Math.min(1, glow / 100)
    dest.filter = `blur(${blur + glow / 2}px)`
    dest.drawImage(layer.canvas, 0, 0)
  }
  dest.restore()
}

function drawContent(ctx: Canvas2D, node: DrawNode, env: Env): void {
  switch (node.type) {
    case 'group': {
      ctx.save()
      applyCommon(ctx, node, { x: 0, y: 0, w: env.width, h: env.height })
      for (const c of node.children) drawNode(ctx, c as DrawNode, env)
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

function drawPath(ctx: Canvas2D, n: PathNode, env: Env) {
  const box = boxOf(n, env)
  ctx.save()
  applyCommon(ctx, n, box)
  ctx.translate(box.x, box.y)
  if (n.viewBox) ctx.scale(box.w / n.viewBox[0], box.h / n.viewBox[1])
  const shape = pathOf(n.d)
  const shadow = n.shadow
  if (n.fill !== undefined) {
    if (shadow) {
      ctx.shadowColor = shadow.color
      ctx.shadowBlur = shadow.blur ?? 0
      ctx.shadowOffsetX = shadow.x ?? 0
      ctx.shadowOffsetY = shadow.y ?? 0
    }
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
    const r = fitRect(n.fit ?? 'cover', img.width, img.height, box)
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

function drawVideoNode(ctx: Canvas2D, n: VideoNode, env: Env) {
  const box = boxOf(n, env)
  ctx.save()
  applyCommon(ctx, n, box)
  // 枠で切る（cover ではみ出る分は隠す）
  ctx.beginPath()
  ctx.rect(box.x, box.y, box.w, box.h)
  ctx.clip()
  const src = env.assets.video(n.src)
  const frame = src?.image
  if (src && frame) {
    const r = fitRect(n.fit ?? 'cover', src.width, src.height, box)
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
  const shadow = n.shadow
  const setShadow = (on: boolean) => {
    ctx.shadowColor = on && shadow ? shadow.color : 'transparent'
    ctx.shadowBlur = on && shadow ? (shadow.blur ?? 0) : 0
    ctx.shadowOffsetX = on && shadow ? (shadow.x ?? 0) : 0
    ctx.shadowOffsetY = on && shadow ? (shadow.y ?? 0) : 0
  }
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
    setShadow(true)
    strokePass()
    setShadow(false)
    fillPass()
  } else if (stroke) {
    setShadow(true)
    fillPass()
    setShadow(false)
    strokePass()
  } else {
    setShadow(true)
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
): void {
  const { width, height, fps } = compositionMeta(comp, props)
  const env: Env = { width, height, fps, frame, modelSlot: 0, assets }
  const bg = comp.background ?? '#000000'
  ctx.save()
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
): Promise<void> {
  const { width, height, fps } = compositionMeta(comp, props)
  const env: Env = { width, height, fps, frame, modelSlot: 0, assets }
  const jobs: Promise<void>[] = []
  for (const node of resolveFrame(comp, props, frame)) collectPrepareJobs(node, env, jobs)
  await Promise.all(jobs)
}

function collectPrepareJobs(node: DrawNode, env: Env, jobs: Promise<void>[]): void {
  if (node.type === 'group') {
    for (const c of node.children) collectPrepareJobs(c as DrawNode, env, jobs)
    return
  }
  if (node.type === 'video') {
    const src = env.assets.video(node.src)
    if (!src) return
    const box = boxOf(node, env)
    const t = videoTimeAt(node, node.at ?? 0, env.fps, src.duration)
    jobs.push(src.seek(t, { width: Math.max(1, Math.ceil(box.w)), height: Math.max(1, Math.ceil(box.h)) }))
    return
  }
  if (node.type !== 'model') return
  const slot = env.modelSlot++
  const box = boxOf(node, env)
  const target = { width: Math.max(1, Math.ceil(box.w)), height: Math.max(1, Math.ceil(box.h)) }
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
