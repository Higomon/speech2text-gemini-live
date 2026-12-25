# [Open Speech2Text](https://higomon.github.io/speech2text-gemini-live/)

**Transcribe Japanese on your phone. Edit the transcript on your computer.** [Japanese guide](README.md)

- **Record** uses Gemini Transcribe 1 by default. It transcribes audio after you stop recording or import a file.
- **Live** sends short clips to Gemini Transcribe 1 about every five seconds and displays each result as it arrives.
- **Speaker view** labels speakers and lets you edit or merge turns.
- **Format** cleans up text or creates minutes in the original language.
- **Share** lets you transfer a .txt file with speaker names and timestamps.
- **Settings → Display language** switches the interface between English and Japanese.

<p>
  <a href="docs/live-en.png"><img src="docs/live-en.png" width="29%" alt="Live mode ready to record"></a>
  &nbsp;
  <a href="docs/speakers-en.png"><img src="docs/speakers-en.png" width="29%" alt="Transcript grouped by speaker with timestamps"></a>
  &nbsp;
  <a href="docs/share-en.png"><img src="docs/share-en.png" width="29%" alt="Menu for sharing or saving a text file"></a>
</p>

Live mode, speaker view, and sharing. The English dialogue is sample text. Speech recognition is Japanese only.

## Quick start

1. In settings (top right), enter your [Gemini](https://aistudio.google.com/apikey) or [Groq](https://console.groq.com/keys) API key.
2. Choose Live on the left or Record on the right, then select the number of speakers. To use Groq for Record, choose it in Settings under Models.
3. Get consent. Use the bottom button to start and stop recording. Keep the screen on.
4. In speaker view, open the three-dot menu to share or save the .txt file.

For streaming with lower latency, select Gemini Transcribe Live 1 under Settings → Models → Live transcription.

## Data and privacy

- Live sends audio and custom vocabulary to Google. Record sends audio to Groq or Google.
- Speaker labels require a Gemini key. Google receives the audio even if Groq transcribes it.
- Formatting and meeting minutes send text and custom vocabulary to Google.
- Notes stay in your browser. Settings exports exclude keys and notes but include your dictionary. Review it before sharing.

[MIT license](LICENSE)
