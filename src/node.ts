// Node（Skia: @napi-rs/canvas）で動かすための部分。ブラウザーの側は browser.ts。
import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { createCanvas, GlobalFonts, loadImage, Path2D } from '@napi-rs/canvas'
import type { Composition, FontSpec } from './composition.ts'
import { compositionMeta } from './composition.ts'
import type { Platform, ImageSource, VideoSource } from './assets.ts'
import { loadAssets } from './assets.ts'
import { loadVideoWithFfmpeg } from './video-node.ts'
import type { Canvas2D } from './draw.ts'
import { drawFrame, prepareFrame } from './draw.ts'

// `path` ノードの形は Path2D で解く。ブラウザーには標準であり、Node には無いので Skia のものを同じ名前で使えるようにする。
const scope = globalThis as { Path2D?: unknown }
scope.Path2D ??= Path2D

async function readSource(src: string): Promise<Buffer> {
  if (/^https?:\/\//i.test(src)) {
    const res = await fetch(src)
    if (!res.ok) throw new Error(`${src}: HTTP ${res.status}`)
    return Buffer.from(await res.arrayBuffer())
  }
  return readFile(src.startsWith('file:') ? fileURLToPath(src) : src)
}

/** Node 用の読み込み。画像・フォントの URL は http(s)・`file:`・ファイルのパスを受ける。 */
export const nodePlatform: Platform = {
  async loadImage(src): Promise<ImageSource> {
    return loadImage(await readSource(src))
  },
  async loadFont(font: FontSpec) {
    const key = GlobalFonts.register(await readSource(font.src), font.family)
    if (!key) throw new Error(`フォントを登録できなかった: ${font.src}`)
  },
  async loadVideo(src): Promise<VideoSource> {
    return loadVideoWithFfmpeg(src)
  },
}

/** コマ用の canvas を作る（Skia）。`canvas.data()` で生の画素（RGBA）を取り出せる。 */
export function createFrameCanvas<P>(comp: Composition<P>, props: P) {
  const { width, height } = compositionMeta(comp, props)
  const canvas = createCanvas(width, height)
  return { canvas, ctx: canvas.getContext('2d') as unknown as Canvas2D }
}

export { mixAudio, renderAudio, sampleAt } from './export-audio.ts'
export type { MixedAudio, MixOptions, RenderAudioOptions } from './export-audio.ts'

export { loadAssets, drawFrame, prepareFrame }
export { renderVideo, joinChunks } from './export.ts'
export type { RenderVideoOptions, JoinChunksOptions, Encoder } from './export.ts'
