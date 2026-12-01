import test from 'node:test'
import assert from 'node:assert/strict'
import {
  CMD_ANNUAL_SLABS,
  getCmdSlabForRank,
  getCmdTenureWeightPercentage,
  getFinancialYearForDate,
  getFinancialYearBounds,
  getFinancialYearMonths,
  isClosedCmdFinancialYear,
  isFutureCmdFinancialYear,
  extractCmdContributions,
  calculateAgentCmdForFinancialYear,
  buildCmdExcelSheetsData,
} from '../../src/lib/cmd.js'
import { DEFAULT_PROMOTION_RULES } from '../../src/data/compensation.js'

const AGENT_AO = { id: 'ag-ao', name: 'Agent One', sponsorCode: 'KB00101', rank: 1, status: 'active' }

test('Scenario A: 5Y RD started in Nov 2026 counts only Nov–Mar paid installments in FY 2026-27 (never upfront principal)', () => {
  const policies = [
    {
      id: 'pol-rd5y',
      policyNumber: 'APEX-RD5Y-001',
      agentId: 'ag-ao',
      planCode: 'RD5Y',
      planType: 'RD',
      policyYear: 5,
      monthlyAmount: 10000,
      totalInstallments: 60,
      startDate: '2026-11-10',
      status: 'active',
      customerName: 'Client A',
    },
  ]
  const payments = [
    { id: 'p-1', policyId: 'pol-rd5y', agentId: 'ag-ao', installmentNumber: 1, amount: 10000, paidDate: '2026-11-10T10:00:00Z', status: 'completed' },
    { id: 'p-2', policyId: 'pol-rd5y', agentId: 'ag-ao', installmentNumber: 2, amount: 10000, paidDate: '2026-12-10T10:00:00Z', status: 'completed' },
    { id: 'p-3', policyId: 'pol-rd5y', agentId: 'ag-ao', installmentNumber: 3, amount: 10000, paidDate: '2027-01-10T10:00:00Z', status: 'completed' },
    { id: 'p-4', policyId: 'pol-rd5y', agentId: 'ag-ao', installmentNumber: 4, amount: 10000, paidDate: '2027-02-10T10:00:00Z', status: 'completed' },
    { id: 'p-5', policyId: 'pol-rd5y', agentId: 'ag-ao', installmentNumber: 5, amount: 10000, paidDate: '2027-03-10T10:00:00Z', status: 'completed' },
  ]

  const res = calculateAgentCmdForFinancialYear({
    agent: AGENT_AO,
    policies,
    payments,
    fyStartYear: 2026,
    now: new Date('2027-03-15T10:00:00+05:30'),
  })

  // 5 installments * ₹10,000 * 100% = ₹50,000 (NOT ₹6,00,000 5Y principal or ₹1,20,000 annualized!)
  assert.equal(res.record.fyLabel, 'FY 2026-27')
  assert.equal(res.record.fyStartDate, '2026-04-01')
  assert.equal(res.record.fyEndDate, '2027-03-31')
  assert.equal(res.record.rawBusinessTotal, 50000)
  assert.equal(res.record.totalCmdBusiness, 50000)
  assert.equal(res.record.rdCmdBusiness, 50000)
  assert.equal(res.record.rdInstallmentsCount, 5)
  assert.equal(res.record.cmdTarget, 500000)
  assert.equal(res.record.remainingAmount, 450000)
  assert.equal(res.record.achievementPct, 10)
  assert.equal(res.record.isQualified, false)
  assert.equal(res.record.rewardEarned, 0)

  // Verify 12-month Apr -> Mar breakdown has ₹0 in Apr–Oct and ₹10,000 in Nov–Mar
  assert.equal(res.record.monthlyBreakdown.length, 12)
  assert.equal(res.record.monthlyBreakdown[0].month, 4) // Apr 2026
  assert.equal(res.record.monthlyBreakdown[11].month, 3) // Mar 2027
  const activeMonths = res.record.monthlyBreakdown.filter((m) => m.totalCmd > 0).map((m) => `${m.year}-${m.month}`)
  assert.deepEqual(activeMonths, ['2026-11', '2026-12', '2027-1', '2027-2', '2027-3'])
})

