// ブラウザー側の `model` loader の試験。three.js を bundle し、headless Chrome で Draco 圧縮の GLBを読む。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { build } from 'esbuild'
import { findChrome, ROOT, runInChrome } from './helpers/chrome.ts'
import { makeDracoGlb } from './helpers/glb.ts'

const PAGE = `<!doctype html><meta charset="utf-8"><title>xinema model loader</title>
<script type="module">
import { createBrowserModelPlatform, GLTFLoader, DRACOLoader, KTX2Loader } from '/bundle.js'
const post = (o) => fetch('/result', { method: 'POST', body: JSON.stringify(o) })
const attached = []
const disposed = []
const setDraco = GLTFLoader.prototype.setDRACOLoader
const setKtx2 = GLTFLoader.prototype.setKTX2Loader
GLTFLoader.prototype.setDRACOLoader = function (loader) {
  attached.push(['draco', Boolean(loader && loader.decoderPaths.js.includes('/draco/'))])
  return setDraco.call(this, loader)
}
GLTFLoader.prototype.setKTX2Loader = function (loader) {
  attached.push(['ktx2', Boolean(loader && loader.transcoderPath === '/basis/' && loader.workerConfig)])
  return setKtx2.call(this, loader)
}
const disposeDraco = DRACOLoader.prototype.dispose
DRACOLoader.prototype.dispose = function () {
  disposed.push('draco')
  return disposeDraco.call(this)
}
const disposeKtx2 = KTX2Loader.prototype.dispose
KTX2Loader.prototype.dispose = function () {
  disposed.push('ktx2')
  return disposeKtx2.call(this)
}
const loadWith = async (options) => {
  const before = attached.length
  const platform = createBrowserModelPlatform(options)
  try {
    await platform.loadModel('/model.glb')
    return attached.slice(before)
  } finally {
    await platform.close?.()
  }
}
try {
  let withoutDecoder = ''
  const plain = createBrowserModelPlatform()
  try {
    await plain.loadModel('/model.glb')
    withoutDecoder = 'loaded'
  } catch (e) {
    withoutDecoder = String(e && e.message || e)
  } finally {
    await plain.close?.()
  }
  const dracoOnly = await loadWith({ dracoDecoderPath: '/draco/' })
  const both = await loadWith({ dracoDecoderPath: '/draco/', ktx2TranscoderPath: '/basis/' })
  await post({ withoutDecoder, dracoOnly, both, disposed })
} catch (e) {
  await post({ error: String(e && e.stack || e) })
}
</script>`

async function bundleBrowserEntry(): Promise<Buffer> {
  const result = await build({
    stdin: {
      contents: `export { createBrowserModelPlatform } from './src/three.ts'
export { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js'
export { DRACOLoader } from 'three/examples/jsm/loaders/DRACOLoader.js'
export { KTX2Loader } from 'three/examples/jsm/loaders/KTX2Loader.js'
`,
      resolveDir: ROOT,
      sourcefile: 'model-browser-entry.ts',
      loader: 'ts',
    },
    bundle: true,
    write: false,
    format: 'esm',
    platform: 'browser',
    target: 'es2022',
    logLevel: 'silent',
  })
  return Buffer.from(result.outputFiles[0]!.contents)
}

const chrome = findChrome()

test(
  'ブラウザーの model loader: Draco 圧縮の GLB を読め、Draco/KTX2 を設定して close で手放す',
  { skip: chrome ? false : 'Chrome が見つからない', timeout: 120_000 },
  async () => {
    const dracoDir = join(ROOT, 'node_modules', 'three', 'examples', 'jsm', 'libs', 'draco', 'gltf')
    const basisDir = join(ROOT, 'node_modules', 'three', 'examples', 'jsm', 'libs', 'basis')
    const [glb, bundle, dracoWrapper, dracoWasm, dracoJs, basisJs, basisWasm] = await Promise.all([
      makeDracoGlb({ grid: 2 }),
      bundleBrowserEntry(),
      readFile(join(dracoDir, 'draco_wasm_wrapper.js')),
      readFile(join(dracoDir, 'draco_decoder.wasm')),
      readFile(join(dracoDir, 'draco_decoder.js')),
      readFile(join(basisDir, 'basis_transcoder.js')),
      readFile(join(basisDir, 'basis_transcoder.wasm')),
    ])
    const got = await runInChrome<{
      error?: string
      withoutDecoder?: string
      dracoOnly?: [string, boolean][]
      both?: [string, boolean][]
      disposed?: string[]
    }>(chrome as string, {
      page: PAGE,
      softwareWebGL: true,
      files: {
        '/bundle.js': { type: 'text/javascript; charset=utf-8', body: bundle },
        '/model.glb': { type: 'model/gltf-binary', body: Buffer.from(glb) },
        '/draco/draco_wasm_wrapper.js': { type: 'text/javascript; charset=utf-8', body: dracoWrapper },
        '/draco/draco_decoder.wasm': { type: 'application/wasm', body: dracoWasm },
        '/draco/draco_decoder.js': { type: 'text/javascript; charset=utf-8', body: dracoJs },
        '/basis/basis_transcoder.js': { type: 'text/javascript; charset=utf-8', body: basisJs },
        '/basis/basis_transcoder.wasm': { type: 'application/wasm', body: basisWasm },
      },
    })
    assert.equal(got.error, undefined, got.error)
    assert.match(got.withoutDecoder ?? '', /DRACOLoader/, 'decoder なしでは Draco 圧縮の GLB を読めない前提になっていない')
    assert.deepEqual(got.dracoOnly, [['draco', true]], 'dracoDecoderPath だけのとき DRACOLoader だけをつなぐ')
    assert.deepEqual(got.both, [['draco', true], ['ktx2', true]], 'Draco/KTX2 の両方を検出済みでつなぐ')
    assert.deepEqual(got.disposed, ['draco', 'draco', 'ktx2'], 'close で作った loader を手放す')
  },
)
