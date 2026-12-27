// SVG の path（`d`）を、始点ごとの線に分けて長さを測る。線を描き進める（stroke.progress）ために、
// ブラウザーの canvas にも Skia にも無い「経路の長さ」を、どちらでも同じ値で自前に出す。
// 円弧・S・T は C・Q に直し、曲線は折れ線に刻んで測る。

type Seg =
  | readonly ['L', number, number]
  | readonly ['Q', number, number, number, number]
  | readonly ['C', number, number, number, number, number, number]

type Sub = { sx: number; sy: number; segs: Seg[]; closed: boolean }

/** 1 つの始点から始まる線。`d` は絶対座標に直した書き方、`length` は閉じる線も含めた長さ。 */
export type PathPiece = { readonly d: string; readonly length: number }

const COMMANDS = 'mlhvcsqtaz'
const NUMBER = /[-+]?(?:\d+\.?\d*|\.\d+)(?:[eE][-+]?\d+)?/y
const STEPS = 32

// 円弧の終点の書き方 → 中心の書き方 → 90 度以下の C に刻む。
function arcToCubics(x0: number, y0: number, rx: number, ry: number, rot: number, large: boolean, sweep: boolean, x: number, y: number): Seg[] {
  if (rx === 0 || ry === 0 || (x0 === x && y0 === y)) return [['L', x, y]]
  rx = Math.abs(rx)
  ry = Math.abs(ry)
  const phi = (rot * Math.PI) / 180
  const cos = Math.cos(phi)
  const sin = Math.sin(phi)
  const dx = (x0 - x) / 2
  const dy = (y0 - y) / 2
  const x1 = cos * dx + sin * dy
  const y1 = -sin * dx + cos * dy
  const scale = (x1 * x1) / (rx * rx) + (y1 * y1) / (ry * ry)
  if (scale > 1) {
    rx *= Math.sqrt(scale)
    ry *= Math.sqrt(scale)
  }
  const sign = large === sweep ? -1 : 1
  const num = rx * rx * ry * ry - rx * rx * y1 * y1 - ry * ry * x1 * x1
  const den = rx * rx * y1 * y1 + ry * ry * x1 * x1
  const k = sign * Math.sqrt(Math.max(0, num / den))
  const cx1 = (k * rx * y1) / ry
  const cy1 = (-k * ry * x1) / rx
  const cx = cos * cx1 - sin * cy1 + (x0 + x) / 2
  const cy = sin * cx1 + cos * cy1 + (y0 + y) / 2
  const angle = (ux: number, uy: number, vx: number, vy: number) => Math.atan2(ux * vy - uy * vx, ux * vx + uy * vy)
  const start = angle(1, 0, (x1 - cx1) / rx, (y1 - cy1) / ry)
  let delta = angle((x1 - cx1) / rx, (y1 - cy1) / ry, (-x1 - cx1) / rx, (-y1 - cy1) / ry)
  if (!sweep && delta > 0) delta -= 2 * Math.PI
  if (sweep && delta < 0) delta += 2 * Math.PI
  const n = Math.max(1, Math.ceil(Math.abs(delta) / (Math.PI / 2) - 1e-9))
  const step = delta / n
  const t = (4 / 3) * Math.tan(step / 4)
  const point = (a: number): [number, number] => [
    cx + rx * Math.cos(a) * cos - ry * Math.sin(a) * sin,
    cy + rx * Math.cos(a) * sin + ry * Math.sin(a) * cos,
  ]
  const deriv = (a: number): [number, number] => [
    -rx * Math.sin(a) * cos - ry * Math.cos(a) * sin,
    -rx * Math.sin(a) * sin + ry * Math.cos(a) * cos,
  ]
  const segs: Seg[] = []
  for (let i = 0; i < n; i++) {
    const a0 = start + i * step
    const a1 = a0 + step
    const [px0, py0] = point(a0)
    const [dx0, dy0] = deriv(a0)
    const [px1, py1] = i === n - 1 ? [x, y] : point(a1)
    const [dx1, dy1] = deriv(a1)
    segs.push(['C', px0 + t * dx0, py0 + t * dy0, px1 - t * dx1, py1 - t * dy1, px1, py1])
  }
  return segs
}

