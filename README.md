# xinema

Write video scenes in code. Preview them in the browser and render them to MP4 in Node, from the same Canvas2D drawing code.

A scene is plain TypeScript: a function from props and a frame number to a tree of rects, text, images, video and sound. In the browser the tree is drawn onto a `<canvas>`; in Node it is drawn with Skia ([`@napi-rs/canvas`](https://github.com/Brooooooklyn/canvas)) and piped to ffmpeg. No headless browser is involved.

> **Status:** early development. xinema is not published to npm yet and the API may change.

## Features

- One scene definition for both the browser preview and the Node export
- Browser player (`createPlayer`) and a React `<Preview>` component
- Node export to MP4 with `renderVideo`, with progress callbacks, cancellation (`AbortSignal`) and range rendering (`joinChunks` concatenates the pieces)
- H.264 via NVENC when available, x264 otherwise
- Rects, paths (SVG path shapes with fill, stroke and shadow), text, images, gradients, fonts, video and sound nodes; `seq` / `series` for timing; `interpolate`, `spring` and easing helpers
- Audio mixing into the exported MP4 and Web Audio playback in the browser
- 3D models (`model` node): GLB files (PBR, skeletons, morph targets, Draco, meshopt, KTX2) and built-in shapes, rendered with three.js in the browser and with Dawn (WebGPU) in Node; memory guards for long exports

## Requirements

- Node.js >= 22.16
- `ffmpeg` and `ffprobe` on your `PATH` (Node export only)
- [`@napi-rs/canvas`](https://www.npmjs.com/package/@napi-rs/canvas) (Node export only; install it yourself)
- `react` >= 18 (optional, only for `xinema/react`)
- `three` (optional, only for 3D models) and, for 3D in Node, `webgpu` (Dawn) and a Vulkan driver (see [3D models](#3d-models))

## Installation

xinema is not on npm. The package ships TypeScript sources, which Node refuses to load from `node_modules`, so use it through a bundler or run it from a clone.

Install from GitHub and bundle with your tool of choice (esbuild, Vite, ...):

```sh
npm install github:tekalu1/xinema @napi-rs/canvas
npm install -D esbuild
```

Or clone the repository and work inside it:

```sh
git clone https://github.com/tekalu1/xinema.git
cd xinema
npm ci
```

## Quick start

Define a scene. `seq(90, ...)` draws for 90 frames and passes the local frame number to its child.

```ts
// scene.ts
import { composition, interpolate, seq, text } from 'xinema'

const clamp = { extrapolateLeft: 'clamp', extrapolateRight: 'clamp' } as const

export const hello = composition<{ title: string }>({
  width: 1280,
  height: 720,
  fps: 30,
  duration: 90, // frames (3 seconds)
  background: '#101828',
  fonts: [{ family: 'Inter', src: './fonts/Inter-Bold.ttf' }],
  render: ({ title }) =>
    seq(90, (frame) =>
      text(title, {
        font: 'Inter',
        size: 96,
        opacity: interpolate(frame, [0, 20], [0, 1], clamp),
        translate: [0, interpolate(frame, [0, 20], [40, 0], clamp)],
      }),
    ),
})
```

Fonts are registered through `fonts`; `src` is a URL in the browser and a file path or URL in Node.

### Preview in the browser

```ts
import { createPlayer } from 'xinema/browser'
import { hello } from './scene.ts'

const canvas = document.querySelector('canvas')!
const player = createPlayer(canvas, hello, { title: 'Hello, xinema' }, { loop: true })

await player.ready
player.play()
```

The player also offers `pause()`, `seek(frame)`, `setProps(props)` and `on('frame' | 'play' | 'pause' | 'seek' | 'ended', fn)`.

Assets load progressively, starting with what the current frame needs: the first frame is drawn as soon as its images, videos and fonts are available, and the rest keeps loading in the background (seeking re-prioritizes from the new frame). `player.progress` reports `{ loaded, total }` (3D models load on demand and are not counted), and `preload: { concurrency }` sets how many assets load at once (default 3). During playback the clock never waits for an asset: a missing image or video is drawn with the existing placeholder and filled in when it arrives. `ready` still resolves once every asset has loaded.

With React:

```tsx
import { useRef } from 'react'
import { Preview } from 'xinema/react'
import type { PreviewHandle } from 'xinema/react'
import { hello } from './scene.ts'

const props = { title: 'Hello, xinema' }

export function App() {
  const ref = useRef<PreviewHandle<typeof props>>(null)
  return (
    <>
      <Preview ref={ref} comp={hello} props={props} loop style={{ width: 640 }} />
      <button onClick={() => ref.current?.play()}>Play</button>
    </>
  )
}
```

Keep `comp` stable (a module-level constant or `useMemo`); a new `comp` recreates the player.

### Render to MP4 in Node

```ts
// render.ts
import { renderVideo } from 'xinema/node'
import { hello } from './scene.ts'

await renderVideo(hello, { title: 'Hello, xinema' }, {
  out: 'hello.mp4',
  onProgress: (done, total) => console.log(`${done}/${total}`),
})
```

Bundle and run it (`@napi-rs/canvas` is a native module, so keep it external):

```sh
npx esbuild render.ts --bundle --platform=node --format=esm \
  --external:@napi-rs/canvas --outfile=dist/render.mjs
node dist/render.mjs
```

Inside a clone of this repository no bundling is needed: put `scene.ts` and `render.ts` in the clone and run `node --experimental-strip-types render.ts`.

## 3D models

`model('hero.glb', { clip: 'walk', loop: true })` places a 3D model in a scene. The source is a GLB path or URL, or a built-in shape (`builtin:orb`, `builtin:cube`, `builtin:ring`, `builtin:cone`; set `color`). Inside a `seq` the animation clip starts at the start of the interval. `camera` (`yaw`, `pitch`, `distance`, `fov`) and `light` adjust the view; the camera is fitted to the model by default.

3D lives behind two separate entry points, so scenes without models never load three.js:

```ts
// Browser preview (three.js WebGPURenderer, falls back to WebGL)
import { createPlayer } from 'xinema/browser'
import { createBrowserModelPlatform } from 'xinema/three'
const player = createPlayer(canvas, comp, props, {
  platform: createBrowserModelPlatform({ dracoDecoderPath: '/draco/', ktx2TranscoderPath: '/basis/' }),
})

// Node export (Dawn + SwiftShader)
import { renderVideoWithModels } from 'xinema/node-3d'
await renderVideoWithModels(comp, props, { out: 'out.mp4', memoryLimitBytes: 768 * 1024 * 1024 })
```

Install the optional dependencies you need: `three` for the browser; `three`, `webgpu` and, for Draco or texture and mesh preparation, `@gltf-transform/core`, `@gltf-transform/extensions` and `draco3dgltf` for Draco files, and `@gltf-transform/functions` and `meshoptimizer` for `prepareGlbModel`, in Node.

**Vulkan in Node.** On linux-x64 xinema ships its own software Vulkan driver (SwiftShader, Apache-2.0, under `vendor/swiftshader/`) and selects it automatically; the system only needs the Vulkan loader (`apt install libvulkan1`). On Windows and macOS Dawn uses the native GPU API; if no adapter can be created, the export stops with an error that says what is missing instead of failing silently.

**Memory guards.** Each export creates one renderer and loads each GLB once. A model is loaded when its first frame is prepared and disposed when its interval has ended (a small look-behind window excepted), so only the models visible around the current frame are resident. `measureGlbWeight(bytes)` reads a GLB's triangles and texture pixels and estimates its memory, and `sumModelWeights(weights)` adds up what is visible at the same time; use them to warn before accepting an upload. `prepareGlbModel(bytes, { maxTextureSize, maxTriangles })` (Node) shrinks textures and simplifies meshes. When the estimate of what is resident exceeds `memoryLimitBytes` (default 512 MiB, including a fixed overhead for the renderer), the export throws a `ModelMemoryError` that names the numbers instead of being killed by the OS. See [`docs/specs/app.md`](docs/specs/app.md) for the measured figures.

`renderVideoWithModels` closes its renderer itself. If you build a platform with `createBrowserModelPlatform` or `createNodeModelPlatform`, call `platform.close()` when you are done to release the GPU resources.

`npm run bench:3d` runs a long, heavy 3D export (1,800 frames by default) and prints time and peak memory. It is not part of `npm test`.

## Picture in picture

A `group` with `view` draws its children as a picture of the whole canvas, shrunk into the box and clipped to it: `group(nodes, { view: { x: 40, y: 40, width: 360, height: 202 } })`. `fit` is `'contain'` (default), `'cover'` or `'fill'`. The offscreen buffer is only as large as the box, so a grid of views stays cheap, and blur and shadows inside shrink with the picture. No background is painted; add a `rect` to the children if you need one.

## Audio

Add `sound('./music.mp3', { volume: 0.5 })` to a `seq` (or use `video(src, { muted: false })`). `renderVideo` then mixes the audio and muxes it into the MP4 automatically; pass `audio: false` to disable it, or `audio: 'file.m4a'` to use your own track. In the browser, pass an `AudioContext` as the player's `audio` option (or `<Preview audio>`) and call `audioContext.resume()` from a user gesture. Audio is muted when `playbackRate` is not `1`. Audio loading starts when the player is created, and `play()` holds the clock until the sounds at the current position are decoded (`player.waiting`, `waiting` event), so the picture does not run ahead in silence. Give a sound `wait: false` (music under a narration, say) to start without it; it joins at the current position once decoded. Pass `audioLoad` to share the audio bytes with your own fetches.

## API

Six entry points:

| Import | Contents |
| --- | --- |
| `xinema` | Scene building (`composition`, `seq`, `series`, `group`, `rect`, `text`, `image`, `video`, `sound`, `linearGradient`), `interpolate`, `spring`, `Easing`, `resolveFrame`, `drawFrame`, `loadAssetsForFrames` |
| `xinema/browser` | `createPlayer`, `browserPlatform`, `createBrowserAudio` |
| `xinema/node` | `renderVideo`, `joinChunks`, `renderAudio`, `mixAudio`, `nodePlatform`, `createFrameCanvas` |
| `xinema/react` | `<Preview>` |
| `xinema/three` | `createBrowserModelPlatform`, `measureGlbWeight`, `sumModelWeights`, `ModelMemoryError` |
| `xinema/node-3d` | `renderVideoWithModels`, `createNodeModelPlatform`, `prepareGlbModel`, `measureGlbWeight`, `sumModelWeights`, `ModelMemoryError`, `swiftshaderIcdPath` |

Options are documented in the TSDoc comments in [`src/`](src).

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md).

## Security

See [SECURITY.md](SECURITY.md) for how to report a vulnerability.

## License

[MIT](LICENSE)
