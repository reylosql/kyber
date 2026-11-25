import './global.css';
import { DocsErrorBoundary } from 'docs-kit/components';
import { DocsDocument } from 'docs-kit/document';
import type { ReactNode } from 'react';
import { Outlet } from 'react-router';
import type { Route } from './+types/root';
import caveatLatin from '../assets/fonts/caveat-latin.woff2?url';
import geistLatin from '../assets/fonts/geist-latin.woff2?url';
import geistMonoLatin from '../assets/fonts/geist-mono-latin.woff2?url';
import orbitron from '../assets/fonts/orbitron.woff2?url';
import fontsCss from './fonts.css?url';

export const links: Route.LinksFunction = () => [
  { rel: 'stylesheet', href: fontsCss },
  ...[geistLatin, geistMonoLatin, caveatLatin, orbitron].map((href) => ({
    rel: 'preload',
    href,
    as: 'font',
    type: 'font/woff2',
    crossOrigin: 'anonymous' as const,
  })),
  { rel: 'icon', href: '/icon.svg', type: 'image/svg+xml', sizes: 'any' },
  { rel: 'author', href: 'https://github.com/colinhacks' },
];

export function Layout({ children }: { children: ReactNode }) {
  return <DocsDocument>{children}</DocsDocument>;
}

export default function App() {
  return <Outlet />;
}

export function ErrorBoundary({ error }: Route.ErrorBoundaryProps) {
  return <DocsErrorBoundary error={error} />;
}
