# pi-yap

**Less typing. More yapping.**

Minimalist, provider-agnostic voice input for [pi](https://pi.dev). It lives in the right end of the composer's top border: one `○` when idle, a live signal while you talk, and your words land in the composer as text you can edit before sending.

![pi-yap: the composer's top border in every state](https://raw.githubusercontent.com/ultr4nerd/pi-yap/main/docs/screenshot.png)

```
Idle        ───────────────────────────────── ○ ─
Listening   ───────────────── ▯▯▯▯▯ 00:02 │ ■ ✖ ─
Recording   ───────────────── ▮▮▮▯▮ 00:12 │ ■ ✖ ─
Processing  ─────────────────── ▯▮▮▯▯  1.2s │ ✖ ─
Completed   ─────────────── ✓ 12s → 0.8s │ undo ○ ─
Error       ─────────────────── ▯▯▮▯▯ ! │ retry undo ─
```

- **Live text**: while you speak, the words appear muted at the cursor. They become real text once, as a single undoable edit, never sent on their own.
- **Only speech is transcribed**: [Silero VAD](https://github.com/snakers4/silero-vad) drops silence and room noise, so models do not invent words out of pauses.
- **Long takes finish fast**: speech is cut at real pauses (~30 s chunks) and transcribed while you keep talking (models that window long audio themselves, like Whisper and Parakeet Ultra, get the whole take at the end).
- **Safe**: cancel at any moment; late results of a cancelled take are ignored; `undo` reverts exactly the dictation, nothing you typed.
- **Any provider**: a local model on your machine (private, offline), OpenAI, Groq, or any OpenAI-compatible server.

Tested with pi 1.10. Interactive terminal (TUI) only; works at 32 columns and up, mouse or keyboard. On a machine with no usable microphone (a server, a laptop with its lid closed) the border stays plain, and the `○` appears by itself once one is available.

## Install

```bash
pi install npm:@ultr4nerd/pi-yap
# or from GitHub
pi install git:github.com/ultr4nerd/pi-yap
```

Then run `/reload` or restart pi. The border shows `○ setup` until a provider is ready:

```
Setup        ─────────────────────────── ○ setup ─
Downloading  ───────────────── ↓ ▮▮▮▯▯ 76% │ ✖ ─
Preparing    ───────────────────── ↓ ▯▮▮▯▯ │ ✖ ─
Ready        ─────────────── ✓ ▮▮▮▮▮ 100% │ ○ ─
Setup error  ──────────────── ▯▯▮▯▯ ! │ retry setup ─
```

Nothing is chosen or downloaded on install. `○ setup` (or `/yap-settings`) opens the settings; downloading a model or sending audio to a cloud provider are explicit, confirmed choices.

## Use

| | |
|---|---|
| **Mouse / touch** | Click the glyphs on the border (pi's fullscreen mode, the default). Each target includes the space next to it; the space between `■` and `✖` belongs to neither. |
| **Keyboard** | `ctrl+alt+r` starts, and stops and keeps. In an error it retries. `Esc` cancels a take, or dismisses an error, while the agent is idle (while the agent works, `Esc` still interrupts it). pi's own undo also reverts a dictation in one step. |
| **Commands** | `/yap` toggles · `/yap start · stop · cancel · retry · undo · status` · `/yap-settings` |

While provisional text is showing, Enter does not send: those words are not in your prompt yet. A take stops by itself after 15 minutes and keeps what was said.

## Providers

| Provider | Where audio goes | Live text | Needs |
|---|---|---|---|
| **On this machine** (transcribe.cpp) | nowhere: private, offline | yes | a model download (200 MB – 5 GB) |
| **OpenAI** | api.openai.com | no | an API key |
| **Groq** | api.groq.com | no | an API key |
| **OpenAI-compatible server** (whisper.cpp server, speaches, LocalAI…) | that server | no | its URL; a key if it asks for one |

- **Local models** come from the curated [@handy-computer/models](https://www.npmjs.com/package/@handy-computer/models) catalog, recommended for your languages. Streaming models report text natively; batch models re-transcribe the take so far about every 0.7 s and show the words two passes agree on. Metal on Apple silicon; if the GPU runs out of memory, the CPU takes over.
- **API keys** are never stored by pi-yap, nor shown in logs or errors. They come from an API key you added to pi for that provider, or from `$OPENAI_API_KEY` / `$GROQ_API_KEY`. A ChatGPT subscription login in pi is not an API key and cannot transcribe. Setup proves the key works with a tiny transcription, and a new choice is kept only once that succeeds.
- **Cloud privacy**: choosing a cloud provider (or a server outside your network) asks first. Cloud providers get no preview passes (each would be a paid request), but takes longer than ~45 s are sent in chunks while you talk: cancelling stops further chunks, not the ones already sent. A server that does not answer in 60 s fails with `retry`.
- **Local models** are released from memory after 10 idle minutes (the next take reloads them while it is already listening).

## Settings

`~/.pi/agent/settings.json`, all optional:

```json
"yap": {
  "language": "auto",
  "languages": ["es", "en"],
  "partials": "auto",
  "style": "clean",
  "shortcut": "ctrl+alt+r",
  "rail": "auto"
}
```

- `languages`: drives the model recommendations, and is the fallback for models that cannot detect the language.
- `partials`: `auto` shows live text where it is real and free; `off` shows text only when the take ends.
- `style`: `clean` drops fillers where the model supports it.
- `shortcut`: `""` disables it.
- `rail`: `auto` shows the controls only where a microphone can work (checked every 30 s without opening the device); `always` / `never` force it.
- `provider`, `model`, `baseUrl`, `apiKeyEnv` can seed the provider choice (global settings only: a project cannot redirect your speech); once you pick one in `/yap-settings`, that choice wins.

## Models on disk

Local models live in the standard **Hugging Face cache** (`$HF_HUB_CACHE`, else `$HF_HOME/hub`, else `~/.cache/huggingface/hub`), laid out like `huggingface_hub` does. A model any other program already fetched there is used as is; one pi-yap fetches is available to them too.

- Downloads are verified with sha256 and resume after a cancel.
- `/yap-settings` shows how much the downloaded models take; choosing one offers **Use** or **Delete**. Deleting removes that revision only, and warns that other programs using the cache would have to download it again, naming any process that has the file open at that moment.

## Good to know

- **The microphone is the one on the machine running pi.** Through SSH or a remote terminal (including a phone), audio is captured on the host. Where there is none (a server, a laptop with its lid closed and no other microphone), pi-yap hides itself; with the lid closed it uses another microphone if there is one (a headset, a display, a phone). `/yap status` says which.
- **Errors** are explained in `/yap status` (and setup errors in `/yap-settings`), not in the rail. A log is kept in `~/.pi/agent/pi-yap/pi-yap.log`.
- **The composer** is not replaced: pi-yap wraps whatever editor is active, pi's own or another extension's.
- **Prompt history after `/reload`**: pi does not carry the ↑ history into a custom editor after a reload (this happens with any extension that installs one). A fresh start or `pi -c` keeps it.
- **Platforms**: macOS (Apple silicon and Intel), Linux glibc x64/arm64, Windows x64. Microphone capture and transcription use prebuilt native modules; Linux needs `libasound2` (ALSA). There are no builds for Alpine/musl or Termux. On Windows without symlink permission, a cached model is copied into the snapshot and takes twice the space.
- **Languages**: some local models cannot detect the language; with `"language": "auto"` they use the first of your `languages` they speak.

## Development

```bash
npm install
npm run check                          # typecheck + tests
node scripts/preview.ts                # docs/widths.html: every state at 32–100 columns
node scripts/preview.ts --ansi 40      # the same in the terminal
npm run screenshot                     # docs/screenshot.png
PI_YAP_AUDIO_FILE=speech.f32 pi        # feed a 16 kHz mono f32le file instead of the microphone
```

## Credits

Voice activity detection and chunking are ported from [Pi Voice](https://github.com/earendil-works/pi-voice) (MIT), which builds on [Handy](https://github.com/cjpais/handy) (MIT); see `THIRD_PARTY_NOTICES.md`. Transcription runs on [transcribe.cpp](https://github.com/handy-computer/transcribe.cpp); capture uses [@handy-computer/recorder](https://www.npmjs.com/package/@handy-computer/recorder). The bundled Silero VAD model is MIT (see `models/README.md`).

## License

MIT
