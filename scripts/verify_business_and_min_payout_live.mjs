import assert from 'node:assert/strict'
import { createClient } from '@supabase/supabase-js'
import { adminSupabase } from '../src/lib/supabase/client.js'
import { buildPayoutExportData } from '../src/utils/payoutHelpers.js'

const URL = 'https://qiqjclgmetycxfjeozvm.supabase.co'
const ANON =
  'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6InFpcWpjbGdtZXR5Y3hmamVvenZtIiwicm9sZSI6ImFub24iLCJpYXQiOjE3ODk5ODk2MzQsImV4cCI6MjEwNTU2NTYzNH0.oXF7QxSeMp_UInYXNGEnYykLe4esb3RjC6dFBvQZuVk'

const tag = Date.now().toString()
const pass = 'Test@123456!'

const createdUserIds = []
const createdCustomerIds = []
const createdPolicyIds = []
const createdPaymentIds = []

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
  console.log('=== LIVE DB VERIFICATION: Business Calculations, Hierarchy RPCs & Carry-Forward ₹100 Payout ===')

  // PRODUCTION SAFETY GUARD:
  // Because carry-forward accumulates all unpaid ledger entries <= (p_year, p_month),
  // abort immediately if any real production unpaid ledger rows currently exist so we
  // never allocate real agent commissions into synthetic future test cycles!
  const { data: preUnpaid, error: preUnpaidErr } = await adminSupabase
    .from('commission_ledger')
    .select('id,agent_id,month,year,amount,status,payout_id')
    .eq('status', 'unpaid')
    .is('payout_id', null)
  if (preUnpaidErr) throw preUnpaidErr
  assert.equal(
    (preUnpaid || []).length,
    0,
    `SAFETY ABORT: Found ${(preUnpaid || []).length} live unpaid commission_ledger rows; refusing to run synthetic future-year payout RPC tests.`
  )

  const { count: baselinePayoutsCount } = await adminSupabase
    .from('payouts')
    .select('*', { count: 'exact', head: true })
  const { count: baselineLedgerCount } = await adminSupabase
    .from('commission_ledger')
    .select('*', { count: 'exact', head: true })
  console.log(`✓ Safety guard passed (0 live unpaid commissions; baseline payouts=${baselinePayoutsCount}, ledger=${baselineLedgerCount})`)

  const admEmail = `vbm-adm-${tag}@example.com`
  const leaderEmail = `vbm-ldr-${tag}@example.com`
  const agentEmail = `vbm-ag-${tag}@example.com`
  const otherEmail = `vbm-oth-${tag}@example.com`

  await createTempUser({ email: admEmail, name: 'VBM Admin', code: `VA${tag.slice(-5)}`, rank: 18, isAdmin: true })
  const leaderId = await createTempUser({ email: leaderEmail, name: 'VBM Leader', code: `VL${tag.slice(-5)}`, rank: 3 })
  const agentId = await createTempUser({ email: agentEmail, name: 'VBM Agent', code: `VG${tag.slice(-5)}`, rank: 1, sponsorId: leaderId })
  const otherId = await createTempUser({ email: otherEmail, name: 'VBM Unrelated', code: `VO${tag.slice(-5)}`, rank: 2 })

  // Isolated ephemeral agents for independent payout carry-forward tests
  const agCarry2M = await createTempUser({ email: `vbm-c2-${tag}@example.com`, name: 'Carry 2M Agent', code: `C2${tag.slice(-5)}`, rank: 1, sponsorId: leaderId })
  const agCarry3M = await createTempUser({ email: `vbm-c3-${tag}@example.com`, name: 'Carry 3M Agent', code: `C3${tag.slice(-5)}`, rank: 1, sponsorId: leaderId })
  const agMulti = await createTempUser({ email: `vbm-cm-${tag}@example.com`, name: 'Multi Month Agent', code: `CM${tag.slice(-5)}`, rank: 1, sponsorId: leaderId })
  const agBoundBelow = await createTempUser({ email: `vbm-bb-${tag}@example.com`, name: 'Boundary Below', code: `BB${tag.slice(-5)}`, rank: 1, sponsorId: leaderId })
  const agBoundExact = await createTempUser({ email: `vbm-be-${tag}@example.com`, name: 'Boundary Exact', code: `BE${tag.slice(-5)}`, rank: 1, sponsorId: leaderId })
  const agBoundAbove = await createTempUser({ email: `vbm-ba-${tag}@example.com`, name: 'Boundary Above', code: `BA${tag.slice(-5)}`, rank: 1, sponsorId: leaderId })
  const agApproved = await createTempUser({ email: `vbm-ap-${tag}@example.com`, name: 'Approved Lock Agent', code: `AP${tag.slice(-5)}`, rank: 1, sponsorId: leaderId })
  const agPaid = await createTempUser({ email: `vbm-pd-${tag}@example.com`, name: 'Paid Lock Agent', code: `PD${tag.slice(-5)}`, rank: 1, sponsorId: leaderId })

  const { data: cust, error: cErr } = await adminSupabase
    .from('customers')
    .insert([{ customer_id: `VC-${tag.slice(-5)}`, name: 'VBM Client', enrolled_by: agentId }])
    .select()
    .single()
  if (cErr) throw cErr
  createdCustomerIds.push(cust.id)

  // Policies across RD, FD, Pension + unrelated agent
  const polRows = [
    { policy_number: `VRD1-${tag.slice(-4)}`, customer_id: cust.id, agent_id: agentId, plan_code: 'RD5Y', plan_type: 'RD', policy_year: 5, monthly_amount: 5000, fd_amount: 0, total_paid: 10000, paid_installments: 2, total_installments: 60, status: 'active', start_date: '2097-11-10' },
    { policy_number: `VRD2-${tag.slice(-4)}`, customer_id: cust.id, agent_id: agentId, plan_code: 'RD1Y', plan_type: 'RD', policy_year: 1, monthly_amount: 1000, fd_amount: 0, total_paid: 2000, paid_installments: 2, total_installments: 12, status: 'active', start_date: '2097-11-15' },
    { policy_number: `VFD-${tag.slice(-4)}`, customer_id: cust.id, agent_id: leaderId, plan_code: 'FD3Y', plan_type: 'FD', policy_year: 3, monthly_amount: 0, fd_amount: 50000, total_paid: 50000, paid_installments: 1, total_installments: 1, status: 'active', start_date: '2097-11-12' },
    { policy_number: `VPNS-${tag.slice(-4)}`, customer_id: cust.id, agent_id: leaderId, plan_code: 'PENS2Y', plan_type: 'PENS', policy_year: 2, monthly_amount: 0, fd_amount: 25000, total_paid: 25000, paid_installments: 1, total_installments: 1, status: 'active', start_date: '2097-12-03' },
    { policy_number: `VOTH-${tag.slice(-4)}`, customer_id: cust.id, agent_id: otherId, plan_code: 'FD5Y', plan_type: 'FD', policy_year: 5, monthly_amount: 0, fd_amount: 900000, total_paid: 900000, paid_installments: 1, total_installments: 1, status: 'active', start_date: '2097-11-18' },
  ]
  const { data: pols, error: poErr } = await adminSupabase.from('policies').insert(polRows).select()
  if (poErr) throw poErr
  pols.forEach((p) => createdPolicyIds.push(p.id))
  const [polRd1, polRd2, polFd, polPens, polOther] = pols

  // Payments across Nov & Dec 2097 (plus duplicate FD payment that must NOT double count)
  const payRows = [
    { policy_id: polRd1.id, customer_id: cust.id, agent_id: agentId, installment_number: 1, amount: 5000, payment_mode: 'cash', receipt_number: `VR1A-${tag.slice(-4)}`, paid_date: '2097-11-10T10:00:00Z', status: 'completed' },
    { policy_id: polRd1.id, customer_id: cust.id, agent_id: agentId, installment_number: 2, amount: 5000, payment_mode: 'cash', receipt_number: `VR1B-${tag.slice(-4)}`, paid_date: '2097-12-10T10:00:00Z', status: 'completed' },
    { policy_id: polRd2.id, customer_id: cust.id, agent_id: agentId, installment_number: 1, amount: 1000, payment_mode: 'cash', receipt_number: `VR2A-${tag.slice(-4)}`, paid_date: '2097-11-15T10:00:00Z', status: 'completed' },
    { policy_id: polRd2.id, customer_id: cust.id, agent_id: agentId, installment_number: 2, amount: 1000, payment_mode: 'cash', receipt_number: `VR2B-${tag.slice(-4)}`, paid_date: '2097-11-28T10:00:00Z', status: 'completed' },
    { policy_id: polFd.id, customer_id: cust.id, agent_id: leaderId, installment_number: 1, amount: 50000, payment_mode: 'cash', receipt_number: `VF1-${tag.slice(-4)}`, paid_date: '2097-11-12T10:00:00Z', status: 'completed' },
    { policy_id: polFd.id, customer_id: cust.id, agent_id: leaderId, installment_number: 2, amount: 50000, payment_mode: 'cash', receipt_number: `VF2-${tag.slice(-4)}`, paid_date: '2097-12-01T10:00:00Z', status: 'completed' },
    { policy_id: polPens.id, customer_id: cust.id, agent_id: leaderId, installment_number: 1, amount: 25000, payment_mode: 'cash', receipt_number: `VP1-${tag.slice(-4)}`, paid_date: '2097-12-03T10:00:00Z', status: 'completed' },
    { policy_id: polOther.id, customer_id: cust.id, agent_id: otherId, installment_number: 1, amount: 900000, payment_mode: 'cash', receipt_number: `VO1-${tag.slice(-4)}`, paid_date: '2097-11-18T10:00:00Z', status: 'completed' },
  ]
  const { data: pays, error: pyErr } = await adminSupabase.from('payments').insert(payRows).select()
  if (pyErr) throw pyErr
  pays.forEach((p) => createdPaymentIds.push(p.id))

  // Sign in real authenticated clients (no service role!)
  const leaderClient = createClient(URL, ANON, { auth: { persistSession: false, autoRefreshToken: false } })
  const agentClient = createClient(URL, ANON, { auth: { persistSession: false, autoRefreshToken: false } })
  const adminClient = createClient(URL, ANON, { auth: { persistSession: false, autoRefreshToken: false } })
  await leaderClient.auth.signInWithPassword({ email: leaderEmail, password: pass })
  await agentClient.auth.signInWithPassword({ email: agentEmail, password: pass })
  await adminClient.auth.signInWithPassword({ email: admEmail, password: pass })

  // ── 1. Business Calculation Checks (Agent & Team RPCs + `items` array) ───
  const { data: agNov, error: agNovErr } = await agentClient.rpc('get_agent_business_breakdown', { p_agent_id: agentId, p_month: 11, p_year: 2097 })
  if (agNovErr) throw agNovErr
  assert.equal(Number(agNov.total_business), 7000, 'Nov RD must be 5k + 1k + 1k = 7,000')
  assert.equal(Number(agNov.rd_business), 7000)

  const { data: agDec, error: agDecErr } = await agentClient.rpc('get_agent_business_breakdown', { p_agent_id: agentId, p_month: 12, p_year: 2097 })
  if (agDecErr) throw agDecErr
  assert.equal(Number(agDec.total_business), 5000, 'Dec RD must ONLY include Dec inst #2 (5,000), never Nov')
  assert.equal(Number(agDec.fresh_business), 5000)

  const { data: agAll } = await agentClient.rpc('get_agent_business_breakdown', { p_agent_id: agentId, p_month: null, p_year: null })
  assert.equal(Number(agAll.total_business), 12000, 'All time RD must be 7k + 5k = 12,000')

  // Leader Team Nov: Leader FD (50k) + Agent RD (7k) = 57,000 (unrelated 900k excluded!)
  const { data: teamNov, error: tnErr } = await leaderClient.rpc('get_team_business_breakdown', { p_root_agent_id: leaderId, p_month: 11, p_year: 2097 })
  if (tnErr) throw tnErr
  assert.equal(Number(teamNov.combined_team_business), 57000)
  assert.equal(Number(teamNov.team_fd_business), 50000)
  assert.equal(Number(teamNov.team_rd_business), 7000)
  assert.equal(Number(teamNov.team_pension_business), 0)
  assert.equal(teamNov.agents.reduce((s, a) => s + Number(a.total_business), 0), 57000)
  assert.ok(Array.isArray(teamNov.items), 'get_team_business_breakdown must return items array')
  assert.equal(teamNov.items.length, 4, 'Nov team items: 1 FD + 3 RD installments')
  assert.equal(teamNov.items.reduce((s, i) => s + Number(i.credit_amount), 0), 57000)

  // Leader Team Dec: Agent RD #2 (5k) + Leader Pension (25k), FD dup ignored = 30,000
  const { data: teamDec } = await leaderClient.rpc('get_team_business_breakdown', { p_root_agent_id: leaderId, p_month: 12, p_year: 2097 })
  assert.equal(Number(teamDec.combined_team_business), 30000)
  assert.equal(Number(teamDec.team_rd_business), 5000)
  assert.equal(Number(teamDec.team_fd_business), 0)
  assert.equal(Number(teamDec.team_pension_business), 25000)
  assert.equal(teamDec.items.length, 2, 'Dec team items: 1 RD inst #2 + 1 Pension deposit')
  assert.equal(teamDec.items.reduce((s, i) => s + Number(i.credit_amount), 0), 30000)

  // Security check: agent CANNOT inspect unrelated agent OR leader!
  const { error: unauthOther } = await agentClient.rpc('get_agent_business_breakdown', { p_agent_id: otherId, p_month: null, p_year: null })
  assert.ok(unauthOther, 'Agent must be blocked from inspecting unrelated agent business')
  const { error: unauthLeader } = await agentClient.rpc('get_team_business_breakdown', { p_root_agent_id: leaderId, p_month: null, p_year: null })
  assert.ok(unauthLeader, 'Agent must be blocked from inspecting upline leader team business')

  // Leader CAN inspect downline agent
  const { data: leaderInspectsAg, error: liErr } = await leaderClient.rpc('get_agent_business_breakdown', { p_agent_id: agentId, p_month: 12, p_year: 2097 })
  assert.equal(liErr, null)
  assert.equal(Number(leaderInspectsAg.total_business), 5000)
  console.log('✓ Business, Team `items` Reconciliation & Hierarchy SQL RPC checks passed!')

  // ── 2. Carry-Forward & Minimum ₹100 Payout Threshold Suite ──────────────
  const mkLedger = async (uid, month, year, grossAmount, extra = {}) => {
    const { data, error } = await adminSupabase
      .from('commission_ledger')
      .insert([
        {
          agent_id: uid,
          customer_id: cust.id,
          policy_id: polRd1.id,
          receiving_rank: 1,
          receiving_rank_code: 'AO',
          plan_code: 'RD5Y',
          plan_type: 'RD',
          policy_year: 1,
          installment_number: extra.installment_number || 1,
          business_amount: 1000,
          percentage: 4,
          amount: grossAmount,
          original_rank: 1,
          original_agent_id: uid,
          commission_type: 'direct',
          compression: false,
          month,
          year,
          status: extra.status || 'unpaid',
          payout_id: extra.payout_id || null,
        },
      ])
      .select()
      .single()
    if (error) throw error
    return data
  }

  // (a) Seed Oct 2096 & Nov 2096 held commissions:
  //   - agCarry2M: Nov ₹44.45 gross -> ₹40.01 net (< ₹100 -> HELD)
  //   - agCarry3M: Nov ₹44.45 gross -> ₹40.01 net (< ₹100 -> HELD)
  //   - agMulti:   Oct ₹20 + ₹20, Nov ₹20 + ₹20 -> ₹80 gross -> ₹72.00 net (< ₹100 -> HELD)
  await mkLedger(agCarry2M, 11, 2096, 44.45)
  await mkLedger(agCarry3M, 11, 2096, 44.45)
  await mkLedger(agMulti, 10, 2096, 20.0)
  await mkLedger(agMulti, 10, 2096, 20.0)
  await mkLedger(agMulti, 11, 2096, 20.0)
  await mkLedger(agMulti, 11, 2096, 20.0)

  const { data: runNov, error: errNov } = await adminClient.rpc('generate_monthly_payouts', { p_month: 11, p_year: 2096 })
  if (errNov) throw errNov
  assert.equal(runNov.payouts_created, 0, 'All Nov 2096 balances are < ₹100 net and must be held')
  assert.equal(runNov.skipped_below_threshold, 3)

  // Verify zero Nov payouts created and all ledger rows untouched ('unpaid', payout_id=NULL)
  const { data: novPayouts } = await adminSupabase.from('payouts').select('*').eq('month', 11).eq('year', 2096)
  assert.equal((novPayouts || []).length, 0)

  // (b) Seed Dec 2096 commissions:
  //   - agCarry2M: Dec ₹88.89 gross -> combined ₹133.34 gross -> TDS 6.67 + Admin 6.67 -> Net ₹120.00 (>= ₹100 -> GENERATED!)
  //   - agCarry3M: Dec ₹33.33 gross -> combined ₹77.78 gross -> TDS 3.89 + Admin 3.89 -> Net ₹70.00 (< ₹100 -> STILL HELD!)
  //   - agMulti:   Dec ₹40.00 gross -> combined ₹120.00 gross -> TDS 6.00 + Admin 6.00 -> Net ₹108.00 (>= ₹100 -> GENERATED across 5 rows!)
  //   - agBoundBelow: Dec ₹111.11 gross -> Net ₹99.99 (< ₹100 -> HELD!)
  //   - agBoundExact: Dec ₹111.12 gross -> Net ₹100.00 (== ₹100 -> GENERATED!)
  //   - agBoundAbove: Dec ₹166.67 gross -> Net ₹150.01 (> ₹100 -> GENERATED!)
  await mkLedger(agCarry2M, 12, 2096, 88.89)
  await mkLedger(agCarry3M, 12, 2096, 33.33)
  await mkLedger(agMulti, 12, 2096, 40.0)
  await mkLedger(agBoundBelow, 12, 2096, 111.11)
  await mkLedger(agBoundExact, 12, 2096, 111.12)
  await mkLedger(agBoundAbove, 12, 2096, 166.67)

  const { data: runDec, error: errDec } = await adminClient.rpc('generate_monthly_payouts', { p_month: 12, p_year: 2096 })
  if (errDec) throw errDec
  assert.equal(runDec.payouts_created, 4, 'Dec 2096 must create exactly 4 payouts (agCarry2M, agMulti, agBoundExact, agBoundAbove)')
  assert.equal(runDec.skipped_below_threshold, 2, 'Dec 2096 must hold agCarry3M (₹70 net) & agBoundBelow (₹99.99 net)')
  assert.equal(runDec.carried_forward_entries, 5, '1 Nov row for agCarry2M + 4 Oct/Nov rows for agMulti = 5 carried-forward entries')

  // Repeated Dec 2096 run must be idempotent (0 new payouts, 0 updates)
  const { data: runDecRepeat, error: errDecRep } = await adminClient.rpc('generate_monthly_payouts', { p_month: 12, p_year: 2096 })
  if (errDecRep) throw errDecRep
  assert.equal(runDecRepeat.payouts_created, 0)
  assert.equal(runDecRepeat.payouts_updated, 0)

  // Verify agCarry2M payout & source-month preservation
  const { data: decPayouts } = await adminSupabase.from('payouts').select('*').eq('month', 12).eq('year', 2096)
  assert.equal(decPayouts.length, 4)

  const pCarry2M = decPayouts.find((p) => p.agent_id === agCarry2M)
  assert.ok(pCarry2M)
  assert.equal(Number(pCarry2M.gross_amount), 133.34)
  assert.equal(Number(pCarry2M.tds_amount), 6.67)
  assert.equal(Number(pCarry2M.admin_charge), 6.67)
  assert.equal(Number(pCarry2M.net_amount), 120.0)
  assert.equal(Number(pCarry2M.policies_count), 2)

  const { data: c2Rows } = await adminSupabase
    .from('commission_ledger')
    .select('id,month,year,amount,status,payout_id')
    .eq('agent_id', agCarry2M)
    .order('month', { ascending: true })
  assert.equal(c2Rows.length, 2)
  assert.equal(c2Rows[0].month, 11, 'Original Nov source month MUST remain 11 (never rewritten to 12!)')
  assert.equal(c2Rows[0].year, 2096)
  assert.equal(c2Rows[0].status, 'allocated')
  assert.equal(c2Rows[0].payout_id, pCarry2M.id)
  assert.equal(c2Rows[1].month, 12)
  assert.equal(c2Rows[1].status, 'allocated')
  assert.equal(c2Rows[1].payout_id, pCarry2M.id)

  // Verify agMulti (5 rows across Oct + Nov + Dec)
  const pMulti = decPayouts.find((p) => p.agent_id === agMulti)
  assert.equal(Number(pMulti.gross_amount), 120.0)
  assert.equal(Number(pMulti.tds_amount), 6.0)
  assert.equal(Number(pMulti.admin_charge), 6.0)
  assert.equal(Number(pMulti.net_amount), 108.0)
  assert.equal(Number(pMulti.policies_count), 5)

  // Verify boundary payouts (exact ₹100.00 & ₹150.01) and absence of ₹99.99
  assert.equal(Number(decPayouts.find((p) => p.agent_id === agBoundExact).net_amount), 100.0)
  assert.equal(Number(decPayouts.find((p) => p.agent_id === agBoundAbove).net_amount), 150.01)
  assert.equal(decPayouts.find((p) => p.agent_id === agBoundBelow), undefined)
  assert.equal(decPayouts.find((p) => p.agent_id === agCarry3M), undefined)

  // Verify Payout Excel Export helper on live Dec 2096 payouts + multi-month ledger rows!
  const decPayoutIds = decPayouts.map((p) => p.id)
  const { data: liveLinkedRaw } = await adminSupabase.from('commission_ledger').select('*').in('payout_id', decPayoutIds)
  const { data: liveCycleRaw } = await adminSupabase.from('commission_ledger').select('*').eq('month', 12).eq('year', 2096)
  const normP = (p) => ({
    id: p.id,
    agentId: p.agent_id,
    month: p.month,
    year: p.year,
    policiesCount: p.policies_count,
    grossAmount: Number(p.gross_amount),
    tdsAmount: Number(p.tds_amount),
    adminCharge: Number(p.admin_charge),
    netAmount: Number(p.net_amount),
    status: p.status,
  })
  const normC = (c) => ({
    id: c.id,
    payoutId: c.payout_id,
    agentId: c.agent_id,
    policyId: c.policy_id,
    customerId: c.customer_id,
    month: c.month,
    year: c.year,
    amount: Number(c.amount),
    status: c.status,
  })
  const excelData = buildPayoutExportData({
    payoutsList: decPayouts.map(normP),
    payoutLinkedComms: (liveLinkedRaw || []).map(normC),
    cycleComms: (liveCycleRaw || []).map(normC),
    usersMap: {},
    selectedMonth: 12,
    selectedYear: 2096,
  })
  assert.equal(excelData.agentSummaries.length, 4)
  assert.equal(excelData.agentSummaries.find((a) => a.agentId === agCarry2M).policiesCount, 2)
  assert.equal(excelData.agentSummaries.find((a) => a.agentId === agMulti).policiesCount, 5)
  assert.equal(excelData.exportComms.length, 9, '2 (agCarry2M) + 5 (agMulti) + 1 (exact) + 1 (above) = 9 entries; held rows excluded')
  assert.equal(excelData.totals.totalEntries, 9)
  assert.equal(excelData.totals.totalCarriedForwardEntries, 5)
  assert.ok(!excelData.exportComms.some((c) => c.agentId === agCarry3M || c.agentId === agBoundBelow))

  // (c) 3-Month Carry-Forward across year boundary: Jan 2097 for agCarry3M (₹40.01 + ₹30.00 + ₹50.00 -> ₹120.00 net!)
  //     Also verify agBoundBelow (₹99.99 held in Dec 2096) stays held in Jan 2097 if no new Jan commission!
  await mkLedger(agCarry3M, 1, 2097, 55.56)
  const { data: runJan, error: errJan } = await adminClient.rpc('generate_monthly_payouts', { p_month: 1, p_year: 2097 })
  if (errJan) throw errJan
  assert.equal(runJan.payouts_created, 1, 'Jan 2097 creates payout for agCarry3M (Nov+Dec+Jan = ₹120 net)')
  assert.equal(runJan.skipped_below_threshold, 1, 'agBoundBelow (₹99.99 net) remains held in Jan 2097')
  assert.equal(runJan.carried_forward_entries, 2, 'Nov 2096 + Dec 2096 entries carried forward into Jan 2097')

  const { data: pCarry3MList } = await adminSupabase.from('payouts').select('*').eq('agent_id', agCarry3M).eq('month', 1).eq('year', 2097)
  assert.equal(pCarry3MList.length, 1)
  assert.equal(Number(pCarry3MList[0].gross_amount), 133.34)
  assert.equal(Number(pCarry3MList[0].tds_amount), 6.67)
  assert.equal(Number(pCarry3MList[0].admin_charge), 6.67)
  assert.equal(Number(pCarry3MList[0].net_amount), 120.0)
  assert.equal(Number(pCarry3MList[0].policies_count), 3)

  const { data: c3Rows } = await adminSupabase
    .from('commission_ledger')
    .select('month,year,status,payout_id')
    .eq('agent_id', agCarry3M)
    .order('year', { ascending: true })
    .order('month', { ascending: true })
  assert.deepEqual(
    c3Rows.map((r) => [r.month, r.year, r.status, r.payout_id]),
    [
      [11, 2096, 'allocated', pCarry3MList[0].id],
      [12, 2096, 'allocated', pCarry3MList[0].id],
      [1, 2097, 'allocated', pCarry3MList[0].id],
    ]
  )

  // Verify agBoundBelow still has its untouched unpaid ledger row (zero commission loss!)
  const { data: bbRows } = await adminSupabase
    .from('commission_ledger')
    .select('month,year,amount,status,payout_id')
    .eq('agent_id', agBoundBelow)
  assert.equal(bbRows.length, 1)
  assert.equal(bbRows[0].status, 'unpaid')
  assert.equal(bbRows[0].payout_id, null)
  assert.equal(Number(bbRows[0].amount), 111.11)

  // (d) Approved payout immutability + already-allocated & paid commission non-reallocation + late carry-forward
  // Note: We test `status='paid'` on commission_ledger (linked to an `approved` payout) rather than inserting
  // a synthetic `payouts.status='paid'` row, because Postgres's paid-payout immutability trigger forbids deleting
  // synthetic `paid` rows from the live database during test cleanup.
  const { data: apPayout, error: apPErr } = await adminSupabase
    .from('payouts')
    .insert([{ agent_id: agApproved, month: 2, year: 2097, policies_count: 1, gross_amount: 200, tds_amount: 10, admin_charge: 10, net_amount: 180, status: 'approved' }])
    .select()
    .single()
  if (apPErr) throw apPErr
  await mkLedger(agApproved, 2, 2097, 200.0, { status: 'allocated', payout_id: apPayout.id })
  const lateUnpaidRow = await mkLedger(agApproved, 2, 2097, 150.0, { status: 'unpaid', payout_id: null })

  const { data: pdPayout, error: pdPErr } = await adminSupabase
    .from('payouts')
    .insert([{ agent_id: agPaid, month: 2, year: 2097, policies_count: 1, gross_amount: 250, tds_amount: 12.5, admin_charge: 12.5, net_amount: 225, status: 'approved' }])
    .select()
    .single()
  if (pdPErr) throw pdPErr
  const paidLedgerRow = await mkLedger(agPaid, 2, 2097, 250.0, { status: 'paid', payout_id: pdPayout.id })

  const { data: runFeb, error: errFeb } = await adminClient.rpc('generate_monthly_payouts', { p_month: 2, p_year: 2097 })
  if (errFeb) throw errFeb
  assert.equal(runFeb.payouts_created, 0, 'Existing approved payouts & paid commissions in Feb 2097 must NOT be duplicated or overwritten')

  // Next month (Mar 2097): late unpaid row from Feb 2097 carries forward cleanly; already allocated & paid rows untouched!
  const { data: runMar, error: errMar } = await adminClient.rpc('generate_monthly_payouts', { p_month: 3, p_year: 2097 })
  if (errMar) throw errMar
  assert.equal(runMar.payouts_created, 1, 'Late unpaid Feb row for agApproved carries forward into Mar 2097')
  assert.equal(runMar.carried_forward_entries, 1)

  const { data: marPayouts } = await adminSupabase.from('payouts').select('*').eq('agent_id', agApproved).eq('month', 3).eq('year', 2097)
  assert.equal(marPayouts.length, 1)
  assert.equal(Number(marPayouts[0].net_amount), 135.0)
  assert.equal(Number(marPayouts[0].policies_count), 1)

  const { data: lateAfter } = await adminSupabase.from('commission_ledger').select('month,year,status,payout_id').eq('id', lateUnpaidRow.id).single()
  assert.equal(lateAfter.month, 2, 'Source month 2 preserved on carried-forward late entry')
  assert.equal(lateAfter.status, 'allocated')
  assert.equal(lateAfter.payout_id, marPayouts[0].id)

  // Verify agPaid's paid commission ledger row was NEVER re-allocated in Feb or Mar 2097
  const { data: paidCheck } = await adminSupabase.from('payouts').select('*').eq('agent_id', agPaid)
  assert.equal(paidCheck.length, 1)
  assert.equal(Number(paidCheck[0].net_amount), 225.0)
  const { data: paidLedgerCheck } = await adminSupabase.from('commission_ledger').select('status,payout_id').eq('id', paidLedgerRow.id).single()
  assert.equal(paidLedgerCheck.status, 'paid')
  assert.equal(paidLedgerCheck.payout_id, pdPayout.id)

  // Verify real live production agent Shourya Bhise (KB00020) shows ₹15,000 RD business (not ₹1,80,000) & Nov not recounted in Dec
  const shouryaId = '3dc9f2ff-7118-4b05-9f00-84e82a3fef39'
  const { data: shAll, error: shErr } = await adminClient.rpc('get_agent_business_breakdown', { p_agent_id: shouryaId, p_month: null, p_year: null })
  if (shErr) throw shErr
  assert.equal(Number(shAll.total_business), 15000, 'Shourya Bhise All-Time Total must be ₹15,000 (not ₹1,80,000)')
  assert.equal(Number(shAll.rd_business), 15000)
  const { data: shDec } = await adminClient.rpc('get_agent_business_breakdown', { p_agent_id: shouryaId, p_month: 12, p_year: 2026 })
  assert.equal(Number(shDec.total_business), 0, 'Shourya Bhise Dec 2026 must be ₹0 (Nov installments not recounted)')

  console.log('✓ Multi-month carry-forward, exact boundary, immutability, Excel helper & live production checks passed!')
}

main()
  .finally(async () => {
    for (const uid of createdUserIds) {
      await adminSupabase.from('commission_ledger').delete().eq('agent_id', uid)
      await adminSupabase.from('payouts').delete().eq('agent_id', uid)
    }
    for (const pid of createdPolicyIds) {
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
    console.log('✓ Cleaned up all ephemeral test records')
  })
  .catch((err) => {
    console.error('FAILED:', err)
    process.exitCode = 1
  })
