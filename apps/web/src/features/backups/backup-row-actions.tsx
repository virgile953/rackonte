import type { BackupDTO } from '@monitoring/protocol'
import { formatBytes, formatDate } from '@monitoring/shared'
import {
  CloudUploadIcon,
  CopyIcon,
  MoreHorizontalIcon,
  RotateCcwIcon,
  Trash2Icon,
} from 'lucide-react'
import { useState } from 'react'
import { toast } from 'sonner'
import { Button } from '@/components/ui/button'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import { cn } from '@/lib/utils'

interface BackupRowActionsProps {
  backup: BackupDTO
  canMutate: boolean
  offsiteEnabled: boolean
  busy: boolean
  onDelete: (backup: BackupDTO) => void
  onRetry: (backup: BackupDTO) => void
  onSync: (backup: BackupDTO) => void
}

async function copyText(value: string, label: string): Promise<void> {
  try {
    await navigator.clipboard.writeText(value)
    toast.success(`${label} copied`)
  } catch {
    toast.error(`Could not copy ${label.toLowerCase()}`)
  }
}

export function BackupRowActions({
  backup,
  canMutate,
  offsiteEnabled,
  busy,
  onDelete,
  onRetry,
  onSync,
}: BackupRowActionsProps) {
  const [confirmDelete, setConfirmDelete] = useState(false)
  const canSync = backup.status === 'verified' && !backup.s3Key && offsiteEnabled
  const canRetry = backup.status === 'failed'

  return (
    <>
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button
            variant="ghost"
            size="icon-sm"
            disabled={busy}
            aria-label={`Actions for backup created ${formatDate(backup.createdAt)}`}
            className={cn(
              'opacity-100 transition-opacity focus-visible:opacity-100 data-[state=open]:opacity-100 md:opacity-0 md:group-hover:opacity-100 md:group-focus-within:opacity-100',
              busy && 'opacity-50',
            )}
          >
            <MoreHorizontalIcon />
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end" className="w-52">
          <DropdownMenuLabel>Backup actions</DropdownMenuLabel>
          <DropdownMenuItem
            disabled={!backup.checksum}
            onSelect={() => void copyText(backup.checksum, 'Checksum')}
          >
            <CopyIcon /> Copy checksum
          </DropdownMenuItem>
          <DropdownMenuItem onSelect={() => void copyText(backup.path, 'Backup path')}>
            <CopyIcon /> Copy path
          </DropdownMenuItem>
          {canMutate ? (
            <>
              <DropdownMenuSeparator />
              {canSync ? (
                <DropdownMenuItem onSelect={() => onSync(backup)}>
                  <CloudUploadIcon /> {backup.s3Error ? 'Retry cloud upload' : 'Sync to cloud'}
                </DropdownMenuItem>
              ) : null}
              {canRetry ? (
                <DropdownMenuItem onSelect={() => onRetry(backup)}>
                  <RotateCcwIcon /> Retry backup
                </DropdownMenuItem>
              ) : null}
              {canSync || canRetry ? <DropdownMenuSeparator /> : null}
              <DropdownMenuItem
                className="text-destructive focus:text-destructive"
                onSelect={() => setConfirmDelete(true)}
              >
                <Trash2Icon /> Delete backup
              </DropdownMenuItem>
            </>
          ) : null}
        </DropdownMenuContent>
      </DropdownMenu>
      <Dialog
        open={confirmDelete}
        onOpenChange={(open) => {
          if (!busy) setConfirmDelete(open)
        }}
      >
        <DialogContent className="max-w-md">
          <DialogHeader>
            <DialogTitle>Delete backup?</DialogTitle>
            <DialogDescription>
              This permanently deletes the backup record and its local SQLite file
              {backup.s3Key ? ' as well as the offsite S3 object' : ''}. This cannot be undone.
            </DialogDescription>
          </DialogHeader>
          <div className="rounded-md border bg-muted/40 p-3 text-xs">
            <div className="font-medium">{formatDate(backup.createdAt)}</div>
            <div className="mt-1 text-muted-foreground">
              {formatBytes(backup.sizeBytes)} · {backup.trigger}
              {backup.s3Key ? ' · offsite copy' : ''}
            </div>
          </div>
          <DialogFooter>
            <Button
              variant="outline"
              size="sm"
              onClick={() => setConfirmDelete(false)}
              disabled={busy}
            >
              Cancel
            </Button>
            <Button
              variant="destructive"
              size="sm"
              disabled={busy}
              onClick={() => {
                setConfirmDelete(false)
                onDelete(backup)
              }}
            >
              <Trash2Icon /> Delete backup
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  )
}
