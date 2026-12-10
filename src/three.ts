// ブラウザーで 3D モデルを描く入口。three.js はこの入口を使うときだけ読まれる。
import * as THREE from 'three/webgpu'
import { KTX2Loader } from 'three/examples/jsm/loaders/KTX2Loader.js'
import { DRACOLoader } from 'three/examples/jsm/loaders/DRACOLoader.js'
import type { Platform } from './assets.ts'
import { browserPlatform } from './browser-platform.ts'
import { ThreeModelRuntime, type ThreeHost, type ThreeRenderer, type ThreeRuntimeOptions } from './three-runtime.ts'

export { measureGlbWeight, sumModelWeights, emptyModelWeight } from './model-weight.ts'
export type { ModelWeight } from './model-weight.ts'
export { ModelMemoryError, DEFAULT_MODEL_MEMORY_LIMIT_BYTES } from './three-runtime.ts'

function decodeInBrowser(bytes: Uint8Array, mimeType = 'image/png') {
  return (async () => {
    const blob = new Blob([bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer], { type: mimeType })
    const bitmap = await createImageBitmap(blob)
    const canvas = document.createElement('canvas')
    canvas.width = bitmap.width
    canvas.height = bitmap.height
    const ctx = canvas.getContext('2d')!
    ctx.drawImage(bitmap, 0, 0)
    bitmap.close()
    return { width: canvas.width, height: canvas.height, data: ctx.getImageData(0, 0, canvas.width, canvas.height).data }
  })()
}

class BrowserThreeRenderer implements ThreeRenderer {
  readonly raw: THREE.WebGPURenderer
  private readonly canvas: HTMLCanvasElement
  private tail: Promise<void> = Promise.resolve()
  private disposed = false

  private constructor(canvas: HTMLCanvasElement, renderer: THREE.WebGPURenderer) {
    this.canvas = canvas
    this.raw = renderer
  }

  static async create(): Promise<BrowserThreeRenderer> {
    const canvas = document.createElement('canvas')
    const renderer = new THREE.WebGPURenderer({ canvas, antialias: false, alpha: true })
    await renderer.init()
    renderer.outputColorSpace = THREE.SRGBColorSpace
    renderer.toneMapping = THREE.NoToneMapping
    renderer.setClearColor(0x000000, 0)
    return new BrowserThreeRenderer(canvas, renderer)
  }

  render(scene: THREE.Scene, camera: THREE.Camera, width: number, height: number): Promise<unknown> {
    const job = this.tail.then(async () => {
      if (this.disposed) throw new Error('3D renderer はもう閉じている')
      this.raw.setPixelRatio(1)
      this.raw.setSize(width, height, false)
      this.raw.render(scene, camera)
      // 同じコマに複数のモデルがあっても前の絵が消えないよう、GPU の画布どうしで写す（CPU への読み出しはしない）。
      const out = document.createElement('canvas')
      out.width = width
      out.height = height
      const ctx = out.getContext('2d')
      if (!ctx) throw new Error('3D の写し先の canvas を作れない')
      ctx.drawImage(this.canvas, 0, 0)
      return out
    })
    this.tail = job.then(() => {}, () => {})
    return job
  }

  async dispose(): Promise<void> {
    this.disposed = true
    await this.tail
    await this.raw.dispose()
  }
}

/** ブラウザーのプレビューで `model` ノードを描く Platform。`createPlayer(..., { platform })` に渡す。 */
export type BrowserModelOptions = ThreeRuntimeOptions & {
  base?: Platform
  /** Draco 圧縮の GLB を読むときの decoder の置き場（three の `examples/jsm/libs/draco/gltf/` を配ったもの）。 */
  dracoDecoderPath?: string
  /** KTX2 の質感を読むときの transcoder の置き場（three の `examples/jsm/libs/basis/` を配ったもの）。 */
  ktx2TranscoderPath?: string
}

export function createBrowserModelPlatform(options: BrowserModelOptions = {}): Platform {
  const base = options.base ?? browserPlatform
  const dracoLoader = options.dracoDecoderPath === undefined ? undefined : new DRACOLoader().setDecoderPath(options.dracoDecoderPath)
  const ktx2Loader = options.ktx2TranscoderPath === undefined ? undefined : new KTX2Loader().setTranscoderPath(options.ktx2TranscoderPath)
  let rendererPromise: Promise<BrowserThreeRenderer> | undefined
  let ktx2SupportPromise: Promise<KTX2Loader> | undefined
  let closePromise: Promise<void> | undefined
  const createRenderer = async (): Promise<BrowserThreeRenderer> => {
    rendererPromise ??= BrowserThreeRenderer.create()
    return rendererPromise
  }
  const host: ThreeHost = {
    async readSource(src) {
      if (src.startsWith('data:')) {
        const res = await fetch(src)
        return new Uint8Array(await res.arrayBuffer())
      }
      const res = await fetch(src)
      if (!res.ok) throw new Error(`${src}: HTTP ${res.status}`)
      return new Uint8Array(await res.arrayBuffer())
    },
    resolveResource(baseSrc, uri) {
      return new URL(uri, baseSrc).toString()
    },
    decodeImage: decodeInBrowser,
    configureLoader: async (loader) => {
      if (dracoLoader) loader.setDRACOLoader(dracoLoader)
      if (ktx2Loader) {
        const ktx2 = ktx2Loader
        ktx2SupportPromise ??= createRenderer().then((renderer) => {
          ktx2.detectSupport(renderer.raw)
          return ktx2
        })
        loader.setKTX2Loader(await ktx2SupportPromise)
      }
    },
    createRenderer,
  }
  const runtime = new ThreeModelRuntime(host, options)
  return {
    loadImage: (src) => base.loadImage(src),
    loadFont: (font) => base.loadFont(font),
    ...(base.loadVideo ? { loadVideo: (src: string) => base.loadVideo!(src) } : {}),
    loadModel: (src) => runtime.loadModel(src),
    close: () => (closePromise ??= (async () => {
      try {
        await runtime.dispose()
      } finally {
        dracoLoader?.dispose()
        ktx2Loader?.dispose()
      }
    })()),
  }
}
