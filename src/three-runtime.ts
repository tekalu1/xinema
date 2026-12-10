// three.js を使った 3D モデルの読み込みと場面の組み立て（ブラウザー・Node で共用）。
import * as THREE from 'three/webgpu'
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js'
import { clone as cloneSkeleton } from 'three/examples/jsm/utils/SkeletonUtils.js'
import { MeshoptDecoder } from 'three/examples/jsm/libs/meshopt_decoder.module.js'
import type { ModelRenderOptions, ModelSource } from './assets.ts'
import { emptyModelWeight, measureGlbWeight, type ModelWeight } from './model-weight.ts'

export class ModelMemoryError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'ModelMemoryError'
  }
}

export type DecodedImage = { width: number; height: number; data: Uint8ClampedArray | Uint8Array }

export type ThreeHost = {
  readSource(src: string): Promise<Uint8Array>
  resolveResource(base: string, uri: string): string
  decodeImage(bytes: Uint8Array, mimeType?: string): Promise<DecodedImage>
  prepareGlb?(bytes: Uint8Array): Promise<Uint8Array>
  /** GLTFLoader に Draco・KTX2 の decoder をつなぐ。返す関数で、読み終えたあとに decoder（worker）を手放す。 */
  configureLoader?(loader: GLTFLoader): Promise<() => void>
  createRenderer(): Promise<ThreeRenderer>
}

export type ThreeRenderer = {
  render(scene: THREE.Scene, camera: THREE.Camera, width: number, height: number): Promise<unknown>
  dispose(): void | Promise<void>
}

export type ThreeRuntimeOptions = {
  memoryLimitBytes?: number
  runtimeOverheadBytes?: number
}

type LoadedModel = {
  kind: 'builtin' | 'glb'
  object: THREE.Object3D
  animations: THREE.AnimationClip[]
  weight: ModelWeight
  dispose(): void
}

type CacheEntry = { promise: Promise<LoadedModel>; refs: number; weight?: ModelWeight }

const DEFAULT_OVERHEAD = 280 * 1024 * 1024
export const DEFAULT_MODEL_MEMORY_LIMIT_BYTES = 512 * 1024 * 1024

function builtinWeight(): ModelWeight {
  return { ...emptyModelWeight, triangles: 2048, geometryBytes: 256 * 1024, estimatedBytes: 256 * 1024 }
}

function makeBuiltin(src: string): LoadedModel {
  const color = '#9aa7ff'
  const material = new THREE.MeshStandardMaterial({ color, roughness: 0.62, metalness: 0.05, flatShading: true })
  const geometry =
    src === 'builtin:cube' ? new THREE.BoxGeometry(0.9, 0.9, 0.9)
    : src === 'builtin:ring' ? new THREE.TorusGeometry(0.52, 0.16, 18, 48)
    : src === 'builtin:cone' ? new THREE.ConeGeometry(0.52, 1, 48)
    : new THREE.SphereGeometry(0.55, 48, 24)
  const mesh = new THREE.Mesh(geometry, material)
  return {
    kind: 'builtin',
    object: mesh,
    animations: [],
    weight: builtinWeight(),
    dispose() {
      geometry.dispose()
      material.dispose()
    },
  }
}

function disposeObject(root: THREE.Object3D): void {
  const geometries = new Set<THREE.BufferGeometry>()
  const materials = new Set<THREE.Material>()
  const textures = new Set<THREE.Texture>()
  root.traverse((obj: any) => {
    if (obj.geometry) geometries.add(obj.geometry)
    for (const m of Array.isArray(obj.material) ? obj.material : obj.material ? [obj.material] : []) {
      materials.add(m)
      for (const v of Object.values(m)) if ((v as any)?.isTexture) textures.add(v as THREE.Texture)
    }
  })
  for (const g of geometries) g.dispose()
  for (const t of textures) t.dispose()
  for (const m of materials) m.dispose()
}

function clipAt(animations: THREE.AnimationClip[], clip: string | number | undefined): THREE.AnimationClip | undefined {
  if (animations.length === 0) return undefined
  if (typeof clip === 'number') return animations[clip]
  if (typeof clip === 'string') return animations.find((c) => c.name === clip)
  return animations[0]
}

function addLights(scene: THREE.Scene, options?: ModelRenderOptions): void {
  const light = options?.light
  scene.add(new THREE.HemisphereLight(light?.sky ?? '#ffffff', light?.ground ?? '#444444', light?.hemisphere ?? 2.0))
  const directional = new THREE.DirectionalLight(light?.sky ?? '#ffffff', light?.directional ?? 2.5)
  directional.color.set(light?.sky ?? '#ffffff')
  const d = light?.direction ?? [1, 2, 1.5]
  directional.position.set(d[0], d[1], d[2])
  scene.add(directional)
}

