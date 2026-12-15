'use strict';
// Speech2Text Live: Gemini Transcribe Live 1 にブラウザから直接つないで、リアルタイムに文字起こしする。
// API キーはこの端末の localStorage にだけ保存する。

const KEY_STORE = 's2t_gemini_api_key';
const MODE_STORE = 's2t_mode';
const WS_BASE = 'wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent';
const MODEL = 'models/gemini-transcribe-live-1';
const MAX_SEC = 570;          // セッション上限（10 分）の手前で自動停止
const FINAL_WAIT_MS = 3000;   // 停止後に確定文を待つ上限

const $ = (id) => document.getElementById(id);
const els = {
  text: $('text'), status: $('status'), pad: $('pad'), hint: $('hint'), hintText: $('hintText'), copy: $('copy'), clear: $('clear'), timer: $('timer'),
  setup: $('setup'), keyInput: $('keyInput'), showKey: $('showKey'), setupErr: $('setupErr'),
};

let state = 'idle';       // idle | connecting | recording | finishing
let ws = null, ctx = null, stream = null, node = null, wakeLock = null;
let ready = false, queue = [];
let committed = '';       // 確定した文章
let interim = '';         // 話している途中の文字
let pendingTurn = false;  // 確定待ちの発話があるか
let finalWaiters = [];
let mode = 'VERBATIM';
let t0 = 0, timerId = null;

// 音声処理の部品はページを開いた時点で読み込んでおき、押した直後から音を拾えるようにする
const VERSION = '4';        // 更新するときは index.html の ?v= と一緒に上げる
let workletUrl = 'pcm-worklet.js?v=' + VERSION;
fetch(workletUrl).then((r) => r.ok ? r.text() : Promise.reject())
  .then((code) => { workletUrl = URL.createObjectURL(new Blob([code], { type: 'application/javascript' })); })
  .catch(() => {});

// ---------- 表示 ----------
function tidy(s) {
  // 途中経過に入る日本語の間の空白を詰める
  return (s || '').replace(/([^\x00-\x7F])\s+(?=[^\x00-\x7F])/g, '$1');
}
function currentText() { return tidy(committed + (interim ? ' ' + interim.trim() : '')).trim(); }
let changedAt = 0;          // 状態が変わった時刻（続けてのタップを無視するため）
function render() {
  const has = !!(committed || interim);
  if (!has) {
    els.text.textContent = '';
  } else {
    els.text.textContent = committed;
    if (interim) {
      const sp = document.createElement('span');
      sp.className = 'interim';
      // committed は整形済みなので、つなぎ目の空白だけを詰めて後ろ側を表示する
      sp.textContent = committed ? tidy(committed + ' ' + interim.trim()).slice(committed.length) : tidy(interim.trim());
      els.text.appendChild(sp);
    }
    els.text.scrollTop = els.text.scrollHeight;
  }
  // 文字が無いときは大きなマイクを中央に、あるときは下に小さく出す
  els.hint.classList.toggle('big', !has);
  els.hintText.textContent =
    state === 'connecting' ? '準備中…' :
    state === 'recording' ? (has ? 'タップで止める' : '話してください（タップで止める）') :
    state === 'finishing' ? '仕上げ中…' :
    !getKey() ? 'API キーが未設定です。タップして設定してください' :
    (has ? 'タップで新しく話す' : 'タップして話す');
  const noKey = state === 'idle' && !getKey();
  els.pad.classList.toggle('nokey', noKey);
  if (noKey) setStatus('⚠ API キーが未設定です。右上の歯車、または下の画面をタップして設定してください。', true);
  else if (els.status.textContent.startsWith('⚠ API キーが未設定')) setStatus('');
  const busy = state !== 'idle';
  els.copy.disabled = busy || !committed;
  els.clear.disabled = busy || !committed;
}
function setStatus(msg, isErr) { els.status.textContent = msg || ''; els.status.className = isErr ? 'err' : ''; }
function setState(s) {
  state = s;
  changedAt = Date.now();
  els.pad.classList.toggle('rec', s === 'recording');
  els.pad.classList.toggle('wait', s === 'connecting' || s === 'finishing');
  els.pad.setAttribute('aria-label', s === 'recording' ? 'タップで止める' : 'タップして話す');
  render();
}