function parse(d: string): Sub[] {
  const subs: Sub[] = []
  let cur: Sub | undefined
  let cx = 0
  let cy = 0
  let sx = 0
  let sy = 0
  let lastCtrl: [number, number] | undefined // 直前の C・S の第 2 制御点（S 用）
  let lastQuad: [number, number] | undefined // 直前の Q・T の制御点（T 用）
  let pos = 0
  let cmd = ''
  const skip = () => {
    while (pos < d.length && /[\s,]/.test(d[pos] as string)) pos++
  }
  const num = (): number => {
    skip()
    NUMBER.lastIndex = pos
    const m = NUMBER.exec(d)
    if (!m) throw new Error(`path: 数が読めない (${d})`)
    pos = NUMBER.lastIndex
    return Number(m[0])
  }
  // 円弧のフラグは 1 文字。「0 1」のほか「01」のように続けて書ける。
  const flag = (): boolean => {
    skip()
    const c = d[pos]
    if (c !== '0' && c !== '1') throw new Error(`path: 円弧のフラグが正しくない (${d})`)
    pos++
    return c === '1'
  }
  const open = () => {
    if (!cur) {
      cur = { sx: cx, sy: cy, segs: [], closed: false }
      subs.push(cur)
      sx = cx
      sy = cy
    }
    return cur
  }
  for (;;) {
    skip()
    if (pos >= d.length) break
    const ch = d[pos] as string
    if (/[a-zA-Z]/.test(ch)) {
      if (!COMMANDS.includes(ch.toLowerCase())) throw new Error(`path: 知らない命令 ${ch}`)
      cmd = ch
      pos++
    } else if (!cmd || cmd.toLowerCase() === 'z') throw new Error(`path: 命令が無い (${d})`)
    const rel = cmd === cmd.toLowerCase()
    const lower = cmd.toLowerCase()
    const ox = rel ? cx : 0
    const oy = rel ? cy : 0
    switch (lower) {
      case 'm': {
        const x = ox + num()
        const y = oy + num()
        cx = x
        cy = y
        cur = { sx: x, sy: y, segs: [], closed: false }
        subs.push(cur)
        sx = x
        sy = y
        cmd = rel ? 'l' : 'L' // 続く数は直線
        lastCtrl = lastQuad = undefined
        break
      }
      case 'l': {
        const x = ox + num()
        const y = oy + num()
        open().segs.push(['L', x, y])
        cx = x
        cy = y
        lastCtrl = lastQuad = undefined
        break
      }
      case 'h': {
        const x = ox + num()
        open().segs.push(['L', x, cy])
        cx = x
        lastCtrl = lastQuad = undefined
        break
      }
      case 'v': {
        const y = oy + num()
        open().segs.push(['L', cx, y])
        cy = y
        lastCtrl = lastQuad = undefined
        break
      }
      case 'c': {
        const x1 = ox + num()
        const y1 = oy + num()
        const x2 = ox + num()
        const y2 = oy + num()
        const x = ox + num()
        const y = oy + num()
        open().segs.push(['C', x1, y1, x2, y2, x, y])
        lastCtrl = [x2, y2]
        lastQuad = undefined
        cx = x
        cy = y
        break
      }
      case 's': {
        const x1 = lastCtrl ? 2 * cx - lastCtrl[0] : cx
        const y1 = lastCtrl ? 2 * cy - lastCtrl[1] : cy
        const x2 = ox + num()
        const y2 = oy + num()
        const x = ox + num()
        const y = oy + num()
        open().segs.push(['C', x1, y1, x2, y2, x, y])
        lastCtrl = [x2, y2]
        lastQuad = undefined
        cx = x
        cy = y
        break
      }
      case 'q': {
        const x1 = ox + num()
        const y1 = oy + num()
        const x = ox + num()
        const y = oy + num()
        open().segs.push(['Q', x1, y1, x, y])
        lastQuad = [x1, y1]
        lastCtrl = undefined
        cx = x
        cy = y
        break
      }
      case 't': {
        const x1 = lastQuad ? 2 * cx - lastQuad[0] : cx
        const y1 = lastQuad ? 2 * cy - lastQuad[1] : cy
        const x = ox + num()
        const y = oy + num()
        open().segs.push(['Q', x1, y1, x, y])
        lastQuad = [x1, y1]
        lastCtrl = undefined
        cx = x
        cy = y
        break
      }
      case 'a': {
        const rx = num()
        const ry = num()
        const rot = num()
        const large = flag()
        const sweep = flag()
        const x = ox + num()
        const y = oy + num()
        open().segs.push(...arcToCubics(cx, cy, rx, ry, rot, large, sweep, x, y))
        cx = x
        cy = y
        lastCtrl = lastQuad = undefined
        break
      }
      case 'z': {
        if (cur) cur.closed = true
        cx = sx
        cy = sy
        cur = undefined
        lastCtrl = lastQuad = undefined
        break
      }
    }
  }
  return subs
}