test('Scenario B: April 1 reset starts FY 2027-28 from ₹0 for the same 5Y RD with zero carry-forward', () => {
  const policies = [
    { id: 'pol-rd5y', policyNumber: 'APEX-RD5Y-001', agentId: 'ag-ao', planCode: 'RD5Y', planType: 'RD', policyYear: 5, monthlyAmount: 10000, status: 'active' },
  ]
  const payments = [
    // FY 2026-27 installments (Nov 2026 – Mar 2027)
    { id: 'p-1', policyId: 'pol-rd5y', agentId: 'ag-ao', installmentNumber: 1, amount: 10000, paidDate: '2026-11-10T10:00:00Z', status: 'completed' },
    { id: 'p-2', policyId: 'pol-rd5y', agentId: 'ag-ao', installmentNumber: 2, amount: 10000, paidDate: '2026-12-10T10:00:00Z', status: 'completed' },
    { id: 'p-3', policyId: 'pol-rd5y', agentId: 'ag-ao', installmentNumber: 3, amount: 10000, paidDate: '2027-01-10T10:00:00Z', status: 'completed' },
    { id: 'p-4', policyId: 'pol-rd5y', agentId: 'ag-ao', installmentNumber: 4, amount: 10000, paidDate: '2027-02-10T10:00:00Z', status: 'completed' },
    { id: 'p-5', policyId: 'pol-rd5y', agentId: 'ag-ao', installmentNumber: 5, amount: 10000, paidDate: '2027-03-10T10:00:00Z', status: 'completed' },
    // FY 2027-28 installments (Apr 2027 – May 2027)
    { id: 'p-6', policyId: 'pol-rd5y', agentId: 'ag-ao', installmentNumber: 6, amount: 10000, paidDate: '2027-04-10T10:00:00Z', status: 'completed' },
    { id: 'p-7', policyId: 'pol-rd5y', agentId: 'ag-ao', installmentNumber: 7, amount: 10000, paidDate: '2027-05-10T10:00:00Z', status: 'completed' },
  ]

  // Before April payment is added: FY 2027-28 starts at ₹0!
  const fy27Empty = calculateAgentCmdForFinancialYear({
    agent: AGENT_AO,
    policies,
    payments: payments.slice(0, 5),
    fyStartYear: 2027,
    now: new Date('2027-04-01T09:00:00+05:30'),
  })
  assert.equal(fy27Empty.record.totalCmdBusiness, 0)
  assert.equal(fy27Empty.record.rdInstallmentsCount, 0)

  // With Apr & May 2027 payments: ONLY ₹20,000 in FY 2027-28, and FY 2026-27 stays ₹50,000!
  const fy27 = calculateAgentCmdForFinancialYear({
    agent: AGENT_AO,
    policies,
    payments,
    fyStartYear: 2027,
    now: new Date('2027-05-15T10:00:00+05:30'),
  })
  assert.equal(fy27.record.fyLabel, 'FY 2027-28')
  assert.equal(fy27.record.totalCmdBusiness, 20000)
  assert.equal(fy27.record.rdInstallmentsCount, 2)

  const fy26 = calculateAgentCmdForFinancialYear({
    agent: AGENT_AO,
    policies,
    payments,
    fyStartYear: 2026,
    now: new Date('2027-05-15T10:00:00+05:30'),
  })
  assert.equal(fy26.record.totalCmdBusiness, 50000)
  assert.equal(fy26.record.rdInstallmentsCount, 5)
})

