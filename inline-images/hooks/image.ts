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
