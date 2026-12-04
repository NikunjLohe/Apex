import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'

import { handleDeleteMemberRequest } from '../../supabase/functions/_shared/deleteMemberHandler.js'
import { createIdempotencyStore } from '../../supabase/functions/_shared/security.js'

const IDS = {
  superAdmin: '11111111-1111-4111-8111-111111111111',
  otherSuperAdmin: '11111111-1111-4111-8111-111111111112',
  regularAdmin: '22222222-2222-4222-8222-222222222222',
  swami6: '33333333-3333-4333-8333-333333333333',
  targetClean: '44444444-4444-4444-8444-444444444444',
  targetChild: '55555555-5555-4555-8555-555555555555',
  orphanProfile: '66666666-6666-4666-8666-666666666666',
  missingUid: '99999999-9999-4999-8999-999999999999',
}

function makeRequest(body, { token = null, method = 'POST', idempotencyKey = null } = {}) {
  const headers = new Headers({
    'content-type': 'application/json',
    origin: 'https://www.apexmultisolutions.in',
  })
  if (token) headers.set('authorization', `Bearer ${token}`)
  if (idempotencyKey) headers.set('x-idempotency-key', idempotencyKey)

  return new Request('https://qiqjclgmetycxfjeozvm.supabase.co/functions/v1/delete-member', {
    method,
    headers,
    body: method === 'POST' ? JSON.stringify(body) : undefined,
  })
}

