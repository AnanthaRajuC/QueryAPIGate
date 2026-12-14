import { useQueryClient } from '@tanstack/react-query';
import { lazy, Suspense, useState } from 'react';
import { Navigate, Route, Routes } from 'react-router';

import { answerMeWith } from '@/auth/workspace';

import { AppShell } from './AppShell';
import { SectionIndex, SectionLayout } from './SectionLayout';
import { meAnswerFrom } from './data';
import { Loading } from './feedback';

// The API Repository carries the SQL editor - loaded on first visit, so the shell stays small.
const NewApiPage = lazy(() =>
  import('@/features/repository/NewApiPage').then((m) => ({ default: m.NewApiPage })),
);
const NewCollectionPage = lazy(() =>
  import('@/features/repository/NewApiPage').then((m) => ({ default: m.NewCollectionPage })),
);
const RepositoryPage = lazy(() =>
  import('@/features/repository/RepositoryPage').then((m) => ({ default: m.RepositoryPage })),
);

const TemplatesPage = lazy(() =>
  import('@/features/templates/TemplatesPage').then((m) => ({ default: m.TemplatesPage })),
);
const UseTemplatePage = lazy(() =>
  import('@/features/templates/UseTemplatePage').then((m) => ({ default: m.UseTemplatePage })),
);

const DesignerPage = lazy(() =>
  import('@/features/designer/DesignerPage').then((m) => ({ default: m.DesignerPage })),
);

const ConnectionsPage = lazy(() =>
  import('@/features/connections/ConnectionsPage').then((m) => ({ default: m.ConnectionsPage })),
);
const NewConnectionPage = lazy(() =>
  import('@/features/connections/NewConnectionPage').then((m) => ({ default: m.NewConnectionPage })),
);

const ApiKeysPage = lazy(() =>
  import('@/features/access/ApiKeysPage').then((m) => ({ default: m.ApiKeysPage })),
);

const ApiKeyDetailPage = lazy(() =>
  import('@/features/access/ApiKeyDetailPage').then((m) => ({ default: m.ApiKeyDetailPage })),
);
const NewApiKeyPage = lazy(() =>
  import('@/features/access/NewApiKeyPage').then((m) => ({ default: m.NewApiKeyPage })),
);

const NewRolePage = lazy(() =>
  import('@/features/access/NewRolePage').then((m) => ({ default: m.NewRolePage })),
);
const RolesPage = lazy(() => import('@/features/access/RolesPage').then((m) => ({ default: m.RolesPage })));

const MetricsPage = lazy(() =>
  import('@/features/observability/MetricsPage').then((m) => ({ default: m.MetricsPage })),
);

const ApprovalsPage = lazy(() =>
  import('@/features/observability/ApprovalsPage').then((m) => ({ default: m.ApprovalsPage })),
);
const AgentsPage = lazy(() =>
  import('@/features/observability/AgentsPage').then((m) => ({ default: m.AgentsPage })),
);
const AuditLogPage = lazy(() =>
  import('@/features/observability/AuditLogPage').then((m) => ({ default: m.AuditLogPage })),
);

const SettingsPage = lazy(() =>
  import('@/features/settings/SettingsPage').then((m) => ({ default: m.SettingsPage })),
);

const CatalogPage = lazy(() =>
  import('@/features/catalog/CatalogPage').then((m) => ({ default: m.CatalogPage })),
);
const HomePage = lazy(() => import('@/features/home/HomePage').then((m) => ({ default: m.HomePage })));

const CachingPage = lazy(() =>
  import('@/features/caching/CachingPage').then((m) => ({ default: m.CachingPage })),
);

const SecurityPosturePage = lazy(() =>
  import('@/features/posture/SecurityPosturePage').then((m) => ({ default: m.SecurityPosturePage })),
);
const AccessMapPage = lazy(() =>
  import('@/features/accessmap/AccessMapPage').then((m) => ({ default: m.AccessMapPage })),
);

const AlertsPage = lazy(() =>
  import('@/features/observability/AlertsPage').then((m) => ({ default: m.AlertsPage })),
);

const WorkspacesPage = lazy(() =>
  import('@/features/workspaces/WorkspacesPage').then((m) => ({ default: m.WorkspacesPage })),
);

const AdministratorsPage = lazy(() =>
  import('@/features/administrators/AdministratorsPage').then((m) => ({ default: m.AdministratorsPage })),
);
const NewAdministratorPage = lazy(() =>
  import('@/features/administrators/NewAdministratorPage').then((m) => ({ default: m.NewAdministratorPage })),
);
const NewWorkspacePage = lazy(() =>
  import('@/features/workspaces/NewWorkspacePage').then((m) => ({ default: m.NewWorkspacePage })),
);

