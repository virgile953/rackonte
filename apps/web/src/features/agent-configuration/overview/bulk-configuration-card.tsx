import type { AgentConfigurationProfileDTO, BulkConfigurationApplyDTO } from '@monitoring/protocol'
import { Button } from '@/components/ui/button'
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { useBulkConfiguration } from '../hooks/use-bulk-configuration'
import { PreviewSummary } from '../preview'
import { errorMessage, isConflict } from '../shared'
import type { BulkActionKind } from './overview-utils'

export function BulkConfigurationCard({
  selectedIds,
  selectedCount,
  profiles,
  onApplied,
  onReloadLatest,
  onClearSelection,
}: {
  selectedIds: string[]
  selectedCount: number
  profiles: AgentConfigurationProfileDTO[]
  onApplied: (result: BulkConfigurationApplyDTO) => void
  onReloadLatest: () => void
  onClearSelection: () => void
}) {
  const bulk = useBulkConfiguration({ selectedIds, onApplied })
  return (
    <Card className="mb-4" data-testid="bulk-configuration-card">
      <CardHeader className="pb-2">
        <CardTitle className="text-sm">Bulk configuration</CardTitle>
      </CardHeader>
      <CardContent className="space-y-3">
        <p className="text-xs text-muted-foreground">
          Select machines above, preview the server-side per-machine outcome, then confirm.
          Unsupported, invalid or locally incompatible machines are skipped and reported
          individually.
        </p>
        <div className="grid gap-2 sm:grid-cols-2 lg:grid-cols-4">
          <div>
            <Label htmlFor="bulk-action" className="text-xs">
              Action
            </Label>
            <select
              id="bulk-action"
              className="mt-1 h-8 w-full rounded-md border border-input bg-background px-2 text-xs"
              value={bulk.actionKind}
              onChange={(event) => bulk.setActionKind(event.target.value as BulkActionKind)}
            >
              <option value="set-mode-managed">Centralize (managed)</option>
              <option value="set-mode-local">Return to local configuration</option>
              <option value="assign-profile">Assign profile</option>
              <option value="remove-profile">Remove profile</option>
              <option value="reset-overrides">Reset machine overrides</option>
              <option value="enable-docker">Enable Docker collection</option>
              <option value="retry">Retry delivery</option>
            </select>
          </div>
          {bulk.actionKind === 'assign-profile' && (
            <div>
              <Label htmlFor="bulk-profile" className="text-xs">
                Profile
              </Label>
              <select
                id="bulk-profile"
                className="mt-1 h-8 w-full rounded-md border border-input bg-background px-2 text-xs"
                value={bulk.actionProfileId}
                onChange={(event) => bulk.setActionProfileId(event.target.value)}
              >
                <option value="">Choose a profile…</option>
                {profiles.map((profile) => (
                  <option key={profile.id} value={profile.id}>
                    {profile.name}
                  </option>
                ))}
              </select>
            </div>
          )}
          <div className="sm:col-span-2">
            <Label htmlFor="bulk-reason" className="text-xs">
              Reason (optional)
            </Label>
            <Input
              id="bulk-reason"
              value={bulk.reason}
              onChange={(event) => bulk.setReason(event.target.value)}
              maxLength={500}
              placeholder="Recorded in revision history"
            />
          </div>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <Button
            size="sm"
            variant="outline"
            disabled={bulk.busy || selectedIds.length === 0}
            onClick={() => void bulk.previewBulk()}
          >
            {bulk.busy ? 'Working…' : `Preview (${selectedIds.length} selected)`}
          </Button>
          {bulk.preview && (
            <Button size="sm" disabled={bulk.busy} onClick={() => void bulk.applyBulk()}>
              Confirm and apply
            </Button>
          )}
          {selectedCount > 0 && (
            <Button
              size="sm"
              variant="ghost"
              onClick={() => {
                onClearSelection()
                bulk.clearResults()
              }}
            >
              Clear selection
            </Button>
          )}
        </div>
        {bulk.error !== null && (
          <div className="rounded-md border border-destructive/40 bg-destructive/5 p-3 text-xs">
            <div className="font-medium text-destructive">{errorMessage(bulk.error)}</div>
            {isConflict(bulk.error) && (
              <div className="mt-1 text-muted-foreground">
                The fleet changed since you started. Reload the latest state, then preview again
                without losing your action selection.
                <Button
                  size="sm"
                  variant="outline"
                  className="ml-2"
                  onClick={() => {
                    bulk.setError(null)
                    bulk.clearResults()
                    onReloadLatest()
                  }}
                >
                  Reload latest
                </Button>
              </div>
            )}
          </div>
        )}
        {bulk.preview && (
          <div className="space-y-3 rounded-md border p-3" data-testid="bulk-preview">
            <PreviewSummary
              summary={{ ...bulk.preview.summary, invalid: bulk.preview.summary.errors }}
            />
            <div className="max-h-64 overflow-auto">
              <table className="w-full text-left text-xs">
                <thead className="text-[10px] uppercase text-muted-foreground">
                  <tr>
                    <th className="py-1">Machine</th>
                    <th className="py-1">Result</th>
                    <th className="py-1">Detail</th>
                  </tr>
                </thead>
                <tbody>
                  {bulk.preview.results.map((entry) => (
                    <tr key={entry.machineId} className="border-t">
                      <td className="py-1 pr-2">{entry.machineName}</td>
                      <td className="py-1 pr-2">
                        <span
                          className={`inline-flex rounded px-1.5 py-0.5 text-[10px] font-medium ${
                            entry.status === 'changed'
                              ? 'bg-emerald-500/15 text-emerald-700 dark:text-emerald-300'
                              : entry.status === 'error'
                                ? 'bg-destructive/15 text-destructive'
                                : entry.status === 'skipped'
                                  ? 'bg-amber-500/15 text-amber-700 dark:text-amber-300'
                                  : 'bg-muted text-muted-foreground'
                          }`}
                        >
                          {entry.status}
                        </span>
                      </td>
                      <td className="py-1 text-muted-foreground">
                        {entry.message ??
                          entry.preview.validationIssues[0]?.message ??
                          (entry.preview.changes.length
                            ? `${entry.preview.changes.length} field change(s)`
                            : 'No changes')}
                        {entry.preview.unsupportedCollectors?.length ? (
                          <div className="text-amber-700 dark:text-amber-300">
                            Unsupported on this machine, omitted:{' '}
                            {entry.preview.unsupportedCollectors.join(', ')}
                          </div>
                        ) : null}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            <p className="text-[11px] text-muted-foreground">
              Offline machines will receive the latest revision when they reconnect. Skipped/error
              entries are never applied and never reported as successful.
            </p>
          </div>
        )}
        {bulk.applied && (
          <div className="rounded-md border p-3 text-xs" data-testid="bulk-applied">
            <div className="font-medium">
              Applied: {bulk.applied.summary.changed} changed · {bulk.applied.summary.unchanged}{' '}
              unchanged · {bulk.applied.summary.skipped} skipped · {bulk.applied.summary.errors}{' '}
              failed
            </div>
            <div className="mt-2 max-h-56 overflow-auto">
              <table className="w-full text-left text-xs">
                <tbody>
                  {bulk.applied.results.map((entry) => (
                    <tr key={entry.machineId} className="border-t">
                      <td className="py-1 pr-2">{entry.machineName}</td>
                      <td className="py-1 pr-2">{entry.status}</td>
                      <td className="py-1 text-muted-foreground">
                        {entry.message ??
                          entry.code ??
                          (entry.preview.changes.length
                            ? `${entry.preview.changes.length} field change(s)`
                            : '')}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        )}
      </CardContent>
    </Card>
  )
}
