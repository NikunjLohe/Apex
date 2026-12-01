import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'

const MIGRATION_PATH = new URL('../../supabase/migrations/20261204_rls_and_rpc_security_hardening.sql', import.meta.url)
const MIGRATION_SQL = fs.readFileSync(MIGRATION_PATH, 'utf8')

// ============================================================================
// 1. SQL MIGRATION STATIC STRUCTURAL & SECURITY INTEGRITY CHECKS
// ============================================================================

test('20261204 migration is transaction-wrapped, balanced, and contains zero broad USING(true) or live data mutations', () => {
  assert.match(MIGRATION_SQL, /^\s*BEGIN;/m)
  assert.match(MIGRATION_SQL, /^\s*COMMIT;\s*$/m)

  // Balanced $$ dollar quotes
  const dollarQuotes = MIGRATION_SQL.match(/\$\$/g) || []
  assert.equal(dollarQuotes.length % 2, 0, 'Unbalanced $$ dollar-quote blocks in SQL migration')

  const sqlWithoutComments = MIGRATION_SQL.replace(/--.*$/gm, '')

  // No broad USING (true) or WITH CHECK (true) policies in actual SQL statements
  assert.doesNotMatch(sqlWithoutComments, /USING\s*\(\s*true\s*\)/i)
  assert.doesNotMatch(sqlWithoutComments, /WITH\s+CHECK\s*\(\s*true\s*\)/i)

  // Does NOT blindly drop preserved existing legitimate policies
  assert.doesNotMatch(MIGRATION_SQL, /DROP POLICY.*"Users can view own profile"/i)
  assert.doesNotMatch(MIGRATION_SQL, /DROP POLICY.*"Agents and admins can view enrolled customers"/i)
  assert.doesNotMatch(MIGRATION_SQL, /DROP POLICY.*"Agents and admins can insert customers"/i)
  assert.doesNotMatch(MIGRATION_SQL, /DROP POLICY.*"Agents can view own policies, admins can view all"/i)
  assert.doesNotMatch(MIGRATION_SQL, /DROP POLICY.*"Agents and admins can insert policies"/i)
  assert.doesNotMatch(MIGRATION_SQL, /DROP POLICY.*admin_sessions/i)
  assert.doesNotMatch(MIGRATION_SQL, /DROP POLICY.*mfa_/i)
  assert.doesNotMatch(MIGRATION_SQL, /DROP POLICY.*agent_cmd_/i)

  // Does NOT alter JJ sequence, paid-payout immutability trigger, or production data rows
  assert.doesNotMatch(sqlWithoutComments, /agent_jj_code_seq/i)
  assert.doesNotMatch(sqlWithoutComments, /DROP TRIGGER.*trg_payouts_paid_immutability/i)
  assert.doesNotMatch(sqlWithoutComments, /DROP TRIGGER.*trg_profiles_assign_jj_code/i)
  assert.doesNotMatch(sqlWithoutComments, /TRUNCATE\s+TABLE/i)
  assert.doesNotMatch(sqlWithoutComments, /DELETE\s+FROM\s+public\.(profiles|payouts|payments|policies|customers|commission_master|plans_master|counters)/i)
})

