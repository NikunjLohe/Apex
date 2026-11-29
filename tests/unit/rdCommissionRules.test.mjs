import test from 'node:test'
import assert from 'node:assert/strict'
import { calculateCommissions } from '../../src/lib/commissionEngine.js'
import { getActivePolicyYear } from '../../src/data/compensation.js'
import { RANKS } from '../../src/data/ranks.js'

const MASTER = {
  RD5Y: {
    1: { AO: 9, AM: 3, MGD: 0.15 },
    2: { AO: 5, AM: 1, MGD: 0.1 },
  },
  RD1Y: {
    1: { AO: 4, AM: 1, MGD: 0.1 },
  },
}

const USERS = {
  mgd: { id: 'mgd', name: 'MGD', rank: 18, sponsorId: null },
  am: { id: 'am', name: 'AM', rank: 2, sponsorId: 'mgd' },
  ao: { id: 'ao', name: 'AO', rank: 1, sponsorId: 'am' },
}

test('RD calculates commission strictly on that paid month installment amount (not x12)', () => {
  const entries = calculateCommissions({
    businessAmount: 5000,
    plan: { planCode: 'RD5Y', planType: 'RD', policyYear: 5, totalInstallments: 60 },
    baseAgent: USERS.ao,
    usersMap: USERS,
    commissionMaster: MASTER,
    ranksList: RANKS,
    customer: { id: 'c1', name: 'Cust 1', account: 'C001' },
    policyInfo: { id: 'p1', number: 'APEX-PLN-37385' },
    monthNum: 11,
    yearNum: 2026,
    installmentNumber: 1,
    paidDate: '2026-11-28T00:00:00.000Z',
  })

  const byId = Object.fromEntries(entries.map((e) => [e.agentId, e]))
  assert.equal(byId.ao.policyYear, 1)
  assert.equal(byId.ao.businessAmount, 5000)
  assert.equal(byId.ao.percentage, 9)
  assert.equal(byId.ao.amount, 450)
  assert.equal(byId.am.amount, 150)
  assert.equal(byId.mgd.percentage, 0.15)
  assert.equal(byId.mgd.amount, 7.5)
})

test('Two RD installments paid in same calendar month calculate separately in that same month', () => {
  const inst1 = calculateCommissions({
    businessAmount: 1000,
    plan: { planCode: 'RD1Y', planType: 'RD', policyYear: 1, totalInstallments: 12 },
    baseAgent: USERS.ao,
    usersMap: USERS,
    commissionMaster: MASTER,
    ranksList: RANKS,
    customer: { id: 'c1', name: 'Cust 1', account: 'C001' },
    policyInfo: { id: 'p2', number: 'APEX-PLN-24604' },
    monthNum: 11,
    yearNum: 2026,
    installmentNumber: 1,
    paidDate: '2026-11-15T00:00:00.000Z',
  })
  const inst2 = calculateCommissions({
    businessAmount: 1000,
    plan: { planCode: 'RD1Y', planType: 'RD', policyYear: 1, totalInstallments: 12 },
    baseAgent: USERS.ao,
    usersMap: USERS,
    commissionMaster: MASTER,
    ranksList: RANKS,
    customer: { id: 'c1', name: 'Cust 1', account: 'C001' },
    policyInfo: { id: 'p2', number: 'APEX-PLN-24604' },
    monthNum: 11,
    yearNum: 2026,
    installmentNumber: 2,
    paidDate: '2026-11-16T00:00:00.000Z',
  })

  assert.equal(inst1.find((e) => e.agentId === 'ao').amount, 40)
  assert.equal(inst2.find((e) => e.agentId === 'ao').amount, 40)
  assert.equal(inst1.find((e) => e.agentId === 'ao').installment, 1)
  assert.equal(inst2.find((e) => e.agentId === 'ao').installment, 2)
  assert.equal(inst2.find((e) => e.agentId === 'ao').month, 11)
})

test('RD switches to Year 2 commission rates only from installment #13 onward', () => {
  assert.equal(getActivePolicyYear({ planCode: 'RD5Y', planType: 'RD', policyYear: 5 }, 12), 1)
  assert.equal(getActivePolicyYear({ planCode: 'RD5Y', planType: 'RD', policyYear: 5 }, 13), 2)

  const inst13 = calculateCommissions({
    businessAmount: 5000,
    plan: { planCode: 'RD5Y', planType: 'RD', policyYear: 5, totalInstallments: 60 },
    baseAgent: USERS.ao,
    usersMap: USERS,
    commissionMaster: MASTER,
    ranksList: RANKS,
    customer: { id: 'c1', name: 'Cust 1', account: 'C001' },
    policyInfo: { id: 'p1', number: 'APEX-PLN-37385' },
    monthNum: 11,
    yearNum: 2027,
    installmentNumber: 13,
    paidDate: '2027-11-28T00:00:00.000Z',
  })

  assert.equal(inst13.find((e) => e.agentId === 'ao').policyYear, 2)
  assert.equal(inst13.find((e) => e.agentId === 'ao').percentage, 5)
  assert.equal(inst13.find((e) => e.agentId === 'ao').amount, 250)
})
