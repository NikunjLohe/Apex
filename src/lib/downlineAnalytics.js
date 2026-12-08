import { productLongLabel } from '../data/products.js'
// ============================================================================
// APEX — Downline Business Analytics & Excel Export Engine
// ============================================================================
import * as xlsx from 'xlsx'
import { fmtDate } from '../utils/format.js'
import {
  resolvePlanCategory,
  extractCanonicalBusinessEvents,
  summarizeAgentBusiness,
} from './businessAnalytics.js'

/**
 * Calculates single-policy business credit following canonical APEX rules:
 * - When `payments` are passed: RD counts sum of qualifying credited installments;
 *   FD / Pension counts first qualifying deposit amount once.
 * - Row-level single-policy fallback (without full payments array): uses actual
 *   totalPaid credited on the policy for RD (never monthlyAmount * 12).
 */
export function calculatePolicyBusiness(p, payments = null) {
  if (!p) return { category: 'FD', isRD: false, isFD: false, isPension: false, businessAmount: 0, collectionsAmount: 0 }

  const category = resolvePlanCategory(p)
  const isRD = category === 'RD'
  const isPension = category === 'PENS'
  const isFD = category === 'FD'

  let businessAmount = 0
  let collectionsAmount = 0

  if (Array.isArray(payments)) {
    const events = extractCanonicalBusinessEvents({ policies: [p], payments })
    businessAmount = events.reduce((s, e) => s + e.creditAmount, 0)
    collectionsAmount = businessAmount
  } else {
    if (isRD) {
      const paid = Number(p.totalPaid ?? p.total_paid ?? 0)
      const inst = Number(p.paidInstallments ?? p.paid_installments ?? 0)
      const monthly = Number(p.monthlyAmount ?? p.monthly_amount ?? p.installmentAmount ?? 0)
      businessAmount = paid > 0 ? paid : (inst > 0 ? monthly * inst : monthly)
    } else {
      businessAmount = Number(p.fdAmount ?? p.fd_amount ?? p.totalPaid ?? p.total_paid ?? p.totalAmount ?? 0)
    }
    collectionsAmount = Number(p.totalPaid ?? p.total_paid ?? businessAmount)
  }

  return {
    category,
    isRD,
    isFD,
    isPension,
    businessAmount: Math.round((Number(businessAmount) || 0) * 100) / 100,
    collectionsAmount: Math.round((Number(collectionsAmount) || 0) * 100) / 100,
  }
}

/**
 * Builds bidirectional hierarchy maps and descendant lookup from an array of profiles.
 */
export function buildHierarchyMap(allProfiles = []) {
  const byId = new Map()
  const byCode = new Map()
  const childrenMap = new Map() // parentId -> childIds[]
  const parentMap = new Map()   // childId -> parentId

  allProfiles.forEach(p => {
    if (!p) return
    const id = p.id || p.uid
    byId.set(id, p)
    if (p.sponsorCode) byCode.set(String(p.sponsorCode).toUpperCase(), p)
    if (p.agentCode) byCode.set(String(p.agentCode).toUpperCase(), p)
  })

  allProfiles.forEach(p => {
    if (!p) return
    const id = p.id || p.uid
    const sponsorId = p.sponsorId || p.sponsor_id || p.referredBy

    if (sponsorId && sponsorId !== 'none' && sponsorId !== id) {
      // Find parent id (could be UUID or sponsorCode)
      let resolvedParentId = sponsorId
      if (byId.has(sponsorId)) {
        resolvedParentId = sponsorId
      } else if (byCode.has(String(sponsorId).toUpperCase())) {
        resolvedParentId = byCode.get(String(sponsorId).toUpperCase()).id
      }

      parentMap.set(id, resolvedParentId)
      if (!childrenMap.has(resolvedParentId)) {
        childrenMap.set(resolvedParentId, [])
      }
      childrenMap.get(resolvedParentId).push(id)
    }
  })

  // Helper to get direct children
  const getDirectChildren = (parentId) => {
    return (childrenMap.get(parentId) || []).map(cid => byId.get(cid)).filter(Boolean)
  }

  // Helper to get all descendants (subtree excluding root)
  const getAllDescendants = (rootId) => {
    const list = []
    const visited = new Set([rootId])
    const queue = [...(childrenMap.get(rootId) || [])]

    while (queue.length > 0) {
      const cid = queue.shift()
      if (visited.has(cid)) continue
      visited.add(cid)
      const child = byId.get(cid)
      if (child) {
        list.push(child)
        const grandChildren = childrenMap.get(cid) || []
        grandChildren.forEach(gId => {
          if (!visited.has(gId)) queue.push(gId)
        })
      }
    }
    return list
  }

  // Helper to compute hierarchy distance (1 = direct child, 2 = grandchild, etc.)
  const getHierarchyLevel = (targetId, rootId) => {
    if (targetId === rootId) return 0
    let level = 0
    let curr = targetId
    const visited = new Set()

    while (curr && curr !== rootId && !visited.has(curr)) {
      visited.add(curr)
      level += 1
      curr = parentMap.get(curr)
    }

    return curr === rootId ? level : -1
  }

  return {
    byId,
    byCode,
    childrenMap,
    parentMap,
    getDirectChildren,
    getAllDescendants,
    getHierarchyLevel
  }
}

