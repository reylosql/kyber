import { defineCollections, defineConfig, defineDocs } from 'fumadocs-mdx/config';

const mdxOptions = async (environment: 'bundler' | 'runtime') =>
  (await import('docs-kit/mdx')).docsMdxOptions(environment, {
    langs: ['ts', 'sql', 'sh', 'json'],
  });

export const docs = defineDocs({ dir: 'content/docs', docs: { mdxOptions } });
export const sections = defineCollections({ type: 'doc', dir: 'content/sections', mdxOptions });
export const landing = defineCollections({ type: 'doc', dir: 'content/landing', mdxOptions });

export default defineConfig();
