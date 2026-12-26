import { describe, expect, test } from 'bun:test'
import {
  buildPatch,
  toDraft,
  validateBackupDraft,
} from '../apps/web/src/features/backups/backup-settings-form.ts'
import type { BackupSettingsDTO } from '../packages/protocol/src/index.ts'

const base: BackupSettingsDTO = {
  scheduleHours: 24,
  retentionDays: 14,
  localKeep: 3,
  s3Enabled: false,
  s3Endpoint: null,
  s3Region: null,
  s3Bucket: null,
  s3AccessKeyId: null,
  s3SecretAccessKeyConfigured: false,
  s3Prefix: '',
  s3VirtualHostedStyle: false,
  source: 'environment',
}

describe('backup settings form', () => {
  test('converts nullable DTO values to an editable draft without exposing a secret', () => {
    const draft = toDraft({
      ...base,
      s3Bucket: 'bucket',
      s3SecretAccessKeyConfigured: true,
    })
    expect(draft.s3Bucket).toBe('bucket')
    expect(draft.s3Endpoint).toBe('')
    expect(draft.s3SecretAccessKey).toBe('')
  })

  test('validates numeric ranges, endpoints and required S3 fields', () => {
    const draft = toDraft(base)
    expect(validateBackupDraft(draft, false)).toBeNull()
    expect(validateBackupDraft({ ...draft, scheduleHours: '0' }, false)).toContain('between')
    expect(validateBackupDraft({ ...draft, retentionDays: '1.5' }, false)).toContain('whole')
    expect(validateBackupDraft({ ...draft, localKeep: '366' }, false)).toContain('between')
    expect(validateBackupDraft({ ...draft, s3Endpoint: 'nope' }, false)).toContain('absolute')
    expect(validateBackupDraft({ ...draft, s3Endpoint: 'ftp://example.com' }, false)).toContain(
      'http',
    )
    expect(validateBackupDraft({ ...draft, s3Enabled: true }, false)).toContain('bucket')
    expect(
      validateBackupDraft({ ...draft, s3Enabled: true, s3Bucket: 'b', s3AccessKeyId: 'k' }, false),
    ).toContain('secret')
    expect(
      validateBackupDraft({ ...draft, s3Enabled: true, s3Bucket: 'b', s3AccessKeyId: 'k' }, true),
    ).toBeNull()
  })

  test('builds a patch with trimmed nullable fields and omits a blank secret', () => {
    const draft = {
      ...toDraft(base),
      s3Bucket: '  bucket  ',
      s3SecretAccessKey: '   ',
      s3Prefix: ' backups ',
      scheduleHours: '12',
    }
    const patch = buildPatch(draft)
    expect(patch.s3Bucket).toBe('bucket')
    expect(patch.s3Endpoint).toBeNull()
    expect(patch.s3Prefix).toBe('backups')
    expect(patch.scheduleHours).toBe(12)
    expect('s3SecretAccessKey' in patch).toBe(false)
    const withSecret = buildPatch({ ...draft, s3SecretAccessKey: '  top-secret ' })
    expect(withSecret.s3SecretAccessKey).toBe('top-secret')
  })
})
