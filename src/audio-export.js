/** Offline tempo conversion. Each paragraph is decoded and encoded independently
 * to bound memory. Normal-speed MP3 passes through without recompression. */
(() => {
  function tempoFilter(buffer, tempo) {
    const {SoundTouch, SimpleFilter} = globalThis.SesliOkuAudioCodecs;
    const pipe = new SoundTouch();
    pipe.stretch.setParameters(buffer.sampleRate, 0, 0, 0);
    pipe.tempo = tempo;
    const left = buffer.getChannelData(0);
    const right = buffer.numberOfChannels > 1 ? buffer.getChannelData(1) : left;
    // Silence drains the algorithm's lookahead; output is trimmed to the target duration.
    const source = {extract(target, frames, position) {
      const count = Math.max(0, Math.min(frames, buffer.length + 32768 - position));
      for (let i = 0; i < count; i++) {
        target[2*i] = left[position+i] || 0;
        target[2*i+1] = right[position+i] || 0;
      }
      return count;
    }};
    return new SimpleFilter(source, pipe);
  }

  async function encodeTempo(buffer, tempo, canceled = () => false) {
    const filter = tempoFilter(buffer, tempo);
    const channels = Math.min(2, buffer.numberOfChannels);
    const encoder = new globalThis.SesliOkuMp3Encoder(channels, buffer.sampleRate, 128);
    const targetFrames = Math.round(buffer.length / tempo);
    const samples = new Float32Array(1152 * 2);
    const parts = [];
    let written = 0;
    while (written < targetFrames) {
      if (canceled()) throw new DOMException('Canceled', 'AbortError');
      const count = filter.extract(samples, Math.min(1152, targetFrames-written));
      if (!count) throw new Error('Audio tempo conversion ended prematurely');
      const l = new Int16Array(count); const r = channels === 2 ? new Int16Array(count) : null;
      for (let i=0;i<count;i++) {
        l[i] = Math.round(Math.max(-1,Math.min(1,samples[2*i])) * 32767);
        if(r) r[i] = Math.round(Math.max(-1,Math.min(1,samples[2*i+1])) * 32767);
      }
      const encoded = encoder.encodeBuffer(l, r);
      if(encoded.length) parts.push(new Uint8Array(encoded));
      written += count;
      if (written % (1152*16) === 0) await new Promise(resolve=>setTimeout(resolve,0));
    }
    const tail = encoder.flush(); if(tail.length) parts.push(new Uint8Array(tail));
    return new Uint8Array(await new Blob(parts).arrayBuffer());
  }
  async function convert(audio, tempo, canceled) {
    if(tempo === 1) return audio;
    const context = new OfflineAudioContext(1, 1, 44100);
    const buffer = await context.decodeAudioData(audio.slice().buffer);
    return encodeTempo(buffer, tempo, canceled);
  }

  async function playbackBuffer(context, original, rate, canceled) {
    if (rate === 1) return original;
    const filter = tempoFilter(original, rate);
    const frames = Math.round(original.length / rate);
    const buffer = context.createBuffer(Math.min(2, original.numberOfChannels), frames, original.sampleRate);
    const left = buffer.getChannelData(0);
    const right = buffer.numberOfChannels > 1 ? buffer.getChannelData(1) : null;
    const samples = new Float32Array(8192);
    let written = 0;
    let sliceTime = performance.now();
    while (written < frames) {
      if (canceled()) throw new DOMException('Canceled', 'AbortError');
      const count = filter.extract(samples, Math.min(4096, frames - written));
      if (!count) throw new Error('Audio tempo conversion ended prematurely');
      for (let i = 0; i < count; i++) {
        left[written + i] = samples[2 * i];
        if (right) right[written + i] = samples[2 * i + 1];
      }
      written += count;
      if (performance.now() - sliceTime > 12) {
        await new Promise(resolve => setTimeout(resolve, 0));
        sliceTime = performance.now();
      }
    }
    return buffer;
  }

  // Keep the output context open across chunks. Each decoded buffer can start
  // at a sample offset without opening or seeking a new MP3 media pipeline.
  class BufferedPlayback {
    constructor(context, original, buffer, rate) {
      this.context = context;
      this.original = original;
      this.buffer = buffer;
      this.duration = original.duration;
      this.rate = this.requestedRate = this.defaultPlaybackRate = rate;
      this.position = 0;
      this.startedAt = 0;
      this.node = null;
      this.paused = true;
      this.ended = false;
      this.disposed = false;
      this.announcePlaying = false;
      this.readyState = 4;
      this.networkState = 1;
    }

    get currentTime() {
      const elapsed = this.node ? (this.context.currentTime - this.startedAt) * this.rate : 0;
      return Math.min(this.duration, this.position + elapsed);
    }

    set currentTime(position) {
      this.position = Math.max(0, Math.min(this.duration, position));
      this.ended = false;
      if (!this.paused) {
        this.stopNode();
        this.startNode();
        this.onseeked?.();
      }
    }

    get playbackRate() { return this.rate; }

    set playbackRate(rate) {
      if (rate === this.requestedRate || this.disposed) return;
      this.requestedRate = rate;
      const canceled = () => this.disposed || rate !== this.requestedRate;
      playbackBuffer(this.context, this.original, rate, canceled).then(buffer => {
        if (canceled()) return;
        this.position = this.currentTime;
        this.stopNode();
        this.buffer = buffer;
        this.rate = rate;
        if (!this.paused) this.startNode();
      }).catch(() => { if (!canceled()) this.requestedRate = this.rate; });
    }

    startNode() {
      const node = this.context.createBufferSource();
      node.buffer = this.buffer;
      node.connect(this.context.destination);
      this.startedAt = this.context.currentTime;
      node.start(0, Math.min(this.buffer.duration, this.position / this.rate));
      this.node = node;
      node.onended = () => {
        if (this.node !== node) return;
        node.disconnect();
        this.node = null;
        this.position = this.duration;
        this.paused = this.ended = true;
        this.onended?.();
      };
    }

    stopNode() {
      if (!this.node) return;
      const node = this.node;
      this.node = null;
      node.onended = null;
      node.stop();
      node.disconnect();
    }

    async play() {
      if (!this.paused || this.disposed) return;
      if (this.ended) this.currentTime = 0;
      this.startNode();
      this.paused = false;
      this.announcePlaying = true;
    }

    pause() {
      this.position = this.currentTime;
      this.stopNode();
      this.paused = true;
    }

    tick() {
      if (!this.node || this.context.currentTime <= this.startedAt) return;
      if (this.announcePlaying) {
        this.announcePlaying = false;
        this.onplaying?.();
      }
      this.ontimeupdate?.();
    }

    dispose() {
      this.disposed = true;
      this.pause();
      this.buffer = this.original = null;
    }
  }

  async function createPlayback(context, original, rate, canceled) {
    const buffer = await playbackBuffer(context, original, rate, canceled);
    return new BufferedPlayback(context, original, buffer, rate);
  }

  globalThis.SesliOkuAudioExport = {convert, encodeTempo, createPlayback, playbackBuffer};
})();
