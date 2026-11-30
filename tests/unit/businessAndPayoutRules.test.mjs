import test from 'node:test'
import assert from 'node:assert/strict'
import {
  extractCanonicalBusinessEvents,
  summarizeAgentBusiness,
  buildMonthlyBusinessSeries,
  evaluatePayoutEligibility,
} from '../../src/lib/businessAnalytics.js'
import {
  buildHierarchyMap,
  calculateAgentBusinessMetrics,
  generateDownlineTable,
  mergeDownlineTableWithRpc,
  buildBusinessDetailsSheetRows,
} from '../../src/lib/downlineAnalytics.js'
import { buildPayoutExportData } from '../../src/utils/payoutHelpers.js'

const PROFILES = [
  { id: 'leader-1', name: 'Leader Root', sponsorCode: 'KB00010', rank: 4, sponsorId: null, status: 'active' },
  { id: 'ag-1', name: 'Shourya Bhise', sponsorCode: 'KB00020', rank: 1, sponsorId: 'leader-1', status: 'active' },
  { id: 'ag-2', name: 'Sub Agent', sponsorCode: 'KB00021', rank: 1, sponsorId: 'ag-1', status: 'active' },
  { id: 'other-root', name: 'Unrelated Leader', sponsorCode: 'KB99999', rank: 3, sponsorId: null, status: 'active' },
]

const POLICIES = [
  // ag-1: Two RD policies (5k + 10k/mo -> ₹15k/installment)
  { id: 'pol-rd-1', policyNumber: 'APEX-PLN-37385', agentId: 'ag-1', planCode: 'RD5Y', planType: 'RD', monthlyAmount: 5000, fdAmount: 0, startDate: '2026-11-28', status: 'active', customerName: 'Client A' },
  { id: 'pol-rd-2', policyNumber: 'APEX-PLN-26629', agentId: 'ag-1', planCode: 'RD1Y', planType: 'RD', monthlyAmount: 10000, fdAmount: 0, startDate: '2026-11-28', status: 'active', customerName: 'Client B' },
  // ag-1: Same-month double installment RD policy
  { id: 'pol-rd-3', policyNumber: 'APEX-PLN-24604', agentId: 'ag-1', planCode: 'RD1Y', planType: 'RD', monthlyAmount: 1000, fdAmount: 0, startDate: '2026-11-15', status: 'active', customerName: 'Client C' },
  // leader-1: FD policy
  { id: 'pol-fd-1', policyNumber: 'APEX-PLN-66512', agentId: 'leader-1', planCode: 'FD5Y', planType: 'FD', monthlyAmount: 0, fdAmount: 100000, startDate: '2026-11-15', status: 'matured', customerName: 'Client D' },
  // ag-2: Pension policy
  { id: 'pol-pens-1', policyNumber: 'APEX-PLN-65017', agentId: 'ag-2', planCode: 'PENS2Y', planType: 'PENS', monthlyAmount: 0, fdAmount: 93000, startDate: '2026-11-16', status: 'matured', customerName: 'Client E' },
  // Unpaid RD policy created in Dec with NO payment event (must contribute ₹0!)
  { id: 'pol-unpaid', policyNumber: 'APEX-UNPAID', agentId: 'ag-1', planCode: 'RD1Y', planType: 'RD', monthlyAmount: 7500, fdAmount: 0, startDate: '2026-12-02', status: 'active', customerName: 'Client F' },
  // Unrelated team policy (must NEVER enter leader-1 team business!)
  { id: 'pol-other', policyNumber: 'APEX-OTHER-1', agentId: 'other-root', planCode: 'FD3Y', planType: 'FD', monthlyAmount: 0, fdAmount: 500000, startDate: '2026-11-20', status: 'active', customerName: 'Client X' },
]