test('Scenario C: Policy tenure weighting applies 25% (1Y), 50% (2Y), 100% (3Y+) to RD, FD, and Pension', () => {
  assert.equal(getCmdTenureWeightPercentage(1), 25)
  assert.equal(getCmdTenureWeightPercentage(2), 50)
  assert.equal(getCmdTenureWeightPercentage(3), 100)
  assert.equal(getCmdTenureWeightPercentage(5), 100)

  const policies = [
    { id: 'rd1', policyNumber: 'RD1', agentId: 'ag-ao', planCode: 'RD1Y', planType: 'RD', policyYear: 1, monthlyAmount: 10000, status: 'active' },
    { id: 'rd2', policyNumber: 'RD2', agentId: 'ag-ao', planCode: 'RD2Y', planType: 'RD', policyYear: 2, monthlyAmount: 10000, status: 'active' },
    { id: 'rd3', policyNumber: 'RD3', agentId: 'ag-ao', planCode: 'RD3Y', planType: 'RD', policyYear: 3, monthlyAmount: 10000, status: 'active' },
    { id: 'rd5', policyNumber: 'RD5', agentId: 'ag-ao', planCode: 'RD5Y', planType: 'RD', policyYear: 5, monthlyAmount: 10000, status: 'active' },
    { id: 'fd1', policyNumber: 'FD1', agentId: 'ag-ao', planCode: 'FD1Y', planType: 'FD', policyYear: 1, fdAmount: 100000, status: 'active' },
    { id: 'fd3', policyNumber: 'FD3', agentId: 'ag-ao', planCode: 'FD3Y', planType: 'FD', policyYear: 3, fdAmount: 100000, status: 'active' },
    { id: 'pn2', policyNumber: 'PN2', agentId: 'ag-ao', planCode: 'PENS2Y', planType: 'PENS', policyYear: 2, fdAmount: 80000, status: 'active' },
  ]
  const payments = [
    { id: 'pr1', policyId: 'rd1', agentId: 'ag-ao', installmentNumber: 1, amount: 10000, paidDate: '2026-11-05T10:00:00Z', status: 'completed' }, // 2,500
    { id: 'pr2', policyId: 'rd2', agentId: 'ag-ao', installmentNumber: 1, amount: 10000, paidDate: '2026-11-05T10:00:00Z', status: 'completed' }, // 5,000
    { id: 'pr3', policyId: 'rd3', agentId: 'ag-ao', installmentNumber: 1, amount: 10000, paidDate: '2026-11-05T10:00:00Z', status: 'completed' }, // 10,000
    { id: 'pr5', policyId: 'rd5', agentId: 'ag-ao', installmentNumber: 1, amount: 10000, paidDate: '2026-11-05T10:00:00Z', status: 'completed' }, // 10,000
    { id: 'pf1', policyId: 'fd1', agentId: 'ag-ao', installmentNumber: 1, amount: 100000, paidDate: '2026-11-05T10:00:00Z', status: 'completed' }, // 25,000
    { id: 'pf3', policyId: 'fd3', agentId: 'ag-ao', installmentNumber: 1, amount: 100000, paidDate: '2026-11-05T10:00:00Z', status: 'completed' }, // 100,000
    { id: 'pp2', policyId: 'pn2', agentId: 'ag-ao', installmentNumber: 1, amount: 80000, paidDate: '2026-11-05T10:00:00Z', status: 'completed' },  // 40,000
  ]

  const res = calculateAgentCmdForFinancialYear({
    agent: AGENT_AO,
    policies,
    payments,
    fyStartYear: 2026,
    now: new Date('2026-12-01T10:00:00+05:30'),
  })

  assert.equal(res.record.rdCmdBusiness, 27500)      // 2500 + 5000 + 10000 + 10000
  assert.equal(res.record.fdCmdBusiness, 125000)     // 25000 + 100000
  assert.equal(res.record.pensionCmdBusiness, 40000) // 40000
  assert.equal(res.record.totalCmdBusiness, 192500)
  assert.equal(res.record.rawBusinessTotal, 320000)
})

