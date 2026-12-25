import { ogCard } from '@/lib/og';

export async function loader() {
  return ogCard({
    breadcrumbs: ['Architecture'],
    title: 'How Kyber works inside Postgres',
  });
}
