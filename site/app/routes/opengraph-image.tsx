import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { ReactNode } from 'react';

const color = {
  page: '#0e0e0e',
  glow: 'radial-gradient(960px 580px at 14% -8%, rgba(26, 122, 255, 0.22), rgba(0, 72, 255, 0) 70%)',
  surface: '#161616',
  border: '#2b2b2b',
  headings: '#fafafa',
  muted: '#a1a1a1',
  accent: '#4da3ff',
  blade: '#2486ff',
  core: '#eef7ff',
  keyword: '#79b8ff',
  plain: '#e6edf3',
  string: '#b6d8ff',
};

const codeLines: [string, keyof typeof color][][] = [
  [
    ['import', 'keyword'],
    [' postgres ', 'plain'],
    ['from', 'keyword'],
    [' "kybersql"', 'string'],
    [';', 'plain'],
  ],
  [['', 'plain']],
  [
    ['await using', 'keyword'],
    [' live = ', 'plain'],
    ['await', 'keyword'],
    [' sql<Todo[]>`', 'plain'],
  ],
  [['  select id, title from todos', 'string']],
  [['  where owner = ${owner} order by id', 'string']],
  [
    ['`.', 'plain'],
    ['watch', 'accent'],
    ['({ key: (t) => t.id });', 'plain'],
  ],
  [['', 'plain']],
  [
    ['for await', 'keyword'],
    [' (', 'plain'],
    ['const', 'keyword'],
    [' event ', 'plain'],
    ['of', 'keyword'],
    [' live) {', 'plain'],
  ],
  [['  broadcast(event);', 'plain']],
  [['}', 'plain']],
];

function Card(): ReactNode {
  return (
    <div
      style={{
        width: '100%',
        height: '100%',
        display: 'flex',
        flexDirection: 'column',
        padding: '56px 64px',
        background: color.page,
        backgroundImage: color.glow,
        fontFamily: 'Geist',
      }}
    >
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
        <div style={{ display: 'flex', flexDirection: 'column', width: 120 }}>
          <svg viewBox="0 0 240 24" width={120} height={12} fill="none">
            <ellipse cx="10" cy="12" rx="7.5" ry="9.5" fill="#d4d4d8" />
            <path
              d="M22 2.5H62C68 2.5 71.5 6.7 71.5 12C71.5 17.3 68 21.5 62 21.5H22C27.2 19.2 30 15.8 30 12C30 8.2 27.2 4.8 22 2.5Z"
              fill="#d4d4d8"
            />
            <path
              d="M76.5 2.5H116C122 2.5 125.5 6.7 125.5 12C125.5 17.3 122 21.5 116 21.5H76.5C81.7 19.2 84.5 15.8 84.5 12C84.5 8.2 81.7 4.8 76.5 2.5Z"
              fill="#d4d4d8"
            />
            <path
              d="M130.5 2.5H170C176 2.5 179.5 6.7 179.5 12C179.5 17.3 176 21.5 170 21.5H130.5C135.7 19.2 138.5 15.8 138.5 12C138.5 8.2 135.7 4.8 130.5 2.5ZM144.5 8.2C142.8 8.2 141.5 9.9 141.5 12C141.5 14.1 142.8 15.8 144.5 15.8H167C168.7 15.8 170 14.1 170 12C170 9.9 168.7 8.2 167 8.2H144.5Z"
              fill="#d4d4d8"
              fillRule="evenodd"
            />
            <rect x="184" y="5.5" width="13" height="13" rx="2" fill="#d4d4d8" />
            <rect x="200.5" y="2.5" width="7.5" height="19" rx="2" fill="#d4d4d8" />
            <path d="M211.5 2.5H238L231.5 7.5H217V16.5H228.5L224 21.5H211.5V2.5Z" fill="#d4d4d8" />
            <rect x="143" y="9" width="25.5" height="6" rx="3" fill={color.blade} />
            <rect x="145" y="10.8" width="21.5" height="2.4" rx="1.2" fill={color.core} />
            <rect x="219" y="9.5" width="7.5" height="5" rx="2" fill={color.blade} />
          </svg>
          <div style={{ display: 'flex', fontSize: 40, fontWeight: 600, color: color.headings, letterSpacing: '-0.02em', marginTop: 4 }}>
            Kyber
          </div>
        </div>
        <div style={{ display: 'flex', fontFamily: 'Geist Mono', fontSize: 22, color: color.muted }}>
          kybersql.dev
        </div>
      </div>

      <div style={{ display: 'flex', flex: 1, alignItems: 'center', justifyContent: 'space-between', gap: 40 }}>
        <div
          style={{
            display: 'flex',
            flexDirection: 'column',
            fontSize: 60,
            fontWeight: 600,
            letterSpacing: '-0.03em',
            lineHeight: 1.12,
            color: color.headings,
            maxWidth: 420,
          }}
        >
          <span>Live queries</span>
          <span>for Postgres.</span>
          <span style={{ fontSize: 24, fontWeight: 400, color: color.muted, marginTop: 20, lineHeight: 1.4, letterSpacing: 0 }}>
            Typed row events on every commit. Self-hosted Postgres 14–19.
          </span>
        </div>

        <div
          style={{
            display: 'flex',
            flexDirection: 'column',
            width: 600,
            background: color.surface,
            border: `1.5px solid ${color.border}`,
            borderRadius: 16,
            padding: '24px 28px',
            fontFamily: 'Geist Mono',
            fontSize: 20,
            lineHeight: 1.55,
          }}
        >
          {codeLines.map((line, i) => (
            <div key={i} style={{ display: 'flex', whiteSpace: 'pre', minHeight: 28 }}>
              {line.map(([text, ink], j) => (
                <span key={j} style={{ color: color[ink] }}>
                  {text}
                </span>
              ))}
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}

const font = async (file: string, name: string, weight: 400 | 500 | 600) => ({
  name,
  weight,
  style: 'normal' as const,
  data: await readFile(join(process.cwd(), 'assets/fonts', file)),
});

export async function loader() {
  const { ImageResponse } = await import('@vercel/og');
  const fonts = await Promise.all([
    font('Geist-600.ttf', 'Geist', 600),
    font('GeistMono-400.ttf', 'Geist Mono', 400),
    font('GeistMono-500.ttf', 'Geist Mono', 500),
  ]);
  return new ImageResponse(<Card />, { width: 1200, height: 630, fonts });
}
