import { describe, it, expect } from 'bun:test';
import type { InstallCtx } from '../context';
import { reportPluginResults } from '../resolve-plugins';

const FAILED = 'Plugin "glab" failed to resolve and was skipped: No plugin manifest found';
const NOTE = 'Skill "handoff" is provided by plugins "a" and "b"';

function ctx(declared: number, resolved: number, mode: 'warn' | 'stop' = 'warn'): InstallCtx {
  return {
    installErrorMode: mode,
    failed: 0,
    failures: [],
    warnings: [],
    errors: [],
    capabilities: { plugins: Array.from({ length: declared }, (_, i) => ({ id: `p${i}` })) },
    capabilitiesToUse: { resolvedPlugins: Array.from({ length: resolved }, (_, i) => ({ id: `p${i}` })) },
  } as unknown as InstallCtx;
}

describe('reportPluginResults', () => {
  it('counts a failed plugin as a failure when the others resolved', () => {
    const c = ctx(2, 1);
    expect(reportPluginResults(c, { warnings: [FAILED, NOTE], failures: [FAILED] })).toBe(true);
    expect(c.failed).toBe(1);
    expect(c.failures).toEqual([FAILED]);
    // Reported once: as the failure; only the unrelated note is a warning.
    expect(c.warnings).toEqual([NOTE]);
  });

  it('fails the plugin step when every plugin failed, without repeating the message', () => {
    const c = ctx(1, 0);
    expect(reportPluginResults(c, { warnings: [FAILED], failures: [FAILED] })).toBe(false);
    expect(c.failed).toBe(1);
    expect(c.failures).toEqual([FAILED]);
    expect(c.warnings).toEqual([]);
  });

  it('counts every blocked plugin skill, not every grouped line', () => {
    const c = ctx(1, 1);
    const skillFailures = { messages: ['blocked', '3 plugin skill(s) not installed for cursor because of the problem above: a, b, c'], count: 3 };
    expect(reportPluginResults(c, { warnings: [], failures: [], skillFailures })).toBe(true);
    expect(c.failed).toBe(3);
    expect(c.failures).toEqual(skillFailures.messages);
    expect(c.warnings).toEqual([]);
  });

  it('leaves a clean resolve alone', () => {
    const c = ctx(2, 2);
    expect(reportPluginResults(c, { warnings: [NOTE], failures: [] })).toBe(true);
    expect(c.failed).toBe(0);
    expect(c.warnings).toEqual([NOTE]);
  });

  it('keeps a warning that only mentions the words as a warning', () => {
    // A resolved plugin's own diagnostic can echo any text, e.g. an mcp.json key.
    const echo = 'Plugin "ok" mcp.json: unknown field "failed to resolve and was skipped"';
    const c = ctx(1, 1);
    expect(reportPluginResults(c, { warnings: [echo], failures: [] })).toBe(true);
    expect(c.failed).toBe(0);
    expect(c.warnings).toEqual([echo]);
  });

  it('records the failure as an error in stop mode, so install exits non-zero', () => {
    const c = ctx(2, 1, 'stop');
    expect(reportPluginResults(c, { warnings: [FAILED], failures: [FAILED] })).toBe(true);
    expect(c.errors).toEqual([FAILED]);
  });

  it('stops the install in stop mode when plugin skills could not be copied, like core skills', () => {
    const c = ctx(1, 1, 'stop');
    const skillFailures = {
      messages: ['blocked', '2 plugin skill(s) not installed for cursor because of the problem above: a, b'],
      count: 2,
    };
    expect(() => reportPluginResults(c, { warnings: [], failures: [], skillFailures })).toThrow(
      '2 plugin skill(s) failed to install',
    );
    // The causes are recorded before the stop, so they are still reported.
    expect(c.failures).toEqual(skillFailures.messages);
    expect(c.failed).toBe(2);
  });

  it('keeps going in warn mode when plugin skills could not be copied', () => {
    const c = ctx(1, 1);
    const skillFailures = { messages: ['Failed to install skill "a" for cursor: blocked'], count: 1 };
    expect(reportPluginResults(c, { warnings: [], failures: [], skillFailures })).toBe(true);
    expect(c.failed).toBe(1);
  });

  it('marks blocked-folder lines as setup problems and says an already reported cause once', () => {
    const c = ctx(1, 1);
    const root = 'capa cannot install into .claude/skills: it links outside this project.';
    c.failures.push(root);
    c.failed = 1;
    const line = '2 plugin skill(s) not installed for claude-code because of the problem above: a, b';
    const skillFailures = { messages: [root, line], count: 2, setup: [line] };
    expect(reportPluginResults(c, { warnings: [], failures: [], skillFailures })).toBe(true);
    expect(c.failures).toEqual([root, line]);
    expect(c.setupFailures).toEqual([line]);
    // The earlier root failure, plus each blocked skill.
    expect(c.failed).toBe(3);
  });
});