const PAYMENTS = [
  // Nov 2026 RD installments for ag-1
  { id: 'pay-1', policyId: 'pol-rd-1', agentId: 'ag-1', installmentNumber: 1, amount: 5000, paidDate: '2026-11-28T00:00:00Z', status: 'completed' },
  { id: 'pay-2', policyId: 'pol-rd-2', agentId: 'ag-1', installmentNumber: 1, amount: 10000, paidDate: '2026-11-28T00:00:00Z', status: 'completed' },
  // Multiple installments in same month (Nov 2026) on pol-rd-3
  { id: 'pay-3', policyId: 'pol-rd-3', agentId: 'ag-1', installmentNumber: 1, amount: 1000, paidDate: '2026-11-15T00:00:00Z', status: 'completed' },
  { id: 'pay-4', policyId: 'pol-rd-3', agentId: 'ag-1', installmentNumber: 2, amount: 1000, paidDate: '2026-11-29T00:00:00Z', status: 'completed' },
  // Dec 2026 renewal RD installment on pol-rd-1 (Nov #1 must NOT be counted again in Dec!)
  { id: 'pay-5', policyId: 'pol-rd-1', agentId: 'ag-1', installmentNumber: 2, amount: 5000, paidDate: '2026-12-05T00:00:00Z', status: 'completed' },
  // Reversed RD payment in Dec (must be ignored!)
  { id: 'pay-6', policyId: 'pol-rd-2', agentId: 'ag-1', installmentNumber: 2, amount: 10000, paidDate: '2026-12-06T00:00:00Z', status: 'reversed' },
  // Nov 2026 FD payment + accidental duplicate second payment (FD must credit ONCE only)
  { id: 'pay-7', policyId: 'pol-fd-1', agentId: 'leader-1', installmentNumber: 1, amount: 100000, paidDate: '2026-11-15T00:00:00Z', status: 'completed' },
  { id: 'pay-7-dup', policyId: 'pol-fd-1', agentId: 'leader-1', installmentNumber: 2, amount: 100000, paidDate: '2026-12-01T00:00:00Z', status: 'completed' },
  // Nov 2026 Pension payment
  { id: 'pay-8', policyId: 'pol-pens-1', agentId: 'ag-2', installmentNumber: 1, amount: 93000, paidDate: '2026-11-16T00:00:00Z', status: 'completed' },
  // Unrelated team payment
  { id: 'pay-9', policyId: 'pol-other', agentId: 'other-root', installmentNumber: 1, amount: 500000, paidDate: '2026-11-20T00:00:00Z', status: 'completed' },
]

test('RD attributes each installment strictly to its payment month (never x12 or recounted next month)', () => {
  const events = extractCanonicalBusinessEvents({
    policies: POLICIES,
    payments: PAYMENTS,
    allowedAgentIds: new Set(['ag-1']),
  })

  // November 2026: pol-rd-1 (#1: 5k) + pol-rd-2 (#1: 10k) + pol-rd-3 (#1: 1k + #2: 1k) = 17,000
  const nov = summarizeAgentBusiness({ events, agentId: 'ag-1', month: 11, year: 2026 })
  assert.equal(nov.rdBusiness, 17000)
  assert.equal(nov.totalBusiness, 17000)
  assert.equal(nov.rdInstallmentsCount, 4)
  assert.equal(nov.rdPoliciesCount, 3)

  // December 2026: ONLY pol-rd-1 #2 (5k). Nov's 17k must NOT appear; reversed pay-6 ignored; unpaid pol ignored!
  const dec = summarizeAgentBusiness({ events, agentId: 'ag-1', month: 12, year: 2026 })
  assert.equal(dec.rdBusiness, 5000)
  assert.equal(dec.totalBusiness, 5000)
  assert.equal(dec.freshBusiness, 5000)
  assert.equal(dec.rdInstallmentsCount, 1)

  // All Time Total: 17k + 5k = 22,000 (not 180k + 12k!)
  const all = summarizeAgentBusiness({
    events,
    agentId: 'ag-1',
    month: null,
    year: null,
    freshMonth: 12,
    freshYear: 2026,
  })
  assert.equal(all.totalBusiness, 22000)
  assert.equal(all.freshBusiness, 5000)

  // Exact reconciliation between Total Business and detail items sum
  const itemsSum = all.items.reduce((s, it) => s + it.creditAmount, 0)
  assert.equal(itemsSum, all.totalBusiness)
})

