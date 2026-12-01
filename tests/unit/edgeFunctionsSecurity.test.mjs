import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { handleCreateMemberRequest } from '../../supabase/functions/_shared/createMemberHandler.js'
import { handleUpdateMemberEmailRequest } from '../../supabase/functions/_shared/updateMemberEmailHandler.js'
import { createIdempotencyStore, resolveEdgeRuntimeKey, sanitizeErrorMessage } from '../../supabase/functions/_shared/security.js'

const IDS = {
  superAdmin: '11111111-1111-4111-8111-111111111111',
  regularAdmin: '22222222-2222-4222-8222-222222222222',
  inactiveAdmin: '33333333-3333-4333-8333-333333333333',
  swami1: '44444444-4444-4444-8444-444444444444',
  swami6: '55555555-5555-4555-8555-555555555555',
  rank1Ao: '66666666-6666-4666-8666-666666666666',
  outsider: '77777777-7777-4777-8777-777777777777',
}

/**
 * Isolated in-memory Supabase Auth + PostgreSQL harness that mirrors APEX's
 * live schema constraints (`uq_profiles_sponsor_code_ci`, `agent_jj_code_seq`,
 * `get_next_jj_agent_code`, `get_downline`, `admin_sessions`, `audit_logs`).
 * Zero network calls, zero production mutations, zero JJ00001 consumption.
 */
