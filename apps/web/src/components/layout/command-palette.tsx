import { useQuery } from '@tanstack/react-query'
import { useNavigate } from '@tanstack/react-router'
import { Command } from 'cmdk'
import {
  ActivityIcon,
  ArchiveIcon,
  BellIcon,
  BoxesIcon,
  DatabaseIcon,
  GaugeIcon,
  HistoryIcon,
  LayoutDashboardIcon,
  NetworkIcon,
  PackageIcon,
  RocketIcon,
  ScrollTextIcon,
  SendIcon,
  ServerIcon,
  SettingsIcon,
  ShieldCheckIcon,
  TerminalIcon,
} from 'lucide-react'
import { api, type MachineListResponse, queryKeys } from '@/lib/api'
import { formatOsWithVersion, PlatformIcon, platformLabel, resolvePlatform } from '@/lib/platform'

const navigation = [
  { label: 'Overview', to: '/', icon: LayoutDashboardIcon },
  { label: 'Machines', to: '/machines', icon: ServerIcon },
  { label: 'Network', to: '/network', icon: NetworkIcon },
  { label: 'Services', to: '/services', icon: BoxesIcon },
  { label: 'Alerts', to: '/alerts', icon: BellIcon },
  { label: 'Agent deployments', to: '/deployments', icon: RocketIcon },
  { label: 'Agent versions', to: '/agent-versions', icon: PackageIcon },
  { label: 'Infrastructure events', to: '/events', icon: HistoryIcon },
  { label: 'Audit logs', to: '/audit', icon: ScrollTextIcon },
  { label: 'General settings', to: '/settings/general', icon: SettingsIcon },
  { label: 'Authentication', to: '/settings/authentication', icon: ShieldCheckIcon },
  { label: 'Monitoring configuration', to: '/settings/monitoring', icon: ActivityIcon },
  { label: 'Agent configuration', to: '/settings/agent-configuration', icon: ActivityIcon },
  { label: 'Chart smoothing', to: '/settings/charts', icon: ActivityIcon },
  { label: 'Provider quotas', to: '/settings/provider-quotas', icon: GaugeIcon },
  { label: 'Notifications', to: '/settings/notifications', icon: SendIcon },
  { label: 'Data retention', to: '/settings/retention', icon: DatabaseIcon },
  { label: 'Backups', to: '/settings/backups', icon: ArchiveIcon },
] as const

export function CommandPalette({
  open,
  onOpenChange,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
}) {
  const navigate = useNavigate()
  const machines = useQuery({
    queryKey: queryKeys.machines,
    queryFn: () => api.get<MachineListResponse>('/api/v1/machines'),
    enabled: open,
  })

  const go = (to: string) => {
    onOpenChange(false)
    void navigate({ to })
  }

  return (
    <Command.Dialog
      open={open}
      onOpenChange={onOpenChange}
      label="Global search"
      overlayClassName="fixed inset-0 z-50 bg-black/60 backdrop-blur-[1px]"
      contentClassName="fixed top-[18%] left-1/2 z-50 max-h-[min(70vh,32rem)] w-[min(92vw,36rem)] -translate-x-1/2 overflow-hidden rounded-lg border bg-popover text-popover-foreground shadow-2xl"
    >
      <div className="flex items-center border-b px-3">
        <TerminalIcon className="mr-2 size-4 text-muted-foreground" />
        <Command.Input
          placeholder="Search pages and machines..."
          className="h-11 w-full bg-transparent text-sm outline-none placeholder:text-muted-foreground"
        />
        <kbd className="rounded border px-1.5 py-0.5 font-mono text-[10px] text-muted-foreground">
          ESC
        </kbd>
      </div>
      <Command.List className="max-h-80 overflow-y-auto p-2">
        <Command.Empty className="px-3 py-6 text-center text-xs text-muted-foreground">
          No results.
        </Command.Empty>
        <Command.Group
          heading="Navigate"
          className="[&_[cmdk-group-heading]]:px-2 [&_[cmdk-group-heading]]:py-1.5 [&_[cmdk-group-heading]]:text-[10px] [&_[cmdk-group-heading]]:uppercase [&_[cmdk-group-heading]]:tracking-wider [&_[cmdk-group-heading]]:text-muted-foreground"
        >
          {navigation.map((item) => (
            <Command.Item
              key={item.to}
              value={`${item.label} ${item.to}`}
              onSelect={() => go(item.to)}
              className="flex cursor-pointer items-center gap-2 rounded-md px-2 py-2 text-xs aria-selected:bg-accent aria-selected:text-accent-foreground"
            >
              <item.icon className="size-3.5 text-muted-foreground" />
              {item.label}
            </Command.Item>
          ))}
        </Command.Group>
        <Command.Group
          heading="Machines"
          className="[&_[cmdk-group-heading]]:px-2 [&_[cmdk-group-heading]]:py-1.5 [&_[cmdk-group-heading]]:text-[10px] [&_[cmdk-group-heading]]:uppercase [&_[cmdk-group-heading]]:tracking-wider [&_[cmdk-group-heading]]:text-muted-foreground"
        >
          {(machines.data?.machines ?? []).map((machine) => (
            <Command.Item
              key={machine.id}
              value={`${machine.displayName} ${machine.hostname} ${machine.os ?? ''} ${platformLabel(resolvePlatform(machine))} ${machine.provider ?? ''} ${machine.tags.join(' ')}`}
              onSelect={() => go(`/machines/${machine.id}`)}
              className="flex cursor-pointer items-center gap-2 rounded-md px-2 py-2 text-xs aria-selected:bg-accent aria-selected:text-accent-foreground"
            >
              <PlatformIcon
                platform={resolvePlatform(machine)}
                className="size-3.5 text-muted-foreground"
              />
              <span className="flex-1">{machine.displayName}</span>
              <span className="max-w-40 truncate text-[10px] text-muted-foreground">
                {formatOsWithVersion(machine)}
              </span>
              <span className="font-mono text-[10px] text-muted-foreground">
                {machine.hostname}
              </span>
            </Command.Item>
          ))}
        </Command.Group>
      </Command.List>
    </Command.Dialog>
  )
}
