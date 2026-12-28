import { effect, group, image, path, rect, video } from '../../src/index.ts'
import type { Node } from '../../src/index.ts'

export const WIDTH = 240
export const HEIGHT = 136

const fill = '#4060a0'
const full = rect({ x: 0, y: 0, width: WIDTH, height: HEIGHT, fill })
const beyond = rect({ x: -200, y: -200, width: WIDTH + 400, height: HEIGHT + 400, fill })
const wide = rect({ x: -200, y: 0, width: WIDTH + 400, height: HEIGHT, fill })

/** どれも画面の一面が同じ色になる絵。 */
export const edgeCases: Record<string, Node[]> = {
  'ぼかし・画面ちょうど': [group([full], { blur: 6 })],
  'ぼかし・はみ出す': [group([beyond], { blur: 6 })],
  'ぼかし・画像': [image('picture', { x: 0, y: 0, width: WIDTH, height: HEIGHT, blur: 20 })],
  'ぼかし・動画のコマ': [video('movie', { width: WIDTH, height: HEIGHT, blur: 4 })],
  'ぼかし・一筆の図形': [group([path(`M 0 0 H ${WIDTH} V ${HEIGHT} H 0 Z`, { fill })], { blur: 6 })],
  'ぼかし・半透明': [group([full], { blur: 6, opacity: 0.5 })],
  'ぼかし・重ね方': [group([full], { blur: 6, blend: 'multiply' })],
  'ぼかし・マスクの中': [group([group([full], { blur: 6 })], { mask: full })],
  'ぼかし・ぼかしの中': [group([group([full], { blur: 6 })], { blur: 4 })],
  'ぼかし・わずかな寄り': [group([group([full], { blur: 6 })], { scale: 1.005 })],
  'ぼかし・横だけ動く': [group([group([wide], { blur: 6 })], { translate: [-30, 0] })],
  'ぼかし・回転': [group([group([beyond], { blur: 6 })], { rotate: 5 })],
  'ぼかし・view': [group([group([full], { blur: 6 })], { view: { x: 0, y: 0, width: WIDTH, height: HEIGHT } })],
  '光': [group([full], { glow: 40 })],
  'ぼかしと光': [group([full], { blur: 6, glow: 40 })],
  '色ずれ': [group([full], { rgb: 6 })],
  '画面全体のぼかし': [full, effect({ blur: 3 })],
  '画面全体の大きいぼかし': [full, effect({ blur: 24 })],
  '画面全体のにじみ': [full, effect({ bloom: 0.3, bloomRadius: 22 })],
  '画面全体の色ずれ': [full, effect({ chroma: 6 })],
}

export function edgeAssets(picture: { width: number; height: number }) {
  return {
    image: () => picture,
    video: () => ({ image: picture, width: picture.width, height: picture.height, async seek() {}, dispose() {} }),
  }
}

/** 縁の 1 周と中央の、いちばん大きい差。 */
export function edgeGap(data: Uint8Array | Uint8ClampedArray, width: number, height: number) {
  const mid = (Math.floor(height / 2) * width + Math.floor(width / 2)) * 4
  let gap = 0
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x += y === 0 || y === height - 1 ? 1 : width - 1) {
      for (let k = 0; k < 4; k++) gap = Math.max(gap, Math.abs(data[(y * width + x) * 4 + k]! - data[mid + k]!))
    }
  }
  return gap
}
