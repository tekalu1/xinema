---
title: Text and 3D models
paths:
  - src/nodes.ts
  - src/draw.ts
  - src/index.ts
  - src/three.ts
  - src/node-3d.ts
  - src/three-runtime.ts
  - src/model-weight.ts
  - vendor/swiftshader/
---

## Text

Each `TextLine` in `text(lines, props)` accepts a string, `{ text, color? }` or `{ runs: readonly TextRun[], color? }`. Each run has `text` and an optional `color`. The first specified color wins in this order — run, line, node, white.

`text([{ runs: [{ text: '合計' }, { text: '52頭', color: '#FFE14D' }, { text: 'を救出' }] }], { font: 'Noto Sans JP', size: 64 })`

Newlines inside runs also start new lines. Preview and export draw each line as a whole for alignment, fitting, stroke and shadow. Color changes use the measured width of the preceding text at the final font size. Keep ligatures and combining marks within one run.

## Motion-graphics expressions

All of these are plain props, so a `seq` child function can animate them per frame like `opacity`. They draw with standard Canvas2D only, so the browser canvas and `@napi-rs/canvas` give the same picture (compared by SSIM in `tests/mg-browser.test.ts`).

- `blend`: `'add' | 'screen' | 'multiply' | 'overlay' | 'darken' | 'lighten' | 'color-dodge' | 'color-burn' | 'hard-light' | 'soft-light' | 'difference' | 'exclusion'` on any node. The node (children included) is flattened into one layer and composited once. `add` is `lighter`.
- Under transformed groups, node layers and masks extend to cover the inverse-mapped destination plus filter margins. A layer for a single filled path with only `blur` is then cropped to the transformed path bounds plus the filter spread, keeping the original pixel grid; other content keeps the full layer, as does an upright paste whose scale is within 1% of 1:1 without being exact (the rounded layer size of a reduced scale), where Skia samples a cropped layer differently. A replaced layer is kept for the next request of its size (at most 32 layers and 2^22 pixels in all). Grain repeats on the original frame grid. If the destination fits, the transform is singular, or expansion would exceed 8192 pixels per side, 16 times the frame area or 16,777,216 pixels per surface, layers retain the original frame bounds. Layers also keep the original bounds when their content or mask contains an active `effect`, which needs the frame origin and size. Children inside a `view` draw separately and do not restrict the outer layer. Extreme zoom-outs and layers kept at frame size for effects can still clip.
- `mask` (+ `maskInvert`): a `group`, `rect`, `image`, `text` or `path` whose alpha cuts the node out (`destination-in`, or `destination-out` when inverted). It is drawn in the parent's coordinates: the node's own `translate`, `scale`, `rotate` and `opacity` do not apply to it (give the mask its own), while those of ancestor groups apply to both. A `path` mask needs a `fill`. `seq` is not allowed.
- `view` on `group` (`{ x?, y?, width?, height?, fit? }`): draws the children as a picture of the whole canvas, shrunk into the box and clipped to it (`fit` `contain` by default, `cover`, `fill`). The offscreen buffer is only as large as the visible box, and blur, shadows and inner layers are processed at the reduced scale, so a grid of views stays cheap. No background is painted.
- `letterSpacing` (px, may be negative) on `text`: each grapheme is placed by hand, keeping kerning, so any font works and Safari needs no `ctx.letterSpacing`. It scales with `shrinkToFit` and works with runs, stroke, shadow and `visibleChars`.
- `path.stroke.progress` (0–1): draws the line from its start to that fraction of its total length with `setLineDash`. Several subpaths count one after another. The length comes from `src/path-length.ts` (arcs and curves are flattened), because neither canvas exposes it.
- `radialGradient(stops, { center?, radius?, inner? })` as a `rect` fill or a `path` fill/stroke. Values are fractions of the painted box; `radius` 1 is the half diagonal and `inner` defaults to 0. Text colors stay plain colors.
- `scale`: accepts a number or `[sx, sy]` for non-uniform scaling around `origin`.
- `TextNode.vertical`: stacks graphemes top-to-bottom (multiple lines right-to-left) and rotates dashes and brackets 90° clockwise; supports `align`, `letterSpacing`, `shrinkToFit`, `visibleChars`, `runs`, `stroke` and `shadow`.
- `effect(props)` (`EffectNode`): full-canvas post-processing adjustment layer supporting `blur` (full-canvas filter below 4px; from 4px the blur runs on a 1/2-size layer and from 16px on a 1/4-size layer, then is stretched back), `bloom` (`bloomRadius`, 1/4-res blur + `screen`), `chroma` (`multiply` + `lighter`), `slices` (deterministic horizontal strips), `grain` (6 cached 1/2-res noise tiles at 24fps cadence with `overlay`; on canvases without a document, such as Node, the enlarged tiles are also cached and composited 1:1), `vignette` (cached radial gradient), `flash` (`flashColor`) and `opacity`. Per-node `grain`, `glow` and `rgb` share the same `getImageData`-free Canvas2D path.
- `CompositionConfig.fonts`: accepts a static array or `(props) => readonly FontSpec[]` so only fonts used by the props are loaded.

