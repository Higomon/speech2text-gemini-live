'use strict';
// Speech2Text Live: Gemini Transcribe Live 1 にブラウザから直接つないで、リアルタイムに文字起こしする。
// Gemini キーは端末に、任意の Groq キーは既定でタブ内だけに保存する。
// 1 回の接続は 10 分までなので、約 9 分ごとに裏で新しい接続に切り替えて、長時間の録音を続ける。

const VERSION = '59';        // 更新するときは index.html の ?v= と一緒に上げる
// 試用版で変更した設定を優先し、未設定の項目は旧版から引き継ぐ。
function setting(name) {
  return localStorage.getItem('s2t_trial54_preview_' + name) ?? localStorage.getItem('s2t_trial54_' + name);
}
const KEY_STORE = 's2t_trial54_preview_gemini_api_key';
const MODE_STORE = 's2t_trial54_preview_mode';
const TEXT_STORE = 's2t_trial54_live_text';
const DICT_STORE = 's2t_trial54_preview_dict';
const EXPORT_APP = 'speech2text-live';
let undoText = null; // この画面で直前に消去・整形した本文だけを復元する
// モデル。設定で選ばなければ（おまかせ）この既定を使う。既定はアプリの更新で変える
const DEFAULT_MODELS = {
  live: 'gemini-transcribe-live-1',   // 文字起こし
  fast: 'gemini-flash-lite-latest',   // 整える・話題別・要点（速い）。-latest は Google が常に最新版に差し替える
  smart: 'gemini-3.5-flash',          // 議事録・メール（少し遅いが正確）。使えなくなったら fast の既定で行う
};
const MODELS_STORE = 's2t_trial54_preview_models';
let models = {};
try { models = JSON.parse(setting('models') || '{}') || {}; } catch (e) { models = {}; }
// 文字起こしのモデルが使えなくなったとき（廃止など）の代わり。設定を保存すると元に戻す
let liveOverride = null;
const liveTried = new Set();
function modelFor(slot) { return (slot === 'live' && liveOverride) ? liveOverride : (models[slot] || DEFAULT_MODELS[slot]); }
// 代わりの文字起こしモデルを探す：まずおまかせ、だめなら Google の一覧から文字起こし用（transcribe-live）を探す
async function pickLiveAlternative() {
  const cands = [DEFAULT_MODELS.live];
  try {
    const r = await fetch('https://generativelanguage.googleapis.com/v1beta/models?pageSize=1000', { headers: { 'x-goog-api-key': getKey() } });
    const j = await r.json();
    const list = (j.models || []).filter((m) => (m.supportedGenerationMethods || []).includes('bidiGenerateContent'))
      .map((m) => m.name.replace(/^models\//, '')).filter((id) => /transcribe/i.test(id) && /live/i.test(id));
    list.sort((a, b) => (/preview|exp/i.test(a) - /preview|exp/i.test(b)));   // 正式版を先に
    cands.push(...list);
  } catch (e) { /* 一覧が取れなければおまかせだけ */ }
  return cands.find((id) => !liveTried.has(id)) || null;
}
const CLEAN_CHUNK = 3000;                       // 長い文章は約 3,000 字ずつ整える
const WS_BASE = 'wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent';
const params = new URLSearchParams(location.search);
const pairedTest = params.get('compare') === 'groq';
// Androidでは補正を重ねると声が小さくなる端末がある。音量表示は診断時のみ。
const micTest = params.get('mic') === 'raw';
// OpenWhispr の iOS 版が卓上録音で残す端末補正を Web でも試す。
// 端末の自動ゲインを希望し、アプリ側ではゲインを重ねない。
const deviceMic = params.get('mic') === 'device';
const rawMic = deviceMic || micTest || navigator.userAgentData?.platform === 'Android' || /Android/i.test(navigator.userAgent);
// iPad のデスクトップ表示も含む。?mic=standard で従来の録音と比較できる。
const roomMic = !rawMic && params.get('mic') !== 'standard' &&
  (params.get('mic') === 'room' || /iPhone|iPad/i.test(navigator.userAgent) ||
    (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1));
const audioDebug = deviceMic || micTest || params.get('debug') === '1';
// 短い診断録音専用。通常はサーバーが会話の区切りを決める。
const manualVad = params.get('debug') === '1' && params.get('vad') === 'manual';
const debugReplay = params.get('debug') === '1' && params.get('listen') === '1';
const compareModels = !pairedTest && debugReplay && params.get('batch') === '1';
const compareNoise = debugReplay && roomMic && params.get('noise') === '1';
const lowCutHz = compareNoise && ['80','120','200'].includes(params.get('lowcut'))
  ? Number(params.get('lowcut')) : 0;
let filterBass = null;
let filterRoom = null;
let diagnostic = null;
const ROTATE_SEC = Math.max(15, Number(params.get('rot')) || 540); // 接続を切り替える間隔（テスト用に ?rot= で短くできる）
const FINAL_WAIT_MS = 3000;   // 停止・切り替えの後に確定文を待つ上限
const MAX_RETRY = 3;          // 予期しない切断からの再接続の上限（30 秒以内）

const $ = (id) => document.getElementById(id);
const els = {
  text: $('text'), editor: $('editor'), status: $('status'), pad: $('pad'),
  micBtn: $('micBtn'), copy: $('copy'), clear: $('clear'), save: $('save'), timer: $('timer'),
  tidyBtn: $('tidyBtn'), undoBtn: $('undoBtn'),
  setup: $('setup'), keyInput: $('keyInput'), showKey: $('showKey'), setupErr: $('setupErr'), setupMsg: $('setupMsg'),
  dictInput: $('dictInput'), dictCount: $('dictCount'), exportKey: $('exportKey'), importFile: $('importFile'),
};

let state = 'idle';           // idle | connecting | recording | finishing
let ctx = null, stream = null, node = null, wakeLock = null;
let base = '';                // 録音を始める前からある文章（編集済み）
let sessions = [];            // 接続ごとの { ws, ready, queue, text, interim, pending, waiters, closed }
let active = null;            // 音声を送っている接続
let mode = 'VERBATIM';
let t0 = 0, timerId = null, sessionStart = 0, rotating = false;
let retries = [];
const meetingTail = new MeetingAI.PcmRingBuffer();
let shortLegs = 0, reconnectTimer;
let tidying = false;          // 「整える」の処理中か

// 音声処理の部品はページを開いた時点で読み込んでおき、押した直後から音を拾えるようにする
let workletUrl = 'pcm-worklet.js?v=' + VERSION;
fetch(workletUrl).then((r) => r.ok ? r.text() : Promise.reject())
  .then((code) => { workletUrl = URL.createObjectURL(new Blob([code], { type: 'application/javascript' })); })
  .catch(() => {});

// ---------- 専門用語の辞書 ----------
// 1 行に 1 語。「正しい表記」だけでよい。直らない語だけ「正しい表記 = 誤り1, 誤り2」で置き換えも指定できる。
function parseDict(raw) {
  const vocab = [], rules = [], seen = new Set();
  (raw || '').split(/\r?\n/).forEach((line) => {
    const l = line.trim();
    if (!l || l.startsWith('#')) return;
    const i = l.indexOf('=');
    const word = (i >= 0 ? l.slice(0, i) : l).trim();
    if (!word) return;
    if (!seen.has(word)) { seen.add(word); vocab.push(word); }
    if (i >= 0) l.slice(i + 1).split(/[,、，]/).map((a) => a.trim()).filter((a) => a && a !== word).forEach((a) => rules.push([a, word]));
  });
  rules.sort((a, b) => b[0].length - a[0].length);   // 長い誤りから置き換える
  return { vocab: vocab.slice(0, 1000), rules, total: vocab.length };
}
let dict = parseDict(setting('dict') || '');
function applyDict(text) {
  let t = text || '';
  for (const [wrong, right] of dict.rules) t = t.split(wrong).join(right);
  return t;
}
function showDictCount() {
  const d = parseDict(els.dictInput.value);
  els.dictCount.textContent = d.total ? `${d.total} 語 / 1,000 語` + (d.rules.length ? `（置き換え ${d.rules.length} 件）` : '') + (d.total > 1000 ? '：1,000 語を超えた分は使われません' : '') : '0 語 / 1,000 語';
}

// ---------- 文章 ----------
function tidy(s) {
  // 日本語の間に入る空白を詰める
  return (s || '').replace(/([^\x00-\x7F])\s+(?=[^\x00-\x7F])/g, '$1');
}
function join(a, b) {
  a = a || ''; b = (b || '').trim();
  if (!b) return a;
  if (!a) return b;
  return tidy(a + ' ' + b);
}
function spoken() {            // 今回の録音で確定した部分
  return sessions.reduce((acc, s) => join(acc, s.text), '');
}
function committedText() {
  const sp = spoken();
  if (!sp) return base;
  return base ? base.replace(/\s+$/, '') + '\n' + sp : sp;
}
function interimText() {
  for (let i = sessions.length - 1; i >= 0; i--) if (sessions[i].interim) return sessions[i].interim.trim();
  return '';
}
function finalText() { return window.Conference?.draft() ?? (state === 'idle' ? els.editor.value : committedText()); }

// 長い録音で文字が消えないよう、数秒ごとに端末に保存する
let saveTimer = null;
function autosave() {
  if (saveTimer) return;
  saveTimer = setTimeout(saveNow, 2000);
}
function saveNow() {
  clearTimeout(saveTimer);
  saveTimer = null;
  if (pairedTest || window.Conference?.multi()) return;
  const text = finalText();
  if (window.Conference) return Conference.saveDraft(text);
  try { localStorage.setItem(TEXT_STORE, text); }
  catch { setStatus('下書きを保存できませんでした。', true); }
}

// ---------- 表示 ----------
const labels = {
  connecting: ['接続中', 'タップで接続を中止'],
  recording: ['● 録音中', 'タップで停止'],
  finishing: ['文字を確定中…', '']
};
const bars = Array.from({length:31}, () => $('meter').appendChild(document.createElement('i')));
const levels = new Array(bars.length).fill(0);
// 診断は数値のみ。100ms区間のRMSの最大値を0.5秒ごとに表示する。
function levelText(power) {
  if (power == null) return '—';
  return power > 0 ? Math.round(10 * Math.log10(power)) + ' dBFS' : '無音';
}
function resetDiagnostic() {
  if (!audioDebug) return;
  diagnostic = { last: 0, input: null, output: null, highIn: null, highOut: null,
    sent: 0, replies: 0, interim: 0, final: 0, filtered: 0, started: Date.now(),
    ending: '', kinds: new Set() };
  $('audioDebug').hidden = false;
  $('inputLevel').textContent = '入力 — dBFS　送信前 — dBFS';
  $('liveStatus').textContent = '接続中';
  showReplyInfo();
}
function showReplyInfo() {
  const d = diagnostic;
  if (!d) return;
  const phase = d.ending || (manualVad ? '停止で発話終了を送信' : '');
  $('replyInfo').textContent = [phase, ...d.kinds].filter(Boolean).join(' ・ ');
}
// 本文、エラーの詳細、接続情報は診断用に記録しない。
function countReply(m) {
  const d = diagnostic, sc = m.serverContent;
  d.replies++;
  const labels = [];
  if (sc?.interimInputTranscription) {
    if (sc.interimInputTranscription.text?.trim()) d.interim++;
    else labels.push('空の暫定');
  }
  if (sc?.inputTranscription) {
    if (Conference.multi() && sc.inputTranscription.finished === false) {
      if (sc.inputTranscription.text?.trim()) d.interim++;
    } else if (sc.inputTranscription.text?.trim()) d.final++;
    else labels.push('空の確定');
  }
  if (sc?.turnComplete || sc?.generationComplete) labels.push('完了通知');
  if (m.usageMetadata) labels.push('使用量通知');
  if (m.voiceActivity) {
    const type = m.voiceActivity.type;
    labels.push(type === 'ACTIVITY_START' ? '発話開始通知' : type === 'ACTIVITY_END' ? '発話終了通知' : '発話通知');
  }
  if (m.sessionResumptionUpdate) labels.push('接続更新');
  if (sc?.modelTurn) labels.push('モデル出力');
  if (sc?.interrupted) labels.push('中断通知');
  if (m.goAway) labels.push('切断予告');
  if (m.error) labels.push('APIエラー');
  if (labels.length === 0 && !sc?.inputTranscription && !sc?.interimInputTranscription) labels.push('その他の応答');
  for (const label of labels) d.kinds.add(label);
  showReplyInfo();
}
function showDiagnostic(done = false) {
  const d = diagnostic;
  if (!d) return;
  if (done || d.input != null) {
    const input = levelText(done ? d.highIn : d.input);
    const output = levelText(done ? d.highOut : d.output);
    $('inputLevel').textContent = (done ? '全体の最大　' : '') + '入力 ' + input + '　送信前 ' + output;
  } else if (Date.now() - (d.last || d.started) > 1200) {
    $('inputLevel').textContent = d.last ? 'マイク入力が停止' : 'マイク入力なし';
  }
  d.input = d.output = null;
  if (Conference.usesGroq()) {
    $('liveStatus').textContent = 'Groq · Whisper Large V3';
    $('replyInfo').textContent = '';
    return;
  }
  // send() が受け付けた100msの音声だけを数える。サーバーの受領確認とは区別する。
  const waiting = Conference.multi() ? meetingTail.chunks.length : active?.queue.length || 0;
  const backlog = active?.ws.bufferedAmount || 0;
  const link = !done && !active?.ready ? (active ? '再接続中　' : '未接続　') : '';
  const pending = waiting ? '・待機 ' + (waiting / 10).toFixed(1) + '秒'
    : backlog ? '・未送信 ' + Math.ceil(backlog / 1024) + 'KB' : '';
  const filterTime = compareNoise ? (lowCutHz ? lowCutHz + ' Hz＋雑音抑制 ' : '雑音抑制 ') + (d.filtered / 16000).toFixed(1) + '秒　' : '';
  $('liveStatus').textContent = link + filterTime + '送出 ' + (d.sent / 10).toFixed(1) + '秒' + pending +
    '　応答 ' + d.replies + '件　暫定 ' + d.interim + '件　確定 ' + d.final + '件';
}
function meter(buf, inputPower) {
  if (state !== 'recording') return;
  const samples = new Int16Array(buf);
  let power = 0;
  for (const x of samples) power += (x / 32768) ** 2;
  if (diagnostic) {
    const d = diagnostic;
    d.last = Date.now();
    d.input = Math.max(d.input, inputPower);
    d.output = Math.max(d.output, power / samples.length);
    d.highIn = Math.max(d.highIn, d.input);
    d.highOut = Math.max(d.highOut, d.output);
  }
  levels.shift();
  levels.push(Math.min(1, Math.sqrt(Math.sqrt(power / samples.length)) * 2.3));
  bars.forEach((bar, i) => { bar.style.height = (4 + levels[i] * 36) + 'px'; });
}
function setSize(size) {
  document.documentElement.style.setProperty('--size', size + 'px');
  document.querySelectorAll('[data-size]').forEach(b => b.setAttribute('aria-pressed', b.dataset.size === size));
}
setSize(localStorage.getItem('s2t_trial54_preview_size') || '19');
document.querySelectorAll('[data-size]').forEach(b => {
  b.onclick = () => { localStorage.setItem('s2t_trial54_preview_size', b.dataset.size); setSize(b.dataset.size); };
});
// 自動登録の取り消しは、本文の「元に戻す」と独立させる。
const LEARN_STORE = 's2t_trial54_preview_autolearn';
$('autoLearn').checked = localStorage.getItem(LEARN_STORE) !== 'off';
$('autoLearn').onchange = () => localStorage.setItem(LEARN_STORE, $('autoLearn').checked ? 'on' : 'off');
let editOriginal = null;
let lastLearn = null;
function clearLearnNotice() {
  lastLearn = null;
  $('learnNotice').hidden = true;
  $('learnMessage').textContent = '';
}
$('dismissLearn').onclick = clearLearnNotice;
$('cancelLearn').onclick = () => {
  if (!lastLearn) return;
  const { before, after, inherited } = lastLearn;
  if (setting('dict') !== after) {
    clearLearnNotice();
    setStatus('辞書が変更されています。設定の辞書で確認してください。', true);
    return;
  }
  if (inherited) localStorage.removeItem(DICT_STORE);
  else localStorage.setItem(DICT_STORE, before);
  els.dictInput.value = setting('dict') || '';
  dict = parseDict(els.dictInput.value);
  showDictCount();
  clearLearnNotice();
  setStatus('辞書登録を取り消しました。');
};
function finishEditing() {
  if (!editing) return;
  const original = editOriginal;
  editOriginal = null;
  editing = false;
  keyboardOpen = false;
  tapAnchor = null;
  document.body.style.removeProperty('--view-top');
  composing = false;
  document.body.classList.remove('keyboard');
  document.body.style.height = '';
  const top = els.editor.scrollTop - parseFloat(getComputedStyle(els.editor).paddingTop);
  els.editor.style.removeProperty('padding-top');
  els.editor.scrollTop = Math.max(0, top);
  els.editor.blur();
  saveNow();
  if (!original || !$('autoLearn').checked || original === els.editor.value) return;
  try {
    const before = setting('dict') || '';
    const current = parseDict(before);
    if (current.total >= 1000) return;
    const words = correctionWords(original, els.editor.value, current.vocab).slice(0, 1000-current.total);
    if (!words.length) return;
    const inherited = localStorage.getItem(DICT_STORE) === null;
    const after = before + (before && !before.endsWith('\n') ? '\n' : '') + words.join('\n');
    localStorage.setItem(DICT_STORE, after);
    dict = parseDict(after);
    els.dictInput.value = after;
    showDictCount();
    lastLearn = { before, after, inherited };
    $('learnMessage').textContent = '辞書に登録しました　' + words.join('、');
    $('learnNotice').hidden = false;
  } catch (err) {
    setStatus('修正した語を辞書に登録できませんでした。', true);
  }
}
let editing = false;
// 本文は行数に合わせ、下に残った空間を録音再開に使う。長文は本文内でスクロールする。
function fitTranscript() {
  const field = els.editor;
  if (editing || field.hidden) return;
  const top = field.scrollTop;
  field.style.height = '0px';
  field.style.height = field.scrollHeight + 'px';
  field.scrollTop = top;
}
new ResizeObserver(fitTranscript).observe(els.pad);
function render() {
  if (window.Conference?.render()) return;
  if (state !== 'idle') {
    const c = committedText(), it = interimText();
    els.text.textContent = c;
    if (it) {
      const sp = document.createElement('span');
      sp.className = 'interim';
      sp.textContent = c ? tidy(c + ' ' + it).slice(c.length) : tidy(it);
      els.text.appendChild(sp);
    }
    els.text.scrollTop = els.text.scrollHeight;
  } else {
    els.text.textContent = '';
  }
  const busy = state !== 'idle';
  const hasText = !window.Conference?.multi() && !!els.editor.value;
  const noKey = pairedTest ? !getKey() || !groqSettings() : window.Conference?.usesGroq() ? !groqSettings() : !getKey();
  const length = busy ? els.text.textContent.length : els.editor.value.length;
  els.editor.hidden = busy || (!hasText && !editing);
  els.text.hidden = !busy;
  els.pad.classList.toggle('review', !busy && hasText && !editing);
  els.pad.classList.toggle('editing', editing);
  els.pad.classList.toggle('tappable', !editing && !tidying && state !== 'finishing');
  els.editor.readOnly = tidying;
  els.micBtn.hidden = tidying || state === 'finishing' || (editing && !hasText);
  els.micBtn.classList.toggle('empty', !busy && !hasText);
  els.micBtn.classList.toggle('needsKey', noKey);
  $('actions').hidden = busy || editing || !hasText;
  if ($('actions').hidden || tidying) resetCopyFeedback();
  $('moreBtn').disabled = tidying;
  $('openSetup').hidden = busy || editing || tidying;
  $('count').textContent = length ? length.toLocaleString('ja-JP') + ' 字' : '';
  $('reviewCount').hidden = busy || !hasText;
  $('reviewCount').textContent = $('count').textContent;
  $('meter').hidden = state !== 'recording';
  const [phase, label] = labels[state] || (pairedTest
    ? ['比較テスト・最長10分', noKey ? 'API キーを設定' : '両方に送って比較']
    : ['文字起こし', noKey ? 'API キーを設定' : hasText ? 'タップで録音再開' : 'タップで録音開始']);
  const title = micTest ? phase + '・マイクテスト' : phase;
  if ($('phase').textContent !== title) $('phase').textContent = title;
  if ($('micLabel').textContent !== label) $('micLabel').textContent = label;
  els.tidyBtn.disabled = busy || tidying || !els.editor.value.trim();
  $('learnNotice').hidden = !lastLearn || editing || busy || tidying;
  els.undoBtn.hidden = busy || editing || tidying || undoText === null;
  els.micBtn.disabled = tidying || state === 'finishing';
  fitTranscript();
}
function setStatus(msg, isErr) {
  els.status.textContent = msg || '';
  els.status.className = isErr ? 'err' : '';
}
function setState(s) {
  state = s;
  document.body.dataset.state = s;
  if (s === 'recording') {
    levels.fill(0);
    bars.forEach(bar => { bar.style.height = '4px'; });
  }
  render();
}

// ---------- 設定 ----------
function getKey() { return setting('gemini_api_key') || ''; }
const GROQ_STORE = 's2t_trial54_preview_groq';
const MEETING_ENGINE = 's2t_trial54_preview_meeting_engine';
const validGroqKey = key => /^gsk_[A-Za-z0-9_-]{20,}$/.test(key);
function groqSettings() {
  try {
    const data = JSON.parse(sessionStorage.getItem(GROQ_STORE) || localStorage.getItem(GROQ_STORE));
    return validGroqKey(data?.key) ? data : null;
  } catch { return null; }
}
const validKey = key => /^AIza[0-9A-Za-z_-]{20,}$/.test(key);
const selectedModels = () => Object.fromEntries(Object.entries(MODEL_SELECTS).map(([k, sel]) => [k, sel.value]));
let listRequest = 0;
let lastPage = 'key';

function updateOverview() {
  const key = getKey();
  const groq = groqSettings();
  $('keySummary').textContent = !key ? '未設定 · ここから始める' : '設定済み · Gemini Live';
  $('groqSummary').textContent = groq ? '複数人 · Whisper Large V3' : '任意 · 複数人の録音用';
  $('keySummary').classList.toggle('prompt', !key);
  $('modeSummary').textContent = document.querySelector('input[name=mode]:checked')?.value === 'SMART' ? '整形あり' : 'そのまま';
  const n = Object.values(selectedModels()).filter(Boolean).length;
  $('modelSummary').textContent = n ? `3用途のうち ${n} 件を指定` : 'すべておまかせ';
  $('dictSummary').textContent = parseDict(els.dictInput.value).total + ' 語';
}
// 「保存済み」はブラウザに保存できたことだけを示す。サービスには問い合わせない。
function keyState(field, saved) {
  const gemini = field === els.keyInput;
  const stored = !!saved;
  field.placeholder = stored ? '••••••••••••' : 'API キーを貼り付け';
  const ready = stored && (!field.value || field.value === saved);
  $(field.id + 'State').hidden = !ready;
  $(gemini ? 'testGemini' : 'testGroq').hidden = !ready;
  $(gemini ? 'deleteKey' : 'deleteGroq').hidden = !stored;
  if (gemini) els.showKey.parentElement.hidden = !stored;
}
// モデル一覧で認証と疎通だけを確認。音声・本文は送らない。
let keyTestRequest = null;
function resetKeyTest() {
  keyTestRequest?.abort();
  keyTestRequest = null;
  for (const button of els.setup.querySelectorAll('.keyTest')) {
    button.disabled = false;
    button.querySelector('.keyResult').textContent = '';
  }
}
async function testConnection(button, readKey) {
  const key = readKey();
  if (!key || keyTestRequest || button.hidden) return;
  const gemini = button === $('testGemini');
  const result = button.querySelector('.keyResult');
  const controller = new AbortController();
  keyTestRequest = controller;
  const timer = setTimeout(() => controller.abort(), 10000);
  button.disabled = true;
  result.className = 'keyResult';
  result.textContent = '確認中…';
  let failure = '';
  try {
    const url = gemini ? 'https://generativelanguage.googleapis.com/v1beta/models?pageSize=1'
                       : 'https://api.groq.com/openai/v1/models';
    const response = await fetch(url, {
      headers: gemini ? { 'x-goog-api-key': key } : { Authorization: 'Bearer ' + key },
      cache: 'no-store', redirect: 'error', signal: controller.signal
    });
    if (!response.ok) {
      const status = response.status;
      failure = status === 400 || status === 401 ? 'キーを確認' :
        status === 403 ? 'アクセス拒否' : status === 429 ? '利用制限中' :
        status >= 500 ? 'サービス障害' : '接続失敗';
      failure += ' (' + status + ')';
    } else {
      const body = await response.json();
      if (!Array.isArray(gemini ? body?.models : body?.data)) failure = '応答が不正です';
    }
  } catch {
    failure = controller.signal.aborted ? 'タイムアウト' : '通信できません';
  } finally {
    clearTimeout(timer);
  }
  if (keyTestRequest !== controller) return;
  keyTestRequest = null;
  button.disabled = false;
  result.className = 'keyResult ' + (failure ? 'ng' : 'ok');
  result.textContent = key === readKey() ? failure || '接続成功' : '';
}
$('testGemini').onclick = event => testConnection(event.currentTarget, getKey);
$('testGroq').onclick = event => testConnection(event.currentTarget, () => groqSettings()?.key);
function maskGemini() {
  els.showKey.checked = false;
  els.keyInput.type = 'password';
  els.keyInput.value = '';
}
function showPage(page) {
  resetKeyTest();
  const home = page === 'overview';
  const entry = document.querySelector('[data-page="' + page + '"]');
  els.setupErr.textContent = els.setupMsg.textContent = '';
  maskGemini();
  els.setup.querySelectorAll('.keyHelp[open]').forEach(help => { help.open = false; });
  els.exportKey.checked = false;
  $('groqInput').value = '';
  if (page === 'groq') {
    const saved = groqSettings();
    keyState($('groqInput'), saved?.key);
    $('groqSpeakers').checked = saved?.speakers === true;
    $('rememberGroq').checked = !!saved && !sessionStorage.getItem(GROQ_STORE);
  }
  if (page === 'key') {
    els.showKey.closest('details').open = false;
    keyState(els.keyInput, getKey());
  }
  $('closeSetup').hidden = !home;
  $('backSetup').hidden = home;
  $('setupTitle').textContent = home ? '設定' : entry.querySelector('span').firstChild.textContent;
  els.setup.querySelectorAll('section').forEach(el => { el.hidden = el.id !== page; });
  if (home) updateOverview();
  else lastPage = page;
  if (page === 'models') {
    const key = getKey();
    $('goKey').hidden = validKey(key);
    if (validKey(key)) loadModelList(key);
    else $('mProbe').textContent = 'キーを入力するとモデルの一覧を取得できます。';
  }
  $('setupBody').scrollTop = 0;
  $('setupTitle').focus({ preventScroll:true });
}
function resetModelList() {
  listRequest++;
  modelList = null;
  fillModelSelects(selectedModels());
  els.setup.querySelectorAll('.mstat').forEach(el => { el.textContent = ''; el.className = 'mstat'; });
}
function openSetup(err) {
  els.dictInput.value = setting('dict') || '';
  showDictCount();
  document.querySelectorAll('input[name=mode]').forEach(r => { r.checked = r.value === mode; });
  resetModelList();
  fillModelSelects(models);
  els.setup.showModal();
  showPage(err ? 'key' : 'overview');
  els.setupErr.textContent = err || '';
}
function closeSetup() {
  resetKeyTest();
  listRequest++;
  els.setup.close();
  els.keyInput.value = '';
  $('groqInput').value = '';
}
els.setup.querySelectorAll('[data-page]').forEach(btn => {
  btn.onclick = () => showPage(btn.dataset.page);
});
$('backSetup').onclick = () => {
  showPage('overview');
  document.querySelector('[data-page="' + lastPage + '"]').focus({ preventScroll:true });
};
els.setup.oncancel = e => {
  e.preventDefault();
  if ($('overview').hidden) $('backSetup').click();
  else $('closeSetup').click();
};
$('goKey').onclick = () => showPage('key');

$('resetModels').onclick = () => {
  fillModelSelects({});
  saveModels();
  Object.keys(MODEL_SELECTS).forEach(slot => checkModel(slot, '', ''));
};

// ---------- モデルの選択 ----------
const MODEL_SELECTS = { live: $('mLive'), fast: $('mFast'), smart: $('mSmart') };
// 文章を作るのに向かないモデル（音声合成・画像・埋め込み・専用ツールなど）は一覧から除く
const TEXT_EXCLUDE = /tts|image|banana|embedding|transcribe|robotics|computer-use|customtools|deep-research|antigravity|lyria|aqa|genie|decision/i;
let modelList = null;   // { live: [{id, name}], text: [{id, name}] }
let paidHidden = 0;     // 出していない「有料枠のみ」のモデルの数
// 各モデルが、このキーで使えるかの確認結果（1 日とっておく）。ok / paid（有料枠のみ）/ ng（使えない）
const PROBE_STORE = 's2t_trial54_preview_probe';
const PROBE_TTL = 24 * 3600 * 1000;
function keyTag(key) { let h = 0; for (const c of key) h = (h * 31 + c.charCodeAt(0)) | 0; return String(h); }   // キーそのものは保存しない
let probe = { tag: '', t: 0, res: {} };
try { probe = Object.assign(probe, JSON.parse(localStorage.getItem(PROBE_STORE) || '{}')); } catch (e) {}
// 使えないモデル（有料枠のみ・廃止）は 0.5 秒もかからずに断られる。
// 使えるモデルは返事に時間がかかることがあるので、1.5 秒たっても断られなければ「使える」とみなして打ち切る
const PROBE_WAIT = 1500;
async function probeText(id, key) {
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), PROBE_WAIT);
  try {
    const r = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${id}:streamGenerateContent?alt=sse`, {
      method: 'POST', signal: ac.signal,
      headers: { 'x-goog-api-key': key, 'Content-Type': 'application/json' },
      body: JSON.stringify({ contents: [{ role: 'user', parts: [{ text: 'OK' }] }], generationConfig: { maxOutputTokens: 8 } }) });
    if (r.ok) { ac.abort(); return 'ok'; }
    const msg = await r.text().catch(() => '');
    if (r.status === 429 && /limit: 0\b/.test(msg)) return 'paid';
    if (r.status === 429 || r.status >= 500) return 'ok';    // 混雑や一時的な上限は「使える」扱い
    return 'ng';
  } catch (e) {
    return (e && e.name === 'AbortError') ? 'ok' : null;
  } finally { clearTimeout(timer); }
}
function probeLive(id, key) {
  return new Promise((res) => {
    let done = false;
    const ws = new WebSocket(WS_BASE + '?key=' + encodeURIComponent(key));
    const fin = (v) => { if (done) return; done = true; try { ws.close(1000); } catch (e) {} res(v); };
    setTimeout(() => fin('ok'), PROBE_WAIT);   // 断られなければ使える
    ws.onopen = () => ws.send(JSON.stringify({ setup: { model: 'models/' + id, generationConfig: { responseModalities: ['TEXT'] },
      inputAudioTranscription: { languageCodes: ['ja-JP'], mode: 'VERBATIM' } } }));
    ws.onmessage = () => fin('ok');
    ws.onclose = (e) => fin(/quota|billing|limit/i.test(e.reason || '') ? 'paid' : 'ng');
  });
}
function showHiddenNote() {
  $('mProbe').textContent = paidHidden ? `有料枠のみのモデル ${paidHidden} 個は表示していません（課金を設定したキーなら表示されます）。` : '';
}
async function probeAll(key, request) {
  const tag = keyTag(key);
  if (probe.tag !== tag || Date.now() - probe.t > PROBE_TTL) probe = { tag, t: Date.now(), res: {} };
  const jobs = [];
  modelList.live.forEach((m) => { if (!(m.id in probe.res)) jobs.push(['live', m.id]); });
  modelList.text.forEach((m) => { if (!(m.id in probe.res)) jobs.push(['text', m.id]); });
  if (!jobs.length) { showHiddenNote(); return; }
  const note = $('mProbe');
  note.textContent = '使えるモデルを確かめています…';
  await Promise.all(jobs.map(async ([kind, id]) => {   // 全部いっぺんに確かめる
    const v = kind === 'live' ? await probeLive(id, key) : await probeText(id, key);
    if (request === listRequest && v) probe.res[id] = v;
  }));
  if (request !== listRequest) return;
  localStorage.setItem(PROBE_STORE, JSON.stringify(probe));
  fillModelSelects(selectedModels());
  showHiddenNote();
}
function fillModelSelects(chosen) {
  paidHidden = 0;
  Object.entries(MODEL_SELECTS).forEach(([slot, sel]) => {
    const list = modelList ? (slot === 'live' ? modelList.live : modelList.text) : [];
    const cur = chosen[slot] || '';
    sel.innerHTML = '';
    const auto = document.createElement('option');
    auto.value = ''; auto.textContent = `おまかせ（${DEFAULT_MODELS[slot].replace(/^gemini-/, '')}）`;
    sel.appendChild(auto);
    const ids = new Set();
    // このキーで使えないモデル（有料枠のみ・廃止など）は出さない。今選んでいるものだけは、理由を添えて残す
    let hiddenPaid = 0;
    list.forEach((m) => {
      ids.add(m.id);
      const r = probe.res[m.id];
      const unusable = r === 'paid' || r === 'ng';
      if (unusable && m.id !== cur) { if (r === 'paid') hiddenPaid++; return; }
      const o = document.createElement('option');
      o.value = m.id;
      o.textContent = m.id + (r === 'paid' ? '（有料枠のみ）' : r === 'ng' ? '（使えません）' : m.id === DEFAULT_MODELS[slot] ? '（おまかせと同じ）' : '');
      sel.appendChild(o);
    });
    if (slot !== 'live') paidHidden = Math.max(paidHidden, hiddenPaid);
    if (cur && !ids.has(cur)) {   // 一覧が取れない・一覧から消えたモデル
      const o = document.createElement('option');
      o.value = cur; o.textContent = cur + (modelList ? '（一覧にありません）' : '');
      sel.appendChild(o);
    }
    sel.value = cur;
  });
}
async function loadModelList(key) {
  const request = ++listRequest;
  const stat = $('mProbe');
  stat.className = 'mstat';
  stat.textContent = 'モデル一覧を取得中…';
  try {
    const r = await fetch('https://generativelanguage.googleapis.com/v1beta/models?pageSize=1000', { headers: { 'x-goog-api-key': key } });
    if (!r.ok) throw new Error('HTTP ' + r.status);
    const j = await r.json();
    if (request !== listRequest) return;
    const all = (j.models || []).map((m) => ({ id: m.name.replace(/^models\//, ''), name: m.displayName || '', methods: m.supportedGenerationMethods || [] }));
    modelList = {
      live: all.filter((m) => m.methods.includes('bidiGenerateContent') && /transcribe/i.test(m.id)),
      text: all.filter((m) => m.methods.includes('generateContent') && /^(gemini|gemma)/.test(m.id) && !TEXT_EXCLUDE.test(m.id)),
    };
    const tag = keyTag(key);
    if (probe.tag !== tag || Date.now() - probe.t > PROBE_TTL) probe = { tag, t: Date.now(), res: {} };
    fillModelSelects(selectedModels());
    await probeAll(key, request);
  } catch (e) {
    if (request !== listRequest) return;
    stat.className = 'mstat ng'; stat.textContent = 'モデルの一覧を取得できませんでした（キーを確かめてください）。';
  }
}
// 選んだモデルが、このキー（無料枠）で使えるかを 1 回だけ確かめる
async function checkModel(slot, model, key) {
  const stat = $('m' + slot[0].toUpperCase() + slot.slice(1) + 'Stat');
  if (!model) { stat.className = 'mstat'; stat.textContent = ''; return; }
  if (!key) { stat.className = 'mstat'; stat.textContent = 'キーを入れると、使えるかを確かめられます。'; return; }
  stat.className = 'mstat'; stat.textContent = '確かめています…';
  const show = (ok, msg) => { if (getKey() !== key || MODEL_SELECTS[slot].value !== model) return; stat.className = 'mstat ' + (ok ? 'ok' : 'ng'); stat.textContent = msg; };
  if (slot === 'live') {
    const ws = new WebSocket(WS_BASE + '?key=' + encodeURIComponent(key));
    let done = false;
    const fin = (ok, msg) => { if (done) return; done = true; show(ok, msg); try { ws.close(1000); } catch (e) {} };
    setTimeout(() => fin(false, '✗ 応答がありませんでした。'), 10000);
    ws.onopen = () => ws.send(JSON.stringify({ setup: { model: 'models/' + model, generationConfig: { responseModalities: ['TEXT'] },
      inputAudioTranscription: { languageCodes: ['ja-JP'], mode: 'VERBATIM' } } }));
    ws.onmessage = () => fin(true, '✓ 使えます');
    ws.onclose = (e) => fin(false, '✗ 使えません' + (e.reason ? '：' + e.reason.slice(0, 80) : ''));
    return;
  }
  try {
    await callModelOnce(model, '「OK」とだけ返してください。', 'テスト', key);
    show(true, '✓ 使えます');
    if (probe.tag === keyTag(key)) probe.res[model] = 'ok';
  } catch (e) {
    show(false, /有料枠のみ/.test(e.message) ? '✗ 有料枠のみ' : '✗ ' + e.message.replace(/設定でモデルを選び直してください。|もう一度押してください。/, ''));
  }
}
Object.entries(MODEL_SELECTS).forEach(([slot, sel]) => {
  sel.onchange = () => { saveModels(); checkModel(slot, sel.value, getKey()); };
});
$('openSetup').onclick = () => openSetup();
$('closeSetup').onclick = () => { closeSetup(); render(); };
els.showKey.onchange = () => {
  if (els.showKey.checked) {
    els.keyInput.type = 'text';
    els.keyInput.value = getKey();
    els.keyInput.select();
  } else maskGemini();
  keyState(els.keyInput, getKey());
};
els.showKey.closest('details').ontoggle = event => {
  if (!event.target.open && els.showKey.checked) maskGemini();
};
function saveMode() {
  mode = document.querySelector('input[name=mode]:checked').value;
  localStorage.setItem(MODE_STORE, mode);
}
function saveDictionary() {
  clearLearnNotice();
  localStorage.setItem(DICT_STORE, els.dictInput.value);
  dict = parseDict(els.dictInput.value);
  showDictCount();
}
function saveModels() {
  models = Object.fromEntries(Object.entries(selectedModels()).filter(([, id]) => id));
  localStorage.setItem(MODELS_STORE, JSON.stringify(models));
  liveOverride = null;
  liveTried.clear();
}
function saveApiKey(key) {
  if (key) localStorage.setItem(KEY_STORE, key);
  else localStorage.removeItem(KEY_STORE);
  localStorage.removeItem('s2t_trial54_gemini_api_key');
  liveOverride = null;
  liveTried.clear();
  resetModelList();
  setStatus('');
}
document.querySelectorAll('input[name=mode]').forEach(r => { r.onchange = saveMode; });
els.dictInput.oninput = saveDictionary;
function saveGroq(key) {
  const speakers = $('groqSpeakers').checked;
  const remember = $('rememberGroq').checked;
  (remember ? localStorage : sessionStorage).setItem(GROQ_STORE, JSON.stringify({key, speakers}));
  (remember ? sessionStorage : localStorage).removeItem(GROQ_STORE);
}

// 貼り付けはすぐ保存。手入力は途中の値を保存せず、確定時にだけ検査する。
function bindKeyInput(field, read, valid, save, prefix) {
  const help = field.closest('section').querySelector('.keyHelp');
  field.onfocus = () => { help.open = false; };
  function commit() {
    const key = field.value.trim();
    els.setupErr.textContent = '';
    if (!key) { keyState(field, read()); return; }
    if (!valid(key)) {
      els.setupErr.textContent = prefix + ' で始まるキーを最後まで貼り付けてください。';
      return;
    }
    try {
      if (key !== read()) save(key);
    } catch {
      els.setupErr.textContent = 'キーを保存できません。ブラウザの保存設定を確認してください。';
      return;
    }
    if (field === els.keyInput) maskGemini();
    else field.value = '';
    keyState(field, read());
    field.blur();
  }
  field.oninput = event => {
    resetKeyTest();
    els.setupErr.textContent = '';
    keyState(field, read());
    if (event.isComposing || event.inputType?.startsWith('delete')) return;
    if (event.inputType !== 'insertText' || event.data?.length > 1) commit();
  };
  field.onchange = commit;
  field.onkeydown = event => {
    if (event.key === 'Enter' && !event.isComposing) field.blur();
  };
}
bindKeyInput(els.keyInput, getKey, validKey, saveApiKey, 'AIza');
bindKeyInput($('groqInput'), () => groqSettings()?.key, validGroqKey, saveGroq, 'gsk_');
for (const box of [$('groqSpeakers'), $('rememberGroq')]) {
  box.onchange = () => {
    els.setupErr.textContent = '';
    if (box === $('groqSpeakers') && box.checked && !getKey()) {
      box.checked = false;
      els.setupErr.textContent = '話者を分けるには、先に Gemini キーを設定してください。';
      return;
    }
    const saved = groqSettings();
    if (!saved) return;
    try { saveGroq(saved.key); }
    catch {
      box.checked = !box.checked;
      els.setupErr.textContent = '設定を保存できませんでした。';
    }
  };
}
$('deleteKey').onclick = () => {
  if (!confirm('この端末から Gemini キーを削除しますか？')) return;
  saveApiKey('');
  showPage('key');
};
$('deleteGroq').onclick = () => {
  if (!confirm('Groq キーを削除しますか？ 新しい録音は Gemini に戻ります。')) return;
  localStorage.removeItem(GROQ_STORE);
  sessionStorage.removeItem(GROQ_STORE);
  if (localStorage.getItem(MEETING_ENGINE) === 'groq') localStorage.removeItem(MEETING_ENGINE);
  showPage('groq');
};

// ---------- 設定の書き出し・読み込み ----------
function stamp(withSeconds = false) {
  const d = new Date();
  const pad = n => String(n).padStart(2, '0');
  const date = `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}`;
  const time = `${pad(d.getHours())}${pad(d.getMinutes())}`;
  return date + '_' + time + (withSeconds ? pad(d.getSeconds()) : '');
}
// 共有シート（iPhone は「"ファイル"に保存」で保存先を選べる）、使えなければダウンロード
async function shareFile(file) {
  try {
    if (navigator.canShare && navigator.canShare({ files: [file] })) { await navigator.share({ files: [file], title: file.name }); return; }
  } catch (e) { if (e && e.name === 'AbortError') return; }
  const a = document.createElement('a');
  a.href = URL.createObjectURL(file); a.download = file.name;
  (els.setup.open ? els.setup : document.body).appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 10000);
}
$('exportBtn').onclick = () => {
  const sel = document.querySelector('input[name=mode]:checked');
  const data = { app: EXPORT_APP, format: 1, exportedAt: new Date().toISOString(),
    mode: sel ? sel.value : mode, dictionary: els.dictInput.value,
    models: selectedModels() };
  if (els.exportKey.checked) {
    const k = getKey();
    if (k) data.apiKey = k;
  }
  const name = `speech2text-live-設定_${stamp()}.json`;
  shareFile(new File([JSON.stringify(data, null, 2)], name, { type: 'application/json' }));
};
$('importBtn').onclick = () => { els.importFile.value = ''; els.importFile.click(); };
els.importFile.onchange = async () => {
  const f = els.importFile.files && els.importFile.files[0];
  if (!f) return;
  els.setupErr.textContent = ''; els.setupMsg.textContent = '';
  let data;
  try { data = JSON.parse(await f.text()); } catch (e) { els.setupErr.textContent = '読み込めませんでした（設定ファイルではないようです）。'; return; }
  if (!data || data.app !== EXPORT_APP) { els.setupErr.textContent = 'このアプリの設定ファイルではありません。'; return; }
  if (data.apiKey && (typeof data.apiKey !== 'string' || !validKey(data.apiKey))) {
    els.setupErr.textContent = 'API キーの形式が正しくないため、読み込みませんでした。';
    return;
  }
  if (typeof data.dictionary === 'string') {
    els.dictInput.value = data.dictionary;
    saveDictionary();
  }
  if (data.mode === 'SMART' || data.mode === 'VERBATIM') {
    document.querySelector('input[name=mode][value="' + data.mode + '"]').checked = true;
    saveMode();
  }
  if (data.apiKey) saveApiKey(data.apiKey);
  if (data.models && typeof data.models === 'object') {
    const m = {}; Object.keys(MODEL_SELECTS).forEach((k) => { if (typeof data.models[k] === 'string') m[k] = data.models[k]; });
    fillModelSelects(m);
    saveModels();
  }
  showPage('overview');
  const n = parseDict(els.dictInput.value).total;
  els.setupMsg.textContent = `読み込みました（辞書 ${n} 語` + (data.apiKey ? '・API キーあり' : '') + '）。';
};

// ---------- コピー・保存・クリア ----------
let copyTimer, copiedButton;
function resetCopyFeedback() {
  clearTimeout(copyTimer);
  copiedButton?.classList.remove('copied');
  copiedButton = null;
  $('copyAnnouncement').textContent = '';
}
function showCopied(button = els.copy) {
  if (!button.isConnected) return;
  resetCopyFeedback();
  if (/^(自動)?コピーできません/.test(els.status.textContent)) setStatus('');
  copiedButton = button;
  button.classList.add('copied');
  $('copyAnnouncement').textContent = 'コピーしました';
  copyTimer = setTimeout(resetCopyFeedback, 1500);
}
// 古い方法（画面に出さない入力欄を選択してコピー）。navigator.clipboard が使えないときの予備
function execCopy(text) {
  const ta = document.createElement('textarea');
  ta.value = text; ta.setAttribute('readonly', '');
  ta.style.cssText = 'position:fixed;top:0;left:0;width:1px;height:1px;opacity:0;font-size:16px;';
  document.body.appendChild(ta);
  const r = document.createRange(); r.selectNodeContents(ta);
  const sel = getSelection(); sel.removeAllRanges(); sel.addRange(r);
  ta.setSelectionRange(0, text.length);
  let ok = false; try { ok = document.execCommand('copy'); } catch (e) { ok = false; }
  sel.removeAllRanges(); ta.remove();
  return ok;
}
// タップの処理の中で呼ぶ
async function copyNow(text) {
  let ok = false;
  try { await navigator.clipboard.writeText(text); ok = true; } catch (e) { ok = execCopy(text); }
  if (state === 'idle' && text === els.editor.value) {
    if (ok) showCopied();
    else {
      resetCopyFeedback();
      setStatus('コピーできませんでした。本文を選択してコピーしてください。', true);
    }
  }
  return ok;
}
// タップの処理の中で同期的に呼ぶ（iOS は、後で届く文章を Promise で渡す形なら許可する）
// 戻り値はコピーできたかどうか（true / false）。quiet のときは表示を変えない
function copyWhenReady(textPromise, quiet) {
  let p;
  if (window.ClipboardItem && navigator.clipboard && navigator.clipboard.write) {
    try {
      const item = new ClipboardItem({ 'text/plain': textPromise.then((t) => new Blob([t], { type: 'text/plain' })) });
      p = navigator.clipboard.write([item]).then(() => true, () => false);
    } catch (e) { p = null; }
  }
  if (!p) p = textPromise.then((t) => t && navigator.clipboard?.writeText ? navigator.clipboard.writeText(t).then(() => true, () => false) : false, () => false);
  if (!quiet) Promise.all([p, textPromise.catch(() => '')]).then(([ok, t]) => {
    if (state !== 'idle' || t !== els.editor.value) return;
    if (ok && t) showCopied();
    else setStatus('自動コピーできませんでした。「コピー」を押してください。', true);
  });
  return p;
}
els.copy.onclick = () => { if (els.editor.value) copyNow(els.editor.value); };
els.copy.addEventListener('pointerdown', (e) => e.preventDefault());   // 編集中にキーボードの選択を崩さない
els.clear.onclick = () => {
  closeSheet();
  if (!els.editor.value) return;
  undoText = els.editor.value;
  els.editor.value = '';
  saveNow(); setStatus('消去しました。'); render();
};
// AirDrop でもファイル名を指定できるよう、本文を名前付きファイルで渡す。
function exportTranscript() {
  closeSheet();
  const text = els.editor.value;
  if (!text) return;
  const name = `文字起こし_${stamp(true)}.txt`;
  return shareFile(new File([text], name, { type: 'text/plain' }));
}
$('share').onclick = exportTranscript;
els.save.onclick = exportTranscript;
els.editor.addEventListener('input', e => {
  undoText = null;
  if (!els.editor.value && !e.isComposing) saveNow(); else autosave();
  setStatus('');
  if (!e.isComposing) render();
});
window.addEventListener('pagehide', () => {
  if (editing) endEditor();
  saveNow();
  undoText = null;
  els.undoBtn.hidden = true;
});
// iOS ではソフトウェアキーボードが表示されても 100dvh が変化しない場合がある。
let keyboardOpen = false;
let fullHeight = 0;
let composing = false;
// タップ前の本文内の位置を記録。文字選択はブラウザに任せ、開いた直後だけ表示位置を補正する。
let tapAnchor = null;
els.editor.addEventListener('pointerdown', e => {
  tapAnchor = null;
  if (editing || !e.isPrimary) return;
  const field = els.editor;
  const rect = field.getBoundingClientRect();
  tapAnchor = {
    lineY: field.scrollTop + e.clientY - rect.top,
    screenY: e.clientY - (window.visualViewport?.offsetTop || 0),
    top: field.scrollTop, width: rect.width, time: performance.now()
  };
}, {passive:true});
els.editor.addEventListener('pointercancel', () => { tapAnchor = null; });
els.editor.addEventListener('beforeinput', () => { tapAnchor = null; });
function keepTappedLine() {
  const anchor = tapAnchor;
  if (!anchor || !editing || performance.now() - anchor.time > 950) return;
  const field = els.editor;
  const rect = field.getBoundingClientRect();
  if (Math.abs(rect.width - anchor.width) > 2) return;
  if (!keyboardOpen) { field.scrollTop = anchor.top; return; }
  const inset = Math.min(rect.height / 3, parseFloat(getComputedStyle(field).lineHeight) * 1.4);
  const target = anchor.screenY - rect.top + (window.visualViewport?.offsetTop || 0);
  const scroll = anchor.lineY - Math.max(inset, Math.min(target, rect.height - inset));
  // 先頭付近では負のスクロールができない。余白も本文と一緒にスクロールさせる。
  const space = Math.max(0, Math.min(-scroll, rect.height * .22));
  field.style.paddingTop = space + 'px';
  field.scrollTop = scroll + space;
}
function endEditor() {
  if (!editing) return;
  finishEditing();
  render();
}
// iOS ではキーボードを閉じても入力欄にフォーカスが残ることがある。
function fitEditor() {
  const view = window.visualViewport;
  if (!editing || !view || view.scale !== 1) return;
  const height = view.height;
  if (fullHeight - height > 120) keyboardOpen = true;
  else if (keyboardOpen && fullHeight - height < 60 && !composing) {
    endEditor();
    return;
  }
  document.body.classList.toggle('keyboard', keyboardOpen);
  document.body.style.height = height + 'px';
  document.body.style.setProperty('--view-top', view.offsetTop + 'px');
  keepTappedLine();
  requestAnimationFrame(keepTappedLine);
}
window.visualViewport?.addEventListener('resize', fitEditor);
window.visualViewport?.addEventListener('scroll', () => {
  if (keyboardOpen && window.visualViewport.scale === 1) {
    document.body.style.setProperty('--view-top', window.visualViewport.offsetTop + 'px');
  }
});
els.editor.addEventListener('compositionstart', () => { composing = true; });
els.editor.addEventListener('compositionend', () => {
  composing = false;
  if (editing) fitEditor();
});
els.editor.addEventListener('focus', () => {
  if (!editing && !tidying && state === 'idle') {
    fullHeight = window.visualViewport?.height || innerHeight;
    editOriginal = els.editor.value;
    editing = true;
    render();
  }
  fitEditor();
});
els.editor.addEventListener('blur', () => {
  // 変換確定時の最後の input を受け取ってから、編集前後を一度だけ比較する。
  setTimeout(() => {
    if (document.activeElement !== els.editor) {
      composing = false;
      endEditor();
    }
  }, 0);
});
// マウスで再開ボタンを押した際、click より前に blur で配置が変わるのを防ぐ。
els.micBtn.addEventListener('mousedown', e => { if (editing) e.preventDefault(); });
document.body.addEventListener('click', e => {
  if (editing && !e.target.closest('textarea, button')) endEditor();
});
els.editor.addEventListener('keydown', e => {
  if (e.key === 'Escape' && !e.isComposing) endEditor();
});

// ---------- 整える（文章モデルで、つなぎ言葉・言い直し・句読点を整える） ----------
const CLEAN_PROMPT = `あなたは音声入力の文字起こしを整える編集者です。次のルールで、渡された文章を整えてください。
- 「えーと」「あの」「まあ」などのつなぎ言葉を除く
- 言い直しは、言い直した後の内容だけを残す（例：「火曜日、いや水曜日」→「水曜日」）
- 句読点を整え、日本語と英数字の間の余計な空白を除く
- 意味・内容・語調は変えない。話していない内容を足さない。要約しない。順番を変えない
- 専門用語の表記は辞書のとおりにする
- 改行（段落）はそのまま残す
- 整えた文章だけを出力する（前置きや説明は書かない）`;

// 段落（改行）単位でまとめて約 CLEAN_CHUNK 字ずつに分ける。長すぎる段落は「。」で分ける。
// 戻り値は { text, sep } の配列で、整えた text の後ろに sep（改行か空）をつなげれば元の形に戻る。
function splitForClean(text) {
  const units = [];
  text.split('\n').forEach((para) => {
    if (para.length <= CLEAN_CHUNK) { units.push({ text: para, sep: '\n' }); return; }
    const sents = para.match(/[^。！？!?]+[。！？!?]*/g) || [para];
    let cur = '';
    sents.forEach((x) => { if (cur && (cur + x).length > CLEAN_CHUNK) { units.push({ text: cur, sep: '' }); cur = ''; } cur += x; });
    units.push({ text: cur, sep: '\n' });
  });
  const chunks = [];
  for (const u of units) {
    const last = chunks[chunks.length - 1];
    if (last && last.sep === '\n' && (last.text + '\n' + u.text).length <= CLEAN_CHUNK) { last.text += '\n' + u.text; last.sep = u.sep; }
    else chunks.push({ text: u.text, sep: u.sep });
  }
  return chunks;
}

// 選んだモデルが使えない（見つからない・無料枠なし）ときは、おまかせのモデルでやり直す
let modelNote = '';
async function callModel(slot, sys, text) {
  // 選んだモデル → その用途のおまかせ → 速いほうのおまかせ（常に最新版）の順に試す
  const cands = [...new Set([modelFor(slot), DEFAULT_MODELS[slot], DEFAULT_MODELS.fast])];
  for (let i = 0; i < cands.length; i++) {
    try {
      const out = await callModelOnce(cands[i], sys, text);
      if (i > 0) modelNote = `モデル（${cands[0]}）が使えないため、${cands[i]} で行いました。`;
      return out;
    } catch (e) {
      if (!e.unusable || i === cands.length - 1) throw e;
    }
  }
}
async function callModelOnce(model, sys, text, key) {
  const r = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`, {
    method: 'POST',
    headers: { 'x-goog-api-key': key || getKey(), 'Content-Type': 'application/json' },
    body: JSON.stringify({ systemInstruction: { parts: [{ text: sys + (dict.vocab.length ? '\n\n辞書（この表記を使う）：' + dict.vocab.join('、') : '') }] },
      contents: [{ role: 'user', parts: [{ text }] }], generationConfig: { temperature: 0.2 } }),
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) {
    const msg = (j.error && j.error.message) || ('HTTP ' + r.status);
    const noFree = r.status === 429 && /limit: 0\b/.test(msg);
    const err = new Error(noFree ? `このモデル（${model}）は有料枠のみです。設定でモデルを選び直してください。`
      : r.status === 429 ? '無料枠の上限に達しました。しばらく待ってからもう一度押してください。'
      : r.status === 503 ? '混み合っています。少し待ってからもう一度押してください。'
      : /API key/i.test(msg) ? 'API キーが無効です。' : 'うまくいきませんでした：' + msg);
    err.unusable = noFree || r.status === 404;
    throw err;
  }
  return applyDict(((j.candidates && j.candidates[0] && j.candidates[0].content && j.candidates[0].content.parts) || [])
    .map((p) => p.text || '').join('')).trim();
}

