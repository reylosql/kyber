import { DocsPage } from 'docs-kit/page';
import { pageLoader } from 'docs-kit/page.server';
import { siteMeta } from 'docs-kit/site';
import type { Route } from './+types/how-it-works';
import { Brand } from '@/components/brand';
import { getMDXComponents } from '@/components/mdx';
import site from '@/docs.config';
import { docsPages } from '@/lib/docs-pages';

export async function loader() {
  return pageLoader({ params: { slug: 'how-it-works' } });
}

export function meta({ loaderData }: Route.MetaArgs): Route.MetaDescriptors {
  if (!loaderData) return [];
  return siteMeta(site, {
    title: `${loaderData.title} — ${site.name}`,
    description: loaderData.description,
    url: `${site.url}/how-it-works`,
    markdown: loaderData.markdown,
    image: loaderData.image,
    type: 'article',
  });
}

export default function HowItWorks({ loaderData }: Route.ComponentProps) {
  return (
    <DocsPage
      data={loaderData}
      brand={<Brand />}
      title="How Kyber makes any Postgres query live"
      pages={docsPages('/how-it-works')}
      pageTitle="How Kyber works"
      components={getMDXComponents()}
    />
  );
}
