import { describe, expect, it } from 'bun:test'
import { SQL } from 'bun'
import { Database as SQLite } from 'bun:sqlite'
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID, createHash } from 'node:crypto'
import { Hono } from 'hono'
import type { Server } from 'socket.io'
import type { StorageUsageResponse } from '@hapi/protocol/apiTypes'
import type { SyncEvent } from '@hapi/protocol/types'
import type { WebAppEnv } from '../web/middleware/auth'
import { createStorageRoutes } from '../web/routes/storage'
import { Store } from './index'
import { postgresQuery } from './database'
import { openStore } from './openStore'
import { RpcRegistry } from '../socket/rpcRegistry'
import { SyncEngine } from '../sync/syncEngine'
import { SessionCache } from '../sync/sessionCache'
import { InputTranslationService } from '../sync/inputTranslation'
import { MessageService } from '../sync/messageService'
import type { EventPublisher } from '../sync/eventPublisher'
import { buildAlreadyImportedCursorIndex } from '../cursor/cursorImportMetadata'
import { businessTables } from './postgresSchema'
import { exportPostgres } from './exportPostgres'
import { readScratchlistAttachmentFile, resolveScratchlistStoragePath, writeScratchlistAttachmentFile } from '../scratchlistAttachments/storage'
import { AGENT_MESSAGE_PAYLOAD_TYPE, ATTACHED_JOB_STALE_MS, parseHubScratchlistAttachmentPath } from '@hapi/protocol'
import releases from './fixtures/releases-sqlite.json'

const testUrl = process.env.HAPI_TEST_DATABASE_URL