function createDeleteHarness({
  adminSessions = [],
  customers = [],
  policies = [],
  payments = [],
  commissionLedger = [],
  payouts = [],
  mfaRecords = [],
  cmdRecords = [],
  extraProfiles = [],
  cascadeOnAuthDelete = true,
  failAuthDelete = null,
  failProfileDelete = null,
} = {}) {
  const tokens = new Map([
    ['tok-super-admin', IDS.superAdmin],
    ['tok-regular-admin', IDS.regularAdmin],
    ['tok-swami6', IDS.swami6],
  ])

  const authUsers = new Map([
    [IDS.superAdmin, { id: IDS.superAdmin, email: 'apex@admin.com' }],
    [IDS.otherSuperAdmin, { id: IDS.otherSuperAdmin, email: 'sa2@admin.com' }],
    [IDS.regularAdmin, { id: IDS.regularAdmin, email: 'admin@apex.local' }],
    [IDS.swami6, { id: IDS.swami6, email: 'sm00006@apex.local' }],
    [IDS.targetClean, { id: IDS.targetClean, email: 'jj00008@apex.local' }],
  ])

  const profiles = new Map([
    [
      IDS.superAdmin,
      {
        id: IDS.superAdmin,
        name: 'Apex Administrator',
        email: 'apex@admin.com',
        sponsor_code: 'APEX001',
        sponsor_id: null,
        rank: 18,
        role: 'super_admin',
        status: 'active',
        is_admin: true,
        is_super_admin: true,
      },
    ],
    [
      IDS.otherSuperAdmin,
      {
        id: IDS.otherSuperAdmin,
        name: 'Secondary Super Admin',
        email: 'sa2@admin.com',
        sponsor_code: 'APEX002',
        sponsor_id: null,
        rank: 18,
        role: 'super_admin',
        status: 'active',
        is_admin: true,
        is_super_admin: true,
      },
    ],
    [
      IDS.regularAdmin,
      {
        id: IDS.regularAdmin,
        name: 'Regular Admin',
        email: 'admin@apex.local',
        sponsor_code: 'ADM001',
        sponsor_id: null,
        rank: 15,
        role: 'admin',
        status: 'active',
        is_admin: true,
        is_super_admin: false,
      },
    ],
    [
      IDS.swami6,
      {
        id: IDS.swami6,
        name: 'Swami 6',
        email: 'sm00006@apex.local',
        sponsor_code: 'SM00006',
        sponsor_id: null,
        rank: 13,
        role: 'agent',
        status: 'active',
        is_admin: false,
        is_super_admin: false,
      },
    ],
    [
      IDS.targetClean,
      {
        id: IDS.targetClean,
        name: 'Sandip Sitaram Dike',
        email: 'jj00008@apex.local',
        sponsor_code: 'JJ00008',
        sponsor_id: IDS.swami6,
        rank: 5,
        role: 'agent',
        status: 'active',
        is_admin: false,
        is_super_admin: false,
      },
    ],
    [
      IDS.orphanProfile,
      {
        id: IDS.orphanProfile,
        name: 'Orphan Member',
        email: 'orphan@apex.local',
        sponsor_code: 'JJ00009',
        sponsor_id: IDS.swami6,
        rank: 1,
        role: 'agent',
        status: 'active',
        is_admin: false,
        is_super_admin: false,
      },
    ],
  ])

  for (const p of extraProfiles) {
    profiles.set(p.id, p)
  }

  const state = {
    authUsers,
    profiles,
    auditLogs: [],
    deletedAuthIds: [],
    deletedProfileIds: [],
  }

  const tables = {
    profiles: () => Array.from(profiles.values()),
    admin_sessions: () => adminSessions,
    customers: () => customers,
    policies: () => policies,
    payments: () => payments,
    commission_ledger: () => commissionLedger,
    payouts: () => payouts,
    agent_mfa_records: () => mfaRecords,
    agent_cmd_records: () => cmdRecords,
  }

  const authClient = {
    auth: {
      async getUser(token) {
        const uid = tokens.get(token)
        if (!uid) return { data: { user: null }, error: { message: 'Invalid JWT' } }
        return { data: { user: authUsers.get(uid) }, error: null }
      },
    },
  }

  const serviceClient = {
    auth: {
      admin: {
        async getUserById(uid) {
          const u = authUsers.get(uid)
          if (!u) return { data: { user: null }, error: { status: 404, message: 'User not found' } }
          return { data: { user: u }, error: null }
        },
        async deleteUser(uid) {
          if (failAuthDelete) return { data: null, error: failAuthDelete }
          state.deletedAuthIds.push(uid)
          authUsers.delete(uid)
          if (cascadeOnAuthDelete) {
            profiles.delete(uid)
          }
          return { data: { user: null }, error: null }
        },
      },
    },
    from(tableName) {
      const filters = []
      let op = 'select'
      let limitVal = null
      let wantCount = false

      const execute = async () => {
        if (op === 'delete') {
          if (tableName === 'profiles') {
            if (failProfileDelete) return { data: null, error: failProfileDelete }
            for (const f of filters) {
              if (f.col === 'id') {
                profiles.delete(f.val)
                state.deletedProfileIds.push(f.val)
              }
            }
          }
          return { data: [], error: null }
        }

        const getter = tables[tableName]
        const rows = getter ? getter() : []
        const matched = rows.filter((r) => filters.every((f) => r[f.col] === f.val))
        const total = matched.length
        const sliced = limitVal !== null ? matched.slice(0, limitVal) : matched
        return { data: sliced, count: wantCount ? total : null, error: null }
      }

      const builder = {
        select(_cols, opts) {
          op = 'select'
          wantCount = Boolean(opts?.count)
          return builder
        },
        delete() {
          op = 'delete'
          return builder
        },
        insert(rows) {
          if (tableName === 'audit_logs') {
            state.auditLogs.push(...rows)
          }
          return Promise.resolve({ data: rows, error: null })
        },
        eq(col, val) {
          filters.push({ col, val })
          return builder
        },
        limit(n) {
          limitVal = n
          return builder
        },
        async maybeSingle() {
          const res = await execute()
          return { data: res.data[0] || null, error: res.error }
        },
        then(resolve, reject) {
          return execute().then(resolve, reject)
        },
      }
      return builder
    },
  }

  return { authClient, serviceClient, state }
}

// ============================================================================
// 1. delete-member Edge Function Security & Integrity Tests
// ============================================================================