function createMockSupabaseHarness({
  failProfileInsert = null,
  failProfileUpdate = null,
  failAuthUpdate = null,
  failJjRpc = null,
  failAdminSessions = null,
  adminSessionRows = null,
  activeImpersonationAdminIds = [],
} = {}) {
  let jjSeq = 0
  let jjRpcCalls = 0
  let authUuidCounter = 10

  const authUsers = new Map([
    [IDS.superAdmin, { id: IDS.superAdmin, email: 'apex@admin.com', password: 'pw-sa' }],
    [IDS.regularAdmin, { id: IDS.regularAdmin, email: 'ops.admin@apex.test', password: 'pw-adm' }],
    [IDS.inactiveAdmin, { id: IDS.inactiveAdmin, email: 'inactive.admin@apex.test', password: 'pw-in' }],
    [IDS.swami1, { id: IDS.swami1, email: 'sm00001@apex.local', password: 'pw-s1' }],
    [IDS.swami6, { id: IDS.swami6, email: 'sm00006@apex.local', password: 'pw-s6' }],
    [IDS.rank1Ao, { id: IDS.rank1Ao, email: 'kb00001@apex.local', password: 'pw-r1' }],
    [IDS.outsider, { id: IDS.outsider, email: 'pd64226@apex.local', password: 'pw-pd' }],
  ])

  const profiles = new Map([
    [IDS.superAdmin, { id: IDS.superAdmin, name: 'Apex Administrator', email: 'apex@admin.com', sponsor_code: 'APEX001', sponsor_id: null, rank: 18, role: 'super_admin', status: 'active', is_admin: true, is_super_admin: true, phone: null, pan_number: null, branch_id: null }],
    [IDS.regularAdmin, { id: IDS.regularAdmin, name: 'Ops Admin', email: 'ops.admin@apex.test', sponsor_code: 'ADM0002', sponsor_id: null, rank: 18, role: 'admin', status: 'active', is_admin: true, is_super_admin: false, phone: '9000000001', pan_number: null, branch_id: null }],
    [IDS.inactiveAdmin, { id: IDS.inactiveAdmin, name: 'Disabled Admin', email: 'inactive.admin@apex.test', sponsor_code: 'ADM0003', sponsor_id: null, rank: 18, role: 'super_admin', status: 'inactive', is_admin: true, is_super_admin: true, phone: null, pan_number: null, branch_id: null }],
    [IDS.swami1, { id: IDS.swami1, name: 'Swami 1', email: 'sm00001@apex.local', sponsor_code: 'SM00001', sponsor_id: null, rank: 18, role: 'agent', status: 'active', is_admin: false, is_super_admin: false, phone: null, pan_number: null, branch_id: null }],
    [IDS.swami6, { id: IDS.swami6, name: 'Swami 6', email: 'sm00006@apex.local', sponsor_code: 'SM00006', sponsor_id: IDS.swami1, rank: 13, role: 'agent', status: 'active', is_admin: false, is_super_admin: false, phone: null, pan_number: null, branch_id: null }],
    [IDS.rank1Ao, { id: IDS.rank1Ao, name: 'Base AO Agent', email: 'kb00001@apex.local', sponsor_code: 'KB00001', sponsor_id: IDS.swami6, rank: 1, role: 'agent', status: 'active', is_admin: false, is_super_admin: false, phone: '9888888888', pan_number: 'ABCDE1234F', branch_id: null }],
    [IDS.outsider, { id: IDS.outsider, name: 'Legacy Outside Agent', email: 'pd64226@apex.local', sponsor_code: 'PD64226', sponsor_id: null, rank: 5, role: 'agent', status: 'active', is_admin: false, is_super_admin: false, phone: '9777777777', pan_number: 'ZZZZZ9999Z', branch_id: null }],
  ])

  const adminSessionsList = Array.isArray(adminSessionRows)
    ? [...adminSessionRows]
    : activeImpersonationAdminIds.map((adminId) => ({
        admin_id: adminId,
        viewing_as_id: IDS.swami6,
        is_read_only: true,
        expires_at: new Date(Date.now() + 3_600_000).toISOString(),
      }))

  const auditLogs = []
  const deletedAuthIds = []

  const tokens = new Map([
    ['tok-super-admin', authUsers.get(IDS.superAdmin)],
    ['tok-regular-admin', authUsers.get(IDS.regularAdmin)],
    ['tok-inactive-admin', authUsers.get(IDS.inactiveAdmin)],
    ['tok-swami1', authUsers.get(IDS.swami1)],
    ['tok-swami6', authUsers.get(IDS.swami6)],
    ['tok-rank1', authUsers.get(IDS.rank1Ao)],
    ['tok-no-profile', { id: '99999999-9999-4999-8999-999999999999', email: 'ghost@apex.test' }],
  ])

  const authClient = {
    auth: {
      async getUser(jwt) {
        if (jwt === 'tok-expired') {
          return { data: { user: null }, error: { message: 'JWT expired' } }
        }
        const user = tokens.get(jwt)
        if (!user) {
          return { data: { user: null }, error: { message: 'Invalid JWT' } }
        }
        return { data: { user }, error: null }
      },
    },
  }

  function makeQueryBuilder(tableName) {
    const filters = []
    let mode = 'select'
    let insertRows = null
    let updatePatch = null

    const applyFilters = (rows) =>
      rows.filter((row) =>
        filters.every((f) => {
          const val = row?.[f.col]
          if (f.op === 'eq') return val === f.val
          if (f.op === 'neq') return val !== f.val
          if (f.op === 'ilike') return String(val ?? '').toLowerCase() === String(f.val ?? '').toLowerCase()
          return true
        })
      )

    const execute = async (expectSingle) => {
      if (tableName === 'audit_logs') {
        if (mode === 'insert') {
          auditLogs.push(...insertRows)
          return { data: insertRows, error: null }
        }
        return { data: auditLogs, error: null }
      }

      if (tableName === 'admin_sessions') {
        if (failAdminSessions) {
          return { data: null, error: failAdminSessions }
        }
        const rows = applyFilters(adminSessionsList)
        if (expectSingle === 'maybe') {
          if (rows.length > 1) {
            return {
              data: null,
              error: { code: 'PGRST116', message: 'JSON object requested, multiple (or no) rows returned' },
            }
          }
          return { data: rows[0] || null, error: null }
        }
        return { data: rows, error: null }
      }

      if (tableName === 'profiles') {
        if (mode === 'insert') {
          if (failProfileInsert) {
            return { data: null, error: failProfileInsert }
          }
          const created = []
          for (const rawRow of insertRows) {
            const row = { ...rawRow }
            const cleanCode = String(row.sponsor_code || '').trim().toUpperCase()
            // Simulate PostgreSQL BEFORE INSERT trigger `trg_profiles_assign_jj_code`
            if (!cleanCode && !row.is_super_admin && !row.is_admin) {
              jjSeq += 1
              row.sponsor_code = `JJ${String(jjSeq).padStart(5, '0')}`
            } else {
              row.sponsor_code = cleanCode
              const m = cleanCode.match(/^JJ(\d+)$/)
              if (m) {
                const n = Number(m[1])
                if (n > jjSeq) jjSeq = n
              }
            }
            // Enforce unique index `uq_profiles_sponsor_code_ci`
            for (const existing of profiles.values()) {
              if (
                row.sponsor_code &&
                existing.sponsor_code &&
                existing.sponsor_code.toUpperCase() === row.sponsor_code.toUpperCase()
              ) {
                return {
                  data: null,
                  error: { code: '23505', message: 'duplicate key value violates unique constraint "uq_profiles_sponsor_code_ci"' },
                }
              }
            }
            profiles.set(row.id, row)
            created.push(row)
          }
          return { data: expectSingle ? created[0] : created, error: null }
        }

        if (mode === 'update') {
          if (failProfileUpdate) {
            return { data: null, error: failProfileUpdate }
          }
          const matches = applyFilters(Array.from(profiles.values()))
          const updated = matches.map((row) => {
            const next = { ...row, ...updatePatch }
            profiles.set(next.id, next)
            return next
          })
          return { data: expectSingle ? updated[0] || null : updated, error: null }
        }

        const rows = applyFilters(Array.from(profiles.values()))
        if (expectSingle === 'maybe') return { data: rows[0] || null, error: null }
        if (expectSingle === 'single') {
          return rows[0]
            ? { data: rows[0], error: null }
            : { data: null, error: { code: 'PGRST116', message: 'Row not found' } }
        }
        return { data: rows, error: null }
      }

      return { data: null, error: null }
    }

    const qb = {
      select() {
        return qb
      },
      insert(rows) {
        mode = 'insert'
        insertRows = rows
        return qb
      },
      update(patch) {
        mode = 'update'
        updatePatch = patch
        return qb
      },
      eq(col, val) {
        filters.push({ op: 'eq', col, val })
        return qb
      },
      neq(col, val) {
        filters.push({ op: 'neq', col, val })
        return qb
      },
      ilike(col, val) {
        filters.push({ op: 'ilike', col, val })
        return qb
      },
      maybeSingle() {
        return execute('maybe')
      },
      single() {
        return execute('single')
      },
      then(resolve, reject) {
        return execute(false).then(resolve, reject)
      },
    }
    return qb
  }

  const serviceClient = {
    from(tableName) {
      return makeQueryBuilder(tableName)
    },
    async rpc(fnName, params = {}) {
      if (fnName === 'get_next_jj_agent_code' || fnName === 'get_next_agent_code') {
        if (failJjRpc) {
          return { data: null, error: failJjRpc }
        }
        jjRpcCalls += 1
        for (let attempt = 0; attempt < 1000; attempt += 1) {
          jjSeq += 1
          const code = `JJ${String(jjSeq).padStart(5, '0')}`
          const exists = Array.from(profiles.values()).some(
            (p) => String(p.sponsor_code || '').toUpperCase() === code
          )
          if (!exists) return { data: code, error: null }
        }
        return { data: null, error: { message: 'Unable to allocate unique JJ code' } }
      }
      if (fnName === 'get_downline') {
        const rootId = params.p_agent_id
        const result = []
        const queue = [rootId]
        const visited = new Set([rootId])
        while (queue.length > 0) {
          const cur = queue.shift()
          for (const p of profiles.values()) {
            if (p.sponsor_id === cur && !visited.has(p.id)) {
              visited.add(p.id)
              result.push(p)
              queue.push(p.id)
            }
          }
        }
        return { data: result, error: null }
      }
      return { data: null, error: { message: `Unknown RPC: ${fnName}` } }
    },
    auth: {
      admin: {
        async createUser({ email, password, email_confirm, user_metadata }) {
          const lower = String(email || '').toLowerCase()
          for (const u of authUsers.values()) {
            if (String(u.email || '').toLowerCase() === lower) {
              return { data: { user: null }, error: { message: 'User already registered' } }
            }
          }
          authUuidCounter += 1
          const suffix = String(authUuidCounter).padStart(12, '0')
          const uid = `aaaaaaaa-aaaa-4aaa-8aaa-${suffix}`
          const user = { id: uid, email: lower, password, email_confirm, user_metadata }
          authUsers.set(uid, user)
          return { data: { user }, error: null }
        },
        async deleteUser(uid) {
          deletedAuthIds.push(uid)
          authUsers.delete(uid)
          return { data: {}, error: null }
        },
        async getUserById(uid) {
          const user = authUsers.get(uid)
          if (!user) return { data: { user: null }, error: { message: 'User not found' } }
          return { data: { user: { ...user } }, error: null }
        },
        async updateUserById(uid, attrs) {
          if (failAuthUpdate) {
            return { data: { user: null }, error: failAuthUpdate }
          }
          const user = authUsers.get(uid)
          if (!user) return { data: { user: null }, error: { message: 'User not found' } }
          const nextEmail = String(attrs.email || user.email).toLowerCase()
          for (const [id, other] of authUsers.entries()) {
            if (id !== uid && String(other.email || '').toLowerCase() === nextEmail) {
              return { data: { user: null }, error: { message: 'A user with this email address has already been registered' } }
            }
          }
          const updated = { ...user, ...attrs, email: nextEmail }
          authUsers.set(uid, updated)
          return { data: { user: updated }, error: null }
        },
      },
    },
  }

  return {
    authClient,
    serviceClient,
    state: {
      authUsers,
      profiles,
      auditLogs,
      deletedAuthIds,
      getJjSeq: () => jjSeq,
      getJjRpcCalls: () => jjRpcCalls,
    },
  }
}

