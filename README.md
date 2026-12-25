# [Speech2Text を開く](https://higomon.github.io/speech2text-gemini-live/)

**スマホで文字起こし、PCで編集** ｜ [English](README.en.md)

- **録音（初期設定）**　Gemini Transcribe 1で停止後に文字起こし・音声ファイルの取り込み
- **Live**　Gemini Transcribe 1で約5秒ごとに音声を送信、結果を順次表示
- **話者別**　話者の自動判別、発言の編集・結合
- **整える**　原文の言語を保った文章の整形・議事録の作成
- **PCと共有**　スマホの共有メニューから話者名・時刻付きの .txt を転送
- **表示言語**　設定から日本語・英語の切り替え（音声認識は日本語）

<p>
  <a href="docs/live.png"><img src="docs/live.png" width="29%" alt="Liveで録音中の画面"></a>
  &nbsp;
  <a href="docs/speakers.png"><img src="docs/speakers.png" width="29%" alt="録音後の話者別編集画面"></a>
  &nbsp;
  <a href="docs/share.png"><img src="docs/share.png" width="29%" alt="共有・保存メニュー"></a>
</p>

左から、Live録音中・話者別表示・共有メニュー（会話はサンプル）

## 使い方

1. 右上の設定で [Gemini](https://aistudio.google.com/apikey) または [Groq](https://console.groq.com/keys) のAPIキーを登録
2. モード（Live／録音）と人数を選択。Groqの利用は「設定」→「モデル選択」から切り替え
3. 参加者の同意を得て、画面下のボタンで録音開始・停止
4. 「話者別」→「…」→「共有」で送信先を選択（非対応時は「保存（.txt）」後に転送）

※ Liveのモデル変更は「設定」→「モデル選択」→「リアルタイム文字起こし」。即時表示には Gemini Transcribe Live 1 を選択

※ 録音中は画面を閉じずに使用

## 送信先と保存先

- **Live**　音声・専門用語をGoogleに送信
- **録音・ファイル**　音声をGroqまたはGoogleに送信
- **話者分離**　音声をGoogleにも送信（Groq利用時もGeminiキーが必要）
- **整形・議事録**　本文または発言と専門用語をGoogleに送信
- **ノート**　使用中のブラウザに保存
- **設定の書き出し**　辞書を含むため共有前に要確認（APIキー・ノートは対象外）

[MITライセンス](LICENSE)
