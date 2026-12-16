// Browser-safe provider display-name lookup.
// Mirrors `displayName` values from `src/shared/providers/registry.ts` without the
// Node-specific imports (homedir, fs, xdg-basedir) that prevent that module from
// running in the browser.
//
// Keep this in sync when adding a new provider to the registry (a test enforces
// that the keys match the registry ids). See issue #G5.

import type { CSSProperties } from 'react';
import { type ProviderBrand, providerBrands } from '../../../src/shared/providers/brands';

export const PROVIDER_DISPLAY_NAMES: Record<string, string> = {
  amp: 'Amp',
  antigravity: 'Antigravity',
  augment: 'Augment',
  'claude-code': 'Claude Code',
  openclaw: 'OpenClaw',
  cline: 'Cline',
  codebuddy: 'CodeBuddy',
  codex: 'Codex',
  'command-code': 'Command Code',
  continue: 'Continue',
  crush: 'Crush',
  cursor: 'Cursor',
  droid: 'Droid',
  'gemini-cli': 'Gemini CLI',
  'github-copilot': 'GitHub Copilot',
  grok: 'Grok Build CLI',
  goose: 'Goose',
  junie: 'Junie',
  'iflow-cli': 'iFlow CLI',
  kilo: 'Kilo Code',
  'kimi-cli': 'Kimi Code CLI',
  'kiro-cli': 'Kiro CLI',
  kode: 'Kode',
  mcpjam: 'MCPJam',
  'mistral-vibe': 'Mistral Vibe',
  mux: 'Mux',
  opencode: 'OpenCode',
  openhands: 'OpenHands',
  pi: 'Pi',
  qoder: 'Qoder',
  'qwen-code': 'Qwen Code',
  replit: 'Replit',
  roo: 'Roo Code',
  trae: 'Trae',
  'trae-cn': 'Trae CN',
  windsurf: 'Windsurf',
  zencoder: 'Zencoder',
  neovate: 'Neovate',
  pochi: 'Pochi',
  adal: 'AdaL',
};

/** Plugin-manifest provider ids that map onto a registry id. */
const PROVIDER_ALIASES: Record<string, string> = {
  claude: 'claude-code',
  copilot: 'github-copilot',
};

/**
 * Resolve a provider id to its human-readable display name.
 * Falls back to the raw id if unknown so the UI never shows an empty string.
 */
export function getProviderDisplayName(id: string | null | undefined): string {
  if (!id) return '';
  const key = id.toLowerCase();
  return PROVIDER_DISPLAY_NAMES[PROVIDER_ALIASES[key] ?? key] ?? id;
}

/** Theme card backgrounds (`--bg-secondary` in index.css) the badges sit on. */
const BADGE_BG = { dark: '#0f1120', light: '#ffffff' } as const;

function luminance(hex: string): number {
  const [r, g, b] = [1, 3, 5].map((i) => {
    const c = parseInt(hex.slice(i, i + 2), 16) / 255;
    return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

/** WCAG contrast ratio between two `#RRGGBB` colors. */
export function contrastRatio(a: string, b: string): number {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
}

/** Brand color if it reads on `bg` (3:1, the WCAG bar for graphics), else undefined. */
export function readableOn(color: string, bg: string): string | undefined {
  return contrastRatio(color, bg) >= 3 ? color : undefined;
}

/** Brand data for a provider id (aliases resolved), or undefined for unknown / unbranded ones. */
export function getProviderBrand(id: string): ProviderBrand | undefined {
  const key = id.toLowerCase();
  return providerBrands[PROVIDER_ALIASES[key] ?? key];
}

/** The logo as a data URL (for an <img>, or as a CSS mask). */
export function providerIconUrl(brand: ProviderBrand): string {
  return `data:image/svg+xml,${encodeURIComponent(brand.icon)}`;
}

/**
 * CSS variables for `.provider-badge` / `.provider-icon`: the single-color logo as a
 * mask and the brand color per theme. A color too dark or light for a theme is left unset so the
 * badge falls back to the neutral text color there.
 */
export function providerBrandStyle(id: string): CSSProperties {
  const brand = getProviderBrand(id);
  if (!brand) return {};
  const style: Record<string, string> = {};
  if (!brand.multicolor) style['--provider-icon'] = `url("${providerIconUrl(brand)}")`;
  const dark = readableOn(brand.color, BADGE_BG.dark);
  const light = readableOn(brand.color, BADGE_BG.light);
  if (dark) style['--brand-on-dark'] = dark;
  if (light) style['--brand-on-light'] = light;
  return style as CSSProperties;
}