function segLength(x0: number, y0: number, s: Seg): number {
  if (s[0] === 'L') return Math.hypot(s[1] - x0, s[2] - y0)
  let len = 0
  let px = x0
  let py = y0
  for (let k = 1; k <= STEPS; k++) {
    const t = k / STEPS
    const u = 1 - t
    let x: number
    let y: number
    if (s[0] === 'Q') {
      x = u * u * x0 + 2 * u * t * s[1] + t * t * s[3]
      y = u * u * y0 + 2 * u * t * s[2] + t * t * s[4]
    } else {
      x = u * u * u * x0 + 3 * u * u * t * s[1] + 3 * u * t * t * s[3] + t * t * t * s[5]
      y = u * u * u * y0 + 3 * u * u * t * s[2] + 3 * u * t * t * s[4] + t * t * t * s[6]
    }
    len += Math.hypot(x - px, y - py)
    px = x
    py = y
  }
  return len
}

function toPiece(sub: Sub): PathPiece {
  let d = `M${sub.sx} ${sub.sy}`
  let x = sub.sx
  let y = sub.sy
  let length = 0
  for (const s of sub.segs) {
    length += segLength(x, y, s)
    d += ` ${s[0]}${s.slice(1).join(' ')}`
    x = s[s.length - 2] as number
    y = s[s.length - 1] as number
  }
  if (sub.closed) {
    length += Math.hypot(sub.sx - x, sub.sy - y)
    d += ' Z'
  }
  return { d, length }
}

/** 制御点まで含めた保守的な外接枠。曲線の実際の膨らみは制御点の内側にある。 */
export function pathBounds(d: string): readonly [number, number, number, number] | undefined {
  let left = Infinity
  let top = Infinity
  let right = -Infinity
  let bottom = -Infinity
  const add = (x: number, y: number) => {
    left = Math.min(left, x)
    top = Math.min(top, y)
    right = Math.max(right, x)
    bottom = Math.max(bottom, y)
  }
  for (const sub of parse(d)) {
    add(sub.sx, sub.sy)
    for (const seg of sub.segs) {
      for (let i = 1; i < seg.length; i += 2) add(seg[i] as number, seg[i + 1] as number)
    }
  }
  return Number.isFinite(left) ? [left, top, right, bottom] : undefined
}

const cache = new Map<string, readonly PathPiece[]>()

/** path を始点ごとの線に分ける。同じ `d` は覚えておく。 */
export function pathPieces(d: string): readonly PathPiece[] {
  const hit = cache.get(d)
  if (hit) return hit
  const pieces = parse(d).map(toPiece).filter((p) => p.length > 0)
  if (cache.size >= 64) cache.delete(cache.keys().next().value as string)
  cache.set(d, pieces)
  return pieces
}

/** path の全体の長さ（線ごとの長さの和）。 */
export function pathLength(d: string): number {
  return pathPieces(d).reduce((sum, p) => sum + p.length, 0)
}
