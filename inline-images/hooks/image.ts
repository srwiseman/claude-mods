import type { BuiltinToolResults } from 'claude-code'

export type Size = { width: number; height: number }
export type Shot = { png: string; size: Size; path?: string; file?: string; isJpeg?: true } // `file`: a saved copy the terminal reads itself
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

// A Read's picture. Claude Code hands a big PNG over as a JPEG, which only a saved copy can draw.
export const fromRead = (output: unknown, path?: string): Shot | null => {
  const r = output as ReadOut | undefined
  if (!r || r.type !== 'image' || !/^image\/(png|jpeg)$/.test(r.file.type)) return null
  const { base64, dimensions: d } = r.file
  if ((base64.length * 3) / 4 > MAX_BYTES) return null
  const w = d?.originalWidth ?? d?.displayWidth
  const h = d?.originalHeight ?? d?.displayHeight
  const isJpeg = r.file.type === 'image/jpeg'
  const size = w && h ? { width: w, height: h } : isJpeg ? null : pngSize(base64)
  return size ? { png: base64, size, path, ...(isJpeg ? { isJpeg } : {}) } : null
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
// No EXIT trap: macOS's sh can run it from inside a $(...), before the work is done.
export const SHRINK_SCRIPT = `
d=$(mktemp -d) || exit 1
work() {
  base64 -D > "$d/in.png" || return 1
  w=$1
  for pass in 1 2 3 4; do
    sips --resampleWidth "$w" "$d/in.png" --out "$d/out.png" >/dev/null 2>&1 || return 1
    [ "$(wc -c < "$d/out.png")" -le "$2" ] && break
    w=$((w * 3 / 4))
  done
  base64 < "$d/out.png"
}
work "$1" "$2"
code=$?
rm -rf "$d"
exit $code
`

type Run = (argv: string[], init: { stdin: string; timeoutMs: number }) => Promise<{ exitCode: number; stdout: string; isStdoutTruncated: boolean }>

const idOf = (shot: Shot) => `${shot.png.length}:${shot.png.slice(-96)}`

// Remembers what was made under a key. A failure is not kept: a redraw that is overtaken by the next
// one has its work cut off, and the next one has to be able to do it again.
const keep = <T,>(limit = 100) => {
  const done = new Map<string, T>()
  return async (key: string, make: () => Promise<T | null>): Promise<T | null> => {
    const had = done.get(key)
    if (had !== undefined) return had
    const value = await make().catch(() => null)
    if (value !== null) done.set(key, value)
    if (done.size > limit) done.delete(done.keys().next().value!)
    return value
  }
}

// The terminal gets the picture's bytes inline, again on every full repaint, and a long run of them
// can be cut into and spill on the screen as text. So send no more than the box can show. The shape
// in `size` stays the original's. Anything that goes wrong keeps the original picture.
export const shrinker = () => {
  const made = keep<string>()
  return async (run: Run, shot: Shot, max: { columns: number; rows: number }): Promise<Shot> => {
    const width = shrinkWidth(shot, max)
    if (!width) return shot
    const png = await made(`${width}:${idOf(shot)}`, async () => {
      const r = await run(['sh', '-c', SHRINK_SCRIPT, 'shrink', String(width), String(LIGHT_BYTES)], { stdin: shot.png, timeoutMs: 10_000 })
      const out = r.stdout.replace(/\s+/g, '')
      return r.exitCode === 0 && !r.isStdoutTruncated && out.length < shot.png.length && pngSize(out) ? out : null
    })
    return png ? { ...shot, png } : shot
  }
}

// Saves a base64 PNG, or a JPEG made into a PNG with sips, from stdin in the cache folder under its content's hash and prints the path.
// Copies nothing has drawn for 30 days are dropped.
export const SAVE_SCRIPT = `
dir="$HOME/Library/Caches/claude-inline-images"
[ -d "$HOME/Library/Caches" ] || dir="\${XDG_CACHE_HOME:-$HOME/.cache}/claude-inline-images"
mkdir -p "$dir" && chmod 700 "$dir" || exit 1
tmp=$(mktemp "$dir/.new.XXXXXX") || exit 1
work() {
  base64 -d > "$tmp" || return 1
  if [ "$1" = jpeg ]; then
    mv "$tmp" "$tmp.jpg" && sips -s format png "$tmp.jpg" --out "$tmp" >/dev/null 2>&1 || return 1
  fi
  name=$( { shasum -a 256 "$tmp" 2>/dev/null || sha256sum "$tmp"; } | cut -c1-64)
  [ -n "$name" ] && mv -f "$tmp" "$dir/$name.png" && printf %s "$dir/$name.png"
}
work "$1"
code=$?
rm -f "$tmp" "$tmp.jpg"
find "$dir" -type f -name '*.png' -mtime +30 -delete 2>/dev/null
exit $code
`

// A background session's screen is relayed to the terminal, and the relay can reconnect in the middle
// of a picture's bytes: the rest of them then print as text. A path is too short to be cut that way,
// so where the terminal reads files, hand it a saved copy instead. Null when it can't be saved.
export const saver = () => {
  const saved = keep<string>()
  return (run: Run, shot: Shot): Promise<string | null> =>
    saved(idOf(shot), async () => {
      const r = await run(['sh', '-c', SAVE_SCRIPT, 'save', shot.isJpeg ? 'jpeg' : 'png'], { stdin: shot.png, timeoutMs: 10_000 })
      return r.exitCode === 0 && r.stdout.startsWith('/') ? r.stdout.trim() : null
    })
}