test('FD & Pension preserve single-deposit credit without double counting and separate categories cleanly', () => {
  const leaderEvents = extractCanonicalBusinessEvents({
    policies: POLICIES,
    payments: PAYMENTS,
    allowedAgentIds: new Set(['leader-1', 'ag-2']),
  })

  const leaderNov = summarizeAgentBusiness({ events: leaderEvents, agentId: 'leader-1', month: 11, year: 2026 })
  assert.equal(leaderNov.fdBusiness, 100000)
  assert.equal(leaderNov.rdBusiness, 0)
  assert.equal(leaderNov.pensionBusiness, 0)

  // Accidental duplicate FD payment in December must NOT count again
  const leaderDec = summarizeAgentBusiness({ events: leaderEvents, agentId: 'leader-1', month: 12, year: 2026 })
  assert.equal(leaderDec.fdBusiness, 0)

  const ag2Nov = summarizeAgentBusiness({ events: leaderEvents, agentId: 'ag-2', month: 11, year: 2026 })
  assert.equal(ag2Nov.pensionBusiness, 93000)
  assert.equal(ag2Nov.fdBusiness, 0)
})

test('Team Business & Agent-wise breakdown reconcile exactly and enforce hierarchy boundaries', () => {
  const hierarchyMap = buildHierarchyMap(PROFILES)
  const descendants = hierarchyMap.getAllDescendants('leader-1')
  const permittedIds = new Set(['leader-1', ...descendants.map((d) => d.id)])

  assert.ok(!permittedIds.has('other-root'), 'Unrelated leader must NOT enter hierarchy')

  const leaderPolicies = POLICIES.filter((p) => permittedIds.has(p.agentId))
  const teamMetrics = calculateAgentBusinessMetrics({
    agentId: 'leader-1',
    allProfiles: PROFILES,
    policies: leaderPolicies,
    payments: PAYMENTS,
    hierarchyMap,
    month: 11,
    year: 2026,
  })

  // leader-1 (100k FD) + ag-1 (17k RD) + ag-2 (93k PENS) = 210,000
  assert.equal(teamMetrics.personalBusiness, 100000)
  assert.equal(teamMetrics.directDownlineBusiness, 17000)
  assert.equal(teamMetrics.totalNetworkBusiness, 210000)
  assert.equal(teamMetrics.networkRDBusiness, 17000)
  assert.equal(teamMetrics.networkFDBusiness, 100000)
  assert.equal(teamMetrics.networkPensionBusiness, 93000)

  const table = generateDownlineTable({
    rootAgentId: 'leader-1',
    allProfiles: PROFILES,
    policies: leaderPolicies,
    payments: PAYMENTS,
    hierarchyMap,
    month: 11,
    year: 2026,
  })

  assert.equal(table.length, 3)
  const sumPersonal = table.reduce((s, r) => s + r.personalBusiness, 0)
  const sumRD = table.reduce((s, r) => s + r.rdBusiness, 0)
  const sumFD = table.reduce((s, r) => s + r.fdBusiness, 0)
  const sumPens = table.reduce((s, r) => s + r.pensionBusiness, 0)

  assert.equal(sumPersonal, teamMetrics.totalNetworkBusiness)
  assert.equal(sumRD, teamMetrics.networkRDBusiness)
  assert.equal(sumFD, teamMetrics.networkFDBusiness)
  assert.equal(sumPens, teamMetrics.networkPensionBusiness)

  // Dec filter on Team Business: ONLY ag-1's ₹5,000 RD installment
  const decTeam = calculateAgentBusinessMetrics({
    agentId: 'leader-1',
    allProfiles: PROFILES,
    policies: leaderPolicies,
    payments: PAYMENTS,
    hierarchyMap,
    month: 12,
    year: 2026,
  })
  assert.equal(decTeam.totalNetworkBusiness, 5000)
  assert.equal(decTeam.networkRDBusiness, 5000)
  assert.equal(decTeam.networkFDBusiness, 0)
  assert.equal(decTeam.networkPensionBusiness, 0)
})

test('IST midnight boundary attributes UTC 19:00 Nov 30 to December 2026 in Asia/Kolkata', () => {
  const pol = [{ id: 'p-ist', policyNumber: 'POL-IST', agentId: 'a-ist', planCode: 'RD1Y', planType: 'RD', monthlyAmount: 2000, status: 'active' }]
  const pay = [{ id: 'pm-ist', policyId: 'p-ist', agentId: 'a-ist', installmentNumber: 1, amount: 2000, paidDate: '2026-11-30T19:00:00.000Z', status: 'completed' }]
  const events = extractCanonicalBusinessEvents({ policies: pol, payments: pay })
  assert.equal(events.length, 1)
  assert.equal(events[0].month, 12)
  assert.equal(events[0].year, 2026)

  const novSeries = buildMonthlyBusinessSeries({ events, agentId: 'a-ist', monthsCount: 2, now: new Date('2026-12-01T10:00:00+05:30') })
  assert.equal(novSeries[0].Business, 0)
  assert.equal(novSeries[1].Business, 2000)
})

