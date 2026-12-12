// Plays the remote desktop's audio from IronRDP's audioPlayback extension through the Web Audio API.
// IronRDP delivers interleaved signed 16-bit little-endian PCM and leaves scheduling to the page.

export type RdpAudioMessage =
  | { type: 'wave'; sampleRate: number; channels: number; data: Uint8Array }
  | { type: 'volume'; left: number; right: number }
  | { type: 'close' };

/** Lead before the first chunk of a burst, so the next one arrives before this one runs out. */
const START_LEAD_S = 0.05;
/** Past this much queued audio, chunks are dropped so a stall does not turn into lasting delay. */
const MAX_QUEUED_S = 0.5;
/** The range a Windows volume of 0..1 spans, from barely audible to full. */
const VOLUME_RANGE_DB = 50;

/** Split interleaved signed 16-bit little-endian PCM into one Float32Array per channel. */
export function pcm16ToChannels(data: Uint8Array, channels: number): Float32Array<ArrayBuffer>[] {
  const count = Math.max(1, channels | 0);
  const frames = Math.floor(data.byteLength / (2 * count));
  const view = new DataView(data.buffer, data.byteOffset, frames * 2 * count);
  const out = Array.from({ length: count }, () => new Float32Array(frames));
  for (let f = 0; f < frames; f++) {
    for (let c = 0; c < count; c++) {
      out[c][f] = view.getInt16((f * count + c) * 2, true) / 32768;
    }
  }
  return out;
}

/**
 * Where to start the next chunk, given the context clock and where the queue ends (0 when empty).
 * Returns null when the queue is already too long and the chunk should be dropped.
 */
export function scheduleChunk(now: number, queueEnd: number, duration: number): { start: number; end: number } | null {
  if (queueEnd - now > MAX_QUEUED_S) return null;
  const start = Math.max(queueEnd, now + START_LEAD_S);
  return { start, end: start + duration };
}

/**
 * Windows sends volume as a 0..1 slider position on a logarithmic scale (MS-RDPEA Volume PDU), not as a
 * linear gain. Map it onto a decibel range so the remote volume slider feels the same here.
 */
export function volumeToGain(level: number): number {
  if (!(level > 0)) return 0;
  if (level >= 1) return 1;
  return Math.pow(10, ((level - 1) * VOLUME_RANGE_DB) / 20);
}

export class RdpAudioPlayer {
  private ctx: AudioContext | null = null;
  private master: GainNode | null = null;
  private left: GainNode | null = null;
  private right: GainNode | null = null;
  private input: GainNode | null = null;
  private queueEnd = 0;
  private muted: boolean;
  private volume = { left: 1, right: 1 };

  constructor(muted = false) {
    this.muted = muted;
  }

  /** The audioPlayback callback. */
  readonly handle = (message: unknown): void => {
    const m = message as RdpAudioMessage;
    if (m?.type === 'wave') this.play(m);
    else if (m?.type === 'volume') this.setVolume(m.left, m.right);
    else if (m?.type === 'close') this.queueEnd = 0;
  };

  setMuted(muted: boolean): void {
    this.muted = muted;
    if (this.master && this.ctx) this.master.gain.setValueAtTime(muted ? 0 : 1, this.ctx.currentTime);
  }

  /** Browsers start an AudioContext suspended until the page gets a gesture; call this from one. */
  resume(): void {
    if (this.muted) return;
    const ctx = this.graph();
    if (ctx.state === 'suspended') ctx.resume().catch(() => {});
  }

  dispose(): void {
    this.ctx?.close().catch(() => {});
    this.ctx = null;
    this.master = this.left = this.right = this.input = null;
  }

  private graph(): AudioContext {
    if (this.ctx) return this.ctx;
    const ctx = new AudioContext();
    // The input up-mixes mono to both speakers (a splitter alone would leave the right side silent).
    // Left/right gains then follow the remote volume; the master gain is the local mute.
    this.input = ctx.createGain();
    this.input.channelCount = 2;
    this.input.channelCountMode = 'explicit';
    this.input.channelInterpretation = 'speakers';
    const splitter = ctx.createChannelSplitter(2);
    const merger = ctx.createChannelMerger(2);
    this.left = ctx.createGain();
    this.right = ctx.createGain();
    this.master = ctx.createGain();
    this.input.connect(splitter);
    splitter.connect(this.left, 0).connect(merger, 0, 0);
    splitter.connect(this.right, 1).connect(merger, 0, 1);
    merger.connect(this.master).connect(ctx.destination);
    this.ctx = ctx;
    this.setVolume(this.volume.left, this.volume.right);
    this.setMuted(this.muted);
    return ctx;
  }

  private setVolume(left: number, right: number): void {
    this.volume = { left, right };
    if (!this.ctx || !this.left || !this.right) return;
    this.left.gain.setValueAtTime(volumeToGain(left), this.ctx.currentTime);
    this.right.gain.setValueAtTime(volumeToGain(right), this.ctx.currentTime);
  }

  private play(m: Extract<RdpAudioMessage, { type: 'wave' }>): void {
    if (this.muted || !m.data?.byteLength || !(m.sampleRate > 0)) return;
    const ctx = this.graph();
    if (ctx.state !== 'running') return; // not yet unlocked by a gesture: drop rather than pile up
    const channels = pcm16ToChannels(m.data, m.channels);
    const frames = channels[0].length;
    if (frames === 0) return;
    const slot = scheduleChunk(ctx.currentTime, this.queueEnd, frames / m.sampleRate);
    if (!slot) return;
    const buffer = ctx.createBuffer(channels.length, frames, m.sampleRate);
    channels.forEach((samples, c) => buffer.copyToChannel(samples, c));
    const source = ctx.createBufferSource();
    source.buffer = buffer;
    source.connect(this.input!);
    source.start(slot.start);
    this.queueEnd = slot.end;
  }
}
