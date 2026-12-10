// GLB の重さ（面の数・質感の画素・推定メモリ）を測る。three を読まずに使える純粋な計算。

export type ModelWeight = {
  readonly triangles: number
  readonly texturePixels: number
  readonly geometryBytes: number
  readonly textureBytes: number
  readonly animationBytes: number
  /** geometryBytes + textureBytes + animationBytes。 */
  readonly estimatedBytes: number
}

export const emptyModelWeight: ModelWeight = {
  triangles: 0,
  texturePixels: 0,
  geometryBytes: 0,
  textureBytes: 0,
  animationBytes: 0,
  estimatedBytes: 0,
}

type Glb = { json: any; bin: Uint8Array }

const u32le = (b: Uint8Array, at: number) => (b[at]! | (b[at + 1]! << 8) | (b[at + 2]! << 16) | (b[at + 3]! << 24)) >>> 0
const u32be = (b: Uint8Array, at: number) => ((b[at]! << 24) | (b[at + 1]! << 16) | (b[at + 2]! << 8) | b[at + 3]!) >>> 0

function parseGlb(bytes: Uint8Array): Glb {
  if (bytes.length < 20 || u32le(bytes, 0) !== 0x46546c67) throw new Error('GLB ではない（magic がありません）')
  if (u32le(bytes, 4) !== 2) throw new Error(`GLB version 2 ではありません (${u32le(bytes, 4)})`)
  const jsonLen = u32le(bytes, 12)
  if (u32le(bytes, 16) !== 0x4e4f534a) throw new Error('GLB の最初の chunk が JSON ではありません')
  const jsonEnd = 20 + jsonLen
  if (bytes.length < jsonEnd + 8) throw new Error('GLB が途中で切れています')
  const json = JSON.parse(new TextDecoder().decode(bytes.subarray(20, jsonEnd)))
  const binLen = u32le(bytes, jsonEnd)
  const binStart = jsonEnd + 8
  if (u32le(bytes, jsonEnd + 4) !== 0x004e4942 || bytes.length < binStart + binLen) throw new Error('GLB の BIN chunk が途中で切れています')
  return { json, bin: bytes.subarray(binStart, binStart + binLen) }
}

function pngSize(b: Uint8Array): [number, number] | undefined {
  if (b.length < 24 || b[0] !== 0x89 || b[1] !== 0x50) return undefined
  return [u32be(b, 16), u32be(b, 20)]
}

function jpegSize(b: Uint8Array): [number, number] | undefined {
  if (b.length < 4 || b[0] !== 0xff || b[1] !== 0xd8) return undefined
  for (let at = 2; at + 9 < b.length;) {
    if (b[at] !== 0xff) { at++; continue }
    const marker = b[at + 1]!
    const len = u32be(b, at + 2) >>> 16
    if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
      return [u32be(b, at + 7) >>> 16, u32be(b, at + 5) >>> 16]
    }
    at += 2 + Math.max(2, len)
  }
  return undefined
}

function webpSize(b: Uint8Array): [number, number] | undefined {
  if (b.length < 30 || new TextDecoder().decode(b.subarray(0, 4)) !== 'RIFF' || new TextDecoder().decode(b.subarray(8, 12)) !== 'WEBP') return undefined
  const kind = new TextDecoder().decode(b.subarray(12, 16))
  if (kind === 'VP8X') return [1 + (b[24]! | (b[25]! << 8) | (b[26]! << 16)), 1 + (b[27]! | (b[28]! << 8) | (b[29]! << 16))]
  if (kind === 'VP8 ') return [b[26]! | ((b[27]! & 0x3f) << 8), b[28]! | ((b[29]! & 0x3f) << 8)]
  if (kind === 'VP8L') {
    const bits = b[21]! | (b[22]! << 8) | (b[23]! << 16) | (b[24]! << 24)
    return [(bits & 0x3fff) + 1, ((bits >> 14) & 0x3fff) + 1]
  }
  return undefined
}

function ktx2Size(b: Uint8Array): [number, number] | undefined {
  const magic = [0xab, 0x4b, 0x54, 0x58, 0x20, 0x32, 0x30, 0xbb, 0x0d, 0x0a, 0x1a, 0x0a]
  if (b.length < 32 || magic.some((v, i) => b[i] !== v)) return undefined
  return [u32le(b, 20), u32le(b, 24)]
}

function imageSize(b: Uint8Array): [number, number] | undefined {
  return pngSize(b) ?? jpegSize(b) ?? webpSize(b) ?? ktx2Size(b)
}

function decodeDataUri(uri: string): Uint8Array | undefined {
  const comma = uri.indexOf(',')
  if (!uri.startsWith('data:') || comma < 0) return undefined
  const meta = uri.slice(5, comma)
  const body = uri.slice(comma + 1)
  try {
    if (meta.endsWith(';base64')) {
      if (typeof Buffer !== 'undefined') return new Uint8Array(Buffer.from(body, 'base64'))
      return Uint8Array.from(atob(body), (c) => c.charCodeAt(0))
    }
    return new TextEncoder().encode(decodeURIComponent(body))
  } catch {
    return undefined
  }
}

