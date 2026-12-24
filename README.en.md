# [Open Speech2Text](https://higomon.github.io/speech2text-gemini-live/)

**Transcribe Japanese on your phone. Edit the transcript on your computer.** [Japanese guide](README.md)

- **Live** shows the transcript as you speak.
- **Record** transcribes recordings and imported audio files.
- **Speaker view** labels speakers and lets you edit or merge turns.
- **Formatting** cleans up the transcript or creates meeting minutes.
- **Share** lets you transfer a .txt file with speaker names and timestamps.

Screenshots (Japanese interface) | [Live](docs/live.png) | [Speaker view](docs/speakers.png) | [Share menu](docs/share.png)

## Quick start

1. In settings (top right), enter your [Gemini](https://aistudio.google.com/apikey) or [Groq](https://console.groq.com/keys) API key.
2. Choose Live on the left or Record on the right, then select the number of speakers.
3. Get consent. Use the bottom button to start and stop recording. Keep the screen on.
4. In speaker view, open the three-dot menu to share or save the .txt file.

## Data and privacy

- Live sends audio and custom vocabulary to Google. Record sends audio to Groq or Google.
- Speaker labels require a Gemini key. Google receives the audio even if Groq transcribes it.
- Formatting and meeting minutes send text and custom vocabulary to Google.
- Notes stay in your browser. Settings exports exclude keys and notes but include your dictionary. Review it before sharing.

[MIT license](LICENSE)
