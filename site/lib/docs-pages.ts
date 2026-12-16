import type { ComponentProps } from 'react';
import type { DocsPage } from 'docs-kit/page';

export type PageList = NonNullable<ComponentProps<typeof DocsPage>['pages']>;

export type DocPageDef = {
  /** File slug under `content/docs/` (`''` for `index.mdx`). */
  slug: string;
  /** Public URL path under `/docs`. */
  href: string;
  /** Short label in the left sidebar and mobile strip. */
  title: string;
  /** Breadcrumbs shown on the page's Open Graph social card. */
  breadcrumbs: readonly string[];
  /** Sidebar group label (`undefined` for the top unlabeled core group). */
  group?: string;
};

export const DOC_PAGES: readonly DocPageDef[] = [
  // Core (unlabeled top group)
  { slug: '', href: '/docs', title: 'Quickstart', breadcrumbs: ['Docs'] },
  { slug: 'live-queries', href: '/docs/live-queries', title: 'Live queries', breadcrumbs: ['Docs'] },
  { slug: 'identities', href: '/docs/identities', title: 'Identities & RLS', breadcrumbs: ['Docs'] },
  { slug: 'replicas', href: '/docs/replicas', title: 'Read replicas', breadcrumbs: ['Docs'] },
  { slug: 'scaling', href: '/docs/scaling', title: 'Scaling & fan-out', breadcrumbs: ['Docs'] },
  { slug: 'ephemeral-state', href: '/docs/ephemeral-state', title: 'Ephemeral state', breadcrumbs: ['Docs'] },
  { slug: 'recipes', href: '/docs/recipes', title: 'Recipes', breadcrumbs: ['Docs'] },

  // Deploying
  { slug: 'deploy', href: '/docs/deploy', title: 'Overview', breadcrumbs: ['Docs', 'Deploying'], group: 'Deploying' },
  { slug: 'deploy-docker', href: '/docs/deploy/docker', title: 'Docker', breadcrumbs: ['Docs', 'Deploying'], group: 'Deploying' },
  { slug: 'deploy-linux', href: '/docs/deploy/linux', title: 'Linux & VPS', breadcrumbs: ['Docs', 'Deploying'], group: 'Deploying' },
  { slug: 'deploy-kubernetes', href: '/docs/deploy/kubernetes', title: 'Kubernetes', breadcrumbs: ['Docs', 'Deploying'], group: 'Deploying' },
  { slug: 'deploy-platforms', href: '/docs/deploy/platforms', title: 'Cloud platforms', breadcrumbs: ['Docs', 'Deploying'], group: 'Deploying' },
  { slug: 'deploy-production', href: '/docs/deploy/production', title: 'Production', breadcrumbs: ['Docs', 'Deploying'], group: 'Deploying' },

  // Compare
  { slug: 'compare', href: '/docs/compare', title: 'Overview', breadcrumbs: ['Docs', 'Compare'], group: 'Compare' },
  { slug: 'compare-supabase', href: '/docs/compare/supabase', title: 'Supabase Realtime', breadcrumbs: ['Docs', 'Compare'], group: 'Compare' },
  { slug: 'compare-electric', href: '/docs/compare/electric', title: 'Electric', breadcrumbs: ['Docs', 'Compare'], group: 'Compare' },
  { slug: 'compare-zero', href: '/docs/compare/zero', title: 'Zero', breadcrumbs: ['Docs', 'Compare'], group: 'Compare' },
  { slug: 'compare-convex', href: '/docs/compare/convex', title: 'Convex', breadcrumbs: ['Docs', 'Compare'], group: 'Compare' },
  { slug: 'compare-neon', href: '/docs/compare/neon', title: 'Neon Realtime', breadcrumbs: ['Docs', 'Compare'], group: 'Compare' },
  { slug: 'compare-drizzle-pulse', href: '/docs/compare/drizzle-pulse', title: 'Drizzle Pulse', breadcrumbs: ['Docs', 'Compare'], group: 'Compare' },
  { slug: 'compare-ivm', href: '/docs/compare/ivm', title: 'Materialize & Feldera', breadcrumbs: ['Docs', 'Compare'], group: 'Compare' },
  { slug: 'compare-listen-notify', href: '/docs/compare/listen-notify', title: 'LISTEN/NOTIFY & Polling', breadcrumbs: ['Docs', 'Compare'], group: 'Compare' },

  // Reference
  { slug: 'driver', href: '/docs/driver', title: 'TypeScript driver', breadcrumbs: ['Docs', 'Reference'], group: 'Reference' },
  { slug: 'clients', href: '/docs/clients', title: 'Other languages', breadcrumbs: ['Docs', 'Reference'], group: 'Reference' },
  { slug: 'protocol', href: '/docs/protocol', title: 'Protocol', breadcrumbs: ['Docs', 'Reference'], group: 'Reference' },
  { slug: 'how-it-works', href: '/docs/how-it-works', title: 'How it works', breadcrumbs: ['Docs', 'Reference'], group: 'Reference' },
  { slug: 'faq', href: '/docs/faq', title: 'FAQ', breadcrumbs: ['Docs', 'Reference'], group: 'Reference' },
];

const BY_SLUG = new Map(DOC_PAGES.map((p) => [p.slug, p]));
const BY_HREF = new Map(DOC_PAGES.map((p) => [p.href, p]));

export function pageBySlug(slug: string): DocPageDef | undefined {
  return BY_SLUG.get(slug);
}

export function pageByHref(href: string): DocPageDef | undefined {
  return BY_HREF.get(href.replace(/\/$/, '') || '/');
}

export function slugToUrl(slug: string): string {
  if (slug === 'whitepaper') return '/whitepaper';
  return BY_SLUG.get(slug)?.href ?? (slug ? `/docs/${slug}` : '/docs');
}

export function ogSlugFor(slug: string): string {
  return slug === '' ? 'docs' : slug;
}

export function slugFromOgParam(param: string): string | undefined {
  if (param === 'docs') return '';
  return BY_SLUG.has(param) ? param : undefined;
}

/** Build the grouped left-column page list for DocsShell, matching Reylo's sidebar structure. */
export function docsPages(current: string): PageList {
  const groups: PageList['groups'] = [];
  for (const page of DOC_PAGES) {
    let group = groups.find((g) => g.label === page.group);
    if (!group) {
      group = { label: page.group, items: [] };
      groups.push(group);
    }
    group.items.push({ title: page.title, href: page.href });
  }
  return {
    current,
    groups,
    linksLabel: 'Links',
    links: [
      { title: 'Whitepaper', href: '/whitepaper' },
      { title: 'Benchmarks', href: 'https://github.com/reylosql/kyber/tree/main/benchmarks' },
      { title: 'npm', href: 'https://www.npmjs.com/package/kybersql' },
      { title: 'Reylo', href: 'https://reylo.dev' },
    ],
  };
}
