import {
  AbsoluteFill,
  Audio,
  Composition,
  Img,
  registerRoot,
  staticFile,
  useCurrentFrame,
  useVideoConfig,
} from 'remotion';
import { Diagram } from './diagram';
import { beat, seconds } from './timing';

const mint = '#2dd4bf';
const scenes = [
  [0, 'Where should', 'your app run?'],
  [8, 'Start with', 'an image.'],
  [16, 'Deploy from', 'your terminal.'],
  [32, 'Follow the', 'rollout.'],
  [40, 'Your infrastructure.', 'Your rules.'],
  [48, 'Docker or', 'Kubernetes.'],
  [54, 'Extend it', 'with plugins.'],
  [64, 'Who can', 'deploy?'],
  [69, 'Who can', 'read the logs?'],
  [80, 'Open source.', 'Self-hostable.'],
  [88, 'Spitzli Cloud', 'spitzli.cloud'],
] as const;
const ease = (n: number) => 1 - (1 - Math.min(1, Math.max(0, n))) ** 4;

function Stack({ time, scene }: { time: number; scene: number }) {
  const count = scene === 1 ? 1 : 3;
  const spread = 112 + 24 * Math.sin((time * Math.PI) / 4);
  return (
    <svg width="960" height="1080" viewBox="-480 -540 960 1080">
      <defs>
        <linearGradient id="glass" x2="1" y2="1">
          <stop stopColor="#0d2127" />
          <stop offset=".58" stopColor="#16605e" />
          <stop offset="1" stopColor={mint} />
        </linearGradient>
        <pattern id="grid" width="32" height="32" patternUnits="userSpaceOnUse">
          <path d="M32 0H0V32" stroke="#bbfff4" strokeOpacity=".35" fill="none" />
        </pattern>
      </defs>
      {Array.from({ length: count }, (_, i) => {
        const y =
          ((count - 1) / 2 - i) * spread +
          420 * (1 - ease(time - (scene === 1 ? 8 : scene === 2 ? 16 : 0) - i * 0.5));
        const angle = 45 + 12 * Math.sin(time * 0.23) + 90 * ease((time - 48) / 6);
        return (
          <g key={i} transform={'translate(0 ' + y + ') scale(1 .52) rotate(' + angle + ')'}>
            {[24, 12, 0].map((z) => (
              <rect
                key={z}
                x={-252 + z}
                y={-252 + z}
                width="504"
                height="504"
                rx="38"
                fill={z ? '#092b30' : 'url(#glass)'}
                stroke={z ? '#1fae9c' : '#cafff9'}
                strokeWidth="2"
              />
            ))}
            <rect x="-252" y="-252" width="504" height="504" rx="38" fill="url(#grid)" />
            <rect
              x="-238"
              y="-238"
              width="476"
              height="476"
              rx="30"
              fill="none"
              stroke="#ddfffb"
              strokeWidth="5"
              strokeDasharray="160 1710"
              strokeDashoffset={-time * 230 + i * 510}
            />
            {i === count - 1 && (
              <g transform={'rotate(' + -angle + ')'}>
                <image href={staticFile('favicon.svg')} x="-115" y="-115" width="230" height="230" />
              </g>
            )}
          </g>
        );
      })}
    </svg>
  );
}

function Promo() {
  const { fps, width } = useVideoConfig();
  const t = useCurrentFrame() / fps / beat;
  const index = scenes.findLastIndex(([start]) => start <= t);
  const [start, first, second] = scenes[index];
  const local = t - start;
  const end = scenes[index + 1]?.[0] ?? 96;
  const centered = [0, 4, 9, 10].includes(index);
  const command =
    index === 2
      ? 'spitzli deploy --name orbit \\\n  --image "$IMAGE" \\\n  --idempotency-key release-42 --wait'
      : 'spitzli operations watch \\\n  --operation "$OPERATION_ID"';
  const terminal = index === 2 || index === 3;
  return (
    <AbsoluteFill style={{ background: '#05090d' }}>
      <Audio src={staticFile('mix.wav')} />
      <style>{`@font-face{font-family:Stack;src:url("${staticFile('stack-sans-headline.woff2')}")}`}</style>
      <div
        style={{
          width: 1920,
          height: 1080,
          transformOrigin: 'top left',
          transform: 'scale(' + width / 1920 + ')',
          position: 'absolute',
          overflow: 'hidden',
          color: '#f5fbfb',
          fontFamily: 'Stack, sans-serif',
          background:
            'radial-gradient(ellipse at ' +
            (centered ? 50 : 75) +
            '% 58%, #113437, #071014 48%, #05090d 85%)',
        }}
      >
        <AbsoluteFill
          style={{
            backgroundImage: 'radial-gradient(#9affed36 1px, transparent 1.5px)',
            backgroundSize: '36px 36px',
            backgroundPosition: t * 2 + 'px 0',
          }}
        />
        {!centered && (
          <div style={{ position: 'absolute', right: 60, opacity: ease(local) * ease(end - t) }}>
            {index >= 6 && index <= 8 ? <Diagram time={t} scene={index} /> : <Stack time={t} scene={index} />}
          </div>
        )}
        <AbsoluteFill
          style={{
            justifyContent: 'center',
            alignItems: centered ? 'center' : 'flex-start',
            paddingLeft: centered ? 0 : 120,
            opacity: ease((end - t) * 1.6),
            fontWeight: 600,
            letterSpacing: '-.04em',
            lineHeight: 1.12,
            fontSize: centered ? 148 : 116,
          }}
        >
          {centered && (
            <Img
              src={staticFile('favicon.svg')}
              style={{
                height: 164,
                width: 164,
                marginBottom: 48,
                transform: 'scale(' + ease(local * 1.6) + ')',
              }}
            />
          )}
          {[first, second].map((line, i) => {
            const progress = ease((local - i * 0.5) / 1.45);
            return (
              <div key={line} style={{ overflow: 'hidden' }}>
                <div
                  style={{
                    color: i ? mint : 'inherit',
                    transform: 'translateY(' + 110 * (1 - progress) + '%)',
                    ...(index === 10 && i ? { fontSize: 58, letterSpacing: '-.025em', marginTop: 30 } : {}),
                  }}
                >
                  {line}
                </div>
              </div>
            );
          })}
          {terminal && (
            <pre style={{ fontSize: 32, letterSpacing: 0, lineHeight: 1.6, height: 155, margin: '60px 0 0' }}>
              <span style={{ color: mint }}>❯ </span>
              {command.slice(0, Math.floor(Math.max(0, local - 1) * 17))}
              <span style={{ color: mint }}>▎</span>
            </pre>
          )}
        </AbsoluteFill>
        <div
          style={{ position: 'absolute', bottom: 0, height: 5, width: (t / 96) * 1920, background: mint }}
        />
      </div>
    </AbsoluteFill>
  );
}

registerRoot(() => (
  <Composition
    id="Promo"
    component={Promo}
    width={3840}
    height={2160}
    fps={60}
    durationInFrames={seconds * 60}
  />
));
