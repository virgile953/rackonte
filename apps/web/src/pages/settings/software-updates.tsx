import type { SoftwareUpdateOverviewDTO } from '@monitoring/protocol'
import { useQuery } from '@tanstack/react-query'
import { createRoute } from '@tanstack/react-router'
import { RefreshCwIcon } from 'lucide-react'
import { useState } from 'react'
import { RackyBrand } from '@/components/branding/racky-brand'
import { ErrorState, LoadingState, PageHeader } from '@/components/page'
import { Button } from '@/components/ui/button'
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs'
import { AgentUpdatesTable } from '@/features/software-updates/agent-updates-table'
import { DemoProgress } from '@/features/software-updates/demo-progress'
import {
  MaintenanceProgress,
  useMaintenanceProgress,
} from '@/features/software-updates/maintenance-progress'
import { useSoftwareUpdateActions } from '@/features/software-updates/mutations'
import { ReleaseInventory } from '@/features/software-updates/release-inventory'
import { pendingKey, ServerControl } from '@/features/software-updates/server-control'
import { ServerUpdateCard } from '@/features/software-updates/server-update-card'
import { UpdateSettings } from '@/features/software-updates/update-settings'
import { UpdatesOverview } from '@/features/software-updates/updates-overview'
import { api, queryKeys } from '@/lib/api'
import { useSessionQuery } from '@/lib/session'
import { rootRoute } from '@/routes/root'
import { SettingsTabs } from './settings-layout'

export const softwareUpdatesRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/settings/software-updates',
  component: SoftwareUpdatesPage,
})

function SoftwareUpdatesPage() {
  const session = useSessionQuery()
  const isAdmin = session.data?.user.role === 'admin'
  const actions = useSoftwareUpdateActions()
  const [activeTab, setActiveTab] = useState(
    sessionStorage.getItem(pendingKey) ? 'server' : 'overview',
  )
  const overview = useQuery({
    queryKey: queryKeys.softwareUpdates.overview,
    queryFn: () => api.get<SoftwareUpdateOverviewDTO>('/software-updates/overview'),
    refetchInterval: (query) => {
      if (query.state.error && sessionStorage.getItem(pendingKey))
        return Math.min(30000, 2000 * 2 ** Math.min(4, query.state.errorUpdateCount))
      const data = query.state.data
      const activeDownload = data?.releases.some((release) =>
        release.artifacts.some((artifact) =>
          ['queued', 'downloading', 'verifying'].includes(artifact.status),
        ),
      )
      return activeDownload ? 750 : 15_000
    },
  })

  const pendingServerUpdate = Boolean(sessionStorage.getItem(pendingKey))
  const maintenance = useMaintenanceProgress(!overview.data && pendingServerUpdate)

  if (!overview.data && pendingServerUpdate)
    return (
      <div className="flex flex-col items-center gap-3 py-10 text-center text-xs">
        <RackyBrand
          size={104}
          status="maintenance"
          label="Racky is waiting for Rackonte to return after a server update"
        />
        {maintenance.data ? <MaintenanceProgress progress={maintenance.data} /> : null}
        <p role="status">
          Reconnecting to Rackonte while the server update restarts the application. Check the
          coordinator journal if this continues.{' '}
          <Button onClick={() => overview.refetch()}>Retry</Button>
        </p>
      </div>
    )
  if (overview.isLoading) return <LoadingState />
  if (overview.error && !overview.data) {
    return <ErrorState error={overview.error} onRetry={() => overview.refetch()} />
  }
  const data = overview.data
  if (!data) return <LoadingState />

  const downloading = data.releases.some((release) =>
    release.artifacts.some((artifact) =>
      ['queued', 'downloading', 'verifying'].includes(artifact.status),
    ),
  )
  const updating = downloading || data.agents.updateInProgress > 0
  const degradation = Boolean(data.discovery.lastError) || data.cache.failedArtifacts > 0
  const rackyStatus = actions.check.isPending
    ? 'checking'
    : updating
      ? 'updating'
      : degradation
        ? 'degraded'
        : 'idle'
  const rackyReaction = actions.check.isSuccess
    ? 'success'
    : actions.check.isError
      ? 'failure'
      : null
  return (
    <div>
      <PageHeader
        title="Software updates"
        description="Manage Rackonte server releases, agent updates and verified artifacts."
        actions={
          <>
            <RackyBrand
              size={52}
              status={rackyStatus}
              reaction={rackyReaction}
              reactionKey={actions.check.submittedAt}
              label={
                actions.check.isPending
                  ? 'Racky is checking for updates'
                  : updating
                    ? 'Racky is updating software'
                    : degradation
                      ? 'Racky reports an update problem'
                      : 'Racky update assistant'
              }
            />
            <Button
              size="sm"
              onClick={() => actions.check.mutate()}
              disabled={
                !isAdmin ||
                actions.check.isPending ||
                data.discovery.offline ||
                data.discovery.demoMode
              }
              title={
                !isAdmin
                  ? 'Administrator access required'
                  : data.discovery.offline
                    ? 'Remote discovery is disabled in offline mode'
                    : data.discovery.demoMode
                      ? 'Real discovery is disabled in demonstration mode'
                      : undefined
              }
            >
              <RefreshCwIcon className={actions.check.isPending ? 'animate-spin' : undefined} />
              {actions.check.isPending ? 'Checking…' : 'Check for updates'}
            </Button>
          </>
        }
      />
      <div className="md:hidden">
        <SettingsTabs active="software-updates" />
      </div>
      <Tabs value={activeTab} onValueChange={setActiveTab}>
        <TabsList className="h-auto max-w-full flex-wrap">
          <TabsTrigger value="overview">Overview</TabsTrigger>
          <TabsTrigger value="server">Server</TabsTrigger>
          <TabsTrigger value="agents">Agents</TabsTrigger>
          <TabsTrigger value="releases">Releases &amp; cache</TabsTrigger>
          <TabsTrigger value="settings">Update settings</TabsTrigger>
        </TabsList>
        <TabsContent value="overview" className="mt-3">
          <UpdatesOverview data={data} onOpenTab={(tab) => setActiveTab(tab)} />
        </TabsContent>
        <TabsContent value="server" className="mt-3">
          {data.discovery.demoMode ? (
            <DemoProgress />
          ) : isAdmin && data.serverUpdate.installationMethod === 'native-linux' ? (
            <ServerControl server={data.serverUpdate} />
          ) : null}
          <ServerUpdateCard server={data.serverUpdate} isAdmin={isAdmin} />
        </TabsContent>
        <TabsContent value="agents" className="mt-3">
          <AgentUpdatesTable data={data} isAdmin={isAdmin} />
        </TabsContent>
        <TabsContent value="releases" className="mt-3">
          <ReleaseInventory data={data} isAdmin={isAdmin} />
        </TabsContent>
        <TabsContent value="settings" className="mt-3">
          <UpdateSettings isAdmin={isAdmin} demoMode={data.discovery.demoMode} />
        </TabsContent>
      </Tabs>
    </div>
  )
}