function accessorBytes(json: any, index: number, bufferViewBytes: number[]): number {
  const a = json.accessors?.[index]
  if (!a) return 0
  if (a.bufferView === undefined) {
    const component = { 5120: 1, 5121: 1, 5122: 2, 5123: 2, 5125: 4, 5126: 4 }[a.componentType as keyof object] ?? 4
    const items = { SCALAR: 1, VEC2: 2, VEC3: 3, VEC4: 4, MAT2: 4, MAT3: 9, MAT4: 16 }[a.type as keyof object] ?? 1
    return (a.count ?? 0) * component * items
  }
  return bufferViewBytes[a.bufferView] ?? 0
}

/** GLB 1 件の重さを見積もる。読めない画像・外部画像は質感の画素に入らない。 */
export function measureGlbWeight(bytes: Uint8Array): ModelWeight {
  const { json, bin } = parseGlb(bytes)
  const bufferViewBytes = (json.bufferViews ?? []).map((bv: any) => bv?.byteLength ?? 0)
  const geometryAccessors = new Set<number>()
  const animationAccessors = new Set<number>()
  let triangles = 0

  for (const mesh of json.meshes ?? []) {
    for (const p of mesh.primitives ?? []) {
      const mode = p.mode ?? 4
      const count = p.indices !== undefined ? (json.accessors?.[p.indices]?.count ?? 0) : (json.accessors?.[p.attributes?.POSITION]?.count ?? 0)
      if (mode === 4) triangles += Math.floor(count / 3)
      else if (mode === 5 || mode === 6) triangles += Math.max(0, count - 2)
      if (p.indices !== undefined) geometryAccessors.add(p.indices)
      for (const index of Object.values(p.attributes ?? {})) geometryAccessors.add(index as number)
      for (const target of p.targets ?? []) for (const index of Object.values(target)) geometryAccessors.add(index as number)
    }
  }
  for (const skin of json.skins ?? []) if (skin.inverseBindMatrices !== undefined) geometryAccessors.add(skin.inverseBindMatrices)
  for (const animation of json.animations ?? []) {
    for (const sampler of animation.samplers ?? []) {
      if (sampler.input !== undefined) animationAccessors.add(sampler.input)
      if (sampler.output !== undefined) animationAccessors.add(sampler.output)
    }
  }

  let texturePixels = 0
  const images = new Set<number>()
  for (const texture of json.textures ?? []) {
    if (texture.source !== undefined) images.add(texture.source)
    if (texture.extensions?.KHR_texture_basisu?.source !== undefined) images.add(texture.extensions.KHR_texture_basisu.source)
  }
  for (const index of images) {
    const image = json.images?.[index]
    let data: Uint8Array | undefined
    if (image?.bufferView !== undefined) {
      const bv = json.bufferViews?.[image.bufferView]
      if (bv) data = bin.subarray(bv.byteOffset ?? 0, (bv.byteOffset ?? 0) + bv.byteLength)
    } else if (typeof image?.uri === 'string') {
      data = decodeDataUri(image.uri)
    }
    if (!data) continue
    const size = imageSize(data)
    if (size) texturePixels += size[0] * size[1]
  }

  const geometryBytes = [...geometryAccessors].reduce((sum, index) => sum + accessorBytes(json, index, bufferViewBytes), 0)
  const animationBytes = [...animationAccessors].filter((index) => !geometryAccessors.has(index)).reduce((sum, index) => sum + accessorBytes(json, index, bufferViewBytes), 0)
  // 質感は GPU では RGBA に展開され、ミップマップで約 4/3 倍になる。
  const textureBytes = Math.ceil(texturePixels * 4 * (4 / 3))
  return {
    triangles,
    texturePixels,
    geometryBytes,
    textureBytes,
    animationBytes,
    estimatedBytes: geometryBytes + textureBytes + animationBytes,
  }
}

/** 同じ時刻に映るモデルの重さの合計。`extraBytes` には描く先の画素など、利用側の分を足せる。 */
export function sumModelWeights(weights: readonly ModelWeight[], extraBytes = 0): ModelWeight {
  const out = { triangles: 0, texturePixels: 0, geometryBytes: 0, textureBytes: 0, animationBytes: 0, estimatedBytes: extraBytes }
  for (const w of weights) {
    out.triangles += w.triangles
    out.texturePixels += w.texturePixels
    out.geometryBytes += w.geometryBytes
    out.textureBytes += w.textureBytes
    out.animationBytes += w.animationBytes
    out.estimatedBytes += w.estimatedBytes
  }
  return out
}