test('Minimum ₹100 payout threshold evaluates accurately on actual calculated payout amount', () => {
  assert.deepEqual(evaluatePayoutEligibility(0), { grossAmount: 0, tdsAmount: 0, adminCharge: 0, netAmount: 0, eligible: false, minimumThreshold: 100 })
  assert.equal(evaluatePayoutEligibility(50).eligible, false)
  assert.equal(evaluatePayoutEligibility(99).eligible, false)
  // gross ₹111.11 -> 5% TDS (5.56) + 5% Admin (5.56) = ₹99.99 net (< ₹100)
  const res9999 = evaluatePayoutEligibility(111.11)
  assert.equal(res9999.netAmount, 99.99)
  assert.equal(res9999.eligible, false)
  // gross ₹111.12 -> 5% TDS (5.56) + 5% Admin (5.56) = ₹100.00 net (>= ₹100)
  const res100 = evaluatePayoutEligibility(111.12)
  assert.equal(res100.netAmount, 100)
  assert.equal(res100.eligible, true)
  // gross ₹166.67 -> net ₹150.01 (>= ₹100)
  assert.equal(evaluatePayoutEligibility(166.67).eligible, true)
  // gross ₹150 -> net ₹135 (>= ₹100)
  assert.equal(evaluatePayoutEligibility(150).eligible, true)
})

test('Fresh Business KPI & modal period context stay aligned across All Time, Nov 2026, Dec 2026 switches', () => {
  const events = extractCanonicalBusinessEvents({
    policies: POLICIES,
    payments: PAYMENTS,
    allowedAgentIds: new Set(['ag-1']),
  })
  const fixedNow = new Date('2026-12-01T10:00:00+05:30')

  // All Time => Total is 22,000, Fresh is explicitly Dec 2026 (5,000) and freshItems sum === 5,000
  const allTime = summarizeAgentBusiness({ events, agentId: 'ag-1', month: null, year: null, now: fixedNow })
  assert.equal(allTime.totalBusiness, 22000)
  assert.equal(allTime.freshMonth, 12)
  assert.equal(allTime.freshYear, 2026)
  assert.equal(allTime.freshBusiness, 5000)
  assert.equal(allTime.freshItems.reduce((s, i) => s + i.creditAmount, 0), 5000)

  // Selected Month Nov 2026 => both Total and Fresh are Nov 2026 (17,000), never Dec (5,000)
  const nov = summarizeAgentBusiness({ events, agentId: 'ag-1', month: 11, year: 2026, now: fixedNow })
  assert.equal(nov.freshMonth, 11)
  assert.equal(nov.freshYear, 2026)
  assert.equal(nov.totalBusiness, 17000)
  assert.equal(nov.freshBusiness, 17000)
  assert.equal(nov.items.reduce((s, i) => s + i.creditAmount, 0), 17000)
  assert.equal(nov.freshItems.reduce((s, i) => s + i.creditAmount, 0), 17000)

  // Selected Month Oct 2026 (empty historical month) => both Total and Fresh are 0
  const oct = summarizeAgentBusiness({ events, agentId: 'ag-1', month: 10, year: 2026, now: fixedNow })
  assert.equal(oct.freshMonth, 10)
  assert.equal(oct.freshYear, 2026)
  assert.equal(oct.freshBusiness, 0)
  assert.equal(oct.freshItems.length, 0)
})