/**
 * Computes complete business metrics for an agent and their downline network.
 * Guarantees zero double counting:
 * Total Network Business = Personal Business + sum of Personal Business of all descendants.
 */
export function calculateAgentBusinessMetrics({
  agentId,
  allProfiles = [],
  policies = [],
  payments = [],
  commissions = [],
  customers = [],
  hierarchyMap = null,
  month = null,
  year = null,
}) {
  const map = hierarchyMap || buildHierarchyMap(allProfiles)
  const agent = map.byId.get(agentId) || null

  const directDownline = map.getDirectChildren(agentId)
  const allDescendants = map.getAllDescendants(agentId)

  const directDownlineIds = new Set(directDownline.map(a => a.id))
  const descendantIds = new Set(allDescendants.map(a => a.id))
  const networkIds = new Set([agentId, ...descendantIds])

  const canonicalEvents = extractCanonicalBusinessEvents({
    policies,
    payments,
    allowedAgentIds: networkIds,
  })

  // Group policies by agent
  const policiesByAgent = new Map()
  policies.forEach(p => {
    const aid = p.agentId || p.agent_id
    if (!policiesByAgent.has(aid)) policiesByAgent.set(aid, [])
    policiesByAgent.get(aid).push(p)
  })

  // 1. Personal Business (credited events for self in optional month/year)
  const personalPolicies = policiesByAgent.get(agentId) || []
  const personalSummary = summarizeAgentBusiness({
    events: canonicalEvents,
    agentId,
    month,
    year,
  })
  const personalBusiness = personalSummary.totalBusiness
  const personalRDBusiness = personalSummary.rdBusiness
  const personalFDBusiness = personalSummary.fdBusiness
  const personalPensionBusiness = personalSummary.pensionBusiness
  const personalCollections = personalBusiness
  const personalActivePolicies = personalPolicies.filter(p => p.status === 'active').length

  // 2. Direct Downline Business (credited events for direct children)
  let directDownlineBusiness = 0
  directDownline.forEach(child => {
    const childSum = summarizeAgentBusiness({ events: canonicalEvents, agentId: child.id, month, year })
    directDownlineBusiness += childSum.totalBusiness
  })
  directDownlineBusiness = Math.round(directDownlineBusiness * 100) / 100

  // 3. Network Business (Personal + all descendants — single-counted per credited event)
  const networkSummary = summarizeAgentBusiness({
    events: canonicalEvents,
    agentId: null,
    month,
    year,
  })
  const totalNetworkBusiness = networkSummary.totalBusiness
  const networkRDBusiness = networkSummary.rdBusiness
  const networkFDBusiness = networkSummary.fdBusiness
  const networkPensionBusiness = networkSummary.pensionBusiness
  const networkCollections = totalNetworkBusiness

  let totalNetworkPolicies = personalPolicies.length
  let networkActivePolicies = personalActivePolicies
  const networkPolicies = [...personalPolicies]

  allDescendants.forEach(desc => {
    const descPols = policiesByAgent.get(desc.id) || []
    descPols.forEach(p => {
      networkPolicies.push(p)
      if (p.status === 'active') networkActivePolicies += 1
      totalNetworkPolicies += 1
    })
  })

  // 4. Customers count
  const uniquePersonalCust = new Set()
  customers.forEach(c => {
    if (c.enrolledBy === agentId || c.enrolled_by === agentId) {
      uniquePersonalCust.add(c.id || c.customer_id)
    }
  })
  personalPolicies.forEach(p => {
    const cid = p.customerId || p.customer_id || p.customerAccount
    if (cid) uniquePersonalCust.add(cid)
  })

  const uniqueNetworkCust = new Set(uniquePersonalCust)
  customers.forEach(c => {
    const enr = c.enrolledBy || c.enrolled_by
    if (networkIds.has(enr)) {
      uniqueNetworkCust.add(c.id || c.customer_id)
    }
  })
  networkPolicies.forEach(p => {
    const cid = p.customerId || p.customer_id || p.customerAccount
    if (cid) uniqueNetworkCust.add(cid)
  })

  // 5. Commissions earned by this agent
  const totalCommissionGenerated = commissions
    .filter(c => (c.agentId || c.agent_id) === agentId)
    .reduce((sum, c) => sum + (Number(c.amount) || 0), 0)

  // Period collections across the network or personal payments
  const finalCollections = personalCollections

  return {
    agent,
    directDownlineCount: directDownline.length,
    networkDownlineCount: allDescendants.length,
    directDownlineIds,

    // Core Business Metrics (payment-attributed)
    totalBusinessGenerated: personalBusiness,
    personalBusiness,
    directDownlineBusiness,
    totalNetworkBusiness,

    // Fresh Business (selected period or current IST month)
    freshBusiness: personalSummary.freshBusiness,
    freshRdBusiness: personalSummary.freshRdBusiness,
    freshFdBusiness: personalSummary.freshFdBusiness,
    freshPensionBusiness: personalSummary.freshPensionBusiness,
    networkFreshBusiness: networkSummary.freshBusiness,

    // Plan Type Breakdowns
    personalRDBusiness,
    personalFDBusiness,
    personalPensionBusiness,
    networkRDBusiness,
    networkFDBusiness,
    networkPensionBusiness,

    // Policy & Customer Counts
    personalPoliciesCount: personalPolicies.length,
    totalPolicies: totalNetworkPolicies,
    activePolicies: networkActivePolicies,
    personalCustomersCount: uniquePersonalCust.size,
    totalCustomers: uniqueNetworkCust.size,

    // Financial Flow
    totalCollections: finalCollections,
    networkCollections,
    totalCommissionGenerated,

    // Supporting event rows & lists
    personalEvents: personalSummary.items,
    networkEvents: networkSummary.items,
    directDownline,
    allDescendants,
    personalPolicies,
    networkPolicies,
  }
}