test('delete-member rejects unauthenticated, non-super-admin, impersonating, self, and super-admin targets', async () => {
  const store = createIdempotencyStore()
  const h = createDeleteHarness()

  // Missing token -> 401
  const rNoAuth = await handleDeleteMemberRequest(
    makeRequest({ targetUid: IDS.targetClean }),
    { authClient: h.authClient, serviceClient: h.serviceClient, idempotencyStore: store }
  )
  assert.equal(rNoAuth.status, 401)

  // Non-admin agent -> 403 SUPER_ADMIN_ONLY
  const rAgent = await handleDeleteMemberRequest(
    makeRequest({ targetUid: IDS.targetClean }, { token: 'tok-swami6' }),
    { authClient: h.authClient, serviceClient: h.serviceClient, idempotencyStore: store }
  )
  assert.equal(rAgent.status, 403)
  assert.equal((await rAgent.json()).code, 'SUPER_ADMIN_ONLY')

  // Regular Admin (non-Super Admin) -> 403 SUPER_ADMIN_ONLY
  const rAdmin = await handleDeleteMemberRequest(
    makeRequest({ targetUid: IDS.targetClean }, { token: 'tok-regular-admin' }),
    { authClient: h.authClient, serviceClient: h.serviceClient, idempotencyStore: store }
  )
  assert.equal(rAdmin.status, 403)
  assert.equal((await rAdmin.json()).code, 'SUPER_ADMIN_ONLY')

  // Self deletion -> 403 SELF_DELETE_FORBIDDEN
  const rSelf = await handleDeleteMemberRequest(
    makeRequest({ targetUid: IDS.superAdmin }, { token: 'tok-super-admin' }),
    { authClient: h.authClient, serviceClient: h.serviceClient, idempotencyStore: store }
  )
  assert.equal(rSelf.status, 403)
  assert.equal((await rSelf.json()).code, 'SELF_DELETE_FORBIDDEN')

  // Deleting another Super Admin -> 403 SUPER_ADMIN_DELETE_FORBIDDEN
  const rOtherSa = await handleDeleteMemberRequest(
    makeRequest({ targetUid: IDS.otherSuperAdmin }, { token: 'tok-super-admin' }),
    { authClient: h.authClient, serviceClient: h.serviceClient, idempotencyStore: store }
  )
  assert.equal(rOtherSa.status, 403)
  assert.equal((await rOtherSa.json()).code, 'SUPER_ADMIN_DELETE_FORBIDDEN')

  // Invalid UUID -> 400 INVALID_TARGET_UID
  const rBadId = await handleDeleteMemberRequest(
    makeRequest({ targetUid: '' }, { token: 'tok-super-admin' }),
    { authClient: h.authClient, serviceClient: h.serviceClient, idempotencyStore: store }
  )
  assert.equal(rBadId.status, 400)
  assert.equal((await rBadId.json()).code, 'INVALID_TARGET_UID')

  // Missing member -> 404 TARGET_NOT_FOUND
  const rMissing = await handleDeleteMemberRequest(
    makeRequest({ targetUid: IDS.missingUid }, { token: 'tok-super-admin' }),
    { authClient: h.authClient, serviceClient: h.serviceClient, idempotencyStore: store }
  )
  assert.equal(rMissing.status, 404)
  assert.equal((await rMissing.json()).code, 'TARGET_NOT_FOUND')

  // Impersonating Super Admin -> 403 IMPERSONATION_READ_ONLY
  const hImp = createDeleteHarness({
    adminSessions: [
      {
        admin_id: IDS.superAdmin,
        viewing_as_id: IDS.swami6,
        is_read_only: true,
        expires_at: new Date(Date.now() + 600_000).toISOString(),
      },
    ],
  })
  const rImp = await handleDeleteMemberRequest(
    makeRequest({ targetUid: IDS.targetClean }, { token: 'tok-super-admin' }),
    { authClient: hImp.authClient, serviceClient: hImp.serviceClient, idempotencyStore: store }
  )
  assert.equal(rImp.status, 403)
  assert.equal((await rImp.json()).code, 'IMPERSONATION_READ_ONLY')

  // Verify target member still exists untouched
  assert.equal(h.state.profiles.has(IDS.targetClean), true)
  assert.equal(h.state.authUsers.has(IDS.targetClean), true)
})

