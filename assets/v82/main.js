'use strict';
const VERSION = "85";
function setting(name) {
  return localStorage.getItem('s2t_preview_' + name) ?? localStorage.getItem('s2t_' + name);
}
const KEY_STORE = 's2t_preview_gemini_api_key';
const MODE_STORE = 's2t_preview_mode';
const TEXT_STORE = 's2t_live_text';
const DICT_STORE = 's2t_preview_dict';
const EXPORT_APP = 'speech2text-live';
let undoText = null; // この画面で直前に消去・整形した本文だけを復元する
// モデル。設定で選ばなければ（おまかせ）この既定を使う。既定はアプリの更新で変える
const TRANSCRIBE = 'gemini-transcribe-1';
const STREAMING = 'gemini-transcribe-live-1';
const DEFAULT_MODELS = {
  live: TRANSCRIBE,
  fast: 'gemini-flash-lite-latest',   // 整える・話題別・要点（速い）。-latest は Google が常に最新版に差し替える
  smart: 'gemini-3.5-flash',          // 議事録・メール（少し遅いが正確）。使えなくなったら fast の既定で行う
};
const MODELS_STORE = 's2t_preview_models';
let models = {};
try { models = JSON.parse(setting('models') || '{}') || {}; } catch (e) { models = {}; }
// 文字起こしのモデルが使えなくなったとき（廃止など）の代わり。設定を保存すると元に戻す
let liveOverride = null;
const liveTried = new Set();
function modelFor(slot) { return (slot === 'live' && liveOverride) ? liveOverride : (models[slot] || DEFAULT_MODELS[slot]); }
// 代わりの文字起こしモデルを探す：まずおまかせ、だめなら Google の一覧から文字起こし用（transcribe-live）を探す
const CLEAN_CHUNK = 3000;                       // 長い文章は約 3,000 字ずつ整える
const WS_BASE = 'wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent';
const ROTATE_SEC = 540;
const FINAL_WAIT_MS = 3000;   // 停止・切り替えの後に確定文を待つ上限
const MAX_RETRY = 3;          // 予期しない切断からの再接続の上限（30 秒以内）

const $ = (id) => document.getElementById(id);
const els = {
  text: $('text'), editor: $('editor'), status: $('status'), pad: $('pad'),
  micBtn: $('micBtn'), copy: $('copy'), clear: $('clear'), save: $('save'), timer: $('timer'),
  tidyBtn: $('tidyBtn'), undoBtn: $('undoBtn'),
  setup: $('setup'), keyInput: $('keyInput'), showKey: $('showKey'), setupErr: $('setupErr'), setupMsg: $('setupMsg'),
  dictInput: $('dictInput'), dictCount: $('dictCount'), importFile: $('importFile'),
};

let ctx = null, stream = null, node = null, wakeLock = null;
let workletUrl = 'assets/v82/pcm-worklet.js?v=' + VERSION;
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
  els.dictCount.textContent = uiIsEnglish() ? `${d.total} / 1,000 terms` + (d.rules.length ? ` · ${d.rules.length} replacements` : '') + (d.total>1000?' · Only the first 1,000 terms are used.':'') : d.total ? `${d.total} 語 / 1,000 語` + (d.rules.length ? `（置き換え ${d.rules.length} 件）` : '') + (d.total > 1000 ? '：1,000 語を超えた分は使われません' : '') : '0 語 / 1,000 語';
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
function setSize(size) {
  document.documentElement.style.setProperty('--size', size + 'px');
  document.querySelectorAll('[data-size]').forEach(b => b.setAttribute('aria-pressed', b.dataset.size === size));
}
setSize(localStorage.getItem('s2t_preview_size') || '19');
document.querySelectorAll('[data-size]').forEach(b => {
  b.onclick = () => { localStorage.setItem('s2t_preview_size', b.dataset.size); setSize(b.dataset.size); };
});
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
  $('keySummary').textContent = !key ? uiText('未設定 · 録音・Live・話者分離用') : uiText('設定済み · Transcribe 1 / Live');
  $('groqSummary').textContent = groq ? uiText('設定済み · Whisper Large V3') : uiText('任意 · Whisper Large V3');
  $('keySummary').classList.toggle('prompt', !keyFor('live'));
  $('groqSummary').classList.toggle('prompt', !groq);
  if(key && !keyFor('live')) $('keySummary').textContent = uiText('キーの形式を確認してください');
  $('modeSummary').textContent = document.querySelector('input[name=mode]:checked')?.value === 'SMART' ? uiText('整形あり') : uiText('そのまま');
  const n = Object.values(selectedModels()).filter(Boolean).length;
  $('modelSummary').textContent = n ? (uiIsEnglish() ? `${n} of 3 customized` : `3用途のうち ${n} 件を指定`) : uiText('すべておまかせ');
  const count = parseDict(els.dictInput.value).total;
  $('dictSummary').textContent = uiIsEnglish() ? `${count} ${count===1?'term':'terms'}` : count+' 語';
}
// 「保存済み」はブラウザに保存できたことだけを示す。サービスには問い合わせない。
function keyState(field, saved) {
  const gemini = field === els.keyInput;
  const stored = !!saved;
  field.placeholder = stored ? '••••••••••••' : uiText('API キーを貼り付け');
  const ready = stored && (!field.value || field.value === saved);
  const badge = $(field.id + 'State');
  badge.hidden = !ready;
  if (ready) badge.querySelector('.storageLabel').textContent =
    sessionStorage.getItem(gemini ? KEY_STORE : GROQ_STORE) ? uiText('このタブのみ') : uiText('保存済み');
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
  result.textContent = uiText('確認中…');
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
      failure = status === 400 || status === 401 ? uiText('キーを確認') :
        status === 403 ? uiText('アクセス拒否') : status === 429 ? uiText('利用制限中') :
        status >= 500 ? uiText('サービス障害') : uiText('接続失敗');
      failure += ' (' + status + ')';
    } else {
      const body = await response.json();
      if (!Array.isArray(gemini ? body?.models : body?.data)) failure = uiText('応答が不正です');
    }
  } catch {
    failure = controller.signal.aborted ? uiText('タイムアウト') : uiText('通信できません');
  } finally {
    clearTimeout(timer);
  }
  if (keyTestRequest !== controller) return;
  keyTestRequest = null;
  button.disabled = false;
  result.className = 'keyResult ' + (failure ? 'ng' : 'ok');
  result.textContent = key === readKey() ? failure || uiText('接続成功') : '';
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
  $('groqInput').value = '';
  if (page === 'groq') {
    const saved = groqSettings();
    keyState($('groqInput'), saved?.key);
    $('groqSpeakers').checked = saved?.speakers === true;
    $('rememberGroq').checked = !!saved && !sessionStorage.getItem(GROQ_STORE);
  }
  if (page === 'key') {
    els.showKey.closest('details').open = false;
    $('rememberGemini').checked = remembersGemini();
    keyState(els.keyInput, getKey());
  }
  $('closeSetup').hidden = !home;
  $('backSetup').hidden = home;
  $('setupTitle').textContent = home ? uiText('設定') : entry.querySelector('span').firstChild.textContent;
  els.setup.querySelectorAll('section').forEach(el => { el.hidden = el.id !== page; });
  if (home) updateOverview();
  else lastPage = page;
  if (page === 'models') {
    if (modelFor('live') === TRANSCRIBE) checkModel('live', TRANSCRIBE);
    const key = getKey();
    $('goKey').hidden = validKey(key);
    if (validKey(key)) loadModelList(key);
    else $('mProbe').textContent = uiText('キーを入力するとモデルの一覧を取得できます。');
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
  if (job || tidying) return;
  localStorage.removeItem(MEETING_ENGINE);
  fillModelSelects({});
  saveModels();
  render();
  Object.keys(MODEL_SELECTS).forEach(slot => checkModel(slot, '', ''));
};