async function cleanChunk(text) {
  if (!text.trim()) return { text, kept: false };
  const out = await callModel('fast', CLEAN_PROMPT, text);
  // 長さが極端に変わったときは、内容を落とした（または足した）おそれがあるので元のまま残す
  const ratio = out.length / Math.max(1, text.trim().length);
  if (!out || ratio < 0.5 || ratio > 1.5) return { text, kept: true };
  return { text: out, kept: false };
}

function tidyText(original) {
  const chunks = splitForClean(original);
  const results = new Array(chunks.length);
  let done = 0, kept = 0, next = 0;
  setStatus(`整えています… 0/${chunks.length}`);
  const worker = async () => {
    while (next < chunks.length) {
      const i = next++;
      const r = await cleanChunk(chunks[i].text);
      results[i] = r.text; if (r.kept) kept++;
      done++; setStatus(`整えています… ${done}/${chunks.length}`);
    }
  };
  return Promise.all([worker(), worker()]).then(() => ({
    text: chunks.map((c, i) => results[i] + c.sep).join('').replace(/\n+$/, ''),
    kept,
  }));
}

// ---------- 整え方を選ぶ ----------
const COMMON_RULES = `入力は音声入力の文字起こしです。
- 話していない事実・数字・名前・日付を足さない（話に出ていないことは書かない）
- 人の呼び方（さん・様など）や固有名詞・専門用語の表記は変えない
- 日本語と英数字の間の余計な空白は除く
- 出力は本文だけ。前置き・説明・Markdown の記号（#、**）は使わない`;
const STYLES = [
  { id: 'tidy', label: '✨ 整える', sub: 'つなぎ言葉を除く' },
  { id: 'topic', label: '📑 話題別', sub: '話題ごとに区切る', model: 'fast', keep: true,
    prompt: `話題が変わるところで区切り、各まとまりの前に【話題名】という短い見出しを 1 行で付けてください。本文は「えーと」などのつなぎ言葉と言い直しを除いて句読点を整えるだけにし、要約・省略・言い換えはしないでください。まとまりの間は空行を 1 行入れてください。\n${COMMON_RULES}` },
  { id: 'point', label: '📝 要点', sub: '箇条書きにまとめる', model: 'fast', sep: true,
    prompt: `話題ごとに【話題名】の見出しを付け、その下に要点を「・」で始まる短い箇条書きにしてください。細かい言い回しは省いてよいですが、日時・場所・人・数字は残してください。話題の間は空行を 1 行入れてください。\n${COMMON_RULES}` },
  { id: 'minutes', label: '🗂 議事録', sub: '決まったこと・やること', model: 'smart',
    prompt: `次の 3 つの見出しで議事録の形にしてください。\n【話したこと】話題ごとに「・」の箇条書き\n【決まったこと】決定事項を「・」の箇条書き\n【やること】「・内容（担当：○○、期限：○○）」の形。担当や期限が話に出ていなければ、その部分は書かない\n当てはまるものがない見出しには「・なし」と書いてください。見出しの間は空行を 1 行入れてください。\n${COMMON_RULES}` },
  { id: 'mail', label: '✉️ メール', sub: '丁寧な文にする', model: 'smart',
    prompt: `この内容を伝える、丁寧で簡潔なメールの本文にしてください。宛名は「○○様」、最初に短いあいさつ、最後に「よろしくお願いいたします。」で結び、署名と件名は付けないでください。必要なら箇条書きを使ってかまいません。\n${COMMON_RULES}` },
];
const sheet = $('sheet');
const styleIcons = {
  tidy:'M10 4q1 8 9 9-8 1-9 9-1-8-9-9 8-1 9-9ZM19 2v6m-3-3h6',
  topic:'M3 4h18v6H3zM3 14h18v6H3z',
  point:'M3 5h1m4 0h13M3 12h1m4 0h13M3 19h1m4 0h13',
  minutes:'M8 5H5v16h14V5h-3M8 3h8v4H8zM9 12h6m-6 4h6',
  mail:'M2 5h20v14H2zM2 6l10 8L22 6'
};
STYLES.forEach((st) => {
  const b = document.createElement('button');
  b.className = 'sheet-item' + (st.sep ? ' sep' : '');

  b.innerHTML = `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="${styleIcons[st.id]}"/></svg><span>${st.label.slice(st.label.indexOf(' ') + 1)}</span><small>${st.sub}</small>`;
  b.onclick = () => { closeSheet(); runStyle(st); };
  $('sheetItems').appendChild(b);
});
function openSheet(more = false) {
  $('sheetTitle').textContent = more ? 'その他の操作' : '整え方を選択';
  $('sheetItems').hidden = more;
  $('moreItems').hidden = !more;
  $('share').hidden = !navigator.share;
  sheet.showModal();
}
function closeSheet() { sheet.close(); }
$('moreBtn').onclick = () => openSheet(true);
$('sheetCancel').onclick = closeSheet;
sheet.addEventListener('click', (e) => { if (e.target === sheet) closeSheet(); });