`rect({ fill: radialGradient([[0, '#fff'], [1, '#f06']], { radius: 0.5 }), blend: 'screen', mask: text('MG', { font, size: 90 }) })`

## Framing images and videos

`focus: [fx, fy]` on `image` and `video` places a picture whose size differs from its box (the overflow of `cover`, the margin of `contain`): 0 aligns the picture's left or top edge with the box, 1 the right or bottom edge. The default `[0.5, 0.5]` centers it. Values are not clamped.

## Sound panning

`sound(src, { pan: (frame) => number })` moves a sound between left (-1) and right (1), counting frames from the start of the sound and joining them linearly like `volume`. Export and preview use the `StereoPannerNode` formula for stereo input (mono sources are upmixed first), values are clamped to -1..1 and non-finite values are centered. Without `pan` the channels are untouched. `video` sound has no pan.

## Audio export

`renderAudio` mixes to stereo floating-point PCM and measures the true peak with ffmpeg's `ebur128`. If it is above -1.5 dBFS, only that export is passed through a lookahead `alimiter` at 4x oversampling; quieter audio is sent to the encoder without a filter, so the pre-encode PCM is unchanged. AAC uses 256 kbps by default with ffmpeg's `fast` coder and intensity stereo, PNS and TNS disabled. The encoded file is measured again and, if its true peak is still above 0 dBFS, the limiter ceiling is lowered and the audio is encoded again up to four times. Export does not fail for peak measurement or a remaining overshoot: it uses the lowest measured result, and if the input peak cannot be measured it falls back to clipping the PCM to ±1. `renderVideo` stream-copies the AAC it generated instead of encoding it again. `joinChunks` also copies AAC input that already covers the video; other audio is encoded once with the same AAC settings and conditional limiting.

## Scaled rendering and selective loading

`drawFrame` and `prepareFrame` accept `{ scale }` (default 1). Node's `createFrameCanvas` takes the same option and returns a canvas of the scaled pixel size. Scene coordinates stay logical; offscreen layers, full-canvas effects, filter radii, video decode targets and model render targets are processed at that pixel size. Shadow blur and offsets are multiplied by `scale` (canvas does not transform them), and grain is the full-size grain reduced to the output, so a scaled frame looks like the full frame downscaled. Scale 1 takes the same path as a call without `scale`.

`loadAssetsForFrames(comp, props, frames, platform)` resolves only the requested in-range frames (deduplicated) and loads fonts plus the images and videos visible there, without scanning the whole timeline. Function children of `seq` are evaluated only on those frames. Models use the same windowed preparation as `loadAssets`; `renderVideo` still uses `loadAssets`, so export output is unchanged.

## 3D models

### Entry points

The `model` node is part of the core scene tree (`model(src, props)` in the `xinema` entry). Drawing it needs a platform that can load models, and those live in two optional entry points so that scenes without models never load three.js or Dawn.

- `xinema/three` (`src/three.ts`): `createBrowserModelPlatform({ dracoDecoderPath, ktx2TranscoderPath, memoryLimitBytes })` for the browser preview. It uses the three.js `WebGPURenderer` (WebGL fallback) and copies each result to a 2D canvas.
- `xinema/node-3d` (`src/node-3d.ts`): `createNodeModelPlatform`, `renderVideoWithModels` and `prepareGlbModel` for Node. It renders with Dawn (the npm package `webgpu`) and exposes `swiftshaderIcdPath()`.
- Both entries re-export `measureGlbWeight`, `sumModelWeights`, `emptyModelWeight`, `ModelMemoryError` and `DEFAULT_MODEL_MEMORY_LIMIT_BYTES`.
- `three`, `webgpu`, `@gltf-transform/*`, `draco3dgltf` and `meshoptimizer` are optional peer dependencies. A missing one produces an error that names it.
- A platform that was created owns a renderer; the caller closes it with `platform.close()` when the export or the player is done. `renderVideoWithModels` does this itself.

## Sources and loading

`src` is a GLB path or URL, or a built-in shape: `builtin:orb`, `builtin:cube`, `builtin:ring`, `builtin:cone` (colored with `color`). GLB files load through `GLTFLoader` with PBR materials, skeletons, morph targets and meshopt. The browser entry attaches a `DRACOLoader` when `dracoDecoderPath` is passed and a `KTX2Loader` when `ktx2TranscoderPath` is passed, and `platform.close()` disposes them. In Node, Draco files are decoded to plain GLB with glTF Transform before loading, and images are decoded with Skia. The clip is chosen by `clip` (name or index, default the first) and played at `time + frame / fps * playbackRate`; `loop` wraps it, otherwise it holds the last pose. A missing clip name is an error.

When a model cannot be loaded, the failure is recorded in `assets.failures` and a placeholder frame (with `alt`) is drawn.

## Memory guards

