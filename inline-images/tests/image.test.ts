import { expect, test } from 'claude-code/testing'

import { fit, fromRead, LIGHT_BYTES, MAX_BYTES, pngSize, READ_BOX, saver, shrinker, shrinkWidth } from '../hooks/image'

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

test('takes PNG and sized JPEG reads under the byte cap', () => {
  const png = header(100, 50)
  const read = (type: string, base64 = png) => ({ type: 'image', file: { base64, type, originalSize: 1 } })
  expect(fromRead(read('image/png'), '/a.png')).toEqual({ png, size: { width: 100, height: 50 }, path: '/a.png' })
  expect(fromRead(read('image/jpeg'))).toEqual(null)
  expect(fromRead(read('image/gif'))).toEqual(null)
  const jpeg = { type: 'image', file: { base64: 'AAAA', type: 'image/jpeg', originalSize: 3, dimensions: { originalWidth: 20, originalHeight: 10 } } }
  expect(fromRead(jpeg)).toEqual({ png: 'AAAA', size: { width: 20, height: 10 }, path: undefined, isJpeg: true })
  expect(fromRead(read('image/png', 'A'.repeat((MAX_BYTES * 4) / 3 + 8)))).toEqual(null)
  expect(fromRead({ type: 'text', file: {} })).toEqual(null)
})

const heavy = (w: number, h: number) => ({ png: header(w, h) + 'A'.repeat(LIGHT_BYTES * 2), size: { width: w, height: h } })

test('shrinks only heavy pictures, to the width the box can show', () => {
  expect(shrinkWidth({ png: header(3200, 1600), size: { width: 3200, height: 1600 } }, READ_BOX)).toEqual(null)
  expect(shrinkWidth(heavy(3200, 1600), READ_BOX)).toEqual(720)
  expect(shrinkWidth(heavy(500, 250), READ_BOX)).toEqual(500)
})

const ran = (stdout: string, exitCode = 0) => async () => ({ exitCode, stdout, isStdoutTruncated: false })
const cutOff = async () => {
  throw new Error('aborted')
}

test('sends the smaller picture with its original shape, and makes it once', async () => {
  const small = header(720, 360)
  const shot = heavy(3200, 1600)
  const shrink = shrinker()
  expect(await shrink(ran(small + '\n'), shot, READ_BOX)).toEqual({ png: small, size: shot.size })
  expect((await shrink(cutOff, shot, READ_BOX)).png).toEqual(small)
})

test('keeps the original when shrinking fails, and tries again next time', async () => {
  const shot = heavy(3200, 1600)
  const shrink = shrinker()
  expect(await shrink(ran('', 1), shot, READ_BOX)).toEqual(shot)
  expect(await shrink(cutOff, shot, READ_BOX)).toEqual(shot)
  expect((await shrink(ran(header(720, 360)), shot, READ_BOX)).png).toEqual(header(720, 360))
})

test('saves a picture once, and tries again after a failure', async () => {
  const save = saver()
  expect(await save(cutOff, heavy(3200, 1600))).toEqual(null)
  expect(await save(ran('', 1), heavy(3200, 1600))).toEqual(null)
  expect(await save(ran('/c/a.png'), heavy(3200, 1600))).toEqual('/c/a.png')
  expect(await save(cutOff, heavy(3200, 1600))).toEqual('/c/a.png')
})