// 全文を 1 回で渡す整え方（話題別・要点・議事録・メール）
async function styleText(st, original) {
  setStatus(`${st.label.slice(st.label.indexOf(' ') + 1)}を作っています…`);
  const out = await callModel(st.model, st.prompt, original);
  if (!out) throw new Error('うまくいきませんでした。もう一度押してください。');
  if (st.keep) {   // 本文を残す整え方は、長さが極端に変わったら使わない
    const ratio = out.length / Math.max(1, original.trim().length);
    if (ratio < 0.6 || ratio > 1.7) throw new Error('内容が変わりすぎたため、元のままにしました。もう一度押すか「✨ 整える」を使ってください。');
  }
  return { text: out, kept: 0 };
}

els.tidyBtn.onclick = () => {
  if (!els.editor.value.trim() || tidying || state !== 'idle') return;
  if (!getKey()) { openSetup(); return; }
  els.editor.blur();
  openSheet();
};

function runStyle(st) {
  const original = els.editor.value;
  if (!original.trim() || tidying || state !== 'idle') return;
  const name = st.label.slice(st.label.indexOf(' ') + 1);
  tidying = true; modelNote = ''; render();
  const job = st.id === 'tidy' ? tidyText(original) : styleText(st, original);
  // 整えた文章をクリップボードへ（タップの処理の中で渡す必要がある）
  const copied = copyWhenReady(job.then((r) => r.text), true);
  job.then(async (r) => {
    if (r.text !== original) undoText = original;
    els.editor.value = r.text;
    saveNow();
    tidying = false; render();
    const ok = await copied;
    if (state !== 'idle' || els.editor.value !== r.text) return;
    if (ok) showCopied();
    setStatus(`「${name}」にしました。` + (ok ? '' : '自動コピーできませんでした。「コピー」を押してください。')
      + (r.kept ? `${r.kept} か所は内容が変わりすぎたため元のままです。` : '') + (undoText === null ? '' : '「元に戻す」で戻せます。') + modelNote, !!r.kept || !!modelNote);
  }).catch((e) => {
    tidying = false; render();
    setStatus(e.message || 'うまくいきませんでした。', true);
  });
}
els.undoBtn.onclick = () => {
  const prev = undoText;
  if (prev == null) return;
  els.editor.value = prev;
  undoText = null;
  saveNow(); setStatus('元に戻しました。'); render();
};

