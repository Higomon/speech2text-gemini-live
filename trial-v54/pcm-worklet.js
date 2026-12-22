// 机上の1台で収録する会議用。既に溜めた100msの中で先読みし、送信を遅らせない。
class RoomLevel {
  constructor(systemGain) {
    this.maxGain = systemGain ? 10 : 18;
    this.wideMax = systemGain ? 32 : 48;
    this.weakVoiceMax = systemGain ? this.wideMax : 192;
    this.mode = 'auto';
    this.foreground = 0;
    this.gain = 1;
    this.floor = .0005;
    this.hold = 0;
    // 16 kHz に変換後、机の振動などの低域を抑える 80 Hz のハイパス。
    const k = Math.tan(Math.PI * 80 / 16000);
    this.b = 1 / (1 + Math.SQRT2 * k + k * k);
    this.a1 = 2 * (k * k - 1) * this.b;
    this.a2 = (1 - Math.SQRT2 * k + k * k) * this.b;
    this.z1 = this.z2 = 0;
  }
  adjust(x, limits) {
    // 10ms ごとの実効値。単発の打音を声と誤認しにくくするため上位2区間を除く。
    let low = Infinity, top = 0, second = 0, level = 0;
    for (let j = 0; j < x.length; j += 160) {
      let power = 0;
      for (let i = j; i < j + 160; i++) {
        const input = this.b * x[i];
        const y = input + this.z1;
        this.z1 = this.z2 - 2 * input - this.a1 * y;
        this.z2 = input - this.a2 * y;
        x[i] = y;
        power += y * y;
      }
      const rms = Math.sqrt(power / 160);
      low = Math.min(low, rms);
      level = Math.max(level, Math.min(second, rms));
      second = Math.max(second, Math.min(top, rms));
      top = Math.max(top, rms);
    }

    // 声の立ち上がりから補正し、母音が続く間も急に戻さない。無音を切り捨てない。
    const wide = this.mode === 'wide';
    const aboveNoise = level > Math.max(.00006, 1.5 * Math.min(this.floor, low));
    const speech = aboveNoise && level > low * 1.45;
    this.hold = speech ? 3 : Math.max(0, this.hold - 1);
    const active = aboveNoise && this.hold > 0;
    // 大きな声が続いても、それを次の話者の環境音と見なさない。
    const ambient = Math.min(low, .012);
    const rate = ambient < this.floor * .25 ? .9 : ambient < this.floor ? .5 : active ? .001 : .25;
    this.floor += rate * (ambient - this.floor);
    // 「広め」の低入力時だけ余裕を持たせる。一定音・無音では従来の上限を保つ。
    const ceiling = wide ? (active ? this.weakVoiceMax : this.wideMax) : this.maxGain;
    const cap = Math.min(ceiling, Math.max(1, (wide ? .012 : .008) / Math.max(.00004, this.floor)));
    this.foreground = Math.max(this.foreground * .975, Math.min(level, .15));
    // 小声だけを持ち上げる。近い声は圧縮し、休止時は徐々に等倍へ戻す。
    let target = 1;
    if (level > .07) target = Math.sqrt(.07 / level);
    else if (wide) {
      // 遠い声は背景音との区別がつかなくても増幅する。環境音の推定値で上限を絞る。
      target = Math.min(cap, .07 / Math.max(level, .0001));
    } else if (active && this.mode === 'auto') {
      // 近くの話者の直後でも、次の小さな声を独立して扱う。
      target = Math.min(cap, Math.max(1, .05 / level));
    }
    if (this.mode === 'near') {
      // 距離や音源の種類は判別できないため、小さい音だけを滑らかに減衰。
      const threshold = Math.max(.018, this.foreground * .2, Math.min(.04, this.floor * 3));
      const t = Math.min(1, Math.max(0, (level / threshold - .45) / .55));
      target *= .015 + .985 * t * t * (3 - 2 * t);
    }

    // 突発音には直前からゲインを下げ、次の声まで音量が沈まないよう短く復帰。
    let limit = ceiling;
    for (let i = x.length - 1; i >= 0; i--) {
      limit = Math.min(limit + Math.max(.12, limit * .016), .92 / Math.abs(x[i]));
      limits[i] = limit;
    }
    const speed = this.mode === 'near' || level > .07 ? .02 : (wide || active) ? .006 : .0014;
    for (let i = 0; i < x.length; i++) {
      this.gain = Math.min(limits[i], this.gain + speed * (target - this.gain));
      x[i] *= this.gain;
    }
  }
}

// マイク音声（端末のサンプルレート）を 16 kHz・16bit PCM に変換し、約 100 ms ごとに送る
class PcmWorklet extends AudioWorkletProcessor {
  constructor(options) {
    super();
    this.rawMic = options?.processorOptions?.rawMic;
    this.debug = options?.processorOptions?.debug;
    if (options?.processorOptions?.compare) {
      this.comparison = ['auto', 'wide'].map(mode => {
        const level = new RoomLevel(options.processorOptions.systemGain);
        level.mode = mode;
        return level;
      });
    } else if (options?.processorOptions?.room && !this.rawMic) {
      this.room = new RoomLevel(options.processorOptions.systemGain);
      this.room.mode = options.processorOptions.pickup || 'auto';
      this.port.onmessage = ({ data }) => {
        if (!['auto', 'near', 'wide', 'raw'].includes(data) || this.room.mode === data) return;
        // 原音中はフィルターを通らないので、再開時に以前の音を持ち越さない。
        if (this.room.mode === 'raw') this.room = new RoomLevel(options.processorOptions.systemGain);
        this.room.mode = data;
      };
    }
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
  sendBlock() {
    const x = this.block;
    // 比較テスト専用。同じ入力で聞き比べる。通常の送信経路には渡さない。
    if (this.comparison) {
      const blocks = [this.encode(x), ...this.comparison.map(level => {
        const samples = x.slice();
        level.adjust(samples, this.limits);
        return this.encode(samples);
      })];
      this.port.postMessage(blocks, blocks);
      return;
    }
    // 16 kHzへの変換後、アプリ側の音量補正をかける前の平均二乗値。
    let inputPower = 0;
    if (this.debug) {
      for (let i = 0; i < x.length; i++) inputPower += x[i] * x[i];
      inputPower /= x.length;
    }
    if (this.rawMic || this.room) {
      if (this.room && this.room.mode !== 'raw') this.room.adjust(x, this.limits);
      this.postBlock(this.encode(x), inputPower);
      return;
    }
    // 従来の補正。通常音量は等倍、弱い入力も最大4倍まで。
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
    this.postBlock(out.buffer, inputPower);
  }
  postBlock(pcm, inputPower) {
    this.port.postMessage(this.debug ? { pcm, inputPower } : pcm, [pcm]);
  }
  encode(x) {
    return Int16Array.from(x, s => s < 0 ? s * 0x8000 : s * 0x7fff).buffer;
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
