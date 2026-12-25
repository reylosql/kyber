import type { Route } from 'darjeeling/route';
import { siteMeta } from 'darjeeling/site';
import newsreaderLatin from '../../assets/fonts/newsreader-latin.woff2?url';
import { HowKyberWorksEssay } from '@/components/how-kyber-works/essay';
import site from '@/docs.config';
import { pageOgImage } from '@/lib/og-url.server';

const TITLE = 'How Kyber works';
const DESCRIPTION =
  'An interactive guide to how Kyber turns Postgres SELECT queries into live diff streams using plan observation, in-process WAL matching, keyed probes, and shared-memory delivery.';

export const links: Route.LinksFunction = () => [
  { rel: 'preload', href: newsreaderLatin, as: 'font', type: 'font/woff2', crossOrigin: 'anonymous' as const },
];

export async function loader() {
  const image = await pageOgImage('/og/how-it-works.png', 'app/routes/og-how-it-works.tsx');
  return { title: TITLE, description: DESCRIPTION, image, markdown: `${site.url}/docs/how-it-works.md` };
}

export function meta({ loaderData }: Route.MetaArgs<typeof loader>): Route.MetaDescriptors {
  if (!loaderData) return [];
  return siteMeta(
    { ...site, ogAlt: 'How Kyber works: Interactive guide to live queries inside Postgres' },
    {
      title: `${loaderData.title} — ${site.name}`,
      description: loaderData.description,
      url: `${site.url}/how-it-works`,
      markdown: loaderData.markdown,
      image: loaderData.image,
      type: 'article',
    },
  );
}

export default function HowItWorksRoute() {
  return <HowKyberWorksEssay />;
}
