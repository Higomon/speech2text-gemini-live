// マイク音声（端末のサンプルレート）を 16 kHz・16bit PCM に変換し、約 100 ms ごとに送る
class PcmWorklet extends AudioWorkletProcessor {
  constructor(options) {
    super();
    this.rawMic = options?.processorOptions?.rawMic;
    this.acc = 0;   // 平均を取るための合計
    this.n = 0;     // 合計に入れたサンプル数
    this.pos = 0;   // 整数で位相を累積し44.1kHzでも丸め誤差を防ぐ
    this.block = new Float32Array(1600);
    this.limits = new Float32Array(1600);
    this.gain = 1;
    this.noise = .001;
    this.activeBlocks = 0;
    this.len = 0;
  }
  // 既存の100ms単位で補正。通常音量は等倍、弱い入力も最大4倍まで。
  sendBlock() {
    const x = this.block;
    if (this.rawMic) {
      const pcm = Int16Array.from(x, s => s < 0 ? s * 0x8000 : s * 0x7fff);
      this.port.postMessage(pcm.buffer, [pcm.buffer]);
      return;
    }
    let power = 0, peak = 0;
    for (let i = 0; i < x.length; i++) {
      power += x[i] * x[i];
      peak = Math.max(peak, Math.abs(x[i]));
    }
    const rms = Math.sqrt(power / x.length);
    // 背景音の目安。静かになったら速く、音が続いたらゆっくり追従。
    this.noise += (rms - this.noise) * (rms < this.noise ? .4 : this.activeBlocks ? .001 : .008);
    const active = rms > Math.max(.002, this.noise * 2) && peak > rms * 1.6;
    this.activeBlocks = active ? this.activeBlocks + 1 : 0;
    const target = this.activeBlocks >= 2 ? Math.max(1, Math.min(4, .035 / rms)) : 1;
    const next = target > this.gain ? this.gain + .18 * (target - this.gain) : target;

    // ピークの直前から増幅を抑える。等倍の原音は削らない。
    let limit = 4;
    for (let i = x.length - 1; i >= 0; i--) {
      limit = Math.min(limit + .025, Math.max(1, .94 / Math.abs(x[i])));
      this.limits[i] = limit;
    }
    const out = new Int16Array(x.length);
    const ramp = next < this.gain ? 160 : x.length;
    const start = this.gain;
    for (let i = 0; i < x.length; i++) {
      const desired = start + (next - start) * Math.min(1, (i + 1) / ramp);
      this.gain = Math.min(desired, this.limits[i], this.gain + .002);
      const s = x[i] * this.gain;
      out[i] = s < 0 ? s * 0x8000 : s * 0x7fff;
    }
    this.port.postMessage(out.buffer, [out.buffer]);
  }
  process(inputs) {
    const ch = inputs[0] && inputs[0][0];
    if (!ch) return true;
    for (let i = 0; i < ch.length; i++) {
      this.acc += ch[i];
      this.n++;
      this.pos += 16000;
      if (this.pos >= sampleRate) {
        this.pos -= sampleRate;
        const s = Math.max(-1, Math.min(1, this.acc / this.n));
        this.block[this.len++] = s;
        this.acc = 0;
        this.n = 0;
        if (this.len === this.block.length) {
          this.sendBlock();
          this.len = 0;
        }
      }
    }
    return true;
  }
}
registerProcessor('pcm-worklet', PcmWorklet);
