# pi-yap

**Less typing. More yapping.**

Minimalist, provider-agnostic voice input for [pi](https://pi.dev), living in the right end of the composer's top border.

```
Idle        ───────────────────────────────── ○ ─
Listening   ───────────────── ▯▯▯▯▯ 00:02 │ ■ ✖ ─
Recording   ───────────────── ▮▮▮▯▮ 00:12 │ ■ ✖ ─
Processing  ───────────────────── ▯▮▮▯▯  1.2s │ ✖ ─
Completed   ─────────────── ✓ 12s → 0.8s │ undo ○ ─
Error       ─────────────────── ▯▯▮▯▯ ! │ retry undo ─
```

Before the first dictation, a provider has to be ready. That is preparation, not an error:

```
Setup       ─────────────────────────── ○ setup ─
Downloading ──────────────── ↓ ▮▮▮▯▯  76% │ ✖ ─
Preparing   ───────────────────── ↓ ▯▮▮▯▯ │ ✖ ─
Completed   ─────────────── ✓ ▮▮▮▮▮ 100% │ ○ ─
Setup error ──────────────── ▯▯▮▯▯ ! │ retry setup ─
```

- `○` starts, `■` stops and keeps, `✖` cancels, `undo` reverts the last dictation, `retry` transcribes the failed take again.
- While you speak, the words appear muted at the cursor; they become real text once, as a single undoable edit.
- Speech is captured and transcribed **on the machine running pi** with [transcribe.cpp](https://github.com/handy-computer/transcribe.cpp) (Metal on Apple silicon). Nothing leaves it.

## Install

```bash
pi install npm:pi-yap
```

Nothing is downloaded on install. `○ setup` (or `/yap-settings`) opens the model picker; downloading is an explicit, confirmed choice, shown in the rail with real progress and a `✖` to cancel. For Spanish + English the recommendation is Cohere Transcribe 2 Nano (528 MB). Models come from Hugging Face and are verified with sha256. A provider that is already usable starts in idle.

## Models on disk

Models live in the standard **Hugging Face cache** (`$HF_HUB_CACHE`, else `$HF_HOME/hub`, else `~/.cache/huggingface/hub`), laid out exactly like `huggingface_hub`. A model that any other program using that cache already fetched is used as is, and one pi-yap fetches is available to them too: one copy on disk.

- A cancelled download resumes where it stopped.
- `/yap-settings` shows how much the downloaded models take; choosing one offers **Use** or **Delete**. Deleting removes that revision only (the file goes when no other revision points to it), and warns that other programs using the cache would have to download it again, naming any process that has the file open at that moment. Deleting the active model brings back `○ setup`.
- `/yap status` shows the exact file in use.

## Controls

| Where | How |
|---|---|
| Rail | Click or tap the glyphs (pi's fullscreen mode, the default; each target includes the space next to it) |
| Keyboard | `ctrl+alt+r` starts, and stops and keeps. `Esc` cancels an open take while the agent is idle (while the agent runs, Esc still interrupts it). The editor's own undo also reverts a dictation in one step. |
| Commands | `/yap` toggles; `/yap start · stop · cancel · retry · undo · status`; `/yap-settings` chooses the model |

While provisional text is showing, Enter does not send: the words are not in the prompt yet.

## Settings

`~/.pi/agent/settings.json`, all optional:

```json
"yap": {
  "language": "auto",
  "partials": "auto",
  "style": "clean",
  "shortcut": "ctrl+alt+r",
  "languages": ["es", "en"]
}
```

- `partials`: `auto` shows live text: streaming models report it natively; batch models re-transcribe the take so far about every 0.7 s and show the words two passes agree on as stable. `off` inserts text only when the take is finished.
- `style`: `clean` drops fillers where the model supports it.
- `languages`: drives the recommendations in `/yap-settings`. `model` can pin a model id; otherwise the picker's choice is used.
- `shortcut`: `""` disables it.

## Behaviour worth knowing

- **Remote and phone terminals:** the microphone is the host's. With a laptop lid closed macOS disables the built-in microphone; the take then ends in `▯▯▮▯▯ ! │ undo` and `/yap status` says why.
- **Errors:** the cause is in `/yap status` (and setup errors also in `/yap-settings`), not in the rail. `retry` exists only when the take's audio is still there.
- **Undo:** `undo` (or the editor's undo) reverts exactly the inserted dictation. After you edit the text, the rail drops `undo` and the editor's normal undo takes over.
- **Composer:** pi-yap wraps whatever editor is active (pi's own or another extension's custom editor) instead of replacing it.

## Development

```bash
npm install
npm run check                         # typecheck + tests
node scripts/preview.ts               # preview/widths.html: every state at 32–100 columns
node scripts/preview.ts --ansi 40     # the same in the terminal
PI_YAP_AUDIO_FILE=test/fixtures/es.f32 pi   # feed a 16 kHz f32le file instead of the microphone
```

## License

MIT

## Upgrading from pi-dictation

pi-yap is the same extension under its final name. Settings under `"dictation"` and the chosen model are picked up. Models downloaded into `~/.pi/agent/pi-dictation/` or `~/.pi/agent/pi-yap/models/` move into the Hugging Face cache on first start (after a sha256 check; a copy that is already there is not kept twice).