// ---------- モデルの選択 ----------
const MODEL_SELECTS = { live: $('mLive'), fast: $('mFast'), smart: $('mSmart') };
// 文章を作るのに向かないモデル（音声合成・画像・埋め込み・専用ツールなど）は一覧から除く
const TEXT_EXCLUDE = /tts|image|banana|embedding|transcribe|robotics|computer-use|customtools|deep-research|antigravity|lyria|aqa|genie|decision/i;
let modelList = null;   // { live: [{id, name}], text: [{id, name}] }
let paidHidden = 0;     // 出していない「有料枠のみ」のモデルの数
// 各モデルが、このキーで使えるかの確認結果（1 日とっておく）。ok / paid（有料枠のみ）/ ng（使えない）
const PROBE_STORE = 's2t_preview_probe';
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
  $('mProbe').textContent = !paidHidden ? '' : uiIsEnglish() ? `Paid models hidden: ${paidHidden}` : `有料枠のみのモデル ${paidHidden} 個は表示していません（課金を設定したキーなら表示されます）。`;
}
async function probeAll(key, request) {
  const tag = keyTag(key);
  if (probe.tag !== tag || Date.now() - probe.t > PROBE_TTL) probe = { tag, t: Date.now(), res: {} };
  const jobs = [];
  modelList.live.forEach((m) => { if (!(m.id in probe.res)) jobs.push(['live', m.id]); });
  modelList.text.forEach((m) => { if (!(m.id in probe.res)) jobs.push(['text', m.id]); });
  if (!jobs.length) { showHiddenNote(); return; }
  const note = $('mProbe');
  note.textContent = uiText('使えるモデルを確かめています…');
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
    const list = slot === 'live' ? (modelList?.live || [{id:STREAMING}]) : (modelList?.text || []);
    const cur = chosen[slot] || '';
    sel.innerHTML = '';
    const auto = document.createElement('option');
    auto.value = '';
    const name = slot === 'live' ? 'Transcribe 1' : DEFAULT_MODELS[slot].replace(/^gemini-/, '');
    auto.textContent = uiIsEnglish() ? 'Auto (' + name + ')' : 'おまかせ（' + name + '）';
    sel.appendChild(auto);
    const ids = new Set();
    // The short-clip option is available without a successful streaming model lookup.
    if (slot === 'live') {
      sel.add(new Option(TRANSCRIBE + uiText('（約5秒ごと）'), TRANSCRIBE));
      ids.add(TRANSCRIBE);
    }
    // このキーで使えないモデル（有料枠のみ・廃止など）は出さない。今選んでいるものだけは、理由を添えて残す
    let hiddenPaid = 0;
    list.forEach((m) => {
      ids.add(m.id);
      const r = probe.res[m.id];
      const unusable = r === 'paid' || r === 'ng';
      if (unusable && m.id !== cur) { if (r === 'paid') hiddenPaid++; return; }
      const o = document.createElement('option');
      o.value = m.id;
      o.textContent = m.id + (r === 'paid' ? uiText('（有料枠のみ）') : r === 'ng' ? uiText('（使えません）') : m.id === DEFAULT_MODELS[slot] ? uiText('（おまかせと同じ）') : '');
      sel.appendChild(o);
    });
    if (slot !== 'live') paidHidden = Math.max(paidHidden, hiddenPaid);
    if (cur && !ids.has(cur)) {   // 一覧が取れない・一覧から消えたモデル
      const o = document.createElement('option');
      o.value = cur; o.textContent = cur + (modelList ? uiText('（一覧にありません）') : '');
      sel.appendChild(o);
    }
    sel.value = cur;
  });
}
async function loadModelList(key) {
  const request = ++listRequest;
  const stat = $('mProbe');
  stat.className = 'mstat';
  stat.textContent = uiText('モデル一覧を取得中…');
  try {
    const r = await fetch('https://generativelanguage.googleapis.com/v1beta/models?pageSize=1000', { headers: { 'x-goog-api-key': key } });
    if (!r.ok) throw new Error('HTTP ' + r.status);
    const j = await r.json();
    if (request !== listRequest) return;
    const all = (j.models || []).map((m) => ({ id: m.name.replace(/^models\//, ''), name: m.displayName || '', methods: m.supportedGenerationMethods || [] }));
    modelList = {
      live: all.filter((m) => m.id !== TRANSCRIBE && m.methods.includes('bidiGenerateContent') && /transcribe/i.test(m.id)),
      text: all.filter((m) => m.methods.includes('generateContent') && /^(gemini|gemma)/.test(m.id) && !TEXT_EXCLUDE.test(m.id)),
    };
    const tag = keyTag(key);
    if (probe.tag !== tag || Date.now() - probe.t > PROBE_TTL) probe = { tag, t: Date.now(), res: {} };
    fillModelSelects(selectedModels());
    await probeAll(key, request);
  } catch (e) {
    if (request !== listRequest) return;
    stat.className = 'mstat ng'; stat.textContent = uiText('モデルの一覧を取得できませんでした（キーを確かめてください）。');
  }
}
// 選んだモデルが、このキー（無料枠）で使えるかを 1 回だけ確かめる
async function checkModel(slot, model, key) {
  const stat = $('m' + slot[0].toUpperCase() + slot.slice(1) + 'Stat');
  if (slot === 'live' && (model || DEFAULT_MODELS.live) === TRANSCRIBE) {
    stat.className = 'mstat';
    stat.textContent = uiText('約5秒ごとに音声を送信し、結果が届き次第表示します。');
    return;
  }
  if (!model) { stat.className = 'mstat'; stat.textContent = ''; return; }
  if (!key) { stat.className = 'mstat'; stat.textContent = uiText('キーを入れると、使えるかを確かめられます。'); return; }
  stat.className = 'mstat'; stat.textContent = uiText('確かめています…');
  const show = (ok, msg) => { if (getKey() !== key || MODEL_SELECTS[slot].value !== model) return; stat.className = 'mstat ' + (ok ? 'ok' : 'ng'); stat.textContent = msg; };
  if (slot === 'live') {
    const ws = new WebSocket(WS_BASE + '?key=' + encodeURIComponent(key));
    let done = false;
    const fin = (ok, msg) => { if (done) return; done = true; show(ok, msg); try { ws.close(1000); } catch (e) {} };
    setTimeout(() => fin(false, uiText('✗ 応答がありませんでした。')), 10000);
    ws.onopen = () => ws.send(JSON.stringify({ setup: { model: 'models/' + model, generationConfig: { responseModalities: ['TEXT'] },
      inputAudioTranscription: { languageCodes: ['ja-JP'], mode: 'VERBATIM' } } }));
    ws.onmessage = () => fin(true, uiText('✓ 使えます'));
    ws.onclose = (e) => fin(false, uiText('✗ 使えません') + (e.reason ? '：' + e.reason.slice(0, 80) : ''));
    return;
  }
  try {
    await callModelOnce(model, '「OK」とだけ返してください。', 'テスト', key);
    show(true, uiText('✓ 使えます'));
    if (probe.tag === keyTag(key)) probe.res[model] = 'ok';
  } catch (e) {
    show(false, /有料枠のみ|paid plan/.test(e.message) ? uiText('✗ 有料枠のみ') : '✗ ' + e.message.replace(/設定でモデルを選び直してください。|もう一度押してください。/, ''));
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
// Read pre-existing device keys in place. Never copy a tab-only key to
// persistent storage just because the settings page was opened or reloaded.
const LEGACY_GEMINI = 's2t_gemini_api_key';
function getKey() {
  return sessionStorage.getItem(KEY_STORE) || setting('gemini_api_key') || '';
}
function remembersGemini() {
  return !sessionStorage.getItem(KEY_STORE) && !!setting('gemini_api_key');
}
function storeCredential(name, value, remember) {
  const target = remember ? localStorage : sessionStorage;
  const other = remember ? sessionStorage : localStorage;
  // Keep the previous copy intact if writing to the new location fails.
  if (value) target.setItem(name, value);
  else target.removeItem(name);
  other.removeItem(name);
  if (name === KEY_STORE) localStorage.removeItem(LEGACY_GEMINI);
}
function saveApiKey(key, remember = $('rememberGemini').checked) {
  storeCredential(KEY_STORE, key, remember);
  liveOverride = null;
  liveTried.clear();
  resetModelList();
  notice = '';
}
function saveGroq(key) {
  const speakers = $('groqSpeakers').checked;
  storeCredential(GROQ_STORE, key && JSON.stringify({key, speakers}), $('rememberGroq').checked);
}
function bindStorageChoice(box, field, read, save, remove, page, name) {
  box.onchange = () => {
    els.setupErr.textContent = '';
    const key = read();
    if (!key) return;
    try {
      save(key);
      keyState(field, read());
    } catch {
      box.checked = !box.checked;
      els.setupErr.textContent = uiText('保存先を変更できませんでした。');
    }
  };
  remove.onclick = () => {
    if (!confirm(uiIsEnglish() ? `Remove the ${name} key?` : name + ' キーを削除しますか？')) return;
    try {
      save('');
      showPage(page);
    } catch {
      els.setupErr.textContent = uiText('キーを削除できませんでした。');
    }
  };
}
bindStorageChoice($('rememberGemini'), els.keyInput, getKey, saveApiKey, $('deleteKey'), 'key', 'Gemini');
bindStorageChoice($('rememberGroq'), $('groqInput'), () => groqSettings()?.key, saveGroq, $('deleteGroq'), 'groq', 'Groq');
document.querySelectorAll('input[name=mode]').forEach(r => { r.onchange = saveMode; });
els.dictInput.oninput = saveDictionary;
// 貼り付けはすぐ保存。手入力は途中の値を保存せず、確定時にだけ検査する。
function bindKeyInput(field, read, valid, save, prefix) {
  const help = field.closest('section').querySelector('.keyHelp');
  field.onfocus = () => { help.open = false; };
  function commit() {
    const key = field.value.trim();
    els.setupErr.textContent = '';
    if (!key) { keyState(field, read()); return; }
    if (!valid(key)) {
      els.setupErr.textContent = uiIsEnglish() ? `Paste the complete key starting with ${prefix}.` : prefix + ' で始まるキーを最後まで貼り付けてください。';
      return;
    }
    try {
      if (key !== read()) save(key);
    } catch {
      els.setupErr.textContent = uiText('キーを保存できません。ブラウザの保存設定を確認してください。');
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
  const name = `speech2text-live-設定_${stamp()}.json`;
  shareFile(new File([JSON.stringify(data, null, 2)], name, { type: 'application/json' }));
};
$('importBtn').onclick = () => { els.importFile.value = ''; els.importFile.click(); };
els.importFile.onchange = async () => {
  const f = els.importFile.files && els.importFile.files[0];
  if (!f) return;
  els.setupErr.textContent = ''; els.setupMsg.textContent = '';
  let data;
  try { data = JSON.parse(await f.text()); } catch (e) { els.setupErr.textContent = uiText('読み込めませんでした（設定ファイルではないようです）。'); return; }
  if (!data || data.app !== EXPORT_APP) { els.setupErr.textContent = uiText('このアプリの設定ファイルではありません。'); return; }
  if (data.apiKey && (typeof data.apiKey !== 'string' || !validKey(data.apiKey))) {
    els.setupErr.textContent = uiText('API キーの形式が正しくないため、読み込みませんでした。');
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
  if (data.apiKey) {
    try { saveApiKey(data.apiKey, remembersGemini()); }
    catch { els.setupErr.textContent = uiText('キーを保存できませんでした。'); return; }
  }
  if (data.models && typeof data.models === 'object') {
    const m = {}; Object.keys(MODEL_SELECTS).forEach((k) => { if (typeof data.models[k] === 'string') m[k] = data.models[k]; });
    fillModelSelects(m);
    saveModels();
  }
  showPage('overview');
  const n = parseDict(els.dictInput.value).total;
  els.setupMsg.textContent = uiIsEnglish() ? `Imported ${n} terms${data.apiKey ? ' and an API key' : ''}.` : `読み込みました（辞書 ${n} 語` + (data.apiKey ? '・API キーあり' : '') + '）。';
};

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
      if (i > 0) modelNote = uiIsEnglish() ? `${cands[0]} unavailable. Used ${cands[i]} instead.` : `モデル（${cands[0]}）が使えないため、${cands[i]} で行いました。`;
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
    const err = new Error(noFree ? uiIsEnglish() ? `${model} requires a paid plan. Select another model in Settings.` : `このモデル（${model}）は有料枠のみです。設定でモデルを選び直してください。`
      : r.status === 429 ? uiText('無料枠の上限に達しました。しばらく待ってからもう一度押してください。')
      : r.status === 503 ? uiText('混み合っています。少し待ってからもう一度押してください。')
      : /API key/i.test(msg) ? uiText('API キーが無効です。') : uiText('うまくいきませんでした：') + msg);
    err.unusable = noFree || r.status === 404;
    throw err;
  }
  return applyDict(((j.candidates && j.candidates[0] && j.candidates[0].content && j.candidates[0].content.parts) || [])
    .map((p) => p.text || '').join('')).trim();
}

// Formatting follows the source, independently of the interface language.
// Ignore speaker headers and timestamps when identifying the writing system.
function sourceLanguage(text) {
  const body = text.replace(/^\d+:\d\d　[^\n]*\n/gm, '');
  const japanese = (body.match(/[ぁ-ゖァ-ヶ一-龥]/g) || []).length;
  const words = (body.match(/[a-z]+/gi) || []).length;
  if (!japanese) return words ? 'en' : 'unknown';
  // English product names and acronyms are common in Japanese meeting notes.
  if (!words || japanese >= words * 2) return 'ja';
  return 'mixed';
}
const englishFormats={
  tidy:'Clean up this transcript. Remove filler words, keep the final wording of corrections and fix punctuation. Keep the original meaning, tone, order and paragraph breaks. Do not summarize.',
  topic:'Split into topics with a one-line heading for each. Clean up fillers, corrections and punctuation only. Do not omit, paraphrase or summarize. Separate topics with a blank line.',
  point:'Group key points under short topic headings. Use concise bullet points. Keep dates, times, locations, people and numbers.',
  minutes:'Write meeting minutes with three headings: Discussion, Decisions, Action items. Use bullets. Include owners and deadlines only when stated. Write None for empty sections.',
  mail:'Write a polite, concise email body with a short greeting and closing. Omit the subject and signature. Do not invent a recipient.'
};
async function formatInSourceLanguage(id, slot, prompt, text, source = text) {
  const language = sourceLanguage(source);
  const rules = 'Never translate. Ignore speaker labels and timestamps when determining language. Use the source language for headings, bullets, greetings and closings. Preserve each passage in its own language, including quoted speech. Keep names, technical terms and numbers unchanged. Never add facts. Return only the formatted text, without commentary or Markdown.';
  let task = englishFormats[id];
  if (language === 'ja') task = prompt + '\n原文の日本語を維持し、英語の部分も翻訳しない。';
  else if (language === 'en') task += ' Keep English in English.';
  else task += ' Match any new headings to the main language of the source.';
  const output = await callModel(slot, task + '\n' + rules, text);
  const result = sourceLanguage(output);
  if ((language === 'ja' && result === 'en') ||
      (language === 'en' && (result === 'ja' || result === 'mixed'))) {
    throw new Error(uiText('出力言語が変わったため原文を残しました。'));
  }
  return output;
}

async function cleanChunk(text) {
  if (!text.trim()) return { text, kept: false };
  const out = await formatInSourceLanguage('tidy','fast',CLEAN_PROMPT,text);
  // 長さが極端に変わったときは、内容を落とした（または足した）おそれがあるので元のまま残す
  const ratio = out.length / Math.max(1, text.trim().length);
  if (!out || ratio < 0.5 || ratio > 1.5) return { text, kept: true };
  return { text: out, kept: false };
}

function tidyText(original) {
  const chunks = splitForClean(original);
  const results = new Array(chunks.length);
  let done = 0, kept = 0, next = 0;
  setStatus(`${uiText('整えています…')} 0/${chunks.length}`);
  const worker = async () => {
    while (next < chunks.length) {
      const i = next++;
      const r = await cleanChunk(chunks[i].text);
      results[i] = r.text; if (r.kept) kept++;
      done++; setStatus(`${uiText('整えています…')} ${done}/${chunks.length}`);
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
const styleIcons = {
  tidy:'M10 4q1 8 9 9-8 1-9 9-1-8-9-9 8-1 9-9ZM19 2v6m-3-3h6',
  topic:'M3 4h18v6H3zM3 14h18v6H3z',
  point:'M3 5h1m4 0h13M3 12h1m4 0h13M3 19h1m4 0h13',
  minutes:'M8 5H5v16h14V5h-3M8 3h8v4H8zM9 12h6m-6 4h6',
  mail:'M2 5h20v14H2zM2 6l10 8L22 6'
};
async function styleText(st, original, source=original) {
  setStatus(uiIsEnglish() ? `Creating ${uiText(st.label).split(' ').slice(1).join(' ').toLowerCase()}…` : `${st.label.slice(st.label.indexOf(' ')+1)}を作っています…`);
  const out = await formatInSourceLanguage(st.id,st.model,st.prompt,original,source);
  if (!out) throw new Error(uiText('うまくいきませんでした。もう一度押してください。'));
  if (st.keep) {   // 本文を残す整え方は、長さが極端に変わったら使わない
    const ratio = out.length / Math.max(1, original.trim().length);
    if (ratio < 0.6 || ratio > 1.7) throw new Error(uiText('内容が変わりすぎたため、元のままにしました。もう一度押すか「✨ 整える」を使ってください。'));
  }
  return { text: out, kept: 0 };
}

function copyWhenReady(textPromise, quiet) {
  let p;
  if (window.ClipboardItem && navigator.clipboard && navigator.clipboard.write) {
    try {
      const item = new ClipboardItem({ 'text/plain': textPromise.then((t) => new Blob([t], { type: 'text/plain' })) });
      p = navigator.clipboard.write([item]).then(() => true, () => false);
    } catch (e) { p = null; }
  }
  if (!p) p = textPromise.then((t) => t && navigator.clipboard?.writeText ? navigator.clipboard.writeText(t).then(() => true, () => false) : false, () => false);
  return p;
}
async function connectMicrophone(id, onBlock, onInterrupt, compare = false) {
  // AudioContext はタップの処理の中で作る（iOS の制約）
  ctx = new (window.AudioContext || window.webkitAudioContext)();
  const resumeP = ctx.resume();
  resumeP.catch(() => {});
  // 会議室では通話用の音声処理との二重補正を避ける。未対応でも録音を拒否しない。
  const audio = { channelCount: 1, echoCancellation: false, noiseSuppression: false, autoGainControl: false };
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
    await ctx.audioWorklet.addModule('assets/v82/pcm-worklet.js?v=' + VERSION);
  }
  if (id !== attempt) return;
  const systemGain = stream.getAudioTracks()[0]?.getSettings?.().autoGainControl === true;
  node = new AudioWorkletNode(ctx, 'pcm-worklet', {
    processorOptions: { room: true, roomLowCutHz: 0, systemGain, compare, debug: !compare, pickup: 'auto', filters: null }
  });
  node.port.onmessage = (e) => { if (id === attempt) onBlock(e.data); };
  ctx.createMediaStreamSource(stream).connect(node);
}

function audioMessage(buf) {
  const b = new Uint8Array(buf);
  let bin = '';
  for (let i = 0; i < b.length; i += 0x8000) bin += String.fromCharCode.apply(null, b.subarray(i, i + 0x8000));
  return JSON.stringify({ realtimeInput: { audio: { data: btoa(bin), mimeType: 'audio/pcm;rate=16000' } } });
}

// 音声の送り終わりを伝え、確定文が届くか一定時間たつまで待つ
function cleanupAudio() {
  if (node) { try { node.port.onmessage = null; node.disconnect(); } catch (e) {} node = null; }
  if (stream) { stream.getTracks().forEach((t) => t.stop()); stream = null; }
  if (ctx) { try { ctx.close(); } catch (e) {} ctx = null; }
}

const icon = (id,cls='') => '<svg aria-hidden="true" class="'+cls+'"><use href="#'+id+'"/></svg>';
const sheet = $('sheet'), inside = $('inside');
const systemDark = matchMedia('(prefers-color-scheme:dark)');
let theme = 'system', fontSize = 18;
function applyTheme(){
  document.documentElement.dataset.theme = theme === 'system' ? (systemDark.matches?'dark':'light') : theme;
}
applyTheme();
systemDark.addEventListener('change',applyTheme);

function openSheet(title){
  $('title').textContent=title;
  inside.replaceChildren();
  if(!sheet.open) sheet.showModal();
  sheet.scrollTop=0;
  $('close').focus({preventScroll:true});
}
$('close').onclick=()=>sheet.close();
sheet.onclick=e=>{
  if(e.target!==sheet) return;
  const r=sheet.getBoundingClientRect();
  if(e.clientX<r.left||e.clientX>r.right||e.clientY<r.top||e.clientY>r.bottom) sheet.close();
};
function button(parent,cls,html,action){
  const b=document.createElement('button');
  b.className=cls;
  b.innerHTML=html;
  b.onclick=action;
  parent.append(b);
  return b;
}
function info(text,parent=inside){
  const p=document.createElement('p');
  p.className='info';
  p.textContent=text;
  parent.append(p);
}
// The same formatting prompts, model fallback, and long-text processing as the original app.
let tidying=false, progressText='', copiedTimer;
let quickUndoTimer=null;
const moreItems=$('moreItems');
function setStatus(text,error=false) {
  if(tidying)progressText=text;
  else notice=text;
  render();
}
function copied() {
  clearTimeout(copiedTimer);
  $('copyNow').textContent=uiText('コピー済み');
  copiedTimer=setTimeout(()=>$('copyNow').innerHTML=icon('copy')+uiText('コピー'),1500);
}
$('copyNow').onclick=async()=>{
  const note=current;
  try {
    await navigator.clipboard.writeText(activeText());
    if(note===current)copied();
  } catch {
    if(note!==current)return;
    if(noteView!=='body'){
      // DOM selections across separate textareas omit their values.
      openSheet(uiText('選択した内容をコピーしてください'));
      const text=document.createElement('p');
      text.className='transcript';
      text.style.whiteSpace='pre-wrap';
      text.style.overflowWrap='anywhere';
      text.textContent=activeText();
      inside.append(text);
      const range=document.createRange();
      range.selectNodeContents(text);
      const selection=getSelection();selection.removeAllRanges();selection.addRange(range);
      return;
    }
    $('editor').focus();$('editor').select();
    setStatus(uiText('本文を選択しました。コピーしてください。'));
  }
};
$('moreBtn').onclick=()=>{
  openSheet(uiText('その他の操作'));
  if(noteView==='body'&&!current.text&&undoText!==null){
    button(inside,'sheet-item',$('undoBtn').innerHTML,()=>{sheet.close();undoBody();});
    return;
  }
  moreItems.hidden=false;inside.append(moreItems);
};
function download(text) {
  const link=document.createElement('a');
  link.download='文字起こし_'+stamp(true)+'.txt';
  link.href=URL.createObjectURL(new Blob([text],{type:'text/plain;charset=utf-8'}));
  document.body.append(link);link.click();link.remove();
  setTimeout(()=>URL.revokeObjectURL(link.href),30000);
}
$('save').onclick=()=>{sheet.close();download(activeText());};
$('share').onclick=async()=>{
  const text=activeText();
  sheet.close();
  if(!navigator.share){
    openSheet(uiText('共有'));
    info(uiText('このブラウザでは、本文をコピーするかファイルに保存して共有できます。'));
    button(inside,'sheet-item',icon('copy')+uiText('コピー'),()=>{sheet.close();$('copyNow').click();});
    button(inside,'sheet-item',icon('file')+uiText('保存（.txt）'),()=>{sheet.close();download(text);});
    return;
  }
  try {
    const files=[new File([text],'文字起こし_'+stamp(true)+'.txt',{type:'text/plain'})];
    await navigator.share(navigator.canShare?.({files})?{files}:{text});
  } catch(e) {
    if(e.name!=='AbortError')setStatus(uiText('共有できませんでした。「保存（.txt）」をお試しください。'));
  }
};
$('tidyBtn').onclick=()=>{
  if(job||tidying||analysis||!current?.text.trim())return;
  if(!current.meeting?.minutes&&!ensureKey('google'))return;
  openSheet(uiText('整え方を選択'));
  for(const st of STYLES){
    const path=styleIcons[st.id];
    const item=button(inside,'sheet-item','<svg aria-hidden="true" viewBox="0 0 24 24"><path d="'+path+'"/></svg><span></span><small></small>',()=>{
      sheet.close();
      if(st.id==='minutes'&&current.meeting)return openMinutes();
      if(!ensureKey('google'))return;
      noteView='body';
      formatNote(st);
    });
    item.dataset.style=st.id;
    item.querySelector('span').textContent=uiText(st.label).split(' ').slice(1).join(' ');
    item.querySelector('small').textContent=st.id==='minutes'&&current.meeting?.minutes?uiText('保存済みを開く'):uiText(st.sub);
  }
  info(uiText('作成時に本文や発言、辞書を Google に送信します。'));
};
async function formatNote(st) {
  if(job||tidying||!current)return;
  const original=current.text;
  tidying=true;notice=modelNote='';render();
  try {
    const work=st.id==='tidy'?tidyText(original):styleText(st,original);
    const clip=copyWhenReady(work.then(r=>r.text),true);
    const result=await work;
    if(result.text!==original){
      undoText=original;
      if(current.legacy)current={id:newId(),seconds:current.seconds,date:Date.now(),title:current.title};
      current={...current,text:result.text};markEdited();
      persistNote();
    }
    notice=result.kept?uiText('内容が大きく変わる部分は原文を残しました。'):modelNote;
    const note=current;
    clip.then(ok=>{if(ok&&current===note&&!job&&result.text!==original)copied();});
  } catch(e){notice=e.message||uiText('整形できませんでした。原文を残しました。');}
  finally {
    tidying=false;progressText='';render();$('editor').scrollTop=0;
  }
}
function syncTextActions(){
  const empty=!current?.text;
  const undo=$('undoBtn'), clear=$('clear');
  const canRestore=empty&&undoText!==null;
  if(!canRestore&&quickUndoTimer!==null){
    clearTimeout(quickUndoTimer);
    quickUndoTimer=null;
  }
  // Only the shortcut expires. The same undo remains available in More.
  const restoring=canRestore&&quickUndoTimer!==null;
  const anchor=restoring?clear:$('newNote');
  if(undo.parentElement!==anchor.parentElement)anchor.before(undo);
  undo.disabled=tidying;
  const secondary=noteView!=='body';
  $('postActions').classList.toggle('secondary',secondary);
  clear.hidden=restoring||secondary;
  $('tidyBtn').hidden=noteView==='minutes';
  $('backFromMinutes').hidden=noteView!=='minutes';
  if(noteView==='minutes')$('backFromMinutes').querySelector('span').textContent=$('backFromMinutes').dataset.previous==='body'?uiText('本文'):uiText('話者別');
  undo.hidden=secondary||undoText===null||(empty&&!restoring);
  $('copyNow').setAttribute('aria-label',uiIsEnglish()?({body:'Copy text',turns:'Copy speaker turns',minutes:'Copy minutes'})[noteView]:({body:'本文',turns:'話者別の発言',minutes:'議事録'})[noteView]+'をコピー');
  clear.disabled=$('tidyBtn').disabled=$('copyNow').disabled=tidying||empty;
  $('moreBtn').disabled=tidying||(empty&&!canRestore);
  if(secondary)$('copyNow').disabled=$('moreBtn').disabled=tidying||!activeText();
  if(analysis)$('tidyBtn').disabled=true;
}
function replaceBody(text,undo){
  editor.blur();
  undoText=undo;
  if(!text&&undo!==null){
    clearTimeout(quickUndoTimer);
    quickUndoTimer=setTimeout(()=>{
      quickUndoTimer=null;
      syncTextActions();
    },4000);
  }
  current={...current,text};
  if(!text&&current.meeting){
    cancelAnalysis();
    clearedMeeting=current.meeting;
    delete current.meeting;
  }else if(clearedMeeting){
    current.meeting=clearedMeeting;clearedMeeting=null;
  }else markEdited();
  // A legacy note is read-only here. Don't create an empty copy just for Clear.
  if(!current.legacy)persistNote();
  clearTimeout(copiedTimer);
  $('copyNow').innerHTML=icon('copy')+uiText('コピー');
  notice='';render();editor.scrollTop=0;
}
$('clear').onclick=()=>{
  if(!current?.text||tidying||job)return;
  replaceBody('',current.text);
};
function undoBody(){
  if(!current||undoText===null||tidying||job)return;
  replaceBody(undoText,null);
}
$('undoBtn').onclick=undoBody;
// Only multi-speaker takes need a second pass. The audio belongs to one take,
// not a note or a service key. Never persist keys alongside audio or text.
let noteView='body', analysis=null, analysisNotice='', clearedMeeting=null;
const volatileAudio=new Map();
function speakerAudio(operation) {
  return new Promise((resolve,reject)=>{
    const dbRequest=indexedDB.open('s2t-home-speaker-audio',1);
    dbRequest.onupgradeneeded=()=>dbRequest.result.createObjectStore('takes').createIndex('expiry','expires');
    dbRequest.onerror=()=>reject(dbRequest.error);
    dbRequest.onsuccess=()=>{
      const db=dbRequest.result;
      try {
        const tx=db.transaction('takes','readwrite');
        const result=operation(tx.objectStore('takes'));
        tx.oncomplete=()=>resolve(result?.result);
        tx.onabort=()=>reject(tx.error);
      } catch(e){reject(e);}
      finally {db.close();}
    };
  });
}
function expireAudio(){
  for(const [id,data] of volatileAudio)if(data.expires<=Date.now())volatileAudio.delete(id);
  speakerAudio(store=>{
    const cursor=store.index('expiry').openKeyCursor(IDBKeyRange.upperBound(Date.now()));
    cursor.onsuccess=()=>{
      const row=cursor.result;
      if(row){store.delete(row.primaryKey);row.continue();}
    };
  }).catch(()=>{});
}
expireAudio();
document.addEventListener('visibilitychange',()=>{if(!document.hidden)expireAudio();});
// Safari may reject Blob values in IndexedDB. Bound the size of each
// structured clone and never load a whole meeting to retry its last window.
const takeRange=(id,lo=0,hi=Infinity)=>IDBKeyRange.bound([id,lo],[id,hi]);
const chunkBytes=60*16000*2;
async function cacheAudio(take,data){
  try{
    for(let pos=0;pos<data.audio.size;pos+=chunkBytes){
      const buffer=await data.audio.slice(pos,pos+chunkBytes).arrayBuffer();
      await speakerAudio(store=>store.put({buffer,expires:data.expires},[take.id,pos/chunkBytes]));
    }
  }catch{
    await removeTake(take);
    volatileAudio.set(take.id,data);
  }
}
async function readWindow(take,start,end){
  if(take.expires<=Date.now())return null;
  const local=volatileAudio.get(take.id);
  if(local)return new Int16Array(await local.audio.slice(start*2,end*2).arrayBuffer());
  const first=Math.floor(start*2/chunkBytes),last=Math.floor((end*2-1)/chunkBytes);
  const chunks=await speakerAudio(store=>store.getAll(takeRange(take.id,first,last)));
  if(chunks.length!==last-first+1)return null;
  const pcm=new Int16Array(end-start);
  for(const [i,{buffer}] of chunks.entries()){
    const offset=(first+i)*chunkBytes/2-start;
    pcm.set(new Int16Array(buffer).subarray(Math.max(0,-offset),pcm.length-offset),Math.max(0,offset));
  }
  return pcm;
}
function removeTake(take){
  volatileAudio.delete(take.id);
  return speakerAudio(store=>store.delete(takeRange(take.id))).catch(()=>{});
}
function cancelAnalysis(){
  analysis?.controller?.abort();
  analysis?.lock?.release().catch(()=>{});
  analysis=null;
  analysisNotice='';
}
function discardUndoAudio(){
  for(const take of clearedMeeting?.pending||[])removeTake(take);
  clearedMeeting=null;
}
function resetView(){
  diagnostics.clear();
  cancelAnalysis();
  noteView='body';discardUndoAudio();
}
function selectedPeople(){
  if(current)return current.meeting?.people||clearedMeeting?.people||'1';
  const saved=localStorage.getItem(HOME+'people');
  return /^(auto|[1-8])$/.test(saved)?saved:'1';
}
// The last choice covers the current take only. Prior audio is never re-sent.
function meetingFor(people,previous){
  if(people==='1')return null;
  const samples=(previous?.seconds||0)*RATE;
  const m=previous?.meeting?structuredClone(previous.meeting):{
    samples,pending:[],names:{},turns:previous?.text?
      [{text:previous.text,start:0,end:samples,speaker:null,review:true}]:[]
  };
  m.people=people;
  delete m.minutes;
  return m;
}
function appendSoloToMeeting(){
  const previous=job.previous?.meeting;
  if(!previous)return null;
  const text=job.parts.map(p=>join(p.text,p.interim)).filter(Boolean).join('\n\n');
  const samples=previous.samples+job.samples;
  const turn={text,start:previous.samples,end:samples,speaker:null,review:true};
  const m={...previous,people:'1',samples,turns:[...previous.turns,turn]};
  delete m.minutes;
  return m;
}
function canChangePeople(){
  return job?job.phase==='recording':!current&&!tidying&&!analysis;
}
$('people').onchange=()=>{
  const people=$('people').value;
  if(!canChangePeople()||!people){showMeeting();return;}
  if(job){
    if(job.provider==='groq'&&people!=='1'&&!keyFor('google')){
      notice=uiText('複数人の話者分離には Gemini キーが必要です。');
      render();return;
    }
    job.people=people;
    job.meeting=meetingFor(people,job.previous);
    // A Live final may already have created current. Refresh its metadata too.
    saveNote();
  }
  notice='';
  try{localStorage.setItem(HOME+'people',people);}
  catch{notice=uiText('人数の設定を保存できませんでした。');}
  render();
};
function speakerHint(id){
  return id==='groq'?uiText('Groq で文字起こし、Google で話者を分けます。'):uiText('停止後に Google で話者を分けます。');
}
function trackBlock(part,buffer){
  // Retain the same PCM references until stop, even when starting solo.
  // Only multi-speaker takes go to the persistent analysis queue.
  if(job.phase==='recording'||job.meeting)job.blocks.push(buffer);
  job.samples+=buffer.byteLength/2;
  part.endSample=job.samples;
}
function liveRow(part,input,text){
  if(!text)return;
  if(mode==='SMART')part.rows=[];
  const from=input?.speechStartOffsetMs,to=input?.speechEndOffsetMs;
  const start=Number.isFinite(from)?part.start+Math.round(from*RATE/1000):part.rows.at(-1)?.end??part.start;
  const end=Number.isFinite(to)?part.start+Math.round(to*RATE/1000):part.endSample;
  part.rows.push({text,start:Math.max(part.start,start),end:Math.min(part.endSample,end)});
}
// Attach the exact recognized wording to a time range. When two turns match
// the same segment, split only if we can recover the original character spans.
function assignSpeakers(rows,aligned,base){
  const out=[];
  const compact=s=>s.normalize('NFKC').replace(/[\s\p{P}]/gu,'').toLowerCase();
  function add(row,who,review=false){
    out.push({text:row.text,start:row.start+base,end:row.end+base,speaker:who?.speaker||null,review:review||!who?.speaker||!!who.review});
  }
  for(const row of rows){
    const hits=aligned.filter(t=>t.start<row.end&&t.end>row.start);
    const speakers=new Set(hits.map(t=>t.speaker));
    if(hits.length>1 && speakers.size>1 && hits.every(h=>compact(h.text)) &&
        compact(hits.map(h=>h.text).join(''))===compact(row.text)){
      let pos=0;
      for(const hit of hits){
        const left=pos,target=compact(hit.text).length;
        let n=0;
        for(const c of row.text.slice(left)){
          const step=compact(c).length;
          if(n>=target&&step)break;
          n+=step;pos+=c.length;
        }
        add({...hit,text:row.text.slice(left,pos)},hit);
      }
    }else{
      const best=MeetingAI.bestTurnLabel(row,hits);
      add(row,hits.find(t=>t.speaker===best),speakers.size>1||hits.some(t=>t.review));
    }
  }
  return out;
}
async function storeTake(){
  const m=job.meeting;
  const data={audio:new Blob(job.blocks),expires:Date.now()+86400000};
  job.blocks=[];
  const rows=job.parts.flatMap(p=>{
    if(!p.text)return [];
    if(p.rows.length && p.rows.every(r=>r.end>r.start))return p.rows;
    return [{text:p.text,start:p.start,end:p.endSample}];
  });
  const take={id:crypto.randomUUID(),expires:data.expires,through:0,base:m.samples,
    samples:job.samples,rows,aligned:[]};
  m.samples+=job.samples;
  m.pending.push(take);
  delete m.minutes;
  current={id:job.id,date:job.previous?.date||job.startedAt,title:job.previous?.title,
    seconds:Math.floor(m.samples/RATE),text:content(),meeting:m};
  await cacheAudio(take,data);
  persistNote();
}
function finishTake(m,take){
  const recovered=!take.rows.length && take.aligned.length && !m.edited;
  if(recovered){
    const text=take.aligned.map(t=>applyDict(t.text)).join('\n');
    current.text=[current.text,text].filter(Boolean).join('\n\n');
  }
  const turns=take.rows.length?assignSpeakers(take.rows,take.aligned,take.base):
    take.aligned.map(t=>({...t,text:applyDict(t.text),start:t.start+take.base,end:t.end+take.base}));
  for(const t of turns){
    if(t.speaker&&!m.names[t.speaker]){
      const i=Object.keys(m.names).length;
      m.names[t.speaker]='話者 '+(i<26?String.fromCharCode(65+i):i+1);
      if(take.base)t.review=true;
    }
    m.turns.push(t);
  }
  m.pending.shift();
  delete m.minutes;
  persistNote();
  if(!storageWarning)removeTake(take);
}
async function analyseSpeakers(){
  const m=current?.meeting;
  if(job||tidying||analysis||!m?.pending.length)return;
  if(!getKey()&&m.pending[0].expires>Date.now()){analysisNotice=uiText('話者分離には Google のキーが必要です。');render();return;}
  const task=analysis={};
  keepScreen();
  analysisNotice='';noteView='body';render();
  const valid=()=>task===analysis&&current?.meeting===m;
  try{
    while(m.pending.length){
      const take=m.pending[0];
      if(take.expires>Date.now()&&!getKey()){analysisNotice=uiText('Google のキーが必要です。');return;}
      for(const {start,end} of MeetingAI.plan(take.samples,true,take.through)){
        const pcm=await readWindow(take,start,end);
        if(!valid())return;
        if(!pcm){
          analysisNotice=uiText('音声の保存期限切れ、または音声がありません。');
          break;
        }
        const controller=task.controller=new AbortController();
        const timer=setTimeout(()=>controller.abort(),180000);
        let incoming;
        try {incoming=await MeetingAI.transcribe({pcm,start,key:getKey(),signal:controller.signal});}
        finally {clearTimeout(timer);}
        if(!valid())return;
        take.aligned.push(...MeetingAI.align(take.aligned,incoming,take.through));
        take.through=end;
        // Advance only after the response has been validated. A retry uses
        // the new key and replays just the 30 s needed for speaker matching.
        persistNote();render();
      }
      finishTake(m,take);
    }
    if(document.activeElement!==editor && !m.edited && m.turns.length)noteView='turns';
    if(!m.turns.length)analysisNotice||=uiText('発言を認識できませんでした。');
  }catch(e){
    if(!valid())return;
    analysisNotice=e.message?.includes('429')?uiText('Google の利用上限です。'):uiText('話者分離を中断しました。');
  }finally{
    task.lock?.release().catch(()=>{});
    if(valid()){analysis=null;render();}
  }
}
$('retrySpeakers').onclick=()=>{if(current.meeting.pending[0].expires<=Date.now()||ensureKey('google'))analyseSpeakers();};

// Keep original timestamps and text intact. Only the boundaries selected by
// the user disappear from the speaker view and its text export.
function speakerGroups(m){
  const groups=[];
  for(const turn of m.turns){
    let group=groups.at(-1);
    if(!turn.joinPrevious||!turn.speaker||group?.speaker!==turn.speaker){
      group={speaker:turn.speaker,start:turn.start,parts:[]};
      groups.push(group);
    }
    group.parts.push(turn);
  }
  return groups;
}
const groupTime=g=>clock(Math.floor(g.start/RATE));
// A menu join keeps the paragraph break. Backspace removes it.
const turnChunk=(t,i)=>(i&&t.joinPrevious!=='inline'?'\n':'')+t.text;
const groupText=g=>g.parts.map(turnChunk).join('');
function editGroup(g,value,caret){
  if(g.parts.length===1){g.parts[0].text=value;return;}
  // Move the original timestamp boundaries along with the edited range.
  const old=groupText(g),delta=value.length-old.length;
  let start=0,end=old.length;
  while(start<caret&&start<old.length&&old[start]===value[start])start++;
  while(end>start&&end+delta>caret&&old[end-1]===value[end+delta-1])end--;
  let offset=0,from=0;
  for(const [i,t] of g.parts.entries()){
    offset+=turnChunk(t,i).length;
    const to=i===g.parts.length-1?value.length:
      offset<=start?offset:Math.max(offset,end)+delta;
    let part=value.slice(from,to);
    if(i&&t.joinPrevious===true){
      if(part.startsWith('\n'))part=part.slice(1);
      else t.joinPrevious='inline';
    }
    t.text=part;
    from=to;
  }
}
function speakerText(m){
  return speakerGroups(m).map(g=>groupTime(g)+'　'+(m.names[g.speaker]||'話者不明')+'\n'+groupText(g)).join('\n\n');
}
function activeText(){
  const m=current?.meeting;
  if(!m||noteView==='body')return current?.text||'';
  return noteView==='minutes'?m.minutes||'':speakerText(m);
}
// Only default labels are localized. Names and exported text stay as entered.
function displaySpeaker(m,id){
  const name=m.names[id];
  return uiIsEnglish()&&!m.renamedSpeakers?.[id] ? name?.replace(/^話者 ([A-Z]|[0-9]+)$/,'Speaker $1') : name;
}
function changeSpeaker(m,groups,index){
  const group=groups[index], id=group.speaker;
  openSheet(uiText('発言の編集　')+groupTime(group));
  function save(){
    persistNote();sheet.close();render();
  }
  function done(){
    delete m.minutes;
    save();
  }
  function assign(key){
    for(const t of group.parts){t.speaker=key;t.review=false;}
    done();
  }
  function boundaryButton(label,path,detail,apply){
    const b=button(inside,'sheet-item turnBoundary',
      '<svg aria-hidden="true" viewBox="0 0 24 24"><path d="'+path+'"/></svg><span></span><small></small>',()=>{
        apply();save();
      });
    b.querySelector('span').textContent=label;
    b.querySelector('small').textContent=detail;
  }
  const prev=groups[index-1],next=groups[index+1];
  if(id&&prev?.speaker===id){
    boundaryButton(uiText('前の発言とまとめる'),'M5 3h14M12 21V7m-6 6 6-6 6 6',groupTime(prev),()=>{
      group.parts[0].joinPrevious=true;
    });
  }
  if(id&&next?.speaker===id){
    boundaryButton(uiText('次の発言とまとめる'),'M5 21h14M12 3v14m-6-6 6 6 6-6',groupTime(next),()=>{
      next.parts[0].joinPrevious=true;
    });
  }
  if(group.parts.length>1){
    boundaryButton(uiText('元の発言に分ける'),'M12 10V3m-5 5 5-5 5 5M12 14v7m-5-5 5 5 5-5',group.parts.length+uiText('件'),()=>{
      for(const t of group.parts)delete t.joinPrevious;
    });
  }
  if(id){
    const input=document.createElement('input');
    input.className='speakerName';input.value=displaySpeaker(m,id);input.maxLength=32;
    input.setAttribute('aria-label',uiText('話者名'));
    inside.append(input);
    const rename=button(inside,'sheet-item',uiText('名前を変更'),()=>{
      if(!input.value.trim())return;
      m.names[id]=input.value.trim();
      (m.renamedSpeakers??={})[id]=true;done();
    });
    input.onkeydown=e=>{if(e.key==='Enter'&&!e.isComposing)rename.click();};
  }
  for(const [key,name] of Object.entries(m.names)){
    const b=button(inside,'sheet-item assignSpeaker','',()=>assign(key));
    b.textContent=(key===id?'✓　':'')+displaySpeaker(m,key);
  }
  button(inside,'sheet-item',uiText('＋ 話者を追加'),()=>{
    const key=crypto.randomUUID();
    m.names[key]='話者 '+(Object.keys(m.names).length+1);
    assign(key);
  });
}
async function openMinutes(){
  if(tidying||job||analysis||!current?.meeting)return;
  const m=current.meeting;
  const previous=noteView, view=previous==='body'?editor:$('meetingView'), top=view.scrollTop;
  if(!m.minutes){
    if(!ensureKey('google'))return;
    tidying=true;notice=modelNote='';progressText=uiText('議事録を作成中…');render();
    try{
      const useBody=m.edited||!m.turns.length||m.pending.length;
      const source=useBody?current.text:speakerText(m);
      const speech=useBody?current.text:m.turns.map(t=>t.text).join('\n');
      const result=await styleText(STYLES.find(s=>s.id==='minutes'),source,speech);
      m.minutes=result.text;persistNote();
    }catch{notice=uiText('議事録を作成できませんでした。');}
    finally{tidying=false;progressText='';}
    if(!m.minutes){render();return;}
  }
  const back=$('backFromMinutes');
  back.dataset.previous=previous;
  back.onclick=()=>{
    noteView=previous;render();view.scrollTop=top;
    $('tidyBtn').focus({preventScroll:true});
  };
  noteView='minutes';notice='';render();$('meetingView').scrollTop=0;
  back.focus({preventScroll:true});
}
function editTurnField(field,m,groups,g,refresh){
  let composing=false;
  field.readOnly=!!(analysis||tidying);
  field.addEventListener('compositionstart',()=>{composing=true;});
  field.addEventListener('compositionend',()=>{composing=false;});
  function save(){
    field.parentNode.dataset.value=field.value;
    persistNote();
    $('hint').textContent=storageWarning;
    $('hint').dataset.error=String(!!storageWarning);
  }
  field.oninput=()=>{
    if(field.readOnly||current?.meeting!==m)return;
    editGroup(g,field.value,field.selectionStart);
    delete m.minutes;
    save();
  };
  function join(e){
    if(field.readOnly||current?.meeting!==m||composing||e.isComposing||e.defaultPrevented||
      !e.cancelable||field.selectionStart!==0||field.selectionEnd!==0)return;
    const i=groups.indexOf(g),prev=groups[i-1];
    if(!g.speaker||prev?.speaker!==g.speaker)return;
    e.preventDefault();
    // Keep the active textarea mounted so the phone keyboard stays open.
    const article=field.closest('article'),above=article.previousElementSibling;
    const caret=groupText(prev).length;
    const y=field.getBoundingClientRect().top;
    const height=above.querySelector('textarea').getBoundingClientRect().height;
    g.parts[0].joinPrevious='inline';
    g.parts=prev.parts.concat(g.parts);
    g.start=prev.start;
    groups.splice(i-1,1);
    above.remove();
    refresh();
    save();
    field.setSelectionRange(caret,caret);
    const box=$('meetingView');
    box.scrollTop+=field.getBoundingClientRect().top+height-parseFloat(getComputedStyle(field).lineHeight)-y;
  }
  field.onkeydown=e=>{
    if(e.key==='Escape'&&!composing&&!e.isComposing)field.blur();
    if(e.key==='Backspace'&&!e.ctrlKey&&!e.altKey&&!e.metaKey&&!e.shiftKey){
      if(e.repeat&&!composing&&!e.isComposing&&field.selectionEnd===0)e.preventDefault();
      else join(e);
    }
  };
  field.onbeforeinput=e=>{if(e.inputType==='deleteContentBackward')join(e);};
}
function drawMeeting(m){
  const box=$('meetingView'), scroll=box.scrollTop;
  box.replaceChildren();
  function line(tag,text,parent=box){
    const e=document.createElement(tag);e.textContent=text;parent.append(e);return e;
  }
  if(noteView==='minutes'){
    line('p',m.minutes).className='minutesText';
  }else{
    const count=new Set(m.turns.map(t=>t.speaker).filter(Boolean)).size;
    if(m.edited)line('small',uiText('録音時の発言を表示しています。'));
    if(!m.turns.length)line('small',m.pending.length?uiText('解析が終わると、ここに発言が並びます。'):uiText('発言がありません。'));
    else if(!count)line('small',uiText('話者を判別できませんでした。話者名をタップして指定できます。'));
    else if(m.people!=='auto'&&count!==Number(m.people))line('small',uiIsEnglish()?`Expected ${m.people} · Detected ${count}`:'指定 '+m.people+'人　・　判定 '+count+'人');
    const groups=speakerGroups(m);
    for(const g of groups){
      const article=line('article',''),head=line('div','',article);
      const b=button(head,'','',()=>changeSpeaker(m,groups,groups.indexOf(g)));
      b.textContent=(displaySpeaker(m,g.speaker)||uiText('話者不明'))+' ⌄';
      b.setAttribute('aria-haspopup','dialog');
      const time=line('time','',head),wrap=line('p','',article);
      wrap.className='turnText';
      const field=line('textarea','',wrap);
      field.rows=1;
      field.spellcheck=false;
      function refresh(){
        const review=g.parts.some(t=>t.review);
        b.setAttribute('aria-label',b.textContent+(review?uiText('（要確認）'):''));
        time.textContent=(review?uiText('要確認　'):'')+groupTime(g);
        field.setAttribute('aria-label',(displaySpeaker(m,g.speaker)||uiText('話者不明'))+' '+groupTime(g)+uiText(' の発言'));
        wrap.dataset.value=field.value=groupText(g);
      }
      refresh();
      editTurnField(field,m,groups,g,refresh);
    }
  }
  box.scrollTop=scroll;
}
function showMeeting(){
  const people=job?.people||selectedPeople();
  $('people').value=people;
  $('people').disabled=!canChangePeople();
  $('peopleLabel').textContent=people==='auto'?uiText('複数人'):uiIsEnglish()?(people==='1'?'Solo':people):people+'人';
  $('extraPerson').style.display=people==='1'?'none':'';
  const m=!job&&current?.meeting;
  if(!m)noteView='body';
  $('meetingTabs').hidden=!m||noteView==='minutes';
  if(noteView==='minutes')$('state').textContent=uiText('議事録');
  for(const b of $('meetingTabs').children){
    b.setAttribute('aria-pressed',String(noteView===b.dataset.view));
    b.disabled=tidying;
  }
  $('meetingView').hidden=noteView==='body';
  $('editor').hidden=noteView!=='body';
  if(noteView!=='body')drawMeeting(m);
  else $('meetingView').replaceChildren();
  const take=m?.pending?.[0];
  $('analysisStatus').hidden=!m||(!take&&!analysisNotice);
  $('retrySpeakers').hidden=!!analysis||!take;
  $('retrySpeakers').disabled=tidying;
  const status=$('analysisStatus').querySelector('span');
  status.textContent=analysisNotice;
  if(take){
    const progress=clock(Math.floor(take.through/RATE))+' / '+clock(Math.ceil(take.samples/RATE));
    const expired=take.expires<=Date.now();
    status.textContent=expired?uiText('音声の保存期限が切れました。'):(analysis?uiText('話者を分けています　'):analysisNotice||uiText('話者分離が未完了です。'))+progress;
    if(expired)$('retrySpeakers').textContent=uiText('保存分を表示');
    else $('retrySpeakers').textContent=uiText('再試行');
    if(volatileAudio.has(take.id))status.textContent+=uiText('（この画面のみ）');
  }
  if(analysis){
    $('live').disabled=true;
    $('startTitle').textContent=uiText('話者分離中…');
  }
}
for(const b of $('meetingTabs').children)b.onclick=()=>{
  noteView=b.dataset.view;
  $('meetingView').scrollTop=0;
  render();
};
function markEdited(){
  if(current?.meeting){
    current.meeting.edited=true;
    delete current.meeting.minutes;
  }
}
// The recording engine is a preference. The home screen only shows its name.
const engineSelect=$('chooseEngine');
function syncEngine(){
  engineSelect.disabled=!!job||tidying;
  engineSelect.value=provider('record');
}
engineSelect.onchange=()=>{
  if(job||tidying){syncEngine();return;}
  try{
    localStorage.setItem(MEETING_ENGINE,engineSelect.value==='google'?'gemini':'groq');
    notice='';
    els.setupErr.textContent='';
  }catch{
    els.setupErr.textContent=uiText('録音後の文字起こしの設定を保存できませんでした。');
  }
  render();
};

// Each bar is 100 ms of the actual PCM sent for transcription, including silence.
const meterBars=Array.from({length:31},()=>$('meter').appendChild(document.createElement('i')));
const levels=new Float32Array(meterBars.length);
function updateMeter(buffer){
  let power=0;
  if(buffer){
    const pcm=new Int16Array(buffer);
    for(let i=0;i<pcm.length;i++)power+=pcm[i]*pcm[i];
    levels.copyWithin(0,1);
    levels[levels.length-1]=Math.min(1,Math.sqrt(Math.sqrt(power/(pcm.length||1))/32768)*2.3);
  }else levels.fill(0);
  meterBars.forEach((bar,i)=>bar.style.height=(3+levels[i]*29)+'px');
  return buffer?.byteLength ? power/(buffer.byteLength/2)/32768**2 : 0;
}
// One microphone take, held only in this tab. Never retain PCM, transcripts,
// credentials, socket URLs, or device names in a diagnostic report.
const diagnostics=(()=>{
  let d=null,view=null;
  const interval=30;
  const blank=()=>({n:0,input:0,measured:0,output:0,sent:0,replies:0,interim:0,final:0,queue:0});
  const elapsed=()=>d.stopAt??(performance.now()-d.start)/1000;
  const time=s=>clock(Math.floor(s));
  const seconds=n=>(n/RATE).toFixed(1);
  const db=(power,n)=>!n?'—':power===0?'−∞':String(Math.round(10*Math.log10(power/n)));
  const modeName=people=>{
    if(lab)return uiText('集音 自動  ·  ノイズ オフ  ·  1人  ·  比較用');
    return uiText('集音 自動  ·  フィルターなし  ·  ')+(people==='auto'?uiText('人数 自動'):speakerCount(people));
  };
  function event(key,value){
    if(d&&!d.finished)d.events.push({at:time(elapsed()),key,value});
  }
  function eventLines(){
    return d.events.map(({at,key,value})=>{
      const text=key==='mode'?modeName(value):key==='gap'?uiText('入力間隔 ')+value+uiText('秒'):uiText(key);
      return at+'　'+text;
    });
  }
  function begin(id){
    d={start:performance.now(),id,live:id==='live',total:blank(),rows:[],recent:[],events:[],
       lastReply:null,lastText:null,lastChange:null,lastMic:0,connections:0,setting:job.people};
    event('mode',d.setting);
  }
  function row(){
    const index=Math.max(0,Math.ceil(elapsed()/interval)-1);
    while(d.rows.length<=index)d.rows.push(blank());
    return d.rows[index];
  }
  function audio(input,output,n){
    if(!d)return;
    const t=elapsed();
    if(t-d.lastMic>=2)event('gap',(t-d.lastMic).toFixed(1));
    d.lastMic=t;
    const recent=blank();
    for(const r of [d.total,row(),recent]){
      r.n+=n;r.output+=output*n;
      if(Number.isFinite(input)){r.measured+=n;r.input+=input*n;}
    }
    d.recent.push(recent);
    if(d.recent.length>10)d.recent.shift();
  }
  function sent(n,queued=0){
    if(!d)return;
    for(const r of [d.total,row()]){
      r.sent+=n;
      r.queue=Math.max(r.queue,queued);
    }
  }
  function response(m,changed){
    if(!d||m.setupComplete)return;
    if(m.goAway)event('接続切り替え通知');
    if(m.error)event('Live エラー');
    const partial=!!m.serverContent?.interimInputTranscription?.text?.trim();
    const final=!!m.serverContent?.inputTranscription?.text?.trim();
    // A final received on close must not mask a stall just before Stop.
    if(d.stopAt==null){
      d.lastReply=elapsed();
      if(partial||final)d.lastText=d.lastReply;
      if(final||partial&&changed)d.lastChange=d.lastReply;
    }else if(final)event('停止後に確定文を受信');
    for(const r of [d.total,row()]){
      r.replies++;
      if(partial)r.interim++;
      if(final)r.final++;
    }
  }
  function connection(){
    if(d&&++d.connections>1)event('Live 再接続');
  }
  function stop(){
    if(!d)return;
    d.stopAt=elapsed();
    row();
  }
  function finish(){
    if(!d)return;
    d.finished=true;
    renderReport();
  }
  function clear(){
    d=null;view=null;
  }
  function refresh(){
    if(!d)return;
    row();
    const setting=job.people;
    if(d.setting!==setting){d.setting=setting;event('mode',setting);}
    if(view&&sheet.open&&Math.floor(elapsed()*2)!==view.tick)renderReport();
  }
  function levelsOf(r){
    return [db(r.input,r.measured),db(r.output,r.n)];
  }
  function cells(r,i){
    const result=[time(i*interval),...levelsOf(r)];
    if(d.live)result.push(seconds(r.sent),r.interim,r.final);
    else result.push(seconds(r.n));
    return result;
  }
  function columns(){
    return [uiText('開始'),uiText('入力'),d.live?uiText('送信前'):uiText('補正後'),...(d.live?[uiText('送出'),uiText('暫定'),uiText('確定')]:[uiText('収録')])];
  }
  function details(){
    const t=elapsed(),r=d.total;
    const ago=at=>at===null?uiText('未受信'):Math.floor(t-at)+uiText('秒前');
    const lines=[[uiText('収録'),seconds(r.n)+uiText('秒')]];
    if(d.live)lines.push([uiText('送出'),seconds(r.sent)+uiText('秒')],[uiText('最終応答'),ago(d.lastReply)],
      [uiText('文字更新'),ago(d.lastChange)],[uiText('暫定'),r.interim+uiText('回')],[uiText('確定'),r.final+uiText('回')]);
    return lines;
  }
  function report(){
    const [input,output]=levelsOf(d.total);
    const lines=[label[d.id]+'　'+time(elapsed()),uiText('平均 dBFS　入力 ')+input+uiText('　補正後 ')+output,
      ...details().map(pair=>pair.join(' '))];
    if(d.live)lines.push(uiText('最終文字受信 ')+(d.lastText===null?uiText('なし'):time(d.lastText)),
      uiText('応答 ')+d.total.replies+uiText('回　接続 ')+d.connections+uiText('回　送信待ち最大 ')+d.total.queue+' B');
    lines.push(...eventLines(),uiText('30秒ごとの記録（dBFS・秒・回）'),columns().join('\t'));
    d.rows.forEach((r,i)=>lines.push(cells(r,i).join('\t')+(d.live?uiText('　応答 ')+r.replies+uiText('　待ち最大 ')+r.queue+' B':'')));
    return lines.join('\n');
  }
  function element(parent,tag,text='',cls=''){
    const el=document.createElement(tag);
    if(cls)el.className=cls;
    el.textContent=text;parent.append(el);return el;
  }
  function renderReport(){
    if(!d||!sheet.open||!view||!inside.contains(view.root))return;
    const t=elapsed(),done=d.stopAt!=null;
    view.tick=Math.floor(t*2);
    view.sub.textContent=label[d.id]+'　'+time(t)+'　'+(done?uiText('録音全体'):uiText('直近の音量'));
    const recent=blank();
    if(!done&&t-d.lastMic<1){
      for(const r of d.recent)for(const key of ['input','measured','output','n'])recent[key]+=r[key];
    }
    const levels=levelsOf(done?d.total:recent);
    view.input.textContent=levels[0];
    view.output.textContent=levels[1];
    details().forEach((pair,i)=>view.values[i].textContent=pair[1]);
    view.setting.textContent=modeName(d.setting);
    const msg=t-d.lastMic>2?uiText('マイク入力に中断あり'):
      d.live&&t-(d.lastText??0)>=15?uiText('直近')+Math.floor(t-(d.lastText??0))+uiText('秒間は文字の受信なし'):
      d.live&&t-(d.lastChange??0)>=15?uiText('同じ暫定文を繰り返し受信'):'';
    view.message.hidden=!msg;view.message.textContent=msg;
    // Append only new rows. Keep the history scroll position during updates.
    const body=view.body;
    const follow=body.parentElement.scrollHeight-body.parentElement.scrollTop-body.parentElement.clientHeight<10;
    for(let i=Math.max(0,body.children.length-1);i<d.rows.length;i++){
      const tr=body.children[i]||element(body,'div');
      cells(d.rows[i],i).forEach((v,j)=>{
        const cell=tr.children[j]||element(tr,'span');cell.textContent=v;
      });
    }
    if(follow)body.parentElement.scrollTop=body.parentElement.scrollHeight;
    view.events.textContent=eventLines().join('\n');
    view.events.hidden=d.events.length<2;
  }
  function open(){
    if(!d)return;
    openSheet(uiText('録音診断'));
    const root=element(inside,'div','','report');
    const head=element(root,'div','','reportHead');
    const sub=element(head,'small');
    const copy=button(head,'',uiText('コピー'),async()=>{
      const ok=await copyWhenReady(Promise.resolve(report()),true);
      copy.textContent=ok?uiText('コピー済み'):uiText('コピー失敗');
      setTimeout(()=>copy.textContent=uiText('コピー'),1800);
    });
    copy.setAttribute('aria-label',uiText('診断データをコピー'));
    const pair=element(root,'div','','dbPair');
    function level(title){
      const box=element(pair,'div');element(box,'small',title+'  dBFS');return element(box,'strong');
    }
    const input=level(uiText('入力')),output=level(d.live?uiText('送信前'):uiText('補正後'));
    const setting=element(root,'small','','reportSetting');
    const values=[];
    if(d.live){
      const metrics=element(root,'div','','reportStats');
      for(const [title] of details()){
        const box=element(metrics,'div');element(box,'small',title);values.push(element(box,'b'));
      }
    }else{
      const line=element(root,'div',uiText('収録　'));values.push(element(line,'b'));
    }
    const message=element(root,'p','','reportMessage');
    element(root,'h3',uiText('30秒ごとの記録'));
    const table=element(root,'div','','reportTable');
    table.style.setProperty('--cols',columns().length);
    const header=element(table,'div','','reportLabels');
    columns().forEach(name=>element(header,'span',name));
    const body=element(table,'div','','reportRows');
    const events=element(root,'small','','reportEvents');
    element(root,'small',d.live?uiText('音量は dBFS、送出は端末が送った秒数です。暫定・確定は文字を受け取った回数です。'):uiText('音量は dBFS、収録は秒数です。'),'reportHelp');
    view={root,sub,input,output,values,message,body,setting,events};
    renderReport();
  }
  $('meter').onclick=$('reportBtn').onclick=open;
  sheet.addEventListener('close',()=>{view=null;});
  return {available:()=>!!d,begin,connection,event,audio,sent,response,refresh,stop,finish,clear,report};
})();
const lab=null;
// Home owns only its mode and notes. The production draft remains independent.
const HOME = 's2t_home_', RATE = 16000;
document.body.classList.toggle('studio',!lab);
if(!lab){
  // Keep the current service in the same place before, during and after capture.
  const heading=document.querySelector('header h1');
  const title=document.createElement('div');
  title.className='appTitle';
  heading.replaceWith(title);
  title.append(heading,$('provider'));
}
let mode = setting('mode') || 'VERBATIM';
let timing = lab || localStorage.getItem(HOME+'timing') === 'instant' ? 'instant' : 'record';
let attempt = 0, job = null, current = null, notice = '', storageWarning = '';
const clock = seconds => [Math.floor(seconds/60),seconds%60].map(n=>String(n).padStart(2,'0')).join(':');
function provider(next) {
  if (next === 'instant') return !lab && modelFor('live') === TRANSCRIBE ? 'google' : 'live';
  // Record and import use Transcribe 1 unless the user explicitly chose Groq.
  return localStorage.getItem(MEETING_ENGINE)==='groq' ? 'groq' : 'google';
}
const label = { live:'Gemini Live', google:'Gemini Transcribe 1', groq:'Groq' };
const service = { live:'Gemini Live', google:'Gemini Transcribe 1', groq:'Groq Whisper Large V3' };
function keyFor(id) {
  if(id==='groq')return groqSettings()?.key;
  const key=getKey();
  return validKey(key)?key:null;
}
function missingKeys(id,people=job?.people||selectedPeople()) {
  const required=id==='groq'&&people!=='1'?['groq','google']:[id];
  return required.filter(key=>!keyFor(key));
}
function keyName(id) {return id==='groq'?'Groq':'Gemini';}
function readyForCapture(id) {
  const [missing]=missingKeys(id);
  if(!missing)return true;
  render();
  openSetup();
  showPage(missing==='groq'?'groq':'key');
  return false;
}
function ensureKey(id) {
  if (keyFor(id)) return true;
  openSetup();
  showPage(id === 'groq' ? 'groq' : 'key');
  els.setupErr.textContent = uiIsEnglish() ? `Set your API key for ${service[id]}.` : service[id] + ' の API キーを設定してください。';
  return false;
}
function readNotes() {
  const notes = [];
  for (let i=0;i<localStorage.length;i++) {
    const key=localStorage.key(i);
    if (!key?.startsWith(HOME+'note_')) continue;
    try {
      const note=JSON.parse(localStorage.getItem(key));
      if (note.id===key && typeof note.text==='string') notes.push(note);
    } catch {}
  }
  return notes.sort((a,b)=>b.date-a.date);
}
function content() {
  if (!job) return current?.text || '';
  return [job.previous?.text, ...job.parts.map(p=>join(p.text,p.interim))].filter(Boolean).join('\n\n');
}
function saveNote() {
  if(lab)return;
  const text=content();
  if (!text || text === job.previous?.text) return;
  undoText=null;discardUndoAudio();
  const meeting=job.meeting||appendSoloToMeeting();
  current={...(meeting?{meeting}:{}),id:job.id,date:job.previous?.date||job.startedAt,text,seconds:job.seconds,title:job.previous?.title};
  persistNote();
}
function newId(){return HOME+'note_'+crypto.randomUUID();}
function persistNote() {
  try {
    localStorage.setItem(current.id,JSON.stringify(current));
    storageWarning='';
  } catch { storageWarning=uiText('保存容量が不足しています。本文をコピーしてください。'); }
}
function leaveNote() {
  if(storageWarning && !confirm(uiText('未保存の本文を閉じますか？')))return false;
  storageWarning='';return true;
}

$('newNote').onclick=()=>{
  if(!leaveNote())return;
  resetView();current=null;notice='';undoText=null;render();$('live').focus({preventScroll:true});
};
// The textarea is a sibling of the recording surface, never a child of its button.
const editor=$('editor');
let beforeEdit;
editor.onfocus=()=>{beforeEdit=editor.value;};
editor.oninput=()=>{
  if(!current || job || tidying)return;
  if(current.legacy)current={id:newId(),date:Date.now(),seconds:current.seconds,title:current.title};
  current={...current,text:editor.value};
  markEdited();discardUndoAudio();
  persistNote();
  syncTextActions();
  $('hint').textContent=storageWarning;
  $('hint').dataset.error=String(!!storageWarning);
  notice='';
};
editor.onblur=()=>{
  if(beforeEdit!==undefined && editor.value!==beforeEdit){
    undoText=beforeEdit;
    syncTextActions();
  }
  beforeEdit=undefined;
};
editor.onkeydown=e=>{if(e.key==='Escape'&&!e.isComposing)editor.blur();};
function paintText() {
  if(!job&&current){
    if(editor.value!==current.text){editor.value=current.text;editor.scrollTop=0;}
    return;
  }

  const area=$('take'),follow=area.scrollHeight-area.scrollTop-area.clientHeight<48;
  const text=content();
  if($('sample').textContent!==text)$('sample').textContent=text;
  if(follow)area.scrollTop=area.scrollHeight;
}
function render() {
  const phase=job?.phase, running=phase==='recording', retry=phase==='retry';
  const busy=tidying || (!!job && !running && !retry);
  const id=job?.provider || provider(timing);
  const missing=job||tidying||analysis?[]:missingKeys(id);
  const locked=missing.length>0;
  $('recorder').dataset.mode=timing;
  $('instantMode').setAttribute('aria-pressed',timing==='instant');
  $('recordMode').setAttribute('aria-pressed',timing==='record');
  $('instantMode').disabled=$('recordMode').disabled=!!job||tidying;
  $('all').disabled=!!job||tidying;
  $('openSetup').disabled=tidying||!!job&&!retry;
  document.body.classList.toggle('running',running);
  const needsSetup=locked&&!current;
  const waiting=!lab&&!job&&!current;
  $('recorder').classList.toggle('waiting',waiting);
  $('state').textContent=running?uiText('録音中'):busy?uiText('処理中'):needsSetup?missing.map(keyName).join(uiIsEnglish()?' / ':'・')+uiText(' キー未設定'):uiText('文字起こし');
  $('provider').textContent=lab?label[id]:service[id];
  const timer=$('elapsed');
  if(waiting){
    timer.textContent=clock(0);
    $('take').prepend(timer);
  }else if(timer.parentElement===$('take')){
    $('actions').before(timer);
  }
  timer.hidden=!running&&!waiting;
  $('meter').hidden=!running;
  $('reportBtn').hidden=!diagnostics.available()||running||busy;
  syncEngine();
  $('fileMode').hidden=timing!=='record'||!!job||!!current||locked;
  const editingSurface=!!current&&!job;
  $('take').hidden=editingSurface;
  $('editorBox').hidden=$('actions').hidden=$('postActions').hidden=!editingSurface;
  const body=editingSurface?$('editorBox'):$('take');
  if($('hint').parentElement!==body)body.append($('hint'));
  editor.readOnly=tidying;
  $('newNote').disabled=tidying;
  $('symbol').setAttribute('href',running?'#stop':retry?'#file':locked?'#apiKeyIcon':'#mic');
  const action=running?uiText('録音を停止'):retry?uiText('文字起こしを再試行'):tidying?progressText:busy?job.progress:current?uiText('録音を再開'):uiText('録音を開始');
  $('startTitle').textContent=locked?(uiIsEnglish()?`Set ${keyName(missing[0])} key`:keyName(missing[0])+' API キーを設定'):action;
  $('take').setAttribute('aria-label',locked?uiText('API キー未設定'):action);
  $('take').setAttribute('aria-disabled',String(locked||busy||retry));
  $('take').tabIndex=locked||busy||retry?-1:0;
  $('live').disabled=busy;
  showMeeting();syncTextActions();
  $('hint').dataset.error=String(!!(notice||storageWarning));
  let hint='';
  if(!busy){
    if(running){
      if(id==='groq'&&job.people!=='1')hint=speakerHint(id);
    }else if(current){
      if(current.legacy)hint=uiText('編集・整形・追記は新しいノートに保存します。');
    }else if(waiting){
      if(timing==='instant'&&id==='google')hint=uiText('約5秒ごとに文字起こしします');
      else if(id==='groq'&&selectedPeople()!=='1')hint=speakerHint(id);
      else if(selectedPeople()!=='1')hint=uiText('停止後に話者ごとに分けます');
      else hint=timing==='instant'?uiText('話した言葉がここに表示されます'):uiText('停止後に文字起こしします');
    }
  }
  $('hint').textContent=storageWarning||notice||hint;
  $('recovery').hidden=!retry;
  paintText();
  lab?.render();
}
// A dialog receives clicks on both its backdrop and its own empty space.
// Dismiss on click (not pointerdown) so this tap cannot start recording.
function onSetupBackdrop(e){
  if(e.target!==els.setup)return false;
  const r=els.setup.getBoundingClientRect();
  return e.clientX<r.left||e.clientX>=r.right||e.clientY<r.top||e.clientY>=r.bottom;
}
let backdropPress=null;
els.setup.addEventListener('pointerdown',e=>{
  backdropPress=e.isPrimary&&e.button===0&&onSetupBackdrop(e)?{x:e.clientX,y:e.clientY}:null;
});
els.setup.addEventListener('pointermove',e=>{
  if(backdropPress&&Math.hypot(e.clientX-backdropPress.x,e.clientY-backdropPress.y)>10)backdropPress=null;
});
els.setup.addEventListener('pointercancel',()=>{backdropPress=null;});
els.setup.addEventListener('click',e=>{
  const start=backdropPress;
  backdropPress=null;
  if(start&&onSetupBackdrop(e)&&Math.hypot(e.clientX-start.x,e.clientY-start.y)<=10)$('closeSetup').click();
});
function refreshKeys(){
  if(!job&&!analysis&&!tidying&&!els.setup.open)render();
}
window.addEventListener('storage',e=>{
  if(!e.key||[KEY_STORE,'s2t_gemini_api_key',GROQ_STORE,MEETING_ENGINE].includes(e.key))refreshKeys();
});
window.addEventListener('pageshow',refreshKeys);
document.addEventListener('visibilitychange',()=>{if(!document.hidden)refreshKeys();});
async function keepScreen() {
  const owner=job||analysis;
  if(!owner || owner.lock || document.hidden || !navigator.wakeLock)return;
  try {
    const lock=await navigator.wakeLock.request('screen');
    if((job||analysis)!==owner||owner.phase==='retry'||owner.lock){await lock.release();return;}
    owner.lock=lock;
    lock.onrelease=()=>{if(owner.lock===lock)owner.lock=null;};
  } catch {}
}
function releaseScreen() {
  job.lock?.release().catch(()=>{});job.lock=null;
}
document.addEventListener('visibilitychange',()=>{
  if (!document.hidden && (job||analysis) && job?.phase!=='retry') keepScreen();
});

// Live may open another interval on reconnect, always in the original mode.
function addPart(id) {
  const part={id,text:'',interim:'',buffers:[],offset:0,start:job.samples,endSample:job.samples,rows:[]};
  job.provider=id;
  job.parts.push(part);
  if(id==='live')connectLive(part);
  if(id==='google' && timing==='instant'){
    part.clips={mode,vocab:dict.vocab,frame:0};
    // Stop waits for the current request before processing the remaining samples.
    part.end=()=>part.clips.pending;
  }
  return part;
}
function connectLive(part) {
  diagnostics.connection();
  const ws=new WebSocket(WS_BASE+'?key='+encodeURIComponent(getKey()));
  part.ws=ws;
  const valid=()=>part.ws===ws;
  const send=payload=>ws.send(JSON.stringify(payload));
  function close() {
    if(!valid())return;
    clearTimeout(part.timeout);
    part.ws=null;
    ws.close();
    liveRow(part,null,part.interim);
    part.text=join(part.text,part.interim);
    part.interim='';
    part.resolve?.();
    paintText();
  }
  function fail() {
    if(!valid())return;
    diagnostics.event('接続終了');
    const active=job.phase==='recording' && job.parts.at(-1)===part && !part.ending;
    close();
    if(active && part.ready && job.reconnects++<MAX_RETRY) {
      notice=uiText('Live に再接続しています。');
      addPart('live');
      render();
    } else if(active) {
      notice=uiText('Live の接続が切れました。受信済みの文字を残して停止しました。');
      stop();
    } else if(!part.text) {
      notice=uiText('Live の一部を受信できませんでした。');
    }
  }
  function finish() {
    if(!valid()||!part.ready||part.flushed)return;
    if(ws.readyState!==WebSocket.OPEN){fail();return;}
    part.flushed=true;
    send({realtimeInput:{audioStreamEnd:true}});
    clearTimeout(part.timeout);
    part.timeout=setTimeout(close,FINAL_WAIT_MS);
  }
  part.end=()=>{
    if(!part.ending) {
      part.ending=new Promise(resolve=>{part.resolve=resolve;});
      if(!valid())part.resolve();
      else finish();
    }
    return part.ending;
  };
  part.timeout=setTimeout(fail,12000);
  ws.onopen=()=>{
    if(!valid()||ws.readyState!==WebSocket.OPEN)return;
    send({setup:{
      model:'models/'+(lab?STREAMING:modelFor('live')),generationConfig:{responseModalities:['TEXT']},
      inputAudioTranscription:lab?{languageCodes:['ja-JP'],mode:'VERBATIM'}:
        {languageCodes:['ja-JP'],mode,...(dict.vocab.length?{customVocabulary:dict.vocab}:{})}
    }});
  };
  ws.onerror=ws.onclose=fail;
  ws.binaryType='arraybuffer';
  ws.onmessage=ev=>{
    if(!valid())return;
    let m;
    try{m=JSON.parse(typeof ev.data==='string'?ev.data:new TextDecoder().decode(ev.data));}catch{return;}
    const sc=m.serverContent;
    lab?.response(m,part);
    const interim=sc?.interimInputTranscription?.text;
    const draft=interim?applyDict(interim):'';
    diagnostics.response(m,draft!==part.interim);
    if(m.error){fail();return;}
    if(m.setupComplete && !part.ready) {
      if(ws.readyState!==WebSocket.OPEN){fail();return;}
      clearTimeout(part.timeout);
      part.ready=true;
      part.since=Date.now();
      if(notice===uiText('Live に再接続しています。')){notice='';render();}
      for(const b of part.buffers)sendAudio(ws,b);
      part.buffers=[];
      if(part.ending)finish();
    }
    if(interim) {
      part.interim=draft;
      paintText();
    }
    if(sc?.inputTranscription?.text?.trim()) {
      const text=applyDict(tidy(sc.inputTranscription.text)).trim();
      liveRow(part,sc.inputTranscription,text);
      part.text=!lab&&mode==='SMART'?text:join(part.text,text);
      part.interim='';
      paintText();saveNote();
      if(part.flushed){clearTimeout(part.timeout);part.timeout=setTimeout(close,450);}
    }
    if(m.goAway && !part.ending && job.phase==='recording' && job.parts.at(-1)===part)rotateLive(part);
  };
}
function rotateLive(part) {
  part.end();
  addPart('live');
}
function sendAudio(ws,buffer){
  ws.send(audioMessage(buffer));
  diagnostics.sent(buffer.byteLength/2,ws.bufferedAmount);
}
function capture(data) {
  if(job?.phase!=='recording')return;
  if(lab){
    data=lab.capture(data);
    if(!data)return;
  }
  const buffer=data.pcm??data;
  const outputPower=updateMeter(buffer);
  diagnostics.audio(data.inputPower,outputPower,buffer.byteLength/2);
  const p=job.parts.at(-1);
  trackBlock(p,buffer);
  if(p.id!=='live'||!p.ready){
    p.buffers.push(buffer);
    if(p.clips)queueClip(p);
  }
  else if(p.ws?.readyState===WebSocket.OPEN) {
    sendAudio(p.ws,buffer);
    if(Date.now()-p.since>=ROTATE_SEC*1000)rotateLive(p);
  }
}
// Transcribe 1 accepts complete clips. Process one at a time, retaining all PCM
// so a failed request can resume at exactly the same sample after Stop.
function queueClip(part) {
  const clips=part.clips;
  if(clips.pending || clips.paused || job.phase!=='recording' ||
      part.endSample-part.start-part.offset < 5*RATE)return;
  clips.pending=sendClip(part).catch(()=>{
    clips.paused=true;
    if(job.phase==='recording'){
      notice=uiText('文字起こしを一時中断。録音は継続し、停止後に再試行します。');
      render();
    }
  }).finally(()=>{
    clips.pending=null;
    queueClip(part);
  });
}
async function sendClip(part) {
  const clips=part.clips;
  // Cut near a quiet frame, holding a short tail for the next request.
  // Coalesce queued frames if the network is slower than the microphone.
  const limit=Math.min(55*RATE,part.endSample-part.start-part.offset);
  let end=clips.frame, length=0, energy=Infinity, cut=0;
  for(let i=clips.frame;i<part.buffers.length;i++){
    const frame=new Int16Array(part.buffers[i]);
    length+=frame.length;
    if(length>limit-RATE*0.4)break;
    if(length<limit-RATE)continue;
    let sum=0;
    for(const v of frame)sum+=v*v;
    const power=sum/frame.length;
    if(power<=energy){energy=power;end=i+1;cut=length;}
  }
  if(!cut)throw Error('No audio frame boundary');
  const key=keyFor('google');
  if(!key)throw Error('key');
  const pcm=new Int16Array(await new Blob(part.buffers.slice(clips.frame,end)).arrayBuffer());
  const ctrl=new AbortController(), timer=setTimeout(()=>ctrl.abort(),20000);
  try{
    const text=await MeetingAI.compareClip(pcm,key,ctrl.signal,clips);
    const start=part.start+part.offset;
    appendTranscript(part,[{text,start,end:start+cut}],cut);
    clips.frame=end;
  }finally{clearTimeout(timer);}
}
function appendTranscript(part,rows,count){
  const recognized=rows.filter(r=>r.text).map(r=>({...r,text:applyDict(r.text)}));
  if(job.meeting||part.clips)part.rows.push(...recognized);
  const text=recognized.map(r=>r.text).join('\n');
  part.text=part.clips?join(part.text,text):[part.text,text].filter(Boolean).join('\n');
  part.offset+=count;
  saveNote();paintText();
}
function select(next) {
  if(lab||job||tidying||next===timing)return;
  notice='';timing=next;
  try{localStorage.setItem(HOME+'timing',timing);}catch{}
  render();
}
$('instantMode').onclick=()=>select('instant');
$('recordMode').onclick=()=>select('record');

function prepare(id,progress) {
  diagnostics.clear();
  notice='';
  const people=lab?'1':selectedPeople();
  const meeting=meetingFor(people,current);
  noteView='body';analysisNotice='';
  job={people,meeting,blocks:[],samples:0,id:current&&!current.legacy?current.id:newId(),startedAt:Date.now(),previous:current,seconds:current?.seconds||0,
    provider:id,phase:'starting',progress,parts:[],reconnects:0};
  keepScreen();
  render();
}
async function start() {
  if(lab?.hasAudio())return;
  const id=provider(timing);
  if(!readyForCapture(id))return;
  const token=++attempt;
  prepare(id,uiText('マイクを準備中…'));
  try {
    await connectMicrophone(token,capture,()=>{
      diagnostics.event('マイク中断');
      notice=uiText('マイクの入力が中断されました。');
      stop();
    },!!lab);
    if(token!==attempt)return;
    if(missingKeys(id).length){
      ++attempt;cleanupAudio();releaseScreen();job=null;render();return;
    }
    job.phase='recording';
    diagnostics.begin(id);
    updateMeter();
    addPart(id);
    const start=performance.now();
    function tick() {
      if(lab&&performance.now()-start>=600000){stop();return;}
      job.seconds=(job.previous?.seconds||0)+Math.floor((performance.now()-start)/1000);
      $('elapsed').textContent=clock(job.seconds);
      diagnostics.refresh();
    }
    tick();job.timer=setInterval(tick,250);
    render();$('take').scrollTop=$('take').scrollHeight;
  } catch(e) {
    if(token!==attempt)return;
    ++attempt;cleanupAudio();releaseScreen();job=null;
    notice=e.name==='NotAllowedError'?uiText('マイクの使用を許可してください。'):uiText('録音を開始できません。マイクとブラウザの設定を確認してください。');
    render();
  }
}
async function stop() {
  if(!job||!['starting','recording'].includes(job.phase))return;
  diagnostics.stop();
  ++attempt;clearInterval(job.timer);
  job.phase='finishing';job.progress=uiText('文字を確定中…');
  if(!job.meeting)job.blocks=[];
  cleanupAudio();render();
  await Promise.all(job.parts.map(p=>p.end?.()));
  diagnostics.finish();
  if(notice===uiText('文字起こしを一時中断。録音は継続し、停止後に再試行します。'))notice='';
  if(lab){
    releaseScreen();job=null;
    lab.finish();render();return;
  }
  await processRecording();
}
// Each completed slice advances the retry cursor only after a successful response.
function audioBlob(p) {
  if(!p.audio){p.audio=new Blob(p.buffers);p.buffers=[];}
  return p.audio;
}
async function processRecording() {
  job.phase='processing';job.progress=uiText('文字起こし中…');
  keepScreen();render();
  try {
    // With no preview yet, one diarization pass can transcribe the whole take.
    // Otherwise finish the tail before matching speakers to the displayed text.
    if(job.meeting&&job.samples&&job.parts.every(p=>p.id==='google'&&!p.text)){
      await complete(true);return;
    }
    for(const p of job.parts) {
      if(p.id==='live')continue;
      const audio=audioBlob(p), total=audio.size/2;
      while(p.offset<total) {
        job.provider=p.id;
        job.progress=uiText('文字起こし中　')+clock(Math.floor(p.offset/RATE))+' / '+clock(Math.ceil(total/RATE));
        render();
        const block=new Int16Array(await audio.slice(p.offset*2,(p.offset+RATE*60)*2).arrayBuffer());
        const end=p.offset+block.length<total ? RATE*48+MeetingAI.whisperCut(block.subarray(RATE*48)) : block.length;
        const pcm=block.subarray(0,end), key=keyFor(p.id);
        if(!key)throw Error('key');
        const ctrl=new AbortController(), signal=ctrl.signal;
        const timer=setTimeout(()=>ctrl.abort(),90000);
        try {
          const start=p.start+p.offset;
          const rows=p.id==='groq'?await MeetingAI.transcribeGroq({pcm,start,key,signal}):
            [{text:await MeetingAI.compareClip(pcm,key,signal,p.clips),start,end:start+pcm.length}];
          appendTranscript(p,rows,end);
        } finally {clearTimeout(timer);}
      }
    }
    const recordings=job.parts.filter(p=>p.id!=='live' && p.audio?.size);
    if(recordings.length && recordings.every(p=>!p.text)){
      for(const p of recordings)p.offset=0;
      job.phase='retry';releaseScreen();
      notice=uiText('録音から文字を認識できませんでした。音声を保存できます。');
      render();return;
    }
    await complete(true);
  } catch(err) {
    if(!job)throw err;
    job.phase='retry';releaseScreen();
    const limit=err.status===429||err.message?.includes('(429)');
    notice=(limit?uiText('利用上限に達しました。'):uiText('文字起こしに失敗しました。'))+uiText('この画面で未処理の区間から再試行できます。');
    render();
  }
}
async function complete(success=false) {
  const separate=success&&job.meeting&&job.samples;
  if(separate){
    job.progress=uiText('話者分離を準備中…');render();
    undoText=null;discardUndoAudio();
    await storeTake();
  }else{
    if(!content()||content()===job.previous?.text)notice ||= uiText('文字を認識できませんでした。');
    saveNote();
  }
  releaseScreen();job=null;render();
  if(separate)await analyseSpeakers();
}
const recovery=document.createElement('div');
recovery.id='recovery';recovery.className='tools';
$('live').before(recovery);
button(recovery,'',uiText('音声を保存'),async()=>{
  const blocks=job.parts.filter(p=>p.id!=='live').map(audioBlob);
  const pcm=new Int16Array(await new Blob(blocks).arrayBuffer());
  await shareFile(new File([MeetingAI.wavBlob(pcm)],'録音_'+stamp(true)+'.wav',{type:'audio/wav'}));
});
button(recovery,'remove',uiText('中止'),()=>{
  if(!confirm(uiText('再試行を中止し、未処理の音声を破棄しますか？')))return;
  notice=uiText('文字起こしを中止しました。');complete();
});
$('live').onclick=()=>{
  if(!job)start();
  else if(job.phase==='recording')stop();
  else if(job.phase==='retry'&&ensureKey(job.provider)){notice='';processRecording();}
};
window.addEventListener('beforeunload',e=>{
  if(job||storageWarning){e.preventDefault();e.returnValue='';}
});
window.addEventListener('pagehide',()=>{if(job?.phase==='recording')stop();});

$('fileMode').onclick=()=>{
  if(job||current||timing!=='record'||!readyForCapture(provider(timing)))return;
  $('audioFile').value='';$('audioFile').click();
};
$('audioFile').onchange=()=>{
  const file=$('audioFile').files?.[0];
  if(!file||job||current||timing!=='record')return;
  const id=provider(timing);
  if(!readyForCapture(id))return;
  openSheet(uiText('音声を読み込む'));
  info(file.name);
  const destination=service[id]+(selectedPeople()!=='1'&&id==='groq'?uiText(' と Google（話者分離）'):'');
  info(uiIsEnglish()?`Audio will be sent to ${destination}.`:destination+' に音声を送信します。');
  const tools=document.createElement('div');tools.className='tools';inside.append(tools);
  button(tools,'',icon('file')+uiText('文字起こしを開始'),async()=>{
    sheet.close();
    if(job||current||timing!=='record'||id!==provider(timing)||!readyForCapture(id))return;
    prepare(id,uiText('音声を読み込み中…'));
    try {
      const decoder=new OfflineAudioContext(1,1,RATE);
      const decoded=await decoder.decodeAudioData(await file.arrayBuffer());
      if(!decoded.length||decoded.sampleRate!==RATE)throw Error();
      const part=addPart(id);
      const channels=Array.from({length:decoded.numberOfChannels},(_,i)=>decoded.getChannelData(i));
      for(let i=0;i<decoded.length;i+=RATE*60) {
        const block=new Int16Array(Math.min(RATE*60,decoded.length-i));
        for(let j=0;j<block.length;j++) {
          let value=0;
          for(const channel of channels)value+=channel[i+j];
          block[j]=Math.max(-32768,Math.min(32767,Math.round(value*32768/channels.length)));
        }
        trackBlock(part,block.buffer);
        part.buffers.push(block.buffer);
      }
      job.seconds=Math.round(decoded.duration);
    } catch {
      notice=uiText('音声を読み込めません。ファイル形式と空きメモリを確認してください。');
      releaseScreen();job=null;render();return;
    }
    processRecording();
  });
};
render();
// Reuse the original drawer and note rows. Old meeting content stays in IndexedDB.
(()=>{
  const panel=$('panel'),rate=RATE;
    const el = (kind, text, cls) => {
    const node = document.createElement(kind);
    if (text != null) node.textContent = text;
    if (cls) node.className = cls;
    return node;
  };
  function run(action) {
    return async (event) => {
      try {
        await action(event);
      } catch (error) {
        if (error.name !== 'AbortError')
          setStatus(uiText('操作に失敗しました。空き容量や通信状態を確認してください。'), true);
      }
    };
  }
  function button(text, fn, cls) {
    const b = el('button', text, cls);
    b.onclick = run(fn);
    return b;
  }
  const paths = {
    close: 'M6 6l12 12M6 18 18 6',
    back: 'M15 5l-7 7 7 7',
    person: 'M16 7a4 4 0 1 1-8 0 4 4 0 0 1 8 0ZM4 21a8 7 0 0 1 16 0',
    change: 'M13 7a4 4 0 1 1-8 0 4 4 0 0 1 8 0ZM2 21a7 7 0 0 1 10-6M14 11h8l-3-3M22 17h-8l3 3',
    edit: 'M4 16 16 4a2.83 2.83 0 0 1 4 4L8 20l-5 1 1-5ZM14 6l4 4',
    merge: 'M5 21v-3c0-5 7-5 7-10V3m7 18v-3c0-3-3-4-5-6M7 8l5-5 5 5',
    text: 'M4 5h16M4 10h12M4 15h16M4 20h9',
    split: 'M3 4h18M3 8h10M3 16h10M3 20h18M17 9l3 3-3 3',
    waveform: 'M3 10v4m4-8v12m5-15v18m5-15v12m4-8v4',
    waves: 'M10 9a4 4 0 0 0 0 6m4-6a4 4 0 0 1 0 6M7 6a8 8 0 0 0 0 12M17 6a8 8 0 0 1 0 12M4 3a12 12 0 0 0 0 18M20 3a12 12 0 0 1 0 18',
    flag: 'M5 21V4c5-4 9 4 15 0v11c-6 4-10-4-15 0',
    check: 'M4 12l5 5L20 6',
    plus: 'M12 4v16M4 12h16',
    hide: 'M3 3l18 18M9 5c6-2 11 3 13 7l-2 3M6 7l-4 5c3 5 8 9 15 6M10 10a3 3 0 0 0 4 4',
    trash: 'M3 6h18M9 6V3h6v3M5 6l1 15h12l1-15M10 10v7m4-7v7',
    share: 'M12 15V2m-4 4 4-4 4 4M7 10H4v11h16V10h-3',
    save: 'M12 2v13m-5-5 5 5 5-5M4 16v5h16v-5',
    play: 'M6 4l13 8-13 8Z',
    stop: 'M5 5h14v14H5z',
    mic: 'M9 5a3 3 0 0 1 6 0v6a3 3 0 0 1-6 0zM5 10a7 7 0 0 0 14 0M12 17v5',
    more: 'M5 12h.1M12 12h.1M19 12h.1',
  };
  function icon(key) {
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    const path = document.createElementNS(svg.namespaceURI, 'path');
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('aria-hidden', 'true');
    path.setAttribute('d', paths[key]);
    if (key === 'more') path.setAttribute('stroke-width', '4');
    svg.append(path);
    return svg;
  }
  function withIcon(b, key) {
    b.prepend(icon(key));
    return b;
  }
  let origin, swipe;
  function modal(title, drawer = false, back) {
    if (!panel.open) origin = document.activeElement;
    const head = el('div', null, 'panelHead');
    const h = el('h2', title);
    h.id = 'panelTitle';
    if (back) {
      const previous = withIcon(button('', back), 'back');
      previous.setAttribute('aria-label', uiText('戻る'));
      head.append(previous);
    }
    const close = withIcon(
      button('', () => panel.close(), 'panelClose'),
      'close',
    );
    close.setAttribute('aria-label', uiText('閉じる'));
    head.append(h, close);
    panel.className = drawer ? 'drawer' : '';
    panel.replaceChildren(head);
    panel.scrollTop = 0;
    if (!panel.open) panel.showModal();
    h.tabIndex = -1;
    h.focus({ preventScroll: true });
  }
  function option(text, fn, cls) {
    const b = button(
      text,
      async (e) => {

        panel.close();
        await fn(e);
      },
      cls,
    );
    panel.append(b);
    return b;
  }
  function menuItem(key, text, fn, cls = '') {
    return withIcon(option(text, fn, 'menuItem ' + cls), key);
  }
  panel.addEventListener('close', () => {
    if (panel.open) return;

    panel.replaceChildren();
    if (origin?.isConnected && document.activeElement === document.body)
      origin.focus({ preventScroll: true });
  });
  panel.onclick = (e) => {
    const r = panel.getBoundingClientRect();
    if (
      e.target === panel &&
      (e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom)
    )
      panel.close();
  };
  panel.ontouchstart = (e) => (swipe = e.touches[0].clientX);
  panel.ontouchend = (e) => {
    if (panel.classList.contains('drawer') && swipe - e.changedTouches[0].clientX > 70) panel.close();
  };
  function ask(title, value, apply, area = false) {
    modal(title);
    const f = el(area ? 'textarea' : 'input');
    f.setAttribute('aria-label', title);
    f.value = value;
    if (area) f.rows = 4;
    else f.maxLength = 64;
    panel.append(
      f,
      button(
        uiText('保存'),
        async () => {
          const v = f.value.trim();
          if (!v || (await apply(v)) === false) {
            f.setCustomValidity(uiText('別の名前または本文を入力してください'));
            f.reportValidity();
            return;
          }
          if (f.isConnected) panel.close();
        },
        'primary',
      ),
    );
    f.oninput = () => f.setCustomValidity('');
    f.select();
    f.focus();
  }
  function noteDate(timestamp) {
    const d = new Date(timestamp),
      today = new Date();
    if (d.toDateString() === today.toDateString()) return uiText('今日');
    today.setDate(today.getDate() - 1);
    if (d.toDateString() === today.toDateString()) return uiText('昨日');
    return d.toLocaleDateString(uiIsEnglish()?'en-US':'ja-JP', { year: 'numeric', month: 'long', day: 'numeric' });
  }
  function noteInfo(note) {
    if(note.draft)return uiText('編集すると新しいノートに保存');
    const parts = [
      new Date(note.createdAt).toLocaleTimeString(uiIsEnglish()?'en-US':'ja-JP', {
        hour: '2-digit',
        minute: '2-digit',
        hour12: false,
      }),
    ];
    const seconds = Math.floor(note.samples / rate);
    if (note.samples)
      parts.push(seconds >= 60 ? Math.floor(seconds / 60) + uiText('分') : Math.max(1, seconds) + uiText('秒'));
    if (note.kind !== 'solo') parts.push(note.speakerCount ? speakerCount(note.speakerCount) : uiText('会議'));
    if (note.status !== 'finished') parts.push(uiText('未終了'));
    return parts.join('　');
  }
  function noteRow(note) {
    const row = el('div', null, 'noteRow');
    const face = el('div', null, 'noteFace');
    const open = button(
      '',
      async () => {
        if (row.classList.contains('revealed')) {
          reveal(false);
          return;
        }
        panel.close();
        await openNote(note);
      },
      'noteOpen',
    );
    open.append(el('span', note.title), el('small', noteInfo(note)));
    if (note.id === current?.id) open.setAttribute('aria-current', 'true');
    const more = button('•••', () => editNote(note), 'noteOptions');
    more.setAttribute('aria-label', note.title + uiText(' の操作'));
    const remove = withIcon(button('', () => deleteNote(note), 'noteDelete'), 'trash');
    remove.setAttribute('aria-label', uiText('削除'));
    remove.inert = true;
    face.append(open, more);
    row.append(remove, face);
    function reveal(on) {
      for (const other of panel.querySelectorAll('.noteRow.revealed')) {
        other.classList.remove('revealed');
        other.firstChild.inert = true;
      }
      row.classList.toggle('revealed', on);
      remove.inert = !on;
    }
    let point;
    row.ontouchstart = (e) => {
      point = e.touches[0];
    };
    row.ontouchend = (e) => {
      e.stopPropagation();
      if (!point) return;
      const p = e.changedTouches[0],
        dx = p.clientX - point.clientX;
      if (Math.abs(dx) > 45 && Math.abs(dx) > Math.abs(p.clientY - point.clientY) * 1.4) {
        if (e.cancelable) e.preventDefault();
        reveal(dx < 0);
      }
    };
    return row;
  }

  paths.document='M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8Zm0 0v5a1 1 0 0 0 1 1h5M8 12h8m-8 4h5';
  const titleFrom=text=>Array.from(text.trim().split(/\r?\n/)[0]).slice(0,32).join('')||uiText('無題');
  // The previous release stored just one draft, without a timestamp.
  const oldDraft=()=>localStorage.getItem(TEXT_STORE) ??
    (localStorage.getItem('s2t_preview_text') || localStorage.getItem('s2t_text') || '');
  async function showNotes(){
    if(job||tidying)return;
    modal(uiText('ノート'),true);
    option(uiText('＋ 新規ノート'),()=>$('newNote').click(),'newNote');
    const marker=panel.firstChild;
    const notes=readNotes().map(n=>({...n,createdAt:n.date,kind:n.meeting?'meeting':'solo',status:'finished',speakerCount:n.meeting?new Set(n.meeting.turns.map(t=>t.speaker).filter(Boolean)).size:0,
      title:n.title||titleFrom(n.text),samples:n.seconds*rate}));
    try {
      const older=await MeetingStore.notes();
      notes.push(...older.map(n=>({...n,legacy:true})));
    } catch {
      if(panel.firstChild===marker)panel.append(el('p',uiText('以前のノートを読み込めませんでした。')));
    }
    if(!panel.open||panel.firstChild!==marker)return;
    let previous;
    for(const note of notes.sort((a,b)=>b.createdAt-a.createdAt)){
      const day=noteDate(note.createdAt);
      if(day!==previous)panel.append(el('h3',day,'noteDate'));
      previous=day;
      panel.append(noteRow(note));
    }
    if(oldDraft().trim()){
      panel.append(el('h3',uiText('旧版'),'noteDate'));
      panel.append(noteRow({id:TEXT_STORE,draft:true,legacy:true,kind:'solo',
        title:localStorage.getItem(HOME+'draftTitle')||uiText('旧版の下書き')}));
    }else if(!notes.length)panel.append(el('p',uiText('ノートはまだありません。')));
    panel.scrollTop=0;
  }
  async function openNote(note){
    if(!leaveNote())return;
    let opened;
    if(note.draft){
      const text=oldDraft();
      if(!text)return;
      opened={id:TEXT_STORE,legacy:true,text,seconds:0,date:Date.now()};
    }else if(note.legacy){
      const data=await MeetingStore.get(note.id);
      if(!data||job||tidying)return;
      const text=data.kind==='solo'?data.text:(data.turns||[]).filter(t=>!t.deleted).map(t=>{
        const who=data.names?.[t.speaker]||t.speaker||'話者不明';
        return [t.start==null?'':clock(Math.floor(t.start/rate)),who,t.review?'要確認':''].filter(Boolean).join('　')+'\n'+t.text;
      }).join('\n\n');
      if(!text){setStatus(uiText('このノートにはまだ本文がありません。'));return;}
      opened={id:note.id,legacy:true,text,seconds:Math.floor(note.samples/rate),title:note.title,date:note.createdAt};
    }else opened=JSON.parse(localStorage.getItem(note.id));
    if(!opened){setStatus(uiText('このノートは削除されました。'));return;}
    resetView();current=opened;undoText=null;notice='';render();$('editor').scrollTop=0;
  }
  async function changeNote(note,title){
    const update=async()=>{
      if(note.draft){
        if(title)localStorage.setItem(HOME+'draftTitle',title);
        else{
          localStorage.setItem(TEXT_STORE,'');
          localStorage.removeItem(HOME+'draftTitle');
        }
      }else if(note.legacy){
        const record=await MeetingStore.get(note.id);
        if(!record)return;
        if(title)await MeetingStore.save({...record,title,renamed:true});
        else await MeetingStore.remove(note.id);
      }else{
        const stored=JSON.parse(localStorage.getItem(note.id));
        if(!stored)return;
        if(title)localStorage.setItem(note.id,JSON.stringify({...stored,title}));
        else {
          if(current?.id===note.id)resetView();
          localStorage.removeItem(note.id);
          for(const take of stored.meeting?.pending||[])removeTake(take);
        }
      }
      if(current?.id===note.id){
        if(title)current.title=title;
        else{current=null;notice='';undoText=null;storageWarning='';}
        render();
      }
    };
    if(note.legacy && note.kind!=='solo'){
      if(!navigator.locks){setStatus(uiText('この端末では旧会議の変更ができません。'));return;}
      await navigator.locks.request('s2t-'+note.id,{ifAvailable:true},async lock=>{
        if(lock)await update();
        else setStatus(uiText('別のタブで開いている会議です。'));
      });
    }else await update();
    await showNotes();
  }
  function editNote(note){
    modal(uiText('ノートの操作'),false,showNotes);
    panel.append(el('p',note.title));
    menuItem('edit',uiText('名前を変更'),()=>ask(uiText('ノート名'),note.title,title=>changeNote(note,title)));
    panel.append(withIcon(button(uiText('削除'),()=>deleteNote(note),'menuItem danger'),'trash'));
  }
  function deleteNote(note){
    // Keep the destructive action separate from the swipe and menu triggers.
    if(!panel.open)origin=document.activeElement;
    const meeting=note.kind!=='solo';
    const target=el('div',null,'deleteTarget');
    const badge=el('span',null,'noteBadge');
    badge.append(icon(meeting?'waveform':'document'));
    const summary=el('div');
    const title=el('h2',note.title||uiText('無題'));
    title.id='panelTitle';
    title.setAttribute('aria-label',uiText('ノートを削除しますか？ ')+title.textContent);
    const date=new Date(note.createdAt).toLocaleDateString(uiIsEnglish()?'en-US':'ja-JP');
    summary.append(title,el('small',note.draft?uiText('旧版の下書き'):date+'　'+noteInfo(note)));
    target.append(badge,summary);

    const actions=el('div',null,'deleteActions');
    const cancel=withIcon(button('',showNotes,'cancelDelete'),'close');
    cancel.setAttribute('aria-label',uiText('キャンセル'));
    cancel.title=uiText('キャンセル');
    const remove=withIcon(button('',async()=>{
      remove.disabled=true;
      panel.close();
      await changeNote(note,null);
    },'danger'),'trash');
    remove.setAttribute('aria-label',uiText('削除する'));
    remove.title=uiText('削除する');
    const detail=el('span',uiIsEnglish()?'This permanently deletes the '+(meeting?'audio, transcript and minutes.':'text.'):(note.legacy?'旧版の':'')+(meeting?'音声・発言録・議事録':'本文')+'を削除します。元に戻せません。');
    detail.id='deleteDetail';
    detail.hidden=true;
    remove.setAttribute('aria-describedby',detail.id);
    actions.append(cancel,remove);
    panel.className='deleteConfirm';
    panel.replaceChildren(target,actions,detail);
    panel.scrollTop=0;
    if(!panel.open)panel.showModal();
    cancel.focus({preventScroll:true});
  }
  $('all').onclick=run(showNotes);
})();
// A scroll, selection or long press in the transcript should not toggle recording.
const area=$('take');
let gesture;
area.onpointerdown=e=>{gesture={x:e.clientX,y:e.clientY,at:performance.now(),moved:false}};
area.onpointermove=e=>{
  if(gesture && Math.hypot(e.clientX-gesture.x,e.clientY-gesture.y)>9)gesture.moved=true;
};
area.onpointercancel=()=>{if(gesture)gesture.moved=true};
area.onclick=e=>{
  if(area.hidden || area.getAttribute("aria-disabled")==="true" || (current && !job))return;
  const g=gesture;gesture=null;
  if(e.detail && g && (g.moved||performance.now()-g.at>500))return;
  if(!window.getSelection().isCollapsed)return;
  $('live').click();
};
area.onkeydown=e=>{if(area.hidden || area.getAttribute("aria-disabled")==="true")return;if(e.key==='Enter'||e.key===' '){e.preventDefault();if(!e.repeat)$('live').click()}};

for(const button of $('languages').children)button.onclick=()=>{
  if(button.lang===uiLanguage)return;
  const relabel=message=>{
    if(button.lang==='en')return uiEnglish[message]??message;
    return Object.keys(uiEnglish).find(key=>uiEnglish[key]===message)??message;
  };
  if(notice)notice=relabel(notice);
  if(analysisNotice)analysisNotice=relabel(analysisNotice);
  if(storageWarning)storageWarning=relabel(storageWarning);
  applyDisplayLanguage(button.lang);
  els.setupErr.textContent=els.setupMsg.textContent='';
  try{localStorage.setItem(uiKey,uiLanguage);}
  catch{els.setupErr.textContent=uiText('表示言語の設定を保存できませんでした。');}
  $('setupTitle').textContent=uiText('設定');
  updateOverview();
  showDictCount();
  fillModelSelects(selectedModels());
  clearTimeout(copiedTimer);
  $('copyNow').innerHTML=icon('copy')+uiText('コピー');
  recovery.children[0].textContent=uiText('音声を保存');
  recovery.children[1].textContent=uiText('中止');
  render();
};