test('delete-member blocks deletion when member has downline, policies, customers, payments, commissions, payouts, or locked MFA/CMD records', async () => {
  const store = createIdempotencyStore()
  const nowMs = Date.UTC(2026, 11, 4, 12, 0, 0) // Dec 2026
  const h = createDeleteHarness({
    extraProfiles: [
      {
        id: IDS.targetChild,
        name: 'Child Recruit',
        email: 'child@apex.local',
        sponsor_code: 'JJ00010',
        sponsor_id: IDS.targetClean,
        rank: 1,
        role: 'agent',
        status: 'active',
        is_admin: false,
        is_super_admin: false,
      },
    ],
    customers: [{ id: 'c1', enrolled_by: IDS.targetClean }],
    policies: [{ id: 'p1', agent_id: IDS.targetClean }, { id: 'p2', agent_id: IDS.targetClean }],
    payments: [{ id: 'pay1', agent_id: IDS.targetClean }],
    commissionLedger: [{ id: 'cl1', agent_id: IDS.targetClean, original_agent_id: IDS.targetClean }],
    payouts: [{ id: 'po1', agent_id: IDS.targetClean }],
    mfaRecords: [{ id: 'm1', agent_id: IDS.targetClean, month: 11, year: 2026, is_locked: true, total_mfa_business: 10000 }],
    cmdRecords: [{ id: 'cmd1', agent_id: IDS.targetClean, is_locked: false, total_cmd_business: 50000 }],
  })

  const res = await handleDeleteMemberRequest(
    makeRequest({ targetUid: IDS.targetClean }, { token: 'tok-super-admin' }),
    { authClient: h.authClient, serviceClient: h.serviceClient, idempotencyStore: store, nowMs }
  )
  assert.equal(res.status, 409)
  const body = await res.json()
  assert.equal(body.code, 'MEMBER_HAS_LINKED_RECORDS')
  assert.deepEqual(body.blockers, {
    downline: 1,
    customers: 1,
    policies: 2,
    payments: 1,
    commissions: 1,
    payouts: 1,
    mfaRecords: 1,
    cmdRecords: 1,
  })
  assert.match(body.error, /1 downline agent/)
  assert.match(body.error, /2 policies/)
  assert.match(body.error, /Inactive/i)
  assert.equal(h.state.deletedAuthIds.length, 0)
  assert.equal(h.state.profiles.has(IDS.targetClean), true)
})

test('delete-member permanently deletes clean member (Auth + Profile), allows unlocked $0 current-month MFA/CMD rows, logs audit, and honors idempotency', async () => {
  const store = createIdempotencyStore()
  const nowMs = Date.UTC(2026, 11, 4, 12, 0, 0) // Dec 2026
  const h = createDeleteHarness({
    mfaRecords: [{ id: 'm-zero', agent_id: IDS.targetClean, month: 12, year: 2026, is_locked: false, total_mfa_business: 0 }],
    cmdRecords: [{ id: 'cmd-zero', agent_id: IDS.targetClean, is_locked: false, total_cmd_business: 0 }],
  })

  const req1 = makeRequest(
    { targetUid: IDS.targetClean },
    { token: 'tok-super-admin', idempotencyKey: 'dm_test_001' }
  )
  const res1 = await handleDeleteMemberRequest(req1, {
    authClient: h.authClient,
    serviceClient: h.serviceClient,
    idempotencyStore: store,
    nowMs,
  })
  assert.equal(res1.status, 200)
  const body1 = await res1.json()
  assert.equal(body1.success, true)
  assert.equal(body1.deletedUid, IDS.targetClean)
  assert.equal(body1.sponsorCode, 'JJ00008')
  assert.equal(h.state.authUsers.has(IDS.targetClean), false)
  assert.equal(h.state.profiles.has(IDS.targetClean), false)
  assert.equal(h.state.deletedAuthIds.length, 1)
  assert.equal(h.state.auditLogs.length, 1)
  assert.equal(h.state.auditLogs[0].type, 'MEMBER_DELETED')
  assert.equal(h.state.auditLogs[0].target_uid, IDS.targetClean)

  // Replay with same idempotency key returns cached 200 without attempting another delete
  const req2 = makeRequest(
    { targetUid: IDS.targetClean },
    { token: 'tok-super-admin', idempotencyKey: 'dm_test_001' }
  )
  const res2 = await handleDeleteMemberRequest(req2, {
    authClient: h.authClient,
    serviceClient: h.serviceClient,
    idempotencyStore: store,
    nowMs,
  })
  assert.equal(res2.status, 200)
  assert.equal(h.state.deletedAuthIds.length, 1)
})