// ---------- 設定 ----------
function getKey() { return localStorage.getItem(KEY_STORE) || ''; }
function openSetup(err) {
  els.keyInput.value = getKey();
  els.setupErr.textContent = err || '';
  document.querySelectorAll('input[name=mode]').forEach((r) => { r.checked = r.value === mode; });
  els.setup.classList.add('show');
}
function closeSetup() { els.setup.classList.remove('show'); }
$('openSetup').onclick = () => openSetup();
$('closeSetup').onclick = () => { closeSetup(); render(); };
els.showKey.onchange = () => { els.keyInput.type = els.showKey.checked ? 'text' : 'password'; };
$('saveKey').onclick = () => {
  const k = els.keyInput.value.replace(/\s+/g, '');
  if (!/^AIza[0-9A-Za-z_-]{20,}$/.test(k)) { els.setupErr.textContent = 'キーの形式が正しくありません（AIza で始まる文字列を貼り付けてください）。'; return; }
  localStorage.setItem(KEY_STORE, k);
  const sel = document.querySelector('input[name=mode]:checked');
  if (sel) { mode = sel.value; localStorage.setItem(MODE_STORE, mode); }
  closeSetup();
  setStatus('保存しました。');
  render();
};
$('deleteKey').onclick = () => {
  localStorage.removeItem(KEY_STORE);
  els.keyInput.value = '';
  els.setupErr.textContent = 'この端末からキーを削除しました。';
  render();
};

// ---------- クリップボード ----------
async function copyNow(text) {
  try { await navigator.clipboard.writeText(text); setStatus('コピーしました。'); return true; }
  catch (e) { setStatus('自動コピーできませんでした。「コピー」を押してください。', true); return false; }
}
// タップの処理の中で同期的に呼ぶ（iOS は、後で届く文章を Promise で渡す形なら許可する）
function copyWhenReady(textPromise) {
  if (window.ClipboardItem && navigator.clipboard && navigator.clipboard.write) {
    try {
      const item = new ClipboardItem({ 'text/plain': textPromise.then((t) => new Blob([t], { type: 'text/plain' })) });
      navigator.clipboard.write([item]).then(
        () => setStatus(committed ? 'コピーしました。貼り付けて使えます。' : ''),
        () => setStatus('自動コピーできませんでした。「コピー」を押してください。', true));
      return;
    } catch (e) { /* 下の方法へ */ }
  }
  textPromise.then((t) => { if (t) copyNow(t); });
}
els.copy.onclick = () => { if (committed) copyNow(committed); };
els.clear.onclick = () => { committed = ''; interim = ''; setStatus(''); render(); };

// ---------- 録音と接続 ----------
els.pad.onclick = () => {
  if (Date.now() - changedAt < 700) return;   // 続けてのタップで、すぐ止まらないようにする
  if (state === 'idle') start();
  else if (state === 'recording') stop(true);
};

function send(obj) { if (ws && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(obj)); }
function sendAudio(buf) {
  const b = new Uint8Array(buf);
  let s = '';
  for (let i = 0; i < b.length; i += 0x8000) s += String.fromCharCode.apply(null, b.subarray(i, i + 0x8000));
  const msg = { realtimeInput: { audio: { data: btoa(s), mimeType: 'audio/pcm;rate=16000' } } };
  if (ready) send(msg); else queue.push(msg);
}

async function start() {
  const key = getKey();
  if (!key) { openSetup(); return; }
  committed = ''; interim = ''; pendingTurn = false; ready = false; queue = [];
  setStatus('');
  setState('connecting');
  try {
    // AudioContext はタップの処理の中で作る（iOS の制約）
    ctx = new (window.AudioContext || window.webkitAudioContext)();
    const resumeP = ctx.resume();
    stream = await navigator.mediaDevices.getUserMedia({ audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true, autoGainControl: true } });
    await resumeP;
    await ctx.audioWorklet.addModule(workletUrl);
    node = new AudioWorkletNode(ctx, 'pcm-worklet');
    node.port.onmessage = (e) => { if (state === 'recording' || state === 'connecting') sendAudio(e.data); };
    ctx.createMediaStreamSource(stream).connect(node);
  } catch (e) {
    cleanupAudio();
    setState('idle');
    setStatus(e && e.name === 'NotAllowedError' ? 'マイクの使用が許可されていません。設定でマイクを許可してください。' : 'マイクを開始できませんでした：' + (e && e.message || e), true);
    return;
  }
  openSocket(key);
}

