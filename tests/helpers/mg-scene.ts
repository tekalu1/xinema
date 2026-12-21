// MG の 5 つの表現（重ね方・マスク・字間・線の進み・放射グラデーション）を 200 幅ずつ横に並べた場面。
// ブラウザーと Node の見た目の比較と、PR に貼る画像で共通に使う。
import { composition, group, interpolate, path, radialGradient, rect, seq, text } from '../../src/index.ts'

export const MG_FRAMES = 30
export const PANEL = 200

/** 円（中心 cx,cy・半径 r）の path の書き方。 */
const circle = (cx: number, cy: number, r: number) =>
  `M${cx - r} ${cy}A${r} ${r} 0 1 1 ${cx + r} ${cy}A${r} ${r} 0 1 1 ${cx - r} ${cy}Z`

/** 1 コマ分。`f` は 0〜MG_FRAMES-1（線の進みがこれで動く）。 */
export function mgPanels(f: number) {
  const progress = interpolate(f, [0, MG_FRAMES - 1], [0, 1])
  return [
    // 1. 重ね方: screen（赤 + 緑 → 黄）と multiply（青紫 × 桃 → 暗い紫）
    rect({ x: 20, y: 40, width: 100, height: 100, fill: '#ff0000' }),
    group([rect({ x: 70, y: 90, width: 100, height: 100, fill: '#00ff00' })], { blend: 'screen' }),
    rect({ x: 20, y: 215, width: 160, height: 60, fill: '#8080ff' }),
    group([rect({ x: 100, y: 225, width: 100, height: 40, fill: '#ff8080' })], { blend: 'multiply' }),
    // 2. マスク: 文字の形に切り抜く／円の形を抜く
    rect({
      x: PANEL + 20, y: 30, width: 160, height: 100, fill: '#ff3366',
      mask: text('MG', { font: 'Test', size: 90, x: PANEL + 100, y: 80 }),
    }),
    rect({
      x: PANEL + 20, y: 170, width: 160, height: 100, fill: '#33ccff',
      mask: path(circle(PANEL + 100, 220, 30), { fill: '#fff' }), maskInvert: true,
    }),
    // 3. 字間: なし／+16px
    text('MIX', { font: 'Test', size: 48, x: PANEL * 2 + 100, y: 80 }),
    text('MIX', { font: 'Test', size: 48, x: PANEL * 2 + 100, y: 200, letterSpacing: 16 }),
    // 4. 線の進み: 薄い下書きの線の上を、黄色が始点から伸びる
    path('M620 250C620 50 780 50 780 250', { stroke: { width: 10, color: '#404040' } }),
    path('M620 250C620 50 780 50 780 250', { stroke: { width: 10, color: '#ffd400', progress } }),
    // 5. 放射グラデーション: 塗り（白 → 桃）と縁取り（中心が水色、端が紫）
    path(circle(80, 80, 70), {
      x: PANEL * 4 + 20, y: 20, width: 160, height: 160, viewBox: [160, 160],
      fill: radialGradient([[0, '#ffffff'], [1, '#ff0066']], { center: [0.5, 0.5], radius: 0.7 }),
    }),
    path('M10 60H130', {
      x: PANEL * 4 + 30, y: 190, width: 140, height: 120,
      stroke: { width: 16, color: radialGradient([[0, '#00ffff'], [1, '#ff00ff']], { radius: 0.7 }) },
    }),
  ]
}

export function mgScene(fontSrc: string) {
  return composition<Record<string, never>>({
    width: PANEL * 5,
    height: 300,
    fps: 30,
    duration: MG_FRAMES,
    background: '#202020',
    fonts: [{ family: 'Test', src: fontSrc, weight: 900 }],
    render: () => seq(MG_FRAMES, (f) => group(mgPanels(f))),
  })
}
