import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { ReactNode } from 'react';

const color = {
  page: '#0e0e0e',
  glow: 'radial-gradient(960px 580px at 14% -8%, rgba(46, 191, 255, 0.16), rgba(46, 191, 255, 0) 70%)',
  surface: '#161616',
  border: '#2b2b2b',
  headings: '#fafafa',
  muted: '#a1a1a1',
  accent: '#2ebfff',
  keyword: '#f97583',
  plain: '#e6edf3',
  string: '#9ecbff',
};

const codeLines: [string, keyof typeof color][][] = [
  [
    ['import', 'keyword'],
    [' postgres ', 'plain'],
    ['from', 'keyword'],
    [' "kybersql"', 'string'],
    [';', 'plain'],
  ],
  [
    ['const', 'keyword'],
    [' sql = ', 'plain'],
    ['postgres', 'accent'],
    ['(process.env.DATABASE_URL!);', 'plain'],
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
            <ellipse cx="11" cy="12" rx="8.5" ry="9.5" fill="#d4d4d8" />
            <path
              d="M25 2.5H98C104.5 2.5 108 6.8 108 12C108 17.2 104.5 21.5 98 21.5H25C30.8 19.2 33.8 15.8 33.8 12C33.8 8.2 30.8 4.8 25 2.5Z"
              fill="#d4d4d8"
            />
            <path
              d="M114.5 2.5H178C184.5 2.5 188 6.8 188 12C188 17.2 184.5 21.5 178 21.5H114.5C120.3 19.2 123.3 15.8 123.3 12C123.3 8.2 120.3 4.8 114.5 2.5Z"
              fill="#d4d4d8"
            />
            <path d="M196 5H210V2.5H238L230.5 7.5H214.5V16.5H226L221.5 21.5H210V19H196V5Z" fill="#d4d4d8" />
            <rect x="198" y="8.5" width="9" height="7" rx="2.5" fill={color.accent} />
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
          <span style={{ color: color.accent }}>for Postgres.</span>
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
