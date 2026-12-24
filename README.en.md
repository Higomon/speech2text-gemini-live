# [Open Speech2Text](https://higomon.github.io/speech2text-gemini-live/)

[日本語](README.md) ｜ English

Transcribe Japanese speech on iPhone, iPad, Android or a computer. The interface is in Japanese. Open the app in a browser or add it to your home screen.

## Getting started

1. Open settings in the top right. Enter your own key from [Google AI Studio](https://aistudio.google.com/apikey) or [Groq Console](https://console.groq.com/keys). Leave device storage off to keep the key in the current tab only.
2. Select **Live** or **録音** (record), then choose the number of speakers.
3. Press the bottom button and allow microphone access. A red frame indicates recording. Keep the app visible until you press stop.
4. Choose 録音を再開 to append or 新規 for a new note. Open the notebook in the top left to find your previous draft in the same browser. Editing the old draft saves a new note.

| Action | Where data goes |
| --- | --- |
| Live | Audio and custom vocabulary go to Google for real-time transcription |
| Recording or file import | Audio goes to Groq or Google after you stop or import. Choose a provider in モデル選択 |
| Multiple speakers | Google also receives the session audio for speaker labels. A Gemini key is required even when using Groq |
| Formatting or minutes | Text or speaker turns and custom vocabulary go to Google |

In 話者別 (speaker view), tap a turn to edit. Press Backspace at the start to join it to the previous turn by the same speaker. Tap the speaker name and choose 元の発言に分ける to split the turns again. The main text and speaker view can be edited independently. Use the … menu in speaker view to save a .txt file with timestamps and names.

## Data handling

- Obtain consent before recording. API usage counts toward your provider quotas. Check recordings and vocabulary for sensitive information.
- Keys authenticate requests with the respective providers. Settings exports exclude API keys and notes. **They contain your dictionary.** Review it before sharing.
- Notes are stored in your browser. Export important notes before clearing site data. Safari and the home screen app may use separate storage.
- Temporary audio for speaker labeling is removed after processing. Pending audio expires after 24 hours and is cleaned up when the app starts or resumes.

[MIT license](LICENSE)
