import type {
  AgentConfigurationCatalogDTO,
  AgentConfigurationProfileDTO,
  AgentConfigurationRevisionDTO,
  AgentConfigurationRevisionsDTO,
  MachineConfigurationDTO,
} from '@monitoring/protocol'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useEffect, useState } from 'react'
import { toast } from 'sonner'
import { ErrorState, LoadingState } from '@/components/page'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { api, queryKeys } from '@/lib/api'
import { emptySettingsDraft } from './draft-utils'
import { useConfigurationDraft } from './hooks/use-configuration-draft'
import { AgentCapabilitiesCard } from './machine/agent-capabilities-card'
import { ConfigurationConflictNotice } from './machine/configuration-conflict'
import { DesiredAppliedCards } from './machine/desired-applied-cards'
import { OwnershipDeliveryCard } from './machine/ownership-delivery-card'
import { ConfigurationPreviewDialog } from './machine/preview-dialog'
import { ProfileOverridesCard, ViewerOverridesCard } from './machine/profile-overrides-card'
import {
  RevisionCompareDialog,
  RevisionDetailDialog,
  RevisionHistoryCard,
} from './machine/revision-history-card'
import type { PreviewEnvelope, UpdateResult } from './machine/types'
import { ViewerNotice } from './nav'
import { errorMessage, isConflict } from './shared'

interface MachineConfigurationPanelProps {
  machine: { id: string; displayName: string; hostname: string; status: string }
  isAdmin: boolean
}

type PreviewAction =
  | { kind: 'override'; proposal: Record<string, unknown> }
  | { kind: 'ownership'; mode: 'managed' | 'local'; proposal: Record<string, unknown> }
  | { kind: 'profile'; proposal: Record<string, unknown> }
  | { kind: 'rollback'; revision: number }

