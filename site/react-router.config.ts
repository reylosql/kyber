import type { Config } from '@react-router/dev/config';
import { docsPrerender } from 'docs-kit/routes';

export default {
  ssr: false,
  prerender: [...docsPrerender({ manifest: false }), '/opengraph-image.png'],
} satisfies Config;