function makeRequest(body, { token = null, method = 'POST', idempotencyKey = null } = {}) {
  const headers = new Headers({ 'Content-Type': 'application/json' })
  if (token) headers.set('Authorization', `Bearer ${token}`)
  if (idempotencyKey) headers.set('x-idempotency-key', idempotencyKey)
  return new Request('https://qiqjclgmetycxfjeozvm.supabase.co/functions/v1/test', {
    method,
    headers,
    body: method === 'POST' ? JSON.stringify(body) : undefined,
  })
}

// ============================================================================
// 1. AUTHENTICATION & AUTHORIZATION TESTS
// ============================================================================

test('create-member & update-member-email reject unauthenticated, invalid, expired, inactive, and impersonating callers', async () => {
  const h = createMockSupabaseHarness({ activeImpersonationAdminIds: [IDS.regularAdmin] })
  const store = createIdempotencyStore()

  // Missing token -> 401
  let res = await handleCreateMemberRequest(makeRequest({ name: 'Test', rank: 1, tempPassword: 'Password1!' }), {
    authClient: h.authClient,
    serviceClient: h.serviceClient,
    idempotencyStore: store,
  })
  assert.equal(res.status, 401)

  // Invalid token -> 401
  res = await handleCreateMemberRequest(
    makeRequest({ name: 'Test', rank: 1, tempPassword: 'Password1!' }, { token: 'tok-forged' }),
    { authClient: h.authClient, serviceClient: h.serviceClient, idempotencyStore: store }
  )
  assert.equal(res.status, 401)

  // Expired token -> 401
  res = await handleUpdateMemberEmailRequest(
    makeRequest({ targetUid: IDS.rank1Ao, newEmail: 'new@example.com' }, { token: 'tok-expired' }),
    { authClient: h.authClient, serviceClient: h.serviceClient, idempotencyStore: store }
  )
  assert.equal(res.status, 401)

  // Missing DB profile -> 403
  res = await handleCreateMemberRequest(
    makeRequest({ name: 'Test', rank: 1, tempPassword: 'Password1!' }, { token: 'tok-no-profile' }),
    { authClient: h.authClient, serviceClient: h.serviceClient, idempotencyStore: store }
  )
  assert.equal(res.status, 403)

  // Inactive Super Admin -> 403
  res = await handleCreateMemberRequest(
    makeRequest({ name: 'Test', rank: 1, tempPassword: 'Password1!' }, { token: 'tok-inactive-admin' }),
    { authClient: h.authClient, serviceClient: h.serviceClient, idempotencyStore: store }
  )
  assert.equal(res.status, 403)

  // Active View As Agent read-only impersonation -> 403
  res = await handleUpdateMemberEmailRequest(
    makeRequest({ targetUid: IDS.rank1Ao, newEmail: 'blocked@example.com' }, { token: 'tok-regular-admin' }),
    { authClient: h.authClient, serviceClient: h.serviceClient, idempotencyStore: store }
  )
  assert.equal(res.status, 403)
  assert.equal(h.state.getJjRpcCalls(), 0)
})

test('Rank 1 AO cannot create members or update emails even when spoofing admin fields in request body', async () => {
  const h = createMockSupabaseHarness()
  const store = createIdempotencyStore()

  // Attempt member creation with spoofed browser flags
  const createRes = await handleCreateMemberRequest(
    makeRequest(
      {
        name: 'Spoofed Recruit',
        rank: 1,
        tempPassword: 'Password1!',
        isSuperAdmin: true,
        isAdmin: true,
        role: 'super_admin',
        callerId: IDS.superAdmin,
      },
      { token: 'tok-rank1' }
    ),
    { authClient: h.authClient, serviceClient: h.serviceClient, idempotencyStore: store }
  )
  assert.equal(createRes.status, 403)
  assert.equal(h.state.getJjRpcCalls(), 0)

  // Attempt email change
  const emailRes = await handleUpdateMemberEmailRequest(
    makeRequest({ targetUid: IDS.swami6, newEmail: 'hijack@example.com' }, { token: 'tok-rank1' }),
    { authClient: h.authClient, serviceClient: h.serviceClient, idempotencyStore: store }
  )
  assert.equal(emailRes.status, 403)
  assert.equal(h.state.authUsers.get(IDS.swami6).email, 'sm00006@apex.local')
})

