import { describe, expect, it } from 'bun:test';
import { providerBrands } from '../brands';
import { getAllProviderIds } from '../index';

describe('providerBrands', () => {
  const ids = new Set(getAllProviderIds());

  for (const [id, brand] of Object.entries(providerBrands)) {
    it(`${id}: known provider, valid color, safe icon`, () => {
      expect(ids.has(id)).toBe(true);
      expect(brand.color).toMatch(/^#[0-9A-F]{6}$/);
      const svg = brand.icon.trim();
      expect(svg.startsWith('<svg')).toBe(true);
      expect(svg).toContain('viewBox=');
      // Shipped as markup: no scripts, handlers, external refs or embedded docs.
      expect(svg).not.toMatch(/<script|<foreignObject|<image|\son\w+=|javascript:|href=["'](?!#)|@import|url\((?!#)/i);
      expect(svg.length).toBeLessThan(32 * 1024);
    });
  }
});