test('20261204 migration revokes anon/internal RPC leaks and pins search_path on every SECURITY DEFINER function', () => {
  // Every SECURITY DEFINER function in the migration must pin search_path
  const fnBlocks = MIGRATION_SQL.split(/CREATE OR REPLACE FUNCTION\s+/i).slice(1)
  assert.ok(fnBlocks.length >= 8, `Expected >= 8 functions in migration, found ${fnBlocks.length}`)
  for (const block of fnBlocks) {
    const header = block.split(/AS\s+\$\$/i)[0]
    if (/SECURITY DEFINER/i.test(header)) {
      assert.match(header, /SET search_path\s*=\s*public,\s*pg_temp/i, `Missing pinned search_path in: ${header.slice(0, 120)}`)
    }
  }

  // Active status enforced in role helpers
  assert.match(MIGRATION_SQL, /FUNCTION public\.is_admin\(\)[\s\S]*?LOWER\(COALESCE\(status::TEXT, ''\)\) = 'active'/i)
  assert.match(MIGRATION_SQL, /FUNCTION public\.is_super_admin\(\)[\s\S]*?LOWER\(COALESCE\(status::TEXT, ''\)\) = 'active'/i)

  // Internal MFA functions & legacy SM/KB allocators revoked from PUBLIC, anon, authenticated
  for (const fn of [
    'ensure_agent_mfa_record',
    'recalculate_agent_mfa_month',
    'recalculate_cascading_mfa_month',
    'sync_policy_mfa_contribution',
    'sync_policy_mfa_contribution_ex',
    'get_next_sm_agent_code',
    'get_next_kb_agent_code',
    'trg_profiles_protect_privileged_fields',
  ]) {
    assert.match(
      MIGRATION_SQL,
      new RegExp(`REVOKE ALL ON FUNCTION public\\.${fn}\\([^)]*\\) FROM PUBLIC, anon, authenticated;`, 'i'),
      `Expected full revoke on internal/legacy function ${fn}`
    )
  }

  // Financial tables granted SELECT-only (zero direct client write privileges)
  for (const tbl of ['payments', 'receipts', 'commission_ledger', 'payouts', 'counters']) {
    assert.match(MIGRATION_SQL, new RegExp(`REVOKE ALL ON TABLE public\\.${tbl} FROM PUBLIC, anon, authenticated;`, 'i'))
    assert.match(MIGRATION_SQL, new RegExp(`GRANT SELECT ON TABLE public\\.${tbl} TO authenticated;`, 'i'))
    assert.doesNotMatch(MIGRATION_SQL, new RegExp(`GRANT [^;]*(INSERT|UPDATE|DELETE|TRUNCATE)[^;]*ON TABLE public\\.${tbl} TO (anon|authenticated)`, 'i'))
  }

  // Agent ID login RPC preserved for anon & authenticated
  assert.match(MIGRATION_SQL, /GRANT EXECUTE ON FUNCTION public\.resolve_agent_login_email\(TEXT\) TO anon, authenticated;/i)
})

// ============================================================================
// 2. ISOLATED LOGIC VERIFICATION FOR FINANCIAL RPCs & PROFILE GUARD
// ============================================================================

function simulateProfileGuard({ caller, isImpersonating = false, oldRow, newRow }) {
  if (!caller) return { ok: false, error: 'Authentication required' }
  if (isImpersonating) return { ok: false, error: 'READ-ONLY impersonation' }
  const isActive = caller.status === 'active'
  const isSa = isActive && (caller.is_super_admin || caller.role === 'super_admin')
  const isAdm = isSa || (isActive && (caller.is_admin || caller.role === 'admin'))

  if (newRow.email !== oldRow.email) return { ok: false, error: 'Email updates must use update-member-email' }
  if (newRow.sponsor_code !== oldRow.sponsor_code) return { ok: false, error: 'Agent ID immutable' }

  if (!isAdm) {
    if (oldRow.id !== caller.id) return { ok: false, error: 'Cannot update another user' }
    for (const k of ['rank', 'role', 'is_admin', 'is_super_admin', 'status', 'sponsor_id', 'branch_id', 'business_volume', 'accumulated_volume']) {
      if (newRow[k] !== oldRow[k]) return { ok: false, error: `Privileged field ${k} blocked` }
    }
    return { ok: true }
  }
  if (!isSa) {
    if (oldRow.is_super_admin || oldRow.role === 'super_admin') return { ok: false, error: 'Cannot modify Super Admin' }
    if (newRow.is_super_admin || newRow.role === 'super_admin') return { ok: false, error: 'Cannot grant Super Admin' }
  } else if (oldRow.id === caller.id && (!newRow.is_super_admin || newRow.status !== 'active')) {
    return { ok: false, error: 'Cannot lock out own Super Admin account' }
  }
  if (newRow.rank < 1 || newRow.rank > 18) return { ok: false, error: 'Invalid rank' }
  return { ok: true }
}

