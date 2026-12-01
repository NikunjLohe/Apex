import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { calculateAgentCmdForFinancialYear } from '../../src/lib/cmd.js'
import { extractCanonicalBusinessEvents, summarizeAgentBusiness } from '../../src/lib/businessAnalytics.js'
import { calculateMonthlyMfaBatch } from '../../src/lib/mfa.js'

function formatJjCode(seqNum) {
  return `JJ${String(seqNum).padStart(5, '0')}`
}

test('JJ agent ID formatting produces exact 5-digit sequential IDs starting at JJ00001', () => {
  assert.equal(formatJjCode(1), 'JJ00001')
  assert.equal(formatJjCode(2), 'JJ00002')
  assert.equal(formatJjCode(3), 'JJ00003')
  assert.equal(formatJjCode(99), 'JJ00099')
  assert.equal(formatJjCode(99999), 'JJ99999')
  assert.equal(formatJjCode(100000), 'JJ100000')
})

test('admin.js delegates ID generation strictly to centralized DB RPC with zero KB/SM auto-prefix split', () => {
  const src = fs.readFileSync(new URL('../../src/lib/admin.js', import.meta.url), 'utf8')
  assert.match(src, /rpc\(['"]get_next_jj_agent_code['"]\)/)
  assert.doesNotMatch(src, /get_next_kb_agent_code/)
  assert.doesNotMatch(src, /get_next_sm_agent_code/)
  assert.doesNotMatch(src, /const prefix = isSenior \? 'SM' : 'KB'/)
  assert.doesNotMatch(src, /from\(['"]counters['"]\)/)
})

test('JJ, SM, and KB agent IDs all work seamlessly across Business, MFA, and CMD engines', () => {
  const profiles = [
    { id: 'swami6', name: 'Swami 6', sponsorCode: 'SM00006', sponsorId: null, rank: 13, status: 'active' },
    { id: 'legacy-kb', name: 'Legacy KB Agent', sponsorCode: 'KB00099', sponsorId: 'swami6', rank: 2, status: 'active' },
    { id: 'new-jj', name: 'New JJ Agent', sponsorCode: 'JJ00001', sponsorId: 'legacy-kb', rank: 1, status: 'active' },
  ]
  const policies = [
    {
      id: 'pol-1',
      policyNumber: 'APEX-JJ-001',
      agentId: 'new-jj',
      planCode: 'RD5Y',
      planType: 'RD',
      policyYear: 5,
      monthlyAmount: 60000,
      status: 'active',
      startDate: '2026-12-01',
    },
  ]
  const payments = [
    {
      id: 'pay-1',
      policyId: 'pol-1',
      agentId: 'new-jj',
      installmentNumber: 1,
      amount: 60000,
      paidDate: '2026-12-01T10:00:00Z',
      status: 'completed',
    },
  ]

  // 1. Agent & Team Business
  const events = extractCanonicalBusinessEvents({ policies, payments })
  const biz = summarizeAgentBusiness({
    events,
    month: 12,
    year: 2026,
    agentId: 'new-jj',
  })
  assert.equal(biz.totalBusiness, 60000)

  // 2. Cascading MFA (Rank 1 JJ00001 qualifies ₹50k -> ₹10k excess cascades to Rank 2 KB00099)
  const mfa = calculateMonthlyMfaBatch({
    profiles,
    policies,
    payments,
    month: 12,
    year: 2026,
  })
  const jjMfa = mfa.records.find((r) => r.agentId === 'new-jj')
  const kbMfa = mfa.records.find((r) => r.agentId === 'legacy-kb')
  assert.equal(jjMfa.sponsorCode, 'JJ00001')
  assert.equal(jjMfa.isQualified, true)
  assert.equal(kbMfa.sponsorCode, 'KB00099')
  assert.equal(kbMfa.cascadingMfaCreditReceived, 10000)

  // 3. CMD Annual Awards (FY 2026-27)
  const cmd = calculateAgentCmdForFinancialYear({
    agent: profiles[2],
    policies,
    payments,
    fyStartYear: 2026,
    now: new Date('2026-12-01T12:00:00+05:30'),
  })
  assert.equal(cmd.record.sponsorCode, 'JJ00001')
  assert.equal(cmd.record.totalCmdBusiness, 60000)
  assert.equal(cmd.record.rdInstallmentsCount, 1)
})
