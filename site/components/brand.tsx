import { Mark } from '@/components/wordmark';

export function Brand() {
  return (
    <a href="/" className="kyber-brand">
      <Mark className="kyber-brand-mark" />
      <span className="kyber-brand-word">Kyber</span>
    </a>
  );
}
