import { readFile } from 'node:fs/promises';
import path from 'node:path';
import type { ReactNode } from 'react';
import { wordmark } from '@/components/wordmark';

export type OgTitlePart = { text: string; code: boolean };

export type OgPage = {
  title: string;
  titleParts?: readonly OgTitlePart[];
  breadcrumbs?: readonly string[];
  /** Up to three figures under the title, which take the card's full width. */
  stats?: readonly { figure: string; text: string; /** The condition the figure holds under. */ when?: string }[];
};

export const ogSize = { width: 1200, height: 630 };

const MARK_VIEWBOX = '0 0 400 313.15';
const PAD = 64;
const LOGO_H = 44;
const COLUMN = 500;
const MARK_H = 720;
const MARK_LEFT = 560;
const MONO = 'Geist Mono';

const COLOR = {
  background: '#0e0e0e',
  title: '#fafafa',
  markFill: 'rgba(153, 51, 255, 0.22)',
  logoMark: '#9933ff',
  slash: '#c490ff',
  figure: '#c490ff',
  muted: '#a1a1aa',
};

// Satori measures spaces separately from words in some fonts; NBSP + ZWSP keeps word spacing even
// while still allowing clean line wraps.
const evenSpaces = (text: string) => text.replace(/ /g, '\u00a0\u200b');

// Geist Mono centers narrow glyphs in its 0.6em cell; hang leading ink to align optically with the logo.
const monoInset = (text: string) => (text.startsWith('.') ? 0.22 : /^[jr]/.test(text) ? 0.105 : 0.04);

function KyberLogo(): ReactNode {
  const width = Math.round((LOGO_H * wordmark.width) / wordmark.height);
  return (
    <svg viewBox={wordmark.viewBox} width={width} height={LOGO_H} fill="none">
      <path d={wordmark.mark} fill={COLOR.logoMark} />
      <path transform={wordmark.wordTransform} d={wordmark.word} fill={COLOR.title} />
    </svg>
  );
}

