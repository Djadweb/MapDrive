// Synthesized engine + skid audio (WebAudio). No audio files needed.

export class EngineAudio {
  private ctx: AudioContext | null = null;
  private engineOsc: OscillatorNode | null = null;
  private engineOsc2: OscillatorNode | null = null;
  private engineGain: GainNode | null = null;
  private engineFilter: BiquadFilterNode | null = null;
  private skidGain: GainNode | null = null;
  muted: boolean;

  constructor() {
    this.muted = localStorage.getItem('md_muted') === '1';
  }

  /** Must be called from a user gesture at least once. */
  ensure() {
    if (this.ctx) {
      if (this.ctx.state === 'suspended') void this.ctx.resume();
      return;
    }
    const AC: typeof AudioContext | undefined =
      window.AudioContext ?? (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
    if (!AC) return;
    const ctx = new AC();
    this.ctx = ctx;

    this.engineFilter = ctx.createBiquadFilter();
    this.engineFilter.type = 'lowpass';
    this.engineFilter.frequency.value = 420;
    this.engineFilter.Q.value = 2;

    this.engineGain = ctx.createGain();
    this.engineGain.gain.value = 0;

    this.engineOsc = ctx.createOscillator();
    this.engineOsc.type = 'sawtooth';
    this.engineOsc.frequency.value = 55;

    this.engineOsc2 = ctx.createOscillator();
    this.engineOsc2.type = 'square';
    this.engineOsc2.frequency.value = 28;

    const gain2 = ctx.createGain();
    gain2.gain.value = 0.5;

    this.engineOsc.connect(this.engineFilter);
    this.engineOsc2.connect(gain2);
    gain2.connect(this.engineFilter);
    this.engineFilter.connect(this.engineGain);
    this.engineGain.connect(ctx.destination);
    this.engineOsc.start();
    this.engineOsc2.start();

    // Skid: looping filtered noise.
    const noiseLen = ctx.sampleRate * 1.5;
    const buffer = ctx.createBuffer(1, noiseLen, ctx.sampleRate);
    const data = buffer.getChannelData(0);
    for (let i = 0; i < noiseLen; i++) data[i] = Math.random() * 2 - 1;
    const noise = ctx.createBufferSource();
    noise.buffer = buffer;
    noise.loop = true;
    const band = ctx.createBiquadFilter();
    band.type = 'bandpass';
    band.frequency.value = 900;
    band.Q.value = 1.2;
    this.skidGain = ctx.createGain();
    this.skidGain.gain.value = 0;
    noise.connect(band);
    band.connect(this.skidGain);
    this.skidGain.connect(ctx.destination);
    noise.start();
  }

  setMuted(m: boolean) {
    this.muted = m;
    localStorage.setItem('md_muted', m ? '1' : '0');
    if (m) this.update(0, 0, false);
  }

  update(speedMs: number, throttle: number, handbrake: boolean) {
    if (!this.ctx || !this.engineOsc || !this.engineOsc2 || !this.engineGain || !this.engineFilter) return;
    if (this.muted) {
      this.engineGain.gain.setTargetAtTime(0, this.ctx.currentTime, 0.05);
      this.skidGain?.gain.setTargetAtTime(0, this.ctx.currentTime, 0.05);
      return;
    }
    const absSpeed = Math.abs(speedMs);
    const t = this.ctx.currentTime;
    const rpm = 50 + absSpeed * 3.2 + Math.abs(throttle) * 22;
    this.engineOsc.frequency.setTargetAtTime(rpm, t, 0.08);
    this.engineOsc2.frequency.setTargetAtTime(rpm * 0.5, t, 0.08);
    this.engineFilter.frequency.setTargetAtTime(320 + absSpeed * 14, t, 0.1);
    this.engineGain.gain.setTargetAtTime(0.05 + Math.abs(throttle) * 0.07, t, 0.1);

    const skidding = handbrake && absSpeed > 6;
    this.skidGain?.gain.setTargetAtTime(skidding ? 0.11 : 0, t, 0.06);
  }
}
