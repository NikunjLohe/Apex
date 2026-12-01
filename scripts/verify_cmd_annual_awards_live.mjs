import assert from 'node:assert/strict'
import { createClient } from '@supabase/supabase-js'
import { adminSupabase } from '../src/lib/supabase/client.js'

const URL = 'https://qiqjclgmetycxfjeozvm.supabase.co'
const ANON =
  'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6InFpcWpjbGdtZXR5Y3hmamVvenZtIiwicm9sZSI6ImFub24iLCJpYXQiOjE3ODk5ODk2MzQsImV4cCI6MjEwNTU2NTYzNH0.oXF7QxSeMp_UInYXNGEnYykLe4esb3RjC6dFBvQZuVk'

const tag = Date.now().toString()
const pass = 'CmdTest@123456!'

const createdUserIds = []
const createdCustomerIds = []
const createdPolicyIds = []

async function createTempUser({ email, name, code, rank = 1, sponsorId = null, isAdmin = false }) {
  const { data: au, error } = await adminSupabase.auth.admin.createUser({
    email,
    password: pass,
    email_confirm: true,
  })
  if (error) throw error
  const uid = au.user.id
  createdUserIds.push(uid)

  const { error: pErr } = await adminSupabase.from('profiles').insert([
    {
      id: uid,
      email,
      name,
      sponsor_code: code,
      sponsor_id: sponsorId,
      rank,
      role: isAdmin ? 'super_admin' : 'agent',
      status: 'active',
      is_admin: isAdmin,
      is_super_admin: isAdmin,
    },
  ])
  if (pErr) throw pErr
  return uid
}