function simulatePayoutTransition({ caller, isImpersonating = false, payout, nextStatus }) {
  if (!caller) return { ok: false, error: 'Authentication required' }
  if (isImpersonating) return { ok: false, error: 'READ-ONLY' }
  const isAdmin = caller.status === 'active' && (caller.is_admin || caller.is_super_admin)
  if (!isAdmin) return { ok: false, error: 'Unauthorized' }
  if (!['approved', 'paid'].includes(nextStatus)) return { ok: false, error: 'Invalid target status' }
  if (payout.status === 'paid') return { ok: false, error: 'IMMUTABLE: Paid payouts cannot be modified.' }
  if (Number(payout.net_amount) < 100) return { ok: false, error: 'Below ₹100 minimum payout' }
  if (payout.status === nextStatus) return { ok: true, idempotent: true, status: payout.status }
  if (nextStatus === 'approved' && payout.status !== 'generated') return { ok: false, error: 'Invalid transition' }
  if (nextStatus === 'paid' && payout.status !== 'approved') return { ok: false, error: 'Must approve before paid' }
  return { ok: true, idempotent: false, status: nextStatus }
}

test('Profile guard blocks self-escalation, deactivated admins, cross-user edits, and email drift while allowing valid Admin workflows', () => {
  const superAdmin = { id: 'sa', status: 'active', is_admin: true, is_super_admin: true, role: 'super_admin' }
  const inactiveSa = { id: 'sa-off', status: 'inactive', is_admin: true, is_super_admin: true, role: 'super_admin' }
  const regularAdmin = { id: 'adm', status: 'active', is_admin: true, is_super_admin: false, role: 'admin' }
  const rank1 = { id: 'r1', status: 'active', is_admin: false, is_super_admin: false, role: 'agent', rank: 1 }

  const agentRow = {
    id: 'r1', email: 'jj00001@apex.local', sponsor_code: 'JJ00001', sponsor_id: 'sm6',
    rank: 1, role: 'agent', is_admin: false, is_super_admin: false, status: 'active',
    branch_id: null, business_volume: 0, accumulated_volume: 0, phone: '9000000000',
  }

  // Rank 1 AO attempting privilege escalation -> blocked
  assert.equal(simulateProfileGuard({ caller: rank1, oldRow: agentRow, newRow: { ...agentRow, is_super_admin: true } }).ok, false)
  assert.equal(simulateProfileGuard({ caller: rank1, oldRow: agentRow, newRow: { ...agentRow, rank: 13 } }).ok, false)
  assert.equal(simulateProfileGuard({ caller: rank1, oldRow: agentRow, newRow: { ...agentRow, sponsor_id: 'sa' } }).ok, false)

  // Rank 1 AO updating own phone -> allowed
  assert.equal(simulateProfileGuard({ caller: rank1, oldRow: agentRow, newRow: { ...agentRow, phone: '9111111111' } }).ok, true)

  // Deactivated Super Admin cannot update another member -> blocked
  assert.equal(simulateProfileGuard({ caller: inactiveSa, oldRow: agentRow, newRow: { ...agentRow, rank: 2 } }).ok, false)

  // Regular Admin cannot grant Super Admin -> blocked
  assert.equal(simulateProfileGuard({ caller: regularAdmin, oldRow: agentRow, newRow: { ...agentRow, is_super_admin: true } }).ok, false)

  // Direct email drift blocked even for Super Admin (must use Edge Function)
  assert.equal(simulateProfileGuard({ caller: superAdmin, oldRow: agentRow, newRow: { ...agentRow, email: 'drift@example.com' } }).ok, false)

  // Active Super Admin promoting member rank or toggling status -> allowed
  assert.equal(simulateProfileGuard({ caller: superAdmin, oldRow: agentRow, newRow: { ...agentRow, rank: 2, status: 'inactive' } }).ok, true)

  // Super Admin cannot accidentally lock self out -> blocked
  const saRow = { ...agentRow, id: 'sa', is_super_admin: true, is_admin: true, role: 'super_admin' }
  assert.equal(simulateProfileGuard({ caller: superAdmin, oldRow: saRow, newRow: { ...saRow, status: 'inactive' } }).ok, false)
})

