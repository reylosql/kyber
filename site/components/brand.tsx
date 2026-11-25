import { KyberSaber } from '@/components/wordmark';

export function Brand() {
  return (
    <a href="/" className="kyber-brand" aria-label="Kyber home">
      <KyberSaber className="kyber-brand-saber" glow />
      <span className="kyber-brand-word">Kyber</span>
    </a>
  );
}
