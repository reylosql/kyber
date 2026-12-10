import type { ComponentProps } from 'react';
import type { DocsPage } from 'docs-kit/page';

type PageList = NonNullable<ComponentProps<typeof DocsPage>['pages']>;

/** Shared left-column page list for /docs and /how-it-works, placing "On this page" TOC on the right. */
export function docsPages(current: '/docs' | '/how-it-works'): PageList {
  return {
    current,
    groups: [
      {
        label: 'Docs',
        items: [
          { title: 'Documentation', href: '/docs' },
          { title: 'How Kyber works', href: '/how-it-works' },
        ],
      },
    ],
    links: [{ title: 'Reylo', href: 'https://reylo.dev' }],
  };
}