/**
 * Builds complete tabular rows for every agent in the network downline (including root).
 */
export function generateDownlineTable({
  rootAgentId,
  rootId = null,
  allProfiles = [],
  policies = [],
  payments = [],
  customers = [],
  hierarchyMap = null,
  month = null,
  year = null,
}) {
  const effectiveRootId = rootAgentId || rootId
  const map = hierarchyMap || buildHierarchyMap(allProfiles)
  const rootAgent = map.byId.get(effectiveRootId)
  if (!rootAgent) return []

  const allDescendants = map.getAllDescendants(effectiveRootId)
  const targets = [rootAgent, ...allDescendants]
  const networkIds = new Set(targets.map((t) => t.id))

  const canonicalEvents = extractCanonicalBusinessEvents({
    policies,
    payments,
    allowedAgentIds: networkIds,
  })

  // Policies map
  const policiesByAgent = new Map()
  policies.forEach(p => {
    const aid = p.agentId || p.agent_id
    if (!policiesByAgent.has(aid)) policiesByAgent.set(aid, [])
    policiesByAgent.get(aid).push(p)
  })

  // Customers map
  const customersByAgent = new Map()
  customers.forEach(c => {
    const aid = c.enrolledBy || c.enrolled_by
    if (aid) {
      if (!customersByAgent.has(aid)) customersByAgent.set(aid, new Set())
      customersByAgent.get(aid).add(c.id || c.customer_id)
    }
  })

  return targets.map(agent => {
    const aid = agent.id
    const level = map.getHierarchyLevel(aid, effectiveRootId)
    const directChildren = map.getDirectChildren(aid)
    const descendants = map.getAllDescendants(aid)

    const ownPols = policiesByAgent.get(aid) || []
    const ownSum = summarizeAgentBusiness({ events: canonicalEvents, agentId: aid, month, year })
    const personalBiz = ownSum.totalBusiness
    const rdVol = ownSum.rdBusiness
    const fdVol = ownSum.fdBusiness
    const pensVol = ownSum.pensionBusiness

    // Direct Downline Business
    let directDownlineBiz = 0
    directChildren.forEach(child => {
      const cSum = summarizeAgentBusiness({ events: canonicalEvents, agentId: child.id, month, year })
      directDownlineBiz += cSum.totalBusiness
    })
    directDownlineBiz = Math.round(directDownlineBiz * 100) / 100

    // Total Network Business
    let networkBiz = personalBiz
    descendants.forEach(desc => {
      const dSum = summarizeAgentBusiness({ events: canonicalEvents, agentId: desc.id, month, year })
      networkBiz += dSum.totalBusiness
    })
    networkBiz = Math.round(networkBiz * 100) / 100

    // Personal customers
    const custSet = customersByAgent.get(aid) || new Set()
    ownPols.forEach(p => {
      const cid = p.customerId || p.customer_id
      if (cid) custSet.add(cid)
    })

    const parentId = map.parentMap.get(aid)
    const parentAgent = parentId ? map.byId.get(parentId) : null

    return {
      agentId: aid,
      agentName: agent.name || '—',
      sponsorCode: agent.sponsorCode || agent.agentCode || '—',
      rank: agent.rank || 1,
      rankCode: agent.rankCode || `Rank ${agent.rank || 1}`,
      directSponsorName: parentAgent?.name || '—',
      directSponsorId: parentAgent?.sponsorCode || parentAgent?.id || '—',
      hierarchyLevel: level === 0 ? 'Root' : `Level ${level}`,
      levelNumber: level,
      directDownlineCount: directChildren.length,
      networkDownlineCount: descendants.length,
      personalBusiness: personalBiz,
      directDownlineBusiness: directDownlineBiz,
      totalNetworkBusiness: networkBiz,
      rdBusiness: rdVol,
      fdBusiness: fdVol,
      pensionBusiness: pensVol,
      totalPolicies: month || year ? ownSum.totalPoliciesCount : ownPols.length,
      installmentsCount: ownSum.rdInstallmentsCount,
      totalCustomers: custSet.size,
      status: agent.status || 'active',
      joiningDate: agent.createdAt || agent.created_at || '—',
      phone: agent.phone || '—',
      email: agent.email || '—'
    }
  })
}

