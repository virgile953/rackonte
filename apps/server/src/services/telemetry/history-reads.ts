import type { AppDatabase } from '@monitoring/database'
import {
  diskIoSamples,
  filesystemSamples,
  networkInterfaceSamples,
  processSamples,
  processStates,
  telemetrySnapshots,
} from '@monitoring/database'
import { and, asc, desc, eq, gte, lte } from 'drizzle-orm'

export type ProcessHistoryQuery = {
  machineId: string
  pid: number
  startedAt: number
  from: number
  to: number
}

export function latestSnapshotBundle(db: AppDatabase, machineId: string) {
  const snapshot = db
    .select()
    .from(telemetrySnapshots)
    .where(eq(telemetrySnapshots.machineId, machineId))
    .orderBy(desc(telemetrySnapshots.observedAt))
    .limit(1)
    .get()
  if (!snapshot) return null
  return {
    snapshot,
    filesystems: db
      .select()
      .from(filesystemSamples)
      .where(
        and(
          eq(filesystemSamples.machineId, machineId),
          eq(filesystemSamples.snapshotSequence, snapshot.sequence),
          eq(filesystemSamples.observedAt, snapshot.observedAt),
        ),
      )
      .all(),
    disks: db
      .select()
      .from(diskIoSamples)
      .where(
        and(
          eq(diskIoSamples.machineId, machineId),
          eq(diskIoSamples.snapshotSequence, snapshot.sequence),
          eq(diskIoSamples.observedAt, snapshot.observedAt),
        ),
      )
      .all(),
    network: db
      .select()
      .from(networkInterfaceSamples)
      .where(
        and(
          eq(networkInterfaceSamples.machineId, machineId),
          eq(networkInterfaceSamples.snapshotSequence, snapshot.sequence),
          eq(networkInterfaceSamples.observedAt, snapshot.observedAt),
        ),
      )
      .all(),
  }
}

export function latestProcessState(db: AppDatabase, machineId: string) {
  return db.select().from(processStates).where(eq(processStates.machineId, machineId)).get() ?? null
}

export function readProcessHistory(db: AppDatabase, query: ProcessHistoryQuery) {
  return db
    .select()
    .from(processSamples)
    .where(
      and(
        eq(processSamples.machineId, query.machineId),
        eq(processSamples.pid, query.pid),
        eq(processSamples.startedAt, query.startedAt),
        gte(processSamples.observedAt, query.from),
        lte(processSamples.observedAt, query.to),
      ),
    )
    .orderBy(asc(processSamples.observedAt))
    .limit(2000)
    .all()
}
