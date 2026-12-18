import type { BuiltinToolResults } from 'claude-code'

export type Size = { width: number; height: number }
export type Shot = { png: string; size: Size; path?: string }
type ReadOut = BuiltinToolResults['Read']

export const READ_BOX = { columns: 60, rows: 20 }
export const SEND_BOX = { columns: 90, rows: 32 }
export const MAX_BYTES = 2 * 1024 * 1024 // the Image element's byte cap
const CELL_ASPECT = 2 // a cell is about twice as tall as it is wide

// Width and height from a PNG's IHDR, read straight out of the base64.
export const pngSize = (b64: string): Size | null => {
  const bin = atob(b64.slice(0, 32))
  if (bin.slice(1, 4) !== 'PNG') return null
  const u32 = (at: number) =>
    ((bin.charCodeAt(at) << 24) | (bin.charCodeAt(at + 1) << 16) | (bin.charCodeAt(at + 2) << 8) | bin.charCodeAt(at + 3)) >>> 0
  return { width: u32(16), height: u32(20) }
}

// Fit the picture in at most max cells, keeping its shape.
export const fit = ({ width, height }: Size, max: { columns: number; rows: number }, viewport?: number) => {
  const maxCols = Math.max(10, Math.min(max.columns, (viewport ?? max.columns + 4) - 4))
  let columns = Math.min(maxCols, Math.max(1, Math.round(width / 8)))
  let rows = Math.max(1, Math.round((columns * height) / width / CELL_ASPECT))
  if (rows > max.rows) {
    rows = max.rows
    columns = Math.max(1, Math.round((rows * CELL_ASPECT * width) / height))
  }
  return { columns: Math.min(columns, 255), rows: Math.min(rows, 255) }
}

export const fromRead = (output: unknown, path?: string): Shot | null => {
  const r = output as ReadOut | undefined
  if (!r || r.type !== 'image' || r.file.type !== 'image/png') return null
  const { base64, dimensions: d } = r.file
  if ((base64.length * 3) / 4 > MAX_BYTES) return null
  const w = d?.originalWidth ?? d?.displayWidth
  const h = d?.originalHeight ?? d?.displayHeight
  const size = w && h ? { width: w, height: h } : pngSize(base64)
  return size ? { png: base64, size, path } : null
}

export const LIGHT_BYTES = 256 * 1024 // a picture this small is sent as it is
const PX_PER_COLUMN = 12 // sharp enough on a high-density screen

const decodedBytes = (b64: string) => (b64.length * 3) / 4

// The pixel width worth sending for a picture drawn in this box, or null when it is light already.
export const shrinkWidth = (shot: Shot, max: { columns: number; rows: number }): number | null => {
  if (decodedBytes(shot.png) <= LIGHT_BYTES) return null
  return Math.min(shot.size.width, fit(shot.size, max).columns * PX_PER_COLUMN)
}

// Reads base64 PNG on stdin, writes a narrower one as base64 on stdout. $1 is the width, $2 the
// size to get under: each pass that is still over it goes a quarter narrower, four passes at most.
export const SHRINK_SCRIPT = `
d=$(mktemp -d) || exit 1
trap 'rm -rf "$d"' EXIT
base64 -D > "$d/in.png" || exit 1
w=$1
for pass in 1 2 3 4; do
  sips --resampleWidth "$w" "$d/in.png" --out "$d/out.png" >/dev/null 2>&1 || exit 1
  [ "$(wc -c < "$d/out.png")" -le "$2" ] && break
  w=$((w * 3 / 4))
done
base64 < "$d/out.png"
`

type Run = (argv: string[], init: { stdin: string; timeoutMs: number }) => Promise<{ exitCode: number; stdout: string; isStdoutTruncated: boolean }>

// The terminal gets the picture's bytes inline, again on every full repaint, and a long run of them
// can be cut into and spill on the screen as text. So send no more than the box can show. The shape
// in `size` stays the original's. Anything that goes wrong keeps the original picture.
export const shrinker = (run: Run) => {
  const cache = new Map<string, Promise<string>>()
  return async (shot: Shot, max: { columns: number; rows: number }): Promise<Shot> => {
    const width = shrinkWidth(shot, max)
    if (!width) return shot
    const key = `${width}:${shot.png.length}:${shot.png.slice(-96)}`
    let png = cache.get(key)
    if (!png) {
      png = run(['sh', '-c', SHRINK_SCRIPT, 'shrink', String(width), String(LIGHT_BYTES)], { stdin: shot.png, timeoutMs: 10_000 })
        .then(r => {
          const out = r.stdout.replace(/\s+/g, '')
          return r.exitCode === 0 && !r.isStdoutTruncated && out.length < shot.png.length && pngSize(out) ? out : shot.png
        })
        .catch(() => shot.png)
      cache.set(key, png)
      if (cache.size > 100) cache.delete(cache.keys().next().value!)
    }
    return { ...shot, png: await png }
  }
}
