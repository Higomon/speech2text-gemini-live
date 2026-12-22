'use strict';
// The live transport stays in app.js. Its connections can change within one recording.
window.Conference = (() => {
  const store = window.MeetingStore,
    panel = $('panel'),
    paper = $('paper');
  const uid = () => crypto.randomUUID(),
    rate = 16000;
  const clock = (samples) => {
    const s = Math.floor(samples / rate);
    return [Math.floor(s / 3600), Math.floor(s / 60) % 60, s % 60]
      .slice(s >= 3600 ? 0 : 1)
      .map((x) => String(x).padStart(2, '0'))
      .join(':');
  };
  let m = null,
    multi = false,
    expected = 0,
    busy = false,
    tab = false,
    follow = true;
  let lock,
    abort = new AbortController(),
    audio,
    job,
    generating,
    disconnected = false;
  let retryAudio = [],
    buffer = [],
    buffered = 0,
    pending = Promise.resolve(),
    queued = 0,
    saved = 0;
  let session, edits;
  const visible = () => m.turns.filter((t) => !t.deleted);
  const finished = () => m?.status === 'finished';
  // 別タブで設定が変わっても、録音開始時は画面に表示した送信先を使う。
  let homeGroq = false;
  const usesGroq = () => m ? m.engine === 'groq' : multi && homeGroq;
  const hasAudio = t => !m.audioDeleted && t.start != null && t.start >= (m.audioStart || 0);
  const name = (id) => m.names[id] || (usesGroq() && !m.speakerAnalysis ? '話者を指定' : finished() ? '話者不明' : '判定中');
  const voices = () => [
    ...new Set(
      visible()
        .map((t) => t.speaker)
        .filter(Boolean),
    ),
  ];
  const say = (text) => {
    $('notice').textContent = text;
  };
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
          setStatus('操作に失敗しました。空き容量や通信状態を確認してください。', true);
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
      previous.setAttribute('aria-label', '戻る');
      head.append(previous);
    }
    const close = withIcon(
      button('', () => panel.close(), 'panelClose'),
      'close',
    );
    close.setAttribute('aria-label', '閉じる');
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
        stopPlayback();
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
    stopPlayback();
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
        '保存',
        async () => {
          const v = f.value.trim();
          if (!v || (await apply(v)) === false) {
            f.setCustomValidity('別の名前または本文を入力してください');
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
  function confirmAction(title, desc, action, label = '削除する') {
    modal(title);
    panel.append(el('p', desc));
    option(label, action, 'danger');
  }
  // 比較版は60秒まで全区間を比較。通常の診断用の試聴は10秒。
  const testFiles = compareModels && params.get('notes') === 'file';
  const testLevel = testFiles && params.get('level') === '1';
  const modelTest = testLevel && params.get('probe') === 'models';
  const traceLive = testLevel && params.get('probe') === 'trace';
  const testLive = traceLive || (testLevel && params.get('probe') === 'live');
  const liveTitle = traceLive ? 'Liveの認識履歴' : 'Liveの発話検出を比較';
  let previewFrames = [];
  let liveClip = null;
  let pair = null;
  function discardPreview() {
    liveClip = null;
    if (!previewFrames.length) return;
    previewFrames = [];
    $('debugListen').hidden = true;
    $('debugCompare').hidden = true;
  }
  function release(keepPreview = false) {
    if (!keepPreview) discardPreview();
    if (m && multi) pickup = defaultPickup;
    abort.abort();
    abort = new AbortController();
    job = generating = null;
    lock?.();
    lock = null;
    retryAudio = [];
    stopPlayback();
    clearTimeout(edits);
    $('turns').replaceChildren();
    $('summary').replaceChildren();
    $('notice').textContent = $('job').textContent = $('interim').textContent = '';
    $('titleBtn').textContent = '';
    $('controls').replaceChildren();
    $('controls').dataset.stage = '';
    m = null;
    tab = false;
    follow = true;
    disconnected = false;
  }
  async function acquire(id) {
    if (!navigator.locks) throw Error('Web Locks unavailable');
    return new Promise((resolve, reject) => {
      navigator.locks
        .request('s2t-trial54-' + id, { ifAvailable: true }, (token) => {
          if (!token) {
            resolve(false);
            return;
          }
          return new Promise((done) => {
            lock = done;
            resolve(true);
          });
        })
        .catch(reject);
    });
  }
  async function home(isMulti, count = 0) {
    if (busy || state !== 'idle' || (m && !finished())) return;
    if (m && !(await persist())) return;
    if (editing) finishEditing();
    if (!multi && !(await saveSolo(els.editor.value))) return;
    release();
    multi = isMulti;
    expected = count;
    setStatus('');
    render();
    $('people').focus();
  }
  function chooser() {
    modal('話す人数');
    panel.append(el('p', '発言する人だけを数えます。迷ったら「自動」のままで大丈夫です。'));
    for (let i = 0; i <= 8; i++)
      option((i ? i + '人' : '自動') + ((multi ? expected : 1) === i ? '　✓' : ''), () => home(i !== 1, i));
  }
  $('people').onclick = chooser;
  function recordingSettings(groq) {
    if (groq) {
      const config = groqSettings();
      if (config) return {engine:'groq', groqThrough:0, speakerAnalysis:config.speakers};
    } else if (getKey()) return {};
    openSetup();
    showPage(groq ? 'groq' : 'key');
    return null;
  }
  $('chooseEngine').onclick = () => {
    if (busy || state !== 'idle' || m || !multi) return;
    modal('文字起こしを選択');
    const selected = usesGroq() ? 'groq' : 'gemini';
    for (const [key, label, symbol, detail] of [
      ['gemini', 'Gemini Live', 'waveform', 'リアルタイムで表示'],
      ['groq', 'Groq', 'text', 'Whisper Large V3 · 約10〜12秒ごと'],
    ]) {
      const groq = key === 'groq';
      const b = menuItem(symbol, '', () => {
        try {
          localStorage.setItem(MEETING_ENGINE, key);
        } catch {
          setStatus('文字起こしの選択を保存できませんでした。', true);
          return;
        }
        render();
        recordingSettings(groq);
      }, 'pickupOption');
      const text = el('span', label);
      text.append(el('small', (groq ? groqSettings() : getKey()) ? detail : 'API キーを設定'));
      b.append(text);
      b.setAttribute('aria-pressed', String(selected === key));
      if (selected === key) b.append(icon('check'));
    }
  };
  const defaultPickup = audioDebug && params.get('pickup') === 'wide' ? 'wide' : 'auto';
  let pickup = defaultPickup;
  const allowFilters = !micTest && !deviceMic && !compareNoise;
  const filters = {hum:'auto', lowCut:false};
  const noiseKey = 's2t_trial54_preview_noise_filters';
  try {
    const saved = JSON.parse(localStorage.getItem(noiseKey));
    if (['auto','50','60','off'].includes(saved?.hum)) {
      filters.hum = saved.hum;
      filters.lowCut = saved.lowCut === true;
    }
  } catch {}
  function showFilters() {
    const raw = roomMic && pickup === 'raw';
    const b = $('noiseFilter');
    b.hidden = !allowFilters;
    b.disabled = raw || state === 'finishing';
    const label = {auto:'自動', '50':'50Hz', '60':'60Hz', off:'オフ'}[filters.hum];
    b.textContent = raw ? 'ノイズ オフ' : filters.hum === 'off' && filters.lowCut ? '低音 120Hz' : 'ノイズ ' + label;
    b.setAttribute('aria-label', raw ? '原音のためノイズ除去オフ' :
      'ノイズ除去 ' + label + (filters.lowCut ? '、低音カット120Hz' : ''));
  }
  function applyFilters() {
    node?.port.postMessage({filters:{...filters}});
    showFilters();
    try { localStorage.setItem(noiseKey, JSON.stringify(filters)); }
    catch { setStatus('ノイズ設定をこの端末に保存できませんでした。', true); }
  }
  $('noiseFilter').onclick = () => {
    modal('ノイズ除去');
    for (const [key, label, detail] of [
      ['auto', '自動', '続くハム音や機械音を検出'],
      ['50', '50 Hz', '50・100・150 Hz などを抑える'],
      ['60', '60 Hz', '60・120・180 Hz などを抑える'],
      ['off', 'オフ', 'ハム音をそのまま残す'],
    ]) {
      const b = option('', () => {
        filters.hum = key;
        applyFilters();
      }, 'menuItem pickupOption');
      const text = el('span', label);
      text.append(el('small', detail));
      b.append(text);
      b.setAttribute('aria-pressed', String(filters.hum === key));
      if (filters.hum === key) b.append(icon('check'));
    }
    const cut = button('低音カット 120 Hz', () => {
      filters.lowCut = !filters.lowCut;
      cut.setAttribute('aria-checked', String(filters.lowCut));
      applyFilters();
    }, 'menuItem lowCut');
    cut.setAttribute('role','switch');
    cut.setAttribute('aria-checked', String(filters.lowCut));
    panel.append(cut);
  };
  const pickupOptions = {
    auto: ['自動', 'waveform', '声の大きさに合わせて調整'],
    near: ['近く', 'mic', '小さなテレビ音などを抑える'],
    wide: ['広め', 'waves', '離れた人の小さな声も拾う'],
    raw: ['原音', 'mic', '音量を補正しない'],
  };
  function showPickup() {
    $('pickup').textContent = compareNoise && pickup === 'wide'
      ? '広め＋雑音抑制' : '集音 ' + pickupOptions[pickup][0];
  }
  $('pickup').onclick = () => {
    modal('集音範囲');
    for (const [key, [label, symbol, detail]] of Object.entries(pickupOptions)) {
      const b = menuItem(symbol, '', () => {
        pickup = key;
        node?.port.postMessage(key);
        showPickup();
        showFilters();
      }, 'pickupOption');
      const text = el('span', label);
      text.append(el('small', detail));
      b.append(text);
      b.setAttribute('aria-pressed', String(key === pickup));
      if (key === pickup) b.append(icon('check'));
    }
  };
  const activeKey = 's2t_trial54_active_solo';
  let solo = null,
    soloQueue = Promise.resolve(true);
  const titleFrom = (text) => Array.from(text.trim().split(/\r?\n/)[0]).slice(0, 32).join('');
  const remember = (text = solo?.text || '') => {
    localStorage.setItem(TEXT_STORE, text);
    if (!solo) localStorage.removeItem(activeKey);
    else localStorage.setItem(activeKey, solo.id);
  };
  // 旧版の下書きは最初の一度だけ履歴に取り込む。音声は会議でのみ保存する。
  async function restoreSolo() {
    const id = localStorage.getItem(activeKey);
    if (id) {
      const record = await store.get(id);
      if (record?.kind === 'solo') solo = record;
      else if (localStorage.getItem(activeKey) === id) {
        // A note deleted in another tab must not be recreated from its cached text.
        localStorage.removeItem(activeKey);
        localStorage.setItem(TEXT_STORE, '');
        els.editor.value = '';
        render();
      }
    }
    return true;
  }
  const restored = pairedTest ? Promise.resolve(false) : restoreSolo().catch(() => false);
  function saveSolo(text, recording = null) {
    if (multi || (!recording && (m || state !== 'idle'))) return soloQueue;
    soloQueue = soloQueue
      .then(async () => {
        if (!(await restored)) throw Error('ノートを開けません');
        if (!text.trim()) {
          if (solo) {
            await store.remove(solo.id);
            solo = null;
            remember();
          }
          return true;
        }
        if (solo?.text === text && !recording) return true;
        const data = solo
          ? { ...solo }
          : {
              id: uid(),
              kind: 'solo',
              createdAt: recording?.createdAt ?? Date.now(),
              samples: 0,
              status: 'finished',
              audioDeleted: true,
            };
        if (recording) data.samples += recording.samples;
        data.text = text;
        if (!data.renamed) data.title = titleFrom(text);
        await (solo ? store.save(data) : store.create(data));
        solo = data;
        remember();
        return true;
      })
      .catch(() => {
        setStatus('ノートを保存できませんでした。空き容量を確認してください。', true);
        return false;
      });
    return soloQueue;
  }
  async function finishSolo() {
    await saveSolo(draft(), m);
  }
  function selectSolo(record) {
    discardPreview();
    clearTimeout(saveTimer);
    saveTimer = null;
    solo = record;
    els.editor.value = record?.text || '';
    els.editor.scrollTop = 0;
    remember();

    undoText = null;
    clearLearnNotice();
    resetCopyFeedback();
  }
  async function newNote(record = null) {
    if (busy || state !== 'idle' || (m && !finished())) return;
    busy = true;
    try {
      if (m && !(await persist())) return;
      if (!(await saveSolo(els.editor.value))) return;
      release();
      pickup = defaultPickup;
      multi = false;
      expected = 0;
      selectSolo(record);
      setStatus('');
    } finally {
      busy = false;
      render();
      $('people').focus();
    }
  }

  function noteDate(timestamp) {
    const d = new Date(timestamp),
      today = new Date();
    if (d.toDateString() === today.toDateString()) return '今日';
    today.setDate(today.getDate() - 1);
    if (d.toDateString() === today.toDateString()) return '昨日';
    return d.toLocaleDateString('ja-JP', { year: 'numeric', month: 'long', day: 'numeric' });
  }
  function noteInfo(note) {
    const parts = [
      new Date(note.createdAt).toLocaleTimeString('ja-JP', {
        hour: '2-digit',
        minute: '2-digit',
        hour12: false,
      }),
    ];
    const seconds = Math.floor(note.samples / rate);
    if (note.samples)
      parts.push(seconds >= 60 ? Math.floor(seconds / 60) + '分' : Math.max(1, seconds) + '秒');
    if (note.kind !== 'solo') parts.push(note.speakerCount ? note.speakerCount + '人' : '会議');
    if (note.status !== 'finished') parts.push('未終了');
    return parts.join('　');
  }
  async function withNote(note, fn) {
    if (note.id === m?.id || note.kind === 'solo') return fn();
    await navigator.locks.request('s2t-trial54-' + note.id, { ifAvailable: true }, (token) => {
      if (token) return fn();
      setStatus('別のタブで開いている会議です。', true);
    });
  }
  function editNote(note) {
    modal('ノートの操作');
    panel.append(el('p', note.title));
    option('名前を変更', () =>
      ask('ノート名', note.title, async (title) => {
        await withNote(note, async () => {
          const record = m?.id === note.id ? m : await store.get(note.id);
          if (!record) return;
          record.title = title;
          record.renamed = true;
          await store.save(record);
          if (solo?.id === record.id) solo = record;
          if (m === record) refresh();
        });
        await showNotes();
      }),
    );
    option('削除', () => deleteNote(note), 'danger');
  }
  function deleteNote(note) {
    const detail = note.kind === 'solo' ? '本文を削除します。' : '音声・発言録・議事録も削除します。';
    confirmAction('ノートを削除しますか？', note.title + '\n' + detail + '元に戻せません。', async () => {
      await withNote(note, async () => {
        if (m?.id === note.id) abort.abort();
        await store.remove(note.id);
        if (m?.id === note.id) release();
        if (solo?.id === note.id) selectSolo(null);
        setStatus('');
        render();
      });
      await showNotes();
    });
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
        if (note.kind === 'solo') {
          const record = await store.get(note.id);
          if (record) await newNote(record);
        } else await openMeeting(note.id);
      },
      'noteOpen',
    );
    open.append(el('span', note.title), el('small', noteInfo(note)));
    if (note.id === (multi ? m : solo)?.id) open.setAttribute('aria-current', 'true');
    const more = button('•••', () => editNote(note), 'noteOptions');
    more.setAttribute('aria-label', note.title + ' の操作');
    const remove = button('削除', () => deleteNote(note), 'noteDelete');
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
  async function showNotes() {
    if (busy || state !== 'idle' || (m && !finished())) return;
    modal('ノート', true);
    option('＋ 新規ノート', () => newNote(), 'newNote');
    const marker = panel.firstChild;
    if (!(await saveSolo(els.editor.value))) return;
    await expire();
    const list = await store.notes();
    if (!panel.open || panel.firstChild !== marker) return;
    let previous;
    for (const note of list) {
      const day = noteDate(note.createdAt);
      if (day !== previous) panel.append(el('h3', day, 'noteDate'));
      previous = day;
      panel.append(noteRow(note));
    }
    panel.scrollTop = 0;
  }
  $('library').onclick = run(showNotes);
  async function openMeeting(id) {
    if (busy || state !== 'idle' || m?.id === id) return;
    busy = true;
    try {
      if (m && !(await persist())) return;
      release();
      pickup = defaultPickup;
      if (!(await acquire(id))) {
        setStatus('この会議は別のタブで開いています。', true);
        return;
      }
      const record = await store.get(id);
      if (!record) {
        release();
        return;
      }
      saved = await store.length(id);
      m = record;
      multi = true;
      expected = m.expected;
      if (!finished()) {
        if (m.status !== 'paused' || saved !== m.samples) m.status = 'interrupted';
        if (m.status === 'interrupted')
          m.warning =
            '録音が中断しました。保存済みは ' + clock(saved) + ' までです。末尾に欠落の可能性があります。';
        m.samples = saved;
      }
      setStatus('');
      refresh();
    } finally {
      busy = false;
      if (!m) release();
      render();
    }
  }
  function create(settings) {
    const createdAt = Date.now();
    return {
      id: uid(),
      // 録音ごとに送信先を固定。キーやその後の設定変更はノートへ転記しない。
      ...settings,
      createdAt,
      title: '無題の会議',
      renamed: false,
      expected,
      samples: 0,
      expiresAt: null,
      audioDeleted: false,
      turns: [],
      names: {},
      history: [],
      segments: [],
      version: 0,
      through: 0,
      status: 'new',
      warning: '',
      bad: false,
    };
  }
  async function begin(append = false) {
    if (busy || state !== 'idle' || (finished() && append !== true)) return;
    if (pairedTest && (panel.open || !getKey() || !groqSettings())) {
      if (!panel.open) {
        openSetup();
        showPage(getKey() ? 'groq' : 'key');
      }
      return;
    }
    const settings = recordingSettings(usesGroq());
    if (!settings) return;
    if (retryAudio.length) {
      await retryWrites();
      return;
    }
    stopPlayback();
    discardPreview();
    busy = true;
    try {
      const fresh = !m;
      if (multi && (await store.capacity()) < 4 * 1024 * 1024) {
        setStatus('録音用の空き容量が不足しています。', true);
        return;
      }
      if (finished()) {
        if (!m.audioDeleted && m.expiresAt && m.expiresAt <= Date.now()) await expire();
        if (!(await persist())) return;
        if (!m.audioDeleted && saved !== m.samples) {
          setStatus('音声の保存位置が一致しないため、追記できません。', true);
          return;
        }
        tab = false;
        follow = true;
      }
      if (fresh) {
        const record = create(settings);
        if (multi && !(await acquire(record.id))) throw Error();
        if (multi) {
          try {
            await store.create(record);
          } catch {
            release();
            setStatus('会議を保存できません。空き容量を確認してください。', true);
            return;
          }
        }
        m = record;
        if (!multi && els.editor.value) m.turns.push(turn(els.editor.value, 0, 0));
        saved = 0;
      }

      if (document.hidden) {
        cancel();
        return;
      }
      start();
      if (fresh && !multi && m?.turns.length) refresh();
    } catch {
      cancel();
      setStatus('録音の準備ができませんでした。', true);
    } finally {
      busy = false;
    }
  }
  function cancel() {
    if (multi && m?.status === 'new') store.remove(m.id).catch(() => {});
    if (!m || m.status === 'new') release();
  }
  function ready() {
    const a = m;
    if (pairedTest) pair = {frames:[], sent:0};
    const appending = finished();
    if (appending) {
      if (a.audioDeleted || (a.expiresAt && a.expiresAt <= Date.now())) {
        a.audioStart = saved = a.through = a.samples;
        if (usesGroq()) a.groqThrough = saved;
        a.audioDeleted = false;
      }
      a.expiresAt = null;
      a.bad = false;
      a.version++;
      if (a.minutes) a.stale = true;
    }
    session = uid();
    disconnected = false;
    buffer = [];
    buffered = queued = 0;
    a.status = 'recording';
    a.warning = '';
    a.segments.push({ start: a.samples, at: Date.now(), session });
    pending = Promise.resolve();
    if (multi) pending = persist(appending);
    refresh();
  }
  function persist(reopen = false) {
    if (!m || !multi || m.status === 'new') return Promise.resolve(true);
    const a = m;
    clearTimeout(edits);
    if (a.renamed === false) {
      const first = visible().find((t) => t.text.trim());
      a.title = first ? titleFrom(first.text) : '無題の会議';
      $('titleBtn').textContent = finished() ? a.title : '会議名を編集';
    }
    const saving = (reopen === true ? store.resume(a) : store.save(a)).then(
      () => true,
      () => {
        storageFailure(a);
        return false;
      },
    );
    return saving;
  }
  function storageFailure(a) {
    if (m !== a) return;
    a.warning = '保存に失敗しました。保存済みは ' + clock(saved) + ' までです。空き容量を確認してください。';
    say(a.warning);
    if (state === 'recording') stop(false);
  }
  function pcm(buf, s, before, baseline) {
    if (!m) return;
    if (s && !s.started) {
      s.started = true;
      s.connection = uid();
      s.first = m.samples;
    }
    const data = new Int16Array(buf);
    m.samples += data.length;
    if (pair) {
      pair.frames.push(data);
      if (m.samples >= 600 * rate) queueMicrotask(() => stop(true));
    }
    if (debugReplay && (!multi || compareNoise) && !document.hidden) {
      previewFrames.push({ data, before, baseline });
      if (previewFrames.length > (!multi && compareModels ? 600 : 100)) previewFrames.shift();
    }
    if (!multi) return;
    if (before) m.filteredSamples = (m.filteredSamples || 0) + data.length;
    buffer.push(data);
    buffered += data.length;
    if (buffered >= rate * 2) flush();
  }
  function flush() {
    if (!multi || !buffered || !m) return;
    const a = m,
      start = a.samples - buffered,
      data = new Int16Array(buffered),
      connection = active?.connection || session;
    let offset = 0;
    for (const part of buffer) {
      data.set(part, offset);
      offset += part.length;
    }
    buffer = [];
    buffered = 0;
    queued++;
    pending = pending
      .then(async () => {
        if (a !== m) return;
        if (start !== saved) throw Error('gap');
        saved = await store.append(a.id, start, data, connection);
        if (
          Math.floor(start / (rate * 30)) !== Math.floor(saved / (rate * 30)) &&
          (await store.capacity()) < 4 * 1024 * 1024
        )
          storageFailure(a);
        if (usesGroq() ? saved >= a.groqThrough + rate * 12 : saved >= a.through + rate * 600) analyse();
      })
      .catch(() => {
        if (m === a && start >= saved) retryAudio.push({ start, data, connection });
        storageFailure(a);
      })
      .finally(() => queued--);
    if (queued > 10 && state === 'recording') storageFailure(a);
  }
  function turn(text, start, end) {
    return { id: uid(), text, original: text, start, end, speaker: null, review: false };
  }
  function commit(s, text, uncertain = false, timing = null) {
    if (!m || !text) return;
    let from = s.lastSample ?? s.first ?? 0;
    let end = s.endSample ?? m.samples;
    // 接続ごとにゼロに戻る発話時刻を、この会議の録音位置へ戻す。
    if (timing && s.first != null) {
      const at = (ms) => s.first + Math.round(ms * rate / 1000);
      const start = timing.startMs == null ? from : at(timing.startMs);
      const stop = timing.endMs == null ? end : Math.min(end, at(timing.endMs));
      if (start >= from && start < stop) {
        from = start;
        end = stop;
      }
    }
    if (multi && m.through > from) {
      const duplicate = m.turns.find(
        (v) => v.start != null && v.end > from && v.start < end && v.original === text,
      );
      if (duplicate) {
        s.lastSample = end;
        return;
      }
      uncertain = true;
    }
    let t = !multi && mode === 'SMART' && m.turns.find((row) => row.id === s.turn);
    if (t) {
      if (!t.manual && !t.deleted) {
        t.text = t.original = text;
        t.end = end;
      } else if (text.startsWith(s.lastText)) {
        const next = text.slice(s.lastText.length).trim();
        if (next) m.turns.push(turn(next, from, end));
      } else {
        t.review = true;
        t.alternative = text;
      }
    } else {
      t = turn(text, from, end);
      s.turn = t.id;
      m.turns.push(t);
    }
    s.lastText = text;
    s.lastSample = end;
    if (uncertain) t.review = true;
    if (multi) persist();
    refresh();
  }
  function draft() {
    return multi
      ? els.editor.value
      : m
        ? visible()
            .map((t) => t.text)
            .join('\n')
        : null;
  }
  async function stopped(reason) {
    const a = m;
    if (reason === 'finished' && !a.warning.includes('未保存')) a.warning = '';
    setStatus('');
    if (!multi && reason !== 'paused') {
      if (!pairedTest) await finishSolo();
      release(true);
      return;
    }
    await pending;
    a.status = reason;
    const last = a.segments.at(-1);
    if (last) {
      last.end = a.samples;
      last.until = Date.now();
    }
    if (multi && saved !== a.samples) {
      a.status = 'interrupted';
      a.warning = '録音が中断しました。保存済みは ' + clock(saved) + ' までです。未保存の音声があります。';
    } else if (reason === 'interrupted' && !a.warning)
      a.warning = '録音が中断しました。再開するには「録音再開」を押してください。';
    if (finished()) a.expiresAt = Date.now() + 86400000;
    if (!(await persist())) {
      a.status = 'interrupted';
      a.expiresAt = null;
    }
    disconnected = false;
    refresh();
    if (finished()) analyse();
  }
  async function retryWrites() {
    if (busy || !m) return;
    busy = true;
    try {
      while (retryAudio.length) {
        const { start, data, connection } = retryAudio[0];
        saved = await store.append(m.id, start, data, connection);
        retryAudio.shift();
      }
      m.warning = '保存しました。再開または終了を選べます。';
      await persist();
    } catch {
      storageFailure(m);
    } finally {
      busy = false;
      refresh();
    }
  }
  async function finishPaused() {
    if (busy || state !== 'idle' || !m || finished()) return;
    if (retryAudio.length) {
      await retryWrites();
      return;
    }
    busy = true;
    stopPlayback();
    if (!multi) {
      els.editor.value = draft();
      await finishSolo();
      release();
      saveNow();
      copyWhenReady(Promise.resolve(els.editor.value));
    } else await stopped('finished');
    busy = false;
    render();
  }

  function showEngine() {
    if (!m && multi) {
      const choice = localStorage.getItem(MEETING_ENGINE);
      homeGroq = choice === 'groq' || (choice !== 'gemini' && !!groqSettings());
    }
    const groq = usesGroq();
    const awake = state === 'recording' && wakeLock && !wakeLock.released;
    const label = pairedTest ? 'Gemini Live ＋ Groq' :
      (groq ? 'Groq' : 'Gemini Live') + (awake ? ' · 消灯防止中' : '');
    if ($('engine').textContent !== label) $('engine').textContent = label;
    const picker = $('chooseEngine');
    picker.hidden = !multi || !!m || busy || state !== 'idle' || editing || tidying;
    if (!picker.hidden) picker.setAttribute('aria-label', '文字起こしを選択、現在は' + label);
  }
  function tick() {
    showEngine();
    if (!m) return;
    if (m.expiresAt && m.expiresAt <= Date.now() && !m.audioDeleted) {
      expire().catch(() => {});
    }
    $('duration').textContent = clock(m.samples);
    $('recStatus').textContent =
      state === 'connecting'
        ? '接続中'
        : state === 'finishing'
          ? '保存中…'
          : state === 'recording'
            ? disconnected
              ? '端末に録音中'
              : '録音中'
            : finished()
              ? usesGroq() && !m.speakerAnalysis && !voices().length ? 'Whisper Large V3' : '発言者 ' +
                voices().length +
                '人' +
                (visible().some((t) => !t.speaker) ? ' ・未判定あり' : '')
              : m.status === 'interrupted'
                ? '録音が中断しました'
                : '一時停止中';
    say(
      [m.warning, !wakeWarning.hidden ? '自動ロックを防げません。消灯すると録音が中断します。' : '']
        .filter(Boolean)
        .join(' '),
    );
  }
  function renderSession() {
    const live = !!m && (!finished() || state === 'connecting');
    // 会議の保存音声をそのまま再生。発言が0件でも、認識前の音を確認できる。
    const canListen = audioDebug && state === 'idle' &&
      (multi ? m && saved > 0 && !m.audioDeleted : previewFrames.length > 0);
    const canCompare = compareModels && canListen && (multi ? finished() && saved === m.samples : !!liveClip);
    if (testFiles) $('debugNotes').textContent = '録音ファイルを選ぶ';
    $('debugNotes').hidden = !compareModels || state !== 'idle' || !!m || (!testFiles && !!canListen);
    $('debugCompare').hidden = !canCompare;
    if (canCompare) {
      const tooLong = (multi ? saved : liveClip.samples) > 60 * rate;
      $('debugCompare').textContent = tooLong ? '比較は60秒以内の録音が対象です' : '文字起こしを比較';
      $('debugCompare').disabled = tooLong;
    }
    $('debugListen').hidden = !canListen;
    if (canListen) $('debugListen').textContent = !multi ? '▶ 送信前の音を聞く'
      : saved > 10 * rate ? '▶ 最後の10秒を聞く' : '▶ 録音を聞く';
    if (canListen && previewFrames.length && previewFrames.every(f => f.before))
      $('debugListen').textContent = lowCutHz ? '▶ 低音カットを比較' : '▶ 補正前後を聞く';
    document.body.classList.toggle('multi', multi);
    document.body.classList.toggle('inSession', !!m);
    document.body.classList.toggle('recordSession', live);
    const locked = busy || state !== 'idle' || live;
    const room = roomMic;
    $('inputChoices').hidden = (!!m && !live) || editing || tidying;
    $('people').textContent = multi ? (room ? '人数 ' : '複数人 ・ ') + (expected ? expected + '人' : '自動') : '1人';
    $('pickup').hidden = !room;
    $('pickup').disabled = state === 'finishing';
    if (room) showPickup();
    showFilters();
    $('library').hidden = pairedTest || editing || tidying;
    for (const id of ['people', 'library', 'openSetup']) $(id).disabled = locked;
    $('meeting').hidden = !m;
    if (!m) {
      showEngine();
      $('controls').dataset.stage = '';
      $('latest').hidden = true;
      if ($('meter').parentNode !== els.micBtn) els.micBtn.prepend($('meter'));
      return false;
    }
    $('openSetup').hidden = false;
    els.pad.classList.remove('tappable', 'editing');
    els.micBtn.hidden = true;
    $('recStatus').parentElement.classList.toggle('meta', live);
    if ($('meter').parentNode !== $('audioLevel')) $('audioLevel').append($('meter'));
    $('meter').hidden = state !== 'recording';
    $('interim').textContent = interimText() ? '認識中　' + interimText() : '';
    $('sessionInfo').hidden = !multi || (live && state !== 'idle' && !m.history.length);
    $('titleBtn').textContent = live && !m.renamed ? '会議名を編集' : m.title;
    $('revert').hidden = !m.history.length;
    $('tabs').hidden = live;
    $('turns').hidden = tab;
    $('summary').hidden = !tab;
    $('transcript').setAttribute('aria-pressed', !tab);
    $('minutes').setAttribute('aria-pressed', tab);
    tick();
    const c = $('controls'),
      stage = state + (finished() ? 'end' : retryAudio.length ? 'retry' : '');
    if (c.dataset.stage !== stage) {
      // 完成した発言録は先頭から読む。録音中に過去の発言を見ていた場合は位置を保つ。
      if (finished() && !live) {
        if (follow) paper.scrollTop = 0;
        follow = false;
        $('latest').hidden = true;
      }
      c.dataset.stage = stage;
      c.replaceChildren();
      c.className = live ? 'live' : '';
      if (state === 'connecting') c.append(button('接続を取り消す', () => stop(false)));
      else if (state === 'finishing') c.append(el('span', '最後の発言を確定しています…'));
      else if (state === 'recording')
        c.append(button(labels.recording[1], () => stop(true), 'stopRecording'));
      else if (retryAudio.length) c.append(button('未保存の音声を再保存', retryWrites));
      else if (finished())
        c.append(
          withIcon(button('続けて録音', () => begin(true), 'continueRecording'), 'mic'),
          withIcon(button('新規録音', () => home(true, expected)), 'plus'),
          meetingCopyButton(),
          withIcon(button('', more, 'more'), 'more'),
        );
      // 中断した会議と旧版で一時停止した会議は、再開せずに確定することもできる。
      else c.append(button('録音再開', begin, 'resume'), button('終了', finishPaused, 'danger'));
      if (c.querySelector('.more')) c.querySelector('.more').setAttribute('aria-label', 'その他の操作');
    }
    if (follow && !tab) paper.scrollTop = paper.scrollHeight;
    return true;
  }
  function fit(field) {
    field.style.height = '0px';
    field.style.height = field.scrollHeight + 'px';
  }
  function viewport() {
    if (!document.body.classList.contains('turnEditing')) return;
    const v = window.visualViewport;
    document.body.style.setProperty('--height', (v?.height || innerHeight) + 'px');
    document.body.style.setProperty('--top', (v?.offsetTop || 0) + 'px');
    const f = document.activeElement;
    if (f?.classList.contains('turnText')) {
      const mirror = el('div', f.value.slice(0, f.selectionStart) + '|');
      mirror.style.cssText =
        'position:absolute;visibility:hidden;white-space:pre-wrap;overflow-wrap:anywhere;line-height:1.65;width:' +
        f.clientWidth +
        'px';
      paper.append(mirror);
      const bottom = f.getBoundingClientRect().top + mirror.offsetHeight;
      mirror.remove();
      const r = paper.getBoundingClientRect();
      if (bottom > r.bottom - 8) paper.scrollTop += bottom - r.bottom + 8;
      else if (bottom < r.top + 44) paper.scrollTop += bottom - r.top - 44;
    }
  }
  window.addEventListener('resize', viewport);
  window.visualViewport?.addEventListener('resize', viewport);
  window.visualViewport?.addEventListener('scroll', viewport);
  // Safari で入力後にわずかな拡大が残っても、右の操作を表示領域内に収める。
  // 大きくピンチ拡大したときはブラウザのパン操作に任せる。
  function fitVisibleArea() {
    const v = window.visualViewport;
    const fit = v && v.scale > 1 && v.scale < 1.15 && v.width < innerWidth - 1;
    const body = document.body;
    body.classList.toggle('smallZoom', !!fit);
    if (!fit) {
      body.style.removeProperty('--visibleWidth');
      return;
    }
    for (const [key, value] of Object.entries({
      Width: v.width,
      Height: v.height,
      Left: v.offsetLeft,
      Top: v.offsetTop,
    }))
      body.style.setProperty('--visible' + key, Math.floor(value) + 'px');
  }
  window.visualViewport?.addEventListener('resize', fitVisibleArea);
  window.visualViewport?.addEventListener('scroll', fitVisibleArea);
  fitVisibleArea();
  // 拡大、回転、分割表示でも折り返した最終行を切らない。
  let lastTextWidth = 0;
  new ResizeObserver(([entry]) => {
    const width = entry.contentRect.width;
    if (!m || tab || !width || width === lastTextWidth) return;
    lastTextWidth = width;
    for (const field of $('turns').querySelectorAll('.turnText')) fit(field);
    if (follow) paper.scrollTop = paper.scrollHeight;
  }).observe(paper);
  function detach() {
    follow = false;
    $('latest').hidden = tab || finished();
  }
  paper.onscroll = () => {
    if (!tab && paper.scrollHeight - paper.scrollTop - paper.clientHeight > 32) detach();
  };
  $('latest').onclick = () => {
    document.activeElement.blur();
    follow = true;
    $('latest').hidden = true;
    paper.scrollTop = paper.scrollHeight;
  };
  const nodes = new WeakMap();
  function article(t) {
    const a = el('article'),
      head = el('div', null, 'turnHeading'),
      f = el('textarea', null, 'turnText');
    f.rows = 1;
    if (pairedTest) f.readOnly = true;
    f.spellcheck = false;
    f.onfocus = () => {
      detach();
      document.body.classList.add('turnEditing');
      viewport();
    };
    f.onblur = () => {
      document.body.classList.remove('turnEditing');
      if (m) {
        persist();
        if (!multi) saveNow();
      }
    };
    let ime = false;
    f.oncompositionstart = () => (ime = true);
    f.oncompositionend = () => {
      ime = false;
      viewport();
    };
    f.onkeydown = (e) => {
      if (multi && e.key === 'Enter' && !ime && !e.isComposing && e.keyCode !== 229) {
        e.preventDefault();
        split(t, f.selectionStart);
      }
    };
    f.onbeforeinput = (e) => {
      if (multi && !ime && !e.isComposing && ['insertLineBreak', 'insertParagraph'].includes(e.inputType)) {
        e.preventDefault();
        split(t, f.selectionStart);
      }
    };
    f.oninput = () => {
      t.text = f.value;
      t.manual = true;
      m.version++;
      m.stale = !!m.minutes;
      fit(f);
      if (!ime) viewport();
      if (!multi) autosave();
      else {
        clearTimeout(edits);
        edits = setTimeout(persist, 200);
      }
    };
    head.hidden = !multi;
    a.append(head, f);
    nodes.set(t, a);
    return a;
  }
  function refresh() {
    if (!m) return;
    renderSession();
    const container = $('turns'),
      rows = visible(),
      keep = new Set();
    for (const t of rows) keep.add(nodes.get(t) || article(t));
    for (const node of [...container.children]) if (!keep.has(node)) node.remove();
    rows.forEach((t, i) => {
      const a = nodes.get(t),
        head = a.firstChild,
        f = a.lastChild;
      if (container.children[i] !== a) container.insertBefore(a, container.children[i] || null);
      if (multi) {
        const label = name(t.speaker);
        const playable = finished() && hasAudio(t);
        const key = [label, t.start, t.review, t.excluded, t.alternative, playable].join('|');
        if (a.dataset.key !== key) {
          const time = button(t.start == null ? '時刻不明' : clock(t.start), () => play(t), 'at');
          if (playable) {
            withIcon(time, 'play');
            time.setAttribute('aria-label', clock(t.start) + ' から再生');
          }
          const speaker = button(label, () => actions(t), 'who');
          speaker.setAttribute('aria-haspopup', 'dialog');
          head.replaceChildren(speaker, time);
          if (t.review) {
            const flag = withIcon(
              button('要確認', () => reviewTurn(t), 'flag'),
              'flag',
            );
            flag.setAttribute('aria-haspopup', 'dialog');
            head.append(flag);
          }
          if (t.excluded) head.append(el('small', '議事録から除外'));
          a.dataset.key = key;
        }
      }
      f.setAttribute('aria-label', '発言 ' + (i + 1));
      if (document.activeElement !== f && (f.value !== t.text || !f.style.height)) {
        f.value = t.text;
        fit(f);
      }
    });
    if (tab) summary();
    if (follow && !tab) paper.scrollTop = paper.scrollHeight;
    syncJob();
  }
  // History records just affected rows. Late live arrivals survive an undo.
  function change(rows, action, affectsMinutes = true) {
    const old = rows.map((t) => structuredClone(t)),
      names = { ...m.names };
    const oldCount = m.turns.length;
    const inserted = action();
    if (m.turns.length !== oldCount && !inserted?.id) throw Error('Missing inserted row');
    m.history.push({
      old,
      names,
      added: inserted?.id,
      addedText: inserted?.text,
      after: rows.map((t) => structuredClone(t)),
    });
    m.version++;
    if (affectsMinutes && m.minutes) m.stale = true;
    persist();
    refresh();
  }
  $('revert').onclick = () => {
    const h = m.history.pop();
    if (!h) return;
    const added = h.added && m.turns.find((t) => t.id === h.added);
    if (h.added) m.turns = m.turns.filter((t) => t.id !== h.added);
    Object.assign(m.names, h.names);
    h.old.forEach((before, index) => {
      const t = m.turns.find((x) => x.id === before.id);
      if (!t) return;
      const after = h.after[index];
      const mergeEdits =
        added && (added.text !== h.addedText || (added.parent === t.id && t.text !== after.text));
      const corrected = t.text;
      for (const k of new Set([...Object.keys(before), ...Object.keys(after)])) {
        if (before[k] === after[k] || t[k] !== after[k]) continue;
        if (k in before) t[k] = before[k];
        else delete t[k];
      }
      if (mergeEdits) {
        t.text = corrected + (added.parent ? '' : '\n') + added.text;
        t.manual = true;
        t.review = true;
      }
    });
    m.version++;
    m.stale = !!m.minutes;
    persist();
    refresh();
  };
  function addSpeaker() {
    let n = 0,
      label;
    do {
      label = '話者 ' + (n < 26 ? String.fromCharCode(65 + n) : n + 1);
      n++;
    } while (Object.values(m.names).includes(label));
    const id = uid();
    m.names[id] = label;
    return id;
  }
  function assign(rows, id) {
    change(rows, () => {
      const speaker = id || addSpeaker();
      for (const t of rows) {
        t.speaker = speaker;
        t.assigned = true;
      }
    });
  }
  function chooseSpeaker(t, back) {
    modal('この発言の話者', false, back);
    for (const id of voices()) if (id !== t.speaker) menuItem('person', name(id), () => assign([t], id));
    menuItem('plus', '新しい話者', () => assign([t]));
  }
  function editTurn(t) {
    if (tab) jump(t);
    const field = nodes.get(t).lastChild;
    field.focus();
    field.setSelectionRange(field.value.length, field.value.length);
  }
  function reviewTurn(t, queue = false) {
    const pending = visible().filter((row) => row.review);
    if (!pending.includes(t)) return;
    const back = () => reviewTurn(t, queue);
    stopPlayback();
    modal('発言を確認');
    const context = el('div', null, 'reviewMeta');
    context.append(el('strong', name(t.speaker)), el('span', t.start == null ? '' : clock(t.start)));
    if (state === 'idle' && hasAudio(t)) {
      const listen = withIcon(
        button('聞く', () => play(t, listen)),
        'play',
      );
      context.append(listen);
    }
    panel.append(context, el('p', t.text, 'reviewText'));
    const fixes = el('div', null, 'reviewFixes');
    fixes.append(
      menuItem('change', '話者を変更', () => chooseSpeaker(t, back)),
      menuItem('edit', '本文を編集', () => editTurn(t)),
    );
    panel.append(fixes);
    const next = queue && pending.length > 1 && pending[(pending.indexOf(t) + 1) % pending.length];
    menuItem(
      'check',
      next ? '確認して次へ' : '確認済みにする',
      () => {
        change(
          [t],
          () => {
            t.review = false;
          },
          false,
        );
        if (next) reviewTurn(next, true);
      },
      'primary',
    );
    if (next) option('次の発言を見る', () => reviewTurn(next, true), 'skipReview');
  }
  function actions(t) {
    stopPlayback();
    modal(name(t.speaker));
    menuItem('change', 'この発言の話者を変更', () => chooseSpeaker(t, () => actions(t)), 'next');
    menuItem('edit', '名前を変更', () =>
      ask('話者名', t.speaker ? name(t.speaker) : '', (value) => {
        if (voices().some((id) => id !== t.speaker && name(id) === value)) return false;
        change(
          [t],
          () => {
            if (!t.speaker) t.speaker = uid();
            t.assigned = true;
            m.names[t.speaker] = value;
          },
          false,
        );
      }),
    );
    if (t.speaker && voices().length > 1)
      menuItem('merge', '別の話者に統合', () => {
        modal('統合先を選択', false, () => actions(t));
        for (const id of voices())
          if (id !== t.speaker)
            menuItem('person', name(id), () => {
              const rows = visible().filter((v) => v.speaker === t.speaker),
                n = voices().length;
              confirmAction(
                '話者を統合',
                name(t.speaker) +
                  ' の発言' +
                  rows.length +
                  '件を ' +
                  name(id) +
                  ' に移します。発言者 ' +
                  n +
                  '人 → ' +
                  (n - 1) +
                  '人',
                () => assign(rows, id),
                '統合する',
              );
            });
      });
    menuItem('text', '発言の操作', () => turnActions(t), 'next');
  }
  function turnActions(t) {
    modal('発言の操作', false, () => actions(t));
    menuItem('edit', '本文を編集', () => editTurn(t));
    menuItem('split', '発言を分ける', () => {
      modal('分ける位置にカーソルを置いてください');
      const f = el('textarea');
      f.rows = 4;
      f.value = t.text;
      f.readOnly = true;
      f.setAttribute('aria-label', '分割位置');
      panel.append(f);
      option('ここで分ける', () => split(t, f.selectionStart), 'primary');
      f.focus();
      const pos = t.text.search(/[。？！]/) + 1;
      f.setSelectionRange(pos, pos);
    });
    menuItem('flag', t.review ? '要確認を解除' : '要確認にする', () =>
      change(
        [t],
        () => {
          t.review = !t.review;
        },
        false,
      ),
    );
    menuItem('more', 'その他の操作', () => extraTurnActions(t), 'next');
  }
  function extraTurnActions(t) {
    modal('その他の操作', false, () => turnActions(t));
    if (t.speaker && hasAudio(t)) menuItem('waveform', '同じ声を探す', () => match(t));
    if (t.alternative)
      menuItem('text', '再認識した本文', () => {
        modal('再認識された原文');
        panel.append(el('p', t.alternative));
      });
    menuItem('plus', '同時発話を追加', () =>
      ask(
        '重なった発言',
        '',
        (text) =>
          change([t], () => {
            const extra = { ...turn(text, t.start, t.end), manual: true, review: true };
            t.review = true;
            m.turns.splice(m.turns.indexOf(t) + 1, 0, extra);
            return extra;
          }),
        true,
      ),
    );
    menuItem(t.excluded ? 'plus' : 'hide', t.excluded ? '除外を解除' : '議事録から除外', () =>
      change([t], () => {
        t.excluded = !t.excluded;
      }),
    );
    menuItem(
      'trash',
      '発言を削除',
      () =>
        confirmAction('発言を1件削除しますか？', t.text, () =>
          change([t], () => {
            t.deleted = true;
          }),
        ),
      'danger',
    );
  }
  function split(t, pos) {
    const before = t.text.slice(0, pos).trim(),
      after = t.text.slice(pos).trim();
    if (!before || !after || /[\uD800-\uDBFF]$/.test(before)) {
      setStatus('本文の途中で改行してください。');
      return;
    }
    const f = nodes.get(t).lastChild;
    modal('後半は誰の発言ですか？');
    panel.append(el('p', before), el('strong', after));
    let applied = false;
    panel.addEventListener(
      'close',
      () => {
        if (!applied && f.isConnected) {
          f.focus();
          f.setSelectionRange(pos, pos);
        }
      },
      { once: true },
    );
    function apply(id) {
      applied = true;
      origin = null;
      f.blur();
      change([t], () => {
        if (id === 'same') {
          t.text = before + '\n' + after;
          t.manual = true;
          return;
        }
        const extra = {
          ...turn(after, null, t.end),
          speaker: id || addSpeaker(),
          manual: true,
          assigned: true,
          parent: t.id,
          excluded: !!t.excluded,
          review: !!t.review,
        };
        t.text = before;
        t.manual = true;
        m.turns.splice(m.turns.indexOf(t) + 1, 0, extra);
        return extra;
      });
    }
    option('＋ 新しい話者', () => apply());
    for (const id of voices()) if (id !== t.speaker) option(name(id), () => apply(id));
    option('同じ人', () => apply('same'));
  }
  $('titleBtn').onclick = () =>
    ask('会議名', m.title, (v) => {
      m.renamed = true;
      m.title = v;
      persist();
      refresh();
    });

  let closePreviewPlayer;
  function stopPlayback() {
    closePreviewPlayer?.();
    if (audio) {
      audio.stop();
      audio.context.close().catch(() => {});
      audio = null;
    }
  }
  // ?mic=check だけで開く。会議・API接続は作らず、閉じた時点で試聴音声を破棄する。
  function checkMicrophone() {
    modal('集音テスト');
    const hint = el('p', '1.5mほど離れて話してください。音声は送信・保存しません。');
    hint.setAttribute('role', 'status');
    const record = withIcon(button('6秒間録音', capture, 'menuItem primary'), 'mic');
    const labels = ['原音', '自動', '広め'];
    const maxima = [0, 0, 0];
    const choices = labels.map((label, i) => {
      const b = withIcon(button(label, () => listen(i), 'menuItem'), 'play');
      b.hidden = true;
      return b;
    });
    panel.append(hint, ...choices, record);
    let clips, recording, timeout;
    function finish(message) {
      if (recording !== attempt) return;
      ++attempt;
      clearTimeout(timeout);
      cleanupAudio();
      hint.textContent = message || '同じ録音を比較（数値は最大音量）';
      if (!message) markPlaying(-1);
      for (const b of choices) b.hidden = !!message;
      record.disabled = false;
      record.replaceChildren(icon('mic'), 'もう一度録音');
    }
    async function capture() {
      stopPlayback();
      record.disabled = true;
      maxima.fill(0);
      for (const b of choices) b.hidden = true;
      hint.textContent = 'マイクを準備中…';
      const id = recording = ++attempt;
      clips = choices.map(() => new Int16Array(6 * rate));
      let offset = 0;
      const fail = () => {
        if (id === attempt) finish('音声が届きません。マイクの接続と許可を確認してください。');
      };
      try {
        await connectMicrophone(id, (blocks) => {
          if (!panel.open) return;
          if (offset % rate === 0) hint.textContent = '録音中　残り' + (6 - offset / rate) + '秒';
          blocks.forEach((block, i) => {
            const samples = new Int16Array(block);
            clips[i].set(samples, offset);
            let power = 0;
            for (const n of samples) power += (n / 32768) ** 2;
            maxima[i] = Math.max(maxima[i], power / samples.length);
          });
          offset += blocks[0].byteLength / 2;
          if (offset === clips[0].length) {
            if (clips[2].some(n => n !== 0)) finish();
            else fail();
          }
        }, fail, true);
        if (id === attempt) timeout = setTimeout(fail, 9500);
      } catch { fail(); }
    }
    function markPlaying(i) {
      choices.forEach((b, index) => {
        const selected = index === i;
        b.setAttribute('aria-pressed', String(selected));
        const value = el('small', levelText(maxima[index]));
        value.setAttribute('aria-hidden', 'true');
        b.setAttribute('aria-description', value.textContent);
        b.replaceChildren(icon(selected ? 'stop' : 'play'), labels[index], value);
      });
    }
    async function listen(i) {
      const again = choices[i].getAttribute('aria-pressed') === 'true';
      stopPlayback();
      markPlaying(again ? -1 : i);
      if (again) return;
      const context = new AudioContext();
      const source = audio = context.createBufferSource();
      const buffer = context.createBuffer(1, clips[i].length, rate);
      buffer.copyToChannel(Float32Array.from(clips[i], n => n / 32768), 0);
      source.buffer = buffer;
      source.connect(context.destination);
      source.onended = () => {
        if (source !== audio) return;
        audio = null;
        context.close();
        markPlaying(-1);
      };
      source.start();
      await context.resume();
    }
    const cancel = () => {
      finish('録音を中断しました。');
      stopPlayback();
    };
    const hide = () => { if (document.hidden) panel.close(); };
    document.addEventListener('visibilitychange', hide);
    window.addEventListener('pagehide', cancel);
    panel.addEventListener('close', () => {
      cancel();
      clips = null;
      document.removeEventListener('visibilitychange', hide);
      window.removeEventListener('pagehide', cancel);
    }, { once: true });
  }
  // 比較は読み取り専用。試聴の10秒制限や、発言録を書き換える話者解析とは別に扱う。
  // ファイルは選択時に端末内で一度だけ変換する。試聴と両モデルで同じサンプルを使う。
  function filePicker() {
    const input = el('input');
    input.type = 'file';
    input.accept = 'audio/*,.m4a,.wav,.mp3';
    input.hidden = true;
    const choose = withIcon(button('録音ファイルを選ぶ', () => input.click(), 'menuItem'), 'waveform');
    const note = el('small', '60秒・12 MB以内。選択だけでは送信しません。', 'previewHint');
    note.setAttribute('role', 'status');
    const guide = el('p', 'ボイスメモで録音を選び、\n「…」→「共有」→「“ファイル”に保存」');
    guide.className = 'fileGuide';
    panel.append(guide, choose, input, note);
    input.onchange = async () => {
      const file = input.files[0];
      input.value = '';
      if (!file) return;
      if (file.size > 12 * 1024 * 1024) {
        note.textContent = '12 MB以内のファイルを選んでください。';
        return;
      }
      choose.disabled = true;
      note.textContent = 'ファイルを読み込み中…';
      try {
        const context = new OfflineAudioContext(1, 1, rate);
        const decoded = await context.decodeAudioData(await file.arrayBuffer());
        if (!decoded.length || decoded.length > rate * 60) {
          note.textContent = '60秒以内の録音を選んでください。';
          return;
        }
        if (!choose.isConnected || !panel.open || document.hidden) return;
        const channels = Array.from({length: decoded.numberOfChannels}, (_, i) => decoded.getChannelData(i));
        const pcm = new Int16Array(decoded.length);
        let channelPower = 0, mixPower = 0;
        for (let i = 0; i < pcm.length; i++) {
          let sum = 0;
          for (const ch of channels) {
            sum += ch[i];
            channelPower += ch[i] * ch[i];
          }
          mixPower += (sum / channels.length) ** 2;
          pcm[i] = Math.max(-32768, Math.min(32767, Math.round(sum * 32768 / channels.length)));
        }
        if (testLevel) {
          const {high, peak} = clipStats(pcm);
          const loss = channels.length > 1 && mixPower * channels.length < channelPower * .25;
          if (!peak) {
            note.textContent = loss ? 'モノラル変換で音が消えました。' : '変換後の音声が無音です。';
            return;
          }
          // 全区間を同じ倍率で増幅。100ms実効値の最大を約−18 dBFSに近づけ、ピークに余裕を残す。
          const gainDb = Math.floor(Math.min(30, -18 - 10*Math.log10(high), -1 - 20*Math.log10(peak)));
          const gain = 10 ** (gainDb / 20);
          const louder = gainDb > 0 ? Int16Array.from(pcm, sample => Math.round(sample * gain)) : null;
          const warning = loss ? 'モノラル変換で音量が6 dB以上低下しました。' : '';
          previewPlayer(louder || pcm, louder ? pcm : null, true, null, file.name, {gainDb, warning});
        } else previewPlayer(pcm, null, true, null, file.name);
      } catch {
        note.textContent = '読み込めませんでした。WAVやM4Aなどの音声を選んでください。';
      } finally { choose.disabled = false; }
    };
  }

  // 同じ音量の同じPCMを、選んだモデルにだけ送る。結果はパネルを閉じるまで。
  function compareProviders(player, selectedClip, {signal}) {
    const outputs = new Map();
    const list = el('div', null, 'providerList');
    const notice = el('small', '押したサービスだけに音声を送信し、利用枠を消費します。GroqはMacを経由します。', 'comparisonHint');
    panel.classList.add('comparison');
    panel.append(list, notice);
    let running = false;
    function render() {
      const {url, pcm} = selectedClip();
      const saved = outputs.get(url) || new Map();
      list.replaceChildren();
      for (const [provider, model, runModel] of [
        ['Groq', 'Whisper Large V3', MeetingAI.compareWhisper],
        ['Google', 'Gemini 3.6 Flash', MeetingAI.compareFlash],
        ['Google', 'Transcribe 1', MeetingAI.compareClip],
      ]) {
        const box = el('section', null, 'modelResult');
        const head = el('div');
        const title = el('div', null, 'providerName');
        title.append(el('strong', model), el('small', provider));
        const action = button('試す', submit);
        action.setAttribute('aria-label', model + 'で試す');
        const out = el('p', saved.get(model) ?? '');
        out.setAttribute('role', 'status');
        action.hidden = saved.has(model);
        head.append(title, action);
        box.append(head, out);
        list.append(box);
        async function submit() {
          if (running || saved.has(model) || signal.aborted || document.hidden || !panel.open || !action.isConnected) return;
          const groq = provider === 'Groq';
          const key = groq ? null : getKey();
          if (!groq && !key) { out.textContent = '設定でGoogleのAPIキーを入力してください。'; return; }
          running = true;
          const buttons = panel.querySelectorAll('.previewOptions button, .providerList button');
          buttons.forEach(b => b.disabled = true);
          player.pause();
          action.textContent = '処理中';
          out.textContent = '';
          try {
            const text = groq ? await runModel(pcm, signal) : await runModel(pcm, key, signal);
            if (signal.aborted) return;
            saved.set(model, text || '文字なし');
            outputs.set(url, saved);
            out.textContent = saved.get(model);
            action.hidden = true;
          } catch (error) {
            if (signal.aborted) return;
            out.textContent = error instanceof TypeError || error instanceof SyntaxError
              ? '通信できませんでした。接続を確認してください。' : error.message;
            action.textContent = '再試行';
          } finally {
            running = false;
            buttons.forEach(b => b.disabled = false);
          }
        }
      }
    }
    render();
    return render;
  }

  function fileComparison(player, selectedClip, controller, liveOnly) {
    const {signal} = controller;
    const results = new Map();
    const body = el('div', null, 'fileResults');
    body.setAttribute('aria-live', 'polite');
    const hint = el('small', '', 'comparisonHint');
    const action = button('', submit, 'primary');
    panel.classList.add('comparison');
    panel.append(body, action, hint);
    function render() {
      const {url, name, pcm} = selectedClip();
      const row = results.get(url) || {};
      body.replaceChildren();
      function section(title, detail, text) {
        const box = el('section', null, 'modelResult');
        const head = el('div');
        head.append(el('strong', title), el('small', detail));
        box.append(head);
        body.append(box);
        if (text === undefined) return box;
        const transcript = el('p', text || '文字なし');
        box.append(transcript);
        return transcript;
      }
      if (liveOnly && traceLive) {
        if (row.manual) showTrace(section, '全体をまとめて', row.manual);
        if (row.split) showTrace(section, '5秒ごとに区切る', row.split);
        action.hidden = !!row.split || (!!row.manual && pcm.length <= 5 * rate);
        action.textContent = row.manual ? '同じ音を5秒ずつ試す' : '全体をまとめて試す';
        hint.textContent = action.hidden ? '履歴はこの画面を閉じると消えます。'
          : row.manual ? '発話検出オフのままGoogleに再送します。利用枠を消費します。'
          : '自動発話検出をオフにしてGoogleに送信します。利用枠を消費します。';
        return;
      }
      if (liveOnly) {
        const off = row.manual && showLive(section, '検出オフ', row.manual);
        const auto = row.auto && showLive(section, '検出オン', row.auto);
        action.hidden = !!auto;
        action.textContent = off ? '同じ音を検出オンで試す' : '検出オフで試す';
        hint.textContent = off ? 'Googleに再送します。利用枠を消費します。'
          : '録音全体を1発話としてGoogleに送ります。利用枠を消費します。';
        if (auto) {
          hint.textContent = row.manual.final && row.auto.final && !row.manual.interim && !row.auto.interim
            ? highlightChanges(off, auto) : '暫定と確定は、文字を含む通知の回数です。';
        }
        return;
      }
      const done = row.batch !== undefined;
      const batch = done && section('ファイル一括', 'Transcribe 1', row.batch);
      action.hidden = !!row.live;
      action.textContent = done ? '同じ音をLiveで試す' : 'ファイルで文字起こし';
      hint.textContent = done ? 'Liveは実時間でGoogleに再送します。利用枠を消費します。'
        : name + 'をWAVでGoogleに送信します。利用枠を消費します。';
      if (row.live) {
        const {final, interim} = row.live;
        const live = section('リアルタイム', 'Live 1' + (interim ? '・暫定あり' : ''), final + interim);
        hint.textContent = row.batch && (final || interim) ? highlightChanges(batch, live)
          : !row.batch && !final && !interim ? 'どちらも文字がありません。' : '片方だけに文字があります。';
        if (interim) hint.textContent += ' Liveの末尾は未確定です。';
        if (!final && !interim) hint.textContent = row.live.timedOut
          ? 'Liveは送信終了から12秒待っても文字が残りませんでした。'
          : 'Liveは文字が残らず接続が終了しました。';
      }
    }
    function showTrace(section, title, result) {
      const {events, stats, final} = result;
      const partials = events.filter(e => e.kind === '暫定' && e.text.trim());
      const longest = partials.reduce((best, e) => e.text.length > best.length ? e.text : best, '');
      const distinct = new Set(partials.map(e => e.text.trim())).size;
      const box = section(title, '暫定 ' + stats.partials + '回　確定 ' + stats.finals + '回');
      if (longest) {
        box.append(el('small', '最長の暫定文'), el('p', longest));
      }
      box.append(el('small', '確定文'), el('p', final || '確定なし'));
      const details = el('details', null, 'traceHistory');
      details.append(el('summary', '履歴を見る' + (distinct ? '（暫定文は' + distinct + '種類）' : '')));
      details.append(el('small', '時刻は送信開始からの経過秒数です。'));
      const list = el('ol');
      for (const event of events) {
        const item = el('li');
        item.append(el('small', event.time.toFixed(1) + '秒　' + event.kind),
          el('span', event.text.trim() ? event.text : '（空）'));
        list.append(item);
      }
      details.append(list, el('small', counts(stats)));
      box.append(details);
    }
    function counts(stats) {
      return '送出 ' + (stats.sent / rate).toFixed(1) + '秒　応答 ' + stats.replies +
        '　暫定 ' + stats.partials + '　確定 ' + stats.finals;
    }
    function showLive(section, title, result) {
      const {stats, final, interim, lastPartial, timedOut, pending} = result;
      const withdrawn = !interim && !!lastPartial;
      const note = withdrawn ? '暫定文が消えました' : interim ? '暫定あり' : final ? '確定あり'
        : pending ? '未送信あり' : !stats.replies ? '接続後の応答なし'
        : stats.emptyFinals ? '空の確定のみ' : '文字の通知なし';
      const text = section(title, note, final + interim || (withdrawn ? '確定なし' : '文字なし'));
      const box = text.parentElement;
      if (withdrawn) box.append(el('small', '消える前の暫定　' + lastPartial));
      box.append(el('small', counts(stats), 'liveCounts'));
      const details = el('details');
      details.append(el('summary', '通信の詳細'), el('small',
        '発話通知　開始 ' + stats.starts + '　終了 ' + stats.ends +
        '\n空の確定 ' + stats.emptyFinals + '　暫定の消去 ' + stats.cleared +
        '\n送信待ち ' + pending + ' バイト　' + (timedOut ? '終了後12秒で計測終了' : '接続終了')));
      box.append(details);
      return text;
    }
    async function submit() {
      if (signal.aborted || action.disabled || action.hidden || document.hidden || !panel.open) return;
      const key = getKey();
      if (!key) { hint.textContent = '設定でAPIキーを入力してください。'; return; }
      const {url, pcm} = selectedClip();
      const row = results.get(url) || {};
      const buttons = panel.querySelectorAll('.previewOptions button, .menuItem');
      buttons.forEach(b => b.disabled = true);
      action.disabled = true;
      player.pause();
      const progress = text => { action.textContent = text; };
      progress(!liveOnly && row.batch === undefined ? '文字起こし中…' : 'Liveに接続中…');
      hint.textContent = '閉じると中止します。';
      try {
        if (liveOnly) {
          const manual = traceLive || !row.manual;
          const split = traceLive && !!row.manual;
          const preview = el('p', '', 'livePartial');
          body.append(preview);
          row[split ? 'split' : manual ? 'manual' : 'auto'] = await MeetingAI.replayLive(pcm, key, signal, progress, {
            manual, trace: traceLive, split,
            onUpdate(stats, text) {
              preview.textContent = text;
              hint.textContent = counts(stats);
            }
          });
        } else if (row.batch === undefined) row.batch = await MeetingAI.compareClip(pcm, key, signal);
        else row.live = await MeetingAI.replayLive(pcm, key, signal, progress);
        if (signal.aborted) return;
        results.set(url, row);
        render();
      } catch (e) {
        if (signal.aborted) return;
        render();
        hint.textContent = (e.message || '通信に失敗しました。') + ' 再試行するとGoogleに再送します。';
      } finally {
        action.disabled = false;
        buttons.forEach(b => b.disabled = false);
      }
    }
    render();
    return render;
  }

  async function comparisonNotes() {
    let local = compareNoise && params.get('notes') === 'listen';
    modal(modelTest ? '文字起こしを比較' : testLive ? liveTitle : testFiles ? '録音から文字起こし' : '録音を選択');
    if (testFiles) {
      filePicker();
      if (testLevel) return;
    } else if (compareNoise) {
      const options = el('div', null, 'previewOptions');
      options.setAttribute('role', 'group');
      options.setAttribute('aria-label', '比較するもの');
      const select = (sound) => {
        local = sound;
        text.setAttribute('aria-pressed', String(!local));
        audio.setAttribute('aria-pressed', String(local));
        if (options.isConnected) updateHint();
      };
      const text = button('文字を比べる', () => select(false));
      const audio = button('音を比べる', () => select(true));
      options.append(text, audio);
      select(local);
      panel.append(options);
    }
    let notes;
    const hint = el('p', '保存済みの録音を確認中…');
    panel.append(hint);
    await expire();
    notes = (await store.notes()).filter(n => n.kind !== 'solo' && n.status === 'finished'
      && !n.audioDeleted && n.samples > 0 && n.samples <= 60 * rate);
    if (!hint.isConnected || !panel.open) return;
    function updateHint() {
      if (!notes) return;
      if (testFiles) {
        hint.textContent = notes.length ? '保存した会議から選ぶ' : '';
        return;
      }
      hint.textContent = notes.length ? (local ? (lowCutHz ? '同じ録音で低音カットを聞き比べます。' : '雑音抑制の効果を端末内で試聴します。') : '発言録と、同じ録音を再認識した文を比べます。')
        : '音声が残っている60秒以内の会議がありません。';
    }
    updateHint();
    for (const note of notes) {
      const row = button('', async () => {
        const record = await store.get(note.id);
        if (!row.isConnected || !panel.open) return;
        if (!record || record.audioDeleted || record.status !== 'finished') {
          hint.textContent = 'この録音は利用できません。';
          return;
        }
        if (testFiles) {
          try {
            const original = await store.read(record.id, 0, record.samples);
            if (!panel.open || !row.isConnected || document.hidden) return;
            if (!record.filteredSamples && compareNoise && lowCutHz) {
              const base = MeetingVoice.roomFilter()(original);
              const pcm = lowCutHz > 80 ? MeetingVoice.lowCut(lowCutHz)(base) : base;
              previewPlayer(pcm, original, true, lowCutHz > 80 ? base : null, '保存した録音');
            } else previewPlayer(original, null, true, null, '保存した録音');
          } catch { hint.textContent = '録音が削除済みか期限切れです。'; }
        } else if (local) {
          if (record.filteredSamples) { hint.textContent = '補正済みです。補正前の録音を選んでください。'; return; }
          try { await listenSaved(record, row); }
          catch { hint.textContent = '録音が削除済みか期限切れです。'; }
        } else showComparison(record);
      }, 'compareNote');
      row.append(el('strong', note.title), el('small', noteDate(note.createdAt) + '　' +
        new Date(note.createdAt).toLocaleTimeString('ja-JP', {hour:'2-digit', minute:'2-digit'}) +
        '　' + (note.samples / rate).toFixed(1) + '秒'));
      panel.append(row);
    }
  }
  async function listenSaved(record, trigger) {
    const original = await store.read(record.id, 0, record.samples);
    if (!panel.open || !trigger.isConnected || document.hidden) return;
    const baseline = MeetingVoice.roomFilter()(original);
    previewPlayer(baseline, original, true);
  }
  // 改行やスペースで分割が異なる発言録を、語の並びで照合する。
  function highlightChanges(first, second) {
    const a = first.textContent, b = second.textContent;
    const segmenter = typeof Intl.Segmenter === 'function'
      ? new Intl.Segmenter('ja', {granularity:'word'}) : null;
    const words = text => {
      const parts = segmenter ? Array.from(segmenter.segment(text), t => t.segment) : Array.from(text);
      return parts.filter(t => t.trim());
    };
    const left = words(a), right = words(b);
    const n = left.length, m = right.length;
    if (a === b) return '両方の文が一致しました。';
    if (a.replace(/\s/g, '') === b.replace(/\s/g, '')) return '違いは空白と改行だけです。';
    if (n*m > 1000000) return '比較結果はノートに保存されません。';
    const common = Array.from({length:n+1}, () => new Uint16Array(m+1));
    for (let i=1; i<=n; i++) {
      for (let j=1; j<=m; j++) {
        common[i][j] = left[i-1] === right[j-1] ? common[i-1][j-1]+1
          : Math.max(common[i-1][j], common[i][j-1]);
      }
    }
    const keepLeft = new Set(), keepRight = new Set();
    let i=n, j=m;
    while (i && j) {
      if (left[i-1] === right[j-1]) {
        keepLeft.add(--i);
        keepRight.add(--j);
      } else if (common[i-1][j] > common[i][j-1]) i--;
      else j--;
    }
    function paint(field, text, tokens, keep) {
      const nodes = document.createDocumentFragment();
      let offset = 0;
      tokens.forEach((token, index) => {
        const start = text.indexOf(token, offset);
        if (start > offset) nodes.append(text.slice(offset, start));
        nodes.append(keep.has(index) ? token : el('mark', token));
        offset = start + token.length;
      });
      nodes.append(text.slice(offset));
      field.replaceChildren(nodes);
    }
    paint(first, a, left, keepLeft);
    paint(second, b, right, keepRight);
    return '下線は異なる箇所です。';
  }
  // 比較専用。マイクから取り直さず、Liveに渡した補正後のPCMをそのまま使う。
  function showPair({text, tentative}) {
    const take = pair;
    pair = null;
    if (!take?.frames.length || document.hidden) {
      setStatus('比較できる音声がありません。');
      return;
    }
    const pcm = new Int16Array(take.frames.length * 1600);
    take.frames.forEach((frame, i) => pcm.set(frame, i * 1600));
    take.frames.length = 0;
    const controller = new AbortController();
    const {signal} = controller;
    modal('同じ録音で比較');
    panel.classList.add('pairPanel', 'comparison');
    const player = el('audio');
    const url = URL.createObjectURL(MeetingAI.wavBlob(pcm));
    player.src = url;
    player.controls = true;
    player.setAttribute('aria-label', '比較に使った音声');
    const info = el('small', previewLevel(pcm));
    if (take.sent * 1600 !== pcm.length) info.textContent += '　Liveに未送信の区間あり';
    panel.append(info, player);
    const results = el('div', null, 'pairResults');
    panel.append(results);
    function column(name, label) {
      const box = el('section');
      const head = el('div');
      const result = el('p');
      result.setAttribute('role', 'status');
      const copy = button('コピー', async () => {
        try {
          await navigator.clipboard.writeText(result.textContent);
          copy.textContent = 'コピー済み';
        } catch { copy.textContent = 'コピー失敗'; }
      });
      copy.setAttribute('aria-label', name + 'をコピー');
      const title = el('div');
      title.append(el('strong', name), el('small', label));
      head.append(title, copy);
      box.append(head, result);
      results.append(box);
      return (value, fallback) => {
        result.textContent = value || fallback;
        result.classList.toggle('muted', !value);
        copy.hidden = !value;
      };
    }
    const live = column('Gemini Live', tentative ? '暫定結果を含む' : 'リアルタイム');
    const groq = column('Groq', 'Whisper Large V3');
    live(text, '文字なし');
    const retry = button('Groq を再試行', submit);
    panel.append(retry);
    closePreviewPlayer = () => {
      closePreviewPlayer = null;
      controller.abort();
      player.pause();
      player.removeAttribute('src');
      player.load();
      URL.revokeObjectURL(url);
      if (panel.open && panel.contains(player)) panel.close();
    };
    // 長い録音は約1分ずつ。再試行時にも成功した区間は送り直さない。
    let offset = 0;
    const lines = [];
    async function submit() {
      retry.hidden = true;
      try {
        const key = groqSettings()?.key;
        while (offset < pcm.length && !signal.aborted && panel.open) {
          groq('', '認識中… ' + clock(offset) + ' / ' + clock(pcm.length));
          let end = pcm.length;
          if (end - offset > 60 * rate) {
            const from = offset + 48 * rate;
            end = from + MeetingAI.whisperCut(pcm.subarray(from, from + 12 * rate));
          }
          const rows = await MeetingAI.transcribeGroq({pcm:pcm.subarray(offset, end), start:offset, key, signal});
          if (signal.aborted || !panel.open) return;
          for (const row of rows) lines.push(applyDict(tidy(row.text)));
          offset = end;
        }
        if (!signal.aborted) {
          groq(lines.join('\n'), '文字なし');
          if (text && lines.length) highlightChanges(...results.querySelectorAll('p'));
        }
      } catch (error) {
        if (signal.aborted) return;
        groq('', error.status === 429 ? 'Groq の利用上限です。' :
          [401,403].includes(error.status) ? 'Groq キーを確認してください。' : 'Groq の認識に失敗しました。');
        retry.hidden = false;
      }
    }
    submit();
  }
  function showComparison(record) {
    const clip = liveClip;
    const current = clip && (!record || record.id === clip.id);
    const samples = record ? record.samples : clip.samples;
    const duration = (samples / rate).toFixed(1) + '秒';
    // 保存済みの発言録には話者解析や手修正が混ざる。録音時のスナップショットだけをLiveと呼ぶ。
    const first = current ? clip.text : record.turns.filter(t => !t.deleted).map(t => t.text).join('\n');
    modal(current ? '録音中と録音後の違い' : '発言録と再認識の違い');
    panel.classList.add('comparison');
    const source = el('div', null, 'compareSource');
    source.append(icon('waveform'), el('span', '録音全体　' + duration));
    const section = (name, detail, text) => {
      const box = el('section', null, 'modelResult');
      const head = el('div');
      head.append(el('strong', name), el('small', detail));
      box.append(head, el('p', text));
      return box;
    };
    const live = current
      ? section('録音中' + (clip.tentative ? '（暫定あり）' : ''), clip.model, first || '文字なし')
      : section('保存した発言録', record.through ? '話者解析後' : 'ノートの本文', first || '文字なし');
    const batch = section(current ? '録音後' : '再認識', 'Transcribe 1', '');
    const result = batch.querySelector('p');
    result.setAttribute('role', 'status');
    const hint = el('small', 'Googleに音声を再送し、利用枠を消費します。', 'comparisonHint');
    const controller = new AbortController();
    const { signal } = controller;
    const compare = button('同じ録音を再認識する', async () => {
      if (compare.disabled || signal.aborted) return;
      const key = getKey();
      if (!key) { result.textContent = '設定でAPIキーを入力してください。'; return; }
      compare.disabled = true;
      result.textContent = '文字起こし中…';
      try {
        let pcm;
        if (record) {
          if (await store.length(record.id) !== samples) throw Error('録音全体が残っていません。');
          pcm = await store.read(record.id, 0, samples);
        } else {
          if (clip !== liveClip || previewFrames.length * 1600 !== samples)
            throw Error('録音全体が残っていません。');
          pcm = new Int16Array(samples);
          previewFrames.forEach(({data}, i) => pcm.set(data, i * 1600));
        }
        if (signal.aborted || !panel.open || !compare.isConnected || document.hidden) return;
        const text = await MeetingAI.compareClip(pcm, key, signal);
        if (signal.aborted) return;
        result.textContent = text || '文字なし';
        hint.textContent = first && text ? highlightChanges(live.querySelector('p'), result)
          : !first && !text ? 'どちらも文字がありません。' : '片方だけに文字があります。';
        compare.hidden = true;
        panel.scrollTop = 0;
      } catch (error) {
        if (signal.aborted) return;
        result.textContent = error.name === 'NotFoundError' ? '録音が削除済みか期限切れです。' : error.message;
        compare.disabled = false;
      }
    }, 'primary');
    panel.append(source, live, batch, compare, hint);
    const hide = () => { if (document.hidden && source.isConnected) panel.close(); };
    document.addEventListener('visibilitychange', hide);
    panel.addEventListener('close', () => {
      controller.abort();
      document.removeEventListener('visibilitychange', hide);
    }, {once:true});
  }
  $('debugCompare').onclick = run(() => showComparison(multi ? m : null));
  $('debugNotes').onclick = run(comparisonNotes);
  // 試聴区間そのものの実効値と最大100ms実効値。録音全体の数値とは分ける。
  function clipStats(pcm) {
    let total = 0, high = 0, peak = 0;
    const block = rate / 10;
    for (let i = 0; i < pcm.length; i += block) {
      const end = Math.min(i + block, pcm.length);
      let power = 0;
      for (let j = i; j < end; j++) {
        const x = pcm[j] / 32768;
        peak = Math.max(peak, Math.abs(x));
        power += x * x;
      }
      total += power;
      high = Math.max(high, power / (end - i));
    }
    return {total, high, peak};
  }
  function previewLevel(pcm) {
    const {total, high} = clipStats(pcm);
    const duration = (pcm.length / rate).toFixed(1) + '秒';
    return duration + (total ? '　平均 ' + levelText(total / pcm.length) + '　最大 ' + levelText(high) : '　無音（全サンプルが0）');
  }
  function previewPlayer(pcm, before = null, localOnly = false, baseline = null, fileName = '', gainTest = null) {
    stopPlayback();
    const compareBass = before && !gainTest && lowCutHz;
    const compareFile = testFiles && pcm.length <= 60 * rate;
    const controller = new AbortController();
    modal(modelTest && gainTest ? '文字起こしを比較' : testLive && gainTest ? liveTitle : gainTest ? '音量だけ変えて比較' : compareFile ? 'ファイルで比較' : compareBass ? '低音カットを聞き比べる' : before ? '同じ録音を聞き比べる' : '送信前の音声');
    const player = el('audio', null, 'previewPlayer');
    player.controls = true;
    player.setAttribute('aria-label', '送信前の音声');
    const hint = el('small', '', 'previewHint');
    hint.setAttribute('role', 'status');
    const recording = URL.createObjectURL(MeetingAI.wavBlob(pcm));
    const original = before && URL.createObjectURL(MeetingAI.wavBlob(before));
    if (fileName) panel.append(el('small', fileName, 'previewHint'));
    if (gainTest?.warning) panel.append(el('small', gainTest.warning, 'previewHint'));
    if (gainTest?.gainDb <= 0) panel.append(el('small', '音割れを避けるため元の音量を使います。', 'previewHint'));
    const labels = new Map([[recording, fileName ? '選んだ録音' : '送信前の音声']]);
    const clips = new Map([[recording, pcm]]);
    let refreshResult;
    let selected = recording;
    const level = el('p', previewLevel(pcm));
    if (before) {
      const tabs = el('div', null, 'previewOptions');
      tabs.setAttribute('role', 'group');
      tabs.setAttribute('aria-label', gainTest ? '送信する音量' : compareBass ? '低音カット' : '雑音抑制');
      const choose = (label, samples) => {
        const url = samples === pcm ? recording : samples === before ? original
          : URL.createObjectURL(MeetingAI.wavBlob(samples));
        labels.set(url, label);
        clips.set(url, samples);
        const b = button(label, () => {
          selected = url;
          for (const other of tabs.children) other.setAttribute('aria-pressed', String(other === b));
          level.textContent = previewLevel(samples);
          refreshResult?.();
          if (gainTest) restore();
          else startClip(url);
        });
        b.setAttribute('aria-pressed', String(selected === url));
        tabs.append(b);
      };
      choose(gainTest ? '元の音量' : compareBass ? '元の音' : '補正前', before);
      if (compareBass) {
        tabs.classList.add('bassOptions');
        // 保存音声は80 Hzから試聴。録音直後は送信したPCMをそのまま選択する。
        const base = baseline || pcm;
        choose('80 Hz', base);
        for (const hz of [120, 200]) {
          choose(hz + ' Hz', baseline && lowCutHz === hz ? pcm : MeetingVoice.lowCut(hz)(base));
        }
      } else choose(gainTest ? '増幅 ＋' + gainTest.gainDb + ' dB' : '補正後', pcm);
      panel.append(tabs);
    }
    // 同じプレーヤーで短い基準音を鳴らし、録音と出力のどちらを調べるか判断できるようにする。
    const tone = new Int16Array(rate * .8);
    for (let i = 0; i < tone.length; i++) {
      const envelope = Math.min(1, i / 320, (tone.length - 1 - i) / 320);
      tone[i] = Math.round(3277 * envelope * Math.sin(2 * Math.PI * 523 * i / rate));
    }
    const reference = URL.createObjectURL(MeetingAI.wavBlob(tone));
    const test = withIcon(button('テスト音を鳴らす', () => startClip(reference), 'menuItem'), 'waves');
    panel.append(level, player, hint);
    const selectedClip = () => ({url:selected, name:labels.get(selected), pcm:clips.get(selected)});
    if (modelTest && gainTest) refreshResult = compareProviders(player, selectedClip, controller);
    else if (compareFile) refreshResult = fileComparison(player, selectedClip, controller, testLive && !!gainTest);
    else if (!localOnly) panel.append(test);
    const advice = compareFile ? '' : compareBass ? '雑音抑制は3段階とも同じです。' + (localOnly ? '端末内で試聴のみ。' : '送信は' + lowCutHz + ' Hz。')
      : localOnly ? '端末内の試聴のみ。元の録音は変更しません。'
      : before ? '補正後の音声だけを文字起こしに使用' : '聞こえないときはテスト音で出力を確認できます。';
    const playerLabel = url => url === reference ? 'テスト音' : labels.get(url);
    function restore() {
      player.setAttribute('aria-label', playerLabel(selected));
      player.src = selected;
      hint.textContent = advice;
    }
    function startClip(url) {
      player.setAttribute('aria-label', playerLabel(url));
      player.src = url;
      hint.textContent = url === reference ? 'テスト音' : advice;
      player.play().catch((error) => {
        if (player.src === url && error.name !== 'AbortError') hint.textContent = '再生ボタンを押してください。';
      });
    }
    player.onended = () => { if (player.src === reference) restore(); };
    player.onerror = () => {
      hint.textContent = '音声を読み込めませんでした。';
    };
    closePreviewPlayer = () => {
      closePreviewPlayer = null;
      controller.abort();
      player.onended = player.onerror = null;
      player.pause();
      player.removeAttribute('src');
      player.load();
      for (const url of labels.keys()) URL.revokeObjectURL(url);
      URL.revokeObjectURL(reference);
      if (panel.open && panel.contains(player)) panel.close();
    };
    if (compareFile) restore();
    else startClip(recording);
  }
  $('debugListen').onclick = run(async () => {
    if (state !== 'idle' || document.hidden || panel.open) return;
    if (previewFrames.length && (!multi || (m && !m.audioDeleted && saved === m.samples &&
        previewFrames.length * 1600 === Math.min(saved, 10 * rate) && previewFrames.every(f => f.before)))) {
      const frames = testFiles && !multi && liveClip && liveClip.samples === previewFrames.length * 1600
        ? previewFrames : previewFrames.slice(-100);
      const pcm = new Int16Array(frames.length * frames[0].data.length);
      const original = frames.every(frame => frame.before) ? new Int16Array(pcm.length) : null;
      const baseline = frames.every(frame => frame.baseline) ? new Int16Array(pcm.length) : null;
      frames.forEach(({data, before, baseline: base}, i) => {
        pcm.set(data, i * data.length);
        if (original) original.set(before, i * data.length);
        if (baseline) baseline.set(base, i * data.length);
      });
      previewPlayer(pcm, original, false, baseline, testFiles
        ? (frames.length * 1600 === (multi ? saved : liveClip?.samples) ? 'Web録音・全体' : 'Web録音・最後の最大10秒') : '');
    } else if (multi && m && !m.audioDeleted && saved) {
      const a = m;
      const pcm = await store.read(a.id, Math.max(a.audioStart || 0, saved - 10 * rate), saved);
      if (m === a && !a.audioDeleted && state === 'idle' && !document.hidden && !panel.open) previewPlayer(pcm);
    }
  });
  async function play(t, listen) {
    if (listen && audio) {
      stopPlayback();
      listen.replaceChildren(icon('play'), '聞く');
      return;
    }
    if (state !== 'idle') {
      if (!t.review)
        change(
          [t],
          () => {
            t.review = true;
          },
          false,
        );
      setStatus('要確認に追加しました。録音停止後に再生できます。');
      return;
    }
    if (!hasAudio(t)) {
      setStatus(t.start != null ? '音声は削除済みです。' : '分割後の正確な時刻はありません。');
      return;
    }
    const a = m,
      ctx = new AudioContext();
    if (listen) listen.disabled = true;
    try {
      await ctx.resume();
      const pcm = await store.read(a.id, Math.max(a.audioStart || 0, t.start - rate), Math.min(saved, t.end + rate));
      if (
        a !== m ||
        a.audioDeleted ||
        state !== 'idle' ||
        document.hidden ||
        (listen && (!panel.open || !listen.isConnected))
      ) {
        ctx.close();
        return;
      }
      stopPlayback();
      audio = ctx.createBufferSource();
      const clip = ctx.createBuffer(1, pcm.length, rate);
      clip.copyToChannel(
        Float32Array.from(pcm, (n) => n / 32768),
        0,
      );
      audio.buffer = clip;
      audio.connect(ctx.destination);
      if (listen) listen.replaceChildren(icon('stop'), '停止');
      else {
        modal('部分再生');
        panel.append(el('p', t.text));
        menuItem('stop', '再生を停止', stopPlayback);
      }
      const source = audio;
      source.onended = () => {
        if (source === audio) {
          audio = null;
          ctx.close();
          if (listen) listen.replaceChildren(icon('play'), '聞く');
          else panel.close();
        }
      };
      source.start();
    } catch {
      ctx.close();
      if (listen) listen.textContent = '再生不可';
      else setStatus('この区間の音声は保存されていないか、期限切れです。', true);
    } finally {
      if (listen) listen.disabled = false;
    }
  }
  async function match(t) {
    modal('同じ声の候補');
    const note = el('p', '端末内で比較中…');
    panel.append(note);
    const a = m,
      version = a.version,
      controller = new AbortController();
    const cancel = () => controller.abort();
    const signal = abort.signal;
    signal.addEventListener('abort', cancel, { once: true });
    panel.addEventListener(
      'close',
      () => {
        if (!note.isConnected || !panel.open) cancel();
      },
      { once: true },
    );
    try {
      const results = await MeetingVoice.match(a.id, t, visible().filter(hasAudio), controller.signal);
      if (!note.isConnected || m !== a || a.audioDeleted) return;
      note.textContent = results.length
        ? '声の特徴が近い発言です。内容を確認して選んでください。'
        : '比較できる発言がありません。話者名から手動で変更できます。';
      const selected = new Set();
      for (const r of results) {
        const row = visible().find((v) => v.id === r.id);
        if (!row) continue;
        const check = el('input');
        check.type = 'checkbox';
        const label = el('label', clock(row.start) + '　' + row.text);
        label.prepend(check);
        panel.append(label);
        check.onchange = () => {
          if (check.checked) selected.add(row);
          else selected.delete(row);
          apply.disabled = !selected.size;
        };
      }
      const apply = option(
        '選択した発言を変更',
        () => {
          if (m !== a || version !== m.version || m.audioDeleted) {
            setStatus('発言が更新されました。もう一度検索してください。');
            return;
          }
          assign([...selected], t.speaker);
        },
        'primary',
      );
      apply.disabled = true;
    } catch {
      note.textContent = '音声を比較できません。話者名から手動で変更できます。';
    } finally {
      signal.removeEventListener('abort', cancel);
    }
  }
  function syncJob() {
    const field = $('job');
    field.replaceChildren();
    if (!multi || !m) return;
    // 録音中の短いリクエストごとに画面の高さを変えない。
    if (job && usesGroq() && !finished()) return;
    if (usesGroq() && !m.audioDeleted && (m.groqError || (finished() && m.groqThrough < saved))) {
      if (job) field.textContent = '文字起こし中　' + clock(m.groqThrough) + ' / ' + clock(saved);
      else {
        const messages = {key:'Groq キーを確認してください。', quota:'Groq の利用上限です。', failed:'Groq に接続できませんでした。'};
        field.append(messages[m.groqError] || '文字起こしが未完了です。', button('再試行', () => analyse(true)));
      }
    } else if (job) field.textContent = 'Gemini で話者を解析中　' + clock(m.through) + ' / ' + clock(saved);
    else if (!m.audioDeleted && (m.bad || (finished() && m.through < saved))) {
      field.append(
        usesGroq() && !getKey() ? '話者分離には Gemini キーが必要です。' :
          compareModels || usesGroq() ? '話者の解析が未完了です。' : '未解析の音声があります。',
        button(compareModels ? '話者解析を再試行' : '解析を再試行', () => analyse(true)),
      );
    }
    if (generating) field.append(' 議事録を作成中…');
  }
  // Retain original live rows and IDs. Only use unambiguous matches automatically.
  function reconcile(a, items, end) {
    const boundary = a.through;
    const old = a.turns.filter((t) => t.start != null && t.end > boundary && t.start < end);
    const claimed = new Set();
    const normalize = (s) => s.normalize('NFKC').replace(/[\s\p{P}]/gu, '');
    // A single live line can span several speakers. Expand only lossless groups.
    const expanded = new Set();
    for (const row of old) {
      if (
        row.deleted ||
        row.manual ||
        row.assigned ||
        row.excluded ||
        row.speaker ||
        nodes.get(row)?.lastChild === document.activeElement ||
        a.history.some((h) => h.old.some((t) => t.id === row.id))
      )
        continue;
      const pieces = items.filter((x) => x.start >= row.start && x.end <= row.end);
      // Live の時刻は直前の確定から今回の受信まで。前半が欠けた場合は
      // 一意に一致する文の時間を先に絞り、空いた区間を通常の解析で補う。
      const phrase = normalize(row.original);
      if (a.engine !== 'groq' && phrase && pieces.length > 1) {
        const exact = pieces.filter((x) => normalize(x.text) === phrase);
        if (exact.length === 1 && !old.some((t) =>
          t !== row && t.start < exact[0].end && t.end > exact[0].start && normalize(t.original) === phrase
        )) {
          row.start = exact[0].start;
          row.end = exact[0].end;
          continue;
        }
      }
      if (
        pieces.length < 2 ||
        pieces.some((x) => expanded.has(x)) ||
        (a.engine === 'groq'
          ? pieces.map((x) => x.text).join('') !== row.original
          : normalize(pieces.map((x) => x.text).join('')) !== phrase)
      )
        continue;
      const rows = pieces.map((x) => {
        expanded.add(x);
        return turn(x.text, x.start, x.end);
      });
      const id = row.id,
        original = row.original;
      Object.assign(row, rows[0], { id, liveOriginal: original });
      a.turns.splice(a.turns.indexOf(row) + 1, 0, ...rows.slice(1));
      old.push(...rows.slice(1));
    }
    for (const item of items) {
      if (item.speaker && !a.names[item.speaker]) {
        const temp = addSpeaker();
        a.names[item.speaker] = a.names[temp];
        delete a.names[temp];
      }
      // Whisper の会議では Google の本文を挿入しない。話者は時刻で照合する。
      if (a.engine === 'groq') continue;
      const phrase = normalize(item.text);
      const matches = old.filter((t) => !claimed.has(t) && normalize(t.original) === phrase);
      const overlap = old.filter((t) => t.start < item.end && t.end > item.start);
      const row = matches.find((t) => overlap.includes(t));
      if (row) {
        claimed.add(row);
        if (!row.assigned && !row.deleted) row.speaker = item.speaker;
        if (!row.manual && !row.assigned && !row.deleted && !row.excluded) {
          row.start = item.start;
          row.end = item.end;
        }
        row.review ||= item.review;
      } else if (overlap.length) {
        for (const t of overlap) {
          if (t.deleted) continue;
          t.review = true;
          if (!t.alternative) t.alternative = item.text;
          else if (!t.alternative.split('\n').includes(item.text)) t.alternative += '\n' + item.text;
        }
      } else {
        const t = { ...turn(item.text, item.start, item.end), ...item };
        const index = a.turns.findIndex((v) => v.start != null && v.start > t.start);
        a.turns.splice(index < 0 ? a.turns.length : index, 0, t);
      }
    }
    for (const t of old) {
      if (t.speaker || t.deleted) continue;
      if (!t.assigned && !claimed.has(t)) t.speaker = MeetingAI.bestTurnLabel(t, items);
      if (a.engine !== 'groq' || !t.speaker || items.some(x =>
        x.start < t.end && x.end > t.start && (x.review || x.speaker !== t.speaker)
      )) t.review = true;
    }
    a.through = end;
    a.version++;
    if (a.minutes) a.stale = true;
  }
  async function whisperPass(a, signal) {
    // 端末保存済みの区間だけを順番に処理し、本文と再開位置を一緒に保存する。
    const valid = () => !signal.aborted && m === a && !a.audioDeleted &&
      (!a.expiresAt || a.expiresAt > Date.now());
    while (valid() && saved - a.groqThrough >= (finished() ? 1 : rate * 12)) {
      const start = a.groqThrough;
      const last = finished() && saved - start < rate * 22;
      const audio = await store.read(a.id, start, last ? saved : start + rate * 12);
      if (!valid()) return;
      const pcm = last ? audio : audio.subarray(0, MeetingAI.whisperCut(audio));
      const key = groqSettings()?.key;
      if (!key) throw Object.assign(Error('Groq'), {status:401});
      const rows = await MeetingAI.transcribeGroq({pcm, start, key, signal});
      if (!valid()) return;
      for (const row of rows) a.turns.push(turn(applyDict(tidy(row.text)), row.start, row.end));
      a.groqThrough = start + pcm.length;
      if (!a.speakerAnalysis) a.through = a.groqThrough;
      if (rows.length) {
        a.version++;
        if (a.minutes) a.stale = true;
      }
      if (!(await persist()) || !valid()) return;
      refresh();
    }
  }
  async function analyse(retry = false) {
    if (!m || !multi || m.audioDeleted || job) return;
    // 話者解析の失敗だけで、追記した区間の Groq 文字起こしまで止めない。
    const onlyText = m.bad && !retry;
    if (onlyText && (!usesGroq() || m.groqError || m.groqThrough >= saved)) return;
    const a = m,
      signal = abort.signal;
    job = uid();
    const id = job;
    if (!onlyText) a.bad = false;
    let transcribing = usesGroq();
    try {
      if (transcribing) {
        delete a.groqError;
        syncJob();
        await whisperPass(a, signal);
        if (signal.aborted || m !== a || !finished() || a.groqThrough < saved || !a.speakerAnalysis || onlyText) return;
        transcribing = false;
        if (!getKey()) throw Error('Gemini');
      }
      while (!signal.aborted && m === a) {
        // 追記前の解析が進行中でも、まだ本文のない区間には話者を割り当てない。
        if (usesGroq() && (!finished() || a.groqThrough < saved)) break;
        const [range] = MeetingAI.plan(saved, finished(), a.through, a.audioStart || 0);
        if (!range) break;
        syncJob();
        const pcm = await store.read(a.id, range.start, range.end);
        if (signal.aborted || m !== a || a.audioDeleted || (a.expiresAt && a.expiresAt <= Date.now())) return;
        const incoming = await MeetingAI.transcribe({ pcm, start: range.start, key: getKey(), signal });
        if (signal.aborted || m !== a || a.audioDeleted || (a.expiresAt && a.expiresAt <= Date.now())) return;
        const aligned = MeetingAI.align(
          visible().filter((t) => t.start != null),
          incoming,
          a.through,
        );
        reconcile(a, aligned, range.end);
        await persist();
        if (m === a) refresh();
      }
    } catch (error) {
      if (m === a && !signal.aborted) {
        a.bad = true;
        if (transcribing) {
          a.groqError = [401,403].includes(error.status) ? 'key' : error.status === 429 ? 'quota' : 'failed';
        } else {
          for (const t of visible()) if (!t.speaker && t.end > a.through) t.review = true;
        }
        persist();
        refresh();
      }
    } finally {
      if (job === id) {
        job = null;
        syncJob();
        if (!signal.aborted && m === a && usesGroq() && !a.groqError && !a.audioDeleted &&
            (!a.expiresAt || a.expiresAt > Date.now()) &&
            saved - a.groqThrough >= (finished() ? 1 : rate * 12)) analyse();
      }
    }
  }
  function jump(t) {
    tab = false;
    detach();
    refresh();
    nodes.get(t)?.scrollIntoView({ block: 'center' });
    nodes.get(t)?.querySelector('button')?.focus({ preventScroll: true });
  }
  $('transcript').onclick = () => {
    tab = false;
    refresh();
    for (const f of $('turns').querySelectorAll('textarea')) fit(f);
  };
  $('minutes').onclick = () => {
    tab = true;
    $('latest').hidden = true;
    refresh();
    paper.scrollTop = 0;
  };
  const groups = [
    ['decisions', '決定事項'],
    ['actions', '次にやること'],
  ];
  function detail(item) {
    if (!('due' in item)) return item.text;
    const owner = item.owner && voices().includes(item.owner) ? name(item.owner) : '未定';
    return item.text + '（担当 ' + owner + '、期限 ' + item.due + '）';
  }
  function summary() {
    const box = $('summary');
    box.replaceChildren();
    if (m.stale) box.append(el('p', '更新が必要です。担当者と根拠を確認してください。'));
    if (m.minutesError) box.append(el('p', m.minutesError));
    if (m.minutes)
      for (const [key, label] of groups) {
        box.append(el('h3', label));
        if (!m.minutes[key].length) box.append(el('p', '該当なし'));
        for (const item of m.minutes[key]) {
          const t = visible().find((t) => t.id === item.source && !t.excluded);
          box.append(
            el('p', detail(item)),
            t ? button('根拠の発言へ', () => jump(t)) : el('small', '根拠を要確認'),
            button('項目を編集', () =>
              ask(
                '議事録の項目',
                item.text,
                (value) => {
                  item.text = value;
                  item.manual = true;
                  persist();
                  summary();
                },
                true,
              ),
            ),
          );
        }
      }
    if (!generating)
      box.append(
        button(m.minutesError ? '再試行' : m.minutes ? '議事録を更新' : '議事録を作成', generate, 'primary'),
      );
    if (m.minutes || m.notes) box.append(el('h3', '手書きメモ'), el('p', m.notes || '再生成後も残ります。'));
    box.append(
      button('メモを編集', () =>
        ask(
          '手書きメモ',
          m.notes || '',
          (v) => {
            m.notes = v;
            persist();
            summary();
          },
          true,
        ),
      ),
    );
  }
  async function generate() {
    if (generating) return;
    if (!getKey()) { openSetup(); showPage('key'); return; }
    const a = m,
      v = a.version,
      signal = abort.signal;
    a.minutesError = '';
    generating = uid();
    const id = generating;
    refresh();
    try {
      const turns = visible()
        .filter((t) => !t.excluded)
        .map((t) => ({ ...t, name: t.speaker ? name(t.speaker) : '不明' }));
      const result = await MeetingAI.minutes({ turns, key: getKey(), model: modelFor('smart'), signal });
      if (m !== a || signal.aborted) return;
      if (a.version !== v) {
        a.minutesError = '発言が更新されました。再試行してください。';
        return;
      }
      // If a source disappears, preserve the user's wording in private notes.
      for (const [key] of groups) {
        for (const prior of (a.minutes?.[key] || []).filter((v) => v.manual)) {
          const options = result[key].filter((v) => v.source === prior.source);
          const unique = a.minutes[key].filter((v) => v.source === prior.source).length === 1;
          const next =
            unique && options.length === 1 && options[0].owner === prior.owner && options[0].due === prior.due
              ? options[0]
              : null;
          if (next) {
            next.text = prior.text;
            next.manual = true;
          } else a.notes = [a.notes, '手修正（要確認）　' + prior.text].filter(Boolean).join('\n');
        }
      }
      a.minutes = result;
      a.stale = false;
    } catch {
      if (!signal.aborted)
        a.minutesError = '作成できませんでした。発言内容、設定、通信と利用枠をご確認ください。';
    } finally {
      if (generating === id) {
        generating = null;
        persist();
        refresh();
      }
    }
  }
  function output() {
    if (!tab)
      return visible()
        .map(
          (t) =>
            [t.start == null ? '' : clock(t.start), name(t.speaker), t.review ? '要確認' : '']
              .filter(Boolean)
              .join('　') +
            '\n' +
            t.text,
        )
        .join('\n\n');
    if (m.stale) {
      setStatus('議事録を更新してから出力してください。', true);
      return '';
    }
    const parts = m.minutes
      ? groups.map(([k, title]) => title + '\n' + (m.minutes[k].map(detail).join('\n') || '該当なし'))
      : [];
    if (m.notes) parts.push('手書きメモ\n' + m.notes);
    return parts.join('\n\n');
  }
  function meetingCopyButton() {
    const b = els.copy.cloneNode(true);
    b.removeAttribute('id');
    b.classList.remove('copied');
    b.onclick = run(copySelected);
    return b;
  }
  async function copySelected(e) {
    const text = output();
    if (!text) {
      if (!tab || !m.stale) setStatus('コピーする内容がありません。');
      return;
    }
    const b = e.currentTarget;
    try {
      await navigator.clipboard.writeText(text);
      showCopied(b);
    } catch {
      resetCopyFeedback();
      setStatus('コピーできません。テキスト保存をお試しください。', true);
    }
  }
  function more() {
    modal('その他の操作');
    const flagged = visible().filter((t) => t.review);
    if (flagged.length)
      menuItem('flag', '要確認（' + flagged.length + '件）', () => reviewTurn(flagged[0], true), 'next');
    if (navigator.share)
      menuItem('share', '共有', () => {
        const text = output();
        if (text) return navigator.share({ text });
      });
    menuItem('save', 'テキストで保存', () => {
      const text = output();
      if (!text) return;
      const a = el('a');
      a.download = (tab ? '議事録' : '発言録') + '_' + stamp(true) + '.txt';
      a.href = URL.createObjectURL(new Blob([text], { type: 'text/plain;charset=utf-8' }));
      a.click();
      setTimeout(() => URL.revokeObjectURL(a.href), 30000);
    });
    menuItem('trash', '削除…', manageDelete, 'danger next');
  }
  function manageDelete() {
    modal('削除するものを選択', false, more);
    if (!m.audioDeleted)
      menuItem(
        'waveform',
        '音声を削除',
        () =>
          confirmAction(
            '音声だけを削除しますか？',
            '発言録と議事録は残ります。音声は復元できません。',
            async () => {
              const a = m;
              await store.removeAudio(a.id);
              if (a === m) forgetAudio();
            },
          ),
        'danger',
      );
    menuItem(
      'trash',
      '会議を削除',
      () =>
        confirmAction(
          'この会議を削除しますか？',
          '音声・発言録・議事録・履歴をすべて削除します。',
          async () => {
            const a = m;
            abort.abort();
            await store.remove(a.id);
            if (a === m) {
              release();
              await home(true);
            }
          },
        ),
      'danger',
    );
  }
  function forgetAudio() {
    discardPreview();
    stopPlayback();
    abort.abort();
    abort = new AbortController();
    job = generating = null;
    m.audioDeleted = true;
    m.expiresAt = null;
    m.warning = '音声は削除済みです。';
    saved = 0;
    if (panel.open) panel.close();
    refresh();
  }
  async function expire() {
    if (pairedTest) return;
    const ids = await store.expire();
    if (m && (ids.includes(m.id) || (m.expiresAt && m.expiresAt <= Date.now()))) forgetAudio();
  }
  document.addEventListener(
    'visibilitychange',
    run(async () => {
      if (document.hidden) {
        discardPreview();
        stopPlayback();
        flush();
        if (m) persist();
      } else await expire();
    }),
  );
  window.addEventListener('pagehide', () => {
    discardPreview();
    stopPlayback();
    if (state === 'recording' || state === 'connecting') stop(false);
    if (m) persist();
  });
  window.addEventListener('pageshow', run(expire));
  expire().catch(() => setStatus('会議の保存領域を開けませんでした。', true));
  restored.then((ok) => {
    if (ok && els.editor.value && !solo) saveSolo(els.editor.value);
  });
  if (pairedTest) {
    document.body.classList.add('pairedTest');
    $('people').hidden = true;
  }
  else if (params.get('mic') === 'check') checkMicrophone();
  else if (compareModels && ['1','listen','file'].includes(params.get('notes'))) run(comparisonNotes)();
  return {
    countPairSend() { if (pair) pair.sent++; },
    discardPair() { pair = null; },
    showPair,
    captureLive(text, tentative) {
      if (!m || m.segments.length !== 1 || m.samples > rate * 60 || document.hidden) return;
      const model = modelFor('live') === DEFAULT_MODELS.live ? 'Live 1' : modelFor('live');
      liveClip = { id: m.id, samples: m.samples, text, tentative, model };
    },
    saveDraft(text) {
      // The mirror and its owner must follow the same tab when switching notes.
      try {
        remember(text);
      } catch {
        setStatus('下書きを保存できませんでした。', true);
      }
      saveSolo(text);
    },
    begin: run(begin),
    cancel,
    ready,
    pcm,
    flush,
    commit,
    draft,
    stopped,
    tick,
    render: renderSession,
    rotate: (old) => {
      old.endSample = m.samples;
      flush();
    },
    multi: () => multi,
    usesGroq,
    pickup: () => pickup,
    filters: () => allowFilters ? {...filters} : null,
    offline: () => {
      disconnected = true;
      flush();
      tick();
    },
    online: (s, backlogSamples) => {
      if (multi && backlogSamples) {
        s.started = true;
        s.connection = uid();
        s.first = m.samples - backlogSamples;
      }
      disconnected = false;
      tick();
    },
  };
})();
render();
