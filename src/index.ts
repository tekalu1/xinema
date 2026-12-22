// xinema の入口（ブラウザーでも Node でも使える部分）。Node 専用は ./node.ts、ブラウザー専用は ./browser.ts。
export { Easing } from './easing.ts'
export type { EasingFunction } from './easing.ts'
export { interpolate } from './interpolate.ts'
export type { Extrapolate, InterpolateOptions } from './interpolate.ts'
export { spring, springDuration, springPosition } from './spring.ts'
export type { SpringConfig, SpringOptions } from './spring.ts'
export { effect, group, image, linearGradient, model, path, radialGradient, rect, seq, series, sound, text, video } from './nodes.ts'
export { audioTracks, volumeSamples } from './audio.ts'
export type { AudioTrack } from './audio.ts'
export type {
  BlendMode,
  Common,
  DrawNode,
  EffectNode,
  GroupView,
  ImageFit,
  ImageNode,
  LinearGradient,
  MaskNode,
  Node,
  Paint,
  PathNode,
  PathStroke,
  RadialGradient,
  RectNode,
  SeqNode,
  SeriesNode,
  SoundNode,
  TextLine,
  TextRun,
  TextNode,
  TextShadow,
  TextStroke,
  VideoFit,
  VideoNode,
  ModelNode,
  ModelCamera,
  ModelLight,
} from './nodes.ts'
export { collectImageSources, collectVideoSources, collectModelSources, composition, compositionFonts, compositionMeta, framesToSeconds, renderTree, resolveFrame, secondsToFrames } from './composition.ts'
export type { Composition, CompositionConfig, CompositionMeta, FontSpec } from './composition.ts'
export { loadAssets, loadAssetsForFrames, videoTimeAt, modelTimeAt } from './assets.ts'
export type { AssetFailure, AssetStore, ImageSource, LoadedAssets, Platform, VideoSource, ModelSource, ModelRenderOptions } from './assets.ts'
export { drawFrame, fitRect, gradientLine, prepareFrame, shrinkFactor } from './draw.ts'
export type { Canvas2D, FrameDrawOptions } from './draw.ts'