function fitCamera(object: THREE.Object3D, width: number, height: number, options?: ModelRenderOptions): THREE.PerspectiveCamera {
  const box = new THREE.Box3().setFromObject(object)
  if (box.isEmpty()) box.setFromCenterAndSize(new THREE.Vector3(), new THREE.Vector3(1, 1, 1))
  const size = box.getSize(new THREE.Vector3())
  const center = box.getCenter(new THREE.Vector3())
  const fov = options?.camera?.fov ?? 30
  const vertical = (fov * Math.PI) / 360
  const horizontal = Math.atan(Math.tan(vertical) * (width / height))
  const radiusXZ = Math.hypot(size.x, size.z) / 2
  const distance = (Math.max(size.y / 2 / Math.tan(vertical), radiusXZ / Math.tan(horizontal)) / 0.8 + radiusXZ) * (options?.camera?.distance ?? 1)
  const yaw = ((options?.camera?.yaw ?? 25) * Math.PI) / 180
  const pitch = ((options?.camera?.pitch ?? 10) * Math.PI) / 180
  const cp = Math.cos(pitch)
  const dir = new THREE.Vector3(Math.sin(yaw) * cp, Math.sin(pitch), Math.cos(yaw) * cp).normalize()
  const camera = new THREE.PerspectiveCamera(fov, width / height, Math.max(0.001, distance / 100), Math.max(10, distance * 10))
  camera.position.copy(center.clone().add(dir.multiplyScalar(distance)))
  camera.lookAt(center)
  return camera
}

function dataTexture(THREE_: typeof THREE, img: DecodedImage): THREE.DataTexture {
  const data = img.data instanceof Uint8ClampedArray ? new Uint8Array(img.data.buffer, img.data.byteOffset, img.data.byteLength) : img.data
  const texture = new THREE_.DataTexture(data, img.width, img.height, THREE_.RGBAFormat)
  texture.magFilter = THREE_.LinearFilter
  texture.minFilter = THREE_.LinearMipmapLinearFilter
  texture.generateMipmaps = true
  texture.needsUpdate = true
  return texture
}

async function loadGlb(host: ThreeHost, src: string): Promise<LoadedModel> {
  let bytes = await host.readSource(src)
  const weight = measureGlbWeight(bytes)
  if (host.prepareGlb) bytes = await host.prepareGlb(bytes)
  const loader = new GLTFLoader()
  loader.setMeshoptDecoder(MeshoptDecoder)
  loader.register((parser: any) => {
    const original = parser.loadImageSource.bind(parser)
    parser.loadImageSource = async function (sourceIndex: number, imageLoader: any) {
      if (imageLoader?.isKTX2Loader) return original(sourceIndex, imageLoader)
      const def = this.json.images[sourceIndex]
      let imageBytes: Uint8Array | undefined
      if (def.bufferView !== undefined) {
        const view = await this.getDependency('bufferView', def.bufferView)
        imageBytes = view instanceof Uint8Array ? view : new Uint8Array(view)
      } else if (typeof def.uri === 'string') {
        if (def.uri.startsWith('data:')) {
          const comma = def.uri.indexOf(',')
          const body = def.uri.slice(comma + 1)
          imageBytes = def.uri.slice(5, comma).endsWith(';base64')
            ? new Uint8Array(typeof Buffer !== 'undefined' ? Buffer.from(body, 'base64') : Uint8Array.from(atob(body), (c) => c.charCodeAt(0)).buffer)
            : new TextEncoder().encode(decodeURIComponent(body))
        } else {
          imageBytes = await host.readSource(host.resolveResource(src, def.uri))
        }
      }
      if (!imageBytes) throw new Error(`GLB の画像 ${sourceIndex} を読めない`)
      return dataTexture(THREE, await host.decodeImage(imageBytes, def.mimeType))
    }
    return { name: 'xinema_image_source' }
  })
  const release = (await host.configureLoader?.(loader)) ?? (() => {})
  const array = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer
  let gltf
  try {
    gltf = await loader.parseAsync(array, '')
  } finally {
    release()
  }
  gltf.scene.userData.modelWeight = weight
  return {
    kind: 'glb',
    object: gltf.scene,
    animations: gltf.animations ?? [],
    weight,
    dispose: () => disposeObject(gltf.scene),
  }
}

export class ThreeModelRuntime {
  private readonly host: ThreeHost
  private readonly options: ThreeRuntimeOptions
  private readonly entries = new Map<string, CacheEntry>()
  private rendererPromise: Promise<ThreeRenderer> | undefined
  private disposed = false
  private readonly targetBytes = new Map<string, number>()

  constructor(
    host: ThreeHost,
    options: ThreeRuntimeOptions = {},
  ) {
    this.host = host
    this.options = options
  }

  loadModel(src: string): Promise<ModelSource> {
    if (this.disposed) return Promise.reject(new Error('3D runtime はもう閉じている'))
    let entry = this.entries.get(src)
    if (!entry) {
      const promise = src.startsWith('builtin:') ? Promise.resolve(makeBuiltin(src)) : loadGlb(this.host, src)
      entry = { promise, refs: 0 }
      void promise.then((model) => {
        if (entry) entry.weight = model.weight
      })
      promise.catch(() => this.entries.delete(src))
      this.entries.set(src, entry)
    }
    entry.refs++
    return entry.promise.then((model) => new RuntimeModelSource(this, src, model))
  }

