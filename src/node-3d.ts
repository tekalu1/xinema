// Node での書き出し用の 3D 入口。Dawn（npm webgpu）と、同梱した SwiftShader の Vulkan ICD を使う。
import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { createCanvas, loadImage, ImageData } from '@napi-rs/canvas'
import * as THREE from 'three/webgpu'
import type { Platform } from './assets.ts'
import { nodePlatform } from './node.ts'
import { renderVideo } from './export.ts'
import type { RenderVideoOptions } from './export.ts'
import type { Composition } from './composition.ts'
import { ThreeModelRuntime, type ThreeHost, type ThreeRuntimeOptions } from './three-runtime.ts'
import { measureGlbWeight } from './model-weight.ts'

export { measureGlbWeight, sumModelWeights, emptyModelWeight } from './model-weight.ts'
export type { ModelWeight } from './model-weight.ts'
export { ModelMemoryError, DEFAULT_MODEL_MEMORY_LIMIT_BYTES } from './three-runtime.ts'

/** xinema が同梱する SwiftShader の Vulkan ICD（linux-x64）。それ以外では undefined。 */
export function swiftshaderIcdPath(): string | undefined {
  if (process.platform !== 'linux' || process.arch !== 'x64') return undefined
  return fileURLToPath(new URL('../vendor/swiftshader/linux-x64/vk_swiftshader_icd.json', import.meta.url))
}

async function readSource(src: string): Promise<Uint8Array> {
  if (/^https?:\/\//i.test(src)) {
    const res = await fetch(src)
    if (!res.ok) throw new Error(`${src}: HTTP ${res.status}`)
    return new Uint8Array(await res.arrayBuffer())
  }
  if (src.startsWith('data:')) {
    const comma = src.indexOf(',')
    const body = src.slice(comma + 1)
    return src.slice(5, comma).endsWith(';base64') ? new Uint8Array(Buffer.from(body, 'base64')) : new TextEncoder().encode(decodeURIComponent(body))
  }
  return readFile(src.startsWith('file:') ? fileURLToPath(src) : src)
}

function resolveResource(base: string, uri: string): string {
  if (/^(?:https?:|data:|file:)/i.test(uri)) return uri
  if (/^https?:\/\//i.test(base)) return new URL(uri, base).toString()
  if (base.startsWith('file:')) return new URL(uri, base).toString()
  const slash = Math.max(base.lastIndexOf('/'), base.lastIndexOf('\\'))
  return slash >= 0 ? base.slice(0, slash + 1) + uri : uri
}

async function decodeNodeImage(bytes: Uint8Array) {
  const img = await loadImage(Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength))
  const canvas = createCanvas(img.width, img.height)
  const ctx = canvas.getContext('2d')
  ctx.drawImage(img, 0, 0)
  return { width: img.width, height: img.height, data: ctx.getImageData(0, 0, img.width, img.height).data }
}

function looksDracoCompressed(bytes: Uint8Array): boolean {
  try {
    const len = bytes.length >= 20 ? (bytes[12]! | (bytes[13]! << 8) | (bytes[14]! << 16) | (bytes[15]! << 24)) : 0
    const json = new TextDecoder().decode(bytes.subarray(20, 20 + len))
    return json.includes('KHR_draco_mesh_compression')
  } catch {
    return false
  }
}

/** Draco 圧縮の GLB を、three の GLTFLoader が読めるよう展開する（必要なときだけ decoder を読む）。 */
async function decodeDracoGlb(bytes: Uint8Array): Promise<Uint8Array> {
  if (!looksDracoCompressed(bytes)) return bytes
  try {
    const [{ NodeIO }, { KHRDracoMeshCompression }, draco3d] = await Promise.all([
      import('@gltf-transform/core'),
      import('@gltf-transform/extensions'),
      import('draco3dgltf'),
    ])
    const io = new NodeIO().registerExtensions([KHRDracoMeshCompression]).registerDependencies({
      'draco3d.decoder': await (draco3d as any).createDecoderModule(),
    })
    return await io.writeBinary(await io.readBinary(bytes))
  } catch (error) {
    throw new Error(`Draco 圧縮の GLB を展開できない。@gltf-transform/core・@gltf-transform/extensions・draco3dgltf を入れてください: ${error instanceof Error ? error.message : String(error)}`)
  }
}

type DawnParts = {
  device: GPUDevice
  context: {
    configure(cfg: { format?: GPUTextureFormat }): void
    unconfigure(): void
    getConfiguration(): { format: GPUTextureFormat }
    getCurrentTexture(): GPUTexture
  }
  canvas: { width: number; height: number; style: object; addEventListener(): void; removeEventListener(): void; getContext(): unknown }
  format: GPUTextureFormat
}

