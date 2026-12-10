import { DrawApp } from '@/components/draw-app';

export function meta() {
  return [{ title: 'Draw — Kyber' }, { name: 'robots', content: 'noindex' }];
}

export default function Draw() {
  return <DrawApp />;
}
