// 試験用: 3D の素材（GLB）をコードで作る。置けないライセンスの素材は使わず、形・骨組み・動き・質感を自分で組み立てる。
import { Document, NodeIO } from '@gltf-transform/core'
import { KHRDracoMeshCompression } from '@gltf-transform/extensions'
import { draco } from '@gltf-transform/functions'
import { createCanvas } from '@napi-rs/canvas'
import draco3d from 'draco3dgltf'

/** 質感の PNG（市松模様）。 */
export async function checkerPng(size: number, a = '#ffcc00', b = '#1166ff'): Promise<Uint8Array> {
  const canvas = createCanvas(size, size)
  const ctx = canvas.getContext('2d')
  const cell = Math.max(1, size / 8)
  for (let y = 0; y < 8; y++) {
    for (let x = 0; x < 8; x++) {
      ctx.fillStyle = (x + y) % 2 === 0 ? a : b
      ctx.fillRect(x * cell, y * cell, cell, cell)
    }
  }
  const out = await canvas.encode('png')
  return new Uint8Array(out.buffer, out.byteOffset, out.byteLength)
}

/** 縦横 n 分割の板（2 * n * n 面）。位置は [-0.5, 0.5]。 */
function gridMesh(n: number): { positions: Float32Array; uvs: Float32Array; indices: Uint32Array } {
  const positions = new Float32Array((n + 1) * (n + 1) * 3)
  const uvs = new Float32Array((n + 1) * (n + 1) * 2)
  for (let y = 0; y <= n; y++) {
    for (let x = 0; x <= n; x++) {
      const i = y * (n + 1) + x
      positions.set([x / n - 0.5, 0.5 - y / n, 0], i * 3)
      uvs.set([x / n, y / n], i * 2)
    }
  }
  const indices = new Uint32Array(n * n * 6)
  let k = 0
  for (let y = 0; y < n; y++) {
    for (let x = 0; x < n; x++) {
      const a = y * (n + 1) + x
      const b = a + 1
      const c = a + n + 1
      const d = c + 1
      indices.set([a, c, b, b, c, d], k)
      k += 6
    }
  }
  return { positions, uvs, indices }
}

export type MakeGlbOptions = {
  /** 板の分割数。面は 2 * grid * grid。 */
  grid?: number
  /** 質感の 1 辺（画素）。0 なら質感なし。 */
  texture?: number
  /** 板を 1 本の骨で動かす（Y 軸まわりに回る）クリップを付ける。 */
  animated?: boolean
}

/** 色つきの板の GLB。`animated` なら骨組み（skin）とアニメーションのクリップ（1 秒で 180 度）を持つ。 */
export async function makeGlb(options: MakeGlbOptions = {}): Promise<Uint8Array> {
  const { grid = 4, texture = 0, animated = false } = options
  const doc = new Document()
  const buffer = doc.createBuffer()
  const { positions, uvs, indices } = gridMesh(grid)
  const material = doc.createMaterial('m').setBaseColorFactor([1, 1, 1, 1]).setMetallicFactor(0).setRoughnessFactor(0.8).setDoubleSided(true)
  if (texture > 0) {
    const tex = doc.createTexture('t').setImage(await checkerPng(texture)).setMimeType('image/png')
    material.setBaseColorTexture(tex)
  } else {
    material.setBaseColorFactor([0.2, 0.7, 0.3, 1])
  }
  const prim = doc
    .createPrimitive()
    .setAttribute('POSITION', doc.createAccessor().setType('VEC3').setArray(positions).setBuffer(buffer))
    .setAttribute('TEXCOORD_0', doc.createAccessor().setType('VEC2').setArray(uvs).setBuffer(buffer))
    .setIndices(doc.createAccessor().setType('SCALAR').setArray(indices).setBuffer(buffer))
    .setMaterial(material)
  if (animated) {
    const count = positions.length / 3
    const joints = new Uint16Array(count * 4)
    const weights = new Float32Array(count * 4)
    for (let i = 0; i < count; i++) weights[i * 4] = 1
    prim.setAttribute('JOINTS_0', doc.createAccessor().setType('VEC4').setArray(joints).setBuffer(buffer))
    prim.setAttribute('WEIGHTS_0', doc.createAccessor().setType('VEC4').setArray(weights).setBuffer(buffer))
  }
  const mesh = doc.createMesh('mesh').addPrimitive(prim)
  const node = doc.createNode('plate').setMesh(mesh)
  const scene = doc.createScene('s')
  if (animated) {
    const joint = doc.createNode('joint')
    const skin = doc.createSkin('skin').addJoint(joint).setInverseBindMatrices(
      doc.createAccessor().setType('MAT4').setArray(new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1])).setBuffer(buffer),
    )
    node.setSkin(skin)
    scene.addChild(joint)
    const times = doc.createAccessor().setType('SCALAR').setArray(new Float32Array([0, 1])).setBuffer(buffer)
    const half = Math.SQRT1_2
    const turn = doc.createAccessor().setType('VEC4').setArray(new Float32Array([0, 0, 0, 1, 0, half * 1.0, 0, half])).setBuffer(buffer)
    const sampler = doc.createAnimationSampler().setInput(times).setOutput(turn).setInterpolation('LINEAR')
    const channel = doc.createAnimationChannel().setTargetNode(joint).setTargetPath('rotation').setSampler(sampler)
    doc.createAnimation('turn').addSampler(sampler).addChannel(channel)
  }
  scene.addChild(node)
  doc.getRoot().setDefaultScene(scene)
  return new NodeIO().writeBinary(doc)
}

/** Draco 圧縮した板の GLB。ブラウザー側の decoder の試験に使う。 */
export async function makeDracoGlb(options: MakeGlbOptions = {}): Promise<Uint8Array> {
  const io = new NodeIO().registerExtensions([KHRDracoMeshCompression]).registerDependencies({
    'draco3d.encoder': await draco3d.createEncoderModule(),
  })
  const document = await io.readBinary(await makeGlb(options))
  await document.transform(draco())
  return io.writeBinary(document)
}
