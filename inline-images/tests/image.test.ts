import { expect, test } from 'claude-code/testing'

import { fit, fromRead, MAX_BYTES, pngSize, READ_BOX } from '../hooks/image'

// A PNG's signature and IHDR, enough for the size reader: 640 x 320.
const header = (w: number, h: number) => {
  const b = new Uint8Array(24)
  b.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52])
  new DataView(b.buffer).setUint32(16, w)
  new DataView(b.buffer).setUint32(20, h)
  return btoa(String.fromCharCode(...b))
}

test('reads width and height from a PNG header, and refuses anything else', () => {
  expect(pngSize(header(640, 320))).toEqual({ width: 640, height: 320 })
  expect(pngSize(btoa('GIF89a' + '\0'.repeat(20)))).toEqual(null)
})

test('fits a picture in the box, keeping its shape', () => {
  expect(fit({ width: 480, height: 240 }, READ_BOX)).toEqual({ columns: 60, rows: 15 })
  // a tall picture is capped by rows
  expect(fit({ width: 200, height: 2000 }, READ_BOX)).toEqual({ columns: 4, rows: 20 })
  // a narrow viewport shrinks it
  expect(fit({ width: 960, height: 480 }, READ_BOX, 30).columns).toEqual(26)
})

test('takes only PNG reads under the byte cap', () => {
  const png = header(100, 50)
  const read = (type: string, base64 = png) => ({ type: 'image', file: { base64, type, originalSize: 1 } })
  expect(fromRead(read('image/png'), '/a.png')).toEqual({ png, size: { width: 100, height: 50 }, path: '/a.png' })
  expect(fromRead(read('image/jpeg'))).toEqual(null)
  expect(fromRead(read('image/png', 'A'.repeat((MAX_BYTES * 4) / 3 + 8)))).toEqual(null)
  expect(fromRead({ type: 'text', file: {} })).toEqual(null)
})