test('Payout transition state machine enforces generated -> approved -> paid, idempotency, ₹100 minimum, and paid immutability', () => {
  const admin = { id: 'sa', status: 'active', is_admin: true, is_super_admin: true }
  const inactiveAdmin = { id: 'sa-off', status: 'inactive', is_admin: true, is_super_admin: true }
  const agent = { id: 'ag', status: 'active', is_admin: false, is_super_admin: false }

  const genPayout = { id: 'p1', status: 'generated', net_amount: 450 }
  const appPayout = { id: 'p2', status: 'approved', net_amount: 450 }
  const paidPayout = { id: 'p3', status: 'paid', net_amount: 450 }
  const tinyPayout = { id: 'p4', status: 'generated', net_amount: 90 }

  // Non-admin & inactive admin blocked
  assert.equal(simulatePayoutTransition({ caller: agent, payout: genPayout, nextStatus: 'approved' }).ok, false)
  assert.equal(simulatePayoutTransition({ caller: inactiveAdmin, payout: genPayout, nextStatus: 'approved' }).ok, false)
  assert.equal(simulatePayoutTransition({ caller: admin, isImpersonating: true, payout: genPayout, nextStatus: 'approved' }).ok, false)

  // Cannot skip generated -> paid
  assert.equal(simulatePayoutTransition({ caller: admin, payout: genPayout, nextStatus: 'paid' }).ok, false)
  // Valid generated -> approved
  assert.equal(simulatePayoutTransition({ caller: admin, payout: genPayout, nextStatus: 'approved' }).status, 'approved')
  // Idempotent approved -> approved
  const idem = simulatePayoutTransition({ caller: admin, payout: appPayout, nextStatus: 'approved' })
  assert.equal(idem.ok, true)
  assert.equal(idem.idempotent, true)
  // Valid approved -> paid
  assert.equal(simulatePayoutTransition({ caller: admin, payout: appPayout, nextStatus: 'paid' }).status, 'paid')
  // Paid payout is strictly immutable (PD64226 protection)
  assert.equal(simulatePayoutTransition({ caller: admin, payout: paidPayout, nextStatus: 'paid' }).ok, false)
  assert.equal(simulatePayoutTransition({ caller: admin, payout: paidPayout, nextStatus: 'approved' }).ok, false)
  // Below ₹100 blocked
  assert.equal(simulatePayoutTransition({ caller: admin, payout: tinyPayout, nextStatus: 'approved' }).ok, false)
})