function openSocket(key) {
  ws = new WebSocket(WS_BASE + '?key=' + encodeURIComponent(key));
  ws.onopen = () => {
    send({ setup: {
      model: MODEL,
      generationConfig: { responseModalities: ['TEXT'] },
      inputAudioTranscription: { languageCodes: ['ja-JP'], mode },
    } });
  };
  ws.onmessage = async (ev) => {
    let m;
    try { m = JSON.parse(typeof ev.data === 'string' ? ev.data : await ev.data.text()); } catch (e) { return; }
    if (m.setupComplete) {
      ready = true;
      queue.forEach(send); queue = [];
      setState('recording');
      startTimer();
      keepAwake();
      return;
    }
    const sc = m.serverContent;
    if (!sc) return;
    if (sc.interimInputTranscription) {
      interim = sc.interimInputTranscription.text || '';
      pendingTurn = true;
      render();
    }
    if (sc.inputTranscription) {
      const t = tidy(sc.inputTranscription.text || '').trim();
      // 整形ありは「それまでの全文」、そのままは「新しい部分」だけが届く
      committed = mode === 'SMART' ? t : tidy(committed + ' ' + t).trim();
      interim = '';
      pendingTurn = false;
      render();
      resolveFinal();
    }
  };
  ws.onclose = (e) => {
    const wasActive = state === 'recording' || state === 'connecting';
    ws = null;
    if (e.code === 1007 || /API key/i.test(e.reason || '')) {
      stop(false);
      setStatus('API キーが無効です。設定で正しいキーを入れてください。', true);
      openSetup('API キーが無効でした。正しいキーを貼り付けてください。');
    } else if (wasActive) {
      stop(false);
      setStatus('接続が切れました（' + e.code + (e.reason ? '：' + e.reason : '') + '）。もう一度押してください。', true);
    }
    resolveFinal();
  };
  ws.onerror = () => {};
}

function waitFinal() {
  return new Promise((resolve) => {
    if (!pendingTurn) { resolve(); return; }
    finalWaiters.push(resolve);
    setTimeout(resolve, FINAL_WAIT_MS);
  });
}
function resolveFinal() { const w = finalWaiters; finalWaiters = []; w.forEach((f) => f()); }

function stop(byUser) {
  if (state === 'idle') return;
  const wasRecording = state === 'recording';
  stopTimer();
  releaseAwake();
  cleanupAudio();
  if (!wasRecording || !ws) { closeSocket(); setState('idle'); return; }
  setState('finishing');
  send({ realtimeInput: { audioStreamEnd: true } });
  const done = waitFinal().then(() => {
    // 確定が届かなかったときは、途中経過までを使う
    if (interim) { committed = currentText(); interim = ''; }
    closeSocket();
    setState('idle');
    return committed;
  });
  if (byUser) copyWhenReady(done);
  else done.then((t) => { if (t) setStatus('止まりました。「コピー」を押してください。', true); });
}

function closeSocket() {
  if (ws) { try { ws.onclose = null; ws.close(1000); } catch (e) {} ws = null; }
  ready = false; queue = [];
}
function cleanupAudio() {
  if (node) { try { node.port.onmessage = null; node.disconnect(); } catch (e) {} node = null; }
  if (stream) { stream.getTracks().forEach((t) => t.stop()); stream = null; }
  if (ctx) { try { ctx.close(); } catch (e) {} ctx = null; }
}

// ---------- タイマー・画面の消灯防止 ----------
function startTimer() {
  t0 = Date.now();
  const tick = () => {
    const s = Math.floor((Date.now() - t0) / 1000);
    els.timer.textContent = Math.floor(s / 60) + ':' + String(s % 60).padStart(2, '0');
    if (s >= MAX_SEC) stop(false);
  };
  tick();
  timerId = setInterval(tick, 500);
}
function stopTimer() { clearInterval(timerId); timerId = null; els.timer.textContent = ''; }
async function keepAwake() { try { if (navigator.wakeLock) wakeLock = await navigator.wakeLock.request('screen'); } catch (e) {} }
function releaseAwake() { try { if (wakeLock) wakeLock.release(); } catch (e) {} wakeLock = null; }
document.addEventListener('visibilitychange', () => { if (document.hidden && state === 'recording') stop(false); });

// ---------- 起動 ----------
mode = localStorage.getItem(MODE_STORE) || 'VERBATIM';
setState('idle');
if (!getKey()) openSetup();
if (!navigator.mediaDevices || !window.AudioWorkletNode) setStatus('このブラウザでは使えません。iPhone / iPad の Safari で開いてください。', true);
