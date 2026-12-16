import type { BuiltinToolResults, Register } from 'claude-code'

import { fit, fromRead, MAX_BYTES, pngSize, READ_BOX, SEND_BOX, type Shot } from './image'

type SendOut = BuiltinToolResults['SendUserFile']

const fileUrl = (p: string) => 'file://' + p.split('/').map(encodeURIComponent).join('/')
const nameOf = (p?: string) => p?.split('/').pop() ?? 'image.png'

// One picture and its clickable path, drawn with the surface's own elements.
const picture = (ui: any, viewport: number | undefined, shot: Shot, max: { columns: number; rows: number }) => {
  const { Box, Text, Image, Link } = ui
  const box = fit(shot.size, max, viewport)
  return (
    <Box key={shot.path ?? shot.png.slice(-16)} flexDirection="column" gap={1} marginLeft={2}>
      <Image source={{ png: shot.png }} columns={box.columns} rows={box.rows} alt={`[image] ${nameOf(shot.path)}`} />
      {shot.path ? (
        <Text dimColor>
          <Link href={fileUrl(shot.path)} label={shot.path} />
        </Text>
      ) : null}
    </Box>
  )
}

export const register: Register = on => {
  // Paths of Read calls, by tool_use_id: the result alone doesn't carry them.
  const readPaths = new Map<string, string>()

  on('tool.call', { tool: 'Read' }, ($, e, next) => {
    readPaths.set(e.tool_use_id, e.file_path)
    if (readPaths.size > 200) readPaths.delete(readPaths.keys().next().value!)
    return next(e)
  })

  // Reads folded into a "Read N files" line: keep the line, add the pictures under it.
  on('ui.render', { component: 'ToolGroup' }, async ($, e, next) => {
    if (e.surface !== 'terminal' || e.props.isExpanded) return next(e)
    const shots = e.props.calls.flatMap(c => {
      if (c.tool !== 'Read' || c.isRunning || c.isErrored || c.isInterrupted) return []
      const s = fromRead(c.output, (c.input as { file_path?: string } | undefined)?.file_path)
      return s ? [s] : []
    })
    if (!shots.length) return next(e)
    const line = await next(e)
    const ui = $.ui.resolve(e)
    const { Box } = ui
    return (
      <Box flexDirection="column" gap={1}>
        {line}
        {shots.map(s => picture(ui, e.viewport?.columns, s, READ_BOX))}
      </Box>
    )
  })

  // A Read drawn as its own row.
  on('ui.render', { component: 'ToolResult' }, async ($, e, next) => {
    if (e.surface !== 'terminal' || e.props.isErrored) return next(e)

    if (e.props.tool === 'Read') {
      const s = fromRead(e.props.output, readPaths.get(e.props.tool_use_id))
      return s ? picture($.ui.resolve(e), e.viewport?.columns, s, READ_BOX) : next(e)
    }

    if (e.props.tool === 'SendUserFile') {
      const out = e.props.output as SendOut | undefined
      const files = (out?.attachments ?? []).filter(
        f => f.isImage && /\.png$/i.test(f.path) && f.path.startsWith('/') && f.pathValidated !== false && f.size <= MAX_BYTES,
      )
      if (!out || !files.length) return next(e)
      const shots: Shot[] = []
      for (const f of files) {
        try {
          const { base64 } = await $.fs.read(f.path, { as: 'bytes' })
          const size = pngSize(base64)
          if (size) shots.push({ png: base64, size, path: f.path })
        } catch {}
      }
      if (!shots.length) return next(e)
      const ui = $.ui.resolve(e)
      const { Box, Text } = ui
      return (
        <Box flexDirection="column" gap={1} marginY={1}>
          {out.caption ? <Text dimColor>{out.caption}</Text> : null}
          {shots.map(s => picture(ui, e.viewport?.columns, s, SEND_BOX))}
        </Box>
      )
    }

    return next(e)
  })
}
