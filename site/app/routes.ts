import { index, route, type RouteConfig } from '@react-router/dev/routes';
import { docsRoutes } from 'docs-kit/routes';

export default [
  index('routes/home.tsx'),
  route('docs', 'routes/docs.tsx'),
  route('how-it-works', 'routes/how-it-works.tsx'),
  ...docsRoutes({ page: false, sitemap: 'routes/sitemap.ts', manifest: false }),
  route('opengraph-image.png', 'routes/opengraph-image.tsx'),
] satisfies RouteConfig;