const ExportsPage = lazy(() =>
  import('@/features/exports/ExportsPage').then((m) => ({ default: m.ExportsPage })),
);

const JobsPage = lazy(() => import('@/features/webhooks/JobsPage').then((m) => ({ default: m.JobsPage })));
const WebhooksPage = lazy(() =>
  import('@/features/webhooks/WebhooksPage').then((m) => ({ default: m.WebhooksPage })),
);
const CdcSourcesPage = lazy(() =>
  import('@/features/cdcsources/CdcSourcesPage').then((m) => ({ default: m.CdcSourcesPage })),
);
const NewCdcSourcePage = lazy(() =>
  import('@/features/cdcsources/NewCdcSourcePage').then((m) => ({ default: m.NewCdcSourcePage })),
);

const NewExportPage = lazy(() =>
  import('@/features/exports/NewExportPage').then((m) => ({ default: m.NewExportPage })),
);
const NewDestinationPage = lazy(() =>
  import('@/features/exports/NewDestinationPage').then((m) => ({ default: m.NewDestinationPage })),
);
const NewWebhookPage = lazy(() =>
  import('@/features/webhooks/NewWebhookPage').then((m) => ({ default: m.NewWebhookPage })),
);
const DestinationsPage = lazy(() =>
  import('@/features/exports/DestinationsPage').then((m) => ({ default: m.DestinationsPage })),
);

const McpPage = lazy(() => import('@/features/mcp/McpPage').then((m) => ({ default: m.McpPage })));

const IntegrationsPage = lazy(() =>
  import('@/features/integrations/IntegrationsPage').then((m) => ({ default: m.IntegrationsPage })),
);

const HelpPage = lazy(() => import('@/features/help/HelpPage').then((m) => ({ default: m.HelpPage })));

