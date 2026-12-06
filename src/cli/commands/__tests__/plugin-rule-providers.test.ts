import { describe, expect, it } from 'bun:test';
import { pluginRuleProviders } from '../plugin-install';

describe('pluginRuleProviders (#381)', () => {
  const active = ['claude-code', 'cursor', 'codex', 'windsurf'];

  it('keeps generic rules everywhere when no harness brought its own', () => {
    expect(pluginRuleProviders([{}], active)).toEqual([undefined]);
  });

  it('gives native rules to their harness and generic ones to the rest', () => {
    const rules = [{}, { providers: ['cursor'] }, { providers: ['windsurf'] }];
    expect(pluginRuleProviders(rules, active)).toEqual([
      ['claude-code', 'codex'],
      ['cursor'],
      ['windsurf'],
    ]);
  });

  it('drops native rules for harnesses that are not active', () => {
    expect(pluginRuleProviders([{ providers: ['kiro-cli'] }], active)).toEqual([[]]);
  });

  it('resolves provider aliases', () => {
    expect(pluginRuleProviders([{}, { providers: ['claude-code'] }], ['claude', 'cursor'])).toEqual([
      ['cursor'],
      ['claude-code'],
    ]);
  });
});
