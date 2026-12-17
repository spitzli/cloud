import { Img, staticFile } from 'remotion';

const mint = '#2dd4bf';
const path = {
  deploy: 'M0 -63L58 -31V31L0 63L-58 31V-31Z M-58 -31L0 0L58 -31 M0 0V63 M-29 -47L29 -16',
  logs: 'M-60 -55H60V55H-60Z M-36 -27L-10 -3L-36 21 M8 21H37',
  plugin:
    'M-48 -48H-16A20 20 0 1 1 16 -48H48V-16A20 20 0 1 1 48 16V48H16A20 20 0 1 0 -16 48H-48V16A20 20 0 1 0 -48 -16Z',
};

export function Diagram({ time, scene }: { time: number; scene: number }) {
  const plugins = scene === 6;
  const radius = 320;
  const count = plugins ? 6 : 5;
  const angle = time * 0.08;
  return (
    <svg width="960" height="1080" viewBox="-480 -540 960 1080">
      <defs>
        <radialGradient id="halo">
          <stop stopColor={mint} stopOpacity=".45" />
          <stop offset="1" stopColor={mint} stopOpacity="0" />
        </radialGradient>
      </defs>
      <circle r="370" fill="url(#halo)" />
      {[220, 320, 405].map((r, i) => (
        <circle
          key={r}
          r={r}
          fill="none"
          stroke={mint}
          strokeOpacity=".38"
          strokeDasharray={i === 1 ? 'none' : '2 14'}
          strokeWidth={i === 1 ? 1 : 4}
        />
      ))}
      {Array.from({ length: count }, (_, i) => {
        const a = (i * Math.PI * 2) / count + angle;
        const x = Math.cos(a) * radius;
        const y = Math.sin(a) * radius;
        const active = plugins || (i + scene) % 3 !== 0;
        return (
          <g key={i}>
            <path
              d={'M0 0L' + x + ' ' + y}
              stroke={active ? mint : '#749393'}
              strokeDasharray={active ? 'none' : '6 12'}
              strokeWidth="2"
            />
            {active && (
              <path
                d={'M0 0L' + x + ' ' + y}
                stroke="#e1fffc"
                strokeWidth="6"
                strokeLinecap="round"
                strokeDasharray="28 320"
                strokeDashoffset={(plugins ? -1 : 1) * (time * 174 + i * 80)}
              />
            )}
            <g transform={'translate(' + x + ' ' + y + ')'}>
              <circle r="63" stroke={active ? mint : '#54706f'} fill="#081b20" strokeWidth="3" />
              {plugins ? (
                <path d={path.plugin} transform="scale(.56)" stroke={mint} fill="none" strokeWidth="7" />
              ) : (
                <g stroke={active ? '#cefff7' : '#759692'} fill="none" strokeWidth="5" strokeLinecap="round">
                  <circle cy="-12" r="15" />
                  <path d="M-29 26C-29 -1 29 -1 29 26" />
                </g>
              )}
              {active && !plugins && (
                <g transform="translate(43 43)">
                  <circle r="20" fill={mint} />
                  <path d="M-9 0L-3 6L10 -7" stroke="#05201f" strokeWidth="4" fill="none" />
                </g>
              )}
            </g>
          </g>
        );
      })}
      {plugins ? (
        <foreignObject x="-104" y="-104" width="208" height="208">
          <Img width="208" src={staticFile('favicon.svg')} />
        </foreignObject>
      ) : (
        <g>
          <circle r="127" fill="#07181f" stroke={mint} strokeWidth="3" />
          <path
            d={scene === 7 ? path.deploy : path.logs}
            fill="none"
            stroke={mint}
            strokeWidth="8"
            strokeLinejoin="round"
            strokeLinecap="round"
          />
        </g>
      )}
    </svg>
  );
}
