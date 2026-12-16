import { useEffect, useRef, useState } from 'react';
import * as Dialog from '@radix-ui/react-dialog';
import { useTranslation } from 'react-i18next';
import { setSurfaceConfirmer, type SurfaceConfirmation } from '../../lib/api';

/**
 * Asks before a save starts running new commands (stdio servers, hooks,
 * command tools, plugins, secret commands), the same check `capa install`
 * prompts for. Mounted once; the API client calls it on a 409.
 */
export function SurfaceConfirmDialog() {
  const { t } = useTranslation();
  const [pending, setPending] = useState<SurfaceConfirmation | null>(null);
  const resolveRef = useRef<((ok: boolean) => void) | null>(null);

  useEffect(() => {
    setSurfaceConfirmer(
      (confirmation) =>
        new Promise<boolean>((resolve) => {
          resolveRef.current?.(false);
          resolveRef.current = resolve;
          setPending(confirmation);
        }),
    );
    return () => setSurfaceConfirmer(null);
  }, []);

  const answer = (ok: boolean) => {
    resolveRef.current?.(ok);
    resolveRef.current = null;
    setPending(null);
  };

  return (
    <Dialog.Root open={!!pending} onOpenChange={(open) => !open && answer(false)}>
      <Dialog.Portal>
        <Dialog.Overlay className="ui-overlay fixed inset-0 z-50 bg-black/50" />
        <Dialog.Content className="ui-dialog fixed z-50 flex max-h-[min(720px,92vh)] w-[min(640px,96vw)] flex-col overflow-hidden rounded-lg border border-border-primary bg-bg-secondary shadow-xl">
          <div className="border-b border-border-secondary px-5 py-4">
            <Dialog.Title className="text-base font-medium text-text-primary">
              {t('surface.title')}
            </Dialog.Title>
            <Dialog.Description className="mt-1 text-xs text-text-secondary">
              {t('surface.description')}
            </Dialog.Description>
          </div>
          <pre className="min-h-0 flex-1 overflow-auto px-5 py-4 font-mono text-xs text-text-primary whitespace-pre-wrap">
            {pending?.surface}
          </pre>
          <div className="flex justify-end gap-2 border-t border-border-secondary px-5 py-3">
            <button
              type="button"
              onClick={() => answer(false)}
              className="rounded-sm border border-border-primary px-3 py-1.5 text-xs font-medium text-text-secondary hover:bg-hover-bg cursor-pointer"
            >
              {t('surface.cancel')}
            </button>
            <button
              type="button"
              onClick={() => answer(true)}
              className="rounded-sm bg-accent-primary px-3 py-1.5 text-xs font-medium text-white hover:opacity-90 cursor-pointer"
            >
              {t('surface.confirm')}
            </button>
          </div>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