// ---------- 録音の開始・停止 ----------
// 停止後は本文のタップとドラッグを標準の編集欄に任せる。
let touch;
function recordSurface(target) {
  if (state === 'recording') {
    return target.closest('#pad') && !target.closest('button, textarea, footer, #notice, #job') &&
      !document.body.classList.contains('turnEditing');
  }
  return target.closest('#pad.tappable') && !target.closest('textarea, footer, #meeting');
}
document.addEventListener('pointerdown', e => {
  touch = {x:e.clientX, y:e.clientY, state, moved:!e.isPrimary || !recordSurface(e.target)};
}, {passive:true});
document.addEventListener('pointermove', e => {
  if (touch && Math.hypot(e.clientX-touch.x, e.clientY-touch.y) > 10) touch.moved = true;
}, {passive:true});
document.addEventListener('pointercancel', () => { touch = null; });
let attempt = 0;
els.pad.addEventListener('click', e => {
  if (!recordSurface(e.target) || tidying || sheet.open || els.setup.open) return;
  if (state === 'idle' && (editing || (!Conference.multi() && els.editor.value)) && !e.target.closest('#micBtn')) return;
  if (e.detail && (!touch || touch.moved || touch.state !== state)) return;

  if (state === 'recording') stop(true);
  else if (state === 'connecting') stop(false);
  else if (state === 'idle' && !tidying) {
    if (editing && !getKey()) endEditor();
    Conference.begin();
  }
});