/**
 * Safely merges local downline table rows with server-verified hierarchy RPC rows.
 * - Prevents partial/self-only local results (under strict RLS) from hiding RPC downline agents.
 * - Deduplicates strictly by stable `agentId`.
 * - Enforces hierarchy boundaries: when RPC rows are present, local rows outside the RPC set are excluded.
 * - Recomputes direct/network counts and subtree business directly from RPC hierarchy edges when local rows are incomplete.
 */
export function mergeDownlineTableWithRpc({
  localRows = [],
  rpcAgents = [],
  rootAgentId = null,
  isPeriodFiltered = false,
} = {}) {
  const round2 = (n) => Math.round((Number(n) || 0) * 100) / 100

  // Deduplicate local rows by stable agentId
  const localById = new Map()
  ;(localRows || []).forEach((row) => {
    const aid = row?.agentId || row?.id
    if (!aid || localById.has(aid)) return
    localById.set(aid, row)
  })

  // Fallback to deduplicated local rows only when RPC returned no agents
  if (!Array.isArray(rpcAgents) || rpcAgents.length === 0) {
    return Array.from(localById.values())
  }

  // Deduplicate RPC agents by stable agentId (preserving hierarchy order)
  const rpcById = new Map()
  rpcAgents.forEach((a) => {
    const aid = a?.agentId || a?.agent_id
    if (!aid || rpcById.has(aid)) return
    rpcById.set(aid, {
      agentId: aid,
      name: a.name || '—',
      sponsorCode: a.sponsorCode || a.sponsor_code || '—',
      rank: Number(a.rank || 1),
      sponsorId: a.sponsorId || a.sponsor_id || null,
      depth: Number(a.depth ?? (a.isSelf || a.is_self || aid === rootAgentId ? 0 : 1)),
      isSelf: Boolean(a.isSelf ?? a.is_self ?? (rootAgentId && aid === rootAgentId)),
      status: a.status || 'active',
      rdBusiness: round2(a.rdBusiness ?? a.rd_business ?? 0),
      fdBusiness: round2(a.fdBusiness ?? a.fd_business ?? 0),
      pensionBusiness: round2(a.pensionBusiness ?? a.pension_business ?? 0),
      totalBusiness: round2(a.totalBusiness ?? a.total_business ?? 0),
      policiesCount: Number(a.policiesCount ?? a.policies_count ?? 0),
      rdInstallmentsCount: Number(a.rdInstallmentsCount ?? a.rd_installments_count ?? 0),
    })
  })

  // Build children adjacency from authoritative RPC hierarchy edges
  const childrenByParent = new Map()
  rpcById.forEach((node) => {
    const pid = node.sponsorId
    if (pid && pid !== node.agentId && rpcById.has(pid)) {
      if (!childrenByParent.has(pid)) childrenByParent.set(pid, [])
      childrenByParent.get(pid).push(node.agentId)
    }
  })

  const getRpcDescendants = (startId) => {
    const descendants = []
    const visited = new Set([startId])
    const queue = [...(childrenByParent.get(startId) || [])]
    while (queue.length > 0) {
      const currId = queue.shift()
      if (visited.has(currId)) continue
      visited.add(currId)
      const curr = rpcById.get(currId)
      if (curr) {
        descendants.push(curr)
        ;(childrenByParent.get(currId) || []).forEach((childId) => {
          if (!visited.has(childId)) queue.push(childId)
        })
      }
    }
    return descendants
  }

  const pickMeta = (primary, fallback, defaultVal = '—') => {
    if (primary && primary !== '—') return primary
    if (fallback && fallback !== '—') return fallback
    return defaultVal
  }

  return Array.from(rpcById.values()).map((ra) => {
    const local = localById.get(ra.agentId) || null
    const directIds = childrenByParent.get(ra.agentId) || []
    const directNodes = directIds.map((cid) => rpcById.get(cid)).filter(Boolean)
    const descendantNodes = getRpcDescendants(ra.agentId)

    const directBiz = round2(directNodes.reduce((s, c) => s + c.totalBusiness, 0))
    const networkBiz = round2(ra.totalBusiness + descendantNodes.reduce((s, d) => s + d.totalBusiness, 0))

    const parentNode = ra.sponsorId ? rpcById.get(ra.sponsorId) : null
    const levelNumber = ra.isSelf ? 0 : Number(ra.depth || local?.levelNumber || 1)

    return {
      agentId: ra.agentId,
      agentName: pickMeta(ra.name, local?.agentName),
      sponsorCode: pickMeta(ra.sponsorCode, local?.sponsorCode),
      rank: ra.rank || local?.rank || 1,
      rankCode: pickMeta(local?.rankCode, `Rank ${ra.rank || 1}`),
      directSponsorName: parentNode ? parentNode.name : pickMeta(local?.directSponsorName, null),
      directSponsorId: parentNode
        ? (parentNode.sponsorCode !== '—' ? parentNode.sponsorCode : parentNode.agentId)
        : pickMeta(local?.directSponsorId, null),
      hierarchyLevel: levelNumber === 0 ? 'Root' : `Level ${levelNumber}`,
      levelNumber,
      directDownlineCount: directNodes.length,
      networkDownlineCount: descendantNodes.length,
      personalBusiness: ra.totalBusiness,
      directDownlineBusiness: directBiz,
      totalNetworkBusiness: networkBiz,
      rdBusiness: ra.rdBusiness,
      fdBusiness: ra.fdBusiness,
      pensionBusiness: ra.pensionBusiness,
      totalPolicies: isPeriodFiltered
        ? ra.policiesCount
        : Math.max(ra.policiesCount, Number(local?.totalPolicies || 0)),
      installmentsCount: ra.rdInstallmentsCount,
      totalCustomers: Number(local?.totalCustomers || 0),
      status: ra.status || local?.status || 'active',
      joiningDate: pickMeta(local?.joiningDate, null),
      phone: pickMeta(local?.phone, null),
      email: pickMeta(local?.email, null),
    }
  })
}