test('Non-admin Rank 13 (Swami 6) is blocked from Admin-only actions & email updates, but can recruit Rank 12 under self', async () => {
  const h = createMockSupabaseHarness()
  const store = createIdempotencyStore()

  // Blocked: update-member-email (Admin-only)
  let res = await handleUpdateMemberEmailRequest(
    makeRequest({ targetUid: IDS.rank1Ao, newEmail: 'nope@example.com' }, { token: 'tok-swami6' }),
    { authClient: h.authClient, serviceClient: h.serviceClient, idempotencyStore: store }
  )
  assert.equal(res.status, 403)

  // Blocked: privilege escalation (isSuperAdmin: true)
  res = await handleCreateMemberRequest(
    makeRequest({ name: 'Escalated', rank: 12, isSuperAdmin: true, tempPassword: 'Password1!' }, { token: 'tok-swami6' }),
    { authClient: h.authClient, serviceClient: h.serviceClient, idempotencyStore: store }
  )
  assert.equal(res.status, 403)

  // Blocked: explicit root member without sponsor
  res = await handleCreateMemberRequest(
    makeRequest({ name: 'Root Try', rank: 12, explicitRoot: true, tempPassword: 'Password1!' }, { token: 'tok-swami6' }),
    { authClient: h.authClient, serviceClient: h.serviceClient, idempotencyStore: store }
  )
  assert.equal(res.status, 403)

  // Blocked: manual custom Agent ID override
  res = await handleCreateMemberRequest(
    makeRequest({ name: 'Fake SM', rank: 12, sponsorCode: 'SM00099', tempPassword: 'Password1!' }, { token: 'tok-swami6' }),
    { authClient: h.authClient, serviceClient: h.serviceClient, idempotencyStore: store }
  )
  assert.equal(res.status, 403)

  // Blocked: sponsoring under upline Swami 1 or unrelated tree PD64226
  res = await handleCreateMemberRequest(
    makeRequest({ name: 'Upline Abuse', rank: 12, referredBy: IDS.swami1, tempPassword: 'Password1!' }, { token: 'tok-swami6' }),
    { authClient: h.authClient, serviceClient: h.serviceClient, idempotencyStore: store }
  )
  assert.equal(res.status, 403)

  res = await handleCreateMemberRequest(
    makeRequest({ name: 'Outsider Abuse', rank: 1, referredBy: IDS.outsider, tempPassword: 'Password1!' }, { token: 'tok-swami6' }),
    { authClient: h.authClient, serviceClient: h.serviceClient, idempotencyStore: store }
  )
  assert.equal(res.status, 403)

  // Blocked: rank violation (rank 13 >= Swami 6 rank 13)
  res = await handleCreateMemberRequest(
    makeRequest({ name: 'Same Rank', rank: 13, tempPassword: 'Password1!' }, { token: 'tok-swami6' }),
    { authClient: h.authClient, serviceClient: h.serviceClient, idempotencyStore: store }
  )
  assert.equal(res.status, 400)
  assert.equal(h.state.getJjRpcCalls(), 0, 'Validation/auth failures must never consume JJ00001')

  // Allowed: Swami 6 (Rank 13) recruits Rank 12 agent under self -> allocates JJ00001 via DB RPC
  res = await handleCreateMemberRequest(
    makeRequest({ name: 'First Real Agent', rank: 12, phone: '9111111111', tempPassword: 'TempPass#99' }, { token: 'tok-swami6' }),
    { authClient: h.authClient, serviceClient: h.serviceClient, idempotencyStore: store }
  )
  assert.equal(res.status, 201)
  const payload = await res.json()
  assert.equal(payload.sponsorCode, 'JJ00001')
  assert.equal(payload.email, 'jj00001@apex.local')
  assert.equal(h.state.getJjRpcCalls(), 1)

  const createdProf = h.state.profiles.get(payload.uid)
  assert.equal(createdProf.sponsor_id, IDS.swami6)
  assert.equal(createdProf.rank, 12)
  assert.equal(createdProf.role, 'agent')
  assert.equal(createdProf.is_admin, false)
  assert.equal(createdProf.is_super_admin, false)
  assert.equal(createdProf.status, 'active')
  assert.ok(h.state.authUsers.has(payload.uid))

  // Ensure password & token never leak into response or audit logs
  assert.equal(JSON.stringify(payload).includes('TempPass#99'), false)
  assert.equal(JSON.stringify(h.state.auditLogs).includes('TempPass#99'), false)
  assert.equal(h.state.auditLogs.length, 1)
  assert.equal(h.state.auditLogs[0].type, 'MEMBER_CREATED')

  // Allowed: Swami 1 (Rank 18) can recruit under downline Swami 6 (Rank 13) -> JJ00002
  const dlRecruitRes = await handleCreateMemberRequest(
    makeRequest(
      { name: 'Downline Recruit', rank: 10, referredBy: IDS.swami6, phone: '9111111112', tempPassword: 'TempPass#99' },
      { token: 'tok-swami1' }
    ),
    { authClient: h.authClient, serviceClient: h.serviceClient, idempotencyStore: store }
  )
  assert.equal(dlRecruitRes.status, 201)
  const dlPayload = await dlRecruitRes.json()
  assert.equal(dlPayload.sponsorCode, 'JJ00002')
  assert.equal(h.state.profiles.get(dlPayload.uid).sponsor_id, IDS.swami6)
})

test('Concurrent duplicate submission with same x-idempotency-key is rejected with 409 while in-flight', async () => {
  const h = createMockSupabaseHarness()
  const store = createIdempotencyStore()
  const lock = store.acquire(IDS.superAdmin, 'inflight-key-1')
  assert.equal(lock.state, 'acquired')

  const dupRes = await handleCreateMemberRequest(
    makeRequest(
      { name: 'Concurrent Test', rank: 1, referredBy: IDS.swami6, tempPassword: 'Password1!' },
      { token: 'tok-super-admin', idempotencyKey: 'inflight-key-1' }
    ),
    { authClient: h.authClient, serviceClient: h.serviceClient, idempotencyStore: store }
  )
  assert.equal(dupRes.status, 409)
  assert.equal(h.state.getJjRpcCalls(), 0)
  lock.release()
})

// ============================================================================
// 2. ADMIN MEMBER PROVISIONING, JJ ALLOCATOR, SM/KB COMPATIBILITY & ROLLBACK
// ============================================================================

test('Super Admin member creation allocates sequential JJ IDs from DB, preserves SM/KB compatibility, and deduplicates retries', async () => {
  const h = createMockSupabaseHarness()
  const store = createIdempotencyStore()

  // 1. Admin creates explicit SM/KB agent -> must NOT consume JJ00001
  const smRes = await handleCreateMemberRequest(
    makeRequest(
      { name: 'Compat KB Member', rank: 5, sponsorCode: 'KB00099', referredBy: IDS.swami6, tempPassword: 'Secret#123' },
      { token: 'tok-super-admin', idempotencyKey: 'key-kb-1' }
    ),
    { authClient: h.authClient, serviceClient: h.serviceClient, idempotencyStore: store }
  )
  assert.equal(smRes.status, 201)
  const smBody = await smRes.json()
  assert.equal(smBody.sponsorCode, 'KB00099')
  assert.equal(h.state.getJjRpcCalls(), 0, 'Explicit KB/SM ID must not call JJ allocator')
  assert.equal(h.state.getJjSeq(), 0)

  // 2. Admin creates two standard agents -> PostgreSQL issues JJ00001 and JJ00002
  const jj1Res = await handleCreateMemberRequest(
    makeRequest(
      { name: 'Agent One', rank: 12, referredBy: IDS.swami6, phone: '9222222221', tempPassword: 'Secret#123' },
      { token: 'tok-super-admin', idempotencyKey: 'key-jj-1' }
    ),
    { authClient: h.authClient, serviceClient: h.serviceClient, idempotencyStore: store }
  )
  assert.equal(jj1Res.status, 201)
  const jj1 = await jj1Res.json()
  assert.equal(jj1.sponsorCode, 'JJ00001')

  // Replay with same idempotency key returns cached response without burning JJ00002!
  const replayRes = await handleCreateMemberRequest(
    makeRequest(
      { name: 'Agent One', rank: 12, referredBy: IDS.swami6, phone: '9222222221', tempPassword: 'Secret#123' },
      { token: 'tok-super-admin', idempotencyKey: 'key-jj-1' }
    ),
    { authClient: h.authClient, serviceClient: h.serviceClient, idempotencyStore: store }
  )
  assert.equal(replayRes.status, 200)
  const replay = await replayRes.json()
  assert.equal(replay.uid, jj1.uid)
  assert.equal(replay.sponsorCode, 'JJ00001')
  assert.equal(h.state.getJjRpcCalls(), 1)

  // Duplicate phone/PAN rejected BEFORE allocating JJ00002
  const dupPhoneRes = await handleCreateMemberRequest(
    makeRequest(
      { name: 'Dup Phone', rank: 1, referredBy: IDS.swami6, phone: '9222222221', tempPassword: 'Secret#123' },
      { token: 'tok-super-admin' }
    ),
    { authClient: h.authClient, serviceClient: h.serviceClient, idempotencyStore: store }
  )
  assert.equal(dupPhoneRes.status, 409)
  assert.equal(h.state.getJjRpcCalls(), 1)

  // Second valid agent receives JJ00002
  const jj2Res = await handleCreateMemberRequest(
    makeRequest(
      { name: 'Agent Two', rank: 1, referredBy: jj1.uid, email: 'agent.two@example.com', tempPassword: 'Secret#123' },
      { token: 'tok-super-admin', idempotencyKey: 'key-jj-2' }
    ),
    { authClient: h.authClient, serviceClient: h.serviceClient, idempotencyStore: store }
  )
  assert.equal(jj2Res.status, 201)
  const jj2 = await jj2Res.json()
  assert.equal(jj2.sponsorCode, 'JJ00002')
  assert.equal(jj2.email, 'agent.two@example.com')
  assert.equal(h.state.getJjRpcCalls(), 2)
})