async function isolated(run: (url: string, dir: string, sql: SQL) => Promise<void>): Promise<void> {
    const admin = new SQL(testUrl!, { max: 1 })
    const name = `hapi_test_${randomUUID().replaceAll('-', '')}`
    const dir = mkdtempSync(join(tmpdir(), 'hapi-pg-'))
    const target = new URL(testUrl!)
    target.pathname = '/' + name
    let sql: SQL | undefined
    try {
        await admin.unsafe(`CREATE DATABASE ${name}`)
        sql = new SQL(target.href, { max: 2, bigint: true })
        try { await run(target.href, dir, sql) }
        catch (error) {
            const reportsDir = join(dir, 'migrations')
            try {
                for (const name of readdirSync(reportsDir).filter(name => name.endsWith('.json'))) {
                    const report = JSON.parse(readFileSync(join(reportsDir, name), 'utf8'))
                    if (report.phase === 'failed') console.error('Migration test report:', report.error)
                }
            } catch { /* A preflight failure may precede report creation. */ }
            throw error
        }
    } finally {
        await sql?.close()
        await admin.unsafe(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`)
        await admin.close()
        rmSync(dir, { recursive: true, force: true })
    }
}

async function seed(path: string): Promise<string> {
    const store = new Store(path)
    try {
        const session = await store.sessions.getOrCreateSession('seed', { path: '/test', unknown: { unicode: '中文 👋' } }, null, 'default', undefined, undefined, undefined, 'seed-session')
        await store.machines.getOrCreateMachine('seed-machine', { host: 'test' }, { unknown: true }, 'default')
        await store.messages.addMessage(session.id, { role: 'user', text: 'later 中文' }, 'future', 2_000_000_000_000)
        await store.messages.addMessage(session.id, { role: 'user', text: 'large '.repeat(500) }, 'compressed')
        await store.messages.markMessagesIndeterminate(session.id, ['compressed'])
        await store.messages.bumpMessageEpoch(session.id)
        await store.users.addUser('telegram', 'test-user', 'default')
        await store.push.addPushSubscription('default', { endpoint: 'https://example.invalid/push', p256dh: 'public', auth: 'auth' })
        await store.fcm.upsertDevice('default', { token: 'test-token', platform: 'phone', deviceId: 'test-device' })
        await store.scratchlist.create(session.id, 'note 中文')
        await store.usage.recordScan(session.id, 1, 2, [{ sessionId: session.id, sourceKey: 'test', sourceSeq: 1, createdAt: 1, agent: 'codex', model: null, kind: 'delta', inputTokens: 1, outputTokens: 2, cacheReadTokens: 0, cacheCreationTokens: 0, lastInputTokens: null, lastOutputTokens: null, lastCacheReadTokens: null, lastCacheCreationTokens: null }], true)
        const event = await store.workGraph.insertEvent('default', { source_kind: 'session', source_ref: session.id, event_type: 'work_ad', summary: 'test', related_session_id: session.id, principal: { kind: 'human', id: '1' } })
        await store.workGraph.insertLink('default', { from_event_id: event.event.id, to_event_id: event.event.id, relation_type: 'related' })
        await store.turns.open(session.id, 'default', 1, 'agent')
        await store.turns.close(session.id, 2, 'idle')
        await store.sessionJobs.upsert(session.id, 'seed-job', {
            label: 'Seed job 中文',
            status: 'running',
            done: 1,
            total: 2,
            runId: 'run-1',
            wakeOnTerminal: true,
            wakePrompt: 'Wake prompt 中文'
        }, 10)
        await store.sessionRedirects.record('old-seed-session', session.id, 'default', 10)
        await store.passkeys.add({
            id: 'seed-cred',
            namespace: 'default',
            rpId: 'localhost',
            publicKey: new Uint8Array([1, 2, 3, 254, 255]),
            counter: 7,
            transports: ['internal', 'hybrid'],
            tokenFingerprint: 'seed-fingerprint',
            name: 'Seed Passkey 中文',
            createdAt: 10
        })
        await store.passkeys.recordUse('seed-cred', 8, 20)
        // Preserve plaintext and oversized historical content without applying ingest truncation.
        store.sqliteDatabase.run('INSERT INTO messages (id, session_id, content, created_at, seq, invoked_at) VALUES (?, ?, ?, 0, 3, 0)',
            ['historical', session.id, JSON.stringify({ text: '历史'.repeat(40_000) })])
        store.sqliteDatabase.exec('PRAGMA wal_checkpoint(TRUNCATE)')
        return session.id
    } finally { await store.close() }
}

function fileHash(path: string): string { return createHash('sha256').update(readFileSync(path)).digest('hex') }

async function historicFixture(path: string, version: number): Promise<void> {
    const store = new Store(path)
    await store.close()
    const db = new SQLite(path)
    try {
        db.exec('PRAGMA foreign_keys = OFF')
        const indexes = db.query("SELECT name, sql FROM sqlite_master WHERE type = 'index' AND sql IS NOT NULL").all() as { name: string; sql: string }[]
        for (const index of indexes) db.exec(`DROP INDEX ${index.name}`)
        const introducedTables: Record<string, number> = { fcm_devices: 11, session_scratchlist: 12, message_epochs: 13, usage_events: 17, usage_scan_state: 19, events: 23, event_links: 23, session_turns: 28,
            message_content_search: 27, message_content_search_lookup: 27, message_content_search_short: 29, session_jobs: 32, session_redirects: 35, passkey_credentials: 36 }
        for (const [table, introduced] of Object.entries(introducedTables)) if (version < introduced) db.exec(`DROP TABLE ${table}`)
        const introducedColumns: [string, number, string[]][] = [
            ['sessions', 4, ['team_state', 'team_state_updated_at']], ['sessions', 5, ['model']],
            ['sessions', 6, ['effort']], ['sessions', 7, ['model_reasoning_effort']], ['sessions', 10, ['service_tier']],
            ['sessions', 22, ['pinned', 'global_pinned']], ['messages', 8, ['invoked_at']],
            ['sessions', 29, ['last_user_message_at']], ['sessions', 30, ['content_revision', 'read_revision', 'read_state_version', 'manual_unread']],
            ['messages', 30, ['content_revision']],
            ['messages', 9, ['scheduled_at']], ['messages', 25, ['delivery_state']],
            ['fcm_devices', 24, ['push_key']], ['session_scratchlist', 15, ['attachments']],
            ['usage_events', 18, ['last_input_tokens', 'last_output_tokens', 'last_cache_read_tokens', 'last_cache_creation_tokens']],
            ['session_jobs', 33, ['run_id']],
            ['session_jobs', 34, ['wake_on_terminal', 'wake_prompt', 'wake_emitted_run_id']],
            ['usage_scan_state', 36, ['parser_version']]
        ]
        for (const [table, introduced, columns] of introducedColumns) {
            if (version >= introduced || (introducedTables[table] && version < introducedTables[table])) continue
            for (const column of columns) db.exec(`ALTER TABLE ${table} DROP COLUMN ${column}`)
        }
        if (version < 2) {
            db.exec('ALTER TABLE machines RENAME COLUMN runner_state TO daemon_state; ALTER TABLE machines RENAME COLUMN runner_state_version TO daemon_state_version')
        }
        for (const index of indexes) {
            const table = / ON (\w+)/.exec(index.sql)?.[1]
            if (table && introducedTables[table] && version < introducedTables[table]) continue
            if ((index.name === 'idx_messages_future_scheduled_queued' && version < 27) || (index.name === 'idx_messages_immediate_queued' && version < 26) || (index.name === 'idx_messages_scheduled_pending' && version < 9) || (index.name === 'idx_messages_session_position' && version < 8)) continue
            db.exec(index.sql)
        }
        db.exec(`PRAGMA user_version = ${version}`)
        db.exec(`INSERT INTO sessions (id, tag, namespace, created_at, updated_at, seq, metadata) VALUES ('historical-session', 'historical', 'old', 1, 1, 0, '{"unknown":{"unicode":"中文"}}')`)
        db.exec(`INSERT INTO messages (id, session_id, content, created_at, seq, local_id) VALUES ('historical-message', 'historical-session', '{"text":"preserved"}', 1, 1, 'historical-local')`)
        db.exec('PRAGMA wal_checkpoint(TRUNCATE)')
    } finally { db.close() }
}

describe.skipIf(!testUrl)('PostgreSQL storage and automatic migration', () => {
    it('matches SQLite content search for namespaces, queued messages, streaming, and session merges', async () => {
        await isolated(async (url, dir) => {
            const stores = [new Store(':memory:'), await openStore({ dbPath: join(dir, 'hapi.db'), dataDir: dir, databaseUrl: url })]
            try {
                for (const store of stores) {
                    const first = await store.sessions.getOrCreateSession('search-first', { path: '/first' }, null, 'default')
                    const second = await store.sessions.getOrCreateSession('search-second', { path: '/second' }, null, 'default')
                    const other = await store.sessions.getOrCreateSession('search-other', { path: '/other' }, null, 'other')
                    const user = (text: string) => ({ role: 'user', content: { type: 'text', text } })
                    await store.messages.addMessage(first.id, user('中文搜索 and **KV Cache**'))
                    await store.messages.addMessage(other.id, user('中文搜索'))
                    expect((await store.messages.searchContent('搜索', 'default')).map(row => row.sessionId)).toEqual([first.id])
                    expect((await store.messages.searchContent('搜索', 'other')).map(row => row.sessionId)).toEqual([other.id])
                    expect(await store.messages.searchContent('搜索', 'default', 50, [second.id])).toEqual([])
                    expect((await store.messages.searchContent('KV Cache', 'default'))[0]?.sessionId).toBe(first.id)
                    expect(await store.messages.searchContent('搜', 'default')).toEqual([])

                    await store.messages.addMessage(first.id, user('queued secret phrase'), 'queued')
                    expect(await store.messages.searchContent('secret phrase', 'default')).toEqual([])
                    await store.messages.markMessagesInvoked(first.id, ['queued'], 123)
                    expect((await store.messages.searchContent('secret phrase', 'default'))[0]?.sessionId).toBe(first.id)

                    const snapshot = (text: string, live = false) => ({ role: 'agent', content: { type: 'codex', data: {
                        type: 'message', id: 'stream-1', message: text, streamSnapshot: true, ...(live ? { live: true } : {})
                    } } })
                    await store.messages.addMessage(first.id, snapshot('partial stream phrase', true))
                    expect(await store.messages.searchContent('partial stream', 'default')).toEqual([])
                    const terminal = await store.messages.addMessage(first.id, snapshot('final stream phrase'))
                    expect((await store.messages.searchContent('final stream', 'default'))[0]?.messageId).toBe(terminal.id)
                    const replacement = await store.messages.addMessage(first.id, snapshot('replacement stream phrase'))
                    expect(await store.messages.searchContent('final stream', 'default')).toEqual([])
                    const matches = await store.messages.searchContentInSession('phrase', 'default', first.id)
                    expect(matches.total).toBe(2)
                    expect(matches.matches.map(row => row.messageId)).toContain(replacement.id)

                    await store.messages.mergeSessionMessages(first.id, second.id)
                    expect((await store.messages.searchContent('secret phrase', 'default'))[0]?.sessionId).toBe(second.id)
                    await store.sessions.deleteSession(second.id, 'default')
                    expect(await store.messages.searchContent('secret phrase', 'default')).toEqual([])
                }
            } finally {
                for (const store of stores) await store.close()
            }
        })
    }, 30_000)

    it('matches SQLite search coverage for truncated text and injected Claude replies', async () => {
        await isolated(async (url, dir) => {
            const stores = [new Store(':memory:'), await openStore({ dbPath: join(dir, 'hapi.db'), dataDir: dir, databaseUrl: url })]
            try {
                for (const store of stores) {
                    const session = await store.sessions.getOrCreateSession('search-coverage', { path: '/coverage' }, null, 'default')
                    await store.messages.addMessage(session.id, { role: 'user', content: { type: 'text', text:
                        `${'head '.repeat(700)}middle-only-qzx ${'tail '.repeat(700)}`
                    } })
                    expect((await store.messages.searchContent('qzx', 'default'))[0]?.truncated).toBe(false)
                    expect(await store.messages.searchContent('qz', 'default')).toEqual([])
                    expect((await store.messages.searchContentInSession('qz', 'default', session.id)).hasPotentiallyIncompleteResults).toBe(true)
                    await store.messages.addMessage(session.id, { role: 'agent', content: { type: 'output', data: {
                        type: 'user', uuid: 'injected-turn', message: { content: '<system-reminder>...</system-reminder>' }
                    } } })
                    await store.messages.addMessage(session.id, { role: 'agent', content: { type: 'output', data: {
                        type: 'assistant', parentUuid: 'injected-turn', message: { content: [{ type: 'text', text: 'No response requested.' }] }
                    } } })
                    expect((await store.messages.searchContentInSession('No response requested', 'default', session.id)).total).toBe(0)
                }
            } finally {
                for (const store of stores) await store.close()
            }
        })
    }, 30_000)

    it('rolls back PostgreSQL index cleanup when deleting a session fails', async () => {
        await isolated(async (url, dir, sql) => {
            const store = await openStore({ dbPath: join(dir, 'hapi.db'), dataDir: dir, databaseUrl: url })
            try {
                const session = await store.sessions.getOrCreateSession('search-rollback', { path: '/rollback' }, null, 'default')
                const message = await store.messages.addMessage(session.id, { role: 'user', content: { type: 'text', text: 'rollback phrase' } })
                await sql.unsafe(`CREATE FUNCTION fail_delete() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'forced delete failure'; END $$`)
                await sql.unsafe('CREATE TRIGGER fail_delete BEFORE DELETE ON sessions FOR EACH ROW EXECUTE FUNCTION fail_delete()')
                await expect(store.sessions.deleteSession(session.id, 'default')).rejects.toThrow('forced delete failure')
                expect(await store.sessions.getSession(session.id)).not.toBeNull()
                expect((await store.messages.searchContent('rollback phrase', 'default'))[0]?.messageId).toBe(message.id)
            } finally { await store.close() }
        })
    }, 30_000)

    it.each(Array.from({ length: 37 }, (_, i) => i))('upgrades and imports historical schema %i without changing its source', async version => {
        await isolated(async (url, dir) => {
            const dbPath = join(dir, 'hapi.db')
            await historicFixture(dbPath, version)
            const before = fileHash(dbPath)
            const store = await openStore({ dbPath, dataDir: dir, databaseUrl: url })
            try {
                expect((await store.sessions.getSession('historical-session'))?.metadata).toEqual({ unknown: { unicode: '中文' } })
                expect((await store.messages.getAllMessages('historical-session'))[0]).toMatchObject({ id: 'historical-message', content: { text: 'preserved' }, invokedAt: version < 8 ? 1 : null })
                expect(fileHash(dbPath)).toBe(before)
            } finally { await store.close() }
        })
    }, 30_000)

    it('imports all business tables losslessly, restores identity, and preserves new writes on restart', async () => {
        await isolated(async (url, dir, sql) => {
            const dbPath = join(dir, 'hapi.db')
            const id = await seed(dbPath)
            const before = fileHash(dbPath)
            const expectedStore = new Store(dbPath)
            const expected = await expectedStore.messages.getAllMessages(id)
            await expectedStore.close()
            let store = await openStore({ dbPath, dataDir: dir, databaseUrl: url })
            expect(await store.messages.getAllMessages(id)).toEqual(expected)
            expect(await store.messages.getMessageEpoch(id)).toBe(1)
            expect((await store.sessions.getSession(id))?.metadata).toMatchObject({ unknown: { unicode: '中文 👋' } })
            expect((await store.sessionJobs.get(id, 'seed-job'))).toMatchObject({
                key: 'seed-job',
                label: 'Seed job 中文',
                runId: 'run-1',
                wakeOnTerminal: true,
                wakePrompt: 'Wake prompt 中文'
            })
            expect(await store.sessionRedirects.resolve('old-seed-session', 'default')).toBe(id)
            const importedCred = await store.passkeys.get('seed-cred')
            expect(importedCred).toMatchObject({
                rpId: 'localhost',
                counter: 8,
                transports: ['internal', 'hybrid'],
                name: 'Seed Passkey 中文',
                lastUsedAt: 20
            })
            expect(Array.from(importedCred!.publicKey)).toEqual([1, 2, 3, 254, 255])
            const [meta] = await sql`SELECT * FROM hapi_store_metadata`
            expect(Object.keys(JSON.parse(meta.summaries))).toEqual([...businessTables])
            for (const table of businessTables) {
                const [row] = await sql.unsafe(`SELECT COUNT(*) AS n FROM ${table}`)
                expect(Number(row.n)).toBeGreaterThan(0)
            }
            const user = await store.users.addUser('telegram', 'new-user', 'default')
            expect(user.id).toBeGreaterThan(1)
            const added = await store.messages.addMessage(id, { text: 'after cutover' }, 'new-local')
            await store.close()
            store = await openStore({ dbPath, dataDir: dir, databaseUrl: url })
            expect((await store.messages.getAllMessages(id)).at(-1)?.id).toBe(added.id)
            expect(await store.messages.countMessages(id)).toBe(expected.length + 1)
            expect(fileHash(dbPath)).toBe(before)
            const exportedPath = join(dir, 'rollback.sqlite')
            await exportPostgres(url, exportedPath)
            const exported = new Store(exportedPath)
            expect(await exported.messages.getAllMessages(id)).toEqual(await store.messages.getAllMessages(id))
            expect(Array.from((await exported.passkeys.get('seed-cred'))!.publicKey)).toEqual([1, 2, 3, 254, 255])
            expect(await exported.sessionRedirects.resolve('old-seed-session', 'default')).toBe(id)
            expect((await exported.sessionJobs.get(id, 'seed-job'))?.label).toBe('Seed job 中文')
            await exported.close()
            await expect(exportPostgres(url, exportedPath)).rejects.toThrow('already exists')
            await store.close()
        })
    }, 30_000)

    it('preserves punctuation, case and Unicode text keys through migration and reverse export', async () => {
        await isolated(async (url, dir, sql) => {
            const dbPath = join(dir, 'hapi.db')
            const id = await seed(dbPath)
            const source = new Store(dbPath)
            const keys = ['key-1', 'key1', 'key_1', 'key:1', 'A', 'a', 'é', '中']
            const insert = source.sqliteDatabase.prepare(`
                INSERT INTO usage_events (session_id, source_key, source_seq, created_at, agent, kind)
                VALUES (?, ?, ?, ?, 'codex', 'delta')
            `)
            for (const [index, key] of keys.entries()) insert.run(id, key, index, index)
            insert.finalize()
            const expected = source.sqliteDatabase.query('SELECT * FROM usage_events ORDER BY session_id, source_key').all()
            await source.close()
            const before = fileHash(dbPath)
            const store = await openStore({ dbPath, dataDir: dir, databaseUrl: url })
            try {
                const [count] = await sql`SELECT COUNT(*) AS n FROM usage_events`
                expect(Number(count.n)).toBe(expected.length)
                const output = join(dir, 'rollback.sqlite')
                await exportPostgres(url, output)
                const exported = new Store(output)
                try {
                    expect(exported.sqliteDatabase.query('SELECT * FROM usage_events ORDER BY session_id, source_key').all()).toEqual(expected)
                } finally { await exported.close() }
                expect(fileHash(dbPath)).toBe(before)
            } finally { await store.close() }
        })
    }, 30_000)

    it('upgrades an existing PostgreSQL 26 database atomically and backfills searchable messages', async () => {
        await isolated(async (url, dir, sql) => {
            const dbPath = join(dir, 'missing.sqlite')
            let store = await openStore({ dbPath, dataDir: dir, databaseUrl: url })
            const session = await store.sessions.getOrCreateSession('upgrade', { path: '/upgrade' }, null, 'default')
            await store.messages.addMessage(session.id, { role: 'user', content: { type: 'text', text: 'historical searchable 中文' } })
            await store.close()
            await sql.unsafe('DROP TABLE passkey_credentials; DROP TABLE session_redirects; DROP TABLE session_jobs; DROP TABLE hapi_message_content_search; DROP TABLE session_turns; DROP INDEX idx_messages_future_scheduled_queued')
            await sql.unsafe('ALTER TABLE usage_scan_state DROP COLUMN parser_version')
            await sql.unsafe('ALTER TABLE sessions DROP COLUMN last_user_message_at, DROP COLUMN content_revision, DROP COLUMN read_revision, DROP COLUMN read_state_version, DROP COLUMN manual_unread')
            await sql.unsafe('ALTER TABLE messages DROP COLUMN content_revision')
            await sql`UPDATE hapi_store_metadata SET schema_version = 26 WHERE id = 1`

            await expect(openStore({ dbPath, dataDir: dir, databaseUrl: url, checkpoint: phase => {
                if (phase === 'upgrade-before-commit') throw new Error('injected upgrade failure')
            } })).rejects.toThrow()
            const [prior] = await sql`SELECT schema_version, to_regclass('public.session_turns') AS turns, to_regclass('public.session_jobs') AS jobs FROM hapi_store_metadata WHERE id = 1`
            expect(Number(prior.schema_version)).toBe(26)
            expect(prior.turns).toBeNull()
            expect(prior.jobs).toBeNull()

            store = await openStore({ dbPath, dataDir: dir, databaseUrl: url })
            try {
                expect((await store.messages.searchContent('searchable 中文', 'default'))[0]?.sessionId).toBe(session.id)
                expect((await store.sessions.getSession(session.id))?.lastUserMessageAt).toBeDefined()
                await store.turns.open(session.id, 'default', 10, 'agent')
                await store.turns.close(session.id, 20, 'idle')
                expect(await store.turns.list('default', 0, 30)).toHaveLength(1)
                await store.sessionJobs.upsert(session.id, 'upgraded-job', { label: 'Upgraded', status: 'running' })
                expect((await store.sessionJobs.get(session.id, 'upgraded-job'))?.label).toBe('Upgraded')
            } finally { await store.close() }
            const [upgraded] = await sql`SELECT schema_version FROM hapi_store_metadata WHERE id = 1`
            expect(Number(upgraded.schema_version)).toBe(36)
        })
    }, 30_000)

    it('upgrades an existing PostgreSQL 31 database atomically to schema 36 and resets usage scan state', async () => {
        await isolated(async (url, dir, sql) => {
            const dbPath = join(dir, 'missing.sqlite')
            let store = await openStore({ dbPath, dataDir: dir, databaseUrl: url })
            const session = await store.sessions.getOrCreateSession('upgrade-v31', { path: '/upgrade-v31' }, null, 'default')
            await store.usage.recordScan(session.id, 1, 5, [], true)
            await store.close()

            await sql.unsafe('DROP TABLE passkey_credentials; DROP TABLE session_redirects; DROP TABLE session_jobs')
            await sql.unsafe('ALTER TABLE usage_scan_state DROP COLUMN parser_version')
            await sql`UPDATE hapi_store_metadata SET schema_version = 31 WHERE id = 1`

            await expect(openStore({ dbPath, dataDir: dir, databaseUrl: url, checkpoint: phase => {
                if (phase === 'upgrade-before-commit') throw new Error('injected v31 upgrade failure')
            } })).rejects.toThrow()
            const [prior] = await sql`SELECT schema_version, to_regclass('public.passkey_credentials') AS passkeys FROM hapi_store_metadata WHERE id = 1`
            expect(Number(prior.schema_version)).toBe(31)
            expect(prior.passkeys).toBeNull()

            store = await openStore({ dbPath, dataDir: dir, databaseUrl: url })
            try {
                expect(await store.usage.getScanStates([session.id])).toEqual(new Map())
                await store.usage.recordScan(session.id, 1, 6, [], true)
                expect(await store.usage.getScanStates([session.id])).toEqual(new Map([[session.id, { messageEpoch: 1, lastSeq: 6 }]]))
                await store.sessionRedirects.record('legacy-id', session.id, 'default')
                expect(await store.sessionRedirects.resolve('legacy-id', 'default')).toBe(session.id)
                await store.passkeys.add({
                    id: 'v31-cred',
                    namespace: 'default',
                    rpId: 'localhost',
                    publicKey: new Uint8Array([9, 8, 7]),
                    counter: 1,
                    transports: ['usb'],
                    tokenFingerprint: 'fp',
                    name: 'YubiKey',
                    createdAt: 100
                })
                expect(Array.from((await store.passkeys.get('v31-cred'))!.publicKey)).toEqual([9, 8, 7])
            } finally { await store.close() }
            const [upgraded] = await sql`SELECT schema_version FROM hapi_store_metadata WHERE id = 1`
            expect(Number(upgraded.schema_version)).toBe(36)
        })
    }, 30_000)

    for (const backend of ['sqlite', 'postgres'] as const) {
        it(`${backend}: reports the active database storage through the owner API`, async () => {
            await isolated(async (url, dir, sql) => {
                const dbPath = join(dir, 'hapi.db')
                const store = await openStore({ dbPath, dataDir: dir, databaseUrl: backend === 'postgres' ? url : undefined })
                try {
                    const app = new Hono<WebAppEnv>()
                    app.use('*', async (c, next) => { c.set('namespace', 'default'); await next() })
                    app.route('/api', createStorageRoutes(dbPath, store))
                    const response = await app.request('/api/storage')
                    expect(response.status).toBe(200)
                    expect(response.headers.get('cache-control')).toBe('no-store')
                    const usage = await response.json() as StorageUsageResponse
                    expect(usage.backend).toBe(backend)
                    expect(usage.totalBytes).toBeGreaterThan(0)
                    const legacy = await app.request('/api/storage/sqlite')
                    if (usage.backend === 'postgres') {
                        const [expected] = await sql`SELECT pg_database_size(current_database()) AS bytes`
                        expect(usage).toEqual({ backend: 'postgres', databaseName: new URL(url).pathname.slice(1), totalBytes: Number(expected.bytes) })
                        expect(legacy.status).toBe(409)
                    } else {
                        expect(usage.path).toBe(dbPath)
                        expect(usage.totalBytes).toBe(usage.databaseBytes + usage.walBytes + usage.shmBytes)
                        expect(legacy.status).toBe(200)
                        const { backend: _, ...expected } = usage
                        expect(await legacy.json()).toEqual(expected)
                    }
                } finally { await store.close() }
            })
        }, 30_000)

        it(`${backend}: cancels queued messages and advances the history epoch exactly once per deletion`, async () => {
            await isolated(async (url, dir) => {
                const store = await openStore({ dbPath: join(dir, 'hapi.db'), dataDir: dir, databaseUrl: backend === 'postgres' ? url : undefined })
                try {
                    const session = await store.sessions.getOrCreateSession('cancel', {}, null, 'default')
                    let epoch = 0
                    expect(await store.messages.getMessageEpoch(session.id)).toBe(epoch)
                    for (const operation of ['cancelQueuedMessage', 'deleteQueuedMessageById'] as const) {
                        for (const byLocalId of [false, true]) {
                            const localId = `${operation}-${byLocalId}`
                            const message = await store.messages.addMessage(session.id, { text: 'queued' }, localId, byLocalId ? 2_000_000_000_000 : undefined)
                            const messageId = byLocalId ? localId : message.id
                            expect(await store.messages[operation](session.id, messageId)).toEqual(
                                operation === 'cancelQueuedMessage' ? { status: 'cancelled', localId } : true
                            )
                            expect(await store.messages.countMessages(session.id)).toBe(0)
                            expect(await store.messages.getMessageEpoch(session.id)).toBe(++epoch)
                            expect(await store.messages[operation](session.id, messageId)).toEqual(
                                operation === 'cancelQueuedMessage' ? { status: 'cancelled', localId: null } : false
                            )
                            expect(await store.messages.getMessageEpoch(session.id)).toBe(epoch)
                        }
                    }
                    const invoked = await store.messages.addMessage(session.id, { text: 'consumed' })
                    expect(await store.messages.deleteQueuedMessageById(session.id, invoked.id)).toBe(false)
                    expect(await store.messages.cancelQueuedMessage(session.id, invoked.id)).toEqual({ status: 'invoked', message: invoked })
                    expect(await store.messages.getAllMessages(session.id)).toEqual([invoked])
                    expect(await store.messages.getMessageEpoch(session.id)).toBe(epoch)
                } finally { await store.close() }
            })
        }, 30_000)

        it(`${backend}: preserves scheduled delivery and auxiliary store behavior`, async () => {
            await isolated(async (url, dir) => {
                const store = await openStore({ dbPath: join(dir, 'hapi.db'), dataDir: dir, databaseUrl: backend === 'postgres' ? url : undefined })
                try {
                    const a = await store.sessions.getOrCreateSession('a', {}, null, 'default')
                    const b = await store.sessions.getOrCreateSession('b', {}, null, 'default')
                    await store.messages.addMessage(a.id, {}, 'future', 2_000)
                    await store.messages.addMessage(a.id, {}, 'unknown', 1_500)
                    await store.messages.markMessagesIndeterminate(a.id, ['unknown'])
                    await store.messages.addMessage(a.id, {}, 'consumed', 1_400)
                    await store.messages.markMessagesInvoked(a.id, ['consumed'], 0)
                    expect(await store.messages.countFutureScheduledBySessionIds([a.id, b.id], 1_000)).toEqual(new Map([[a.id, 1]]))
                    expect(await store.messages.minFutureScheduledAtBySessionIds([a.id], 1_000)).toEqual(new Map([[a.id, 2_000]]))
                    await store.scratchlist.create(a.id, 'source collision', { entryId: 'same' })
                    await store.scratchlist.create(a.id, 'move', { entryId: 'move' })
                    await store.scratchlist.create(b.id, 'target wins', { entryId: 'same' })
                    expect(await store.scratchlist.transfer(a.id, b.id)).toEqual({ moved: 1, collided: 1 })
                    expect((await store.scratchlist.get(b.id, 'same'))?.text).toBe('target wins')
                    expect(await store.scratchlist.count(a.id)).toBe(0)
                    const usage = { sessionId: a.id, sourceKey: 'test', sourceSeq: 1, createdAt: 1, agent: 'codex', model: null, kind: 'delta' as const, inputTokens: 1, outputTokens: 2, cacheReadTokens: 0, cacheCreationTokens: 0, lastInputTokens: null, lastOutputTokens: null, lastCacheReadTokens: null, lastCacheCreationTokens: null }
                    await store.usage.recordScan(a.id, 1, 1, [usage], true)
                    await store.usage.recordScan(a.id, 1, 2, [], false)
                    expect(await store.usage.getScanStates([a.id])).toEqual(new Map([[a.id, { messageEpoch: 1, lastSeq: 2 }]]))
                    await store.usage.transferSession(a.id, b.id)
                    expect((await store.usage.getEvents([b.id]))[0]).toEqual({ ...usage, sessionId: b.id })
                    const input = { source_kind: 'session' as const, source_ref: b.id, event_type: 'work_ad' as const, related_session_id: b.id, summary: 'event', principal: { kind: 'human' as const, id: '1' }, idempotency_key: 'once' }
                    const first = await store.workGraph.insertEvent('default', input)
                    expect((await store.workGraph.insertEvent('default', input)).inserted).toBe(false)
                    expect((await store.workGraph.listWorkAdsByRelatedSession('default', b.id))[0].id).toBe(first.event.id)
                    await store.fcm.upsertDevice('default', { token: 'token', platform: 'phone', deviceId: 'device' })
                    expect((await store.fcm.getDevicesByNamespace('default'))[0].token).toBe('token')
                    await store.push.addPushSubscription('default', { endpoint: 'https://example.invalid', p256dh: 'key', auth: 'auth' })
                    expect((await store.push.getPushSubscriptionsByNamespace('default'))[0].endpoint).toBe('https://example.invalid')
                    expect(await store.sessionJobs.upsert('missing-session', 'job-1', { label: 'Missing', status: 'running' })).toEqual({ outcome: 'session-not-found' })
                    const createdJob = await store.sessionJobs.upsert(a.id, 'job-1', {
                        label: 'Build',
                        status: 'running',
                        done: 0,
                        total: 2,
                        runId: 'run-a',
                        wakeOnTerminal: true,
                        wakePrompt: 'Wake me'
                    }, 100)
                    expect(createdJob.outcome).toBe('upserted')
                    expect((await store.sessionJobs.patch(a.id, 'job-1', { expectedRunId: 'wrong', done: 1 }, 110)).outcome).toBe('run-mismatch')
                    expect((await store.sessionJobs.patch(a.id, 'job-1', { expectedRunId: 'run-a', status: 'completed', done: 2 }, 120)).outcome).toBe('patched')
                    const claimed = await store.sessionJobs.claimTerminalWake(a.id, 'job-1')
                    expect(claimed?.wakeEmittedRunId).toBe('pending:run-a')
                    expect(await store.sessionJobs.claimTerminalWake(a.id, 'job-1')).toBeNull()
                    expect(await store.sessionJobs.markTerminalWakeDelivered(a.id, 'job-1', 'run-a')).toBe(true)
                    expect(await store.sessionJobs.listPendingTerminalWakes()).toEqual([])
                    await store.sessionRedirects.record('r1', 'r2', 'default', 1)
                    await store.sessionRedirects.record('r2', b.id, 'default', 2)
                    expect(await store.sessionRedirects.resolve('r1', 'default')).toBe(b.id)
                    await store.passkeys.add({
                        id: 'pk-1',
                        namespace: 'default',
                        rpId: 'localhost',
                        publicKey: new Uint8Array([0, 128, 255]),
                        counter: 0,
                        transports: ['internal'],
                        tokenFingerprint: 'fp-1',
                        name: 'Device',
                        createdAt: 50
                    })
                    await store.passkeys.recordUse('pk-1', 3, 60)
                    expect((await store.passkeys.listByNamespace('default'))[0]).toMatchObject({ counter: 3, lastUsedAt: 60 })
                    expect(await store.passkeys.remove('pk-1', 'other')).toBe(false)
                    expect(await store.passkeys.remove('pk-1', 'default')).toBe(true)
                } finally { await store.close() }
            })
        }, 30_000)

        it(`${backend}: serializes concurrent writes, preserves idempotency, versions and rollback`, async () => {
            await isolated(async (url, dir) => {
                const store = await openStore({ dbPath: join(dir, 'hapi.db'), dataDir: dir, databaseUrl: backend === 'postgres' ? url : undefined })
                try {
                    const sessions = await Promise.all(Array.from({ length: 8 }, async () => (await store.sessions.getOrCreateSession('same-tag', {}, null, 'default'))))
                    expect(new Set(sessions.map(session => session.id)).size).toBe(1)
                    const id = sessions[0].id
                    const rows = await Promise.all(Array.from({ length: 24 }, async (_, i) => (await store.messages.addMessage(id, { i }, `local-${i}`))))
                    expect(rows.map(row => row.seq)).toEqual(Array.from({ length: 24 }, (_, i) => i + 1))
                    const repeated = await Promise.all(Array.from({ length: 8 }, async () => (await store.messages.addMessage(id, {}, 'same-local'))))
                    expect(new Set(repeated.map(row => row.id)).size).toBe(1)
                    const results = await Promise.all([(await store.sessions.updateSessionMetadata(id, { writer: 1 }, 1, 'default')), (await store.sessions.updateSessionMetadata(id, { writer: 2 }, 1, 'default'))])
                    expect(results.map(result => result.result).sort()).toEqual(['success', 'version-mismatch'])
                    await expect(store.recordMessagesConsumed(id, ['local-0'], 5_000, 'other')).rejects.toThrow()
                    expect(await store.messages.getLocalMessageStates(id, ['local-0'])).toEqual([{ localId: 'local-0', invokedAt: null }])
                    expect(await store.sessions.getSessionByNamespace(id, 'other')).toBeNull()
                    await expect(store.messages.addMessage('missing', {})).rejects.toThrow()
                    expect(await store.messages.countMessages(id)).toBe(25)
                } finally { await store.close() }
            })
        }, 30_000)
    }

    for (const phase of ['snapshot', 'normalized', 'tables', 'import:messages', 'indexes', 'verified', 'before-commit', 'committed', 'ready']) {
        it(`recovers after failure at ${phase}`, async () => {
            await isolated(async (url, dir, sql) => {
                const dbPath = join(dir, 'hapi.db')
                const id = await seed(dbPath)
                const before = fileHash(dbPath)
                await expect(openStore({ dbPath, dataDir: dir, databaseUrl: url, checkpoint: name => { if (name === phase) throw new Error('injected failure') } })).rejects.toThrow('PostgreSQL initialization failed')
                if (!['committed', 'ready'].includes(phase)) {
                    expect((await sql`SELECT tablename FROM pg_tables WHERE schemaname = 'public'`)).toHaveLength(0)
                }
                const store = await openStore({ dbPath, dataDir: dir, databaseUrl: url })
                expect(await store.messages.countMessages(id)).toBe(3)
                expect(fileHash(dbPath)).toBe(before)
                await store.close()
            })
        }, 30_000)
    }

    for (const release of releases) {
        it(`imports the actual ${release.release} release schema ${release.schemaVersion}`, async () => {
            await isolated(async (url, dir) => {
                const dbPath = join(dir, 'hapi.db')
                const source = new SQLite(dbPath)
                source.exec(release.ddl.join(';\n') + `; PRAGMA user_version = ${release.schemaVersion}`)
                source.exec(`INSERT INTO sessions (id, tag, namespace, created_at, updated_at, seq, metadata) VALUES ('release-session', 'release', 'default', 1, 1, 0, '{"unknown":"中文"}'); INSERT INTO messages (id, session_id, content, created_at, seq, local_id, scheduled_at) VALUES ('release-message', 'release-session', '{"text":"hello"}', 1, 1, 'release-local', 2000000000000)`)
                source.close()
                const store = await openStore({ dbPath, dataDir: dir, databaseUrl: url })
                expect((await store.messages.getAllMessages('release-session'))[0]).toMatchObject({ id: 'release-message', localId: 'release-local', invokedAt: null, scheduledAt: 2_000_000_000_000 })
                expect(await store.messages.countFutureScheduledBySessionIds(['release-session'], 1)).toEqual(new Map([['release-session', 1]]))
                await store.close()
            })
        }, 30_000)
    }

    it('rejects conflicting targets, changed sources, corrupt content and newer schemas', async () => {
        await isolated(async (url, dir, sql) => {
            const dbPath = join(dir, 'hapi.db')
            const id = await seed(dbPath)
            await sql`CREATE TABLE unrelated (id integer)`
            await expect(openStore({ dbPath, dataDir: dir, databaseUrl: url })).rejects.toThrow()
            await sql`DROP TABLE unrelated`
            const source = new SQLite(dbPath)
            source.exec('PRAGMA user_version = 37')
            await expect(openStore({ dbPath, dataDir: dir, databaseUrl: url })).rejects.toThrow()
            source.exec('PRAGMA user_version = 36')
            source.prepare('UPDATE messages SET content = ? WHERE id = ?').run('corrupt JSON', 'historical')
            await expect(openStore({ dbPath, dataDir: dir, databaseUrl: url })).rejects.toThrow()
            source.prepare('UPDATE messages SET content = ? WHERE id = ?').run('{}', 'historical')
            source.close()
            const store = await openStore({ dbPath, dataDir: dir, databaseUrl: url })
            await store.close()
            const changed = new Store(dbPath)
            await changed.messages.addMessage(id, { text: 'old writer' })
            await changed.close()
            await expect(openStore({ dbPath, dataDir: dir, databaseUrl: url })).rejects.toThrow()
            const reports = readdirSync(join(dir, 'migrations')).filter(name => name.endsWith('.json')).map(name => JSON.parse(readFileSync(join(dir, 'migrations', name), 'utf8')))
            expect(reports.some(report => String(report.error).includes('source changed'))).toBe(true)
        })
    }, 30_000)

    it('captures committed WAL rows and rejects a source writer during import', async () => {
        await isolated(async (url, dir) => {
            const dbPath = join(dir, 'hapi.db')
            const id = await seed(dbPath)
            const writer = new Store(dbPath)
            writer.sqliteDatabase.exec('PRAGMA wal_autocheckpoint = 0')
            const walMessage = await writer.messages.addMessage(id, { text: 'committed in WAL' }, 'wal-local')
            await expect(openStore({ dbPath, dataDir: dir, databaseUrl: url, checkpoint: async phase => {
                if (phase === 'snapshot') await writer.messages.addMessage(id, { text: 'late writer' }, 'late-local')
            } })).rejects.toThrow()
            await writer.close()
            const store = await openStore({ dbPath, dataDir: dir, databaseUrl: url })
            expect((await store.messages.getAllMessages(id)).map(message => message.id)).toContain(walMessage.id)
            expect(await store.messages.countMessages(id)).toBe(5)
            await store.close()
        })
    }, 30_000)

    it('refuses a concurrent deployment lock, invalid URLs and insufficient application permissions', async () => {
        await isolated(async (url, dir, sql) => {
            const dbPath = join(dir, 'hapi.db')
            const holder = await sql.reserve()
            await holder`SELECT pg_advisory_lock(48415049)`
            try { await expect(openStore({ dbPath, dataDir: dir, databaseUrl: url })).rejects.toThrow() }
            finally { await holder`SELECT pg_advisory_unlock(48415049)`; holder.release() }
            await expect(openStore({ dbPath, dataDir: dir, databaseUrl: 'sqlite://wrong' })).rejects.toThrow()
            await expect(openStore({ dbPath, dataDir: dir, explicitDbPath: true })).rejects.toThrow('DB_PATH does not exist')
            const role = `hapi_low_${randomUUID().replaceAll('-', '')}`
            const admin = new SQL(testUrl!, { max: 1 })
            await admin.unsafe(`CREATE ROLE ${role} LOGIN PASSWORD 'isolated-test-only' NOSUPERUSER NOCREATEDB NOCREATEROLE`)
            try {
                const restricted = new URL(url)
                restricted.username = role
                restricted.password = 'isolated-test-only'
                await expect(openStore({ dbPath, dataDir: dir, databaseUrl: restricted.href })).rejects.toThrow()
                expect(await sql`SELECT tablename FROM pg_tables WHERE schemaname = 'public'`).toHaveLength(0)
            } finally {
                await admin.unsafe(`DROP ROLE ${role}`)
                await admin.close()
            }
        })
    }, 30_000)

    it('validates retained attachment files before importing their references', async () => {
        await isolated(async (url, dir, sql) => {
            const dbPath = join(dir, 'hapi.db')
            const id = await seed(dbPath)
            const source = new Store(dbPath)
            const attachment = await writeScratchlistAttachmentFile(dir, 'default', id, 'sample.txt', 'text/plain', Buffer.from('retained'))
            const [entry] = await source.scratchlist.list(id)
            await source.scratchlist.update(id, entry.entryId, { attachments: [attachment] })
            await source.close()
            rmSync(resolveScratchlistStoragePath(dir, parseHubScratchlistAttachmentPath(attachment.path)!))
            await expect(openStore({ dbPath, dataDir: dir, databaseUrl: url })).rejects.toThrow()
            expect(await sql`SELECT tablename FROM pg_tables WHERE schemaname = 'public'`).toHaveLength(0)
            await writeScratchlistAttachmentFile(dir, 'default', id, 'sample.txt', 'text/plain', Buffer.from('retained'), attachment.id)
            const store = await openStore({ dbPath, dataDir: dir, databaseUrl: url })
            expect((await store.scratchlist.list(id))[0].attachments).toEqual([attachment])
            expect((await readScratchlistAttachmentFile(dir, attachment.path))?.buffer.toString()).toBe('retained')
            await store.close()
        })
    }, 30_000)

    it('supports session-alive and null-safe session column updates on both SQLite and PostgreSQL', async () => {
        expect(postgresQuery(
            "SELECT 'IS NOT @ignored' AS literal FROM sessions WHERE model IS NOT @model AND effort IS @effort AND active IS NOT NULL -- IS @comment",
            [{ model: 'gpt-5', effort: null }]
        )).toEqual({
            sql: "SELECT 'IS NOT @ignored' AS literal FROM sessions WHERE model IS DISTINCT FROM $1 AND effort IS NOT DISTINCT FROM $2 AND active IS NOT NULL -- IS @comment",
            values: ['gpt-5', null]
        })
        expect(postgresQuery(
            'SELECT id FROM sessions WHERE model IS NOT ? AND effort IS ?',
            ['gpt-5', null]
        )).toEqual({
            sql: 'SELECT id FROM sessions WHERE model IS DISTINCT FROM $1 AND effort IS NOT DISTINCT FROM $2',
            values: ['gpt-5', null]
        })

        await isolated(async (url, dir) => {
            const stores = [new Store(':memory:'), await openStore({ dbPath: join(dir, 'hapi.db'), dataDir: dir, databaseUrl: url })]
            try {
                for (const store of stores) {
                    const session = await store.sessions.getOrCreateSession('alive-parity', { path: '/alive' }, null, 'default')
                    expect(await store.sessions.setSessionModel(session.id, null, 'default')).toBe(false)
                    expect(await store.sessions.setSessionModel(session.id, 'claude-opus-4-7', 'default')).toBe(true)
                    expect(await store.sessions.setSessionModel(session.id, 'claude-opus-4-7', 'default')).toBe(false)
                    expect(await store.sessions.setSessionModel(session.id, null, 'default')).toBe(true)

                    expect(await store.sessions.setSessionModelReasoningEffort(session.id, 'high', 'default')).toBe(true)
                    expect(await store.sessions.setSessionModelReasoningEffort(session.id, 'high', 'default')).toBe(false)
                    expect(await store.sessions.setSessionModelReasoningEffort(session.id, null, 'default')).toBe(true)

                    expect(await store.sessions.setSessionServiceTier(session.id, 'priority', 'default')).toBe(true)
                    expect(await store.sessions.setSessionServiceTier(session.id, 'priority', 'default')).toBe(false)
                    expect(await store.sessions.setSessionServiceTier(session.id, null, 'default')).toBe(true)

                    expect(await store.sessions.setSessionEffort(session.id, 'max', 'default')).toBe(true)
                    expect(await store.sessions.setSessionEffort(session.id, 'max', 'default')).toBe(false)
                    expect(await store.sessions.setSessionEffort(session.id, null, 'default')).toBe(true)

                    const t0 = Date.now() - 2_000
                    expect(await store.sessions.setSessionActive(session.id, true, t0, 'default')).toBe(true)
                    expect(await store.sessions.setSessionActive(session.id, true, t0 - 1, 'default')).toBe(false)
                    expect(await store.sessions.setSessionActive(session.id, false, t0, 'default')).toBe(true)
                    expect(await store.sessions.setSessionActive(session.id, false, t0, 'default')).toBe(false)

                    const io = { of: () => ({ to: () => ({ emit() {} }) }) }
                    const engine = await SyncEngine.create(store, io as never, new RpcRegistry(), { broadcast() {} } as never)
                    try {
                        await engine.handleSessionAlive({
                            sid: session.id,
                            time: Date.now(),
                            thinking: false,
                            model: 'gpt-5.4',
                            modelReasoningEffort: 'xhigh',
                            serviceTier: 'flex',
                            effort: 'high'
                        })
                        expect(await engine.getSession(session.id)).toMatchObject({
                            active: true,
                            model: 'gpt-5.4',
                            modelReasoningEffort: 'xhigh',
                            serviceTier: 'flex',
                            effort: 'high'
                        })
                        const persisted = await store.sessions.getSession(session.id)
                        expect(persisted).toMatchObject({
                            model: 'gpt-5.4',
                            modelReasoningEffort: 'xhigh',
                            serviceTier: 'flex',
                            effort: 'high'
                        })
                    } finally {
                        await engine.stop()
                    }
                }
            } finally {
                for (const store of stores) await store.close()
            }
        })
    }, 30_000)

    it('matches upstream v0.36.5+ message/tail/search/scratchlist behavior on both SQLite and PostgreSQL', async () => {
        expect(postgresQuery(
            'SELECT seq, content FROM messages WHERE session_id = ? AND seq > ? ORDER BY seq ASC LIMIT 16',
            ['s1', -1]
        )).toEqual({
            sql: 'SELECT seq, content, content_encoding FROM messages WHERE session_id = $1 AND seq > $2 ORDER BY seq ASC LIMIT 16',
            values: ['s1', -1]
        })
        expect(postgresQuery(
            'SELECT id, seq, content FROM messages WHERE session_id = ? ORDER BY seq DESC LIMIT ?',
            ['s1', 200]
        )).toEqual({
            sql: 'SELECT id, seq, content, content_encoding FROM messages WHERE session_id = $1 ORDER BY seq DESC LIMIT $2',
            values: ['s1', 200]
        })

        await isolated(async (url, dir) => {
            const stores = [new Store(':memory:'), await openStore({ dbPath: join(dir, 'hapi.db'), dataDir: dir, databaseUrl: url })]
            try {
                for (const store of stores) {
                    // 1. Live text + reasoning snapshot sweeps & standalone deleteLiveTextSnapshots
                    const sweepSess = await store.sessions.getOrCreateSession('sweep-parity', { path: '/sweep' }, null, 'default')
                    const t1 = await store.messages.addMessageSweepingLiveSnapshots(sweepSess.id, {
                        role: 'agent',
                        content: { type: AGENT_MESSAGE_PAYLOAD_TYPE, data: { type: 'message', message: 'unindexed_live_text_token', id: 'txt-1', streamSnapshot: true, live: true } }
                    })
                    expect(await store.messages.searchContent('unindexed_live_text_token', 'default')).toHaveLength(0)

                    const t2 = await store.messages.addMessageSweepingLiveSnapshots(sweepSess.id, {
                        role: 'agent',
                        content: { type: AGENT_MESSAGE_PAYLOAD_TYPE, data: { type: 'message', message: 'settled_text_stream_token', id: 'txt-1', streamSnapshot: true } }
                    })
                    expect(t1.sweptSnapshots).toBe(0)
                    expect(t2.sweptSnapshots).toBe(1)
                    expect(await store.messages.searchContent('unindexed_live_text_token', 'default')).toHaveLength(0)
                    expect((await store.messages.searchContentInSession('settled_text_stream_token', 'default', sweepSess.id)).matches.map((m) => m.messageId)).toEqual([t2.message.id])

                    await store.messages.addMessage(sweepSess.id, {
                        role: 'agent',
                        content: { type: AGENT_MESSAGE_PAYLOAD_TYPE, data: { type: 'message', message: 'orphan-live', id: 'txt-orphan', streamSnapshot: true, live: true } }
                    })
                    expect(await store.messages.deleteLiveTextSnapshots(sweepSess.id, 'txt-orphan')).toBe(1)
                    expect(await store.messages.deleteLiveTextSnapshots(sweepSess.id, 'txt-orphan')).toBe(0)

                    // 2. Reasoning live snapshot skipped in search & content index while settled row remains in transcript
                    const liveReason = await store.messages.addMessageSweepingLiveSnapshots(sweepSess.id, {
                        role: 'agent',
                        content: { type: AGENT_MESSAGE_PAYLOAD_TYPE, data: { type: 'reasoning', message: 'unindexed_live_reasoning_token', id: 'r-1', live: true } }
                    })
                    expect(liveReason.sweptSnapshots).toBe(0)
                    expect((await store.messages.searchContentInSession('unindexed_live_reasoning_token', 'default', sweepSess.id)).matches).toHaveLength(0)

                    const settledReason = await store.messages.addMessageSweepingLiveSnapshots(sweepSess.id, {
                        role: 'agent',
                        content: { type: AGENT_MESSAGE_PAYLOAD_TYPE, data: { type: 'reasoning', message: 'settled_reasoning_token', id: 'r-1' } }
                    })
                    expect(settledReason.sweptSnapshots).toBe(1)
                    expect((await store.messages.searchContent('unindexed_live_reasoning_token', 'default'))).toHaveLength(0)
                    expect((await store.messages.getAllMessages(sweepSess.id)).map((m) => m.id)).toEqual([t2.message.id, settledReason.message.id])

                    // 3. liveTailCache 200-row replenish + upsertToolCallMessage + deleteLiveReasoningSnapshots
                    const tailSess = await store.sessions.getOrCreateSession('tail-parity', { path: '/tail' }, null, 'default')
                    const boundaryCall = await store.messages.upsertToolCallMessage(tailSess.id, {
                        role: 'agent',
                        content: { type: AGENT_MESSAGE_PAYLOAD_TYPE, data: { type: 'tool-call', callId: 'call-boundary', name: 'Read', status: 'in_progress' } }
                    }, 'call-boundary')
                    for (let i = 0; i < 198; i += 1) {
                        await store.messages.addMessage(tailSess.id, {
                            role: 'agent',
                            content: { type: AGENT_MESSAGE_PAYLOAD_TYPE, data: { type: 'event', payload: { idx: i } } }
                        })
                    }
                    await store.messages.addMessage(tailSess.id, {
                        role: 'agent',
                        content: { type: AGENT_MESSAGE_PAYLOAD_TYPE, data: { type: 'reasoning', message: 'edge-live', id: 'r-edge', live: true } }
                    })
                    const settledEdge = await store.messages.addMessage(tailSess.id, {
                        role: 'agent',
                        content: { type: AGENT_MESSAGE_PAYLOAD_TYPE, data: { type: 'reasoning', message: 'edge-final', id: 'r-edge' } }
                    })
                    expect(await store.messages.deleteLiveReasoningSnapshots(tailSess.id, 'r-edge', settledEdge.id)).toBe(1)
                    const mergedBoundary = await store.messages.upsertToolCallMessage(tailSess.id, {
                        role: 'agent',
                        content: { type: AGENT_MESSAGE_PAYLOAD_TYPE, data: { type: 'tool-call', callId: 'call-boundary', name: 'Read', status: 'completed' } }
                    }, 'call-boundary')
                    expect(mergedBoundary.updated).toBe(true)
                    expect(mergedBoundary.message.id).toBe(boundaryCall.message.id)

                    // 4. getLiveToolWork parity (ACP + Claude tool_use / tool_result / result)
                    const workSess = await store.sessions.getOrCreateSession('work-parity', { path: '/work' }, null, 'default')
                    expect(await store.messages.getLiveToolWork(workSess.id)).toBe(false)
                    await store.messages.upsertToolCallMessage(workSess.id, {
                        role: 'agent',
                        content: { type: AGENT_MESSAGE_PAYLOAD_TYPE, data: { type: 'tool-call', callId: 'w-1', name: 'Bash', status: 'in_progress' } }
                    }, 'w-1')
                    expect(await store.messages.getLiveToolWork(workSess.id)).toBe(true)
                    await store.messages.addMessage(workSess.id, {
                        role: 'agent',
                        content: { type: AGENT_MESSAGE_PAYLOAD_TYPE, data: { type: 'tool-call-result', callId: 'w-1', output: 'ok' } }
                    })
                    expect(await store.messages.getLiveToolWork(workSess.id)).toBe(false)
                    await store.messages.addMessage(workSess.id, {
                        role: 'agent',
                        content: { type: 'output', data: { type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', id: 'tu-1', name: 'Bash', input: {} }] } } }
                    })
                    expect(await store.messages.getLiveToolWork(workSess.id)).toBe(true)
                    await store.messages.addMessage(workSess.id, {
                        role: 'agent',
                        content: { type: 'output', data: { type: 'result', subtype: 'success', is_error: false, result: 'done', uuid: 'r1' } }
                    })
                    expect(await store.messages.getLiveToolWork(workSess.id)).toBe(false)

                    // 5. hasConversationContent cursor pagination (>16 rows) across plaintext json and >256-char zstd payloads
                    const contentJsonSess = await store.sessions.getOrCreateSession('content-json-parity', { path: '/cj' }, null, 'default')
                    const contentZstdSess = await store.sessions.getOrCreateSession('content-zstd-parity', { path: '/cz' }, null, 'default')
                    for (let i = 0; i < 18; i += 1) {
                        await store.messages.addMessage(contentJsonSess.id, {
                            role: 'agent',
                            content: { type: AGENT_MESSAGE_PAYLOAD_TYPE, data: { type: 'event', idx: i } }
                        })
                        await store.messages.addMessage(contentZstdSess.id, {
                            role: 'agent',
                            content: { type: AGENT_MESSAGE_PAYLOAD_TYPE, data: { type: 'event', idx: i, pad: 'z'.repeat(300) } }
                        })
                    }
                    expect(await store.messages.hasConversationContent(contentJsonSess.id)).toBe(false)
                    expect(await store.messages.hasConversationContent(contentZstdSess.id)).toBe(false)
                    await store.messages.addMessage(contentJsonSess.id, { role: 'user', content: { type: 'text', text: 'hi' } })
                    await store.messages.addMessage(contentZstdSess.id, { role: 'user', content: { type: 'text', text: 'hi '.repeat(120) } })
                    expect(await store.messages.hasConversationContent(contentJsonSess.id)).toBe(true)
                    expect(await store.messages.hasConversationContent(contentZstdSess.id)).toBe(true)

                    // 6. scratchlist.listSessionIdsByNamespace namespace isolation
                    const emptyNsSess = await store.sessions.getOrCreateSession('scratch-empty', { path: '/se' }, null, 'default')
                    const otherNsSess = await store.sessions.getOrCreateSession('scratch-other', { path: '/so' }, null, 'other-ns')
                    await store.scratchlist.create(sweepSess.id, 'default entry', { entryId: 'e-1' })
                    await store.scratchlist.create(otherNsSess.id, 'other entry', { entryId: 'e-2' })
                    const defaultIds = await store.scratchlist.listSessionIdsByNamespace('default')
                    expect(defaultIds).toContain(sweepSess.id)
                    expect(defaultIds).not.toContain(emptyNsSess.id)
                    expect(defaultIds).not.toContain(otherNsSess.id)
                    expect(await store.scratchlist.listSessionIdsByNamespace('other-ns')).toEqual([otherNsSess.id])

                    // 7. truncateMessagesFromLocalId(..., upToSeq) preserving higher-seq rows
                    const truncSess = await store.sessions.getOrCreateSession('trunc-parity', { path: '/tr' }, null, 'default')
                    await store.messages.addMessage(truncSess.id, { role: 'user', content: { type: 'text', text: 'one' } }, 'loc-1')
                    await store.messages.markMessagesInvoked(truncSess.id, ['loc-1'], Date.now())
                    await store.messages.addMessage(truncSess.id, { role: 'user', content: { type: 'text', text: 'two' } }, 'loc-2')
                    await store.messages.markMessagesInvoked(truncSess.id, ['loc-2'], Date.now())
                    const bound = await store.messages.getMaxSeq(truncSess.id)
                    await store.messages.addMessage(truncSess.id, { role: 'user', content: { type: 'text', text: 'three' } }, 'loc-3')
                    await store.messages.markMessagesInvoked(truncSess.id, ['loc-3'], Date.now())
                    const truncated = await store.messages.truncateMessagesFromLocalId(truncSess.id, 'loc-2', [], bound)
                    expect(truncated.deleted).toBe(1)
                    expect((await store.messages.getAllMessages(truncSess.id)).map((m) => m.localId)).toEqual(['loc-1', 'loc-3'])
                }
            } finally {
                for (const store of stores) await store.close()
            }
        })
    }, 60_000)

    it('matches upstream v0.36.7+ jobs, metadata, cursor-import, stop-time and input-translation behavior on both SQLite and PostgreSQL', async () => {
        await isolated(async (url, dir, sql) => {
            const sqliteStore = new Store(':memory:')
            const pgStore = await openStore({ dbPath: join(dir, 'hapi.db'), dataDir: dir, databaseUrl: url })
            const stores = [sqliteStore, pgStore]
            let exportSourceId: string | undefined
            try {
                for (const store of stores) {
                    // 1. sessionJobs reporting-before-stale + latestRunningHeartbeatAt + atomic clearStale
                    const jobSess = await store.sessions.getOrCreateSession('jobs-parity', { path: '/jobs' }, null, 'default')
                    const now = Date.now()
                    for (const [i, key] of ['stale', 'first-live', 'second-live'].entries()) {
                        await store.sessionJobs.upsert(jobSess.id, key, { label: key, status: 'running', runId: `run-${key}` }, [1, now - 5000, now][i])
                    }
                    const primary = await store.sessionJobs.getPrimaryRunning(jobSess.id)
                    expect(primary).toMatchObject({ key: 'first-live', heartbeatAt: now - 5000, latestRunningHeartbeatAt: now })
                    expect((await store.sessionJobs.getPrimaryRunningBySessionIds([jobSess.id])).get(jobSess.id) ?? null).toEqual(primary)

                    const staleJob = (await store.sessionJobs.get(jobSess.id, 'stale'))!
                    expect(await store.sessionJobs.clearStale(jobSess.id, 'first-live', {
                        startedAt: now - 5000, heartbeatAt: now - 5000, runId: 'run-first-live'
                    }, now)).toEqual({ outcome: 'changed' })
                    expect(await store.sessionJobs.clearStale(jobSess.id, 'stale', {
                        startedAt: staleJob.startedAt + 1, heartbeatAt: staleJob.heartbeatAt, runId: staleJob.runId
                    }, now)).toEqual({ outcome: 'changed' })
                    expect(await store.sessionJobs.clearStale(jobSess.id, 'stale', {
                        startedAt: staleJob.startedAt, heartbeatAt: staleJob.heartbeatAt, runId: 'wrong-run'
                    }, now)).toEqual({ outcome: 'changed' })

                    await store.sessionJobs.upsert(jobSess.id, 'completed-stale', { label: 'done', status: 'completed', runId: 'run-done' }, 1)
                    expect(await store.sessionJobs.clearStale(jobSess.id, 'completed-stale', {
                        startedAt: 1, heartbeatAt: 1, runId: 'run-done'
                    }, now)).toEqual({ outcome: 'changed' })

                    // Simulate concurrent heartbeat before clearStale
                    await store.sessionJobs.patch(jobSess.id, 'stale', { detail: 'tick' }, 2)
                    expect(await store.sessionJobs.clearStale(jobSess.id, 'stale', {
                        startedAt: staleJob.startedAt, heartbeatAt: staleJob.heartbeatAt, runId: staleJob.runId
                    }, now)).toEqual({ outcome: 'changed' })

                    const refreshedStale = (await store.sessionJobs.get(jobSess.id, 'stale'))!
                    expect(await store.sessionJobs.clearStale(jobSess.id, 'stale', {
                        startedAt: refreshedStale.startedAt, heartbeatAt: refreshedStale.heartbeatAt, runId: refreshedStale.runId
                    }, 2 + ATTACHED_JOB_STALE_MS + 1)).toEqual({ outcome: 'deleted' })
                    expect(await store.sessionJobs.get(jobSess.id, 'stale')).toBeNull()

                    // NULL run_id row clearStale parity (tests IS NOT DISTINCT FROM on PostgreSQL)
                    if (store.backend === 'sqlite') {
                        store.sqliteDatabase.prepare(
                            `INSERT INTO session_jobs (session_id, job_key, label, status, run_id, heartbeat_at, started_at, updated_at)
                             VALUES (?, 'null-run', 'null-run', 'running', NULL, 1, 1, 1)`
                        ).run(jobSess.id)
                    } else {
                        await sql`INSERT INTO session_jobs (session_id, job_key, label, status, run_id, heartbeat_at, started_at, updated_at)
                                  VALUES (${jobSess.id}, 'null-run', 'null-run', 'running', NULL, 1, 1, 1)`
                    }
                    expect(await store.sessionJobs.clearStale(jobSess.id, 'null-run', {
                        startedAt: 1, heartbeatAt: 1, runId: 'unexpected'
                    }, now)).toEqual({ outcome: 'changed' })
                    expect(await store.sessionJobs.clearStale(jobSess.id, 'null-run', {
                        startedAt: 1, heartbeatAt: 1
                    }, now)).toEqual({ outcome: 'deleted' })
                    expect(await store.sessionJobs.get(jobSess.id, 'null-run')).toBeNull()

                    // 2. agySessionId & translateInput metadata carry-forward and clear
                    const agyId = '7f3c1e9a-2b4d-4c6e-8a1f-5d9b0e3c7a21'
                    const metaSess = await store.sessions.getOrCreateSession(
                        'meta-parity',
                        { path: '/meta', host: 'box', flavor: 'agy', agySessionId: agyId, translateInput: false },
                        null,
                        'default'
                    )
                    const sparse = await store.sessions.updateSessionMetadata(
                        metaSess.id,
                        { path: '/meta', host: 'box' },
                        metaSess.metadataVersion,
                        'default'
                    )
                    expect(sparse.result).toBe('success')
                    expect((await store.sessions.getSession(metaSess.id))?.metadata).toMatchObject({
                        flavor: 'agy',
                        agySessionId: agyId,
                        translateInput: false
                    })
                    const refreshedMeta = (await store.sessions.getSession(metaSess.id))!
                    const cleared = await store.sessions.updateSessionMetadata(
                        metaSess.id,
                        { path: '/meta', host: 'box', agySessionId: null, translateInput: true },
                        refreshedMeta.metadataVersion,
                        'default'
                    )
                    expect(cleared.result).toBe('success')
                    const afterClear = (await store.sessions.getSession(metaSess.id))?.metadata as Record<string, unknown>
                    expect('agySessionId' in afterClear).toBe(false)
                    expect(afterClear.translateInput).toBe(true)

                    // 3. buildAlreadyImportedCursorIndex machine & namespace scoping
                    const curM1 = await store.sessions.getOrCreateSession('cur-m1', {
                        path: '/cur', host: 'h', flavor: 'cursor', cursorSessionId: 'cur-uuid-1', machineId: 'm1'
                    }, null, 'default')
                    await store.sessions.getOrCreateSession('cur-m2', {
                        path: '/cur', host: 'h', flavor: 'cursor', cursorSessionId: 'cur-uuid-2', machineId: 'm2'
                    }, null, 'default')
                    await store.sessions.getOrCreateSession('cur-other-ns', {
                        path: '/cur', host: 'h', flavor: 'cursor', cursorSessionId: 'cur-uuid-3', machineId: 'm1'
                    }, null, 'other-ns')
                    const m1Index = await buildAlreadyImportedCursorIndex(store, 'default', 'm1')
                    expect([...m1Index.entries()]).toEqual([['cur-uuid-1', curM1.id]])

                    // 4. SessionCache stopTime persistence + setSessionTranslateInput + MessageService translation + FIFO order
                    const events: SyncEvent[] = []
                    const publisher = { emit: (event: SyncEvent) => { events.push(event) } } as unknown as EventPublisher
                    const cache = new SessionCache(store, publisher)
                    const base = 1_780_000_000_000
                    const origNow = Date.now
                    try {
                        Date.now = () => base - 60_000
                        const stopSess = await cache.getOrCreateSession('stop-parity', { path: '/stop', host: 'h', flavor: 'claude' }, null, 'default')
                        Date.now = () => base
                        await cache.handleSessionAlive({ sid: stopSess.id, time: base, thinking: false })
                        Date.now = () => base + 10_000
                        await cache.handleSessionEnd({ sid: stopSess.id, time: base + 10_000 })
                        expect((await new SessionCache(store, publisher).refreshSession(stopSess.id))?.activeAt).toBe(base + 10_000)

                        Date.now = () => base - 60_000
                        const expSess = await cache.getOrCreateSession('expire-parity', { path: '/exp', host: 'h', flavor: 'claude' }, null, 'default')
                        Date.now = () => base
                        await cache.handleSessionAlive({ sid: expSess.id, time: base, thinking: false })
                        Date.now = () => base + 31_000
                        expect(await cache.expireInactive(base + 31_000)).toContain(expSess.id)
                        expect((await new SessionCache(store, publisher).refreshSession(expSess.id))?.activeAt).toBe(base)
                    } finally {
                        Date.now = origNow
                    }

                    const trSess = await cache.getOrCreateSession('tr-parity', { path: '/tr', host: 'h', flavor: 'claude' }, null, 'default')
                    await cache.setSessionTranslateInput(trSess.id, true)
                    expect((await store.sessions.getSession(trSess.id))?.metadata).toMatchObject({ translateInput: true })

                    const makeFakeIo = (): Server => ({
                        of: () => ({
                            to: () => ({ emit: () => {}, timeout: () => ({ emit: () => {} }) }),
                            adapter: { rooms: { get: () => undefined } }
                        })
                    } as unknown as Server)

                    let releaseGate!: () => void
                    const gate = new Promise<void>((resolve) => { releaseGate = resolve })
                    const okService = new MessageService(
                        store,
                        makeFakeIo(),
                        publisher,
                        undefined,
                        new InputTranslationService({
                            translate: async (text) => {
                                if (text === '第一条') { await gate; return 'First translated' }
                                if (text === '第二条') return 'Second translated'
                                return `EN:${text}`
                            }
                        })
                    )
                    const p1 = okService.sendMessage(trSess.id, { text: '第一条', localId: 'loc-first' })
                    const p2 = okService.sendMessage(trSess.id, { text: '第二条', localId: 'loc-second' })
                    await new Promise((resolve) => setTimeout(resolve, 25))
                    expect(await store.messages.getMessages(trSess.id, 50)).toHaveLength(0)
                    releaseGate()
                    await Promise.all([p1, p2])

                    const failingService = new MessageService(
                        store,
                        makeFakeIo(),
                        publisher,
                        undefined,
                        new InputTranslationService({ translate: async () => { throw new Error('provider down') } })
                    )
                    await failingService.sendMessage(trSess.id, { text: '保留原文', localId: 'loc-fail' })

                    const msgs = (await store.messages.getMessages(trSess.id, 50)).map((m) => m.content as {
                        content: { text: string }
                        meta: Record<string, unknown>
                    })
                    expect(msgs.map((m) => m.content.text)).toEqual(['First translated', 'Second translated', '保留原文'])
                    expect(msgs[0].meta.translatedFrom).toBe('第一条')
                    expect(msgs[1].meta.translatedFrom).toBe('第二条')
                    expect(msgs[2].meta.translationFailed).toBe(true)

                    await cache.setSessionTranslateInput(trSess.id, false)
                    expect((await store.sessions.getSession(trSess.id))?.metadata).toMatchObject({ translateInput: false })
                    await okService.sendMessage(trSess.id, { text: '不要翻译', localId: 'loc-off' })
                    const afterOff = (await store.messages.getMessages(trSess.id, 50)).map((m) => m.content as { content: { text: string } })
                    expect(afterOff.at(-1)?.content.text).toBe('不要翻译')

                    if (store.backend === 'postgres') exportSourceId = trSess.id
                }

                // 5. Verify reverse export preserves translated messages and translateInput metadata
                await pgStore.close()
                const exportedPath = join(dir, 'exported-v36-parity.sqlite')
                await exportPostgres(url, exportedPath)
                const exported = new Store(exportedPath)
                try {
                    const exportedMsgs = await exported.messages.getMessages(exportSourceId!, 50)
                    expect(exportedMsgs.map((m) => (m.content as { content: { text: string } }).content.text))
                        .toEqual(['First translated', 'Second translated', '保留原文', '不要翻译'])
                    expect((await exported.sessions.getSession(exportSourceId!))?.metadata).toMatchObject({ translateInput: false })
                } finally {
                    await exported.close()
                }
            } finally {
                for (const store of stores) await store.close()
            }
        })
    }, 60_000)
})
