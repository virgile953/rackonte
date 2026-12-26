import type { ProvisioningOptionsDTO } from '@monitoring/protocol'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { Loader2Icon, RefreshCwIcon } from 'lucide-react'
import { toast } from 'sonner'
import { Button } from '@/components/ui/button'
import { api, queryKeys } from '@/lib/api'

export function useProvisioningOptions() {
  const queryClient = useQueryClient()
  const options = useQuery({
    queryKey: queryKeys.provisioningOptions,
    queryFn: () => api.get<ProvisioningOptionsDTO>('/provisioning/options'),
    refetchInterval: 15_000,
  })
  const refresh = useMutation({
    mutationFn: () => api.get<ProvisioningOptionsDTO>('/provisioning/options?refresh=1'),
    onSuccess: (data) => {
      queryClient.setQueryData(queryKeys.provisioningOptions, data)
      toast.success('SSH host list refreshed')
    },
    onError: (error) => toast.error(error instanceof Error ? error.message : 'Host refresh failed'),
  })
  return { options, refresh }
}

export function HostDiscoveryStatus({
  options,
  refresh,
  disabled = false,
}: ReturnType<typeof useProvisioningOptions> & { disabled?: boolean }) {
  const tailscale = options.data?.tailscale
  const statusText = !tailscale?.enabled
    ? 'Using the configured SSH allowlist. Enable PROVISIONING_TAILSCALE_DISCOVERY to discover Tailscale peers automatically.'
    : tailscale.available
      ? `Tailscale discovery active · ${tailscale.hostCount} peer${tailscale.hostCount === 1 ? '' : 's'}`
      : tailscale.error
        ? `Tailscale discovery unavailable: ${tailscale.error}`
        : tailscale.stale
          ? 'Tailscale discovery is stale; only static allowlisted hosts are accepted.'
          : 'Loading Tailscale hosts…'
  return (
    <div className="flex items-start justify-between gap-2">
      <p
        className={
          tailscale?.enabled && !tailscale.available && tailscale.error
            ? 'text-[10px] text-destructive'
            : 'text-[10px] text-muted-foreground'
        }
      >
        {statusText}
      </p>
      <Button
        type="button"
        variant="outline"
        size="sm"
        className="h-6 shrink-0 px-2 text-[10px]"
        onClick={() => refresh.mutate()}
        disabled={refresh.isPending || disabled}
      >
        {refresh.isPending ? (
          <Loader2Icon className="size-3 animate-spin" />
        ) : (
          <RefreshCwIcon className="size-3" />
        )}
        Refresh hosts
      </Button>
    </div>
  )
}