/**
 * Builds Sheet 3 (Business Details) rows for Excel export.
 * When `businessEvents` (period-attributed credited payment events) is supplied,
 * Sheet 3 reconciles 1-to-1 with KPI totals for both By Month and All Time.
 */
export function buildBusinessDetailsSheetRows({ businessEvents = null, policiesList = [] } = {}) {
  if (Array.isArray(businessEvents)) {
    const seen = new Set()
    const deduped = []
    for (const ev of businessEvents) {
      if (!ev) continue
      const key = ev.id || ev.paymentId || `${ev.policyId}::${ev.installmentNumber}::${ev.businessDate}`
      if (seen.has(key)) continue
      seen.add(key)
      deduped.push(ev)
    }

    return deduped.map((ev, idx) => {
      const cat = ev.category || 'RD'
      const credit = Math.round((Number(ev.creditAmount ?? ev.credit_amount ?? 0)) * 100) / 100
      return {
        'Sr. No.': idx + 1,
        'Customer ID': ev.customerCode || ev.customerId || '—',
        'Customer Name': ev.customerName || '—',
        'Policy / Account Number': ev.policyNumber || '—',
        'Agent ID': ev.agentId || '—',
        'Agent Name': ev.agentName || '—',
        'Plan Type': cat,
        Plan: productLongLabel(ev),
        'Plan Code': ev.planCode || cat,
        'Credit Event': cat === 'RD' ? `Installment #${ev.installmentNumber || 1}` : 'Deposit Credited',
        'Business Amount (₹)': Number(credit.toFixed(2)),
        'Total Paid / Collections (₹)': Number(credit.toFixed(2)),
        'Business Credit Date': ev.businessDate ? String(ev.businessDate).split('T')[0] : '—',
        'Status': ev.status || 'completed',
      }
    })
  }

  return (policiesList || []).map((p, idx) => {
    const b = calculatePolicyBusiness(p)
    return {
      'Sr. No.': idx + 1,
      'Customer ID': p.customerId || p.customer_id || p.customerAccount || '—',
      'Customer Name': p.customerName || p.customers?.name || '—',
      'Policy / Account Number': p.policyNumber || p.policy_number || '—',
      'Agent ID': p.agentId || p.agent_id || '—',
      'Agent Name': p.agentName || p.profiles?.name || '—',
      'Plan Type': b.category || (b.isRD ? 'RD' : b.isPension ? 'PENS' : 'FD'),
      Plan: productLongLabel(p),
      'Plan Code': p.planCode || p.plan_code || '—',
      'Business Amount (₹)': Number(b.businessAmount.toFixed(2)),
      'Total Paid / Collections (₹)': Number(b.collectionsAmount.toFixed(2)),
      'Start / Enrollment Date': p.startDate ? (String(p.startDate).split('T')[0]) : '—',
      'Policy Status': p.status || 'active',
    }
  })
}

