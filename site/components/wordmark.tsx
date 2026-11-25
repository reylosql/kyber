// Kyber's mark: a faceted crystal framed by two chevrons, matching Reylo's stroke weight and
// corner radius (geometry from marks.mjs B1). Ready to swap if a final mark is chosen.
export const kyberMark = {
  viewBox: '0 0 443.29 319.81',
  width: 443.29,
  height: 319.81,
  d: 'M137.585 0A11.2 11.2 0 0 1 147.284 16.8L67.896 154.304A11.2 11.2 0 0 0 67.896 165.504L147.284 303.008A11.2 11.2 0 0 1 137.585 319.808L98.787 319.808A11.2 11.2 0 0 1 89.087 314.208L3.233 165.504A11.2 11.2 0 0 1 3.233 154.304L89.087 5.6A11.2 11.2 0 0 1 98.787 0ZM211.947 16.8A11.2 11.2 0 0 1 231.346 16.8L295.146 127.305A11.2 11.2 0 0 1 296.647 132.905L296.647 186.903A11.2 11.2 0 0 1 295.146 192.503L231.346 303.008A11.2 11.2 0 0 1 211.947 303.008L148.147 192.503A11.2 11.2 0 0 1 146.647 186.903L146.647 132.905A11.2 11.2 0 0 1 148.147 127.305ZM344.507 0A11.2 11.2 0 0 1 354.207 5.6L440.061 154.304A11.2 11.2 0 0 1 440.061 165.504L354.207 314.208A11.2 11.2 0 0 1 344.507 319.808L305.709 319.808A11.2 11.2 0 0 1 296.01 303.008L375.398 165.504A11.2 11.2 0 0 0 375.398 154.304L296.01 16.8A11.2 11.2 0 0 1 305.709 0Z',
};

export function Mark({ className }: { className?: string }) {
  return (
    <svg viewBox={kyberMark.viewBox} fill="currentColor" aria-hidden="true" className={className}>
      <path d={kyberMark.d} />
    </svg>
  );
}
