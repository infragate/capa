import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { AlertTriangle, CheckCircle2, Info, Loader2, XCircle } from 'lucide-react';
import { useApplyProject, useApplyStatus } from '../hooks';
import { applyStripView } from '../lib/applyStrip';

const buttonClass =
  'inline-flex shrink-0 items-center gap-1.5 rounded-sm border border-current/30 px-3 py-1.5 text-xs font-medium transition-colors hover:bg-hover-bg cursor-pointer disabled:opacity-50';

/**
 * Status of applying saved capabilities to the project: running, applied,
 * applied with problems (with Retry), and the "Apply changes" banner for
 * edits made outside the Web UI.
 */
export function ApplyStatusStrip({ projectId }: { projectId: string }) {
  const { t } = useTranslation('projects');
  const { data: status } = useApplyStatus(projectId);
  const apply = useApplyProject(projectId);
  const [dismissed, setDismissed] = useState<string | null>(null);
  const view = applyStripView(status, dismissed);

  if (view.kind === 'hidden') return null;

  if (view.kind === 'running') {
    return (
      <div role="status" className="mb-5 flex items-center gap-3 rounded-sm border border-info-border bg-info-bg px-4 py-3 text-[13px] text-info-text">
        <Loader2 size={16} className="shrink-0 animate-spin" />
        <span>
          {t(view.queued ? 'apply.waiting' : 'apply.running')}
          {view.task ? ` · ${view.task}` : ''}
        </span>
      </div>
    );
  }

  if (view.kind === 'pending') {
    return (
      <div className="mb-5 flex items-center justify-between gap-4 rounded-sm border border-info-border bg-info-bg px-4 py-3 text-[13px] text-info-text">
        <div className="flex items-center gap-3">
          <Info size={16} className="shrink-0" />
          <span>{t('apply.pending')}</span>
        </div>
        <button type="button" className={buttonClass} disabled={apply.isPending} onClick={() => apply.mutate()}>
          {t('apply.applyNow')}
        </button>
      </div>
    );
  }

  const notices = view.notices.length > 0 && (
    <ul className="mt-1 list-disc space-y-0.5 pl-5 text-xs">
      {view.notices.map((n) => (
        <li key={n}>{n}</li>
      ))}
    </ul>
  );

  if (view.kind === 'applied') {
    return (
      <div role="status" className="mb-5 flex items-start justify-between gap-4 rounded-sm border border-success-border bg-success-bg px-4 py-3 text-[13px] text-success-text">
        <div className="flex items-start gap-3">
          <CheckCircle2 size={16} className="mt-0.5 shrink-0" />
          <div>
            <span>{t('apply.applied')}</span>
            {notices}
          </div>
        </div>
        <button type="button" className={buttonClass} onClick={() => setDismissed(view.applyId)}>
          {t('apply.dismiss')}
        </button>
      </div>
    );
  }

  const Icon = view.failed ? XCircle : AlertTriangle;
  return (
    <div role="alert" className="mb-5 flex items-start justify-between gap-4 rounded-sm border border-error-border bg-error-bg px-4 py-3 text-[13px] text-error-text">
      <div className="flex min-w-0 items-start gap-3">
        <Icon size={16} className="mt-0.5 shrink-0" />
        <div className="min-w-0">
          <span>
            {view.failed
              ? t('apply.failed')
              : t('apply.problems', { count: view.messages.length + view.setup.length })}
          </span>
          {view.setup.length > 0 && (
            <div className="mt-1 text-xs">
              <p className="font-medium">{t('apply.setup')}</p>
              <ul className="mt-0.5 list-disc space-y-0.5 pl-5">
                {view.setup.map((m) => (
                  <li key={m} className="whitespace-pre-wrap break-words">
                    {m}
                  </li>
                ))}
              </ul>
            </div>
          )}
          {view.messages.length > 0 && (
            <ul className="mt-1 list-disc space-y-0.5 pl-5 text-xs">
              {view.messages.map((m) => (
                <li key={m} className="whitespace-pre-wrap break-words">
                  {m}
                </li>
              ))}
            </ul>
          )}
          {view.needsCredentials && <p className="mt-1 text-xs">{t('apply.credentials')}</p>}
          {notices}
        </div>
      </div>
      <div className="flex shrink-0 gap-2">
        <button type="button" className={buttonClass} disabled={apply.isPending} onClick={() => apply.mutate()}>
          {t(view.retry ? 'apply.retry' : 'apply.checkAgain')}
        </button>
        <button type="button" className={buttonClass} onClick={() => setDismissed(view.applyId)}>
          {t('apply.dismiss')}
        </button>
      </div>
    </div>
  );
}