test('Scenario D: Unpaid, failed, reversed, pending, cancelled, and duplicate installments are strictly excluded', () => {
  const policies = [
    { id: 'rd3', policyNumber: 'RD3', agentId: 'ag-ao', planCode: 'RD3Y', planType: 'RD', policyYear: 3, monthlyAmount: 5000, status: 'active' },
    { id: 'rd-can', policyNumber: 'RDC', agentId: 'ag-ao', planCode: 'RD3Y', planType: 'RD', policyYear: 3, monthlyAmount: 5000, status: 'cancelled' },
    { id: 'fd3', policyNumber: 'FD3', agentId: 'ag-ao', planCode: 'FD3Y', planType: 'FD', policyYear: 3, fdAmount: 50000, status: 'active' },
  ]
  const payments = [
    { id: 'ok-1', policyId: 'rd3', agentId: 'ag-ao', installmentNumber: 1, amount: 5000, paidDate: '2026-11-01T10:00:00Z', status: 'completed' },
    // Duplicate RD installment #1 (must NOT count again!)
    { id: 'dup-1', policyId: 'rd3', agentId: 'ag-ao', installmentNumber: 1, amount: 5000, paidDate: '2026-11-02T10:00:00Z', status: 'completed' },
    // Non-completed statuses (all must be ignored!)
    { id: 'bad-pend', policyId: 'rd3', agentId: 'ag-ao', installmentNumber: 2, amount: 5000, paidDate: '2026-12-01T10:00:00Z', status: 'pending' },
    { id: 'bad-fail', policyId: 'rd3', agentId: 'ag-ao', installmentNumber: 3, amount: 5000, paidDate: '2026-12-02T10:00:00Z', status: 'failed' },
    { id: 'bad-rev', policyId: 'rd3', agentId: 'ag-ao', installmentNumber: 4, amount: 5000, paidDate: '2026-12-03T10:00:00Z', status: 'reversed' },
    { id: 'bad-unp', policyId: 'rd3', agentId: 'ag-ao', installmentNumber: 5, amount: 5000, paidDate: '2026-12-04T10:00:00Z', status: 'unpaid' },
    // Cancelled policy payment (must be ignored!)
    { id: 'bad-can', policyId: 'rd-can', agentId: 'ag-ao', installmentNumber: 1, amount: 5000, paidDate: '2026-11-05T10:00:00Z', status: 'completed' },
    // FD valid + accidental duplicate second payment (FD counts ONCE only!)
    { id: 'fd-ok', policyId: 'fd3', agentId: 'ag-ao', installmentNumber: 1, amount: 50000, paidDate: '2026-11-10T10:00:00Z', status: 'completed' },
    { id: 'fd-dup', policyId: 'fd3', agentId: 'ag-ao', installmentNumber: 2, amount: 50000, paidDate: '2026-12-10T10:00:00Z', status: 'completed' },
  ]

  const items = extractCmdContributions({ policies, payments, fyStartYear: 2026, agentId: 'ag-ao' })
  assert.equal(items.length, 2)
  assert.deepEqual(items.map((i) => i.paymentId).sort(), ['fd-ok', 'ok-1'])
  assert.equal(items.reduce((s, i) => s + i.cmdEligibleAmount, 0), 55000)
})

test('Scenario E: IST Financial-Year boundary splits March 31 23:59:59 IST vs April 1 00:00:00 IST accurately', () => {
  // 2027-03-31 23:59:59 IST === 2027-03-31T18:29:59.000Z => FY 2026-27
  assert.equal(getFinancialYearForDate('2027-03-31T18:29:59.000Z'), 2026)
  // 2027-04-01 00:00:00 IST === 2027-03-31T18:30:00.000Z => FY 2027-28
  assert.equal(getFinancialYearForDate('2027-03-31T18:30:00.000Z'), 2027)

  const policies = [
    { id: 'rd-b', policyNumber: 'RD-BOUND', agentId: 'ag-ao', planCode: 'RD3Y', planType: 'RD', policyYear: 3, monthlyAmount: 10000, status: 'active' },
  ]
  const payments = [
    { id: 'mar-ist', policyId: 'rd-b', agentId: 'ag-ao', installmentNumber: 1, amount: 10000, paidDate: '2027-03-31T18:29:59.000Z', status: 'completed' },
    { id: 'apr-ist', policyId: 'rd-b', agentId: 'ag-ao', installmentNumber: 2, amount: 10000, paidDate: '2027-03-31T18:30:00.000Z', status: 'completed' },
  ]

  const fy26 = extractCmdContributions({ policies, payments, fyStartYear: 2026, agentId: 'ag-ao' })
  const fy27 = extractCmdContributions({ policies, payments, fyStartYear: 2027, agentId: 'ag-ao' })

  assert.equal(fy26.length, 1)
  assert.equal(fy26[0].paymentId, 'mar-ist')
  assert.equal(fy26[0].month, 3)
  assert.equal(fy26[0].year, 2027)

  assert.equal(fy27.length, 1)
  assert.equal(fy27[0].paymentId, 'apr-ist')
  assert.equal(fy27[0].month, 4)
  assert.equal(fy27[0].year, 2027)

  // Period classification checks
  assert.equal(isClosedCmdFinancialYear(2025, new Date('2026-12-01T10:00:00+05:30')), true)
  assert.equal(isClosedCmdFinancialYear(2026, new Date('2026-12-01T10:00:00+05:30')), false)
  assert.equal(isFutureCmdFinancialYear(2027, new Date('2026-12-01T10:00:00+05:30')), true)
  assert.equal(getFinancialYearBounds(2026).fyStartDate, '2026-04-01')
  assert.equal(getFinancialYearBounds(2026).fyEndDate, '2027-03-31')
  assert.equal(getFinancialYearMonths(2026).length, 12)
})

