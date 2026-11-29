import { useQuery } from '@tanstack/react-query';
import { Download, MonitorDown } from 'lucide-react';
import type { ReactElement } from 'react';
import { useI18n } from '../../i18n';
import { api } from '../../lib/api';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '../ui/card';
import { Skeleton } from '../ui/skeleton';

/**
 * Windows POS installer for setting up a new terminal. Shown in Settings,
 * which only administrators can open; the server also refuses the link to
 * anyone else. It is no longer published on the customer website.
 */
export function DesktopReleaseCard(): ReactElement {
  const { t } = useI18n();
  const release = useQuery({
    queryKey: ['desktop-release'],
    queryFn: () => api.settings.desktopRelease(),
    staleTime: 300_000,
  });
  const data = release.data;

  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex items-center gap-2">
          <MonitorDown className="h-4 w-4 text-secondary" />
          {t('settings.desktop.title')}
        </CardTitle>
        <CardDescription>{t('settings.desktop.description')}</CardDescription>
      </CardHeader>
      <CardContent className="space-y-3 text-sm">
        {release.isLoading ? (
          <Skeleton className="h-10 w-56" />
        ) : data?.available && data.url ? (
          <div className="flex flex-wrap items-center gap-3">
            <a
              href={data.url}
              target="_blank"
              rel="noopener noreferrer"
              className="inline-flex h-10 items-center gap-2 rounded-md bg-primary px-4 font-semibold text-primary-foreground transition hover:opacity-90"
            >
              <Download className="h-4 w-4" />
              {t('settings.desktop.download')}
            </a>
            <span className="text-muted-foreground">
              {data.version ? t('settings.desktop.version', { version: data.version }) : null}
              {data.version ? ' · ' : null}
              {t('settings.desktop.requirements')}
            </span>
          </div>
        ) : (
          <p className="text-muted-foreground">
            {release.isError ? t('settings.desktop.failed') : t('settings.desktop.unavailable')}
          </p>
        )}
        {data?.sha256 ? (
          <p className="break-all font-mono text-[11px] text-muted-foreground" dir="ltr">
            SHA-256 {data.sha256}
          </p>
        ) : null}
        <p className="text-xs text-muted-foreground">{t('settings.desktop.smartscreen')}</p>
      </CardContent>
    </Card>
  );
}