// 通常録音と端末内の比較で、同じマイク入力と音声処理を使用する。
async function connectMicrophone(id, onBlock, onInterrupt, compare = false) {
  // AudioContext はタップの処理の中で作る（iOS の制約）
  ctx = new (window.AudioContext || window.webkitAudioContext)();
  const resumeP = ctx.resume();
  resumeP.catch(() => {});
  // 会議室では通話用の音声処理との二重補正を避ける。未対応でも録音を拒否しない。
  const room = roomMic || compare;
  const systemProcessing = !rawMic && !room;
  const audio = deviceMic && !compare ? { channelCount: 1, autoGainControl: { ideal: true } } : {
    channelCount: 1, echoCancellation: systemProcessing,
    noiseSuppression: systemProcessing, autoGainControl: systemProcessing
  };
  const incoming = await navigator.mediaDevices.getUserMedia({ audio });
  if (id !== attempt) { incoming.getTracks().forEach(t => t.stop()); return; }
  stream = incoming;
  for (const track of stream.getAudioTracks()) {
    const interrupt = () => { if (id === attempt) onInterrupt(); };
    track.onended = interrupt;
    track.onmute = interrupt;
  }
  await resumeP;
  if (id !== attempt) return;
  const url = workletUrl;
  try { await ctx.audioWorklet.addModule(url); }
  catch (error) {
    if (id !== attempt) return;
    if (!url.startsWith('blob:')) throw error;
    await ctx.audioWorklet.addModule('pcm-worklet.js?v=' + VERSION);
  }
  if (id !== attempt) return;
  const systemGain = room && stream.getAudioTracks()[0]?.getSettings?.().autoGainControl === true;
  if (audioDebug && !compare) {
    const track = stream.getAudioTracks()[0];
    const reported = track?.getSettings?.() || {};
    const agc = reported.autoGainControl;
    $('captureInfo').textContent = [
      Conference.usesGroq() ? '' : manualVad ? '自動発話検出オフ' : '自動発話検出オン',
      track?.label || 'マイク名不明',
      typeof agc === 'boolean' ? '端末の自動ゲイン' + (agc ? 'オン' : 'オフ') : deviceMic ? '端末の自動ゲイン不明' : '',
    ].filter(Boolean).join(' ・ ');
  }
  node = new AudioWorkletNode(ctx, 'pcm-worklet', {
    processorOptions: { rawMic, room, systemGain, compare, debug: audioDebug && !compare, pickup: Conference.pickup(),
      // Android の自動ゲインは引き続きオフ。原音・端末補正・比較用の経路はそのまま。
      filters: compare ? null : Conference.filters() }
  });
  node.port.onmessage = (e) => { if (id === attempt) onBlock(e.data); };
  ctx.createMediaStreamSource(stream).connect(node);
}

