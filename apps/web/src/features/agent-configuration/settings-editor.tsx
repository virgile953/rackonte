import {
  type AgentConfigurationCatalogDTO,
  type ConfigOrigin,
  HEARTBEAT_SETTING_KEY,
  type MonitoringConfig,
  type MonitoringConfigPatch,
} from '@monitoring/protocol'
import { RotateCcw } from 'lucide-react'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Switch } from '@/components/ui/switch'
import { Textarea } from '@/components/ui/textarea'
import {
  collectorDisplayForPlatform,
  filterCollectorsForPlatform,
  isCollectorSupportedForPlatform,
  PlatformIcon,
  platformLabel,
  type WebPlatform,
} from '@/lib/platform'
import type { SettingsDraft } from './draft-utils'
import {
  builtinPatchFromCatalog,
  formatDurationMs,
  ORIGIN_LABELS,
  OriginBadge,
  parseListInput,
} from './shared'

export type { SettingsDraft } from './draft-utils'

function clonePatch(patch: MonitoringConfigPatch): MonitoringConfigPatch {
  const next: MonitoringConfigPatch = {}
  if (patch.intervals) next.intervals = { ...patch.intervals }
  if (patch.enabledCollectors !== undefined)
    next.enabledCollectors = [...patch.enabledCollectors] as MonitoringConfig['enabledCollectors']
  if (patch.monitoredServices !== undefined) next.monitoredServices = [...patch.monitoredServices]
  if (patch.accountingInterfaces !== undefined)
    next.accountingInterfaces = [...patch.accountingInterfaces]
  return next
}

function validateListInput(value: string): string[] {
  return parseListInput(value)
}