async function createDawn(): Promise<DawnParts> {
  if (process.platform === 'linux' && process.arch === 'x64') {
    const icd = swiftshaderIcdPath()
    if (icd) {
      process.env.VK_DRIVER_FILES ??= icd
      process.env.VK_ICD_FILENAMES ??= icd
    }
  }
  let webgpu: typeof import('webgpu')
  try {
    webgpu = await import('webgpu')
  } catch (error) {
    throw new Error(`3D の書き出しには任意依存の webgpu が要ります: ${error instanceof Error ? error.message : String(error)}`)
  }
  Object.assign(globalThis, webgpu.globals)
  const gpu = webgpu.create([])
  Object.defineProperty(globalThis, 'navigator', { value: { gpu, userAgent: 'node' }, configurable: true })
  ;(globalThis as any).self ??= globalThis
  ;(globalThis as any).requestAnimationFrame ??= () => 0
  ;(globalThis as any).cancelAnimationFrame ??= () => {}
  const adapter = await gpu.requestAdapter()
  if (!adapter) {
    const os = process.platform === 'linux' ? 'libvulkan1 を入れてください。xinema 同梱の SwiftShader は linux-x64 で自動で使われます' : 'この OS ではシステムの Vulkan が必要です（同梱の SwiftShader は linux-x64 だけです）'
    throw new Error(`3D の書き出しの Vulkan adapter を作れない。${os}`)
  }
  let device: GPUDevice
  try {
    device = await adapter.requestDevice()
  } catch (error) {
    throw new Error(`3D の書き出しの Vulkan device を作れない: ${error instanceof Error ? error.message : String(error)}`)
  }
  let format: GPUTextureFormat = 'rgba8unorm'
  let texture: GPUTexture | undefined
  let width = 0
  let height = 0
  const context = {
    configure(cfg: { format?: GPUTextureFormat }) {
      format = cfg.format ?? format
    },
    unconfigure() {},
    getConfiguration() {
      return { format }
    },
    getCurrentTexture() {
      if (!texture) {
        width = Math.max(1, parts.canvas.width)
        height = Math.max(1, parts.canvas.height)
        texture = device.createTexture({
          size: [width, height],
          format,
          usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC | GPUTextureUsage.TEXTURE_BINDING,
        })
      }
      return texture
    },
    resetTexture() {
      texture?.destroy()
      texture = undefined
    },
  }
  const parts: DawnParts = {
    device,
    context,
    format,
    canvas: { width: 1, height: 1, style: {}, addEventListener() {}, removeEventListener() {}, getContext: () => context },
  }
  return parts
}

class DawnThreeRenderer {
  private readonly dawn: DawnParts
  private readonly renderer: THREE.WebGPURenderer
  private tail: Promise<void> = Promise.resolve()
  private disposed = false
  private readBuffer?: GPUBuffer
  private readBytes = 0

  private constructor(
    dawn: DawnParts,
    renderer: THREE.WebGPURenderer,
  ) {
    this.dawn = dawn
    this.renderer = renderer
  }

  static async create(): Promise<DawnThreeRenderer> {
    const dawn = await createDawn()
    const renderer = new THREE.WebGPURenderer({ canvas: dawn.canvas as never, device: dawn.device, antialias: false, alpha: true })
    await renderer.init()
    renderer.setPixelRatio(1)
    renderer.outputColorSpace = THREE.SRGBColorSpace
    renderer.toneMapping = THREE.NoToneMapping
    renderer.setClearColor(0x000000, 0)
    return new DawnThreeRenderer(dawn, renderer)
  }

  render(scene: THREE.Scene, camera: THREE.Camera, width: number, height: number): Promise<unknown> {
    const job = this.tail.then(async () => {
      if (this.disposed) throw new Error('3D renderer はもう閉じている')
      const { device, canvas, context } = this.dawn
      canvas.width = width
      canvas.height = height
      this.renderer.setSize(width, height, false)
      ;(context as any).resetTexture?.()
      ;(this.renderer as any)._nodes?.nodeFrame?.update?.()
      this.renderer.render(scene, camera)
      const bytesPerRow = Math.ceil((width * 4) / 256) * 256
      const need = bytesPerRow * height
      if (!this.readBuffer || this.readBytes < need) {
        this.readBuffer?.destroy()
        this.readBytes = need
        this.readBuffer = device.createBuffer({ size: need, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ })
      }
      const encoder = device.createCommandEncoder()
      encoder.copyTextureToBuffer({ texture: context.getCurrentTexture() }, { buffer: this.readBuffer, bytesPerRow }, [width, height])
      device.queue.submit([encoder.finish()])
      await this.readBuffer.mapAsync(GPUMapMode.READ)
      const mapped = new Uint8Array(this.readBuffer.getMappedRange())
      const pixels = new Uint8ClampedArray(width * height * 4)
      for (let y = 0; y < height; y++) pixels.set(mapped.subarray(y * bytesPerRow, y * bytesPerRow + width * 4), y * width * 4)
      this.readBuffer.unmap()
      const bgra = this.dawn.context.getConfiguration().format.startsWith('bgra')
      for (let i = 0; i < pixels.length; i += 4) {
        if (bgra) {
          const b = pixels[i]!
          pixels[i] = pixels[i + 2]!
          pixels[i + 2] = b
        }
        // WebGPU の canvas は premultiplied alpha。ImageData（unpremultiplied）へ直す。
        const a = pixels[i + 3]!
        if (a > 0 && a < 255) for (let k = 0; k < 3; k++) pixels[i + k] = Math.min(255, Math.round(((pixels[i + k] as number) * 255) / a))
      }
      const out = createCanvas(width, height)
      const ctx = out.getContext('2d')
      ctx.putImageData(new ImageData(pixels, width, height), 0, 0)
      return out
    })
    this.tail = job.then(() => {}, () => {})
    return job
  }

