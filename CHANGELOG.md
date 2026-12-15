# Changelog

## [0.1.0] - 2026-12-15

- Voice input in the composer's top border: `○` idle; `▮▮▮▯▮ 00:12 │ ■ ✖` recording; `▯▮▮▯▯ 1.2s │ ✖` processing; `✓ 12s → 0.8s │ undo ○` completed; `▯▯▮▯▯ ! │ retry undo` error.
- Setup states: `○ setup`, `↓ ▮▮▮▯▯ 76% │ ✖` downloading, `↓ ▯▮▮▯▯ │ ✖` preparing, `✓ ▮▮▮▮▮ 100% │ ○` ready, `▯▯▮▯▯ ! │ retry setup`.
- Live provisional text at the cursor, muted, never in the buffer; one undoable insertion per take.
- Providers: local transcribe.cpp models (curated catalog, Hugging Face cache shared with other programs), OpenAI, Groq, any OpenAI-compatible server.
- Silero VAD: only speech is transcribed; long takes are cut at pauses and decoded while you talk.
- Safe cancel and retry; 15-minute take limit; keyboard, mouse and touch controls; `/yap`, `/yap-settings`, `/yap status`.
