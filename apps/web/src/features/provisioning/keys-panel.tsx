import type { ProvisioningJobDTO, ProvisioningOptionsDTO } from '@monitoring/protocol'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { CopyIcon, KeyRoundIcon, UploadIcon } from 'lucide-react'
import { useState } from 'react'
import { toast } from 'sonner'
import { EmptyState, ErrorState } from '@/components/page'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { api, queryKeys } from '@/lib/api'

type KeyMode = 'generate' | 'upload' | null

export function ProvisioningKeysPanel() {
  const queryClient = useQueryClient()
  const [mode, setMode] = useState<KeyMode>(null)
  const [name, setName] = useState('')
  const [file, setFile] = useState<File | null>(null)
  const options = useQuery({
    queryKey: queryKeys.provisioningOptions,
    queryFn: () => api.get<ProvisioningOptionsDTO>('/provisioning/options'),
    refetchInterval: 4000,
  })
  const keys = options.data?.keys ?? []
  const keyManagementEnabled = Boolean(options.data?.keyManagementEnabled)

  const openDialog = (next: Exclude<KeyMode, null>) => {
    setMode(next)
    setName(next === 'generate' ? 'rackonte-deploy' : '')
    setFile(null)
  }
  const closeDialog = () => {
    setMode(null)
    setFile(null)
  }
  const invalidate = () => {
    void queryClient.invalidateQueries({ queryKey: queryKeys.provisioningOptions })
    void queryClient.invalidateQueries({ queryKey: queryKeys.provisioningJobs })
  }
  const generate = useMutation({
    mutationFn: () =>
      api.post<ProvisioningJobDTO>('/provisioning/keys/generate', { name: name.trim() }),
    onSuccess: () => {
      toast.success('SSH key generation queued')
      closeDialog()
      invalidate()
    },
    onError: (error) => toast.error(error.message),
  })
  const upload = useMutation({
    mutationFn: async () => {
      if (!file) throw new Error('Choose a private key file')
      const privateKey = await file.text()
      return api.post<ProvisioningJobDTO>('/provisioning/keys/upload', {
        name: name.trim(),
        privateKey,
      })
    },
    onSuccess: () => {
      toast.success('SSH key upload queued')
      closeDialog()
      invalidate()
    },
    onError: (error) => toast.error(error.message),
  })
  const copyPublicKey = async (value: string) => {
    try {
      await navigator.clipboard.writeText(value)
      toast.success('Public key copied')
    } catch {
      toast.error('Could not copy public key')
    }
  }

  return (
    <>
      <Card>
        <CardHeader className="flex-row items-start justify-between gap-3">
          <div>
            <CardTitle>SSH deployment keys</CardTitle>
            <CardDescription>
              Generate an Ed25519 key or upload an existing unencrypted private key. Private key
              material stays in the provisioner key directory with mode 0600 and is never stored in
              the database or returned by the API. Copy the public key to each target&apos;s
              authorized_keys file.
            </CardDescription>
          </div>
          <div className="flex shrink-0 flex-wrap justify-end gap-2">
            <Button
              size="sm"
              disabled={!keyManagementEnabled}
              onClick={() => openDialog('generate')}
            >
              <KeyRoundIcon /> Generate key
            </Button>
            <Button
              size="sm"
              variant="outline"
              disabled={!keyManagementEnabled}
              onClick={() => openDialog('upload')}
            >
              <UploadIcon /> Upload key
            </Button>
          </div>
        </CardHeader>
        <CardContent className="space-y-3">
          {options.error ? (
            <ErrorState error={options.error} onRetry={() => options.refetch()} />
          ) : !options.data ? (
            <p className="text-xs text-muted-foreground">Loading SSH keys...</p>
          ) : (
            <>
              {!keyManagementEnabled ? (
                <p className="text-xs text-muted-foreground">
                  SSH key management requires managed or provisioning mode and the separate
                  provisioner worker. Existing keys remain selectable below.
                </p>
              ) : null}
              {!keys.length ? (
                <EmptyState
                  title="No SSH keys available"
                  description="Generate a deployment key or upload an unencrypted private key. The provisioner stores it with mode 0600 and records only metadata."
                />
              ) : (
                <div className="space-y-2">
                  {keys.map((key) => (
                    <div key={key.name} className="space-y-1.5 rounded-md border p-3">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <div className="flex items-center gap-2">
                          <KeyRoundIcon className="size-3.5" />
                          <span className="text-xs font-medium">{key.name}</span>
                          <Badge variant="outline">{key.source}</Badge>
                        </div>
                        {key.publicKey ? (
                          <Button
                            size="sm"
                            variant="ghost"
                            onClick={() => void copyPublicKey(key.publicKey as string)}
                          >
                            <CopyIcon /> Copy public key
                          </Button>
                        ) : null}
                      </div>
                      {key.publicKey ? (
                        <code className="block break-all rounded bg-muted px-2 py-1 font-mono text-[10px]">
                          {key.publicKey}
                        </code>
                      ) : (
                        <p className="text-[11px] text-muted-foreground">
                          Public key not available for this file.
                        </p>
                      )}
                      {key.fingerprint ? (
                        <p className="font-mono text-[10px] text-muted-foreground">
                          {key.fingerprint}
                        </p>
                      ) : null}
                    </div>
                  ))}
                </div>
              )}
            </>
          )}
        </CardContent>
      </Card>

      <Dialog
        open={mode !== null}
        onOpenChange={(open) => {
          if (!open) closeDialog()
        }}
      >
        <DialogContent>
          <DialogHeader>
            <DialogTitle>
              {mode === 'generate' ? 'Generate SSH deployment key' : 'Upload SSH private key'}
            </DialogTitle>
            <DialogDescription>
              {mode === 'generate'
                ? 'The provisioner generates a dedicated Ed25519 keypair. The private key never leaves the provisioner key directory.'
                : 'Upload an unencrypted OpenSSH-compatible private key. The provisioner validates it and stores it with mode 0600.'}
            </DialogDescription>
          </DialogHeader>
          <div className="grid gap-3">
            <div className="grid gap-1">
              <Label htmlFor="provisioning-key-name">Key name</Label>
              <Input
                id="provisioning-key-name"
                value={name}
                onChange={(event) => setName(event.target.value)}
                placeholder="rackonte-deploy"
                autoComplete="off"
                spellCheck={false}
              />
              <p className="text-[10px] text-muted-foreground">
                Filename used by the provisioner: 1–64 letters, numbers, dots, underscores or
                hyphens; must not end in <code>.pub</code> or contain <code>..</code>.
              </p>
            </div>
            {mode === 'upload' ? (
              <div className="grid gap-1">
                <Label htmlFor="provisioning-key-file">Private key file</Label>
                <Input
                  id="provisioning-key-file"
                  type="file"
                  accept=".pem,.key,text/plain"
                  onChange={(event) => setFile(event.target.files?.[0] ?? null)}
                />
                <p className="text-[10px] text-muted-foreground">
                  Unencrypted SSH private key, maximum 64 KiB. The file is queued for the isolated
                  provisioner and is never written to the database or audit log.
                </p>
              </div>
            ) : null}
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={closeDialog}>
              Cancel
            </Button>
            <Button
              disabled={
                !keyManagementEnabled ||
                !name.trim() ||
                (mode === 'upload' && !file) ||
                generate.isPending ||
                upload.isPending
              }
              onClick={() => {
                if (mode === 'generate') generate.mutate()
                else if (mode === 'upload') upload.mutate()
              }}
            >
              {mode === 'generate' ? 'Generate key' : 'Upload key'}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  )
}