async function main() {
  console.log('=== LIVE DB VERIFICATION: CMD Annual Awards (Indian Financial Year) ===')

  // Baseline production counts before creating synthetic test records
  const getProdCounts = async () => {
    const tables = [
      'profiles',
      'customers',
      'policies',
      'payments',
      'agent_mfa_records',
      'payouts',
      'commission_ledger',
      'agent_cmd_records',
      'agent_cmd_contributions',
    ]
    const res = {}
    for (const t of tables) {
      const { count, error } = await adminSupabase.from(t).select('*', { count: 'exact', head: true })
      if (error) throw error
      res[t] = count
    }
    return res
  }
  const countsBefore = await getProdCounts()
  const mfaBefore = countsBefore.agent_mfa_records
  const payoutsBefore = countsBefore.payouts
  const ledgerBefore = countsBefore.commission_ledger

  const admEmail = `cmd-adm-${tag}@example.com`
  const agEmail = `cmd-ag-${tag}@example.com`
  const otherEmail = `cmd-oth-${tag}@example.com`

  await createTempUser({ email: admEmail, name: 'CMD Test Admin', code: `CA${tag.slice(-5)}`, rank: 18, isAdmin: true })
  const agId = await createTempUser({ email: agEmail, name: 'CMD Test AO', code: `CG${tag.slice(-5)}`, rank: 1 })
  const otherId = await createTempUser({ email: otherEmail, name: 'CMD Test Other', code: `CO${tag.slice(-5)}`, rank: 2 })

  const { data: cust, error: cErr } = await adminSupabase
    .from('customers')
    .insert([{ customer_id: `CC-${tag.slice(-5)}`, name: 'CMD Client', enrolled_by: agId }])
    .select()
    .single()
  if (cErr) throw cErr
  createdCustomerIds.push(cust.id)

  // Create test policies spanning 1Y/2Y/3Y/5Y RD, FD, Pension + cancelled policy
  const { data: pols, error: poErr } = await adminSupabase
    .from('policies')
    .insert([
      { policy_number: `CRD5-${tag.slice(-4)}`, customer_id: cust.id, agent_id: agId, plan_code: 'RD5Y', plan_type: 'RD', policy_year: 5, monthly_amount: 10000, fd_amount: 0, total_paid: 70000, paid_installments: 7, total_installments: 60, status: 'active', start_date: '2026-11-10' },
      { policy_number: `CRD1-${tag.slice(-4)}`, customer_id: cust.id, agent_id: agId, plan_code: 'RD1Y', plan_type: 'RD', policy_year: 1, monthly_amount: 10000, fd_amount: 0, total_paid: 10000, paid_installments: 1, total_installments: 12, status: 'active', start_date: '2026-11-12' },
      { policy_number: `CRD2-${tag.slice(-4)}`, customer_id: cust.id, agent_id: agId, plan_code: 'RD2Y', plan_type: 'RD', policy_year: 2, monthly_amount: 10000, fd_amount: 0, total_paid: 10000, paid_installments: 1, total_installments: 24, status: 'active', start_date: '2026-11-14' },
      { policy_number: `CRD3-${tag.slice(-4)}`, customer_id: cust.id, agent_id: agId, plan_code: 'RD3Y', plan_type: 'RD', policy_year: 3, monthly_amount: 10000, fd_amount: 0, total_paid: 10000, paid_installments: 1, total_installments: 36, status: 'active', start_date: '2026-11-15' },
      { policy_number: `CFD3-${tag.slice(-4)}`, customer_id: cust.id, agent_id: agId, plan_code: 'FD3Y', plan_type: 'FD', policy_year: 3, monthly_amount: 0, fd_amount: 420000, total_paid: 420000, paid_installments: 1, total_installments: 1, status: 'active', start_date: '2026-12-01' },
      { policy_number: `CPN2-${tag.slice(-4)}`, customer_id: cust.id, agent_id: agId, plan_code: 'PENS2Y', plan_type: 'PENS', policy_year: 2, monthly_amount: 0, fd_amount: 40000, total_paid: 40000, paid_installments: 1, total_installments: 1, status: 'active', start_date: '2026-12-02' },
      { policy_number: `CCAN-${tag.slice(-4)}`, customer_id: cust.id, agent_id: agId, plan_code: 'RD5Y', plan_type: 'RD', policy_year: 5, monthly_amount: 50000, fd_amount: 0, total_paid: 50000, paid_installments: 1, total_installments: 60, status: 'cancelled', start_date: '2026-11-18' },
    ])
    .select()
  if (poErr) throw poErr
  pols.forEach((p) => createdPolicyIds.push(p.id))
  const [polRd5, polRd1, polRd2, polRd3, polFd3, polPn2, polCan] = pols

  // Seed payments testing Scenarios A, B, C, D, E:
  // - RD5Y: 5 installments Nov 2026–Mar 2027 (including IST Mar 31 23:59:59 -> FY 2026-27 = 50,000)
  //         + 2 installments Apr 1 00:00:00 IST & May 2027 -> FY 2027-28 = 20,000 (April reset!)
  //         + 1 duplicate installment #1 + 1 reversed + 1 pending + 1 failed (ALL must be ignored!)
  // - RD1Y: ₹10,000 * 25% = ₹2,500
  // - RD2Y: ₹10,000 * 50% = ₹5,000
  // - RD3Y: ₹10,000 * 100% = ₹10,000
  // - FD3Y: ₹420,000 * 100% = ₹420,000 (+ duplicate FD payment ignored!)
  // - PENS2Y: ₹40,000 * 50% = ₹20,000
  // - Cancelled RD5Y: ₹50,000 (ignored!)
  // Total FY 2026-27 CMD Eligible = 50,000 + 2,500 + 5,000 + 10,000 + 420,000 + 20,000 = ₹5,07,500 (>= ₹5,00,000 AO target => ACHIEVED, ₹10,000 reward!)
  // Total FY 2027-28 CMD Eligible = ₹20,000 ONLY (April reset!)
  const payRows = [
    { policy_id: polRd5.id, customer_id: cust.id, agent_id: agId, installment_number: 1, amount: 10000, payment_mode: 'cash', receipt_number: `CR5-1-${tag.slice(-4)}`, paid_date: '2026-11-10T10:00:00Z', status: 'completed' },
    { policy_id: polRd5.id, customer_id: cust.id, agent_id: agId, installment_number: 1, amount: 10000, payment_mode: 'cash', receipt_number: `CR5-1D-${tag.slice(-4)}`, paid_date: '2026-11-11T10:00:00Z', status: 'completed' }, // dup inst #1
    { policy_id: polRd5.id, customer_id: cust.id, agent_id: agId, installment_number: 2, amount: 10000, payment_mode: 'cash', receipt_number: `CR5-2-${tag.slice(-4)}`, paid_date: '2026-12-10T10:00:00Z', status: 'completed' },
    { policy_id: polRd5.id, customer_id: cust.id, agent_id: agId, installment_number: 3, amount: 10000, payment_mode: 'cash', receipt_number: `CR5-3-${tag.slice(-4)}`, paid_date: '2027-01-10T10:00:00Z', status: 'completed' },
    { policy_id: polRd5.id, customer_id: cust.id, agent_id: agId, installment_number: 4, amount: 10000, payment_mode: 'cash', receipt_number: `CR5-4-${tag.slice(-4)}`, paid_date: '2027-02-10T10:00:00Z', status: 'completed' },
    // IST Boundary: 2027-03-31 23:59:59 IST = 2027-03-31T18:29:59Z => FY 2026-27 (March 2027)
    { policy_id: polRd5.id, customer_id: cust.id, agent_id: agId, installment_number: 5, amount: 10000, payment_mode: 'cash', receipt_number: `CR5-5-${tag.slice(-4)}`, paid_date: '2027-03-31T18:29:59Z', status: 'completed' },
    // IST Boundary: 2027-04-01 00:00:00 IST = 2027-03-31T18:30:00Z => FY 2027-28 (April 2027)
    { policy_id: polRd5.id, customer_id: cust.id, agent_id: agId, installment_number: 6, amount: 10000, payment_mode: 'cash', receipt_number: `CR5-6-${tag.slice(-4)}`, paid_date: '2027-03-31T18:30:00Z', status: 'completed' },
    { policy_id: polRd5.id, customer_id: cust.id, agent_id: agId, installment_number: 7, amount: 10000, payment_mode: 'cash', receipt_number: `CR5-7-${tag.slice(-4)}`, paid_date: '2027-05-10T10:00:00Z', status: 'completed' },
    // Invalid payment statuses (must NOT contribute!)
    { policy_id: polRd5.id, customer_id: cust.id, agent_id: agId, installment_number: 8, amount: 10000, payment_mode: 'cash', receipt_number: `CR5-8R-${tag.slice(-4)}`, paid_date: '2026-12-15T10:00:00Z', status: 'refunded' },
    { policy_id: polRd5.id, customer_id: cust.id, agent_id: agId, installment_number: 9, amount: 10000, payment_mode: 'cash', receipt_number: `CR5-9P-${tag.slice(-4)}`, paid_date: '2026-12-16T10:00:00Z', status: 'pending' },
    { policy_id: polRd5.id, customer_id: cust.id, agent_id: agId, installment_number: 10, amount: 10000, payment_mode: 'cash', receipt_number: `CR5-10F-${tag.slice(-4)}`, paid_date: '2026-12-17T10:00:00Z', status: 'failed' },
    // Tenure weights RD1Y, RD2Y, RD3Y
    { policy_id: polRd1.id, customer_id: cust.id, agent_id: agId, installment_number: 1, amount: 10000, payment_mode: 'cash', receipt_number: `CR1-1-${tag.slice(-4)}`, paid_date: '2026-11-12T10:00:00Z', status: 'completed' },
    { policy_id: polRd2.id, customer_id: cust.id, agent_id: agId, installment_number: 1, amount: 10000, payment_mode: 'cash', receipt_number: `CR2-1-${tag.slice(-4)}`, paid_date: '2026-11-14T10:00:00Z', status: 'completed' },
    { policy_id: polRd3.id, customer_id: cust.id, agent_id: agId, installment_number: 1, amount: 10000, payment_mode: 'cash', receipt_number: `CR3-1-${tag.slice(-4)}`, paid_date: '2026-11-15T10:00:00Z', status: 'completed' },
    // FD3Y + duplicate FD payment (FD counts once only!)
    { policy_id: polFd3.id, customer_id: cust.id, agent_id: agId, installment_number: 1, amount: 420000, payment_mode: 'cash', receipt_number: `CF3-1-${tag.slice(-4)}`, paid_date: '2026-12-01T10:00:00Z', status: 'completed' },
    { policy_id: polFd3.id, customer_id: cust.id, agent_id: agId, installment_number: 2, amount: 420000, payment_mode: 'cash', receipt_number: `CF3-2-${tag.slice(-4)}`, paid_date: '2027-04-05T10:00:00Z', status: 'completed' },
    // PENS2Y (50% weight = 20,000)
    { policy_id: polPn2.id, customer_id: cust.id, agent_id: agId, installment_number: 1, amount: 40000, payment_mode: 'cash', receipt_number: `CP2-1-${tag.slice(-4)}`, paid_date: '2026-12-02T10:00:00Z', status: 'completed' },
    // Cancelled policy payment (must be ignored!)
    { policy_id: polCan.id, customer_id: cust.id, agent_id: agId, installment_number: 1, amount: 50000, payment_mode: 'cash', receipt_number: `CC1-1-${tag.slice(-4)}`, paid_date: '2026-11-18T10:00:00Z', status: 'completed' },
  ]
  const { error: pyErr } = await adminSupabase.from('payments').insert(payRows)
  if (pyErr) throw pyErr

  // Sign in authenticated clients (strict RLS + JWT checks)
  const agClient = createClient(URL, ANON, { auth: { persistSession: false, autoRefreshToken: false } })
  const othClient = createClient(URL, ANON, { auth: { persistSession: false, autoRefreshToken: false } })
  const admClient = createClient(URL, ANON, { auth: { persistSession: false, autoRefreshToken: false } })
  await agClient.auth.signInWithPassword({ email: agEmail, password: pass })
  await othClient.auth.signInWithPassword({ email: otherEmail, password: pass })
  await admClient.auth.signInWithPassword({ email: admEmail, password: pass })

  // 1. Sync open FY 2026-27 as agent (only syncs self) & verify idempotency on repeated call
  const { data: sync1, error: s1Err } = await agClient.rpc('sync_cmd_financial_year', { p_fy_start_year: 2026 })
  if (s1Err) throw s1Err
  assert.equal(sync1.success, true)
  assert.equal(sync1.records_synced, 1)

  const { data: sync2, error: s2Err } = await agClient.rpc('sync_cmd_financial_year', { p_fy_start_year: 2026 })
  if (s2Err) throw s2Err
  assert.equal(sync2.success, true)

  // Verify persisted agent_cmd_records row via RLS (agent sees ONLY self!)
  const { data: agRecs, error: recErr } = await agClient.from('agent_cmd_records').select('*').eq('fy_start_year', 2026)
  if (recErr) throw recErr
  assert.equal(agRecs.length, 1, 'Agent RLS must return strictly 1 own CMD record (no duplicates, no other agents)')
  const rec26 = agRecs[0]
  assert.equal(rec26.fy_label, 'FY 2026-27')
  assert.equal(rec26.fy_start_date, '2026-04-01')
  assert.equal(rec26.fy_end_date, '2027-03-31')
  assert.equal(Number(rec26.rank_snapshot), 1)
  assert.equal(rec26.rank_code_snapshot, 'AO')
  assert.equal(Number(rec26.cmd_target_snapshot), 500000)
  assert.equal(Number(rec26.cmd_reward_snapshot), 10000)
  assert.equal(Number(rec26.rd_cmd_business), 67500, 'RD: 50k (5Y 5 inst) + 2.5k (1Y) + 5k (2Y) + 10k (3Y) = 67,500')
  assert.equal(Number(rec26.fd_cmd_business), 420000, 'FD3Y: 420k * 100% = 420,000')
  assert.equal(Number(rec26.pension_cmd_business), 20000, 'PENS2Y: 40k * 50% = 20,000')
  assert.equal(Number(rec26.total_cmd_business), 507500)
  assert.equal(Number(rec26.rd_installments_count), 8, '5 inst on RD5Y + 1 each on RD1Y/RD2Y/RD3Y = 8')
  assert.equal(Number(rec26.remaining_amount), 0)
  assert.equal(Number(rec26.achievement_pct), 101.5)
  assert.equal(rec26.is_qualified, true)
  assert.equal(Number(rec26.reward_earned), 10000)
  assert.equal(rec26.status, 'achieved')
  assert.equal(rec26.award_payout_status, 'eligible')
  assert.equal(rec26.monthly_breakdown.length, 12)
  console.log('✓ Scenarios A, C, D, E (FY 2026-27 SQL persistence, tenure weights, payment integrity & IST boundary) passed!')

  // 2. Scenario B & E: Verify April 1 Reset in FY 2027-28 via read-only SQL compute_agent_cmd_breakdown
  const { data: fy27, error: fy27Err } = await agClient.rpc('compute_agent_cmd_breakdown', {
    p_agent_id: agId,
    p_fy_start_year: 2027,
  })
  if (fy27Err) throw fy27Err
  assert.equal(fy27.fy_label, 'FY 2027-28')
  assert.equal(Number(fy27.total_cmd_business), 20000, 'FY 2027-28 MUST only include Apr 1 00:00 IST (#6) + May (#7) = 20,000 (FD dup ignored, FY26 reset to 0!)')
  assert.equal(Number(fy27.rd_cmd_business), 20000)
  assert.equal(Number(fy27.fd_cmd_business), 0, 'Duplicate FD payment in Apr 2027 MUST NOT double count')
  assert.equal(Number(fy27.rd_installments_count), 2)
  console.log('✓ Scenario B & E (April 1 reset & IST midnight split in Postgres SQL) passed!')

  // 3. Security, Privilege Hardening & RLS Isolation Checks
  const anonClient = createClient(URL, ANON, { auth: { persistSession: false, autoRefreshToken: false } })
  const { error: anonSyncErr } = await anonClient.rpc('sync_cmd_financial_year', { p_fy_start_year: 2026 })
  assert.ok(anonSyncErr, 'anon MUST be denied EXECUTE on sync_cmd_financial_year')
  const { error: anonSlabErr } = await anonClient.rpc('get_cmd_slab_for_rank', { p_rank: 1 })
  assert.ok(anonSlabErr, 'anon MUST be denied EXECUTE on get_cmd_slab_for_rank')
  const { error: anonBreakErr } = await anonClient.rpc('compute_agent_cmd_breakdown', { p_agent_id: agId, p_fy_start_year: 2026 })
  assert.ok(anonBreakErr, 'anon MUST be denied EXECUTE on compute_agent_cmd_breakdown')

  // Internal SECURITY DEFINER helpers MUST NOT be callable by authenticated agents OR admins
  for (const [label, cli] of [['agent', agClient], ['admin', admClient]]) {
    const { error: e1 } = await cli.rpc('ensure_agent_cmd_record', { p_agent_id: agId, p_fy_start_year: 2026 })
    assert.ok(e1, `${label} MUST be denied EXECUTE on internal helper ensure_agent_cmd_record`)
    const { error: e2 } = await cli.rpc('recalculate_agent_cmd_fy', { p_agent_id: agId, p_fy_start_year: 2026 })
    assert.ok(e2, `${label} MUST be denied EXECUTE on internal helper recalculate_agent_cmd_fy`)
    const { error: e3 } = await cli.rpc('is_cmd_fy_closed_or_locked', { p_fy_start_year: 2026, p_agent_id: agId })
    assert.ok(e3, `${label} MUST be denied EXECUTE on internal helper is_cmd_fy_closed_or_locked`)

    // Direct table writes MUST be blocked via explicit REVOKE + RLS
    const { error: w1 } = await cli.from('agent_cmd_records').update({ total_cmd_business: 999999999 }).eq('id', rec26.id)
    assert.ok(w1, `${label} MUST be denied direct UPDATE on agent_cmd_records`)
    const { error: w2 } = await cli.from('agent_cmd_records').delete().eq('id', rec26.id)
    assert.ok(w2, `${label} MUST be denied direct DELETE on agent_cmd_records`)
    const { error: w3 } = await cli.from('agent_cmd_contributions').delete().eq('agent_id', agId)
    assert.ok(w3, `${label} MUST be denied direct DELETE on agent_cmd_contributions`)
  }

  const { error: unauthRpcErr } = await othClient.rpc('compute_agent_cmd_breakdown', { p_agent_id: agId, p_fy_start_year: 2026 })
  assert.ok(unauthRpcErr, 'Unrelated agent MUST be blocked from viewing another agent CMD breakdown')
  const { data: othRows } = await othClient.from('agent_cmd_records').select('id').eq('agent_id', agId)
  assert.equal((othRows || []).length, 0, 'RLS must hide other agent CMD records')
  const { error: nonAdmLockErr } = await agClient.rpc('finalize_cmd_financial_year', { p_fy_start_year: 2026 })
  assert.ok(nonAdmLockErr, 'Non-admin MUST be blocked from finalizing CMD FY')
  const { error: nonAdmPayErr } = await agClient.rpc('update_cmd_award_payout_status', { p_record_id: rec26.id, p_payout_status: 'approved' })
  assert.ok(nonAdmPayErr, 'Non-admin MUST be blocked from approving CMD award payout')

  // Admin payout workflow check (eligible -> approved -> paid)
  const { data: appRes, error: appErr } = await admClient.rpc('update_cmd_award_payout_status', {
    p_record_id: rec26.id,
    p_payout_status: 'approved',
  })
  if (appErr) throw appErr
  assert.equal(appRes.award_payout_status, 'approved')
  const { data: paidRes, error: paidErr } = await admClient.rpc('update_cmd_award_payout_status', {
    p_record_id: rec26.id,
    p_payout_status: 'paid',
  })
  if (paidErr) throw paidErr
  assert.equal(paidRes.award_payout_status, 'paid')
  console.log('✓ Security, privilege revocations, RLS isolation & admin award payout workflow passed!')

  // 3b. Verify live payment trigger auto-sync on open FY 2026-27 (insert + delete)
  const { data: extraPay, error: epErr } = await adminSupabase
    .from('payments')
    .insert([
      {
        policy_id: polRd2.id,
        customer_id: cust.id,
        agent_id: agId,
        installment_number: 2,
        amount: 10000,
        payment_mode: 'cash',
        receipt_number: `CR2-2-${tag.slice(-4)}`,
        paid_date: '2026-12-14T10:00:00Z',
        status: 'completed',
      },
    ])
    .select()
    .single()
  if (epErr) throw epErr
  const { data: recAfterAutoTrig } = await agClient
    .from('agent_cmd_records')
    .select('total_cmd_business, rd_cmd_business, rd_installments_count')
    .eq('id', rec26.id)
    .single()
  assert.equal(Number(recAfterAutoTrig.total_cmd_business), 512500, 'Payment trigger must auto-increment FY 2026-27 CMD by +₹5,000 (RD2Y 50%)')
  assert.equal(Number(recAfterAutoTrig.rd_installments_count), 9)
  await adminSupabase.from('payments').delete().eq('id', extraPay.id)
  const { data: recAfterDelTrig } = await agClient
    .from('agent_cmd_records')
    .select('total_cmd_business, rd_installments_count')
    .eq('id', rec26.id)
    .single()
  assert.equal(Number(recAfterDelTrig.total_cmd_business), 507500, 'Payment DELETE trigger must auto-decrement FY 2026-27 CMD back to ₹5,07,500')
  assert.equal(Number(recAfterDelTrig.rd_installments_count), 8)
  console.log('✓ Live trg_payments_sync_cmd automatic open-FY sync (INSERT & DELETE) passed!')

  // 4. Closed past FY & Future FY protection checks
  const { data: closedSync } = await admClient.rpc('sync_cmd_financial_year', { p_fy_start_year: 2025 })
  assert.equal(closedSync.success, false)
  assert.equal(closedSync.locked, true)
  assert.equal(closedSync.reason, 'closed_fy_locked')

  const { data: futureSync } = await admClient.rpc('sync_cmd_financial_year', { p_fy_start_year: 2027 })
  assert.equal(futureSync.success, false)
  assert.equal(futureSync.future_fy, true)
  assert.equal(futureSync.reason, 'future_fy_not_started')

  // 5. Scenario G: Mid-year rank change MUST NOT rewrite initialized/achieved FY 2026-27 snapshot!
  await adminSupabase.from('profiles').update({ rank: 3 }).eq('id', agId)
  await agClient.rpc('sync_cmd_financial_year', { p_fy_start_year: 2026 })
  const { data: recAfterPromo } = await agClient.from('agent_cmd_records').select('*').eq('agent_id', agId).eq('fy_start_year', 2026).single()
  assert.equal(Number(recAfterPromo.rank_snapshot), 1, 'Mid-year promotion MUST NOT overwrite rank_snapshot')
  assert.equal(Number(recAfterPromo.cmd_target_snapshot), 500000)
  assert.equal(Number(recAfterPromo.reward_earned), 10000)
  assert.equal(recAfterPromo.status, 'achieved')
  console.log('✓ Scenario G (Closed/Future FY guards, RLS isolation & mid-year rank snapshot immutability) passed!')

  // 6. Scenario F: Verify SQL get_cmd_slab_for_rank for ALL 18 ranks (1–10 updated + 11–18 preserved)
  const expectedSlabs = [
    [1, 'AO', 500000, 10000],
    [2, 'AM', 1500000, 15000],
    [3, 'ADM', 2500000, 25000],
    [4, 'DM', 4000000, 40000],
    [5, 'SDM', 6000000, 60000],
    [6, 'CM', 8000000, 80000],
    [7, 'AGM', 12000000, 120000],
    [8, 'GM', 15000000, 150000],
    [9, 'ZM', 20000000, 225000],
    [10, 'ED', 30000000, 350000],
    [11, 'SED', 30000000, 225000],
    [12, 'MD', 40000000, 300000],
    [13, 'CMD', 55000000, 412500],
    [14, 'AVP', 70000000, 525000],
    [15, 'VP', 90000000, 675000],
    [16, 'SVP', 110000000, 550000],
    [17, 'EVP', 150000000, 750000],
    [18, 'MGD', 200000000, 1000000],
  ]
  for (const [r, code, target, reward] of expectedSlabs) {
    const { data: sRows, error: sErr } = await admClient.rpc('get_cmd_slab_for_rank', { p_rank: r })
    if (sErr) throw sErr
    const row = Array.isArray(sRows) ? sRows[0] : sRows
    assert.equal(row.rank_code, code)
    assert.equal(Number(row.cmd_target), target)
    assert.equal(Number(row.cmd_reward), reward)
  }
  console.log('✓ Scenario F (All 18 SQL rank slabs: Ranks 1–10 updated + Ranks 11–18 preserved) passed!')

  // 7. Real production read-only reconciliation check on Shourya Bhise (KB00020)
  //    RD5Y ₹5,000 (100% = 5,000) + RD1Y ₹10,000 (25% = 2,500) => ₹7,500 CMD eligible in FY 2026-27
  const shouryaId = '3dc9f2ff-7118-4b05-9f00-84e82a3fef39'
  const { data: shCmd, error: shErr } = await admClient.rpc('compute_agent_cmd_breakdown', {
    p_agent_id: shouryaId,
    p_fy_start_year: 2026,
  })
  if (shErr) throw shErr
  assert.equal(Number(shCmd.total_cmd_business), 7500, 'Shourya Bhise FY 2026-27 CMD must be ₹7,500 (5k*100% + 10k*25%)')
  assert.equal(Number(shCmd.cmd_target), 500000)
  assert.equal(Number(shCmd.remaining_amount), 492500)

  // Also check agent 8b0d2d62-6856-4d0a-b626-a68963ebc68a (RD1Y ₹5,000 * 2 paid installments in Nov 2026 => ₹2,500 CMD!)
  const { data: rd2InstCmd } = await admClient.rpc('compute_agent_cmd_breakdown', {
    p_agent_id: '8b0d2d62-6856-4d0a-b626-a68963ebc68a',
    p_fy_start_year: 2026,
  })
  assert.equal(Number(rd2InstCmd.total_cmd_business), 2500, '2 paid RD1Y installments of ₹5,000 at 25% = ₹2,500 CMD')
  assert.equal(Number(rd2InstCmd.rd_installments_count), 2)

  // 8. Scenario H: Confirm existing production MFA, payouts, and commission_ledger rows untouched!
  const { count: mfaAfter } = await adminSupabase
    .from('agent_mfa_records')
    .select('*', { count: 'exact', head: true })
    .not('agent_id', 'in', `(${createdUserIds.join(',')})`)
  const { count: payoutsAfter } = await adminSupabase
    .from('payouts')
    .select('*', { count: 'exact', head: true })
    .not('agent_id', 'in', `(${createdUserIds.join(',')})`)
  const { count: ledgerAfter } = await adminSupabase
    .from('commission_ledger')
    .select('*', { count: 'exact', head: true })
    .not('agent_id', 'in', `(${createdUserIds.join(',')})`)
  assert.equal(mfaAfter, mfaBefore, 'Existing production MFA records count must remain unchanged')
  assert.equal(payoutsAfter, payoutsBefore, 'Existing production payouts count must remain unchanged')
  assert.equal(ledgerAfter, ledgerBefore, 'Existing production commission ledger count must remain unchanged')
  console.log('✓ Scenario H (Live production parity & zero MFA/payout/commission regression) passed!')
  return countsBefore
}