test('MyDownline pure-RLS merge combines self-only local rows with RPC hierarchy without hiding downline or duplicating agents', () => {
  const rpcAgents = [
    { agentId: 'leader-1', name: 'Leader Root', sponsorCode: 'KB00010', rank: 4, sponsorId: null, depth: 0, isSelf: true, status: 'active', rdBusiness: 0, fdBusiness: 100000, pensionBusiness: 0, totalBusiness: 100000, policiesCount: 1, rdInstallmentsCount: 0 },
    { agentId: 'ag-1', name: 'Shourya Bhise', sponsorCode: 'KB00020', rank: 1, sponsorId: 'leader-1', depth: 1, isSelf: false, status: 'active', rdBusiness: 17000, fdBusiness: 0, pensionBusiness: 0, totalBusiness: 17000, policiesCount: 3, rdInstallmentsCount: 4 },
    // Intentional duplicate RPC entry to verify deduplication
    { agentId: 'ag-1', name: 'Shourya Bhise DUP', sponsorCode: 'KB00020', rank: 1, sponsorId: 'leader-1', depth: 1, isSelf: false, status: 'active', rdBusiness: 17000, fdBusiness: 0, pensionBusiness: 0, totalBusiness: 17000, policiesCount: 3, rdInstallmentsCount: 4 },
    { agentId: 'ag-2', name: 'Sub Agent', sponsorCode: 'KB00021', rank: 1, sponsorId: 'ag-1', depth: 2, isSelf: false, status: 'active', rdBusiness: 0, fdBusiness: 0, pensionBusiness: 93000, totalBusiness: 93000, policiesCount: 1, rdInstallmentsCount: 0 },
  ]

  // Case 1: Strict RLS where localRows has ONLY self (+ an unauthorized outsider that must be excluded)
  const selfOnlyLocalRows = [
    { agentId: 'leader-1', agentName: 'Leader Root', sponsorCode: 'KB00010', rank: 4, directDownlineCount: 0, networkDownlineCount: 0, personalBusiness: 100000, directDownlineBusiness: 0, totalNetworkBusiness: 100000, totalPolicies: 1, totalCustomers: 2, joiningDate: '2026-10-01', phone: '9999999999', email: 'leader@test.in' },
    { agentId: 'other-root', agentName: 'Rogue Outsider', sponsorCode: 'KB99999', rank: 3, personalBusiness: 500000, totalNetworkBusiness: 500000 },
  ]

  const merged = mergeDownlineTableWithRpc({
    localRows: selfOnlyLocalRows,
    rpcAgents,
    rootAgentId: 'leader-1',
    isPeriodFiltered: true,
  })

  // Strictly 3 unique agents (leader-1, ag-1, ag-2); outsider excluded; duplicate ag-1 deduplicated
  assert.equal(merged.length, 3)
  assert.deepEqual(merged.map((r) => r.agentId), ['leader-1', 'ag-1', 'ag-2'])

  const root = merged.find((r) => r.agentId === 'leader-1')
  const ag1 = merged.find((r) => r.agentId === 'ag-1')
  const ag2 = merged.find((r) => r.agentId === 'ag-2')

  // Subtree counts & totals computed accurately from RPC hierarchy edges despite self-only local rows
  assert.equal(root.directDownlineCount, 1)
  assert.equal(root.networkDownlineCount, 2)
  assert.equal(root.directDownlineBusiness, 17000)
  assert.equal(root.totalNetworkBusiness, 210000)
  assert.equal(root.joiningDate, '2026-10-01')
  assert.equal(root.totalCustomers, 2)

  assert.equal(ag1.directSponsorName, 'Leader Root')
  assert.equal(ag1.directDownlineCount, 1)
  assert.equal(ag1.networkDownlineCount, 1)
  assert.equal(ag1.directDownlineBusiness, 93000)
  assert.equal(ag1.totalNetworkBusiness, 110000)

  assert.equal(ag2.directSponsorName, 'Shourya Bhise')
  assert.equal(ag2.directDownlineCount, 0)
  assert.equal(ag2.totalNetworkBusiness, 93000)

  // Case 2: Missing localRows ([]) still builds complete hierarchy from RPC
  const fromRpcOnly = mergeDownlineTableWithRpc({ localRows: [], rpcAgents, rootAgentId: 'leader-1', isPeriodFiltered: true })
  assert.equal(fromRpcOnly.length, 3)
  assert.equal(fromRpcOnly[0].totalNetworkBusiness, 210000)

  // Case 3: Empty RPC fallback returns deduplicated local rows
  const localOnly = mergeDownlineTableWithRpc({
    localRows: [selfOnlyLocalRows[0], selfOnlyLocalRows[0]],
    rpcAgents: [],
    rootAgentId: 'leader-1',
  })
  assert.equal(localOnly.length, 1)
})

