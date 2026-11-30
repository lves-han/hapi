import { expect, it } from 'bun:test'
import { ATTACHED_JOB_STALE_MS } from '@hapi/protocol'
import { Store } from './index'

it('projects reporting jobs before stale records, with consistent list and live primary clocks', async () => {
    const store = new Store(':memory:')
    try {
        const { id } = await store.sessions.getOrCreateSession('multi', { path: '/tmp' }, null, 'default')
        const jobs = store.sessionJobs
        const now = Date.now()
        for (const [i, key] of ['stale', 'first-live', 'second-live'].entries()) {
            await jobs.upsert(id, key, { label: key, status: 'running' }, [1, now - 5000, now][i])
        }
        const primary = await jobs.getPrimaryRunning(id)
        expect(primary).toMatchObject({ key: 'first-live', heartbeatAt: now - 5000, latestRunningHeartbeatAt: now })
        expect((await jobs.getPrimaryRunningBySessionIds([id])).get(id) ?? null).toEqual(primary)
        expect(await jobs.list(id)).toHaveLength(3)
    } finally { await store.close() }
})

it('clears only matching stale running jobs atomically', async () => {
    const store = new Store(':memory:')
    try {
        const { id } = await store.sessions.getOrCreateSession('clear-stale', { path: '/tmp' }, null, 'default')
        const jobs = store.sessionJobs
        const base = 1_700_000_000_000
        const staleNow = base + ATTACHED_JOB_STALE_MS + 1

        const created = await jobs.upsert(id, 'with-run', { label: 'with-run', status: 'running', runId: 'run-1' }, base)
        expect(created.outcome).toBe('upserted')
        if (created.outcome !== 'upserted') throw new Error('expected upsert')

        // Fresh job cannot be cleared
        expect(await jobs.clearStale(id, 'with-run', {
            startedAt: created.job.startedAt, heartbeatAt: created.job.heartbeatAt, runId: 'run-1'
        }, base + 1000)).toEqual({ outcome: 'changed' })

        // Mismatched startedAt / heartbeatAt / runId cannot be cleared
        expect(await jobs.clearStale(id, 'with-run', {
            startedAt: base + 1, heartbeatAt: base, runId: 'run-1'
        }, staleNow)).toEqual({ outcome: 'changed' })
        expect(await jobs.clearStale(id, 'with-run', {
            startedAt: base, heartbeatAt: base + 1, runId: 'run-1'
        }, staleNow)).toEqual({ outcome: 'changed' })
        expect(await jobs.clearStale(id, 'with-run', {
            startedAt: base, heartbeatAt: base, runId: 'run-other'
        }, staleNow)).toEqual({ outcome: 'changed' })
        expect(await jobs.clearStale(id, 'with-run', {
            startedAt: base, heartbeatAt: base
        }, staleNow)).toEqual({ outcome: 'changed' })

        // Non-running stale job cannot be cleared via clearStale
        await jobs.upsert(id, 'done', { label: 'done', status: 'completed', runId: 'run-2' }, base)
        expect(await jobs.clearStale(id, 'done', {
            startedAt: base, heartbeatAt: base, runId: 'run-2'
        }, staleNow)).toEqual({ outcome: 'changed' })

        // Exact stale match deletes
        expect(await jobs.clearStale(id, 'with-run', {
            startedAt: created.job.startedAt, heartbeatAt: created.job.heartbeatAt, runId: 'run-1'
        }, staleNow)).toEqual({ outcome: 'deleted' })
        expect(await jobs.get(id, 'with-run')).toBeNull()

        // NULL run_id (direct SQL row) also matches when observed.runId is undefined
        await store.sqliteDatabase.prepare(
            `INSERT INTO session_jobs (session_id, job_key, label, status, run_id, heartbeat_at, started_at, updated_at)
             VALUES (?, 'no-run', 'no-run', 'running', NULL, ?, ?, ?)`
        ).run(id, base, base, base)
        expect(await jobs.clearStale(id, 'no-run', {
            startedAt: base, heartbeatAt: base, runId: 'unexpected'
        }, staleNow)).toEqual({ outcome: 'changed' })
        expect(await jobs.clearStale(id, 'no-run', {
            startedAt: base, heartbeatAt: base
        }, staleNow)).toEqual({ outcome: 'deleted' })
        expect(await jobs.get(id, 'no-run')).toBeNull()
    } finally { await store.close() }
})
