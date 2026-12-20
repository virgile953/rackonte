import { Database } from 'bun:sqlite'
import { z } from 'zod'

export const request = z
  .object({
    action: z.enum(['install', 'cancel']),
    id: z.string().uuid(),
    target: z.string().regex(/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/),
    digest: z.string().regex(/^[a-f0-9]{64}$/),
    at: z.number().int().nonnegative(),
    confirmed: z.literal(true),
  })
  .strict()
export type Order = z.infer<typeof request> & { actor: string }
export type Stage =
  | 'scheduled'
  | 'preparing'
  | 'backup'
  | 'activating'
  | 'checking'
  | 'recovering'
  | 'completed'
  | 'failed'
  | 'cancelled'
  | 'recovered'
  | 'intervention'
export interface Plan {
  from: string
  target: string
  digest: string
  migration: string
  planId?: string
  releaseId?: string
  channel?: string
  expiresAt?: number
  checks?: string[]
  downloadSize?: number
}
export interface UpdateProgress {
  active: boolean
  stage: Stage | null
  previous: string | null
  target: string | null
  at: number | null
  updatedAt: number | null
  serverTime: number
}
export interface Adapter {
  inspect(actor?: string, expected?: { target?: string; digest?: string }): Plan
  prepare(plan: Plan): void
  stop(): Promise<void>
  backup(id: string): void | Promise<void>
  activate(version: string): void
  start(version: string): Promise<void>
  compatible(version: string): boolean
}
export class Lifecycle {
  private db: Database
  private busy = false
  constructor(
    file: string,
    private adapter: Adapter,
  ) {
    this.db = new Database(file, { create: true })
    this.db.exec(`CREATE TABLE IF NOT EXISTS updates(id TEXT PRIMARY KEY, actor TEXT, previous TEXT,target TEXT,digest TEXT,migration TEXT,at INTEGER,stage TEXT,updated INTEGER);
 CREATE UNIQUE INDEX IF NOT EXISTS singleton ON updates((1)) WHERE stage NOT IN ('completed','failed','recovered','cancelled');
 CREATE TABLE IF NOT EXISTS transitions(id TEXT, target TEXT, stage TEXT, at INTEGER);
 CREATE TRIGGER IF NOT EXISTS stages AFTER UPDATE OF stage ON updates WHEN new.stage IN ('preparing','completed','failed','recovering','recovered','intervention') BEGIN INSERT INTO transitions VALUES(new.id,new.target,new.stage,unixepoch()*1000); END;
 UPDATE updates SET stage='intervention' WHERE stage IN ('preparing','backup','activating','checking','recovering')`)
  }
  close() {
    this.db.close()
  }
  status() {
    const history = this.db
      .query(
        'SELECT id,actor,previous,target,migration,at,stage,updated FROM updates ORDER BY rowid DESC LIMIT 20',
      )
      .all()
    const events = this.db
      .query(
        "SELECT id,target,stage,at FROM updates WHERE stage='scheduled' UNION ALL SELECT * FROM transitions ORDER BY at DESC LIMIT 100",
      )
      .all()
    let plan: Plan | null = null
    if (this.busy) return { events, history, plan, blocker: null }
    let blocker: string | null = null
    try {
      plan = this.adapter.inspect()
    } catch {
      blocker =
        'Check approved release, coordinator policy, signature, installation, free space and active jobs.'
    }
    return { plan, blocker, history, events }
  }
  progress(): UpdateProgress {
    const row = this.db
      .query('SELECT previous,target,at,stage,updated FROM updates ORDER BY rowid DESC LIMIT 1')
      .get() as {
      previous: string
      target: string
      at: number
      stage: Stage
      updated: number
    } | null
    const terminal = ['completed', 'failed', 'recovered', 'cancelled', 'intervention']
    return {
      active: this.busy || (row ? !terminal.includes(row.stage) : false),
      stage: row?.stage ?? null,
      previous: row?.previous ?? null,
      target: row?.target ?? null,
      at: row?.at ?? null,
      updatedAt: row?.updated ?? null,
      serverTime: Date.now(),
    }
  }
  submit(order: Order) {
    const prior = this.db.query('SELECT * FROM updates WHERE id=?').get(order.id) as
      | Order
      | undefined
    if (order.action === 'cancel') {
      if (
        !prior ||
        prior.target !== order.target ||
        this.db
          .query("UPDATE updates SET stage='cancelled',updated=? WHERE id=? AND stage='scheduled'")
          .run(Date.now(), order.id).changes !== 1
      )
        throw Error('Cannot cancel')
      return
    }
    if (prior) {
      if (
        prior.target !== order.target ||
        prior.digest !== order.digest ||
        prior.actor !== order.actor ||
        prior.at !== order.at
      )
        throw Error('Conflict')
      return
    }
    if (this.busy) throw Error('Update in progress')
    const plan = this.adapter.inspect(order.actor, {
      target: order.target,
      digest: order.digest,
    })
    if (
      order.target !== plan.target ||
      order.digest !== plan.digest ||
      order.at < Date.now() - 30000
    )
      throw Error('Stale plan')
    this.db
      .query("INSERT INTO updates VALUES(?,?,?,?,?,?,?,'scheduled',?)")
      .run(
        order.id,
        order.actor,
        plan.from,
        plan.target,
        plan.digest,
        plan.migration,
        order.at,
        Date.now(),
      )
  }
  async tick() {
    if (this.busy) return
    const row = this.db
      .query("SELECT * FROM updates WHERE stage='scheduled' AND at<=?")
      .get(Date.now()) as (Order & { previous: string; migration: string }) | undefined
    if (!row) return
    this.busy = true
    const mark = (stage: Stage) =>
      this.db
        .query('UPDATE updates SET stage=?,updated=? WHERE id=?')
        .run(stage, Date.now(), row.id)
    let stopping = false
    try {
      mark('preparing')
      const plan = this.adapter.inspect(row.actor, {
        target: row.target,
        digest: row.digest,
      })
      if (
        Date.now() > row.at + 900000 ||
        row.previous !== plan.from ||
        row.digest !== plan.digest ||
        row.target !== plan.target ||
        row.migration !== plan.migration
      )
        throw Error('Expired or changed')
      this.adapter.prepare(plan)
      stopping = true
      await this.adapter.stop()
      mark('backup')
      await this.adapter.backup(row.id)
      mark('activating')
      this.adapter.activate(plan.target)
      mark('checking')
      await this.adapter.start(plan.target)
      if (!this.adapter.compatible(plan.target)) throw Error('Migration changed')
      mark('completed')
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      if (!stopping) {
        console.error(
          JSON.stringify({
            msg: 'rackonte.update.failed',
            id: row.id,
            stage: 'preparing',
            error: message,
          }),
        )
        mark('failed')
        return
      }
      try {
        mark('recovering')
        console.error(
          JSON.stringify({ msg: 'rackonte.update.recovering', id: row.id, error: message }),
        )
        await this.adapter.stop()
        if (!this.adapter.compatible(row.previous)) throw Error('Restore review required')
        this.adapter.activate(row.previous)
        await this.adapter.start(row.previous)
        mark('recovered')
      } catch (recoveryError) {
        console.error(
          JSON.stringify({
            msg: 'rackonte.update.intervention',
            id: row.id,
            error: recoveryError instanceof Error ? recoveryError.message : String(recoveryError),
          }),
        )
        mark('intervention')
      }
    } finally {
      this.busy = false
    }
  }
}
