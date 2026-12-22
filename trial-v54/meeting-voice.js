// 端末内の候補検索。声の高さと周波数分布が似た発言を人が聞き直すための目安。
// 本人認証や自動統合には使わない。音声や特徴量をキャッシュしない。
window.MeetingVoice = (() => {
  'use strict';
  const rate = 16000;
  const frameSize = 384; // 8 kHz に間引いた48 ms
  const bands = [2, 5, 8, 11, 15, 20, 26, 33, 41, 51, 63, 78, 96, 116];
  const coeff = Array.from({length:116}, (_, i) => 2 * Math.cos(Math.PI * i / 128));
  const windowFn = Array.from({length:256}, (_, i) => 0.5 - 0.5 * Math.cos(2 * Math.PI * i / 255));
  const median = data => data.sort((a,b) => a-b)[Math.floor(data.length / 2)];

  function pitch(frame) {
    // 正規化した自己相関から周期を推定。倍音を拾いにくくするため、強い山のうち最初を使う。
    const correlation = new Float64Array(126);
    let best = 0;
    for (let lag = 20; lag <= 125; lag++) {
      let ab = 0, aa = 0, bb = 0;
      for (let i = 0; i < 256; i++) {
        const a = frame[i], b = frame[i + lag];
        aa += a*a;
        bb += b*b;
        ab += a*b;
      }
      correlation[lag] = ab / (Math.sqrt(aa*bb) || 1);
      best = Math.max(best, correlation[lag]);
    }
    if (best < 0.6) return 0;
    for (let lag = 21; lag < 125; lag++) {
      const c = correlation[lag];
      if (c >= best * 0.92 && c >= correlation[lag-1] && c > correlation[lag+1]) return 8000 / lag;
    }
    return 0;
  }

  function spectrum(frame) {
    // Goertzel 法で帯域別の対数パワーを求め、マイクのゲイン差を除く。
    const x = new Float64Array(256);
    for (let i = 0; i < x.length; i++) x[i] = frame[i+64] * windowFn[i];
    const logs = [];
    for (let k = 1; k < bands.length; k++) {
      let energy = 0;
      for (let bin = bands[k-1]; bin < bands[k]; bin++) {
        let last = 0, before = 0;
        const c = coeff[bin];
        for (let i = 0; i < x.length; i++) {
          const value = x[i] + c*last - before;
          before = last;
          last = value;
        }
        energy += last*last + before*before - c*last*before;
      }
      logs.push(Math.log(Math.max(1, energy)));
    }
    const mean = logs.reduce((x,y) => x+y, 0) / logs.length;
    return logs.map(n => n - mean);
  }

  async function features(id, turn, signal) {
    signal?.throwIfAborted();
    const span = Math.min(3 * rate, turn.end - turn.start);
    const start = turn.start + Math.floor((turn.end - turn.start - span) / 2);
    const pcm = await MeetingStore.read(id, start, start + span);
    signal?.throwIfAborted();
    const frames = [];
    for (let i = 0; i < 32; i++) {
      const offset = Math.floor(i * (pcm.length - 2*frameSize - 1) / 31);
      const data = new Float64Array(frameSize);
      let sum = 0;
      for (let j = 0; j < frameSize; j++) {
        const n = offset + 2*j;
        data[j] = (pcm[n] + 2*pcm[n+1] + pcm[n+2]) / 4;
        sum += data[j];
      }
      let energy = 0;
      for (let j = 0; j < frameSize; j++) {
        data[j] -= sum/frameSize;
        energy += data[j] * data[j];
      }
      frames.push({data, energy});
    }
    const threshold = Math.max(32*32*frameSize, ...frames.map(f => f.energy * 0.01));
    const pitches = [], spectra = [];
    for (const frame of frames) {
      if (frame.energy < threshold) continue;
      const hz = pitch(frame.data);
      if (!hz) continue;
      pitches.push(hz);
      spectra.push(spectrum(frame.data));
    }
    if (pitches.length < 6) return null;
    return {
      hz: median(pitches),
      shape: spectra[0].map((_,i) => spectra.reduce((s,v) => s+v[i], 0) / spectra.length)
    };
  }

  function similarity(a, b) {
    const octaves = Math.log2(a.hz / b.hz);
    const diff = a.shape.reduce((s, n, i) => s + (n-b.shape[i])**2, 0) / a.shape.length;
    return Math.exp(-5 * octaves**2 - diff/2);
  }

  function eligible(id, turns) {
    // もう一方の行が要確認でも重複そのものを除外する。
    const timed = turns.filter(t => !t.deleted && (!t.meetingId || t.meetingId === id) &&
      Number.isSafeInteger(t.start) && Number.isSafeInteger(t.end) && t.start >= 0 && t.end > t.start)
      .sort((a,b) => a.start - b.start);
    let latestEnd = 0;
    return timed.filter((t,i) => {
      const overlaps = latestEnd > t.start || timed[i+1]?.start < t.end;
      latestEnd = Math.max(latestEnd, t.end);
      return !overlaps && !t.review && t.speaker != null && t.end - t.start >= rate;
    });
  }

  async function match(id, target, turns, signal) {
    signal?.throwIfAborted();
    const source = eligible(id, turns);
    const selected = source.find(t => t.id === target.id);
    if (!selected) return [];
    const reference = await features(id, selected, signal);
    if (!reference) return [];
    const results = [];
    for (const t of source) {
      if (t.id === selected.id || t.speaker === selected.speaker) continue;
      const candidate = await features(id, t, signal);
      if (!candidate) continue;
      const score = similarity(reference, candidate);
      if (score >= 0.65) results.push({id:t.id, score});
    }
    if (!await MeetingStore.length(id)) return [];
    signal?.throwIfAborted();
    return results.sort((a,b) => b.score - a.score).slice(0, 5);
  }

  // 診断用。広めの音声から、同じ周波数で鳴り続ける成分を引く。
  // 20msの正弦窓を10msずつずらす。前半を前の窓の後半と加算するので遅延は10ms。
  function roomFilter() {
    const n = 512, hop = 160, half = n / 2;
    const real = new Float64Array(n), imag = new Float64Array(n);
    const previous = new Float64Array(hop), tail = new Float64Array(hop);
    const win = Float64Array.from({length:2*hop}, (_,i) => Math.sin(Math.PI*(i+.5)/(2*hop)));
    const cos = Float64Array.from({length:half}, (_,i) => Math.cos(2*Math.PI*i/n));
    const sin = Float64Array.from({length:half}, (_,i) => Math.sin(2*Math.PI*i/n));
    const reverse = new Uint16Array(n);
    for (let i=1; i<n; i++) reverse[i] = (reverse[i>>1]>>1) | ((i&1)*half);
    function fft(direction) {
      for (let i=0; i<n; i++) {
        const j = reverse[i];
        if (i>=j) continue;
        const r = real[i], s = imag[i];
        real[i]=real[j]; real[j]=r; imag[i]=imag[j]; imag[j]=s;
      }
      for (let width=1; width<n; width*=2) {
        for (let start=0; start<n; start+=2*width) {
          for (let i=start, k=0; i<start+width; i++, k+=half/width) {
            const j=i+width, c=cos[k], s=direction*sin[k];
            const r=c*real[j]-s*imag[j], im=c*imag[j]+s*real[j];
            real[j]=real[i]-r; imag[j]=imag[i]-im;
            real[i]+=r; imag[i]+=im;
          }
        }
      }
    }
    const power = new Float64Array(half+1), noise = new Float64Array(half+1);
    const gains = new Float64Array(half+1).fill(1);
    function suppress() {
      fft(-1);
      for (let k=0; k<=half; k++) {
        const p = real[k]**2 + imag[k]**2;
        power[k] += .4 * (p-power[k]);
        // 立ち上がりを雑音に取り込まない。静かな区間には速く追従する。
        if (noise[k] < 1) noise[k] = power[k];
        const delta = power[k]-noise[k];
        // 2～4kHzから徐々に、定常的な高域ノイズの短い揺れを追いすぎないようにする。
        const high = Math.max(0, Math.min(1, (k-64)/64));
        noise[k] += delta < 0 ? (.22-.12*high)*delta : (.035+.014*high)*Math.min(delta, noise[k]+1);
        const ratio = power[k] / (noise[k]+1e-6);
        // 雑音より強く変化する弱い帯域のみ、最大約3.2dB補う。
        const boost = 1 + (.44-.12*high) * Math.min(1, Math.max(0, (ratio-3)/4)) / (1 + power[k]/1e9);
        const target = Math.max(.23-.11*high, boost*(1-(1.75+.4*high)/Math.max(1,ratio)));
        gains[k] += (target>gains[k] ? .8 : .22)*(target-gains[k]);
      }
      for (let k=0; k<=half; k++) {
        const gain = .5*gains[k] + .25*(gains[Math.max(0,k-1)]+gains[Math.min(half,k+1)]);
        real[k]*=gain; imag[k]*=gain;
        if (k>0 && k<half) { real[n-k]=real[k]; imag[n-k]=-imag[k]; }
      }
      fft(1);
    }
    return (pcm) => {
      const output = new Int16Array(pcm.length);
      for (let offset=0; offset<pcm.length; offset+=hop) {
        real.fill(0); imag.fill(0);
        for (let i=0; i<hop; i++) {
          real[i]=previous[i]*win[i];
          previous[i]=pcm[offset+i];
          real[i+hop]=previous[i]*win[i+hop];
        }
        suppress();
        for (let i=0; i<hop; i++) {
          const y = tail[i]+real[i]*win[i]/n;
          output[offset+i] = Math.round(Math.min(32767,Math.max(-32768,y)));
          tail[i] = real[i+hop]*win[i+hop]/n;
        }
      }
      return output;
    };
  }
  // 診断用。80Hz処理済みの16kHz PCMに2次のハイパスを追加。
  function lowCut(hz) {
    const k = Math.tan(Math.PI * hz / 16000);
    const b = 1 / (1 + Math.SQRT2 * k + k*k);
    const a1 = 2 * (k*k - 1) * b, a2 = (1 - Math.SQRT2 * k + k*k) * b;
    let z1 = 0, z2 = 0;
    return pcm => {
      const out = new Int16Array(pcm.length);
      for (let i=0; i<pcm.length; i++) {
        const x = b*pcm[i], y = x+z1;
        z1 = z2 - 2*x - a1*y;
        z2 = x - a2*y;
        out[i] = Math.max(-32768, Math.min(32767, Math.round(y)));
      }
      return out;
    };
  }
  return { match, roomFilter, lowCut };
})();
