import { useState } from 'react';
import type { Brand } from '../../../api/branding';
import './BrandHeader.css';

/**
 * The issuer's letterhead on the public pages: their logo beside their name. Rendered only when there is a logo;
 * the name alone is already in the facts below. The logo's alt is empty because the name sits next to it.
 */
export function BrandHeader({ brand }: { brand: Brand | null }) {
  const [failed, setFailed] = useState<string | null>(null);
  if (!brand?.logoUrl || failed === brand.logoUrl) return null;
  return (
    <div className="brand-header">
      <img className="brand-header__logo" src={brand.logoUrl} alt="" height={48} onError={() => setFailed(brand.logoUrl)} />
      <p className="brand-header__name">{brand.name}</p>
    </div>
  );
}