test('Payment recording & reversal guards enforce policy ownership, server-side amount matching, duplicate protection, and allocated-commission protection', () => {
  // Verify exact server-side guards exist in SQL migration for both RPCs
  assert.match(MIGRATION_SQL, /Unauthorized: you can only record payments for your own or downline policies/)
  assert.match(MIGRATION_SQL, /Invalid RD installment amount for policy/)
  assert.match(MIGRATION_SQL, /Invalid deposit amount for policy/)
  assert.match(MIGRATION_SQL, /Duplicate collection is blocked/)
  assert.match(MIGRATION_SQL, /AT TIME ZONE 'Asia\/Kolkata'/)
  assert.match(MIGRATION_SQL, /LEAST\(v_term_years, GREATEST\(1, CEIL\(v_installment_number::NUMERIC \/ 12\.0\)::INT\)\)/)

  assert.match(MIGRATION_SQL, /This payment has already been reversed/)
  assert.match(MIGRATION_SQL, /linked commission entry\(ies\) are already allocated or paid/)
  assert.match(MIGRATION_SQL, /DELETE FROM public\.commission_ledger[\s\S]*?payout_id IS NULL/)

  // F1: FD & Pension non-RD policies MUST use v_term_years (NOT hardcoded 1) so 2Y–5Y plans never underpay
  assert.match(MIGRATION_SQL, /IF v_is_rd THEN[\s\S]*?ELSE\s+v_policy_year := v_term_years;/i)
  assert.doesNotMatch(MIGRATION_SQL, /IF v_is_rd THEN[\s\S]{0,250}ELSE\s+v_policy_year := 1;/i)

  // F2: RLS policies on payments & receipts MUST use non-throwing is_in_my_downline (never throwing get_downline)
  const rlsSection = MIGRATION_SQL.slice(
    MIGRATION_SQL.indexOf('-- SECTION 5:'),
    MIGRATION_SQL.indexOf('-- SECTION 6:')
  )
  assert.match(rlsSection, /CREATE POLICY "payments_select_policy"[\s\S]*?public\.is_in_my_downline\(agent_id\)/i)
  assert.match(rlsSection, /CREATE POLICY "receipts_select_policy"[\s\S]*?public\.is_in_my_downline\(pay\.agent_id\)/i)
  assert.doesNotMatch(rlsSection, /public\.get_downline\(/i)

  // F3: LIFO RD reversal guard + non-RD next_due_date branching + canonical lock order (F9)
  assert.match(MIGRATION_SQL, /Reverse the latest completed installment first/)
  assert.match(MIGRATION_SQL, /IF v_is_rd AND v_new_policy_status <> 'matured'::public\.policy_status_enum THEN/)
  const revFn = MIGRATION_SQL.slice(
    MIGRATION_SQL.indexOf('FUNCTION public.reverse_payment_admin'),
    MIGRATION_SQL.indexOf('FUNCTION public.update_payout_status_admin')
  )
  assert.ok(
    revFn.indexOf('FROM public.policies WHERE id = v_payment_policy_id FOR UPDATE') <
      revFn.indexOf('FROM public.payments WHERE id = p_payment_id FOR UPDATE'),
    'reverse_payment_admin must lock policies before payments (canonical lock order)'
  )

  // F4: Profile trigger blocks regular Admin is_admin/role changes, direct volume mutations, self-sponsorship, and cycles
  assert.match(MIGRATION_SQL, /only a Super Admin can grant or revoke Admin roles/)
  assert.match(MIGRATION_SQL, /business volume metrics cannot be modified directly/)
  assert.match(MIGRATION_SQL, /an agent cannot sponsor themselves/)
  assert.match(MIGRATION_SQL, /would create a sponsorship cycle/)

  // F5: Zero/missing fd_amount explicitly rejected (no bypass)
  assert.match(MIGRATION_SQL, /does not have a valid configured deposit amount/)

  // F6: Master tables have NO DELETE grant and NO FOR ALL policy
  for (const tbl of ['commission_master', 'plans_master', 'branches', 'system_summaries']) {
    assert.match(MIGRATION_SQL, new RegExp(`GRANT SELECT, INSERT, UPDATE ON TABLE public\\.${tbl} TO authenticated;`, 'i'))
    assert.doesNotMatch(MIGRATION_SQL, new RegExp(`GRANT [^;]*DELETE[^;]*ON TABLE public\\.${tbl} TO (anon|authenticated)`, 'i'))
    assert.doesNotMatch(MIGRATION_SQL, new RegExp(`CREATE POLICY [^;]+ ON public\\.${tbl}\\s+FOR ALL`, 'i'))
  }

  // F7: Audit logs anti-spoofing BEFORE INSERT trigger + strict WITH CHECK (performed_by = auth.uid())
  assert.match(MIGRATION_SQL, /CREATE TRIGGER trg_audit_logs_actor_guard\s+BEFORE INSERT ON public\.audit_logs/i)
  assert.match(MIGRATION_SQL, /CREATE POLICY "audit_logs_auth_insert"[\s\S]*?public\.is_active_user\(\)\s+AND performed_by = auth\.uid\(\)/i)
  assert.match(MIGRATION_SQL, /REVOKE ALL ON FUNCTION public\.trg_audit_logs_enforce_actor\(\) FROM PUBLIC, anon, authenticated;/i)

  // F8: All 4 MFA tables explicitly covered with SELECT-only grants in Section 6A
  for (const tbl of ['agent_mfa_records', 'agent_mfa_contributions', 'agent_mfa_cascading_allocations', 'mfa_hierarchy_issues']) {
    assert.match(MIGRATION_SQL, new RegExp(`REVOKE ALL ON TABLE public\\.${tbl} FROM PUBLIC, anon, authenticated;`, 'i'))
    assert.match(MIGRATION_SQL, new RegExp(`GRANT SELECT ON TABLE public\\.${tbl} TO authenticated;`, 'i'))
  }
})

// ============================================================================
// 3. FRONTEND 4-FILE REGRESSION & ZERO-SERVICE-ROLE CHECKS
// ============================================================================

test('payments.js, payouts.js, GenealogyTree.jsx, and PolicyDetail.jsx enforce RPC-only financial mutations and pure-RLS hierarchy', () => {
  const paymentsSrc = fs.readFileSync(new URL('../../src/lib/supabase/payments.js', import.meta.url), 'utf8')
  const payoutsSrc = fs.readFileSync(new URL('../../src/lib/supabase/payouts.js', import.meta.url), 'utf8')
  const treeSrc = fs.readFileSync(new URL('../../src/components/ui/GenealogyTree.jsx', import.meta.url), 'utf8')
  const policyDetailSrc = fs.readFileSync(new URL('../../src/pages/admin/PolicyDetail.jsx', import.meta.url), 'utf8')

  // payments.js: RPC-only financial writes, zero direct inserts/updates/deletes on financial tables
  assert.match(paymentsSrc, /rpc\(['"]record_payment_and_commission['"]/)
  assert.match(paymentsSrc, /rpc\(['"]reverse_payment_admin['"]/)
  assert.doesNotMatch(paymentsSrc, /\.from\(['"](payments|receipts|commission_ledger|policies)['"]\)[\s\S]{0,80}\.(insert|update|delete)\(/)
  assert.doesNotMatch(paymentsSrc, /adminSupabase|service_role/i)

  // payouts.js: RPC-only payout transitions, no non-existent updated_at/notes columns
  assert.match(payoutsSrc, /rpc\(['"]generate_monthly_payouts['"]/)
  assert.match(payoutsSrc, /rpc\(['"]update_payout_status_admin['"]/)
  assert.doesNotMatch(payoutsSrc, /\.from\(['"]payouts['"]\)[\s\S]{0,80}\.update\(/)
  assert.doesNotMatch(payoutsSrc, /updated_at/)
  assert.doesNotMatch(payoutsSrc, /adminSupabase|service_role/i)

  // GenealogyTree.jsx: pure-RLS hierarchy index via businessAPI.getTeamBusinessBreakdown
  assert.match(treeSrc, /businessAPI\s*\n?\s*\.getTeamBusinessBreakdown/)
  assert.match(treeSrc, /buildHierarchyIndex/)
  assert.doesNotMatch(treeSrc, /adminSupabase|service_role/i)

  // PolicyDetail.jsx: canonical auditAPI.logAuditEvent, zero direct commission_ledger writes or broken audit columns
  assert.match(policyDetailSrc, /auditAPI\.logAuditEvent\(/)
  assert.doesNotMatch(policyDetailSrc, /\.from\(['"]commission_ledger['"]\)[\s\S]{0,80}\.update\(/)
  assert.doesNotMatch(policyDetailSrc, /\.from\(['"]audit_logs['"]\)\s*\.insert\(/)
  assert.doesNotMatch(policyDetailSrc, /adminSupabase|service_role/i)
})
