---
title: 3D models (the model node, renderers, memory guards)
paths:
  - src/three.ts
  - src/node-3d.ts
  - src/three-runtime.ts
  - src/model-weight.ts
  - vendor/swiftshader/
---

## Entry points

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
