import path from 'node:path';
import type { DocsTwoslashOptions } from 'darjeeling/mdx';

/**
 * Twoslash configuration for Kyber's docs: mounts `kybersql` directly from `../kybersql/src` so
 * `ts twoslash` code blocks resolve real `LiveQuery`, `RowEvent`, `ValueEvent`, `LiveBatch`, and
 * `sql.as()` types and JSDoc hovers straight from the driver source, as do its other entry points.
 */
const ENTRIES = { kybersql: 'index', 'kybersql/browser': 'browser', 'kybersql/react': 'react', 'kybersql/drizzle': 'drizzle', 'kybersql/kysely': 'kysely', 'kybersql/tanstack-db': 'tanstack-db' };

export function kyberTwoslash(): DocsTwoslashOptions {
  const kybersqlRoot = path.resolve(process.cwd(), '../kybersql');
  return {
    packages: [{ name: 'kybersql', root: kybersqlRoot, entries: Object.values(ENTRIES).map((file) => `src/${file}.ts`) }],
    compilerOptions: {
      types: ['node'],
      skipLibCheck: true,
      jsx: 4, // react-jsx
      // Point each of kybersql's entry points at its mounted TypeScript source (package.json points
      // at dist/) and resolve what they and the examples import from kybersql/node_modules.
      paths: {
        ...Object.fromEntries(Object.entries(ENTRIES).map(([name, file]) => [name, [path.join(process.cwd(), `node_modules/kybersql/src/${file}.ts`)]])),
        '@/*': [path.join(process.cwd(), '*')], // an example's own files, by `// @filename:`
        postgres: [path.join(kybersqlRoot, 'node_modules/postgres/types/index.d.ts')],
        '@tanstack/db': [path.join(kybersqlRoot, 'node_modules/@tanstack/db')],
        '@tanstack/react-db': [path.join(kybersqlRoot, 'node_modules/@tanstack/db')],
        ws: [path.join(kybersqlRoot, 'node_modules/@types/ws')],
        kysely: [path.join(kybersqlRoot, 'node_modules/kysely')],
        'drizzle-orm': [path.join(kybersqlRoot, 'node_modules/drizzle-orm')],
        'drizzle-orm/*': [path.join(kybersqlRoot, 'node_modules/drizzle-orm/*')],
      },
    },
    docsLimit: 320,
  };
}
