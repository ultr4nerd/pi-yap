# pi-dictation

Local voice dictation for [pi](https://pi.dev), living in the right end of the composer's top border.

```
Idle        ───────────────────────────────── ○ ─
Listening   ───────────────── ▯▯▯▯▯ 00:02 │ ■ ✖ ─
Recording   ───────────────── ▮▮▮▯▮ 00:12 │ ■ ✖ ─
Processing  ───────────────────── ▯▮▮▯▯  1.2s │ ✖ ─
Completed   ─────────────── ✓ 12s → 0.8s │ undo ○ ─
Error       ─────────────────── ▯▯▮▯▯ ! │ retry undo ─
```

- `○` starts, `■` stops and keeps, `✖` cancels, `undo` reverts the last dictation, `retry` transcribes the failed take again.
- While you speak, the words appear muted at the cursor; they become real text once, as a single undoable edit.
- Speech is captured and transcribed **on the machine running pi** with [transcribe.cpp](https://github.com/handy-computer/transcribe.cpp) (Metal on Apple silicon). Nothing leaves it.

## Install

```bash
pi install npm:pi-dictation
```

The first `○` opens the model picker (`/dictate model`). The default for Spanish + English is Cohere Transcribe 2 Nano (528 MB); models are downloaded from Hugging Face and verified with sha256.

## Controls

| Where | How |
|---|---|
| Rail | Click or tap the glyphs (pi's fullscreen mode, the default; each target includes the space next to it) |
| Keyboard | `ctrl+alt+r` starts, and stops and keeps. `Esc` cancels an open take while the agent is idle (while the agent runs, Esc still interrupts it). The editor's own undo also reverts a dictation in one step. |
| Commands | `/dictate` toggles; `/dictate start · stop · cancel · retry · undo · model · status` |

While provisional text is showing, Enter does not send: the words are not in the prompt yet.

## Settings

`~/.pi/agent/settings.json`, all optional:

```json
"dictation": {
  "language": "auto",
  "partials": "auto",
  "style": "clean",
  "shortcut": "ctrl+alt+r",
  "languages": ["es", "en"]
}
```

- `partials`: `auto` shows live text: streaming models report it natively; batch models re-transcribe the take so far about every 0.7 s and show the words two passes agree on as stable. `off` inserts text only when the take is finished.
- `style`: `clean` drops fillers where the model supports it.
- `languages`: drives the recommendations in `/dictate model`. `model` can pin a model id; otherwise the picker's choice is used.
- `shortcut`: `""` disables it.

## Behaviour worth knowing

- **Remote and phone terminals:** the microphone is the host's. With a laptop lid closed macOS disables the built-in microphone; the take then ends in `▯▯▮▯▯ ! │ undo` and `/dictate status` says why.
- **Errors:** the cause is in `/dictate status`, not in the rail. `retry` exists only when the take's audio is still there.
- **Undo:** `undo` (or the editor's undo) reverts exactly the inserted dictation. After you edit the text, the rail drops `undo` and the editor's normal undo takes over.
- **Composer:** pi-dictation wraps whatever editor is active (pi's own or another extension's custom editor) instead of replacing it.

## Development

```bash
npm install
npm run check                         # typecheck + tests
node scripts/preview.ts               # preview/widths.html: every state at 32–100 columns
node scripts/preview.ts --ansi 40     # the same in the terminal
PI_DICTATION_AUDIO_FILE=test/fixtures/es.f32 pi   # feed a 16 kHz f32le file instead of the microphone
```

## License

MIT
