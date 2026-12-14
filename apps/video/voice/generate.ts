import { ElevenLabsClient } from '@elevenlabs/elevenlabs-js';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { beat, seconds } from '../src/timing';

const lines: [number, string][] = [
  [1, 'Where should your next app run?'],
  [9, 'Start with a container image.'],
  [17, 'With Spitzli Cloud, deploy straight from your terminal.'],
  [33, 'Follow the rollout, step by step.'],
  [49, 'Run on Docker or Kubernetes. Extend your setup with plugins.'],
  [65, 'Choose who can deploy, and who can read the logs.'],
  [80, 'Open source. Ready to self-host.'],
  [89, 'Spitzli Cloud.'],
];

if (!process.env.ELEVENLABS_API_KEY) throw new Error('Set ELEVENLABS_API_KEY in voice/.env');
const client = new ElevenLabsClient();
const voice = 'JBFqnCBsd6RMkjVDRZzb';
const modelId = 'eleven_v4';
mkdirSync('out/takes', { recursive: true });
const inputs: string[] = [];
const filters: string[] = [];
for (const [i, [start, text]] of lines.entries()) {
  const request = {
    text,
    modelId,
    languageCode: 'en',
    previousText: lines[i - 1]?.[1],
    nextText: lines[i + 1]?.[1],
  };
  const id = createHash('sha256')
    .update(voice + JSON.stringify(request))
    .digest('hex');
  const file = 'out/takes/' + id + '.mp3';
  if (!existsSync(file)) {
    const audio = await client.textToSpeech.convert(voice, request);
    const bytes = await new Response(audio).arrayBuffer();
    writeFileSync(file, new Uint8Array(bytes));
  }
  const duration = Number(
    execFileSync('ffprobe', ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', file]),
  );
  const slot = (lines[i + 1]?.[0] ?? seconds / beat) * beat - start * beat - 0.25;
  const speed = Math.max(1, duration / slot);
  if (!(speed <= 1.25)) throw new Error('Check timing for line ' + (i + 1));
  inputs.push('-i', file);
  filters.push(
    '[' + i + ':a]atempo=' + speed + ',adelay=' + Math.round(start * beat * 1000) + ':all=1[v' + i + ']',
  );
  console.log(i + 1, duration.toFixed(2), 'seconds');
}
filters.push(
  lines.map((_, i) => '[v' + i + ']').join('') +
    'amix=inputs=' +
    lines.length +
    ':normalize=0,loudnorm=I=-16:TP=-2:LRA=7',
);
execFileSync('ffmpeg', [
  '-v',
  'error',
  '-y',
  ...inputs,
  '-filter_complex',
  filters.join(';'),
  '-ar',
  '48000',
  'out/voice.wav',
]);