test('Scenario F: All 10 supplied ranks match exact annual targets/rewards and Ranks 11–18 preserve existing rules', () => {
  const expected1To10 = [
    [1,  'AO',  500000,    10000],
    [2,  'AM',  1500000,   15000],
    [3,  'ADM', 2500000,   25000],
    [4,  'DM',  4000000,   40000],
    [5,  'SDM', 6000000,   60000],
    [6,  'CM',  8000000,   80000],
    [7,  'AGM', 12000000,  120000],
    [8,  'GM',  15000000,  150000],
    [9,  'ZM',  20000000,  225000],
    [10, 'ED',  30000000,  350000],
  ]

  for (const [rank, code, target, reward] of expected1To10) {
    const slab = getCmdSlabForRank(rank)
    assert.equal(slab.code, code)
    assert.equal(slab.cmdTarget, target)
    assert.equal(slab.cmdReward, reward)
    assert.equal(DEFAULT_PROMOTION_RULES[code].cmdTarget, target)
    assert.equal(DEFAULT_PROMOTION_RULES[code].cmd, reward)

    // Verify exact qualification boundary (target - 1 => 0 reward; exact target => full reward)
    const ag = { id: `ag-${rank}`, name: `Agent ${code}`, sponsorCode: `KB${rank}`, rank, status: 'active' }
    const pol = [{ id: `p-${rank}`, policyNumber: `P-${rank}`, agentId: ag.id, planCode: 'FD3Y', planType: 'FD', policyYear: 3, fdAmount: target - 1, status: 'active' }]
    const payBelow = [{ id: `py-b-${rank}`, policyId: `p-${rank}`, agentId: ag.id, installmentNumber: 1, amount: target - 1, paidDate: '2026-11-15T10:00:00Z', status: 'completed' }]
    const resBelow = calculateAgentCmdForFinancialYear({ agent: ag, policies: pol, payments: payBelow, fyStartYear: 2026, now: new Date('2026-12-01T10:00:00+05:30') })
    assert.equal(resBelow.record.isQualified, false)
    assert.equal(resBelow.record.rewardEarned, 0)

    const polMet = [{ ...pol[0], fdAmount: target }]
    const payMet = [{ ...payBelow[0], amount: target }]
    const resMet = calculateAgentCmdForFinancialYear({ agent: ag, policies: polMet, payments: payMet, fyStartYear: 2026, now: new Date('2026-12-01T10:00:00+05:30') })
    assert.equal(resMet.record.isQualified, true)
    assert.equal(resMet.record.rewardEarned, reward)
    assert.equal(resMet.record.status, 'achieved')
  }

  // Ranks 11–18 MUST preserve existing targets & rewards unchanged
  const expected11To18 = [
    [11, 'SED', 30000000,  225000],
    [12, 'MD',  40000000,  300000],
    [13, 'CMD', 55000000,  412500],
    [14, 'AVP', 70000000,  525000],
    [15, 'VP',  90000000,  675000],
    [16, 'SVP', 110000000, 550000],
    [17, 'EVP', 150000000, 750000],
    [18, 'MGD', 200000000, 1000000],
  ]
  for (const [rank, code, target, reward] of expected11To18) {
    assert.equal(CMD_ANNUAL_SLABS[rank].code, code)
    assert.equal(CMD_ANNUAL_SLABS[rank].cmdTarget, target)
    assert.equal(CMD_ANNUAL_SLABS[rank].cmdReward, reward)
    assert.equal(DEFAULT_PROMOTION_RULES[code].cmdTarget, target)
    assert.equal(DEFAULT_PROMOTION_RULES[code].cmd, reward)
  }
})