export function App() {
  // Before any screen asks for anything (a render-time initializer, so it runs ahead of their effects): where the API
  // client reads who this tab is, to hold requests until the tab is in its workspace (auth/workspace.ts).
  const client = useQueryClient();
  useState(() => answerMeWith(meAnswerFrom(client)));
  return (
    <Routes>
      <Route element={<AppShell />}>
        <Route
          index
          element={
            <Suspense fallback={<Loading />}>
              <HomePage />
            </Suspense>
          }
        />
        <Route
          path="integrations/:tab?/:part?"
          element={
            <Suspense fallback={<Loading />}>
              <IntegrationsPage />
            </Suspense>
          }
        />
        <Route
          path="mcp"
          element={
            <Suspense fallback={<Loading />}>
              <McpPage />
            </Suspense>
          }
        />
        {['settings', 'settings/:tab', 'settings/:tab/:group'].map((path) => (
          <Route
            key={path}
            path={path}
            element={
              <Suspense fallback={<Loading />}>
                <SettingsPage />
              </Suspense>
            }
          />
        ))}
        <Route
          path="help"
          element={
            <Suspense fallback={<Loading />}>
              <HelpPage />
            </Suspense>
          }
        />
        {/* A section per sidebar group: one item, its screens as tabs (SectionLayout) - each at its own route. */}
        <Route path="data" element={<SectionIndex id="data" />} />
        <Route element={<SectionLayout id="data" />}>
          <Route
            path="connections"
            element={
              <Suspense fallback={<Loading />}>
                <ConnectionsPage />
              </Suspense>
            }
          />
          <Route
            path="connections/new"
            element={
              <Suspense fallback={<Loading />}>
                <NewConnectionPage />
              </Suspense>
            }
          />
          <Route
            path="cdc-sources"
            element={
              <Suspense fallback={<Loading />}>
                <CdcSourcesPage />
              </Suspense>
            }
          />
          <Route
            path="cdc-sources/new"
            element={
              <Suspense fallback={<Loading />}>
                <NewCdcSourcePage />
              </Suspense>
            }
          />
          <Route
            path="caching"
            element={
              <Suspense fallback={<Loading />}>
                <CachingPage />
              </Suspense>
            }
          />
        </Route>
        <Route path="api" element={<SectionIndex id="api" />} />
        <Route element={<SectionLayout id="api" />}>
          <Route
            path="queries/new/api"
            element={
              <Suspense fallback={<Loading />}>
                <NewApiPage />
              </Suspense>
            }
          />
          <Route
            path="queries/new/collection"
            element={
              <Suspense fallback={<Loading />}>
                <NewCollectionPage />
              </Suspense>
            }
          />
          <Route
            path="queries/:name?"
            element={
              <Suspense fallback={<Loading />}>
                <RepositoryPage />
              </Suspense>
            }
          />
          <Route
            path="templates"
            element={
              <Suspense fallback={<Loading />}>
                <TemplatesPage />
              </Suspense>
            }
          />
          <Route
            path="templates/:id"
            element={
              <Suspense fallback={<Loading />}>
                <UseTemplatePage />
              </Suspense>
            }
          />
          <Route
            path="designer"
            element={
              <Suspense fallback={<Loading />}>
                <DesignerPage />
              </Suspense>
            }
          />
          <Route
            path="catalog"
            element={
              <Suspense fallback={<Loading />}>
                <CatalogPage />
              </Suspense>
            }
          />
        </Route>
        <Route path="delivery" element={<SectionIndex id="delivery" />} />
        <Route element={<SectionLayout id="delivery" />}>
          <Route
            path="exports"
            element={
              <Suspense fallback={<Loading />}>
                <ExportsPage />
              </Suspense>
            }
          />
          <Route
            path="exports/new"
            element={
              <Suspense fallback={<Loading />}>
                <NewExportPage />
              </Suspense>
            }
          />
          <Route
            path="destinations"
            element={
              <Suspense fallback={<Loading />}>
                <DestinationsPage />
              </Suspense>
            }
          />
          <Route
            path="destinations/new"
            element={
              <Suspense fallback={<Loading />}>
                <NewDestinationPage />
              </Suspense>
            }
          />
          <Route
            path="jobs"
            element={
              <Suspense fallback={<Loading />}>
                <JobsPage />
              </Suspense>
            }
          />
          <Route
            path="webhooks"
            element={
              <Suspense fallback={<Loading />}>
                <WebhooksPage />
              </Suspense>
            }
          />
          <Route
            path="webhooks/new"
            element={
              <Suspense fallback={<Loading />}>
                <NewWebhookPage />
              </Suspense>
            }
          />
        </Route>
        <Route path="observability" element={<SectionIndex id="observability" />} />
        <Route element={<SectionLayout id="observability" />}>
          <Route
            path="alerts/:tab?"
            element={
              <Suspense fallback={<Loading />}>
                <AlertsPage />
              </Suspense>
            }
          />
          <Route
            path="metrics"
            element={
              <Suspense fallback={<Loading />}>
                <MetricsPage />
              </Suspense>
            }
          />
          <Route
            path="agents"
            element={
              <Suspense fallback={<Loading />}>
                <AgentsPage />
              </Suspense>
            }
          />
          <Route
            path="approvals/:id?"
            element={
              <Suspense fallback={<Loading />}>
                <ApprovalsPage />
              </Suspense>
            }
          />
          <Route
            path="audit-log"
            element={
              <Suspense fallback={<Loading />}>
                <AuditLogPage />
              </Suspense>
            }
          />
        </Route>
        <Route path="access" element={<SectionIndex id="access" />} />
        <Route element={<SectionLayout id="access" />}>
          <Route
            path="api-keys"
            element={
              <Suspense fallback={<Loading />}>
                <ApiKeysPage />
              </Suspense>
            }
          />
          <Route
            path="api-keys/new"
            element={
              <Suspense fallback={<Loading />}>
                <NewApiKeyPage />
              </Suspense>
            }
          />
          <Route
            path="api-keys/:name"
            element={
              <Suspense fallback={<Loading />}>
                <ApiKeyDetailPage />
              </Suspense>
            }
          />
          <Route
            path="roles"
            element={
              <Suspense fallback={<Loading />}>
                <RolesPage />
              </Suspense>
            }
          />
          <Route
            path="roles/new"
            element={
              <Suspense fallback={<Loading />}>
                <NewRolePage />
              </Suspense>
            }
          />
          <Route
            path="workspaces"
            element={
              <Suspense fallback={<Loading />}>
                <WorkspacesPage />
              </Suspense>
            }
          />
          <Route
            path="workspaces/new"
            element={
              <Suspense fallback={<Loading />}>
                <NewWorkspacePage />
              </Suspense>
            }
          />
          <Route
            path="administrators"
            element={
              <Suspense fallback={<Loading />}>
                <AdministratorsPage />
              </Suspense>
            }
          />
          <Route
            path="administrators/new"
            element={
              <Suspense fallback={<Loading />}>
                <NewAdministratorPage />
              </Suspense>
            }
          />
          <Route
            path="access-map"
            element={
              <Suspense fallback={<Loading />}>
                <AccessMapPage />
              </Suspense>
            }
          />
          <Route
            path="security-posture"
            element={
              <Suspense fallback={<Loading />}>
                <SecurityPosturePage />
              </Suspense>
            }
          />
        </Route>
        <Route path="*" element={<Navigate to="/" replace />} />
      </Route>
    </Routes>
  );
}