async function start() {
  const key = getKey();
  const groq = Conference.usesGroq();
  if (!key && !groq) { openSetup(); return; }
  if (editing) finishEditing();
  base = Conference.multi() ? '' : els.editor.value;
  sessions = []; active = null; retries = [];
  shortLegs = 0;
  meetingTail.drain();
  setStatus('');
  const id = ++attempt;
  resetDiagnostic();
  setState('connecting');
  keepAwake();
  try {
    await connectMicrophone(id, data => {
      if (audioDebug) sendAudio(data.pcm, data.inputPower);
      else sendAudio(data);
    }, () => stop(false));
    if (id !== attempt) return;
  } catch (e) {
    if (id !== attempt) return;
    releaseAwake();
    cleanupAudio();
    $('audioDebug').hidden = true;
    Conference.cancel();
    setState('idle');
    setStatus(e && e.name === 'NotAllowedError' ? 'マイクの使用が許可されていません。設定でマイクを許可してください。' : 'マイクを開始できませんでした：' + (e && e.message || e), true);
    return;
  }
  if (groq) {
    Conference.ready();
    setState('recording');
    startTimer();
    return;
  }
  try { active = openSession(key); } catch { stop(false); setStatus('接続できませんでした。', true); }
}

function stop(byUser, reason = byUser ? 'finished' : 'interrupted') {
  if (state === 'idle' || state === 'finishing') return;
  attempt++;
  const wasRecording = state === 'recording';
  if (!wasRecording) $('audioDebug').hidden = true;
  else showDiagnostic(true);
  clearTimeout(reconnectTimer);
  meetingTail.drain();
  stopTimer();
  releaseAwake();
  cleanupAudio();
  if (!wasRecording) { setStatus(''); sessions.forEach(closeSession); sessions = []; active = null; Conference.cancel(); setState('idle'); return; }
  setState('finishing');
  Conference.flush();
  const waits = sessions.filter((s) => !s.closed).map((s) => finishSession(s));
  const done = Promise.all(waits).then(async () => {
    // 確定が届かなかった部分は、途中経過までを使う
    const tentative = sessions.some(s => s.interim.trim());
    sessions.forEach((s) => { if (s.interim) { Conference.commit(s,s.interim,true); s.text = join(s.text, s.interim); s.interim = ''; } });
    const text = Conference.draft();
    const comparison = pairedTest && byUser ? {text:spoken(), tentative} : null;
    if (compareModels) Conference.captureLive(spoken(), tentative);
    showDiagnostic(true);
    sessions.forEach(closeSession); sessions = []; active = null;
    const multi = Conference.multi();
    await Conference.stopped(reason);
    if (pairedTest) {
      setState('idle');
      if (comparison) Conference.showPair(comparison);
      else Conference.discardPair();
      return '';
    }
    if (multi) { setState('idle'); return ''; }
    if (text !== base) undoText = null;
    els.editor.value = text;
    setState('idle');
    saveNow();               // idle になってから保存する（保存するのは編集欄の文章）
    els.editor.scrollTop = els.editor.scrollHeight;
    return text;
  });
  if (pairedTest || Conference.multi() || reason === 'paused') return;
  if (byUser && (committedText() || interimText() || sessions.some(s => s.pending))) copyWhenReady(done);
  else if (byUser) done.then((t) => {
    if (state !== 'idle' || t !== els.editor.value) return;
    setStatus(t ? '文字起こしが完了しました。' : manualVad ? '文字が届きませんでした。' : '音声を認識できませんでした。');
  });
  else done.then((t) => { if (t) setStatus('止まりました。「コピー」か「その他」を押してください。', true); });
}

