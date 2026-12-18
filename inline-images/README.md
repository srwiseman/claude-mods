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

## Limits

- PNG only: Claude Code's `Image` element takes PNG or raw pixels. Convert other formats first, for example `sips -s format png photo.jpg --out photo.png` on macOS.
- Images over 2 MiB keep the default line.
- Expanding a group of reads (ctrl+o) shows Claude Code's own rows.
- Terminal only: the desktop app, VS Code and mobile are left as they are.

## What it can see and do

- Reads the result of `Read` calls that returned a PNG, and remembers each call's file path for the session so it can label the picture.
- For `SendUserFile`, reads the PNG files that were sent, from your disk, to draw them.
- On macOS, shrinks a picture over 256 KB to the size it is drawn at with `sips`, in a temporary folder it removes right away. The terminal is sent the picture's bytes inline, and long runs of them can spill on the screen as text. The file itself is untouched.
- Nothing else is written to disk, and nothing is sent anywhere. It changes how those rows are drawn and nothing else.

## Credit

Based on [kbrianps/claude-inline-images](https://github.com/kbrianps/claude-inline-images) (MIT).