test('create-member rolls back Auth user cleanly if profile insert fails (zero orphaned Auth users)', async () => {
  const h = createMockSupabaseHarness({
    failProfileInsert: { code: '23505', message: 'simulated profile unique constraint failure' },
  })
  const store = createIdempotencyStore()
  const initialAuthCount = h.state.authUsers.size
  const initialProfileCount = h.state.profiles.size

  const res = await handleCreateMemberRequest(
    makeRequest(
      { name: 'Rollback Test', rank: 1, referredBy: IDS.swami6, email: 'rollback@example.com', tempPassword: 'Secret#123' },
      { token: 'tok-super-admin' }
    ),
    { authClient: h.authClient, serviceClient: h.serviceClient, idempotencyStore: store }
  )

  assert.equal(res.status, 409)
  const body = await res.json()
  assert.equal(body.rolledBack, true)
  assert.equal(h.state.deletedAuthIds.length, 1, 'auth.admin.deleteUser must be invoked on profile insert failure')
  assert.equal(h.state.authUsers.size, initialAuthCount, 'No orphaned Auth user may remain')
  assert.equal(h.state.profiles.size, initialProfileCount)
})

// ============================================================================
// 3. MEMBER EMAIL UPDATES & AUTH/PROFILE CONSISTENCY
// ============================================================================

test('update-member-email updates Auth + Profile consistently, preserves password, rejects duplicates, and enforces Super Admin guard', async () => {
  const h = createMockSupabaseHarness()
  const store = createIdempotencyStore()

  // Regular admin CANNOT alter a Super Admin email -> 403
  let res = await handleUpdateMemberEmailRequest(
    makeRequest({ targetUid: IDS.superAdmin, newEmail: 'hijack.sa@example.com' }, { token: 'tok-regular-admin' }),
    { authClient: h.authClient, serviceClient: h.serviceClient, idempotencyStore: store }
  )
  assert.equal(res.status, 403)
  assert.equal(h.state.authUsers.get(IDS.superAdmin).email, 'apex@admin.com')

  // Duplicate email (case-insensitive) -> 409; both Auth and Profile untouched
  res = await handleUpdateMemberEmailRequest(
    makeRequest({ targetUid: IDS.rank1Ao, newEmail: 'SM00001@APEX.LOCAL' }, { token: 'tok-super-admin' }),
    { authClient: h.authClient, serviceClient: h.serviceClient, idempotencyStore: store }
  )
  assert.equal(res.status, 409)
  assert.equal(h.state.authUsers.get(IDS.rank1Ao).email, 'kb00001@apex.local')
  assert.equal(h.state.profiles.get(IDS.rank1Ao).email, 'kb00001@apex.local')

  // Same email -> 400
  res = await handleUpdateMemberEmailRequest(
    makeRequest({ targetUid: IDS.rank1Ao, newEmail: 'kb00001@apex.local' }, { token: 'tok-super-admin' }),
    { authClient: h.authClient, serviceClient: h.serviceClient, idempotencyStore: store }
  )
  assert.equal(res.status, 400)

  // Valid update by Super Admin -> updates BOTH Auth & Profile, preserves password & rank/status
  const prevPassword = h.state.authUsers.get(IDS.rank1Ao).password
  res = await handleUpdateMemberEmailRequest(
    makeRequest({ targetUid: IDS.rank1Ao, newEmail: 'Real.Agent@Example.COM' }, { token: 'tok-super-admin' }),
    { authClient: h.authClient, serviceClient: h.serviceClient, idempotencyStore: store }
  )
  assert.equal(res.status, 200)
  const body = await res.json()
  assert.equal(body.email, 'real.agent@example.com')
  assert.equal(h.state.authUsers.get(IDS.rank1Ao).email, 'real.agent@example.com')
  assert.equal(h.state.authUsers.get(IDS.rank1Ao).password, prevPassword, 'Password must never be silently modified')
  assert.equal(h.state.profiles.get(IDS.rank1Ao).email, 'real.agent@example.com')
  assert.equal(h.state.profiles.get(IDS.rank1Ao).rank, 1)
  assert.equal(h.state.auditLogs.at(-1).type, 'EMAIL_CHANGED')
})

test('update-member-email rolls back Auth email if profile update fails so Auth & Profile stay consistent', async () => {
  const h = createMockSupabaseHarness({
    failProfileUpdate: { code: '50000', message: 'simulated profile DB outage' },
  })
  const store = createIdempotencyStore()

  const res = await handleUpdateMemberEmailRequest(
    makeRequest({ targetUid: IDS.rank1Ao, newEmail: 'partial.fail@example.com' }, { token: 'tok-super-admin' }),
    { authClient: h.authClient, serviceClient: h.serviceClient, idempotencyStore: store }
  )

  assert.equal(res.status, 500)
  const body = await res.json()
  assert.equal(body.rolledBack, true)
  assert.equal(h.state.authUsers.get(IDS.rank1Ao).email, 'kb00001@apex.local', 'Auth email must be rolled back to original')
  assert.equal(h.state.profiles.get(IDS.rank1Ao).email, 'kb00001@apex.local', 'Profile email must remain original')
})

// ============================================================================
// 4. STATIC FRONTEND & SERVER SECURITY INVARIANTS
// ============================================================================