// ---------- 接続（セッション） ----------
// 会議中は通信断が長引いても端末録音を継続し、回線復帰を待つ。
function reconnectMeeting(s) {
  const id = attempt;
  shortLegs = s.readyAt != null && Date.now() - s.readyAt >= 5000 ? 0 : shortLegs + 1;
  reconnectTimer = setTimeout(() => {
    if (s !== active || id !== attempt || state !== 'recording') return;
    try {
      active = openSession(getKey());
      sessions = sessions.filter(other => other !== s);
    } catch {
      active = null;
      meetingTail.drain();
    }
  }, MeetingAI.shortLegBackoffMs(shortLegs));
}

function openSession(key, onReady) {
  const s = { ws: null, ready: false, queue: [], text: '', interim: '', pending: false, waiters: [], closed: false };
  const ws = new WebSocket(WS_BASE + '?key=' + encodeURIComponent(key));
  sessions.push(s);
  s.ws = ws;
  ws.onopen = () => {
    if (s.closed) return;
    ws.send(JSON.stringify({ setup: {
      model: 'models/' + modelFor('live'),
      generationConfig: { responseModalities: ['TEXT'] },
      ...(manualVad ? { realtimeInputConfig: { automaticActivityDetection: { disabled: true } } } : {}),
      inputAudioTranscription: Object.assign({ languageCodes: ['ja-JP'], mode: Conference.multi() ? 'VERBATIM' : mode }, dict.vocab.length ? { customVocabulary: dict.vocab } : {}),
    } }));
  };
  ws.onmessage = async (ev) => {
    let m;
    try { m = JSON.parse(typeof ev.data === 'string' ? ev.data : await ev.data.text()); } catch (e) { return; }
    if (s.closed) return;
    if (m.setupComplete) {
      if (state === 'finishing' || state === 'idle' || s.ready) return;
      clearTimeout(s.setupTimer);
      s.ready = true;
      s.readyAt = Date.now();
      if (state === 'recording' && s === active) {
        Conference.online(s, meetingTail.bytes / 2);
        for (const buf of meetingTail.drain()) writeAudio(s, audioMessage(buf));
      }
      s.queue.forEach((q) => writeAudio(s, q)); s.queue = [];
      sessionStart = Date.now();
      if (state === 'connecting') { Conference.ready(); setState('recording'); startTimer(); }
      if (onReady) onReady(s);
      return;
    }
    // 接続完了は応答数に含めず、文字を含まない受信も数える。
    if (diagnostic) countReply(m);
    if (m.goAway && s === active && Conference.multi()) rotate();
    const sc = m.serverContent;
    if (!sc) return;
    const meeting = Conference.multi();
    const turn = meeting ? MeetingAI.readMeetingTurn(s, sc) : sc.inputTranscription;
    if (sc.interimInputTranscription || s.fragment) {
      s.interim = applyDict(s.fragment || sc.interimInputTranscription.text || '');
      s.pending = true;
      render();
    }
    // 空の確定だけで接続を閉じたり、到着済みの会議の暫定文を消したりしない。
    if (turn && (!manualVad || turn.text?.trim())) {
      const t = applyDict(tidy(turn.text || '')).trim();
      // 整形ありは「その接続でのそれまでの全文」、そのままは「新しい部分」だけが届く
      if (!meeting) s.text = mode === 'SMART' ? t : join(s.text, t);
      Conference.commit(s, t, false, meeting ? turn : null);
      s.interim = ''; s.pending = false;
      render(); autosave();
      s.sent = false;
      const w = s.waiters; s.waiters = []; w.forEach((f) => f('確定受信'));
    } else if (manualVad && sc.turnComplete) {
      const w = s.waiters; s.waiters = []; w.forEach((f) => f('発話完了'));
    }
  };
  const disconnected = (e) => {
    if (s.closed) return;
    clearTimeout(s.setupTimer);
    s.closed = true; s.ready = false;
    const w = s.waiters; s.waiters = []; w.forEach((f) => f('接続終了'));
    if (s !== active) { if (!s.started) rotating = false; return; }
    if (state === 'finishing' || state === 'idle') return;
    if (state === 'recording' && Conference.multi()) {
      Conference.offline();
      if (s.interim) { Conference.commit(s, s.interim, true); s.interim = ''; }
    }
    // 文字起こしのモデルが見つからない（廃止など）ときは、代わりのモデルを探してつなぎ直す
    if (e.code === 1008 && /not found|not supported/i.test(e.reason || '')) {
      const bad = modelFor('live');
      liveTried.add(bad);
      pickLiveAlternative().then((alt) => {
        if (s !== active) return;
        if (!alt) { stop(false); setStatus(`文字起こしのモデル（${bad}）が使えず、代わりも見つかりませんでした。`, true); return; }
        liveOverride = alt;
        setStatus(`モデル（${bad}）が使えないため、${alt} で続けます。`, true);
        if (s === active && (state === 'recording' || state === 'connecting')) {
          const pending = s.queue; s.queue = [];
          active = openSession(getKey());
          active.queue.unshift(...pending);   // 探している間の音声も、新しい接続で送る
        }
      });
      return;
    }
    if (e.code === 1007 || /API key/i.test(e.reason || '')) {
      stop(false);
      setStatus('API キーが無効です。設定で正しいキーを入れてください。', true);
      openSetup('API キーが無効でした。正しいキーを貼り付けてください。');
      return;
    }
    if (state === 'recording' && Conference.multi()) {
      if ([1002, 1003, 1008, 1009, 4001, 4003, 4429].includes(e.code) ||
          /quota|resource.exhausted|rate.limit|permission.denied|unauthorized/i.test(e.reason || '')) {
        active = null;
        meetingTail.drain();
      } else {
        reconnectMeeting(s);
      }
      return;
    }
    // 1人モードと録音開始前は従来どおり再試行回数を制限する。
    if (s === active && (state === 'recording' || state === 'connecting')) {
      const now = Date.now();
      retries = retries.filter((t) => now - t < 30000);
      if (retries.length >= MAX_RETRY) {
        stop(false);
        setStatus('接続が何度も切れたため止めました（' + e.code + (e.reason ? '：' + e.reason : '') + '）。', true);
        return;
      }
      retries.push(now);
      if (s.interim) { Conference.commit(s, s.interim, true); s.text = join(s.text, s.interim); s.interim = ''; }
      setStatus('接続が切れたので、つなぎ直しています…');
      active = openSession(getKey(), () => setStatus(''));
    }
  };
  ws.onclose = disconnected;
  ws.onerror = () => {};
  if (state === 'recording' && Conference.multi()) {
    s.setupTimer = setTimeout(() => {
      if (s.closed || s.ready) return;
      disconnected({ code: 1006 });
      ws.close();
    }, 15000);
  }
  return s;
}

