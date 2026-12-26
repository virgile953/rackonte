import type {
  AgentConfigurationCatalogDTO,
  AgentConfigurationPreviewDTO,
  MachineConfigurationPreviewDTO,
} from '@monitoring/protocol'
import { changeSummary, fieldLabel, StatusBadge } from './shared'

export function PreviewSummary({ summary }: { summary: AgentConfigurationPreviewDTO['summary'] }) {
  const items = [
    { label: 'Machines', value: summary.total },
    {
      label: 'Will change',
      value: summary.changed,
      tone: 'text-emerald-600 dark:text-emerald-400',
    },
    { label: 'Unchanged', value: summary.unchanged },
    {
      label: 'Invalid',
      value: summary.invalid,
      tone: summary.invalid ? 'text-destructive' : undefined,
    },
    { label: 'Offline', value: summary.offline },
    { label: 'Unsupported', value: summary.unsupported },
    { label: 'Locally restricted', value: summary.locallyRestricted },
  ]
  return (
    <div className="grid grid-cols-2 gap-2 sm:grid-cols-4 lg:grid-cols-7">
      {items.map((item) => (
        <div key={item.label} className="rounded-md border bg-muted/20 px-3 py-2">
          <div className="text-[10px] uppercase tracking-wider text-muted-foreground">
            {item.label}
          </div>
          <div className={`text-lg font-semibold ${item.tone ?? ''}`}>{item.value}</div>
        </div>
      ))}
    </div>
  )
}

function MachinePreviewDetails({
  preview,
  catalog,
}: {
  preview: MachineConfigurationPreviewDTO
  catalog?: AgentConfigurationCatalogDTO
}) {
  return (
    <div className="space-y-1.5 text-xs">
      {preview.ownershipChange && (
        <div className="font-medium">
          Ownership: {preview.currentOwnership} → {preview.proposedOwnership}
        </div>
      )}
      {preview.proposedProfileId && preview.proposedProfileId !== preview.currentProfileId && (
        <div>Profile: {preview.proposedProfileName ?? preview.proposedProfileId}</div>
      )}
      {preview.changes.length > 0 && (
        <ul className="list-inside list-disc space-y-0.5 text-muted-foreground">
          {preview.changes.map((change) => (
            <li key={change.field}>{changeSummary(change)}</li>
          ))}
        </ul>
      )}
      {preview.validationIssues.length > 0 && (
        <ul className="space-y-0.5 text-destructive">
          {preview.validationIssues.map((issue, index) => (
            <li key={`${issue.field}-${index}`}>
              {fieldLabel(issue.field, catalog)}: {issue.message}
            </li>
          ))}
        </ul>
      )}
      {preview.unsupportedCollectors && preview.unsupportedCollectors.length > 0 && (
        <div className="rounded border border-amber-500/40 bg-amber-500/10 p-2 text-[11px] text-amber-800 dark:text-amber-200">
          <span className="font-medium">
            Unsupported on this machine — omitted from desired config:
          </span>{' '}
          {preview.unsupportedCollectors.join(', ')}. Platform-unsupported collectors are never
          delivered or enabled by this change.
        </div>
      )}
      {preview.warnings.map((warning, index) => (
        <div key={index} className="text-amber-600 dark:text-amber-400">
          {warning}
        </div>
      ))}
      <div className="flex flex-wrap items-center gap-2 pt-1">
        <StatusBadge status={preview.expectedDelivery} />
        {preview.unsupported && (
          <span className="text-muted-foreground">Legacy agent — upgrade required</span>
        )}
        {!preview.online && preview.supportsManagement && (
          <span className="text-muted-foreground">Offline — delivered on reconnect</span>
        )}
        {preview.locallyRestricted && (
          <span className="text-amber-600 dark:text-amber-400">Local restrictions apply</span>
        )}
        {preview.expectedRevision !== null && (
          <span className="text-muted-foreground">
            Expected revision {preview.expectedRevision}
          </span>
        )}
      </div>
    </div>
  )
}

export function PreviewMachineList({
  machines,
  catalog,
}: {
  machines: MachineConfigurationPreviewDTO[]
  catalog?: AgentConfigurationCatalogDTO
}) {
  if (machines.length === 0) {
    return <div className="text-sm text-muted-foreground">No machines affected.</div>
  }
  return (
    <div className="max-h-80 space-y-2 overflow-y-auto pr-1">
      {machines.map((preview) => (
        <div key={preview.machineId} className="rounded-md border p-2.5">
          <div className="mb-1 flex flex-wrap items-center justify-between gap-2">
            <div className="text-sm font-medium">{preview.machineName}</div>
            <div className="flex items-center gap-2 text-xs text-muted-foreground">
              <span>{preview.changed ? 'Will change' : 'No change'}</span>
              <span className="capitalize">{preview.proposedOwnership}</span>
            </div>
          </div>
          <MachinePreviewDetails preview={preview} catalog={catalog} />
        </div>
      ))}
    </div>
  )
}

export function MachinePreviewCard({
  preview,
  catalog,
}: {
  preview: MachineConfigurationPreviewDTO
  catalog?: AgentConfigurationCatalogDTO
}) {
  return (
    <div className="rounded-md border p-3">
      <div className="mb-2 flex items-center justify-between gap-2">
        <div className="text-sm font-medium">{preview.machineName}</div>
        <BadgeLike changed={preview.changed} />
      </div>
      <MachinePreviewDetails preview={preview} catalog={catalog} />
    </div>
  )
}

function BadgeLike({ changed }: { changed: boolean }) {
  return (
    <span
      className={
        changed
          ? 'rounded-full bg-emerald-500/15 px-2 py-0.5 text-[10px] font-medium text-emerald-700 dark:text-emerald-300'
          : 'rounded-full bg-muted px-2 py-0.5 text-[10px] font-medium text-muted-foreground'
      }
    >
      {changed ? 'Change' : 'No change'}
    </span>
  )
}