test('delete-member cleans up orphan profiles (absent from Auth) and never leaks PostgreSQL constraint text on failure', async () => {
  const store = createIdempotencyStore()

  // Orphan profile -> deleted directly from public.profiles
  const hOrphan = createDeleteHarness()
  const rOrphan = await handleDeleteMemberRequest(
    makeRequest({ targetUid: IDS.orphanProfile }, { token: 'tok-super-admin' }),
    { authClient: hOrphan.authClient, serviceClient: hOrphan.serviceClient, idempotencyStore: store }
  )
  assert.equal(rOrphan.status, 200)
  assert.equal(hOrphan.state.profiles.has(IDS.orphanProfile), false)
  assert.deepEqual(hOrphan.state.deletedProfileIds, [IDS.orphanProfile])

  // Raw DB FK error -> sanitized 409 with zero raw Postgres leakage
  const hFk = createDeleteHarness({
    failAuthDelete: {
      message: 'update or delete on table "profiles" violates foreign key constraint "policies_agent_id_fkey" on relation "public.policies"',
    },
  })
  const rFk = await handleDeleteMemberRequest(
    makeRequest({ targetUid: IDS.targetClean }, { token: 'tok-super-admin' }),
    { authClient: hFk.authClient, serviceClient: hFk.serviceClient, idempotencyStore: store }
  )
  assert.equal(rFk.status, 409)
  const fkBody = await rFk.json()
  assert.equal(fkBody.code, 'MEMBER_DELETE_BLOCKED')
  assert.doesNotMatch(JSON.stringify(fkBody), /policies_agent_id_fkey|relation\s+"|public\.|violates\s+/i)
})

// ============================================================================
// 2. Member Edit UUID Sanitization & UI Regression Checks
// ============================================================================

test('profiles.js updateProfile normalizes empty UUID strings to null and maps sponsor_id & is_super_admin cleanly', () => {
  const profilesSrc = fs.readFileSync(
    path.resolve(process.cwd(), 'src/lib/supabase/profiles.js'),
    'utf8'
  )
  assert.match(profilesSrc, /function toNullableUuid\(value\)/)
  assert.match(profilesSrc, /patch\.branch_id = toNullableUuid\(updates\.branchId\)/)
  assert.match(profilesSrc, /patch\.sponsor_id = toNullableUuid\(rawSponsor\)/)
  assert.match(profilesSrc, /patch\.is_super_admin = Boolean\(updates\.isSuperAdmin\)/)

  const adminSrc = fs.readFileSync(
    path.resolve(process.cwd(), 'src/lib/admin.js'),
    'utf8'
  )
  assert.match(adminSrc, /export async function deleteMember\(targetUid\)/)
  assert.match(adminSrc, /invokePrivilegedFunction\(\s*'delete-member'/)
  assert.match(adminSrc, /cleanData\.branchId =/)

  const modalSrc = fs.readFileSync(
    path.resolve(process.cwd(), 'src/components/MemberModal.jsx'),
    'utf8'
  )
  assert.match(modalSrc, /onSubmit=\{handleSubmit\(submit, onInvalid\)\}/)
  assert.match(modalSrc, /cleanForm\.branchId =/)
  assert.match(modalSrc, /disabled=\{saving \|\| cannotRecruit \|\| Boolean\(sponsorCodeInputVal\?\.trim\(\) && !selectedSponsor\)\}/)

  const membersSrc = fs.readFileSync(
    path.resolve(process.cwd(), 'src/pages/admin/Members.jsx'),
    'utf8'
  )
  assert.match(membersSrc, /import \{ deleteMember \} from '\.\.\/\.\.\/lib\/admin'/)
  assert.match(membersSrc, /const canDeleteMember =/)
  assert.match(membersSrc, /Delete Member Confirmation Modal/)
})
