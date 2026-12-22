// ブラウザーの <canvas> で動かすための部分。Node の側は node.ts。
export { browserPlatform } from './browser-platform.ts'
export { createBrowserAudio } from './browser-audio.ts'
export type { BrowserAudio, BrowserAudioFailure, BrowserAudioOptions } from './browser-audio.ts'
export { loadAssets, loadAssetsForFrames } from './assets.ts'
export { drawFrame, prepareFrame } from './draw.ts'
export type { FrameDrawOptions } from './draw.ts'
export { createPlayer } from './player.ts'
export type { Player, PlayerAudioOption, PlayerEvent, PlayerListener, PlayerOptions } from './player.ts'