  async dispose(): Promise<void> {
    this.disposed = true
    await this.tail
    await this.renderer.dispose()
    this.readBuffer?.destroy()
    this.dawn.device.destroy()
  }
}

/** Node の書き出しで `model` ノードを描く Platform。1 回の書き出しごとに 1 つ作る。 */
export function createNodeModelPlatform(options: ThreeRuntimeOptions & { base?: Platform } = {}): Platform {
  const base = options.base ?? nodePlatform
  let rendererPromise: Promise<DawnThreeRenderer> | undefined
  const host: ThreeHost = {
    readSource,
    resolveResource,
    decodeImage: decodeNodeImage,
    prepareGlb: decodeDracoGlb,
    createRenderer: () => (rendererPromise ??= DawnThreeRenderer.create()),
  }
  const runtime = new ThreeModelRuntime(host, options)
  return {
    loadImage: (src) => base.loadImage(src),
    loadFont: (font) => base.loadFont(font),
    ...(base.loadVideo ? { loadVideo: (src: string) => base.loadVideo!(src) } : {}),
    loadModel: (src) => runtime.loadModel(src),
    close: () => runtime.dispose(),
  }
}

export type RenderVideoWithModelsOptions = RenderVideoOptions & ThreeRuntimeOptions

/** 3D を含む場面を書き出す。`memoryLimitBytes` はこの書き出しだけの 3D メモリ上限。 */
export async function renderVideoWithModels<P>(comp: Composition<P>, props: P, opts: RenderVideoWithModelsOptions): Promise<void> {
  const platform = createNodeModelPlatform({
    memoryLimitBytes: opts.memoryLimitBytes,
    runtimeOverheadBytes: opts.runtimeOverheadBytes,
  })
  try {
    await renderVideo(comp, props, { ...opts, platform })
  } finally {
    await platform.close?.()
  }
}

export type PrepareGlbOptions = {
  /** 質感の幅・高さの上限。既定 2048。 */
  maxTextureSize?: number
  /** 面数の上限。超えたときだけ meshoptimizer で減らす。 */
  maxTriangles?: number
}

/** アップロード時の下ごしらえ: GLB の質感を上限まで縮め、面が多すぎるものは減らす。 */
export async function prepareGlbModel(bytes: Uint8Array, options: PrepareGlbOptions = {}): Promise<Uint8Array> {
  const maxTextureSize = options.maxTextureSize ?? 2048
  const before = measureGlbWeight(bytes)
  let document
  let io
  try {
    const core = await import('@gltf-transform/core')
    io = new core.NodeIO()
    document = await io.readBinary(bytes)
  } catch (error) {
    throw new Error(`prepareGlbModel には @gltf-transform/core が要ります: ${error instanceof Error ? error.message : String(error)}`)
  }

  for (const texture of document.getRoot().listTextures()) {
    const image = texture.getImage()
    if (!image) continue
    try {
      const decoded = await loadImage(Buffer.from(image.buffer, image.byteOffset, image.byteLength))
      const scale = Math.min(1, maxTextureSize / Math.max(decoded.width, decoded.height))
      if (scale >= 1) continue
      const w = Math.max(1, Math.round(decoded.width * scale))
      const h = Math.max(1, Math.round(decoded.height * scale))
      const canvas = createCanvas(w, h)
      canvas.getContext('2d').drawImage(decoded, 0, 0, w, h)
      const mime = texture.getMimeType()
      const out = mime === 'image/jpeg' ? await canvas.encode('jpeg', 0.9) : await canvas.encode('png')
      texture.setImage(new Uint8Array(out.buffer, out.byteOffset, out.byteLength))
      texture.setMimeType(mime === 'image/jpeg' ? 'image/jpeg' : 'image/png')
    } catch {
      // KTX2 など @napi-rs/canvas で読めない質感はそのまま残す
    }
  }

  if (options.maxTriangles && before.triangles > options.maxTriangles) {
    try {
      const [{ weld, simplify, prune }, { MeshoptSimplifier }] = await Promise.all([import('@gltf-transform/functions'), import('meshoptimizer')])
      await document.transform(weld({}), simplify({ simplifier: MeshoptSimplifier, ratio: options.maxTriangles / before.triangles, error: 0.001 }), prune({}))
    } catch (error) {
      throw new Error(`面を減らすには @gltf-transform/functions と meshoptimizer が要ります: ${error instanceof Error ? error.message : String(error)}`)
    }
  }
  return io.writeBinary(document)
}
