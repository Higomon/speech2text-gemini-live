// 会議の保存先。時刻の単位は日時がミリ秒、PCM の範囲が 16 kHz のサンプル番号 [start, end)。
// 一覧と音声の読み書きでは、本文・話者・取り消し履歴を読み込まない。
window.MeetingStore = (() => {
  'use strict';
  let opening;

  function open() {
    if (!opening) {
      opening = new Promise((resolve, reject) => {
        const req = indexedDB.open('s2t-trial54-meetings', 1);
        req.onupgradeneeded = () => {
          const db = req.result;
          db.createObjectStore('meta', { keyPath: 'id' });
          db.createObjectStore('content', { keyPath: 'id' });
          db.createObjectStore('pcm', { keyPath: ['id', 'start'] });
        };
        req.onerror = () => reject(req.error);
        req.onsuccess = () => {
          const db = req.result;
          db.onversionchange = () => { db.close(); opening = null; };
          db.onclose = () => { opening = null; };
          resolve(db);
        };
      }).catch(error => { opening = null; throw error; });
    }
    return opening;
  }

  function result(request) {
    return new Promise((resolve, reject) => {
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
  }

  // 各要求の success 時点では容量不足などでロールバックし得る。完了通知まで待つ。
  // action 内で待つのは、同じトランザクションで発行した IDB 要求だけ。
  async function transaction(names, mode, action) {
    const db = await open();
    const tx = db.transaction(names, mode);
    const done = new Promise(resolve => {
      tx.oncomplete = () => resolve(null);
      tx.onabort = () => resolve(tx.error || new DOMException('保存を中断しました', 'AbortError'));
    });
    let value;
    try {
      value = await action(...names.map(name => tx.objectStore(name)));
    } catch (error) {
      try { tx.abort(); } catch { /* 要求の失敗で既に中止された場合 */ }
      await done;
      throw error;
    }
    const error = await done;
    if (error) throw error;
    return value;
  }

  const allAudio = id => IDBKeyRange.bound([id, 0], [id, Infinity]);
  const expired = row => row.expiresAt != null && row.expiresAt <= Date.now();

  async function required(meta, id) {
    const row = await result(meta.get(id));
    if (!row) throw new DOMException('会議がありません', 'NotFoundError');
    return row;
  }

  function requireAudio(row) {
    if (row.audioDeleted || expired(row)) {
      throw new DOMException('音声は削除済みか期限切れです', 'NotFoundError');
    }
  }

  function clearAudio(meta, pcm, row) {
    pcm.delete(allAudio(row.id));
    row.audioDeleted = true;
    row.expiresAt = null;
    row.saved = 0;
    row.next = 0;
    meta.put(row);
  }

  // 本文は JSON データ。入力時に複製し、保存待ちの間の編集と切り離す。
  // 音声・一時的な照合結果・認証情報は取り消し履歴にも残さない。
  const transient = /^(?:.*api_?key|pcm|audioData|voiceFeatures|embeddings?|candidates)$/i;
  async function write(meeting, create, resume = false) {
    const copy = JSON.parse(JSON.stringify(meeting, (key, value) =>
      transient.test(key) ? undefined : value));
    const { id, title, createdAt, status, samples, expiresAt, audioDeleted, ...content } = copy;
    return transaction(['meta', 'content', 'pcm'], 'readwrite', async (meta, body, pcm) => {
      // save は既存レコードに限定。削除後の遅延応答で会議を再作成しない。
      const row = create ? { id, next: 0, saved: 0 } : await required(meta, id);
      // 「続けて録音」でマイクが起動した時だけ、最終停止からの保存期限を設定し直す。
      if (resume) {
        if (row.status !== 'finished' || status !== 'recording' || samples !== row.samples)
          throw new Error('録音の再開位置が変わりました');
        if (row.audioDeleted || expired(row)) {
          if (copy.audioStart !== samples) throw new Error('保存音声が期限切れです');
          clearAudio(meta, pcm, row);
          // 削除済みの区間を復元せず、発言時刻は以前の末尾から続ける。
          row.saved = samples;
          row.audioDeleted = false;
        }
        if (row.saved !== samples) throw new Error('音声の末尾が一致しません');
        row.expiresAt = null;
      }
      // 解析の遅延応答や取り消しでは終了時に決まった期限を延長しない。
      row.expiresAt = row.expiresAt == null ? expiresAt ?? null : Math.min(row.expiresAt, expiresAt ?? Infinity);
      Object.assign(row, { title, createdAt, status, samples });
      if (copy.kind === 'solo') row.kind = 'solo';
      else if (copy.turns) {
        row.speakerCount = new Set(copy.turns.filter(t => !t.deleted && t.speaker).map(t => t.speaker)).size;
      }
      const deleted = row.audioDeleted || audioDeleted || expired(row);
      if (create) {
        row.audioDeleted = Boolean(deleted);
        if (row.audioDeleted) row.expiresAt = null;
        meta.add(row);
      } else if (deleted) {
        clearAudio(meta, pcm, row);
      } else {
        meta.put(row);
      }
      body.put({ id, ...content });
    });
  }

  function get(id) {
    return transaction(['meta', 'content'], 'readonly', async (meta, body) => {
      const row = await result(meta.get(id));
      if (!row) return undefined;
      const { saved, next, ...fields } = row;
      return { ...await result(body.get(id)), ...fields };
    });
  }

  function list() {
    return transaction(['meta'], 'readonly', async meta => {
      const rows = await result(meta.getAll());
      return rows.filter(row => row.kind !== 'solo').sort((a, b) => b.createdAt - a.createdAt)
        .map(({ id, title, createdAt, status, samples, audioDeleted }) =>
          ({ id, title, createdAt, status, samples, audioDeleted }));
    });
  }

  // 過去の会議は人数の記録がなければ「会議」とだけ表示する。
  function notes() {
    return transaction(['meta'], 'readonly', async meta => {
      const rows = await result(meta.getAll());
      return rows.filter(row => row.status !== 'new')
        .sort((a, b) => b.createdAt - a.createdAt)
        .map(({ id, kind, title, createdAt, status, samples, saved, audioDeleted, speakerCount }) =>
          ({ id, kind, title, createdAt, status, speakerCount,
             samples: !audioDeleted && status !== 'finished' ? saved : samples }));
    });
  }

  async function append(id, start, pcm, sessionId) {
    if (!(pcm instanceof Int16Array) || !pcm.length) throw new TypeError('PCM が不正です');
    const data = pcm.slice();
    return transaction(['meta', 'pcm'], 'readwrite', async (meta, chunks) => {
      const row = await required(meta, id);
      requireAudio(row);
      if (start !== row.saved) throw new RangeError('保存済みの音声と連続していません');
      const end = start + data.length;
      // 音声と末尾を同時に確定する。本文の保存が遅れても最終保存位置を復元できる。
      chunks.add({ id, start, end, sequence: row.next++, sessionId, data });
      row.saved = end;
      meta.put(row);
      return end;
    });
  }

  function length(id) {
    return transaction(['meta'], 'readonly', async meta => {
      const row = await result(meta.get(id));
      return !row || expired(row) ? 0 : row.saved;
    });
  }

  function read(id, start, end) {
    return transaction(['meta', 'pcm'], 'readonly', async (meta, chunks) => {
      const row = await required(meta, id);
      requireAudio(row);
      if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) ||
          start < 0 || end < start || end > row.saved) {
        throw new RangeError('音声が保存範囲外です');
      }
      const data = new Int16Array(end - start);
      if (start === end) return data;
      // 右端を含む区間から逆向きに走査。先頭が区間の途中でも余計な音声を読み込まない。
      const range = IDBKeyRange.bound([id, 0], [id, end], false, true);
      const cursor = chunks.openCursor(range, 'prev');
      let remaining = end;
      while (remaining > start) {
        const item = await result(cursor);
        const part = item?.value;
        if (!part || part.end < remaining || part.start >= remaining ||
            part.end - part.start !== part.data.length || (remaining !== end && part.end !== remaining)) {
          throw new RangeError('保存した音声に欠損があります');
        }
        const from = Math.max(start, part.start);
        data.set(part.data.subarray(from - part.start, remaining - part.start), from - start);
        remaining = from;
        if (remaining > start) item.continue();
      }
      requireAudio(row);
      return data;
    });
  }

  function remove(id) {
    return transaction(['meta', 'content', 'pcm'], 'readwrite', (meta, body, pcm) => {
      pcm.delete(allAudio(id));
      body.delete(id);
      meta.delete(id);
    });
  }

  function removeAudio(id) {
    return transaction(['meta', 'pcm'], 'readwrite', async (meta, pcm) => {
      clearAudio(meta, pcm, await required(meta, id));
    });
  }

  function expire() {
    return transaction(['meta', 'pcm'], 'readwrite', async (meta, pcm) => {
      // WebKit の一部環境で、値を null に更新した直後に期限インデックスが旧行を返す。
      const due = (await result(meta.getAll())).filter(expired);
      for (const row of due) clearAudio(meta, pcm, row);
      return due.map(row => row.id);
    });
  }

  async function capacity() {
    // 見積もりを取得できない環境でも、実際の書き込みエラーは呼び出し元へ返す。
    try {
      const info = await navigator.storage?.estimate?.();
      const free = info?.quota - info?.usage;
      if (Number.isFinite(free)) return Math.max(0, free);
    } catch { /* プライベートブラウズなど */ }
    return Infinity;
  }

  return {
    create: meeting => write(meeting, true),
    resume: meeting => write(meeting, false, true),
    save: meeting => write(meeting, false),
    get, list, notes, append, read, length, remove, removeAudio, expire, capacity
  };
})();