test('MyDownline Tab 4 & Excel Sheet 3 rows align strictly with By Month vs All Time credited events', () => {
  const hierarchyMap = buildHierarchyMap(PROFILES)
  const permittedIds = new Set(['leader-1', 'ag-1', 'ag-2'])
  const leaderPolicies = POLICIES.filter((p) => permittedIds.has(p.agentId))

  // By Month: December 2026 (only ag-1 RD Inst #2 ₹5,000)
  const decMetrics = calculateAgentBusinessMetrics({
    agentId: 'leader-1',
    allProfiles: PROFILES,
    policies: leaderPolicies,
    payments: PAYMENTS,
    hierarchyMap,
    month: 12,
    year: 2026,
  })
  const decSheet3 = buildBusinessDetailsSheetRows({ businessEvents: decMetrics.networkEvents })
  assert.equal(decSheet3.length, 1)
  assert.equal(decSheet3[0]['Credit Event'], 'Installment #2')
  assert.equal(decSheet3[0]['Business Amount (₹)'], 5000)
  assert.equal(decSheet3.reduce((s, r) => s + r['Business Amount (₹)'], 0), decMetrics.totalNetworkBusiness)

  // By Month: November 2026 (100k FD + 17k RD across 4 inst + 93k PENS = 210k across 6 events)
  const novMetrics = calculateAgentBusinessMetrics({
    agentId: 'leader-1',
    allProfiles: PROFILES,
    policies: leaderPolicies,
    payments: PAYMENTS,
    hierarchyMap,
    month: 11,
    year: 2026,
  })
  const novSheet3 = buildBusinessDetailsSheetRows({ businessEvents: novMetrics.networkEvents })
  assert.equal(novSheet3.length, 6)
  assert.equal(novSheet3.reduce((s, r) => s + r['Business Amount (₹)'], 0), 210000)
  assert.equal(novSheet3.reduce((s, r) => s + r['Business Amount (₹)'], 0), novMetrics.totalNetworkBusiness)

  // All Time: 210k + 5k = 215k across 7 events (never annualized RD!)
  const allMetrics = calculateAgentBusinessMetrics({
    agentId: 'leader-1',
    allProfiles: PROFILES,
    policies: leaderPolicies,
    payments: PAYMENTS,
    hierarchyMap,
    month: null,
    year: null,
  })
  const allSheet3 = buildBusinessDetailsSheetRows({ businessEvents: allMetrics.networkEvents })
  assert.equal(allSheet3.length, 7)
  assert.equal(allSheet3.reduce((s, r) => s + r['Business Amount (₹)'], 0), 215000)
  assert.equal(allSheet3.reduce((s, r) => s + r['Business Amount (₹)'], 0), allMetrics.totalNetworkBusiness)
})

