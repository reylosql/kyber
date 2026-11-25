import { route, type RouteConfig } from '@react-router/dev/routes';
import { docsRoutes } from 'docs-kit/routes';

export default [
  ...docsRoutes({ manifest: false }),
  route('opengraph-image.png', 'routes/opengraph-image.tsx'),
] satisfies RouteConfig;
