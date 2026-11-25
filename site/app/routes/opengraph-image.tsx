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
    ['const', 'keyword'],
    [' sql = ', 'plain'],
    ['postgres', 'accent'],
    ['(process.env.DATABASE_URL);', 'plain'],
  ],
  [['', 'plain']],
  [
    ['await using', 'keyword'],
    [' live = ', 'plain'],
    ['await', 'keyword'],
    [' sql`', 'plain'],
  ],
  [['  select id, title from todos', 'string']],
  [['  where owner = ${owner} order by id', 'string']],
  [
    ['`.', 'plain'],
    ['watch', 'accent'],
    ['({', 'plain'],
  ],
  [['  key: (t) => t.id,', 'plain']],
  [['  onAdded: (e) => broadcast(e.row),', 'plain']],
  [['});', 'plain']],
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
        <div style={{ display: 'flex', flexDirection: 'column', width: 112 }}>
          <svg viewBox="0 0 240 16" width={112} height={8} fill="none">
            <ellipse cx="5.5" cy="8" rx="3.8" ry="5.5" fill="#d4d4d8" />
            <path
              d="M11 2.5H25.5C28 2.5 29.7 4.95 29.7 8C29.7 11.05 28 13.5 25.5 13.5H11C13.3 12.1 14.4 10.2 14.4 8C14.4 5.8 13.3 3.9 11 2.5Z"
              fill="#d4d4d8"
            />
            <path
              d="M31.2 2.5H44.8C47.2 2.5 48.8 4.95 48.8 8C48.8 11.05 47.2 13.5 44.8 13.5H31.2C33.4 12.1 34.4 10.2 34.4 8C34.4 5.8 33.4 3.9 31.2 2.5Z"
              fill="#d4d4d8"
            />
            <rect x="51" y="3.5" width="4.8" height="9" rx="1.25" fill="#d4d4d8" />
            <rect x="58.5" y="4.6" width="180" height="6.8" rx="3.4" fill={color.blade} />
            <rect x="60" y="6.7" width="176.5" height="2.6" rx="1.3" fill={color.core} />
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
