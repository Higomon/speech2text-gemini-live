'use strict';
// 編集前後を端末内で比較する。入力中のかなや変換候補は見ない。
const correctionWords = (() => {
  const segmenter = typeof Intl.Segmenter === 'function'
    ? new Intl.Segmenter('ja', {granularity:'word'}) : null;
  const key = word => word.normalize('NFKC').toLowerCase();
  const kana = /^[ぁ-ゖァ-ヺー]+$/u;
  const latin = /^[A-Za-z][A-Za-z0-9-]*$/;
  const katakana = /^[ァ-ヺー]+$/u;
  const ignored = new Set('これ それ あれ こちら そこ こと もの よう ため です ます する した いる ある ない なる ください 今日 明日 昨日 午前 午後 来週 今週 先週 来年 今年 去年 今月 来月 先月 月曜 火曜 水曜 木曜 金曜 土曜 日曜 the and for that this'.split(' '));

  function tokens(text) {
    const result = [];
    // カタカナの製品名や英数字の型番が複数の語に分割されないようにする。
    const parts = text.match(/https?:\/\/[^\s]+|[\w.+-]+@[\w.-]+|[ァ-ヺー]+|[A-Za-z0-9_-]+|[^ァ-ヺーA-Za-z0-9_\s-]+|-/gu) || [];
    for (const part of parts) {
      if (/^[A-Za-z0-9_ァ-ヺー-]/u.test(part)) result.push(part);
      else if (segmenter) {
        for (const it of segmenter.segment(part)) result.push(it.segment);
      } else result.push(...part.match(/[一-龯々]+|[ぁ-ゖ]+|./gu));
    }
    return result;
  }

  function similar(a, b) {
    if (!a || !b || a === b || a.length > 40 || b.length > 40 || ignored.has(key(a)) || ignored.has(key(b))) return false;
    if (!/^[\p{L}\p{M}0-9ー々-]+$/u.test(a) || !/^[\p{L}\p{M}0-9ー々-]+$/u.test(b)) return false;
    if (!/\p{L}/u.test(a) || !/\p{L}/u.test(b) || /^[ぁ-ゖー]+$/u.test(b)) return false;
    if (b.length < (latin.test(b) ? 3 : 2) || a.length < 2) return false;
    if (/^AIza|^sk-|^gh[pousr]_|^[\w-]{26,}$/i.test(b)) return false;
    // 読みから表記への変換は文字単位の距離では判断できない。
    if (kana.test(a) && (latin.test(b) || /^[一-龯々]+$/u.test(b) || (katakana.test(b) && !katakana.test(a)))) return true;
    if (latin.test(a) && katakana.test(b)) return true;
    const x = key(a), y = key(b);
    if (x === y) return latin.test(b) && a.toLowerCase() === b.toLowerCase();
    if (x.replace(/[0-9]/g, '') === y.replace(/[0-9]/g, '')) return false;
    const row = Array.from({length:y.length + 1}, (_, j) => j);
    for (let i = 1; i <= x.length; i++) {
      let prev = row[0];
      row[0] = i;
      for (let j = 1; j <= y.length; j++) {
        const above = row[j];
        row[j] = Math.min(above + 1, row[j-1] + 1, prev + Number(x[i-1] !== y[j-1]));
        prev = above;
      }
    }
    return row[y.length] <= 0.65 * Math.max(x.length, y.length);
  }

  return (before, after, existing) => {
    if (!before || !after || before === after) return [];
    const a = tokens(before), b = tokens(after);
    // 一致する両端を外し、残った範囲の共通語を手掛かりに修正箇所を対応付ける。
    let start = 0, endA = a.length, endB = b.length;
    while (start < endA && start < endB && a[start] === b[start]) start++;
    while (endA > start && endB > start && a[endA-1] === b[endB-1]) { endA--; endB--; }
    const m = endA-start, n = endB-start;
    if (!m || !n || m*n > 500000 || Math.max(m,n) > 2500) return [];
    const lengths = Array.from({length:m+1}, () => new Uint16Array(n+1));
    for (let i=m-1; i>=0; i--) for (let j=n-1; j>=0; j--) {
      lengths[i][j] = a[start+i] === b[start+j] ? 1+lengths[i+1][j+1]
        : Math.max(lengths[i+1][j], lengths[i][j+1]);
    }
    const seen = new Set(existing.map(key));
    const words = [];
    let i=0, j=0, changes=0;
    while (i<m && j<n) {
      if (a[start+i] === b[start+j]) { i++; j++; continue; }
      const left=i, right=j;
      while (i<m || j<n) {
        if (i<m && j<n && a[start+i] === b[start+j]) break;
        if (j===n || (i<m && lengths[i+1][j] >= lengths[i][j+1])) i++;
        else j++;
      }
      if (i===left || j===right) continue; // 追記・削除
      if (++changes > 5) return [];
      const from = a.slice(start+left,start+i).join('');
      const to = b.slice(start+right,start+j).join('');
      // 人名の一文字だけが別の単語として分割された場合も、姓名の表記を比較する。
      const shortName = /^[一-龯々髙]{2,4}$/u;
      if (i-left > 1 && !kana.test(from) && !shortName.test(from)) continue;
      if (j-right > 1 && !shortName.test(to)) continue;
      if (!seen.has(key(to)) && similar(from,to)) {
        words.push(to);
        seen.add(key(to));
      }
    }
    return words;
  };
})();
