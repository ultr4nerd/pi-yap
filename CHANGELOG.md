# Changelog

## [0.2.0] - 2026-12-14

- Models live in the standard Hugging Face cache, shared with Pi Voice, Handy and huggingface-cli: no second download of a model another app already has. Downloads resume after a cancel.
- `/yap-settings`: disk usage, and Use / Delete for downloaded models (revision-safe in the shared cache).

- Renamed to **pi-yap**: `/yap`, `/yap-settings`, settings key `"yap"`, files in `~/.pi/agent/pi-yap/`. Previous settings, model choice and downloaded models are kept.
- Setup states in the rail (amber): `○ setup`, `↓ ▮▮▮▯▯ 76% │ ✖` downloading (scanner when the size is unknown), `↓ ▯▮▮▯▯ │ ✖` preparing (verify, load), `✓ ▮▮▮▮▮ 100% │ ○` completed, `▯▯▮▯▯ ! │ retry setup` error.
- No model is chosen or downloaded automatically; the download runs in the rail instead of a dialog.

## [0.1.0] - 2026-12-14

- Dictation rail at the right end of the composer's top border: `○` idle; `▮▮▮▯▮ 00:12 │ ■ ✖` recording; `▯▮▮▯▯ 1.2s │ ✖` processing; `✓ 12s → 0.8s │ undo ○` completed; `▯▯▮▯▯ ! │ retry undo` error.
- Live provisional text, muted, in the composer at the cursor; never in the buffer until confirmed.
- One undoable insertion per take; `undo` reverts exactly that insertion while it is still intact.
- Safe cancel: session generations ignore late results; model work is aborted.
- Local transcription with transcribe.cpp: streaming models (native partials) and batch models (rolling re-transcription).
- Signal meter from real microphone amplitude (RMS per 100 ms, adaptive noise floor), honest error on digital silence.
- Mouse/touch controls in fullscreen mode, `ctrl+alt+r` shortcut, `/dictate` commands, model picker with verified downloads.