  async renderModel(src: string, model: LoadedModel, seconds: number, target: { width: number; height: number }, options: ModelRenderOptions = {}): Promise<unknown> {
    if (this.disposed) throw new Error('3D runtime はもう閉じている')
    const width = Math.max(1, Math.ceil(target.width))
    const height = Math.max(1, Math.ceil(target.height))
    const key = `${src}:${options.slot ?? 0}`
    this.targetBytes.set(key, width * height * 4)
    this.checkMemory()
    const renderer = await this.renderer()
    const root = model.kind === 'glb' ? cloneSkeleton(model.object) : model.object.clone(true)
    if (model.kind === 'builtin') {
      root.traverse((obj: any) => {
        if (obj.material) obj.material = obj.material.clone()
      })
      const mesh = root as THREE.Mesh
      const material = mesh.material as THREE.MeshStandardMaterial
      material.color.set(options.color ?? '#9aa7ff')
    }
    const scene = new THREE.Scene()
    addLights(scene, options)
    scene.add(root)
    const clip = clipAt(model.animations, options.clip)
    if (options.clip !== undefined && !clip) throw new Error(`model: clip ${JSON.stringify(options.clip)} が見つからない`)
    if (clip) {
      const mixer = new THREE.AnimationMixer(root)
      const action = mixer.clipAction(clip)
      action.play()
      const duration = clip.duration
      const t = options.loop && duration > 0 ? ((seconds % duration) + duration) % duration : Math.min(Math.max(seconds, 0), duration)
      mixer.setTime(t)
    }
    const camera = fitCamera(root, width, height, options)
    try {
      return await renderer.render(scene, camera, width, height)
    } finally {
      // geometry・質感は元のモデルと共有するので、ここでは Object3D の枝だけを捨てる。
      scene.remove(root)
      // 組み込みの形は色を変えるため材質を 1 回ごとに複製している。複製の分は GPU 側の資源ごと捨てる。
      if (model.kind === 'builtin') ((root as THREE.Mesh).material as THREE.Material).dispose()
    }
  }

  private renderer(): Promise<ThreeRenderer> {
    this.rendererPromise ??= this.host.createRenderer()
    return this.rendererPromise
  }

  private activeModelBytes(): number {
    let sum = 0
    for (const entry of this.entries.values()) sum += entry.weight?.estimatedBytes ?? 0
    for (const bytes of this.targetBytes.values()) sum += bytes
    return sum
  }

  checkMemory(extra: ModelWeight = emptyModelWeight): void {
    const limit = this.options.memoryLimitBytes ?? DEFAULT_MODEL_MEMORY_LIMIT_BYTES
    if (!Number.isFinite(limit) || limit <= 0) return
    const overhead = this.rendererPromise ? (this.options.runtimeOverheadBytes ?? DEFAULT_OVERHEAD) : 0
    const targets = this.activeModelBytes()
    const estimated = overhead + targets + extra.estimatedBytes
    if (estimated > limit) {
      throw new ModelMemoryError(
        `3D の推定メモリ ${Math.ceil(estimated / 1048576)} MiB が上限 ${Math.ceil(limit / 1048576)} MiB を超えた` +
          `（ランタイム ${Math.ceil(overhead / 1048576)} MiB、読み込み済みのモデルと描く先 ${Math.ceil(targets / 1048576)} MiB、追加分 ${Math.ceil(extra.estimatedBytes / 1048576)} MiB）。` +
          'モデルを減らすか、質感・面を下ごしらえで小さくするか、memoryLimitBytes を見直してください',
      )
    }
  }

  release(src: string): void {
    for (const key of [...this.targetBytes.keys()]) if (key.startsWith(`${src}:`)) this.targetBytes.delete(key)
    const entry = this.entries.get(src)
    if (!entry) return
    entry.refs--
    if (entry.refs > 0) return
    this.entries.delete(src)
    void entry.promise.then((model) => model.dispose(), () => {})
  }

  async dispose(): Promise<void> {
    if (this.disposed) return
    this.disposed = true
    const entries = [...this.entries.values()]
    this.entries.clear()
    await Promise.all(entries.map((entry) => entry.promise.then((m) => m.dispose(), () => {})))
    if (this.rendererPromise) await (await this.rendererPromise.catch(() => undefined))?.dispose?.()
  }
}

class RuntimeModelSource implements ModelSource {
  private readonly runtime: ThreeModelRuntime
  private readonly src: string
  private readonly model: LoadedModel

  constructor(
    runtime: ThreeModelRuntime,
    src: string,
    model: LoadedModel,
  ) {
    this.runtime = runtime
    this.src = src
    this.model = model
  }

  render(seconds: number, target: { width: number; height: number }, options: ModelRenderOptions = {}): Promise<unknown> {
    this.runtime.checkMemory(this.model.weight)
    return this.runtime.renderModel(this.src, this.model, seconds, target, options)
  }

  dispose(): void {
    this.runtime.release(this.src)
  }
}
