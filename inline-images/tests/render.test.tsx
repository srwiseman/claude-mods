import { expect, test } from 'claude-code/testing'

import { LIGHT_BYTES } from '../hooks/image'

const header = (w: number, h: number) => {
  const b = new Uint8Array(36) // signature, a whole IHDR chunk and padding to a multiple of 3
  b.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52])
  new DataView(b.buffer).setUint32(16, w)
  new DataView(b.buffer).setUint32(20, h)
  b.set([8, 6], 24) // 8-bit RGBA
  return btoa(String.fromCharCode(...b))
}

test('a heavy Read is drawn from the shrunken bytes', async ($, on) => {
  const small = header(720, 360)
  let runs = 0
  on('process.run', () => {
    runs++
    return { value: { exitCode: 0, stdout: small, stderr: '', isStdoutTruncated: false, isStderrTruncated: false } }
  })
  const base64 = header(3200, 1600) + 'A'.repeat(LIGHT_BYTES * 2)
  const ui = await $.ui.mount({
    plugin: 'inline-images',
    surface: 'terminal',
    component: 'ToolResult',
    requestId: 'r1',
    props: {
      tool: 'Read',
      tool_use_id: 't1',
      isErrored: false,
      output: { type: 'image', file: { base64, type: 'image/png', originalSize: base64.length } },
    },
  } as any)
  const image = (await ui.find({ type: 'Image' })) as any
  expect(runs).toBe(1)
  expect(image?.props.source).toEqual({ png: small })
  expect([image?.props.columns, image?.props.rows]).toEqual([60, 15])
  await ui.unmount()
})
