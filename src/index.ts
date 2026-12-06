// xinema の入口（ブラウザーでも Node でも使える部分）。Node 専用は ./node.ts、ブラウザー専用は ./browser.ts。
export { Easing } from './easing.ts'
export type { EasingFunction } from './easing.ts'
export { interpolate } from './interpolate.ts'
export type { Extrapolate, InterpolateOptions } from './interpolate.ts'
export { spring, springDuration, springPosition } from './spring.ts'
export type { SpringConfig, SpringOptions } from './spring.ts'
export { group, image, linearGradient, rect, seq, series, sound, text } from './nodes.ts'
export { audioTracks, volumeSamples } from './audio.ts'
export type { AudioTrack } from './audio.ts'
export type {
  Common,
  DrawNode,
  ImageFit,
  ImageNode,
  LinearGradient,
  Node,
  Paint,
  RectNode,
  SeqNode,
  SeriesNode,
  SoundNode,
  TextLine,
  TextNode,
  TextShadow,
  TextStroke,
} from './nodes.ts'
export { collectImageSources, composition, compositionMeta, framesToSeconds, renderTree, resolveFrame, secondsToFrames } from './composition.ts'
export type { Composition, CompositionConfig, CompositionMeta, FontSpec } from './composition.ts'
export { loadAssets } from './assets.ts'
export type { AssetFailure, AssetStore, ImageSource, LoadedAssets, Platform } from './assets.ts'
export { drawFrame, fitRect, gradientLine, shrinkFactor } from './draw.ts'
export type { Canvas2D } from './draw.ts'