test('Scenario G: Finalized/locked FY records and snapshotted ranks are immutable against subsequent policy/rank changes', () => {
  const lockedFy25 = {
    id: 'rec-2025',
    agentId: 'ag-ao',
    agentName: 'Agent One',
    sponsorCode: 'KB00101',
    fyStartYear: 2025,
    fyEndYear: 2026,
    fyLabel: 'FY 2025-26',
    fyDisplayLabel: 'FY 2025–26',
    rankSnapshot: 1,
    rankCodeSnapshot: 'AO',
    cmdTarget: 500000,
    cmdReward: 10000,
    totalCmdBusiness: 550000,
    rewardEarned: 10000,
    isQualified: true,
    status: 'achieved',
    awardPayoutStatus: 'paid',
    isLocked: true,
  }

  // Agent promoted to Rank 4 (DM) and original policy later cancelled -> locked FY 2025-26 MUST NOT change!
  const promotedAgent = { ...AGENT_AO, rank: 4, status: 'inactive' }
  const resLocked = calculateAgentCmdForFinancialYear({
    agent: promotedAgent,
    policies: [],
    payments: [],
    fyStartYear: 2025,
    existingRecord: lockedFy25,
    now: new Date('2026-12-01T10:00:00+05:30'),
  })
  assert.equal(resLocked.fromLockedSnapshot, true)
  assert.equal(resLocked.record.rankSnapshot, 1)
  assert.equal(resLocked.record.totalCmdBusiness, 550000)
  assert.equal(resLocked.record.rewardEarned, 10000)
  assert.equal(resLocked.record.status, 'achieved')

  // Mid-year promotion during open FY 2026-27 preserves initialized AO snapshot target & reward
  const openFy26Snapshot = {
    id: 'rec-2026',
    agentId: 'ag-ao',
    rankSnapshot: 1,
    rankCodeSnapshot: 'AO',
    rankNameSnapshot: 'Administrative Officer',
    cmdTarget: 500000,
    cmdReward: 10000,
    isLocked: false,
  }
  const pol = [{ id: 'p-1', policyNumber: 'P-1', agentId: 'ag-ao', planCode: 'FD5Y', planType: 'FD', policyYear: 5, fdAmount: 520000, status: 'active' }]
  const pay = [{ id: 'py-1', policyId: 'p-1', agentId: 'ag-ao', installmentNumber: 1, amount: 520000, paidDate: '2026-11-20T10:00:00Z', status: 'completed' }]
  const resMidYearPromo = calculateAgentCmdForFinancialYear({
    agent: { ...AGENT_AO, rank: 3 }, // Promoted to ADM mid-year
    policies: pol,
    payments: pay,
    fyStartYear: 2026,
    existingRecord: openFy26Snapshot,
    now: new Date('2026-12-01T10:00:00+05:30'),
  })
  assert.equal(resMidYearPromo.record.rankSnapshot, 1)
  assert.equal(resMidYearPromo.record.cmdTarget, 500000)
  assert.equal(resMidYearPromo.record.rewardEarned, 10000)
  assert.equal(resMidYearPromo.record.isQualified, true)

  // Excel builder reconciles totals across summary, agent rows, and contributions
  const excel = buildCmdExcelSheetsData({
    fyStartYear: 2026,
    records: [resMidYearPromo.record],
    contributionsByAgent: { 'ag-ao': resMidYearPromo.contributions },
  })
  assert.equal(excel.agentRows.length, 1)
  assert.equal(excel.contribRows.length, 1)
  assert.equal(excel.summary.totalCmdBusiness, 520000)
  assert.equal(excel.summary.totalRewardsEarned, 10000)
})