function writeAudio(s, msg) {
  if (manualVad && !s.activityOpen) {
    s.ws.send(JSON.stringify({ realtimeInput: { activityStart: {} } }));
    s.activityOpen = true;
  }
  s.ws.send(msg);
  s.sent = true;
  if (pairedTest) Conference.countPairSend();
  if (diagnostic) diagnostic.sent++;
}
function sendAudio(buf, inputPower) {
  if (state !== 'recording') return;
  // 専用URLの広めだけ。人数によらず補正後の同じPCMを送信・会議保存する。
  let before = null, baseline = null;
  if (compareNoise && Conference.pickup() === 'wide') {
    filterRoom ??= MeetingVoice.roomFilter();
    before = new Int16Array(buf);
    buf = filterRoom(before).buffer;
    if (lowCutHz > 80) {
      filterBass ??= MeetingVoice.lowCut(lowCutHz);
      baseline = new Int16Array(buf);
      buf = filterBass(baseline).buffer;
    }
    diagnostic.filtered += before.length;
  } else filterRoom = filterBass = null;
  meter(buf, inputPower);
  const s = active;
  const writable = s?.ready && s.ws.readyState === WebSocket.OPEN;
  Conference.pcm(buf, writable ? s : null, before, baseline);
  if (!s || state !== 'recording') return;
  if (writable) writeAudio(s, audioMessage(buf));
  else if (Conference.multi()) meetingTail.push(buf);
  else if (s.queue.length < 3000) s.queue.push(audioMessage(buf));
}

function audioMessage(buf) {
  const b = new Uint8Array(buf);
  let bin = '';
  for (let i = 0; i < b.length; i += 0x8000) bin += String.fromCharCode.apply(null, b.subarray(i, i + 0x8000));
  return JSON.stringify({ realtimeInput: { audio: { data: btoa(bin), mimeType: 'audio/pcm;rate=16000' } } });
}

// 音声の送り終わりを伝え、確定文が届くか一定時間たつまで待つ
function finishSession(s) {
  return new Promise((resolve) => {
    const d = diagnostic;
    const report = (message) => {
      if (!d || d !== diagnostic || s !== active || !manualVad) return;
      d.ending = message;
      showReplyInfo();
    };
    if (s.closed || !s.ready || !s.ws || s.ws.readyState !== WebSocket.OPEN || (manualVad && !s.activityOpen)) {
      report('終了信号なし');
      resolve();
      return;
    }
    const realtimeInput = manualVad ? { activityEnd: {} } : { audioStreamEnd: true };
    s.activityOpen = false;
    let timer;
    const finish = (message) => {
      clearTimeout(timer);
      s.waiters = s.waiters.filter(f => f !== sent);
      report(message);
      resolve();
    };
    const sent = (result) => finish('終了信号を送信 ・ ' + result);
    s.waiters.push(sent);
    timer = setTimeout(() => sent('確定待ち時間切れ'), manualVad ? 7000 : FINAL_WAIT_MS);
    report('終了信号を送信 ・ 確定待ち');
    try { s.ws.send(JSON.stringify({ realtimeInput })); }
    catch {
      finish('終了信号の送信失敗');
      return;
    }
    if (!manualVad && !s.pending && !s.sent) finish();
  });
}
function closeSession(s) {
  clearTimeout(s.setupTimer);
  if (s.ws) { try { s.ws.onclose = null; s.ws.close(1000); } catch (e) {} }
  s.closed = true;
}

// 10 分の上限の前に、新しい接続を用意してから切り替える（音声は途切れない）
function rotate() {
  if (rotating || state !== 'recording' || !active?.ready) return;
  rotating = true;
  const old = active;
  openSession(getKey(), (fresh) => {
    if (active !== old || old.closed || state !== 'recording') { closeSession(fresh); rotating = false; return; }
    Conference.rotate(old);
    active = fresh;            // ここから音声は新しい接続へ
    rotating = false;
    finishSession(old).then(() => {
      if (old.interim) { Conference.commit(old,old.interim,true); old.text = join(old.text, old.interim); old.interim = ''; }
      closeSession(old);
      render();
    });
  });
}

function cleanupAudio() {
  filterRoom = filterBass = null;
  if (node) { try { node.port.onmessage = null; node.disconnect(); } catch (e) {} node = null; }
  if (stream) { stream.getTracks().forEach((t) => t.stop()); stream = null; }
  if (ctx) { try { ctx.close(); } catch (e) {} ctx = null; }
}

// ---------- タイマー・画面の消灯防止 ----------
function startTimer() {
  t0 = Date.now();
  if (diagnostic) diagnostic.started = t0;
  const tick = () => {
    keepAwake();
    showDiagnostic();
    Conference.tick();
    const sec = Math.floor((Date.now() - t0) / 1000);
    const h = Math.floor(sec / 3600), mm = Math.floor(sec / 60) % 60, ss = sec % 60;
    els.timer.textContent = (h ? h + ':' + String(mm).padStart(2, '0') : mm) + ':' + String(ss).padStart(2, '0');
    if (state === 'recording' && (Date.now() - sessionStart) / 1000 >= ROTATE_SEC) rotate();
  };
  tick();
  timerId = setInterval(tick, 500);
}
function stopTimer() { clearInterval(timerId); timerId = null; els.timer.textContent = ''; rotating = false; }
// OSによる解除と取得失敗を録音タイマーで再確認。停止後に届いたロックはすぐ返す。
let wakePending = false, wakeRetryAt = 0;
const wakeWarning = $('wakeWarning');
async function keepAwake() {
  if (document.hidden || (state !== 'connecting' && state !== 'recording')) return;
  if (wakePending || (wakeLock && !wakeLock.released) || performance.now() < wakeRetryAt) return;
  if (!navigator.wakeLock) { wakeWarning.hidden = false; return; }
  const id = attempt;
  wakePending = true;
  wakeRetryAt = performance.now() + 2000;
  try {
    const lock = await navigator.wakeLock.request('screen');
    if (id !== attempt || document.hidden || state === 'idle') {
      await lock.release();
      return;
    }
    if (lock.released) { wakeWarning.hidden = false; return; }
    wakeLock = lock;
    wakeWarning.hidden = true;
    lock.addEventListener('release', () => {
      if (wakeLock !== lock) return;
      wakeLock = null;
      wakeWarning.hidden = false;
      Conference.tick();
      keepAwake();
    }, {once:true});
  } catch {
    if (id === attempt && state !== 'idle') {
      wakeWarning.hidden = false;
      wakeRetryAt = performance.now() + 5000;
    }
  } finally {
    if (id === attempt) { wakePending = false; Conference.tick(); }
  }
}
function releaseAwake() {
  const lock = wakeLock;
  wakeLock = null;
  wakePending = false;
  wakeRetryAt = 0;
  wakeWarning.hidden = true;
  if (lock) lock.release().catch(() => {});
}
document.addEventListener('visibilitychange', () => {
  if (document.hidden && (state === 'recording' || state === 'connecting')) stop(false);
  else if (!document.hidden && state === 'recording') keepAwake();
});

// ---------- 起動 ----------
mode = setting('mode') || 'VERBATIM';
// 空文字も保存済みの状態。消去後に旧版の本文を再表示しない。
els.editor.value = pairedTest ? '' : localStorage.getItem(TEXT_STORE) ??
  (localStorage.getItem('s2t_trial54_preview_text') || localStorage.getItem('s2t_trial54_text') || '');
setState('idle');
if (audioDebug) {
  $('audioDebug').hidden = false;
  $('captureInfo').textContent = manualVad ? '自動発話検出オフ ・ 開始から停止までを1発言としてテスト' : '自動発話検出オン';
  $('inputLevel').textContent = '入力 — dBFS　送信前 — dBFS';
  $('liveStatus').textContent = compareModels ? '60秒以内の録音で比較できます。1人の音声はメモリに一時保持します。'
    : debugReplay ? '1人のときは試聴用に最後の10秒をメモリに一時保持します' : '録音を始めると診断値が表示されます';
}

if (!navigator.mediaDevices || !window.AudioWorkletNode) setStatus('このブラウザでは使えません。iPhone / iPad の Safari で開いてください。', true);
