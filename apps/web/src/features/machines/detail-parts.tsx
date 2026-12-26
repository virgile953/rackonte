import type { ChartPoint, MachineDetail } from '@monitoring/protocol'
import {
  AVAILABILITY_POLICIES,
  CATEGORY_LABELS,
  formatDate,
  formatPercent,
  MACHINE_CATEGORIES,
} from '@monitoring/shared'
import { useMutation } from '@tanstack/react-query'
import type { ReactNode } from 'react'
import { useState } from 'react'
import { toast } from 'sonner'
import { EmptyState } from '@/components/page'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select'
import { Switch } from '@/components/ui/switch'
import { Textarea } from '@/components/ui/textarea'
import { api, type HistoryResponse } from '@/lib/api'
import { cn } from '@/lib/utils'

export function MachineSettings({
  machine,
  onSaved,
}: {
  machine: MachineDetail
  onSaved: () => void
}) {
  const [displayName, setDisplayName] = useState(machine.displayName)
  const [category, setCategory] = useState(machine.category)
  const [policy, setPolicy] = useState(machine.availabilityPolicy)
  const [provider, setProvider] = useState(machine.provider ?? '')
  const [tags, setTags] = useState(machine.tags.join(', '))
  const [notes, setNotes] = useState(machine.notes ?? '')
  const [unreachable, setUnreachable] = useState(String(machine.unreachableAfterSeconds))
  const [offline, setOffline] = useState(String(machine.offlineAfterSeconds))
  const [grace, setGrace] = useState(String(machine.incidentGraceSeconds))
  const [muted, setMuted] = useState(machine.incidentsMuted)
  const mutation = useMutation({
    mutationFn: () =>
      api.patch(`/machines/${machine.id}`, {
        displayName,
        category,
        availabilityPolicy: policy,
        provider: provider || null,
        tags: tags
          .split(',')
          .map((tag) => tag.trim())
          .filter(Boolean),
        notes: notes || null,
        unreachableAfterSeconds: Number(unreachable),
        offlineAfterSeconds: Number(offline),
        incidentGraceSeconds: Number(grace),
        incidentsMuted: muted,
      }),
    onSuccess: () => {
      toast.success('Machine settings saved')
      onSaved()
    },
    onError: (error) => toast.error(error.message),
  })
  return (
    <Card>
      <CardContent className="grid max-w-3xl gap-3 p-4 md:grid-cols-2">
        <div className="space-y-1">
          <Label htmlFor="display-name">Display name</Label>
          <Input
            id="display-name"
            value={displayName}
            onChange={(event) => setDisplayName(event.target.value)}
          />
        </div>
        <div className="space-y-1">
          <Label>Category</Label>
          <Select
            value={category}
            onValueChange={(value) => setCategory(value as MachineDetail['category'])}
          >
            <SelectTrigger className="w-full">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {MACHINE_CATEGORIES.map((value) => (
                <SelectItem key={value} value={value}>
                  {CATEGORY_LABELS[value]}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>
        <div className="space-y-1">
          <Label>Availability policy</Label>
          <Select
            value={policy}
            onValueChange={(value) => setPolicy(value as MachineDetail['availabilityPolicy'])}
          >
            <SelectTrigger className="w-full">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {AVAILABILITY_POLICIES.map((value) => (
                <SelectItem key={value} value={value}>
                  {value}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>
        <div className="space-y-1">
          <Label htmlFor="provider">Provider</Label>
          <Input
            id="provider"
            value={provider}
            onChange={(event) => setProvider(event.target.value)}
            placeholder="OVHcloud, Oracle, homelab…"
          />
        </div>
        <div className="space-y-1 md:col-span-2">
          <Label htmlFor="tags">Tags</Label>
          <Input
            id="tags"
            value={tags}
            onChange={(event) => setTags(event.target.value)}
            placeholder="production, arm64, jellyfin"
          />
        </div>
        <div className="grid grid-cols-3 gap-2 md:col-span-2">
          <div className="space-y-1">
            <Label htmlFor="unreachable">Unreachable after (s)</Label>
            <Input
              id="unreachable"
              type="number"
              min={10}
              max={600}
              value={unreachable}
              onChange={(event) => setUnreachable(event.target.value)}
            />
          </div>
          <div className="space-y-1">
            <Label htmlFor="offline">Offline after (s)</Label>
            <Input
              id="offline"
              type="number"
              min={20}
              max={3600}
              value={offline}
              onChange={(event) => setOffline(event.target.value)}
            />
          </div>
          <div className="space-y-1">
            <Label htmlFor="grace">Standard resolution time (s)</Label>
            <Input
              id="grace"
              type="number"
              min={0}
              max={3600}
              value={grace}
              onChange={(event) => setGrace(event.target.value)}
            />
            <p className="text-[10px] leading-tight text-muted-foreground">
              Silence beyond this raises a warning; double it escalates to critical.
            </p>
          </div>
        </div>
        <div className="space-y-1 md:col-span-2">
          <Label htmlFor="notes">Notes</Label>
          <Textarea
            id="notes"
            value={notes}
            onChange={(event) => setNotes(event.target.value)}
            rows={2}
          />
        </div>
        <div className="flex items-center gap-2 md:col-span-2">
          <Switch id="mute" checked={muted} onCheckedChange={setMuted} />
          <Label htmlFor="mute">Mute incidents for this machine</Label>
        </div>
        <div className="md:col-span-2">
          <Button onClick={() => mutation.mutate()} disabled={mutation.isPending}>
            {mutation.isPending ? 'Saving…' : 'Save settings'}
          </Button>
        </div>
      </CardContent>
    </Card>
  )
}

export function MiniStat({
  label,
  value,
  detail,
  icon,
}: {
  label: string
  value: string
  detail: string
  icon: ReactNode
}) {
  return (
    <Card>
      <CardContent className="p-3">
        <div className="flex items-center justify-between text-[10px] uppercase tracking-wider text-muted-foreground">
          <span>{label}</span>
          <span className="[&_svg]:size-3.5">{icon}</span>
        </div>
        <div className="mt-1 text-lg font-semibold tabular">{value}</div>
        <div className="truncate text-[10px] text-muted-foreground">{detail}</div>
      </CardContent>
    </Card>
  )
}

export function ChartCard({
  title,
  subtitle,
  children,
  className,
}: {
  title: string
  subtitle?: string
  children: ReactNode
  className?: string
}) {
  return (
    <Card className={className}>
      <CardHeader className="pb-0">
        <div className="flex items-center justify-between">
          <CardTitle className="text-xs">{title}</CardTitle>
          {subtitle ? <span className="text-[10px] text-muted-foreground">{subtitle}</span> : null}
        </div>
      </CardHeader>
      <CardContent className="p-2">
        {children}
        <p className="px-2 pb-1 pt-1 text-[10px] text-muted-foreground">
          Line breaks indicate periods without telemetry.
        </p>
      </CardContent>
    </Card>
  )
}

export function Info({ label, value, mono }: { label: string; value: ReactNode; mono?: boolean }) {
  return (
    <div className="flex items-baseline justify-between gap-3 border-b border-border/50 pb-1 last:border-0">
      <span className="shrink-0 text-[10px] text-muted-foreground">{label}</span>
      <span className={cn('truncate text-right text-[11px]', mono && 'font-mono')}>
        {value ?? '—'}
      </span>
    </div>
  )
}

export function CapacityBar({ pct }: { pct: number }) {
  return (
    <div className="flex items-center gap-2">
      <div className="h-1.5 w-20 overflow-hidden rounded-full bg-muted">
        <div
          className={cn(
            'h-full',
            pct >= 90 ? 'bg-destructive' : pct >= 75 ? 'bg-amber-500' : 'bg-emerald-500',
          )}
          style={{ width: `${Math.min(100, pct)}%` }}
        />
      </div>
      <span className="text-[10px] tabular">{formatPercent(pct)}</span>
    </div>
  )
}

export function Table({ headers, rows }: { headers: string[]; rows: ReactNode[][] }) {
  return (
    <div className="overflow-x-auto">
      <table className="w-full text-xs">
        <thead className="bg-muted/40 text-left text-[10px] uppercase tracking-wider text-muted-foreground">
          <tr>
            {headers.map((header) => (
              <th key={header} className="whitespace-nowrap px-3 py-2 font-medium">
                {header}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.map((row, index) => (
            <tr key={index} className="border-t">
              {row.map((cell, cellIndex) => (
                <td key={cellIndex} className="whitespace-nowrap px-3 py-2 tabular">
                  {cell}
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  )
}

export function EventList({ events }: { events: MachineDetail['recentEvents'] }) {
  if (!events.length)
    return (
      <EmptyState
        title="No events"
        description="Availability transitions and lifecycle events will appear here."
      />
    )
  return (
    <div className="space-y-1.5">
      {events.map((event) => (
        <div key={event.id} className="flex items-center gap-2 text-[11px]">
          <Badge variant="outline" className="font-mono">
            {event.type.replaceAll('_', ' ')}
          </Badge>
          <span className="text-muted-foreground">
            {event.fromStatus ? `${event.fromStatus} → ` : ''}
            {event.toStatus ?? '—'}
          </span>
          <span className="ml-auto text-[10px] text-muted-foreground">{formatDate(event.at)}</span>
        </div>
      ))}
    </div>
  )
}

export function rowsFor(
  history: HistoryResponse,
  specs: Array<{
    key: string
    source: keyof Pick<
      HistoryResponse,
      'cpu' | 'memory' | 'storage' | 'diskRead' | 'diskWrite' | 'netRx' | 'netTx' | 'temperature'
    >
  }>,
) {
  const rows = new Map<number, Record<string, number | null>>()
  for (const spec of specs) {
    for (const point of history[spec.source] as ChartPoint[]) {
      const row = rows.get(point.t) ?? { t: point.t }
      row[spec.key] = point.avg ?? point.last ?? point.max ?? null
      rows.set(point.t, row)
    }
  }
  return [...rows.values()].sort((a, b) => (a.t ?? 0) - (b.t ?? 0))
}

export function dedupeRows(rows: Array<Record<string, number | null>>) {
  const map = new Map<number, Record<string, number | null>>()
  for (const row of rows) if (typeof row.t === 'number') map.set(row.t, row)
  return [...map.values()].sort((a, b) => (a.t ?? 0) - (b.t ?? 0)).slice(-800)
}

/** True when at least one of the requested series contains a finite sample. */
export function hasNumericSeries(
  rows: Array<Record<string, number | null>>,
  keys: readonly string[],
): boolean {
  return rows.some((row) =>
    keys.some((key) => {
      const value = row[key]
      return typeof value === 'number' && Number.isFinite(value)
    }),
  )
}

export function joinHardware(value: Record<string, unknown> | null | undefined) {
  if (!value) return '—'
  return Object.values(value).filter(Boolean).join(' · ') || '—'
}
