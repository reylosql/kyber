import browserCollections from 'collections/browser';
import { DocsShell } from 'docs-kit/shell';
import { ogImage, source } from 'docs-kit/page.server';
import { siteMeta, structuredData } from 'docs-kit/site';
import type { Root } from 'fumadocs-core/page-tree';
import type { CompiledMDXProperties } from 'fumadocs-mdx';
import { use, useMemo } from 'react';
import type { Route } from './+types/home';
import { Brand } from '@/components/brand';
import { HeroTitle } from '@/components/hero';
import { getMDXComponents } from '@/components/mdx';
import site from '@/docs.config';

type LoadedLanding = Pick<CompiledMDXProperties, 'default' | 'toc'>;
const collections = browserCollections as unknown as {
  landing: { raw: Record<string, () => Promise<LoadedLanding>> };
};

let cachedLanding: Promise<LoadedLanding> | undefined;
function loadLanding(): Promise<LoadedLanding> {
  if (!cachedLanding) {
    const load = collections.landing.raw['./index.mdx'];
    if (!load) throw new Error('content/landing/index.mdx is missing');
    cachedLanding = load();
  }
  return cachedLanding;
}

export async function loader() {
  return {
    title: site.name,
    description: site.description ?? '',
    tree: source.getPageTree(),
    image: await ogImage(''),
    markdown: `${site.url}/llms.txt`,
  };
}

export function meta({ loaderData }: Route.MetaArgs): Route.MetaDescriptors {
  if (!loaderData) return [];
  return siteMeta(site, {
    title: site.title,
    description: loaderData.description,
    url: site.url,
    markdown: loaderData.markdown,
    image: loaderData.image,
    type: 'website',
  });
}

export default function Home({ loaderData }: Route.ComponentProps) {
  return useMemo(() => <HomeContent loaderData={loaderData} />, [loaderData]);
}

function HomeContent({ loaderData }: Pick<Route.ComponentProps, 'loaderData'>) {
  const file = use(loadLanding());
  const components = getMDXComponents();
  const json = structuredData(site, loaderData.description);

  return (
    <DocsShell
      tree={loaderData.tree as Root}
      title={<HeroTitle>{loaderData.title}</HeroTitle>}
      toc={[]}
      centered="44rem"
      brand={<Brand />}
      github={site.repo}
      before={json ? <script type="application/ld+json" dangerouslySetInnerHTML={{ __html: json }} /> : undefined}
      footer={site.footer}
    >
      <file.default components={components} />
    </DocsShell>
  );
}
