import type {
  AgentConfigurationCatalogDTO,
  AgentConfigurationProfileDTO,
  MachineConfigurationDTO,
  MonitoringConfigPatch,
} from '@monitoring/protocol'
import { Button } from '@/components/ui/button'
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card'
import { Label } from '@/components/ui/label'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select'
import { configurationPlatform } from '@/lib/platform'
import type { SettingsDraft } from '../draft-utils'
import { SettingsEditor } from '../settings-editor'
import { overrideFieldNames } from '../shared'

export function ProfileOverridesCard({
  data,
  catalog,
  profiles,
  profileDraft,
  onProfileChange,
  overrideDraft,
  onOverrideChange,
  overrideDirty,
  onPreviewOverrides,
  onDiscardOverrides,
  onPreviewInheritance,
  previewPending,
  controlsDisabled,
}: {
  data: MachineConfigurationDTO
  catalog?: AgentConfigurationCatalogDTO
  profiles: AgentConfigurationProfileDTO[]
  profileDraft: string
  onProfileChange: (value: string) => void
  overrideDraft: SettingsDraft
  onOverrideChange: (next: SettingsDraft) => void
  overrideDirty: boolean
  onPreviewOverrides: () => void
  onDiscardOverrides: () => void
  onPreviewInheritance: () => void
  previewPending: boolean
  controlsDisabled: boolean
}) {
  const overridesDisplay = data.overrides ?? {}
  const platform = configurationPlatform(data.platform)
  return (
    <Card>
      <CardHeader className="pb-2">
        <CardTitle className="text-base">Profile and machine overrides</CardTitle>
        <CardDescription>
          Changes are staged locally and reviewed with a server-side preview before applying. Your
          draft stays here across background refreshes.
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-3">
        <div className="flex flex-wrap items-end gap-2">
          <div className="w-full max-w-xs">
            <Label className="text-xs">Assigned profile</Label>
            <Select
              value={profileDraft}
              onValueChange={onProfileChange}
              disabled={controlsDisabled}
            >
              <SelectTrigger size="sm" className="mt-1">
                <SelectValue placeholder="Select profile" />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="__none__">No profile (global defaults)</SelectItem>
                {profiles.map((profile) => (
                  <SelectItem key={profile.id} value={profile.id}>
                    {profile.name}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
          <Button
            size="sm"
            variant="outline"
            disabled={previewPending || controlsDisabled}
            onClick={onPreviewInheritance}
          >
            Preview current inheritance
          </Button>
        </div>
        <div>
          <div className="mb-1 flex items-center justify-between">
            <div>
              <div className="text-sm font-medium">Machine override fields</div>
              <div className="text-xs text-muted-foreground">
                Current overrides:{' '}
                {Object.keys(overridesDisplay).length === 0
                  ? 'none'
                  : overrideFieldNames(overridesDisplay as MonitoringConfigPatch).join(', ')}
              </div>
            </div>
          </div>
          {catalog && (
            <SettingsEditor
              catalog={catalog}
              baseline={data.overrides}
              value={overrideDraft}
              onChange={onOverrideChange}
              origins={data.origins}
              disabled={controlsDisabled}
              platform={platform}
            />
          )}
        </div>
        <div className="flex flex-wrap gap-2">
          <Button
            size="sm"
            variant="outline"
            disabled={!overrideDirty || previewPending || controlsDisabled}
            onClick={onPreviewOverrides}
          >
            Preview override changes
          </Button>
          <Button
            size="sm"
            variant="ghost"
            disabled={!overrideDirty || controlsDisabled}
            onClick={onDiscardOverrides}
          >
            Discard override edits
          </Button>
        </div>
      </CardContent>
    </Card>
  )
}

export function ViewerOverridesCard({ data }: { data: MachineConfigurationDTO }) {
  const overridesDisplay = data.overrides ?? {}
  return (
    <Card>
      <CardHeader className="pb-2">
        <CardTitle className="text-base">Machine overrides</CardTitle>
      </CardHeader>
      <CardContent className="text-xs text-muted-foreground">
        Override fields:{' '}
        {Object.keys(overridesDisplay).length === 0
          ? 'none'
          : overrideFieldNames(data.overrides).join(', ')}
      </CardContent>
    </Card>
  )
}
