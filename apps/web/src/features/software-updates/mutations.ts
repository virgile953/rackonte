import type {
  AgentUpdateJobDTO,
  ArtifactDownloadDTO,
  ReleaseDownloadResultDTO,
  ReleaseDownloadTarget,
  ReleaseVerificationResultDTO,
  RolloutDTO,
  SoftwareUpdateOverviewDTO,
  UpdatePreferencesDTO,
  UpdatePreferencesPatch,
  UpdateSettingsPatch,
} from '@monitoring/protocol'
import { useMutation, useQueryClient } from '@tanstack/react-query'
import { toast } from 'sonner'
import { api, queryKeys } from '@/lib/api'

function useInvalidateSoftwareUpdates() {
  const queryClient = useQueryClient()
  return () =>
    Promise.all([
      queryClient.invalidateQueries({ queryKey: queryKeys.softwareUpdates.all }),
      queryClient.invalidateQueries({ queryKey: queryKeys.releases }),
      queryClient.invalidateQueries({ queryKey: queryKeys.fleet }),
      queryClient.invalidateQueries({ queryKey: queryKeys.rollouts }),
      queryClient.invalidateQueries({ queryKey: queryKeys.audit }),
    ])
}

export function useSoftwareUpdateActions() {
  const queryClient = useQueryClient()
  const invalidate = useInvalidateSoftwareUpdates()
  const check = useMutation({
    mutationFn: () =>
      api.post<{ result: { releases: number }; overview: SoftwareUpdateOverviewDTO }>(
        '/software-updates/check',
      ),
    onSuccess: (data) => {
      toast.success(`Update check completed (${data.result.releases} releases)`)
      void invalidate()
    },
    onError: (error) => toast.error(error instanceof Error ? error.message : 'Update check failed'),
  })
  const saveSettings = useMutation({
    mutationFn: (patch: UpdateSettingsPatch) =>
      api.patch<SoftwareUpdateOverviewDTO>('/software-updates/settings', patch),
    onSuccess: () => {
      toast.success('Update settings saved')
      void invalidate()
    },
  })
  const download = useMutation({
    mutationFn: (id: string) =>
      api.post<ArtifactDownloadDTO>(`/software-updates/artifacts/${id}/download`),
    onSuccess: () => {
      toast.success('Download queued')
      void invalidate()
    },
    onError: (error) => toast.error(error instanceof Error ? error.message : 'Download failed'),
  })
  const cancel = useMutation({
    mutationFn: (id: string) =>
      api.post<ArtifactDownloadDTO>(`/software-updates/artifacts/${id}/cancel`),
    onSuccess: () => {
      toast.success('Download cancelled')
      void invalidate()
    },
    onError: (error) => toast.error(error instanceof Error ? error.message : 'Cancel failed'),
  })
  const retry = useMutation({
    mutationFn: (id: string) =>
      api.post<ArtifactDownloadDTO>(`/software-updates/artifacts/${id}/retry`),
    onSuccess: () => {
      toast.success('Retry queued')
      void invalidate()
    },
    onError: (error) => toast.error(error instanceof Error ? error.message : 'Retry failed'),
  })
  const verify = useMutation({
    mutationFn: (id: string) =>
      api.post<ReleaseVerificationResultDTO>(`/software-updates/artifacts/${id}/verify`),
    onSuccess: (result) => {
      if (result.verified) toast.success('Artifact checksum and size verified')
      else toast.error('Artifact verification failed: file missing or modified')
      void invalidate()
    },
    onError: (error) => toast.error(error instanceof Error ? error.message : 'Verification failed'),
  })
  const pin = useMutation({
    mutationFn: ({ id, pinned }: { id: string; pinned: boolean }) =>
      api.post<ArtifactDownloadDTO>(`/software-updates/artifacts/${id}/pin`, { pinned }),
    onSuccess: (result) => {
      toast.success(result.pinned ? 'Artifact pinned' : 'Artifact unpinned')
      void invalidate()
    },
    onError: (error) => toast.error(error instanceof Error ? error.message : 'Pin failed'),
  })
  const remove = useMutation({
    mutationFn: (id: string) =>
      api.delete<ArtifactDownloadDTO>(`/software-updates/artifacts/${id}`),
    onSuccess: () => {
      toast.success('Cached artifact removed')
      void invalidate()
    },
    onError: (error) => toast.error(error instanceof Error ? error.message : 'Removal failed'),
  })
  const importLocal = useMutation({
    mutationFn: () => api.post<SoftwareUpdateOverviewDTO>('/software-updates/import-local'),
    onSuccess: () => {
      toast.success('Local signed artifacts validated and imported')
      void invalidate()
    },
    onError: (error) => toast.error(error instanceof Error ? error.message : 'Import failed'),
  })
  const enforceRetention = useMutation({
    mutationFn: () =>
      api.post<{ removed: ArtifactDownloadDTO[]; overview: SoftwareUpdateOverviewDTO }>(
        '/software-updates/cache/enforce-retention',
      ),
    onSuccess: (result) => {
      toast.success(`Cache retention applied (${result.removed.length} removed)`)
      void invalidate()
    },
    onError: (error) =>
      toast.error(error instanceof Error ? error.message : 'Retention enforcement failed'),
  })

  const downloadRelease = useMutation({
    mutationFn: (input: {
      component: 'server' | 'agent'
      version: string
      architectures?: Array<'amd64' | 'arm64'>
      targets?: ReleaseDownloadTarget[]
    }) =>
      api.post<ReleaseDownloadResultDTO>(
        `/software-updates/releases/${input.component}/${input.version}/download`,
        input.targets?.length
          ? { targets: input.targets, confirm: true }
          : { architectures: input.architectures ?? [], confirm: true },
      ),
    onSuccess: (result) => {
      toast.success(result.message, { duration: 6000 })
      void invalidate()
    },
    onError: (error) =>
      toast.error(error instanceof Error ? error.message : 'Release download failed'),
  })
  const updatePreferences = useMutation({
    mutationFn: (patch: UpdatePreferencesPatch) =>
      api.patch<UpdatePreferencesDTO>('/software-updates/preferences', patch),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: queryKeys.softwareUpdates.preferences })
      void invalidate()
    },
    onError: (error) =>
      toast.error(error instanceof Error ? error.message : 'Reminder preference failed'),
  })

  const previewAgentUpdates = useMutation({
    mutationFn: (body: { version: string; machineIds?: string[] }) =>
      api.post<AgentUpdatePreviewResponse>('/software-updates/agent-updates/preview', body),
  })
  const applyAgentUpdates = useMutation({
    mutationFn: (body: {
      version: string
      machineIds: string[]
      canaryMachineId?: string | null
      stopOnFailure?: boolean
      previewFingerprint: string
      previewExpiresAt: number
      name?: string
    }) =>
      api.post<{
        rollout: RolloutDTO | null
        agentUpdateJobs: AgentUpdateJobDTO[]
      }>('/software-updates/agent-updates/apply', body),
    onSuccess: (result) => {
      const jobs = result.agentUpdateJobs?.length ?? 0
      if (result.rollout && jobs > 0) {
        toast.success(
          `Canary rollout created and ${jobs} signed Windows agent update job${jobs === 1 ? '' : 's'} queued`,
        )
      } else if (jobs > 0) {
        toast.success(`${jobs} signed Windows agent update job${jobs === 1 ? '' : 's'} queued`)
      } else {
        toast.success('Canary rollout created through the existing deployment workflow')
      }
      void invalidate()
    },
    onError: (error) => toast.error(error instanceof Error ? error.message : 'Rollout failed'),
  })

  return {
    check,
    saveSettings,
    download,
    cancel,
    retry,
    verify,
    pin,
    remove,
    importLocal,
    enforceRetention,
    previewAgentUpdates,
    applyAgentUpdates,
    downloadRelease,
    updatePreferences,
  }
}

export interface AgentUpdatePreviewResponse {
  version: string
  releaseInventoryId: string | null
  channel: string
  fingerprint: string
  generatedAt: number
  expiresAt: number
  targets: Array<
    SoftwareUpdateOverviewDTO['agents']['rows'][number] & {
      updateInProgress?: boolean
      lastUpdateFailed?: boolean
    }
  >
  summary: {
    selected: number
    eligible: number
    ineligible: number
    offline: number
    upToDate: number
    requiresServerUpgrade: number
    activeConflicts: number
    unsupported: number
  }
  requiredArtifacts: ArtifactDownloadDTO[]
  rollbackTargets: Array<{
    version: string
    platform?: string
    architecture: string
    reason: string
  }>
}
