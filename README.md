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

## Requirements

- Node.js >= 22.16
- `ffmpeg` and `ffprobe` on your `PATH` (Node export only)
- [`@napi-rs/canvas`](https://www.npmjs.com/package/@napi-rs/canvas) (Node export only; install it yourself)
- `react` >= 18 (optional, only for `xinema/react`)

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

## Audio

Add `sound('./music.mp3', { volume: 0.5 })` to a `seq` (or use `video(src, { muted: false })`). `renderVideo` then mixes the audio and muxes it into the MP4 automatically; pass `audio: false` to disable it, or `audio: 'file.m4a'` to use your own track. In the browser, pass an `AudioContext` as the player's `audio` option (or `<Preview audio>`) and call `audioContext.resume()` from a user gesture. Audio is muted when `playbackRate` is not `1`.

## API

Four entry points:

| Import | Contents |
| --- | --- |
| `xinema` | Scene building (`composition`, `seq`, `series`, `group`, `rect`, `text`, `image`, `video`, `sound`, `linearGradient`), `interpolate`, `spring`, `Easing`, `resolveFrame`, `drawFrame` |
| `xinema/browser` | `createPlayer`, `browserPlatform`, `createBrowserAudio` |
| `xinema/node` | `renderVideo`, `joinChunks`, `renderAudio`, `mixAudio`, `nodePlatform` |
| `xinema/react` | `<Preview>` |

Options are documented in the TSDoc comments in [`src/`](src).

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md).

## Security

See [SECURITY.md](SECURITY.md) for how to report a vulnerability.

## License

[MIT](LICENSE)