- One renderer per platform, and each source is loaded once; several nodes with the same source share the geometry and textures and only clone the scene graph and skeleton for each render.
- A model is loaded when its first frame is prepared, not when the assets are loaded. It is disposed when its last interval ended, with a window of 2 frames behind and half a second ahead, so only the models around the current frame are resident.
- `measureGlbWeight(bytes)` reads only the GLB JSON and returns triangles, texture pixels and estimated bytes (geometry, textures counted as RGBA with mips, animation data). `sumModelWeights(weights, overheadBytes)` adds up the models that are visible at the same time.
- `prepareGlbModel(bytes, { maxTextureSize = 2048, maxTriangles })` shrinks textures and, when above `maxTriangles`, welds and simplifies meshes. It is meant to run once at upload time.
- Before each render the runtime sums the estimate of the resident models, the render targets and a fixed renderer overhead (`runtimeOverheadBytes`, default 280 MiB). If it is above `memoryLimitBytes` (default 512 MiB) it throws `ModelMemoryError`, whose message lists the three parts and the option to change.

## Vulkan in Node

On linux-x64 the package ships SwiftShader (the `vk_swiftshader` ICD, Apache-2.0) under `vendor/swiftshader/linux-x64/`, with its license next to it. `createNodeModelPlatform` sets `VK_DRIVER_FILES` and `VK_ICD_FILENAMES` to it unless they are already set, so no GPU is needed; the system must provide the Vulkan loader (`libvulkan1`). On other platforms Dawn uses the native GPU API. If no adapter or device can be created, the error says that Vulkan is missing and what to install.

## Measured figures

Measured with `npm run bench:3d` in a Docker container limited to 4 CPUs and 3 GiB, linux-x64 SwiftShader, 360x640 output, one run at a time, memory limit disabled. The test models are generated in the tests (a textured plate with a skeleton and a clip), not downloaded.

- Node alone is about 120 MiB resident; the renderer with no model adds about 230 MiB, and rendering runs at about 57 frames per second.
- One model with 180,000 triangles and a 2048 texture (estimate 39 MiB): peak 534 MiB, 5.2 frames per second. Four visible at once: peak 740 MiB, 3.2 frames per second.
- One model with 500,000 triangles and a 4096 texture (estimate 133 MiB): peak 835 MiB, 2.4 frames per second. Two visible at once: peak 1,045 MiB, 1.8 frames per second.
- A 1,800 frame export with 12 light models, four visible at once: 72 seconds, peak 592 MiB. The same length with 6 heavy models (180,000 triangles, 2048 texture), three visible at once: 513 seconds, peak 868 MiB.
- Resident memory is about 350 MiB plus 1.6 to 3 times the summed estimate of the visible models, so the defaults (512 MiB including the 280 MiB overhead) keep a 3 GiB container well clear of the limit, and refuse two 4096 textures with 500,000 triangles at the same time.
- The same tests pass on the Windows host GPU; Windows and macOS rendering is otherwise not benchmarked.
## Progressive preview loading

- `createPlayer` and React `Preview` accept `playbackScale` (greater than 0, at most 1, default 1). Set the display size with CSS. Only playback uses the smaller canvas and scaled drawing. Pause and end redraw at full size. Export is unaffected.

The browser player (`src/player.ts`) does not wait for the whole composition before the first frame.

- `loadAssetsProgressively` (`src/progressive.ts`) scans the scene once with `collectAssetSources`, which returns each image and video source with the frame intervals where it is visible. Fonts are queued first, then images and videos nearest to the focused frame, through a worker pool whose size is `preload.concurrency` (default 3). 3D models keep the existing windowed loading in `createModelStore` and are not part of the pool or of the progress count.
- `whenSettled(frame)` resolves when every image and video visible at that frame has loaded or failed; a failure counts as settled and draws the placeholder. The player draws the first frame from it, and `ready` still waits for every asset and for the initial audio decode.
- `Player.progress` is `{ loaded, total }` over fonts, images and videos.
- The browser video platform gives up on a video whose metadata has not arrived after 8 seconds; it counts as a failed source, so it does not keep the first frame waiting.
- Seeks, `play()` and each playback tick call `focus(frame)`, so the loader re-orders the remaining work from the new position.
- During playback the clock never waits: an image or video that is still missing draws the existing placeholder and a coalesced redraw fills it in when it arrives; while video or model preparation is pending, that tick's draw is skipped instead of blocking.
- Audio is decoded nearest-first with a concurrency of 3. `play()` starts the tracks that are decoded, and a track that finishes decoding while playing starts at the current position; an undecoded track stays silent until it arrives instead of holding the clock.
- `destroy()` and `setProps()` abort the pending loads through an `AbortController`; results that arrive after the abort are dropped, and the previous session's videos and models are disposed. `setProps()` keeps the old picture until the new props' assets have loaded, then swaps.
- The Node export path (`renderVideo`) still uses `loadAssets` and draws only after every asset is loaded, so exported output does not change.
