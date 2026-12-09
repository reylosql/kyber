import type { Config } from '@react-router/dev/config';
import { docsPrerender } from 'docs-kit/routes';

export default {
  ssr: false,
  prerender: ['/', '/docs', '/how-it-works', ...docsPrerender({ page: false, sitemap: 'routes/sitemap.ts', manifest: false }), '/opengraph-image.png'],
} satisfies Config;