export function SettingsEditor({
  catalog,
  baseline,
  value,
  onChange,
  origins,
  disabled = false,
  platform,
}: {
  catalog: AgentConfigurationCatalogDTO
  /** The currently persisted patch, used to show inherited/custom state. */
  baseline: MonitoringConfigPatch
  value: SettingsDraft
  onChange: (next: SettingsDraft) => void
  origins?: Record<string, ConfigOrigin>
  disabled?: boolean
  /** When editing a specific machine, platform-specific collectors are filtered and explained. */
  platform?: WebPlatform
}) {
  const builtin = builtinPatchFromCatalog(catalog)
  const hasPlatform = platform === 'windows' || platform === 'linux'
  const displayPlatform: WebPlatform = platform ?? 'unknown'
  const unsupportedCollectors = hasPlatform
    ? filterCollectorsForPlatform(catalog.collectors, displayPlatform).unsupported
    : []
  const supportedCollectorIds = hasPlatform
    ? catalog.collectors
        .filter((collector) => isCollectorSupportedForPlatform(collector, displayPlatform))
        .map((collector) => collector.id)
    : catalog.collectors.map((collector) => collector.id)
  const proposed = value.settings
  const resets = new Set(value.resetFields)

  function setField(field: string, mutator: (next: MonitoringConfigPatch) => void) {
    const nextPatch = clonePatch(proposed)
    mutator(nextPatch)
    const nextResets = value.resetFields.filter((item) => item !== field)
    onChange({ settings: nextPatch, resetFields: nextResets })
  }

  function resetField(field: string) {
    const nextPatch = clonePatch(proposed)
    if (field === 'intervals' || field.startsWith('intervals.')) {
      if (field === 'intervals') delete nextPatch.intervals
      else if (nextPatch.intervals) {
        const key = field.slice('intervals.'.length) as keyof MonitoringConfig['intervals']
        delete nextPatch.intervals[key]
        if (Object.keys(nextPatch.intervals).length === 0) delete nextPatch.intervals
      }
    } else if (
      field === 'enabledCollectors' ||
      field === 'monitoredServices' ||
      field === 'accountingInterfaces'
    ) {
      delete nextPatch[field]
    }
    onChange({
      settings: nextPatch,
      resetFields: resets.has(field) ? value.resetFields : [...value.resetFields, field],
    })
  }

  function resetAll() {
    const fields = [
      'enabledCollectors',
      'monitoredServices',
      'accountingInterfaces',
      ...catalog.collectors.map((item) => `intervals.${item.id}`),
      `intervals.${HEARTBEAT_SETTING_KEY}`,
    ]
    onChange({ settings: {}, resetFields: fields })
  }

  const effectiveEnabled =
    proposed.enabledCollectors ??
    baseline.enabledCollectors ??
    builtin.enabledCollectors ??
    catalog.collectors.map((item) => item.id)
  const effectiveInterval = (key: string, fallback: number) =>
    proposed.intervals?.[key as keyof MonitoringConfig['intervals']] ??
    baseline.intervals?.[key as keyof MonitoringConfig['intervals']] ??
    fallback

  const intervalControl = (
    key: string,
    label: string,
    fallback: number,
    min: number,
    max: number,
    description?: string,
  ) => {
    const valueMs = effectiveInterval(key, fallback)
    const field = `intervals.${key}`
    const explicitlySet =
      proposed.intervals?.[key as keyof MonitoringConfig['intervals']] !== undefined
    const invalid = !Number.isInteger(valueMs) || valueMs < min || valueMs > max
    return (
      <div key={key} className="flex flex-col gap-1 rounded-md border p-3">
        <div className="flex items-center justify-between gap-2">
          <Label htmlFor={`interval-${key}`} className="text-sm font-medium">
            {label}
          </Label>
          <div className="flex items-center gap-1">
            {origins?.[field] && <OriginBadge origin={origins[field]} />}
            {!origins?.[field] && (
              <Badge variant={explicitlySet ? 'secondary' : 'outline'}>
                {explicitlySet ? 'Custom' : 'Inherited'}
              </Badge>
            )}
            <Button
              type="button"
              size="icon"
              variant="ghost"
              className="size-6"
              title="Reset to built-in default"
              disabled={disabled || !explicitlySet}
              onClick={() => resetField(field)}
            >
              <RotateCcw className="size-3" />
            </Button>
          </div>
        </div>
        {description && <p className="text-xs text-muted-foreground">{description}</p>}
        <div className="flex flex-wrap items-center gap-2">
          <Input
            id={`interval-${key}`}
            type="number"
            min={min}
            max={max}
            step={1000}
            value={valueMs}
            disabled={disabled}
            onChange={(event) => {
              const next = Number(event.target.value)
              setField(field, (draft) => {
                draft.intervals = { ...(draft.intervals ?? {}), [key]: next }
              })
            }}
            className="w-32"
          />
          <span className="text-xs text-muted-foreground">ms · {formatDurationMs(valueMs)}</span>
          <span className="text-xs text-muted-foreground">
            ({min}–{max} ms)
          </span>
        </div>
        {invalid && (
          <p className="text-xs text-destructive">
            Value must be between {min} and {max} ms. Invalid values are rejected, never clamped.
          </p>
        )}
      </div>
    )
  }

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="text-xs text-muted-foreground">
          Omitted fields inherit from the layer below. Explicit empty arrays replace inherited
          lists; use reset to inherit again.
        </p>
        <Button type="button" size="sm" variant="outline" disabled={disabled} onClick={resetAll}>
          <RotateCcw className="size-3.5" /> Restore built-in defaults
        </Button>
      </div>

      <Card>
        <CardHeader className="pb-2">
          <CardTitle className="flex flex-wrap items-center gap-1.5 text-sm">
            Collectors
            {hasPlatform ? (
              <Badge variant="outline">
                <PlatformIcon platform={displayPlatform} className="size-3" />{' '}
                {platformLabel(displayPlatform)}
              </Badge>
            ) : null}
          </CardTitle>
          <CardDescription>
            Enable only collectors supported by the agent. Disabling a collector stops its loop and
            leaves other monitoring, heartbeat and operations unaffected.
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-2">
          {hasPlatform && unsupportedCollectors.length > 0 ? (
            <div className="rounded-md border border-amber-500/40 bg-amber-500/10 p-2 text-xs">
              <span className="font-medium">Unsupported on {platformLabel(displayPlatform)}:</span>{' '}
              {unsupportedCollectors
                .map(
                  (collector) =>
                    collectorDisplayForPlatform(collector, displayPlatform).displayName,
                )
                .join(', ')}
              . These collectors are disabled here and omitted from the server-resolved desired
              configuration (<code>unsupportedCollectors</code> in previews).
            </div>
          ) : !hasPlatform ? (
            <p className="rounded-md border bg-muted/20 p-2 text-[11px] text-muted-foreground">
              Collector support varies by platform. Unsupported collectors (for example OS package
              updates on Windows) are omitted from each machine&apos;s resolved configuration and
              reported in preview warnings.
            </p>
          ) : null}
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <span className="text-xs font-medium">Enabled collectors</span>
              {origins?.enabledCollectors && <OriginBadge origin={origins.enabledCollectors} />}
            </div>
            <Button
              type="button"
              size="sm"
              variant="ghost"
              disabled={disabled || proposed.enabledCollectors === undefined}
              onClick={() => resetField('enabledCollectors')}
            >
              <RotateCcw className="size-3" /> Inherit list
            </Button>
          </div>
          <div className="grid gap-2 md:grid-cols-2">
            {catalog.collectors.map((collector) => {
              const collectorSupported = hasPlatform
                ? isCollectorSupportedForPlatform(collector, displayPlatform)
                : true
              const display = collectorDisplayForPlatform(collector, displayPlatform)
              const enabled = collectorSupported && effectiveEnabled.includes(collector.id)
              const interval = effectiveInterval(collector.id, collector.defaultIntervalMs)
              const intervalField = `intervals.${collector.id}`
              const explicitlySet =
                proposed.intervals?.[collector.id as keyof MonitoringConfig['intervals']] !==
                undefined
              return (
                <div
                  key={collector.id}
                  className={
                    !collectorSupported
                      ? 'rounded-md border border-dashed p-3 opacity-70'
                      : 'rounded-md border p-3'
                  }
                >
                  <div className="flex items-start justify-between gap-2">
                    <div className="flex items-start gap-2">
                      <Switch
                        checked={enabled}
                        disabled={disabled || !collectorSupported}
                        onCheckedChange={(checked) => {
                          const nextEnabled = checked
                            ? [...effectiveEnabled, collector.id]
                            : effectiveEnabled.filter((id) => id !== collector.id)
                          setField('enabledCollectors', (draft) => {
                            draft.enabledCollectors = supportedCollectorIds.filter((id) =>
                              nextEnabled.includes(id),
                            )
                          })
                        }}
                        aria-label={`Enable ${display.displayName}`}
                      />
                      <div>
                        <div className="flex flex-wrap items-center gap-1.5">
                          <span className="text-sm font-medium">{display.displayName}</span>
                          <Badge variant="outline">{collector.category}</Badge>
                          <Badge variant="outline">{collector.resourceImpact} impact</Badge>
                          {!collectorSupported ? (
                            <Badge variant="warning">
                              Unsupported on {platformLabel(displayPlatform)}
                            </Badge>
                          ) : null}
                        </div>
                        <p className="mt-1 text-xs text-muted-foreground">{display.description}</p>
                        <p className="mt-1 text-[10px] text-muted-foreground">
                          Platforms: {collector.platforms.join(', ')} · Local permissions:{' '}
                          {display.localPermissions}
                          {collector.dependencies.length > 0
                            ? ` · Depends on ${collector.dependencies.join(', ')}`
                            : ''}
                        </p>
                        {!collectorSupported ? (
                          <p className="mt-1 text-[10px] text-amber-700 dark:text-amber-300">
                            Not supported by this platform; the desired configuration omits it and
                            the machine reports reason <code>unsupported-platform</code>.
                          </p>
                        ) : null}
                      </div>
                    </div>
                    <div className="flex flex-col items-end gap-1">
                      {origins?.[intervalField] ? (
                        <OriginBadge origin={origins[intervalField]} />
                      ) : (
                        <Badge variant={explicitlySet ? 'secondary' : 'outline'}>
                          {explicitlySet ? 'Custom' : 'Default'}
                        </Badge>
                      )}
                      <Button
                        type="button"
                        size="icon"
                        variant="ghost"
                        className="size-6"
                        title="Reset interval to built-in default"
                        disabled={disabled || !explicitlySet}
                        onClick={() => resetField(intervalField)}
                      >
                        <RotateCcw className="size-3" />
                      </Button>
                    </div>
                  </div>
                  <div className="mt-2 flex flex-wrap items-center gap-2">
                    <Label htmlFor={`collector-interval-${collector.id}`} className="text-xs">
                      Interval
                    </Label>
                    <Input
                      id={`collector-interval-${collector.id}`}
                      type="number"
                      min={collector.minIntervalMs}
                      max={collector.maxIntervalMs}
                      step={1000}
                      value={interval}
                      disabled={
                        disabled ||
                        !collectorSupported ||
                        !enabled ||
                        !collector.configurableInterval
                      }
                      onChange={(event) => {
                        const next = Number(event.target.value)
                        setField(intervalField, (draft) => {
                          draft.intervals = { ...(draft.intervals ?? {}), [collector.id]: next }
                        })
                      }}
                      className="h-8 w-28"
                    />
                    <span className="text-xs text-muted-foreground">
                      ms · {formatDurationMs(interval)} · bounds {collector.minIntervalMs}–
                      {collector.maxIntervalMs}
                    </span>
                  </div>
                  {(interval < collector.minIntervalMs || interval > collector.maxIntervalMs) && (
                    <p className="mt-1 text-xs text-destructive">
                      Interval is outside the supported bounds and will be rejected.
                    </p>
                  )}
                </div>
              )
            })}
          </div>
        </CardContent>
      </Card>

      <Card>
        <CardHeader className="pb-2">
          <CardTitle className="text-sm">Heartbeat</CardTitle>
          <CardDescription>
            Heartbeats keep presence and availability up to date. The server extends availability
            windows when a longer heartbeat is configured so a healthy agent is not marked offline
            between heartbeats.
          </CardDescription>
        </CardHeader>
        <CardContent className="grid gap-2 md:grid-cols-2">
          {intervalControl(
            HEARTBEAT_SETTING_KEY,
            catalog.heartbeat.displayName,
            catalog.heartbeat.defaultIntervalMs,
            catalog.heartbeat.minIntervalMs,
            catalog.heartbeat.maxIntervalMs,
            catalog.heartbeat.description,
          )}
        </CardContent>
      </Card>

      <div className="grid gap-4 lg:grid-cols-2">
        <Card>
          <CardHeader className="pb-2">
            <div className="flex items-center justify-between gap-2">
              <CardTitle className="text-sm">
                {platform === 'windows'
                  ? 'Monitored Windows services'
                  : platform === 'linux'
                    ? 'Monitored systemd services'
                    : 'Monitored services'}
              </CardTitle>
              <Button
                type="button"
                size="sm"
                variant="ghost"
                disabled={disabled || proposed.monitoredServices === undefined}
                onClick={() => resetField('monitoredServices')}
              >
                <RotateCcw className="size-3" /> Inherit
              </Button>
            </div>
            <CardDescription>
              {platform === 'windows'
                ? 'One Windows service name per line. Replaces inherited arrays.'
                : platform === 'linux'
                  ? 'One service unit per line. Replaces inherited arrays.'
                  : 'One service name per line (systemd units on Linux, service names on Windows). Replaces inherited arrays.'}
            </CardDescription>
          </CardHeader>
          <CardContent className="space-y-1">
            <div className="flex items-center gap-2">
              {origins?.monitoredServices && <OriginBadge origin={origins.monitoredServices} />}
              {!origins?.monitoredServices && (
                <Badge variant={proposed.monitoredServices ? 'secondary' : 'outline'}>
                  {proposed.monitoredServices ? 'Custom' : 'Inherited'}
                </Badge>
              )}
            </div>
            <Textarea
              rows={4}
              disabled={disabled}
              value={(proposed.monitoredServices ?? []).join('\n')}
              onChange={(event) => {
                const list = validateListInput(event.target.value)
                setField('monitoredServices', (draft) => {
                  draft.monitoredServices = list
                })
              }}
              placeholder={
                platform === 'windows'
                  ? 'RackonteAgent\nSpooler'
                  : platform === 'linux'
                    ? 'ssh.service\nnginx.service'
                    : 'ssh.service\nSpooler'
              }
            />
          </CardContent>
        </Card>
        <Card>
          <CardHeader className="pb-2">
            <div className="flex items-center justify-between gap-2">
              <CardTitle className="text-sm">Network accounting interfaces</CardTitle>
              <Button
                type="button"
                size="sm"
                variant="ghost"
                disabled={disabled || proposed.accountingInterfaces === undefined}
                onClick={() => resetField('accountingInterfaces')}
              >
                <RotateCcw className="size-3" /> Inherit
              </Button>
            </div>
            <CardDescription>
              {platform === 'windows'
                ? 'One Windows interface identifier per line as reported by the agent (the raw identifier shown on the Network page, typically a GUID). Replaces inherited arrays.'
                : 'One interface name per line. Replaces inherited arrays.'}
            </CardDescription>
          </CardHeader>
          <CardContent className="space-y-1">
            <div className="flex items-center gap-2">
              {origins?.accountingInterfaces && (
                <OriginBadge origin={origins.accountingInterfaces} />
              )}
              {!origins?.accountingInterfaces && (
                <Badge variant={proposed.accountingInterfaces ? 'secondary' : 'outline'}>
                  {proposed.accountingInterfaces ? 'Custom' : 'Inherited'}
                </Badge>
              )}
            </div>
            <Textarea
              rows={4}
              disabled={disabled}
              value={(proposed.accountingInterfaces ?? []).join('\n')}
              onChange={(event) => {
                const list = validateListInput(event.target.value)
                setField('accountingInterfaces', (draft) => {
                  draft.accountingInterfaces = list
                })
              }}
              placeholder={
                platform === 'windows' ? '{xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx}' : 'eth0\nens18'
              }
            />
          </CardContent>
        </Card>
      </div>
      <p className="text-xs text-muted-foreground">
        Inheritance order: built-in defaults → global defaults → assigned profile → machine
        overrides → local agent restrictions. Origin labels:{' '}
        {Object.values(ORIGIN_LABELS).join(', ')}.
      </p>
    </div>
  )
}
