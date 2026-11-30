import { useQuery } from '@tanstack/react-query';
import { CheckCircle2, Eye, Loader2, PlayCircle, Printer, TriangleAlert } from 'lucide-react';
import { useMemo, useState, type ReactElement } from 'react';
import type { PrinterDto, SettingsDto } from '@posshope/shared';
import { useI18n, type TranslationKey } from '../../i18n';
import { api } from '../../lib/api';
import { canPrintSilently, printHtmlWithDialog } from '../../lib/print-service';
import {
  buildTestScenarios,
  runPrintTest,
  type TestRow,
  type TestRun,
  type TestScenarioId,
} from '../../lib/print-test';
import { cn } from '../../lib/utils';
import { Button } from '../ui/button';
import { Dialog, DialogContent, DialogFooter } from '../ui/dialog';
import { StatusBadge } from '../ui/status-badge';
import { toast } from '../ui/toast';

const TONE: Record<TestRow['status'], 'green' | 'amber' | 'red' | 'neutral' | 'blue'> = {
  printed: 'green',
  warning: 'amber',
  'not-needed': 'neutral',
  skipped: 'amber',
  failed: 'red',
  ready: 'blue',
};

/**
 * "Test service (all printers)": runs the print service with the saved
 * printers, categories and layouts for a till order, a website order and a
 * website order that only one station should print.
 */