/**
 * Aggregates business performance by Rank (1 to 18).
 */
export function generateRankSummary(downlineTable = []) {
  const rankMap = new Map()

  for (let r = 1; r <= 18; r++) {
    rankMap.set(r, {
      rank: r,
      agentCount: 0,
      totalPolicies: 0,
      personalBusiness: 0,
      totalNetworkBusiness: 0,
      agents: []
    })
  }

  downlineTable.forEach(row => {
    const r = Number(row.rank) || 1
    if (rankMap.has(r)) {
      const item = rankMap.get(r)
      item.agentCount += 1
      item.totalPolicies += row.totalPolicies
      item.personalBusiness += row.personalBusiness
      item.totalNetworkBusiness += row.totalNetworkBusiness
      item.agents.push(row)
    }
  })

  return Array.from(rankMap.values()).filter(r => r.agentCount > 0)
}

/**
 * Exports complete 5-sheet agent and downline report to an Excel (.xlsx) file.
 */
export function exportAgentExcelReport({
  rootAgent,
  metrics,
  downlineTable = [],
  policiesList = [],
  businessEvents = null,
  periodLabel = 'All Time',
  rankSummary = [],
  isAgentScope = false
}) {
  const wb = xlsx.utils.book_new()
  const genDateStr = new Date().toLocaleString('en-IN', {
    dateStyle: 'medium',
    timeStyle: 'short'
  })

  const autoFit = (ws, rows) => {
    if (!rows || rows.length === 0) return
    const keys = Object.keys(rows[0])
    ws['!cols'] = keys.map(k => {
      let maxLen = String(k).length
      rows.forEach(r => {
        const val = r[k]
        if (val !== null && val !== undefined) {
          const l = String(val).length
          if (l > maxLen) maxLen = l
        }
      })
      return { wch: Math.min(Math.max(maxLen + 4, 12), 40) }
    })
  }

  // ───────────────────────────────────────────────────────────────────────────
  // SHEET 1: Agent Profile & Business Summary
  // ───────────────────────────────────────────────────────────────────────────
  const profileHeader = [
    ['APEX MULTISOLUTIONS — AGENT PROFILE & BUSINESS REPORT'],
    ['Generated On:', genDateStr],
    ['Report Scope:', isAgentScope ? 'Authorized Network Downline' : 'Complete Executive Audit'],
    ['Business Period:', periodLabel],
    [''],
    ['AGENT BASIC INFORMATION', 'VALUE'],
    ['Agent Name', rootAgent?.name || '—'],
    ['Agent ID / UUID', rootAgent?.id || '—'],
    ['Sponsor Code', rootAgent?.sponsorCode || rootAgent?.agentCode || '—'],
    ['Rank Level', rootAgent?.rank || 1],
    ['Email Address', rootAgent?.email || '—'],
    ['Mobile Number', rootAgent?.phone || '—'],
    ['Branch', rootAgent?.branchName || '—'],
    ['Current Status', (rootAgent?.status || 'active').toUpperCase()],
    ['Joining Date', rootAgent?.createdAt ? fmtDate(rootAgent.createdAt) : '—'],
    ['Direct Sponsor', rootAgent?.sponsorName ? `${rootAgent.sponsorName} (${rootAgent.sponsorId || '—'})` : 'Root Leader'],
    [''],
    ['BUSINESS SUMMARY METRICS', 'AMOUNT / COUNT'],
    ['Total Personal Business (₹)', Number(metrics?.personalBusiness?.toFixed(2) || 0)],
    ['Direct Downline Business (₹)', Number(metrics?.directDownlineBusiness?.toFixed(2) || 0)],
    ['Total Network Business (₹)', Number(metrics?.totalNetworkBusiness?.toFixed(2) || 0)],
    ['Total RD Business (₹)', Number(metrics?.networkRDBusiness?.toFixed(2) || 0)],
    ['Total FD Business (₹)', Number(metrics?.networkFDBusiness?.toFixed(2) || 0)],
    ['Total Pension Business (₹)', Number(metrics?.networkPensionBusiness?.toFixed(2) || 0)],
    ['Total Policies', metrics?.totalPolicies || 0],
    ['Active Policies', metrics?.activePolicies || 0],
    ['Total Network Customers', metrics?.totalCustomers || 0],
    ['Total Collections (₹)', Number(metrics?.totalCollections?.toFixed(2) || 0)],
    ['Total Commissions Earned (₹)', Number(metrics?.totalCommissionGenerated?.toFixed(2) || 0)],
    ['Total Direct Downline Agents', metrics?.directDownlineCount || 0],
    ['Total Network Downline Agents', metrics?.networkDownlineCount || 0],
  ]

  const ws1 = xlsx.utils.aoa_to_sheet(profileHeader)
  ws1['!cols'] = [{ wch: 32 }, { wch: 45 }]
  xlsx.utils.book_append_sheet(wb, ws1, 'Agent Profile')

  // ───────────────────────────────────────────────────────────────────────────
  // SHEET 2: Complete Downline Hierarchy
  // ───────────────────────────────────────────────────────────────────────────
  const downlineRows = downlineTable.map((row, idx) => ({
    'Sr. No.': idx + 1,
    'Agent Name': row.agentName,
    'Agent ID': row.agentId,
    'Sponsor Code': row.sponsorCode,
    'Rank': row.rank,
    'Hierarchy Level': row.hierarchyLevel,
    'Parent / Sponsor Name': row.directSponsorName,
    'Parent / Sponsor Code': row.directSponsorId,
    'Direct Downline Count': row.directDownlineCount,
    'Total Network Downline': row.networkDownlineCount,
    'Personal Business (₹)': Number(row.personalBusiness.toFixed(2)),
    'Total Network Business (₹)': Number(row.totalNetworkBusiness.toFixed(2)),
    'Status': row.status
  }))

  const ws2 = xlsx.utils.json_to_sheet(downlineRows)
  autoFit(ws2, downlineRows)
  xlsx.utils.book_append_sheet(wb, ws2, 'Complete Downline')

  // ───────────────────────────────────────────────────────────────────────────
  // SHEET 3: Business Details (Period-Attributed Credited Business Events)
  // ───────────────────────────────────────────────────────────────────────────
  const businessRows = buildBusinessDetailsSheetRows({ businessEvents, policiesList })

  const ws3 = xlsx.utils.json_to_sheet(businessRows)
  autoFit(ws3, businessRows)
  xlsx.utils.book_append_sheet(wb, ws3, 'Business Details')

  // ───────────────────────────────────────────────────────────────────────────
  // SHEET 4: Agent-wise Business Summary
  // ───────────────────────────────────────────────────────────────────────────
  const agentSummaryRows = downlineTable.map((row, idx) => ({
    'Sr. No.': idx + 1,
    'Agent Name': row.agentName,
    'Agent ID': row.agentId,
    'Sponsor Code': row.sponsorCode,
    'Rank': row.rank,
    'Direct Sponsor': row.directSponsorName,
    'Personal Business (₹)': Number(row.personalBusiness.toFixed(2)),
    'Direct Downline Business (₹)': Number(row.directDownlineBusiness.toFixed(2)),
    'Total Network Business (₹)': Number(row.totalNetworkBusiness.toFixed(2)),
    'RD Business (₹)': Number((row.rdBusiness || 0).toFixed(2)),
    'FD Business (₹)': Number((row.fdBusiness || 0).toFixed(2)),
    'Pension Business (₹)': Number((row.pensionBusiness || 0).toFixed(2)),
    'Total Policies': row.totalPolicies,
    'Total Customers': row.totalCustomers
  }))

  const ws4 = xlsx.utils.json_to_sheet(agentSummaryRows)
  autoFit(ws4, agentSummaryRows)
  xlsx.utils.book_append_sheet(wb, ws4, 'Agent-wise Business')

  // ───────────────────────────────────────────────────────────────────────────
  // SHEET 5: Rank-wise Summary
  // ───────────────────────────────────────────────────────────────────────────
  const rankRows = rankSummary.map(r => ({
    'Rank Level': `Rank ${r.rank}`,
    'Agent Count': r.agentCount,
    'Total Policies Closed': r.totalPolicies,
    'Combined Personal Business (₹)': Number(r.personalBusiness.toFixed(2)),
    'Combined Network Business (₹)': Number(r.totalNetworkBusiness.toFixed(2))
  }))

  const ws5 = xlsx.utils.json_to_sheet(rankRows)
  autoFit(ws5, rankRows)
  xlsx.utils.book_append_sheet(wb, ws5, 'Rank-wise Summary')

  // Save workbook
  const safeCode = (rootAgent?.sponsorCode || rootAgent?.agentCode || 'AGENT').replace(/[^a-zA-Z0-9_-]/g, '_')
  const fileName = `APEX_AGENT_${safeCode}_REPORT_${new Date().toISOString().split('T')[0]}.xlsx`
  xlsx.writeFile(wb, fileName)
  return fileName
}
