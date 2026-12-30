import type { AppDatabase } from '@monitoring/database'
import { auditEvents } from '@monitoring/database'
import type { AuditEventDTO } from '@monitoring/protocol'
import { desc, eq, sql } from 'drizzle-orm'
import { changesOf } from '../db-utils.ts'

export interface AuditActor {
  type: 'user' | 'agent' | 'system' | 'provisioner'
  id?: string | null
  ip?: string | null
}

export class AuditService {
  constructor(private readonly db: AppDatabase) {}

  log(
    actor: AuditActor,
    action: string,
    target?: { type: string; id?: string | null },
    details?: Record<string, unknown>,
  ): void {
    try {
      this.db
        .insert(auditEvents)
        .values({
          actorType: actor.type,
          actorId: actor.id ?? null,
          action,
          targetType: target?.type ?? null,
          targetId: target?.id ?? null,
          ip: actor.ip ?? null,
          details: details ?? null,
        })
        .run()
    } catch {
      // Auditing must not take down a request; failures are visible through the absent record.
    }
  }

  list(
    limit = 100,
    before?: number,
    action?: string,
    filter?: { since?: number; targetType?: string; targetId?: string },
  ): AuditEventDTO[] {
    const conditions = []
    if (before) conditions.push(sql`${auditEvents.at} < ${before}`)
    if (filter?.since) conditions.push(sql`${auditEvents.at} >= ${filter.since}`)
    if (action) conditions.push(eq(auditEvents.action, action))
    if (filter?.targetType) conditions.push(eq(auditEvents.targetType, filter.targetType))
    if (filter?.targetId) conditions.push(eq(auditEvents.targetId, filter.targetId))
    const rows = this.db
      .select()
      .from(auditEvents)
      .where(conditions.length ? sql.join(conditions, sql` AND `) : undefined)
      .orderBy(desc(auditEvents.at))
      .limit(Math.min(limit, 500))
      .all()
    return rows.map((row) => ({
      id: row.id,
      at: row.at,
      actorType: row.actorType,
      actorId: row.actorId,
      action: row.action,
      targetType: row.targetType,
      targetId: row.targetId,
      ip: row.ip,
      details: row.details,
    }))
  }

  prune(days = 365): number {
    const cutoff = Date.now() - days * 86_400_000
    const deleted = this.db.delete(auditEvents).where(sql`${auditEvents.at} < ${cutoff}`).run()
    return changesOf(deleted)
  }
}