test('Payouts Excel export helper reconciles per-agent counts, carry-forward entries, and excludes held unpaid commissions', () => {
  const payoutsList = [
    // Agent A: Dec 2026 payout generated from carried-forward Nov (₹44.45) + Dec (₹88.89) = ₹133.34 gross / ₹120.00 net
    { id: 'pay-A', agentId: 'ag-A', month: 12, year: 2026, policiesCount: 2, grossAmount: 133.34, tdsAmount: 6.67, adminCharge: 6.67, netAmount: 120.00, status: 'generated' },
    // Agent B: Approved Dec 2026 payout with 1 allocated entry; later earned an unpaid commission that must NOT inflate Agent B's count
    { id: 'pay-B', agentId: 'ag-B', month: 12, year: 2026, policiesCount: 1, grossAmount: 200.00, tdsAmount: 10.00, adminCharge: 10.00, netAmount: 180.00, status: 'approved' },
    // Agent C: Legacy payout lacking payout_id FK on its allocated commission row
    { id: 'pay-C', agentId: 'ag-C', month: 12, year: 2026, policiesCount: 1, grossAmount: 150.00, tdsAmount: 7.50, adminCharge: 7.50, netAmount: 135.00, status: 'paid' },
  ]

  const payoutLinkedComms = [
    { id: 'c-A-nov', payoutId: 'pay-A', agentId: 'ag-A', month: 11, year: 2026, policyId: 'pol-1', policyNumber: 'P-1', customerAccount: 'CIF-1', amount: 44.45, status: 'allocated' },
    { id: 'c-A-dec', payoutId: 'pay-A', agentId: 'ag-A', month: 12, year: 2026, policyId: 'pol-2', policyNumber: 'P-2', customerAccount: 'CIF-2', amount: 88.89, status: 'allocated' },
    { id: 'c-B-dec1', payoutId: 'pay-B', agentId: 'ag-B', month: 12, year: 2026, policyId: 'pol-3', policyNumber: 'P-3', customerAccount: 'CIF-3', amount: 200.00, status: 'allocated' },
  ]

  const cycleComms = [
    // Duplicate of c-A-dec (must be deduplicated)
    { id: 'c-A-dec', payoutId: 'pay-A', agentId: 'ag-A', month: 12, year: 2026, policyId: 'pol-2', policyNumber: 'P-2', customerAccount: 'CIF-2', amount: 88.89, status: 'allocated' },
    // Duplicate of c-B-dec1
    { id: 'c-B-dec1', payoutId: 'pay-B', agentId: 'ag-B', month: 12, year: 2026, policyId: 'pol-3', policyNumber: 'P-3', customerAccount: 'CIF-3', amount: 200.00, status: 'allocated' },
    // Late UNPAID entry for Agent B after payout approval — MUST BE EXCLUDED from Agent B's payout count & export
    { id: 'c-B-late-unpaid', payoutId: null, agentId: 'ag-B', month: 12, year: 2026, policyId: 'pol-4', policyNumber: 'P-4', customerAccount: 'CIF-4', amount: 50.00, status: 'unpaid' },
    // Legacy pre-FK allocated row for Agent C — MUST BE INCLUDED
    { id: 'c-C-legacy', payoutId: null, agentId: 'ag-C', month: 12, year: 2026, policyId: 'pol-5', policyNumber: 'P-5', customerAccount: 'CIF-5', amount: 150.00, status: 'paid' },
    // Held (< ₹100) agent D without payout — MUST BE EXCLUDED completely
    { id: 'c-D-held', payoutId: null, agentId: 'ag-D', month: 12, year: 2026, policyId: 'pol-6', policyNumber: 'P-6', customerAccount: 'CIF-6', amount: 40.00, status: 'unpaid' },
  ]

  const usersMap = {
    'ag-A': { id: 'ag-A', name: 'Agent Alpha', sponsorCode: 'KB001', rank: 1 },
    'ag-B': { id: 'ag-B', name: 'Agent Beta', sponsorCode: 'KB002', rank: 2 },
    'ag-C': { id: 'ag-C', name: 'Agent Gamma', sponsorCode: 'KB003', rank: 1 },
    'ag-D': { id: 'ag-D', name: 'Agent Held', sponsorCode: 'KB004', rank: 1 },
  }

  const result = buildPayoutExportData({
    payoutsList,
    payoutLinkedComms,
    cycleComms,
    usersMap,
    rankNumberToCode: { 1: 'AO', 2: 'AM' },
    selectedMonth: 12,
    selectedYear: 2026,
  })

  // Held Agent D excluded
  assert.equal(result.agentSummaries.length, 3)
  assert.ok(!result.agentSummaries.some((a) => a.agentId === 'ag-D'))

  const sumA = result.agentSummaries.find((a) => a.agentId === 'ag-A')
  const sumB = result.agentSummaries.find((a) => a.agentId === 'ag-B')
  const sumC = result.agentSummaries.find((a) => a.agentId === 'ag-C')

  // Per-agent counts match strictly payout-associated entries
  assert.equal(sumA.policiesCount, 2)
  assert.equal(sumA.carriedForwardCount, 1)
  assert.equal(sumB.policiesCount, 1) // Late unpaid c-B-late-unpaid NOT counted!
  assert.equal(sumC.policiesCount, 1) // Legacy paid row counted!

  // Exported commission rows strictly exclude held/unpaid entries and preserve Nov source month
  assert.equal(result.exportComms.length, 4)
  assert.ok(!result.exportComms.some((c) => c.id === 'c-B-late-unpaid' || c.id === 'c-D-held'))
  const carriedRow = result.exportComms.find((c) => c.id === 'c-A-nov')
  assert.equal(carriedRow.month, 11)
  assert.equal(carriedRow.year, 2026)

  // Exact TOTALS reconciliation
  const sumPerAgentCounts = result.agentSummaries.reduce((s, a) => s + a.policiesCount, 0)
  assert.equal(sumPerAgentCounts, result.totals.totalEntries)
  assert.equal(result.totals.totalEntries, result.exportComms.length)
  assert.equal(result.totals.totalCarriedForwardEntries, 1)
  assert.equal(result.totals.totalGross, 483.34)
  assert.equal(result.totals.totalNet, 435.00)
})