let savedCountsBefore = null
main()
  .then((c) => {
    savedCountsBefore = c
  })
  .finally(async () => {
    for (const uid of createdUserIds) {
      await adminSupabase.from('agent_cmd_contributions').delete().eq('agent_id', uid)
      await adminSupabase.from('agent_cmd_records').delete().eq('agent_id', uid)
      await adminSupabase.from('commission_ledger').delete().eq('agent_id', uid)
      await adminSupabase.from('payouts').delete().eq('agent_id', uid)
    }
    for (const pid of createdPolicyIds) {
      await adminSupabase.from('agent_cmd_contributions').delete().eq('policy_id', pid)
      await adminSupabase.from('commission_ledger').delete().eq('policy_id', pid)
      await adminSupabase.from('mfa_hierarchy_issues').delete().eq('policy_id', pid)
      await adminSupabase.from('payments').delete().eq('policy_id', pid)
      await adminSupabase.from('policies').delete().eq('id', pid)
    }
    if (createdCustomerIds.length) {
      await adminSupabase.from('customers').delete().in('id', createdCustomerIds)
    }
    for (const uid of createdUserIds) {
      await adminSupabase.from('audit_logs').delete().eq('target_uid', uid)
      await adminSupabase.from('agent_mfa_records').delete().eq('agent_id', uid)
      await adminSupabase.from('profiles').delete().eq('id', uid)
      await adminSupabase.auth.admin.deleteUser(uid).catch(() => {})
    }
    if (savedCountsBefore) {
      for (const [tbl, expected] of Object.entries(savedCountsBefore)) {
        const { count } = await adminSupabase.from(tbl).select('*', { count: 'exact', head: true })
        assert.equal(count, expected, `Post-cleanup count mismatch on ${tbl}: expected ${expected}, got ${count}`)
      }
      console.log('✓ Post-cleanup row counts match pre-test baseline identically across all 9 tables:', JSON.stringify(savedCountsBefore))
    }
    console.log('✓ Cleaned up all ephemeral CMD verification records')
  })
  .catch((err) => {
    console.error('FAILED:', err)
    process.exitCode = 1
  })
