import type { MachineConfigurationSummaryDTO } from '@monitoring/protocol'
import { Link } from '@tanstack/react-router'
import { EmptyState } from '@/components/page'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { formatOsWithVersion, PlatformIcon, platformLabel, resolvePlatform } from '@/lib/platform'
import { formatTimestamp, StatusBadge } from '../shared'

export function MachineOverviewTable({
  visible,
  selected,
  isAdmin,
  allVisibleSelected,
  onToggle,
  onToggleAll,
}: {
  visible: MachineConfigurationSummaryDTO[]
  selected: ReadonlySet<string>
  isAdmin: boolean
  allVisibleSelected: boolean
  onToggle: (machineId: string) => void
  onToggleAll: () => void
}) {
  if (visible.length === 0) {
    return <EmptyState title="No machines match" description="Adjust the search or filters." />
  }
  return (
    <div className="overflow-x-auto">
      <table className="w-full min-w-[980px] text-left text-xs">
        <thead className="border-b text-[10px] uppercase tracking-wider text-muted-foreground">
          <tr>
            {isAdmin && (
              <th className="w-8 py-2">
                <input
                  type="checkbox"
                  aria-label="Select all visible machines"
                  className="size-4 accent-primary"
                  checked={allVisibleSelected}
                  onChange={onToggleAll}
                />
              </th>
            )}
            <th className="py-2">Machine</th>
            <th className="py-2">OS / platform / agent</th>
            <th className="py-2">Ownership</th>
            <th className="py-2">Profile</th>
            <th className="py-2">Desired</th>
            <th className="py-2">Applied</th>
            <th className="py-2">Status</th>
            <th className="py-2">Last applied</th>
            <th className="py-2">Actions</th>
          </tr>
        </thead>
        <tbody>
          {visible.map((row) => (
            <tr key={row.machineId} className="border-b last:border-0">
              {isAdmin && (
                <td className="py-2">
                  <input
                    type="checkbox"
                    aria-label={`Select ${row.machineName}`}
                    className="size-4 accent-primary"
                    checked={selected.has(row.machineId)}
                    onChange={() => onToggle(row.machineId)}
                  />
                </td>
              )}
              <td className="py-2 pr-2">
                <Link
                  to="/machines/$machineId"
                  params={{ machineId: row.machineId }}
                  className="font-medium hover:underline"
                >
                  {row.machineName}
                </Link>
                <div className="text-[10px] text-muted-foreground">
                  {row.hostname || row.machineId}
                </div>
              </td>
              <td className="py-2 pr-2 text-[11px] text-muted-foreground">
                <div className="flex items-center gap-1.5 text-foreground">
                  <PlatformIcon
                    platform={resolvePlatform({
                      platform: row.platform.platform,
                      os: row.platform.os,
                    })}
                    className="size-3.5 shrink-0"
                  />
                  <span>
                    {formatOsWithVersion({
                      platform: row.platform.platform,
                      os: row.platform.os,
                      architecture: row.platform.architecture,
                    })}{' '}
                    · {row.platform.architecture ?? '—'}
                  </span>
                </div>
                <div>
                  {platformLabel(
                    resolvePlatform({
                      platform: row.platform.platform,
                      os: row.platform.os,
                    }),
                  )}{' '}
                  · Agent {row.agentVersion ?? 'unknown'}
                  {row.protocolVersion ? ` · protocol ${row.protocolVersion}` : ''}
                </div>
              </td>
              <td className="py-2 pr-2">
                <Badge variant={row.ownership === 'managed' ? 'default' : 'secondary'}>
                  {row.ownership === 'managed' ? 'Managed' : 'Local'}
                </Badge>
              </td>
              <td className="py-2 pr-2">
                {row.profileName ?? <span className="text-muted-foreground">None</span>}
              </td>
              <td className="py-2 pr-2 tabular-nums">
                {row.desiredRevision > 0 ? `r${row.desiredRevision}` : '—'}
              </td>
              <td className="py-2 pr-2 tabular-nums">
                {row.appliedRevision != null ? `r${row.appliedRevision}` : '—'}
              </td>
              <td className="py-2 pr-2">
                <StatusBadge status={row.deliveryStatus} />
                {row.lastFailureCode && (
                  <div className="mt-0.5 text-[10px] text-destructive">{row.lastFailureCode}</div>
                )}
              </td>
              <td className="py-2 pr-2 text-[11px] text-muted-foreground">
                {formatTimestamp(row.appliedAt)}
              </td>
              <td className="py-2">
                <Button asChild size="sm" variant="outline">
                  <Link to="/machines/$machineId" params={{ machineId: row.machineId }}>
                    Inspect
                  </Link>
                </Button>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  )
}
