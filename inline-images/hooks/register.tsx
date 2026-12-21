import type { BuiltinToolResults, Register } from 'claude-code'

import { fit, fromRead, MAX_BYTES, pngSize, READ_BOX, saver, SEND_BOX, shrinker, type Shot } from './image'

type SendOut = BuiltinToolResults['SendUserFile']

const fileUrl = (p: string) => 'file://' + p.split('/').map(encodeURIComponent).join('/')
const nameOf = (p?: string) => p?.split('/').pop() ?? 'image.png'

// One picture and its clickable path, drawn with the surface's own elements.
const picture = (ui: any, viewport: number | undefined, shot: Shot, max: { columns: number; rows: number }) => {
  const { Box, Text, Image, Link } = ui
  const box = fit(shot.size, max, viewport)
  return (
    <Box key={shot.path ?? shot.png.slice(-16)} flexDirection="column" gap={1} marginLeft={2}>
      <Image source={shot.file ? { file: shot.file, format: 'png' } : { png: shot.png }} columns={box.columns} rows={box.rows} alt={`[image] ${nameOf(shot.path)}`} />
      {shot.path ? (
        <Text dimColor>
          <Link href={fileUrl(shot.path)} label={shot.path} />
        </Text>
      ) : null}
    </Box>
  )
}

// One cache each for the module, so a redraw names the same picture and the terminal is sent nothing new.
const shrink = shrinker()
const save = saver()

// The picture as the terminal should get it: a path where it can read one, else no more bytes than
// the box can show, and null when it can't be drawn. The variable makes Claude Code use the kitty protocol, the one that takes paths.
async function light($: any, shot: Shot, max: { columns: number; rows: number }): Promise<Shot | null> {
  const run = (argv: string[], init: { stdin: string; timeoutMs: number }) => $.process.run(argv, init)
  if (/^(1|true|yes|on)$/i.test((await $.env.get('CLAUDE_CODE_FORCE_TERMINAL_IMAGES')) ?? '')) {
    const file = await save(run, shot)
    if (file) return { ...shot, file }
  }
  if (shot.isJpeg) return null
  return shrink(run, shot, max)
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
    const [line, small] = await Promise.all([next(e), Promise.all(shots.map(s => light($, s, READ_BOX)))])
    const drawn = small.filter(s => s !== null)
    if (!drawn.length) return line
    const ui = $.ui.resolve(e)
    const { Box } = ui
    return (
      <Box flexDirection="column" gap={1}>
        {line}
        {drawn.map(s => picture(ui, e.viewport?.columns, s, READ_BOX))}
      </Box>
    )
  })

  // A Read drawn as its own row.
  on('ui.render', { component: 'ToolResult' }, async ($, e, next) => {
    if (e.surface !== 'terminal' || e.props.isErrored) return next(e)

    if (e.props.tool === 'Read') {
      const s = fromRead(e.props.output, readPaths.get(e.props.tool_use_id))
      const drawn = s && (await light($, s, READ_BOX))
      return drawn ? picture($.ui.resolve(e), e.viewport?.columns, drawn, READ_BOX) : next(e)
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
          const shot = size && (await light($, { png: base64, size, path: f.path }, SEND_BOX))
          if (shot) shots.push(shot)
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