export function MachineConfigurationPanel({ machine, isAdmin }: MachineConfigurationPanelProps) {
  const queryClient = useQueryClient()
  const configKey = queryKeys.agentConfiguration.machine(machine.id)
  const [preview, setPreview] = useState<PreviewEnvelope | null>(null)
  const [previewAction, setPreviewAction] = useState<PreviewAction | null>(null)
  const [history, setHistory] = useState<AgentConfigurationRevisionDTO[]>([])
  const [historyCursor, setHistoryCursor] = useState<number | null>(null)
  const [historyHasMore, setHistoryHasMore] = useState(false)
  const [detailRevision, setDetailRevision] = useState<AgentConfigurationRevisionDTO | null>(null)
  const [compareRevision, setCompareRevision] = useState<AgentConfigurationRevisionDTO | null>(null)
  const [mutationError, setMutationError] = useState<string | null>(null)
  const [retrying, setRetrying] = useState(false)

  const catalogQuery = useQuery({
    queryKey: queryKeys.agentConfiguration.catalog,
    queryFn: () => api.get<AgentConfigurationCatalogDTO>('/agent-configuration/catalog'),
    staleTime: 60_000,
  })
  const configQuery = useQuery({
    queryKey: configKey,
    queryFn: () => api.get<MachineConfigurationDTO>(`/machines/${machine.id}/configuration`),
    refetchInterval: 15_000,
  })
  const profilesQuery = useQuery({
    queryKey: queryKeys.agentConfiguration.profiles,
    queryFn: () =>
      api.get<{ profiles: AgentConfigurationProfileDTO[] }>('/agent-configuration/profiles'),
  })
  const revisionsQuery = useQuery({
    queryKey: queryKeys.agentConfiguration.revisions(machine.id),
    queryFn: () =>
      api.get<AgentConfigurationRevisionsDTO>(
        `/machines/${machine.id}/configuration/revisions?limit=10`,
      ),
  })

  const catalog = catalogQuery.data
  const config = configQuery.data
  const activeProfiles = profilesQuery.data?.profiles ?? []
  const draft = useConfigurationDraft(config)
  const staleConflict = draft.stale !== null
  const controlsDisabled = staleConflict

  useEffect(() => {
    if (revisionsQuery.data) {
      setHistory(revisionsQuery.data.items)
      setHistoryCursor(revisionsQuery.data.nextBefore)
      setHistoryHasMore(revisionsQuery.data.hasMore)
    }
  }, [revisionsQuery.data])

  const configSnapshotKey = config
    ? JSON.stringify([
        config.machineId,
        config.version,
        config.profileId,
        config.profileName,
        config.desiredRevision,
        config.desiredDigest,
        config.resolvedConfig,
      ])
    : ''
  useEffect(() => {
    // Any authoritative server change invalidates an open preview. A dirty
    // draft is kept by useConfigurationDraft and surfaced as a conflict.
    void configSnapshotKey
    setPreview(null)
    setPreviewAction(null)
  }, [configSnapshotKey])

  useEffect(() => {
    void machine.id
    setMutationError(null)
    setDetailRevision(null)
    setCompareRevision(null)
  }, [machine.id])

  const invalidate = () => {
    void queryClient.invalidateQueries({ queryKey: queryKeys.agentConfiguration.all })
    void queryClient.invalidateQueries({ queryKey: configKey })
    void queryClient.invalidateQueries({
      queryKey: queryKeys.agentConfiguration.revisions(machine.id),
    })
  }

  const previewMutation = useMutation({
    mutationFn: async (action: PreviewAction) => {
      if (action.kind === 'rollback') {
        const result = await api.post<PreviewEnvelope>(
          `/machines/${machine.id}/configuration/preview`,
          { rollbackToRevision: action.revision },
        )
        setPreviewAction(action)
        return result
      }
      const result = await api.post<PreviewEnvelope>(
        `/machines/${machine.id}/configuration/preview`,
        action.proposal,
      )
      setPreviewAction(action)
      return result
    },
    onSuccess: (result) => {
      setPreview(result)
      setMutationError(null)
    },
    onError: (error) => setMutationError(errorMessage(error)),
  })

  const applyMutation = useMutation({
    mutationFn: async () => {
      if (!config || !preview || !previewAction) throw new Error('Preview the change first')
      if (previewAction.kind === 'rollback') {
        return api.post<UpdateResult>(`/machines/${machine.id}/configuration/rollback`, {
          revision: previewAction.revision,
          expectedVersion: config.version,
          previewFingerprint: preview.fingerprint,
          reason: 'Dashboard rollback',
        })
      }
      return api.patch<UpdateResult>(`/machines/${machine.id}/configuration`, {
        ...previewAction.proposal,
        expectedVersion: config.version,
        previewFingerprint: preview.fingerprint,
        reason: 'Dashboard machine configuration update',
      })
    },
    onSuccess: (result) => {
      toast.success(
        result.changed
          ? `Configuration saved${result.revision ? ` as revision ${result.revision}` : ''}. Waiting for agent acknowledgment.`
          : 'No effective change; configuration version metadata updated.',
      )
      setPreview(null)
      setPreviewAction(null)
      setMutationError(null)
      draft.discardDraft()
      invalidate()
    },
    onError: (error) => {
      setMutationError(errorMessage(error))
      if (isConflict(error)) {
        void configQuery.refetch()
      }
    },
  })

  const requestPreview = (action: PreviewAction) => {
    if (!isAdmin || controlsDisabled) return
    setMutationError(null)
    previewMutation.mutate(action)
  }

  const handlePreviewOverrides = () => {
    if (!config || !isAdmin) return
    requestPreview({
      kind: 'override',
      proposal: {
        overrides: draft.overrideDraft.settings,
        resetOverrides: draft.overrideDraft.resetFields,
      },
    })
  }

  const handleProfileChange = (value: string) => {
    if (!isAdmin) return
    draft.updateProfileDraft(value)
    requestPreview({
      kind: 'profile',
      proposal: { profileId: value === '__none__' ? null : value },
    })
  }

  const requestOwnership = (mode: 'managed' | 'local') => {
    requestPreview({ kind: 'ownership', mode, proposal: { mode } })
  }

  const requestEnableDocker = () => {
    if (!config || !isAdmin || controlsDisabled) return
    const enabled = config.resolvedConfig.enabledCollectors
    if (enabled.includes('docker')) return
    requestPreview({
      kind: 'override',
      proposal: { overrides: { enabledCollectors: [...enabled, 'docker'] } },
    })
  }

  const handleRetry = async (renewGeneration: boolean) => {
    if (!isAdmin || !config) return
    setRetrying(true)
    setMutationError(null)
    try {
      const result = await api.post<{ configuration: MachineConfigurationDTO; changed: boolean }>(
        `/machines/${machine.id}/configuration/retry`,
        {
          expectedVersion: config.version,
          renewGeneration,
          reason: renewGeneration ? 'Renew configuration generation' : 'Manual delivery retry',
        },
      )
      toast.success(result.changed ? 'Delivery retry queued' : 'Retry requested')
      invalidate()
    } catch (error) {
      setMutationError(errorMessage(error))
      if (isConflict(error)) void configQuery.refetch()
    } finally {
      setRetrying(false)
    }
  }

  const loadMoreHistory = async () => {
    if (!historyHasMore || historyCursor === null) return
    try {
      const page = await api.get<AgentConfigurationRevisionsDTO>(
        `/machines/${machine.id}/configuration/revisions?limit=10&before=${historyCursor}`,
      )
      setHistory((current) => [
        ...current,
        ...page.items.filter(
          (item) => !current.some((existing) => existing.revision === item.revision),
        ),
      ])
      setHistoryCursor(page.nextBefore)
      setHistoryHasMore(page.hasMore)
    } catch (error) {
      toast.error(errorMessage(error))
    }
  }

  if (configQuery.isLoading || catalogQuery.isLoading) return <LoadingState />
  if (configQuery.error || !config) {
    return <ErrorState error={configQuery.error} onRetry={() => configQuery.refetch()} />
  }
  const data = config

  return (
    <div className="space-y-4">
      {!isAdmin && (
        <ViewerNotice
          isAdmin={isAdmin}
          message="You are viewing the machine configuration in read-only mode. An administrator can centralize, edit, retry or roll back configuration."
        />
      )}
      {draft.dirty && !staleConflict && (
        <Badge variant="warning" data-testid="configuration-unsaved-badge">
          Unsaved configuration changes
        </Badge>
      )}
      {draft.stale && (
        <ConfigurationConflictNotice
          conflicts={draft.conflicts}
          details={draft.conflictDetails}
          onReapply={() => {
            draft.reapplyToLatest()
            setPreview(null)
            setPreviewAction(null)
            setMutationError(null)
          }}
          onReloadLatest={() => {
            draft.discardDraft()
            setPreview(null)
            setPreviewAction(null)
            setMutationError(null)
            void configQuery.refetch()
          }}
        />
      )}
      {mutationError && (
        <div className="rounded-md border border-destructive/40 bg-destructive/10 p-3 text-sm">
          <div className="font-medium text-destructive">{mutationError}</div>
          {isAdmin && (
            <div className="mt-2 flex flex-wrap gap-2">
              <Button
                size="sm"
                variant="outline"
                disabled={controlsDisabled}
                onClick={() => previewAction && requestPreview(previewAction)}
              >
                Preview again
              </Button>
              <Button size="sm" variant="ghost" onClick={() => configQuery.refetch()}>
                Refresh current version
              </Button>
            </div>
          )}
        </div>
      )}

      <OwnershipDeliveryCard
        data={data}
        isAdmin={isAdmin}
        previewPending={previewMutation.isPending || controlsDisabled}
        retrying={retrying}
        onRequestOwnership={requestOwnership}
        onRetry={(renew) => void handleRetry(renew)}
      />

      <DesiredAppliedCards
        data={data}
        catalog={catalog}
        isAdmin={isAdmin}
        previewPending={previewMutation.isPending}
        controlsDisabled={controlsDisabled}
        onEnableDocker={requestEnableDocker}
      />

      {data.ownership === 'managed' && isAdmin && (
        <ProfileOverridesCard
          data={data}
          catalog={catalog}
          profiles={activeProfiles}
          profileDraft={draft.profileDraft}
          onProfileChange={handleProfileChange}
          overrideDraft={draft.overrideDraft}
          onOverrideChange={draft.updateOverrideDraft}
          overrideDirty={draft.overrideDirty}
          onPreviewOverrides={handlePreviewOverrides}
          onDiscardOverrides={() => {
            draft.updateOverrideDraft(emptySettingsDraft())
            setPreview(null)
            setPreviewAction(null)
          }}
          onPreviewInheritance={() =>
            requestPreview({ kind: 'profile', proposal: { profileId: data.profileId } })
          }
          previewPending={previewMutation.isPending}
          controlsDisabled={controlsDisabled}
        />
      )}

      {data.ownership === 'managed' && !isAdmin && <ViewerOverridesCard data={data} />}

      <AgentCapabilitiesCard data={data} catalog={catalog} />

      <RevisionHistoryCard
        history={history}
        hasMore={historyHasMore}
        isAdmin={isAdmin && !controlsDisabled}
        onLoadMore={() => void loadMoreHistory()}
        onRefresh={() => void revisionsQuery.refetch()}
        onDetail={setDetailRevision}
        onCompare={setCompareRevision}
        onPreviewRollback={(revision) => requestPreview({ kind: 'rollback', revision })}
      />

      <ConfigurationPreviewDialog
        preview={preview}
        catalog={catalog}
        isAdmin={isAdmin}
        applyPending={applyMutation.isPending}
        onClose={() => {
          setPreview(null)
          setPreviewAction(null)
        }}
        onApply={() => applyMutation.mutate()}
      />

      <RevisionDetailDialog revision={detailRevision} onClose={() => setDetailRevision(null)} />
      <RevisionCompareDialog
        revision={compareRevision}
        currentConfig={{
          appliedConfig: data.appliedConfig ?? undefined,
          desiredConfig: data.desiredConfig ?? undefined,
        }}
        catalog={catalog}
        onClose={() => setCompareRevision(null)}
      />
    </div>
  )
}