export function PrintServiceTest({
  open,
  onOpenChange,
  printers,
  settings,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  printers: readonly PrinterDto[];
  settings: SettingsDto | null | undefined;
}): ReactElement {
  const { t } = useI18n();
  const silent = canPrintSilently();
  const catalog = useQuery({
    queryKey: ['menu', 'catalog'],
    queryFn: () => api.menu.catalog(),
    enabled: open,
    staleTime: 60_000,
  });
  const scenarios = useMemo(
    () => buildTestScenarios(printers, catalog.data?.items ?? [], settings),
    [printers, catalog.data, settings],
  );
  const [scenarioId, setScenarioId] = useState<TestScenarioId>('POS');
  const [run, setRun] = useState<TestRun | null>(null);
  const [running, setRunning] = useState(false);
  const [preview, setPreview] = useState<string | null>(null);
  const scenario = scenarios.find((candidate) => candidate.id === scenarioId) ?? null;

  const choose = (id: TestScenarioId): void => {
    setScenarioId(id);
    setRun(null);
    setPreview(null);
  };

  const start = async (): Promise<void> => {
    if (!scenario?.available) return;
    setRunning(true);
    setPreview(null);
    try {
      setRun(await runPrintTest(scenario, printers, settings));
    } catch (error) {
      toast.error(error instanceof Error ? error.message : t('printers.serviceTest.runFailed'));
    } finally {
      setRunning(false);
    }
  };

  /** Browser: one print dialog per ticket, in order. */
  const printAllWithDialog = async (): Promise<void> => {
    for (const row of run?.rows ?? []) {
      if (row.html) await printHtmlWithDialog(row.html, row.printer.paperWidth);
    }
  };

  const printing = run?.rows.filter((row) => row.html) ?? [];

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        title={t('printers.serviceTest.title')}
        description={t(
          silent
            ? 'printers.serviceTest.descriptionDesktop'
            : 'printers.serviceTest.descriptionBrowser',
        )}
        className="max-w-4xl"
      >
        <div className="space-y-4">
          <div className="grid gap-2 sm:grid-cols-3" role="tablist">
            {scenarios.map((candidate) => (
              <button
                key={candidate.id}
                type="button"
                role="tab"
                aria-selected={candidate.id === scenarioId}
                onClick={() => choose(candidate.id)}
                className={cn(
                  'rounded-lg border p-3 text-start text-sm transition-colors',
                  candidate.id === scenarioId
                    ? 'border-primary bg-primary/5'
                    : 'border-border hover:bg-muted',
                )}
              >
                <span className="block font-semibold">
                  {t(`printers.serviceTest.scenarios.${candidate.id}.title` as TranslationKey)}
                </span>
                <span className="mt-1 block text-xs text-muted-foreground">
                  {t(
                    `printers.serviceTest.scenarios.${candidate.id}.description` as TranslationKey,
                  )}
                </span>
              </button>
            ))}
          </div>

          {catalog.isLoading ? (
            <Loader2 className="h-5 w-5 animate-spin text-muted-foreground" />
          ) : scenario && !scenario.available ? (
            <p className="rounded-lg border border-warning/40 bg-warning/10 px-3 py-2 text-xs text-warning-strong">
              {t(
                `printers.serviceTest.unavailable.${scenario.unavailableReason ?? 'NO_ITEMS'}` as TranslationKey,
              )}
            </p>
          ) : scenario ? (
            <div className="rounded-lg border border-border p-3 text-sm">
              <p className="font-medium">{t('printers.serviceTest.orderItems')}</p>
              <ul className="mt-1 text-muted-foreground">
                {scenario.order.lines.map((line, index) => (
                  <li key={`${line.name}-${index}`}>
                    {line.quantity}× {line.name}
                    {line.sizeName ? ` (${line.sizeName})` : ''}
                  </li>
                ))}
              </ul>
              {scenario.expectSilent.length > 0 ? (
                <p className="mt-2 text-xs">
                  {t('printers.serviceTest.expectSilent', {
                    printers: scenario.expectSilent.join(', '),
                  })}
                </p>
              ) : null}
            </div>
          ) : null}

          {run ? (
            <div className="space-y-3">
              {run.routingErrors.length > 0 ? (
                <p className="flex items-start gap-2 rounded-lg border border-destructive/40 bg-destructive/10 px-3 py-2 text-sm text-destructive">
                  <TriangleAlert className="mt-0.5 h-4 w-4 shrink-0" />
                  {t('printers.serviceTest.routingError', {
                    printers: run.routingErrors.join(', '),
                  })}
                </p>
              ) : (
                <p className="flex items-start gap-2 rounded-lg border border-success/40 bg-success/10 px-3 py-2 text-sm text-success">
                  <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0" />
                  {t('printers.serviceTest.routingOk', {
                    printing: String(printing.length),
                    silent: String(run.rows.length - printing.length),
                  })}
                </p>
              )}

              <ul className="divide-y divide-border rounded-lg border border-border">
                {run.rows.map((row) => (
                  <li key={row.key} className="space-y-2 p-3">
                    <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
                      <span className="flex min-w-0 items-center gap-2 font-semibold">
                        <Printer className="h-4 w-4 shrink-0" />
                        <span className="truncate">{row.printer.name}</span>
                      </span>
                      <span className="text-xs text-muted-foreground">
                        {t(`printers.roles.${row.printer.role}` as TranslationKey)}
                        {row.printer.deviceName ? ` · ${row.printer.deviceName}` : ''}
                        {row.printer.host ? ` · ${row.printer.host}:${row.printer.port}` : ''}
                      </span>
                      <StatusBadge
                        className="ms-auto"
                        tone={TONE[row.status]}
                        label={t(`printers.serviceTest.status.${row.status}` as TranslationKey)}
                      />
                    </div>
                    <p className="text-xs text-muted-foreground">
                      {row.notNeeded
                        ? t(`printers.serviceTest.notNeeded.${row.notNeeded}` as TranslationKey)
                        : row.items.length > 0
                          ? t('printers.serviceTest.prints', { items: row.items.join(', ') })
                          : null}
                    </p>
                    {row.detail && !row.notNeeded ? (
                      <p className="text-xs text-muted-foreground">{row.detail}</p>
                    ) : null}
                    {row.html ? (
                      <div className="flex flex-wrap gap-2">
                        <Button
                          size="sm"
                          variant="outline"
                          onClick={() => setPreview(preview === row.key ? null : row.key)}
                        >
                          <Eye className="h-3.5 w-3.5" />
                          {t(
                            preview === row.key
                              ? 'printers.serviceTest.hidePreview'
                              : 'printers.serviceTest.preview',
                          )}
                        </Button>
                        {!run.silent ? (
                          <Button
                            size="sm"
                            variant="outline"
                            onClick={() =>
                              void printHtmlWithDialog(row.html!, row.printer.paperWidth)
                            }
                          >
                            <Printer className="h-3.5 w-3.5" />
                            {t('printers.serviceTest.printThis')}
                          </Button>
                        ) : null}
                      </div>
                    ) : null}
                    {preview === row.key && row.html ? (
                      <iframe
                        title={row.printer.name}
                        srcDoc={row.html}
                        sandbox=""
                        className="h-[480px] w-[340px] max-w-full rounded border border-border bg-white"
                      />
                    ) : null}
                  </li>
                ))}
              </ul>
            </div>
          ) : null}
        </div>

        <DialogFooter>
          <Button variant="outline" onClick={() => onOpenChange(false)}>
            {t('actions.close')}
          </Button>
          {run && !run.silent && printing.length > 0 ? (
            <Button variant="outline" onClick={() => void printAllWithDialog()}>
              <Printer className="h-3.5 w-3.5" />
              {t('printers.serviceTest.printAllDialog', { count: String(printing.length) })}
            </Button>
          ) : null}
          <Button
            onClick={() => void start()}
            disabled={running || !scenario?.available || catalog.isLoading}
          >
            {running ? (
              <Loader2 className="h-3.5 w-3.5 animate-spin" />
            ) : (
              <PlayCircle className="h-3.5 w-3.5" />
            )}
            {t(silent ? 'printers.serviceTest.run' : 'printers.serviceTest.prepare')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
