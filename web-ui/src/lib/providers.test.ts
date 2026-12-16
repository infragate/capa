import { describe, expect, it } from 'bun:test';
import { getAllProviders } from '../../../src/shared/providers';
import {
  PROVIDER_DISPLAY_NAMES,
  contrastRatio,
  getProviderDisplayName,
  providerBrandStyle,
  readableOn,
} from './providers';

describe('PROVIDER_DISPLAY_NAMES', () => {
  it('mirrors the provider registry exactly', () => {
    const fromRegistry = Object.fromEntries(getAllProviders().map((p) => [p.id, p.displayName]));
    expect(PROVIDER_DISPLAY_NAMES).toEqual(fromRegistry);
  });

  it('resolves plugin-manifest aliases', () => {
    expect(getProviderDisplayName('claude')).toBe('Claude Code');
    expect(getProviderDisplayName('unknown-x')).toBe('unknown-x');
  });
});

describe('provider brand colors', () => {
  it('computes WCAG contrast', () => {
    expect(contrastRatio('#000000', '#ffffff')).toBeCloseTo(21, 0);
    expect(contrastRatio('#123456', '#123456')).toBe(1);
  });

  it('drops a brand color that would vanish on the theme background', () => {
    expect(readableOn('#000000', '#0f1120')).toBeUndefined();
    expect(readableOn('#000000', '#ffffff')).toBe('#000000');
  });

  it('gives branded providers an icon and unbranded ones nothing', () => {
    expect(providerBrandStyle('claude')).toHaveProperty('--provider-icon');
    expect(providerBrandStyle('unknown-x')).toEqual({});
    // Multicolor logos are drawn as shipped, never masked.
    expect(providerBrandStyle('pi')).not.toHaveProperty('--provider-icon');
  });
});