/** A matchup: its title on one line, and Kyber's lead on each measurement across the foot. */
function StatsCard({ title, stats }: { title: string; stats: NonNullable<OgPage['stats']> }): ReactNode {
  const size = title.length > 30 ? 58 : 68;
  // All three figures at one size, at which a six-character one (1,500×) keeps clear of the next.
  const figureSize = stats.some(({ figure }) => figure.length > 5) ? 104 : 126;
  return (
    <div
      style={{
        display: 'flex',
        flexDirection: 'column',
        justifyContent: 'space-between',
        width: '100%',
        height: '100%',
        padding: PAD,
        background: COLOR.background,
      }}
    >
      <div style={{ display: 'flex', height: LOGO_H }}>
        <KyberLogo />
      </div>
      <div style={{ display: 'flex', flexDirection: 'column', gap: 52, height: 372 }}>
        <div style={{ display: 'block', marginLeft: -size * 0.04, fontFamily: 'Geist', fontWeight: 600, fontSize: size, lineHeight: 1.06, letterSpacing: -size * 0.03, color: COLOR.title }}>
          {evenSpaces(title)}
        </div>
        <div style={{ display: 'flex' }}>
          {stats.map(({ figure, text, when }) => (
            <div key={text} style={{ display: 'flex', flexDirection: 'column', width: (ogSize.width - 2 * PAD) / 3, gap: 16 }}>
              <div style={{ marginLeft: -figureSize * 0.04, fontFamily: 'Geist', fontWeight: 600, fontSize: figureSize, lineHeight: 0.9, letterSpacing: -figureSize * 0.044, color: COLOR.figure }}>{figure}</div>
              <div style={{ fontFamily: MONO, fontWeight: 400, fontSize: 30, lineHeight: 1.2, color: COLOR.title }}>{evenSpaces(text)}</div>
              {when && <div style={{ marginTop: -8, width: 310, fontFamily: MONO, fontWeight: 400, fontSize: 22, lineHeight: 1.3, color: COLOR.muted }}>{evenSpaces(when)}</div>}
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}

function Card({ page }: { page: OgPage }): ReactNode {
  const parts = page.titleParts?.some((part) => part.code) ? page.titleParts : undefined;
  const longestCode = parts?.reduce((n, part) => (part.code ? Math.max(n, part.text.length) : n), 1) ?? 1;
  const baseSize = page.title.length > 42 ? 46 : page.title.length > 26 ? 56 : page.title.length > 14 ? 66 : 84;
  const size = Math.min(baseSize, Math.max(38, Math.floor(COLUMN / (longestCode * 0.6))));
  const trail = page.breadcrumbs;
  const crumbSize = trail && trail.join(' / ').length > 24 ? 22 : 26;
  const inset = parts?.[0]?.code ? monoInset(page.title) : 0.04;
  const titleStyle = {
    marginLeft: -size * inset,
    fontFamily: 'Geist',
    fontWeight: 600,
    fontSize: size,
    lineHeight: 1.06,
    letterSpacing: -size * 0.03,
    color: COLOR.title,
  };

  const titleNode = parts ? (
    <div style={{ ...titleStyle, display: 'flex', flexWrap: 'wrap', maxHeight: size * 1.08 * 3, overflow: 'hidden' }}>
      {parts.flatMap(({ text, code }, i) =>
        text.split(/(?<=\s)/).map((word, j) => (
          <span
            key={`${i}-${j}`}
            style={code ? { fontFamily: MONO, fontWeight: 400, wordBreak: 'break-all' } : {}}
          >
            {evenSpaces(word)}
          </span>
        )),
      )}
    </div>
  ) : (
    <div style={{ ...titleStyle, display: 'block', lineClamp: 3 }}>{evenSpaces(page.title)}</div>
  );

  const markW = Math.round((MARK_H * 400) / 313.15);

  return (
    <div
      style={{
        display: 'flex',
        position: 'relative',
        width: '100%',
        height: '100%',
        overflow: 'hidden',
        background: COLOR.background,
      }}
    >
      <svg
        style={{ position: 'absolute', left: MARK_LEFT, top: (ogSize.height - MARK_H) / 2 }}
        width={markW}
        height={MARK_H}
        viewBox={MARK_VIEWBOX}
      >
        <path fill={COLOR.markFill} d={wordmark.mark} />
      </svg>

      <div
        style={{
          display: 'flex',
          position: 'absolute',
          left: PAD,
          top: PAD,
          bottom: PAD - size * 0.14,
          width: COLUMN,
          flexDirection: 'column',
          justifyContent: 'space-between',
        }}
      >
        <div style={{ display: 'flex', alignItems: 'center', height: LOGO_H }}>
          <KyberLogo />
        </div>

        {trail?.length ? (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
            <div
              style={{
                display: 'flex',
                flexWrap: 'wrap',
                marginLeft: -crumbSize * monoInset(trail[0]!),
                fontFamily: MONO,
                fontWeight: 400,
                fontSize: crumbSize,
                lineHeight: 1.2,
              }}
            >
              {trail.map((label, i) => (
                <div key={i} style={{ display: 'flex', maxWidth: '100%', paddingRight: crumbSize * 0.4 }}>
                  <span style={{ color: COLOR.title, opacity: 0.78, whiteSpace: 'nowrap' }}>{evenSpaces(label)}</span>
                  <span style={{ marginLeft: crumbSize * 0.4, color: COLOR.slash, transform: 'translateY(1px)' }}>/</span>
                </div>
              ))}
            </div>
            {titleNode}
          </div>
        ) : (
          titleNode
        )}
      </div>
    </div>
  );
}

type LoadedFont = { name: string; weight: 400 | 600; style: 'normal'; data: Buffer };
let cachedFonts: Promise<LoadedFont[]> | undefined;

function loadFonts(siteRoot = process.cwd()): Promise<LoadedFont[]> {
  cachedFonts ??= Promise.all([
    readFile(path.join(siteRoot, 'assets/fonts/Geist-600.ttf')).then((data) => ({
      name: 'Geist',
      weight: 600 as const,
      style: 'normal' as const,
      data,
    })),
    readFile(path.join(siteRoot, 'assets/fonts/GeistMono-400.ttf')).then((data) => ({
      name: MONO,
      weight: 400 as const,
      style: 'normal' as const,
      data,
    })),
  ]);
  return cachedFonts;
}

export async function ogCard(page: OgPage, { siteRoot }: { siteRoot?: string } = {}): Promise<Response> {
  const [{ ImageResponse }, fonts] = await Promise.all([import('@vercel/og'), loadFonts(siteRoot)]);
  return new ImageResponse(page.stats ? <StatsCard title={page.title} stats={page.stats} /> : <Card page={page} />, { ...ogSize, fonts });
}
