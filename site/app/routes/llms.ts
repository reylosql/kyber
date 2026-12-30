// `/llms.txt` (https://llmstxt.org): one line for each page, linking its Markdown, so that an agent
// reads the pages it needs. Every page in one file is `/llms-full.txt`.
import { markdownHref, sitePageSlugs, source } from 'darjeeling/page.server';
import site from '@/docs.config';
import { blogUrl, publishedPosts } from '@/lib/blog.server';
import { DOC_PAGES, pageBySlug } from '@/lib/docs-pages';

const sections = new Set(DOC_PAGES.flatMap((page) => page.parent ?? []));

function entry(slug: string): string {
  const { title, description } = source.getPage(slug ? slug.split('/') : [])!.data;
  return `- [${title}](${markdownHref(slug)}): ${description}`;
}

export function loader() {
  // A section's own page heads its section; the pages outside a section come first.
  const groups = new Map<string, string[]>([['Docs', []]]);
  for (const slug of sitePageSlugs()) {
    const page = pageBySlug(slug);
    const section = page?.parent ?? (sections.has(slug) ? slug : undefined);
    const group = section === undefined ? 'Docs' : pageBySlug(section)!.title;
    groups.set(group, [...(groups.get(group) ?? []), entry(slug)]);
  }
  if (publishedPosts.length > 0) {
    groups.set('Blog', publishedPosts.map((post) => `- [${post.title}](${site.url}${blogUrl}/${post.slug}.md): ${post.description}`));
  }
  const text = [
    `# ${site.name}`,
    `> ${site.description}`,
    `Every page below is Markdown. All of them in one file: [llms-full.txt](${site.url}/llms-full.txt).`,
    ...[...groups].map(([title, entries]) => `## ${title}\n\n${entries.join('\n')}`),
  ];
  return new Response(`${text.join('\n\n')}\n`, { headers: { 'Content-Type': 'text/markdown; charset=utf-8' } });
}
