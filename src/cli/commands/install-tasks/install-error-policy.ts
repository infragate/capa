import type { Capabilities } from '../../../types/capabilities';
import type { InstallCtx } from './context';

export type InstallErrorMode = 'warn' | 'stop';

/** @default warn */
export function getInstallErrorMode(capabilities: Capabilities): InstallErrorMode {
  const raw = capabilities.options?.onInstallError;
  return raw === 'stop' ? 'stop' : 'warn';
}

export function shouldStopOnInstallError(ctx: InstallCtx): boolean {
  return ctx.installErrorMode === 'stop';
}

/** Record a single failure. Throws in `stop` mode. */
export function raiseInstallError(ctx: InstallCtx, message: string): void {
  ctx.failed++;
  (ctx.failures ??= []).push(message);
  if (shouldStopOnInstallError(ctx)) {
    throw new Error(message);
  }
}

/**
 * Record a failure during a batch (e.g. per-skill). Does not throw until batch finish.
 * Failures live in `ctx.failures` only, never also in `ctx.warnings`, so each is shown once.
 */
export function recordInstallFailure(ctx: InstallCtx, message: string): void {
  ctx.failed++;
  (ctx.failures ??= []).push(message);
  if (shouldStopOnInstallError(ctx)) ctx.errors.push(message);
}

/** Mark an already recorded failure as a project setup problem (see `InstallCtx.setupFailures`). */
export function markSetupFailure(ctx: InstallCtx, message: string): void {
  (ctx.setupFailures ??= []).push(message);
}

/** After a batch, throw a summary in `stop` mode when anything failed in the batch (warn mode: the task title already says it). */
export function finishInstallBatch(
  ctx: InstallCtx,
  batchFailed: number,
  summaryMessage: string,
): void {
  if (batchFailed <= 0) return;
  if (shouldStopOnInstallError(ctx)) {
    throw new Error(summaryMessage);
  }
}
