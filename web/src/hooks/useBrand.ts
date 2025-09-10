// The issuing organisation's brand on the public pages (Phase 3, S3). Loaded apart from the verify and holder
// answers: a failed or slow brand never changes or delays what the page says about the certificate.
import { useEffect, useLayoutEffect, useState, type RefObject } from 'react';
import { getBrand, type Brand } from '../api/branding';
import { isHexColor } from '../lib/brand';

/** The brand, or null while loading, on any failure, or for a certificate that doesn't exist. */
export function useBrand(publicId: string): Brand | null {
  const [brand, setBrand] = useState<Brand | null>(null);
  useEffect(() => {
    const ctrl = new AbortController();
    setBrand(null);
    getBrand(publicId, ctrl.signal)
      .then((r) => setBrand(r.ok ? r.data : null))
      .catch(() => {}); // aborted: the page moved on
    return () => ctrl.abort();
  }, [publicId]);
  return brand;
}

/**
 * Sets `--brand` and `--on-brand` on the element, which the page's primary button reads. Through the CSSOM: the
 * CSP forbids style attributes, not this. Both values must be #rrggbb (the server's text colour, never guessed).
 */
export function useBrandColors(ref: RefObject<HTMLElement | null>, color: string | null | undefined, ink: string | null | undefined) {
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    if (isHexColor(color) && isHexColor(ink)) {
      el.style.setProperty('--brand', color);
      el.style.setProperty('--on-brand', ink);
    } else {
      el.style.removeProperty('--brand');
      el.style.removeProperty('--on-brand');
    }
  }, [ref, color, ink]);
}
