# inline-images

Draws PNG images right in the Claude Code transcript, in place of the one-line `[image] file.png` reference.

- **PNGs Claude reads** (the `Read` tool) show under the "Read N files" line, up to 60 columns wide.
- **PNGs Claude sends you** (the `SendUserFile` tool) show larger, up to 90 columns, with the caption above.

Each picture keeps its shape and has its path under it as a link that opens the file. Because it's drawn with Claude Code's own `Image` element, it scrolls with the conversation instead of floating over it.

## Install

```
claude plugin marketplace add srwiseman/claude-mods
claude plugin install inline-images@srwiseman
```

## Terminals

The picture uses the kitty graphics protocol, so it shows in Ghostty, kitty, and tmux with `allow-passthrough on`. Elsewhere you keep the `[image]` line.

Claude Code decides at startup whether your terminal can draw images. Inside a multiplexer it doesn't recognize (herdr, for example), it plays safe and draws the text line even though the outer terminal could draw the picture. To draw images anyway, set this in `~/.claude/settings.json` and restart:

```json
{ "env": { "CLAUDE_CODE_FORCE_TERMINAL_IMAGES": "1" } }
```

Claude Code also draws small thumbnails of its own and sends them as bytes, which can spill on the screen as text in a background session. Add `"CLAUDE_CODE_IMAGE_THUMBNAILS": "0"` to that `env` to leave the drawing to this mod.

## Limits

- PNG only, plus JPEGs Claude reads when pictures go by path on macOS (below); that includes big PNGs, which Claude Code hands over as JPEG. Convert other formats first, for example `sips -s format png photo.jpg --out photo.png`.
- Images over 2 MiB keep the default line.
- Expanding a group of reads (ctrl+o) shows Claude Code's own rows.
- Terminal only: the desktop app, VS Code and mobile are left as they are.

## What it can see and do

- Reads the result of `Read` calls that returned a PNG, and remembers each call's file path for the session so it can label the picture.
- For `SendUserFile`, reads the PNG files that were sent, from your disk, to draw them.
- With `CLAUDE_CODE_FORCE_TERMINAL_IMAGES` set, saves a copy of each picture in `~/Library/Caches/claude-inline-images` (`~/.cache` on Linux) and hands the terminal its path. A background session's screen is relayed to the terminal, and a relay that reconnects partway through a picture's bytes prints the rest as text; a path has nothing to spill. Copies are removed after 30 days. The terminal has to be on the same machine and read files named by the kitty protocol, as kitty, Ghostty and iTerm2 3.7.10 do; elsewhere the box stays blank.
- Otherwise it sends the bytes, on macOS first shrinking a picture over 256 KB to the size it is drawn at with `sips`.
- Your own files are untouched, and nothing is sent off your machine.

## Credit

Based on [kbrianps/claude-inline-images](https://github.com/kbrianps/claude-inline-images) (MIT).
