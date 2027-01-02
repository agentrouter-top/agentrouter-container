import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import type { Pool, PoolClient } from 'pg'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  bootstrapSchema,
  createDatabasePool,
  sanitizeDatabaseErrorMessage,
} from '../server/db.ts'

describe('server/db.ts pool error guard & schema bootstrap hardening', () => {
  const poolsToClose: Pool[] = []

  afterEach(async () => {
    vi.restoreAllMocks()
    while (poolsToClose.length > 0) {
      await poolsToClose.pop()!.end().catch(() => {})
    }
  })

  it('attaches pool.on("error") crash guard and logs secret-scrubbed single-line stderr errors', () => {
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    const pool = createDatabasePool('postgres://user:secretpw@127.0.0.1:5432/testdb')
    poolsToClose.push(pool)

    expect(pool.listenerCount('error')).toBeGreaterThanOrEqual(1)

    const dropErr = Object.assign(
      new Error(
        'terminating connection due to administrator command\r\n' +
          'postgres://pgadmin:topsecret_pw99@db.internal:5432/prod?password=leak_pwd&token=tok_123 ' +
          'Bearer jwt.secret.sig',
      ),
      { code: '57P01' },
    )

    // Must NOT throw an uncaught EventEmitter 'error' exception!
    expect(() => pool.emit('error', dropErr)).not.toThrow()
    expect(errSpy).toHaveBeenCalledTimes(1)
    const logged = String(errSpy.mock.calls[0]?.[0] ?? '')
    expect(logged).toContain('[db] idle pool client error:')
    expect(logged).toContain('[57P01]')
    expect(logged).not.toContain('topsecret_pw99')
    expect(logged).not.toContain('leak_pwd')
    expect(logged).not.toContain('tok_123')
    expect(logged).not.toContain('jwt.secret.sig')
    expect(logged).not.toMatch(/[\r\n]/)

    // Direct sanitizer checks (length cap, control chars, URI creds)
    expect(sanitizeDatabaseErrorMessage('x'.repeat(500))).toHaveLength(300)
    expect(sanitizeDatabaseErrorMessage('postgresql://u:p@host/db\u0000\n')).toBe(
      'postgresql://[REDACTED]@host/db',
    )
  })

  it('spreads ARTIFACTS_SCHEMA_STATEMENTS exactly once in SCHEMA_STATEMENTS', () => {
    const here = path.dirname(fileURLToPath(import.meta.url))
    const dbSrc = readFileSync(path.resolve(here, '../server/db.ts'), 'utf8')
    const spreadMatches = dbSrc.match(/\.\.\.ARTIFACTS_SCHEMA_STATEMENTS/g) ?? []
    expect(spreadMatches).toHaveLength(1)
  })

  it('preserves original migration error when pg_advisory_unlock fails on a broken connection in bootstrapSchema()', async () => {
    const originalErr = new Error('original_migration_failure: relation syntax boom')
    let released = false
    let unlockAttempted = false

    const fakeClient = {
      query: async (sql: string) => {
        const trimmed = sql.trim().toUpperCase()
        if (trimmed.startsWith('SELECT PG_ADVISORY_LOCK')) return { rows: [], rowCount: 0 }
        if (trimmed.startsWith('SELECT PG_ADVISORY_UNLOCK')) {
          unlockAttempted = true
          throw new Error('unlock_socket_dead_ECONNRESET')
        }
        if (trimmed.startsWith('SELECT TABLE_NAME')) return { rows: [], rowCount: 0 }
        if (trimmed.startsWith('SELECT INDEXNAME')) return { rows: [], rowCount: 0 }
        if (trimmed.startsWith('SELECT T.RELNAME')) return { rows: [], rowCount: 0 }
        // Fail on the first schema DDL statement
        throw originalErr
      },
      release: () => {
        released = true
      },
    } as unknown as PoolClient

    const fakePool = {
      connect: async () => fakeClient,
    } as unknown as Pool

    await expect(bootstrapSchema(fakePool)).rejects.toThrow(
      'original_migration_failure: relation syntax boom',
    )
    expect(unlockAttempted).toBe(true)
    expect(released).toBe(true)
  })
})
