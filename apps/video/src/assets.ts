import { copyFileSync, mkdirSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { beat, seconds } from './timing';

mkdirSync('public', { recursive: true });
mkdirSync('out', { recursive: true });
for (const name of ['stack-sans-headline.woff2', 'favicon.svg']) {
  copyFileSync('../ui/static/spitzli/' + name, 'public/' + name);
}

// Original instrumental. All events are in beats on the same grid as the film.
const rate = 48000;
const left = new Float32Array(seconds * rate);
const right = new Float32Array(left.length);
const tau = Math.PI * 2;
const hz = (note: number) => 440 * 2 ** ((note - 69) / 12);
let seed = 113;
const noise = () => (seed = Math.imul(seed, 16807) >>> 0) / 2 ** 31 - 1;

function play(start: number, duration: number, gain: number, pan: number, wave: (t: number) => number) {
  const offset = Math.round(start * beat * rate);
  for (let i = 0; i < Math.min(duration * rate, left.length - offset); i++) {
    const t = i / rate;
    const value = wave(t) * gain * Math.min(1, (duration - t) * 100);
    left[i + offset] += value * Math.sqrt(1 - pan);
    right[i + offset] += value * Math.sqrt(1 + pan);
  }
}

function chime(at: number, note: number, gain: number, pan: number) {
  const w = hz(note) * tau;
  for (let echo = 0; echo < 4; echo++) {
    play(
      at + echo * 0.75,
      2,
      gain * 0.35 ** echo,
      pan * (-1) ** echo,
      (t) =>
        Math.sin(w * t + 1.6 * Math.exp(-19 * t) * Math.sin(2 * w * t)) *
        Math.exp(-3.7 * t) *
        Math.min(1, t * 280),
    );
  }
}

const chords = [
  [38, 57, 60, 64, 65],
  [34, 53, 57, 60, 62],
  [41, 57, 60, 65, 67],
  [36, 55, 60, 62, 64],
];
for (let bar = 0; bar < 23; bar++) {
  const b = bar * 4;
  const [root, ...notes] = chords[bar >= 22 ? 0 : bar % 4];
  for (const [i, note] of notes.entries()) {
    const w = tau * hz(note);
    play(
      b,
      3.2,
      0.055,
      (i - 1.5) * 0.44,
      (t) => (Math.sin(w * t) + 0.55 * Math.sin(w * 1.003 * t)) * Math.min(1, t * 3) * Math.exp(-1.25 * t),
    );
  }
  const drive = b >= 16 && b < 80 && (b < 40 || b >= 48);
  for (const step of drive ? [0, 1.5, 2.5, 3.25] : [0]) {
    const w = tau * hz(root + (step === 2.5 ? 12 : 0));
    play(
      b + step,
      drive ? 0.32 : 1.7,
      0.23,
      0,
      (t) => Math.tanh(1.6 * Math.sin(w * t)) * Math.min(1, t * 35) * Math.exp(-t * (drive ? 6 : 1.9)),
    );
  }
  if (drive) {
    for (let i = 0; i < 4; i++) {
      play(
        b + i,
        0.36,
        0.51,
        0,
        (t) => Math.sin(tau * (49 * t + 2.9 * (1 - Math.exp(-45 * t)))) * Math.exp(-12 * t),
      );
      let last = 0;
      play(b + i + 0.5, 0.12, 0.052, i % 2 ? 0.4 : -0.4, (t) => {
        const sample = noise();
        const high = sample - last;
        last = sample;
        return high * Math.exp(-37 * t);
      });
      if (i % 2) play(b + i, 0.21, 0.14, 0, (t) => (noise() + 0.6 * Math.sin(1150 * t)) * Math.exp(-21 * t));
    }
    for (const [i, step] of [0, 0.75, 1.5, 2.75, 3.5].entries()) {
      chime(b + step, notes[[1, 0, 2, 1, 3][i]] + (b >= 48 ? 12 : 0), 0.075, Math.sin(i) * 0.56);
    }
  }
}
for (const b of [0, 40, 88]) {
  [69, 76, 74].forEach((n, i) => chime(b + i * 0.5, n, 0.18, (i - 1) * 0.25));
}
// Filtered noise sweeps and short tactile key clicks.
for (const b of [8, 16, 32, 40, 48, 64, 80, 88]) {
  let filtered = 0;
  play(b - 2, 1.45, 0.17, 0.12, (t) => {
    const env = Math.exp(-Math.abs(t - 2 * beat) * 5);
    filtered += (0.025 + 0.31 * env) * (noise() - filtered);
    return filtered * env;
  });
}
for (let i = 0; i < 22; i++) {
  play(
    8 + i * 0.24,
    0.05,
    0.095,
    noise() * 0.4,
    (t) => (noise() + 0.45 * Math.sin(5100 * t)) * Math.exp(-115 * t),
  );
}
const pcm = new Float32Array(left.length * 2);
for (let i = 0; i < left.length; i++) {
  const fade = Math.min(1, (left.length - i) / rate);
  pcm[2 * i] = Math.tanh(left[i] * 1.6) * fade;
  pcm[2 * i + 1] = Math.tanh(right[i] * 1.6) * fade;
}
execFileSync(
  'ffmpeg',
  [
    '-loglevel',
    'error',
    '-y',
    '-f',
    'f32le',
    '-ar',
    String(rate),
    '-ac',
    '2',
    '-i',
    'pipe:0',
    '-c:a',
    'pcm_s16le',
    'public/score.wav',
  ],
  { input: pcm },
);

// Render offline. Only the separate voice command can spend credits.
const voice = Bun.file('out/voice.wav');
if (await voice.exists()) {
  execFileSync('ffmpeg', [
    '-v',
    'error',
    '-y',
    '-i',
    'public/score.wav',
    '-i',
    'out/voice.wav',
    '-filter_complex',
    '[0:a]volume=0.28[bed];[bed][1:a]amix=inputs=2:duration=first:normalize=0,alimiter=limit=0.92:latency=1',
    'public/mix.wav',
  ]);
} else {
  copyFileSync('public/score.wav', 'public/mix.wav');
}
