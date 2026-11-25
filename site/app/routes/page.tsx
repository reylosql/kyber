import { DocsPage, pageMeta } from 'docs-kit/page';
import { pageLoader } from 'docs-kit/page.server';
import type { Route } from './+types/page';
import { Brand } from '@/components/brand';
import { HeroTitle } from '@/components/hero';
import { getMDXComponents } from '@/components/mdx';

// Keep the left table of contents inside one 900px viewport: every top-level section shows, plus
// the key subheadings under Setup and Live queries; the rest stay on the page with their anchors.
const FOLD = ['#identities-and-rls', '#read-replicas', '#fan-out', '#driver', '#how-it-works', '#production', '#alternatives', '#faq'];

export async function loader(args: Route.LoaderArgs) {
  return pageLoader(args);
}

export function meta(args: Route.MetaArgs): Route.MetaDescriptors {
  return pageMeta(args);
}

export default function Page({ loaderData }: Route.ComponentProps) {
  return (
    <DocsPage
      data={loaderData}
      brand={<Brand />}
      title={<HeroTitle>{loaderData.title}</HeroTitle>}
      components={getMDXComponents()}
      fold={FOLD}
    />
  );
}