test('Frontend source contains ZERO adminSupabase or service-role key references and invokes Edge Functions', () => {
  const srcRoot = path.resolve(new URL('../../src', import.meta.url).pathname)
  const hits = []

  function walk(dir) {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name)
      if (entry.isDirectory()) {
        walk(full)
      } else if (/\.(js|jsx|ts|tsx)$/.test(entry.name)) {
        const text = fs.readFileSync(full, 'utf8')
        if (/adminSupabase|SUPABASE_SERVICE_ROLE_KEY|service_role|c2VydmljZV9yb2xl/i.test(text)) {
          hits.push(full)
        }
      }
    }
  }
  walk(srcRoot)
  assert.deepEqual(hits, [], `Unexpected privileged Supabase references in frontend src/: ${hits.join(', ')}`)

  const adminSrc = fs.readFileSync(new URL('../../src/lib/admin.js', import.meta.url), 'utf8')
  assert.match(adminSrc, /functions\.invoke\(\s*['"]create-member['"]|invokePrivilegedFunction\(\s*['"]create-member['"]/)
  assert.match(adminSrc, /functions\.invoke\(\s*['"]update-member-email['"]|invokePrivilegedFunction\(\s*['"]update-member-email['"]/)

  // Browser Supabase client uses modern sb_publishable_ key with zero legacy eyJ JWTs or secret keys
  const clientSrc = fs.readFileSync(new URL('../../src/lib/supabase/client.js', import.meta.url), 'utf8')
  assert.match(clientSrc, /sb_publishable_[A-Za-z0-9_-]+/)
  assert.doesNotMatch(clientSrc, /eyJhbGciOi|sb_secret_|adminSupabase|service_role/i)

  // Edge Function entrypoints resolve modern SUPABASE_SECRET_KEYS & SUPABASE_PUBLISHABLE_KEYS with zero hardcoded secrets
  for (const fnName of ['create-member', 'update-member-email']) {
    const fnSrc = fs.readFileSync(new URL(`../../supabase/functions/${fnName}/index.ts`, import.meta.url), 'utf8')
    assert.match(fnSrc, /Deno\.env\.get\(['"]SUPABASE_SECRET_KEYS['"]\)/)
    assert.match(fnSrc, /Deno\.env\.get\(['"]SUPABASE_PUBLISHABLE_KEYS['"]\)/)
    assert.match(fnSrc, /resolveEdgeRuntimeKey\(/)
    assert.doesNotMatch(fnSrc, /eyJhbGciOi|sb_secret_[A-Za-z0-9]{8,}/i)
  }

  // Edge Function member creation delegates strictly to DB JJ allocator, never counters
  const handlerSrc = fs.readFileSync(
    new URL('../../supabase/functions/_shared/createMemberHandler.js', import.meta.url),
    'utf8'
  )
  assert.match(handlerSrc, /rpc\(['"]get_next_jj_agent_code['"]\)/)
  assert.doesNotMatch(handlerSrc, /from\(['"]counters['"]\)/)

  // S1 static invariant: security.js must NOT use .maybeSingle() on admin_sessions
  const secSrc = fs.readFileSync(
    new URL('../../supabase/functions/_shared/security.js', import.meta.url),
    'utf8'
  )
  assert.doesNotMatch(secSrc, /from\(['"]admin_sessions['"]\)[\s\S]{0,200}\.maybeSingle\(\)/)
})

// ============================================================================
// 5. HARDENING FIX S1 — ADMIN_SESSIONS FAIL-CLOSED VERIFICATION
// ============================================================================

test('S1: Admin with valid normal session (empty or expired admin_sessions) succeeds', async () => {
  // Case 1a: Normal Super Admin with 0 rows in admin_sessions
  const hEmpty = createMockSupabaseHarness({ adminSessionRows: [] })
  const store = createIdempotencyStore()

  let res = await handleUpdateMemberEmailRequest(
    makeRequest({ targetUid: IDS.rank1Ao, newEmail: 'normal.admin@example.com' }, { token: 'tok-super-admin' }),
    { authClient: hEmpty.authClient, serviceClient: hEmpty.serviceClient, idempotencyStore: store }
  )
  assert.equal(res.status, 200)

  // Case 1b: Normal Super Admin with 1 expired impersonation row (not active)
  const hExpired = createMockSupabaseHarness({
    adminSessionRows: [
      {
        admin_id: IDS.superAdmin,
        viewing_as_id: IDS.swami6,
        is_read_only: true,
        expires_at: new Date(Date.now() - 60_000).toISOString(),
      },
    ],
  })
  res = await handleCreateMemberRequest(
    makeRequest(
      { name: 'Valid Normal Admin Create', rank: 1, referredBy: IDS.swami6, tempPassword: 'Password1!' },
      { token: 'tok-super-admin' }
    ),
    { authClient: hExpired.authClient, serviceClient: hExpired.serviceClient, idempotencyStore: store }
  )
  assert.equal(res.status, 201)
})

test('S1: Admin with valid active read-only impersonation session is rejected with 403', async () => {
  const h = createMockSupabaseHarness({ activeImpersonationAdminIds: [IDS.superAdmin] })
  const store = createIdempotencyStore()

  const createRes = await handleCreateMemberRequest(
    makeRequest(
      { name: 'Impersonated Create', rank: 1, referredBy: IDS.swami6, tempPassword: 'Password1!' },
      { token: 'tok-super-admin' }
    ),
    { authClient: h.authClient, serviceClient: h.serviceClient, idempotencyStore: store }
  )
  assert.equal(createRes.status, 403)
  const createBody = await createRes.json()
  assert.equal(createBody.code, 'IMPERSONATION_READ_ONLY')
  assert.equal(h.state.getJjRpcCalls(), 0)

  const emailRes = await handleUpdateMemberEmailRequest(
    makeRequest({ targetUid: IDS.rank1Ao, newEmail: 'imp.blocked@example.com' }, { token: 'tok-super-admin' }),
    { authClient: h.authClient, serviceClient: h.serviceClient, idempotencyStore: store }
  )
  assert.equal(emailRes.status, 403)
  const emailBody = await emailRes.json()
  assert.equal(emailBody.code, 'IMPERSONATION_READ_ONLY')
})

test('S1: Admin session query returning a PostgREST error fails closed (500) with zero schema leakage', async () => {
  const h = createMockSupabaseHarness({
    failAdminSessions: {
      code: '42501',
      message: 'permission denied for relation "admin_sessions" in schema "public"',
    },
  })
  const store = createIdempotencyStore()

  const createRes = await handleCreateMemberRequest(
    makeRequest(
      { name: 'Should Fail Closed', rank: 1, referredBy: IDS.swami6, tempPassword: 'Password1!' },
      { token: 'tok-super-admin' }
    ),
    { authClient: h.authClient, serviceClient: h.serviceClient, idempotencyStore: store }
  )
  assert.equal(createRes.status, 500)
  const createBody = await createRes.json()
  assert.equal(createBody.code, 'SESSION_STATE_CHECK_FAILED')
  assert.doesNotMatch(JSON.stringify(createBody), /admin_sessions|42501|permission denied|public/i)
  assert.equal(h.state.getJjRpcCalls(), 0)

  const emailRes = await handleUpdateMemberEmailRequest(
    makeRequest({ targetUid: IDS.rank1Ao, newEmail: 'fail.closed@example.com' }, { token: 'tok-regular-admin' }),
    { authClient: h.authClient, serviceClient: h.serviceClient, idempotencyStore: store }
  )
  assert.equal(emailRes.status, 500)
  const emailBody = await emailRes.json()
  assert.equal(emailBody.code, 'SESSION_STATE_CHECK_FAILED')
  assert.equal(h.state.authUsers.get(IDS.rank1Ao).email, 'kb00001@apex.local')
})

test('S1: Admin session query returning unexpected multiple rows fails closed (never fails open)', async () => {
  const store = createIdempotencyStore()

  // Subcase 4a: Multiple rows where 1 is expired and 1 is active read-only -> 403 IMPERSONATION_READ_ONLY
  const hMixed = createMockSupabaseHarness({
    adminSessionRows: [
      {
        admin_id: IDS.superAdmin,
        viewing_as_id: IDS.swami1,
        is_read_only: true,
        expires_at: new Date(Date.now() - 60_000).toISOString(),
      },
      {
        admin_id: IDS.superAdmin,
        viewing_as_id: IDS.swami6,
        is_read_only: true,
        expires_at: new Date(Date.now() + 3_600_000).toISOString(),
      },
    ],
  })

  const mixedRes = await handleCreateMemberRequest(
    makeRequest(
      { name: 'Multi Mixed', rank: 1, referredBy: IDS.swami6, tempPassword: 'Password1!' },
      { token: 'tok-super-admin' }
    ),
    { authClient: hMixed.authClient, serviceClient: hMixed.serviceClient, idempotencyStore: store }
  )
  assert.equal(mixedRes.status, 403)
  const mixedBody = await mixedRes.json()
  assert.equal(mixedBody.code, 'IMPERSONATION_READ_ONLY')
  assert.equal(hMixed.state.getJjRpcCalls(), 0)

  // Subcase 4b: Multiple ambiguous non-active rows for an Admin -> 500 SESSION_STATE_AMBIGUOUS
  const hAmbiguous = createMockSupabaseHarness({
    adminSessionRows: [
      {
        admin_id: IDS.regularAdmin,
        viewing_as_id: IDS.swami1,
        is_read_only: true,
        expires_at: new Date(Date.now() - 120_000).toISOString(),
      },
      {
        admin_id: IDS.regularAdmin,
        viewing_as_id: IDS.swami6,
        is_read_only: true,
        expires_at: new Date(Date.now() - 60_000).toISOString(),
      },
    ],
  })

  const ambigRes = await handleUpdateMemberEmailRequest(
    makeRequest({ targetUid: IDS.rank1Ao, newEmail: 'ambiguous@example.com' }, { token: 'tok-regular-admin' }),
    { authClient: hAmbiguous.authClient, serviceClient: hAmbiguous.serviceClient, idempotencyStore: store }
  )
  assert.equal(ambigRes.status, 500)
  const ambigBody = await ambigRes.json()
  assert.equal(ambigBody.code, 'SESSION_STATE_AMBIGUOUS')
  assert.equal(hAmbiguous.state.authUsers.get(IDS.rank1Ao).email, 'kb00001@apex.local')
})

test('S1: Non-Admin sponsor workflow remains functional even when admin_sessions query errors', async () => {
  const h = createMockSupabaseHarness({
    failAdminSessions: {
      code: 'PGRST301',
      message: 'simulated admin_sessions outage',
    },
  })
  const store = createIdempotencyStore()

  // Swami 6 (Rank 13 non-admin sponsor) can still recruit Rank 12 under self
  const res = await handleCreateMemberRequest(
    makeRequest(
      { name: 'Resilient Non-Admin Recruit', rank: 12, phone: '9333333333', tempPassword: 'Password1!' },
      { token: 'tok-swami6' }
    ),
    { authClient: h.authClient, serviceClient: h.serviceClient, idempotencyStore: store }
  )
  assert.equal(res.status, 201)
  const body = await res.json()
  assert.equal(body.sponsorCode, 'JJ00001')
  assert.equal(h.state.profiles.get(body.uid).sponsor_id, IDS.swami6)
})

// ============================================================================
// 6. HARDENING FIX S2 — ZERO DATABASE SCHEMA / CONSTRAINT LEAKAGE
// ============================================================================

test('S2: create-member never exposes internal table, column, constraint, or raw PostgreSQL error text', async () => {
  const store = createIdempotencyStore()
  const leakPattern = /profiles_branch_id_nn|uq_profiles_sponsor_code_ci|agent_jj_code_seq|get_next_jj_agent_code|relation\s+"|column\s+"|constraint\s+"|public\.|duplicate key value|violates\s+/i

  // 1. Non-23505 profile insert DB error -> 500 PROFILE_INSERT_FAILED + rollback, zero schema leakage
  const hDbErr = createMockSupabaseHarness({
    failProfileInsert: {
      code: '23502',
      message: 'null value in column "branch_id" of relation "public.profiles" violates not-null constraint "profiles_branch_id_nn"',
    },
  })
  const dbRes = await handleCreateMemberRequest(
    makeRequest(
      { name: 'Schema Leak Probe 1', rank: 1, referredBy: IDS.swami6, email: 'leak1@example.com', tempPassword: 'Password1!' },
      { token: 'tok-super-admin' }
    ),
    { authClient: hDbErr.authClient, serviceClient: hDbErr.serviceClient, idempotencyStore: store }
  )
  assert.equal(dbRes.status, 500)
  const dbBody = await dbRes.json()
  assert.equal(dbBody.code, 'PROFILE_INSERT_FAILED')
  assert.equal(dbBody.rolledBack, true)
  assert.equal(hDbErr.state.deletedAuthIds.length, 1)
  assert.doesNotMatch(JSON.stringify(dbBody), leakPattern)

  // 2. 23505 profile conflict -> preserves 409 PROFILE_CONFLICT + rollback, zero constraint name leakage
  const hConflict = createMockSupabaseHarness({
    failProfileInsert: {
      code: '23505',
      message: 'duplicate key value violates unique constraint "uq_profiles_sponsor_code_ci"',
    },
  })
  const conflictRes = await handleCreateMemberRequest(
    makeRequest(
      { name: 'Schema Leak Probe 2', rank: 1, referredBy: IDS.swami6, email: 'leak2@example.com', tempPassword: 'Password1!' },
      { token: 'tok-super-admin' }
    ),
    { authClient: hConflict.authClient, serviceClient: hConflict.serviceClient, idempotencyStore: store }
  )
  assert.equal(conflictRes.status, 409)
  const conflictBody = await conflictRes.json()
  assert.equal(conflictBody.code, 'PROFILE_CONFLICT')
  assert.equal(conflictBody.rolledBack, true)
  assert.equal(hConflict.state.deletedAuthIds.length, 1)
  assert.doesNotMatch(JSON.stringify(conflictBody), leakPattern)

  // 3. JJ allocator RPC DB failure -> 500 JJ_ALLOCATOR_UNAVAILABLE, zero sequence/function leakage
  const hJjErr = createMockSupabaseHarness({
    failJjRpc: {
      code: '42501',
      message: 'permission denied for function public.get_next_jj_agent_code on relation "public.agent_jj_code_seq"',
    },
  })
  const jjRes = await handleCreateMemberRequest(
    makeRequest(
      { name: 'Schema Leak Probe 3', rank: 1, referredBy: IDS.swami6, email: 'leak3@example.com', tempPassword: 'Password1!' },
      { token: 'tok-super-admin' }
    ),
    { authClient: hJjErr.authClient, serviceClient: hJjErr.serviceClient, idempotencyStore: store }
  )
  assert.equal(jjRes.status, 500)
  const jjBody = await jjRes.json()
  assert.equal(jjBody.code, 'JJ_ALLOCATOR_UNAVAILABLE')
  assert.doesNotMatch(JSON.stringify(jjBody), leakPattern)
})

test('S2: update-member-email never exposes internal table, column, constraint, trigger, or raw PostgreSQL error text', async () => {
  const store = createIdempotencyStore()
  const leakPattern = /trg_profiles_protect_privileged|profiles_email_key|users_email_check|auth\.users|relation\s+"|column\s+"|constraint\s+"|public\.|duplicate key value|violates\s+/i

  // 1. Non-23505 profile update error -> 500 PROFILE_UPDATE_FAILED + Auth rollback, zero schema leakage
  const hProfErr = createMockSupabaseHarness({
    failProfileUpdate: {
      code: '42501',
      message: 'trigger "trg_profiles_protect_privileged" on relation "public.profiles" column "email" rejected update',
    },
  })
  const profRes = await handleUpdateMemberEmailRequest(
    makeRequest({ targetUid: IDS.rank1Ao, newEmail: 'safe1@example.com' }, { token: 'tok-super-admin' }),
    { authClient: hProfErr.authClient, serviceClient: hProfErr.serviceClient, idempotencyStore: store }
  )
  assert.equal(profRes.status, 500)
  const profBody = await profRes.json()
  assert.equal(profBody.code, 'PROFILE_UPDATE_FAILED')
  assert.equal(profBody.rolledBack, true)
  assert.equal(hProfErr.state.authUsers.get(IDS.rank1Ao).email, 'kb00001@apex.local')
  assert.doesNotMatch(JSON.stringify(profBody), leakPattern)

  // 2. 23505 profile unique constraint conflict -> preserves 409 PROFILE_EMAIL_CONFLICT + Auth rollback, zero constraint name leakage
  const hConflict = createMockSupabaseHarness({
    failProfileUpdate: {
      code: '23505',
      message: 'duplicate key value violates unique constraint "profiles_email_key"',
    },
  })
  const conflictRes = await handleUpdateMemberEmailRequest(
    makeRequest({ targetUid: IDS.rank1Ao, newEmail: 'safe2@example.com' }, { token: 'tok-super-admin' }),
    { authClient: hConflict.authClient, serviceClient: hConflict.serviceClient, idempotencyStore: store }
  )
  assert.equal(conflictRes.status, 409)
  const conflictBody = await conflictRes.json()
  assert.equal(conflictBody.code, 'PROFILE_EMAIL_CONFLICT')
  assert.equal(conflictBody.rolledBack, true)
  assert.equal(hConflict.state.authUsers.get(IDS.rank1Ao).email, 'kb00001@apex.local')
  assert.doesNotMatch(JSON.stringify(conflictBody), leakPattern)

  // 3. Raw Auth DB error -> 400 AUTH_UPDATE_FAILED, zero auth.users / constraint leakage
  const hAuthErr = createMockSupabaseHarness({
    failAuthUpdate: {
      code: '23514',
      message: 'relation "auth.users" violates check constraint "users_email_check"',
    },
  })
  const authRes = await handleUpdateMemberEmailRequest(
    makeRequest({ targetUid: IDS.rank1Ao, newEmail: 'safe3@example.com' }, { token: 'tok-super-admin' }),
    { authClient: hAuthErr.authClient, serviceClient: hAuthErr.serviceClient, idempotencyStore: store }
  )
  assert.equal(authRes.status, 400)
  const authBody = await authRes.json()
  assert.equal(authBody.code, 'AUTH_UPDATE_FAILED')
  assert.doesNotMatch(JSON.stringify(authBody), leakPattern)

  // 4. Direct sanitizeErrorMessage guard verification (including sb_secret_ redaction)
  assert.equal(
    sanitizeErrorMessage('relation "public.profiles" violates foreign key constraint "profiles_branch_fk"', 'Safe fallback'),
    'Safe fallback'
  )
  assert.equal(
    sanitizeErrorMessage('leaked eyJhbGciOiJIUzI1NiJ9.payload.sig token', 'Safe fallback'),
    'Safe fallback'
  )
  assert.equal(
    sanitizeErrorMessage('leaked sb_secret_abc123XYZ_test key in SUPABASE_SECRET_KEYS', 'Safe fallback'),
    'Safe fallback'
  )
})

test('Modern key resolver parses SUPABASE_PUBLISHABLE_KEYS & SUPABASE_SECRET_KEYS JSON maps with safe legacy fallback', () => {
  assert.equal(
    resolveEdgeRuntimeKey(JSON.stringify({ default: 'sb_secret_prod_123', backup: 'sb_secret_bak_456' }), {
      prefix: 'sb_secret_',
      fallbackEnv: 'legacy-sr',
    }),
    'sb_secret_prod_123'
  )
  assert.equal(
    resolveEdgeRuntimeKey(JSON.stringify({ custom: 'sb_publishable_custom_789' }), {
      prefix: 'sb_publishable_',
      fallbackEnv: 'legacy-anon',
    }),
    'sb_publishable_custom_789'
  )
  assert.equal(
    resolveEdgeRuntimeKey('sb_secret_direct_001', { prefix: 'sb_secret_', fallbackEnv: 'legacy-sr' }),
    'sb_secret_direct_001'
  )
  assert.equal(
    resolveEdgeRuntimeKey('not-valid-json', { prefix: 'sb_secret_', fallbackEnv: 'legacy-sr' }),
    'legacy-sr'
  )
  assert.equal(
    resolveEdgeRuntimeKey(undefined, { prefix: 'sb_secret_', fallbackEnv: '' }),
    null
  )
})
