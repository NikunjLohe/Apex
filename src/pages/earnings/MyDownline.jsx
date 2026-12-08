import { productLongLabel, productShortLabel } from '../../data/products'
import { useMemo, useState, useEffect } from 'react'
import { useSearchParams } from 'react-router-dom'
import toast from 'react-hot-toast'
import { useAuth } from '../../contexts/AuthContext'
import { usePermission, CAP } from '../../hooks/usePermission'
import { useRanks } from '../../contexts/RanksContext'
import {
  profilesAPI,
  policiesAPI,
  customersAPI,
  paymentsAPI,
  commissionsAPI,
  masterDataAPI,
  businessAPI
} from '../../lib/supabase'
import { evaluatePromotionEligibility } from '../../lib/mfa'
import { getCurrentIstMonthYear } from '../../lib/businessAnalytics'
import { TotalBusinessDetailModal, TeamBusinessDetailModal } from '../../components/dashboard/AgentBusinessDetailModals'
import { formatINR, fmtDate } from '../../utils/format'
import RankBadge from '../../components/ui/RankBadge'
import StatusBadge from '../../components/ui/StatusBadge'
import EmptyState from '../../components/ui/EmptyState'
import { SkeletonStats, SkeletonTable } from '../../components/ui/LoadingSkeleton'
import {
  INetwork,
  IPlus,
  ITrophy,
  IDashboard,
  IUsers,
  IDownload,
  ISearch,
  ICash,
  IDoc,
  IShield,
  IAlert,
  ICheck,
  IClock
} from '../../components/ui/icons'
import GenealogyTree from '../../components/ui/GenealogyTree'
import MemberModal from '../../components/MemberModal'
import {
  buildHierarchyMap,
  calculateAgentBusinessMetrics,
  generateDownlineTable,
  mergeDownlineTableWithRpc,
  generateRankSummary,
  exportAgentExcelReport
} from '../../lib/downlineAnalytics'

const MONTH_NAMES = [
  'January', 'February', 'March', 'April', 'May', 'June',
  'July', 'August', 'September', 'October', 'November', 'December',
]

export default function MyDownline() {
  const [searchParams] = useSearchParams()
  const { profile, isViewingAs } = useAuth()
  const uid = profile?.uid || profile?.id
  const { can } = usePermission()
  const { config: ranksConfig, getRank, nextRank } = useRanks()

  // Tab State: 'dashboard' | 'list' | 'tree' | 'reports'
  const [activeTab, setActiveTab] = useState('dashboard')
  const [loading, setLoading] = useState(true)
  const [exporting, setExporting] = useState(false)
  const [showRecruit, setShowRecruit] = useState(false)

  // Raw Datasets
  const [allProfiles, setAllProfiles] = useState([])
  const [allPolicies, setAllPolicies] = useState([])
  const [allCustomers, setAllCustomers] = useState([])
  const [allPayments, setAllPayments] = useState([])
  const [allCommissions, setAllCommissions] = useState([])
  const [branches, setBranches] = useState([])

  const istInit = useMemo(() => getCurrentIstMonthYear(), [])
  const [periodMode, setPeriodMode] = useState('all') // 'all' | 'month'
  const [selectedMonth, setSelectedMonth] = useState(istInit.month)
  const [selectedYear, setSelectedYear] = useState(istInit.year)
  const [modalView, setModalView] = useState(null) // null | 'total' | 'team'
  const [rpcTeam, setRpcTeam] = useState(null)
  const [promotionRules, setPromotionRules] = useState(null)

  // Modal State for Downline Agent Drilldown
  const [selectedAgentId, setSelectedAgentId] = useState(null)
  const [drilldownModalOpen, setDrilldownModalOpen] = useState(false)
  const [drilldownAgentEvents, setDrilldownAgentEvents] = useState([])

  // Filters for Tab B: My Downline List
  const [listSearch, setListSearch] = useState('')
  const [listRankFilter, setListRankFilter] = useState('all')
  const [listStatusFilter, setListStatusFilter] = useState(searchParams.get('status') || 'all')
  const [listSortBy, setListSortBy] = useState('networkBiz_desc')
  const [listFromDate, setListFromDate] = useState('')
  const [listToDate, setListToDate] = useState('')
  const [listPage, setListPage] = useState(1)
  const LIST_PER_PAGE = 10

  // Filters for Tab D: Team Business Details
  const [bizSearch, setBizSearch] = useState('')
  const [bizScope, setBizScope] = useState('all') // 'all' (team) | 'personal'
  const [bizPlanType, setBizPlanType] = useState('all') // 'all' | 'RD' | 'FD'
  const [bizStatus, setBizStatus] = useState('all')
  const [bizAgentFilter, setBizAgentFilter] = useState('all')
  const [bizFromDate, setBizFromDate] = useState('')
  const [bizToDate, setBizToDate] = useState('')
  const [bizPage, setBizPage] = useState(1)
  const BIZ_PER_PAGE = 10

  // Load all required datasets securely
  useEffect(() => {
    let mounted = true
    if (!uid) return

    setLoading(true)
    Promise.all([
      profilesAPI.listProfiles().catch(() => []),
      profilesAPI.getDownline(uid).catch(() => []),
      policiesAPI.listPolicies().catch(() => []),
      customersAPI.listCustomers().catch(() => []),
      paymentsAPI.listPayments().catch(() => []),
      commissionsAPI.listCommissions().catch(() => []),
      masterDataAPI.listBranches().catch(() => []),
      masterDataAPI.getPromotionRules().catch(() => null),
    ]).then(([profs, downlineProfs, pols, custs, pays, comms, brs, promoRes]) => {
      if (!mounted) return
      const mergedProfilesMap = new Map()
      ;[...(profs || []), ...(downlineProfs || [])].forEach((p) => {
        if (p?.id) mergedProfilesMap.set(p.id, p)
      })
      setAllProfiles(Array.from(mergedProfilesMap.values()))
      setAllPolicies(pols || [])
      setAllCustomers(custs || [])
      setAllPayments(pays || [])
      setAllCommissions(comms || [])
      setBranches(brs || [])
      setPromotionRules(promoRes)
      setLoading(false)
    }).catch(err => {
      console.error('Error loading team downline data:', err)
      if (mounted) setLoading(false)
    })

    return () => { mounted = false }
  }, [uid])

  // Load strict hierarchy-scoped Team Business breakdown from Postgres RPC
  useEffect(() => {
    if (!uid) return
    let mounted = true
    setRpcTeam(null)
    const qMonth = periodMode === 'month' ? selectedMonth : null
    const qYear = periodMode === 'month' ? selectedYear : null
    businessAPI
      .getTeamBusinessBreakdown({ rootAgentId: uid, month: qMonth, year: qYear })
      .then((res) => {
        if (mounted) setRpcTeam(res)
      })
      .catch(() => {
        if (mounted) setRpcTeam(null)
      })
    return () => { mounted = false }
  }, [uid, periodMode, selectedMonth, selectedYear])

  // Load individual agent credited records on drilldown via hierarchy-enforced RPC
  useEffect(() => {
    if (!drilldownModalOpen || !selectedAgentId) {
      setDrilldownAgentEvents([])
      return
    }
    let active = true
    setDrilldownAgentEvents([])
    const qMonth = periodMode === 'month' ? selectedMonth : null
    const qYear = periodMode === 'month' ? selectedYear : null
    businessAPI
      .getAgentBusinessBreakdown({ agentId: selectedAgentId, month: qMonth, year: qYear })
      .then((res) => {
        if (active) setDrilldownAgentEvents(res?.items || [])
      })
      .catch(() => {
        if (active) setDrilldownAgentEvents([])
      })
    return () => { active = false }
  }, [drilldownModalOpen, selectedAgentId, periodMode, selectedMonth, selectedYear])

  const activeMonthFilter = periodMode === 'month' ? selectedMonth : null
  const activeYearFilter = periodMode === 'month' ? selectedYear : null
  const periodLabel = periodMode === 'month'
    ? `${MONTH_NAMES[Number(selectedMonth) - 1] || selectedMonth} ${selectedYear}`
    : 'All Time'

  // Only consume RPC data when its period strictly matches the currently selected period
  const activeRpcTeam = useMemo(() => {
    if (!rpcTeam) return null
    if ((rpcTeam.month ?? null) !== activeMonthFilter) return null
    if ((rpcTeam.year ?? null) !== activeYearFilter) return null
    return rpcTeam
  }, [rpcTeam, activeMonthFilter, activeYearFilter])

  // 1. Build hierarchy map from all profiles
  const hierarchyMap = useMemo(() => {
    return buildHierarchyMap(allProfiles)
  }, [allProfiles])

  // 2. Strict authorization scoping: Agent only accesses their own subtree
  const { authorizedAgentIds, authorizedDescendants, directDownlineAgents } = useMemo(() => {
    if (!uid || !hierarchyMap) {
      return { authorizedAgentIds: new Set(), authorizedDescendants: [], directDownlineAgents: [] }
    }
    const descendants = hierarchyMap.getAllDescendants(uid)
    const direct = hierarchyMap.getDirectChildren(uid)
    const rpcAgents = activeRpcTeam?.agents || []
    const idSet = rpcAgents.length > 0
      ? new Set(rpcAgents.map(a => a.agentId))
      : new Set([uid, ...descendants.map(d => d.id)])
    return {
      authorizedAgentIds: idSet,
      authorizedDescendants: descendants,
      directDownlineAgents: direct
    }
  }, [uid, hierarchyMap, activeRpcTeam])

  // 3. Authorized policies & customers
  const authorizedPolicies = useMemo(() => {
    return allPolicies.filter(p => authorizedAgentIds.has(p.agentId || p.agent_id))
  }, [allPolicies, authorizedAgentIds])

  const authorizedCustomers = useMemo(() => {
    return allCustomers.filter(c => {
      const aId = c.enrolledBy || c.enrolled_by || c.agentId || c.agent_id || c.referredBy
      return authorizedAgentIds.has(aId)
    })
  }, [allCustomers, authorizedAgentIds])

  // 4. Calculate business metrics for the logged-in agent (Root of their network)
  const metrics = useMemo(() => {
    if (!uid) return null
    const local = calculateAgentBusinessMetrics({
      agentId: uid,
      allProfiles,
      policies: authorizedPolicies,
      payments: allPayments,
      commissions: allCommissions,
      customers: authorizedCustomers,
      hierarchyMap,
      month: activeMonthFilter,
      year: activeYearFilter,
    })
    if (!activeRpcTeam) return local
    const rpcDirectCount = (activeRpcTeam.agents || []).filter(a => a.depth === 1).length
    const rpcItems = Array.isArray(activeRpcTeam.items) ? activeRpcTeam.items : []
    const hasRpcItems = rpcItems.length > 0 || activeRpcTeam.combinedTeamBusiness === 0
    const rpcPolicyCount = new Set(rpcItems.map(i => i.policyId).filter(Boolean)).size
    return {
      ...local,
      directDownlineCount: rpcDirectCount,
      networkDownlineCount: activeRpcTeam.teamMemberCount,
      personalBusiness: activeRpcTeam.personalBusiness,
      directDownlineBusiness: activeRpcTeam.directTeamBusiness,
      totalNetworkBusiness: activeRpcTeam.combinedTeamBusiness,
      networkRDBusiness: activeRpcTeam.teamRdBusiness,
      networkFDBusiness: activeRpcTeam.teamFdBusiness,
      networkPensionBusiness: activeRpcTeam.teamPensionBusiness,
      totalCollections: activeRpcTeam.combinedTeamBusiness,
      totalPolicies: periodMode === 'month'
        ? (hasRpcItems ? rpcPolicyCount : local.totalPolicies)
        : Math.max(local.totalPolicies, rpcPolicyCount),
      networkEvents: hasRpcItems ? rpcItems : local.networkEvents,
    }
  }, [uid, allProfiles, authorizedPolicies, allPayments, allCommissions, authorizedCustomers, hierarchyMap, activeMonthFilter, activeYearFilter, activeRpcTeam, periodMode])

  // 5. Build downline table rows for all agents under the logged-in agent (pure-RLS safe merge)
  const downlineTable = useMemo(() => {
    if (!uid) return []
    const localRows = generateDownlineTable({
      rootAgentId: uid,
      allProfiles,
      policies: authorizedPolicies,
      payments: allPayments,
      customers: authorizedCustomers,
      hierarchyMap,
      month: activeMonthFilter,
      year: activeYearFilter,
    })
    return mergeDownlineTableWithRpc({
      localRows,
      rpcAgents: activeRpcTeam?.agents || [],
      rootAgentId: uid,
      isPeriodFiltered: periodMode === 'month',
    })
  }, [uid, allProfiles, authorizedPolicies, allPayments, authorizedCustomers, hierarchyMap, activeMonthFilter, activeYearFilter, activeRpcTeam, periodMode])

  // 6. Rank summary for downline
  const rankSummary = useMemo(() => {
    if (!downlineTable.length) return []
    return generateRankSummary(downlineTable)
  }, [downlineTable])

  // 7. Rank promotion progress calculation (Unaltered — uses existing promotion rules)
  const promoProgress = useMemo(() => {
    const currentRank = profile?.rank || 1
    const nextRankObj = nextRank(currentRank)
    if (!nextRankObj) return null

    const evalRes = evaluatePromotionEligibility({
      agent: profile,
      policies: authorizedPolicies,
      allProfiles,
      promotionRules: promotionRules || {},
      ranksList: ranksConfig?.RANKS,
    })

    const targetBv = evalRes?.businessTarget || nextRankObj.promoTarget || 0
    const personalAchieved = evalRes?.businessAchieved || 0

    // Downline requirements (including alternate paths like ADM: 2 pro AM or 6 pro AO)
    const reqCode = nextRankObj.requiredPromotedRank || ''
    const reqCount = nextRankObj.requiredPromotedCount || 0
    const reqRankNum = ranksConfig?.RANKS?.find(r => r.code === reqCode)?.rank || 0

    const altReqCode = nextRankObj.altRequiredPromotedRank || ''
    const altReqCount = nextRankObj.altRequiredPromotedCount || 0
    const altReqRankNum = ranksConfig?.RANKS?.find(r => r.code === altReqCode)?.rank || 0

    const qualifiedDownlineCount = reqRankNum > 0
      ? directDownlineAgents.filter(a => (Number(a.rank) || 0) >= reqRankNum).length
      : 0

    const altQualifiedDownlineCount = altReqRankNum > 0
      ? directDownlineAgents.filter(a => (Number(a.rank) || 0) >= altReqRankNum).length
      : 0

    const businessQualified = personalAchieved >= targetBv
    const primaryDownlineMet = reqCount > 0 ? qualifiedDownlineCount >= reqCount : true
    const altDownlineMet = altReqCount > 0 ? altQualifiedDownlineCount >= altReqCount : false
    const downlineQualified = reqCount > 0 ? (primaryDownlineMet || altDownlineMet) : true

    return {
      nextRankObj,
      targetBv,
      personalAchieved,
      businessQualified,
      reqCode,
      reqCount,
      qualifiedDownlineCount,
      altReqCode,
      altReqCount,
      altQualifiedDownlineCount,
      downlineQualified,
      isFullyQualified: businessQualified && downlineQualified
    }
  }, [profile, nextRank, ranksConfig, authorizedPolicies, allProfiles, promotionRules, directDownlineAgents])

  // ───────────────────────────────────────────────────────────────────────────
  // Filtered Downline Table (Tab B)
  // ───────────────────────────────────────────────────────────────────────────
  const filteredDownline = useMemo(() => {
    let list = [...downlineTable]

    // Search query
    if (listSearch.trim()) {
      const q = listSearch.toLowerCase().trim()
      list = list.filter(r =>
        r.agentName?.toLowerCase().includes(q) ||
        r.agentId?.toLowerCase().includes(q) ||
        r.sponsorCode?.toLowerCase().includes(q) ||
        r.directSponsorName?.toLowerCase().includes(q)
      )
    }

    // Rank filter
    if (listRankFilter !== 'all') {
      list = list.filter(r => String(r.rank) === String(listRankFilter))
    }

    // Status filter
    if (listStatusFilter !== 'all') {
      list = list.filter(r => (r.status || 'active').toLowerCase() === listStatusFilter.toLowerCase())
    }

    // Date range filter
    if (listFromDate) {
      list = list.filter(r => r.joiningDate && r.joiningDate >= listFromDate)
    }
    if (listToDate) {
      list = list.filter(r => r.joiningDate && r.joiningDate <= listToDate + 'T23:59:59')
    }

    // Sorting
    list.sort((a, b) => {
      switch (listSortBy) {
        case 'networkBiz_asc':
          return a.totalNetworkBusiness - b.totalNetworkBusiness
        case 'personalBiz_desc':
          return b.personalBusiness - a.personalBusiness
        case 'personalBiz_asc':
          return a.personalBusiness - b.personalBusiness
        case 'downlineBiz_desc':
          return b.directDownlineBusiness - a.directDownlineBusiness
        case 'directCount_desc':
          return b.directDownlineCount - a.directDownlineCount
        case 'rank_desc':
          return b.rank - a.rank
        case 'rank_asc':
          return a.rank - b.rank
        case 'networkBiz_desc':
        default:
          return b.totalNetworkBusiness - a.totalNetworkBusiness
      }
    })

    return list
  }, [downlineTable, listSearch, listRankFilter, listStatusFilter, listSortBy, listFromDate, listToDate])

  const totalDownlinePages = Math.max(1, Math.ceil(filteredDownline.length / LIST_PER_PAGE))
  const paginatedDownline = useMemo(() => {
    const start = (listPage - 1) * LIST_PER_PAGE
    return filteredDownline.slice(start, start + LIST_PER_PAGE)
  }, [filteredDownline, listPage])

  // Reset page when filters change
  useEffect(() => {
    setListPage(1)
  }, [listSearch, listRankFilter, listStatusFilter, listSortBy, listFromDate, listToDate])

  // ───────────────────────────────────────────────────────────────────────────
  // Period-Attributed Credited Business Events (Tab D & Excel Sheet 3)
  // Reconciles 1-to-1 with KPI cards for both By Month and All Time.
  // ───────────────────────────────────────────────────────────────────────────
  const authorizedBusinessEvents = useMemo(() => {
    const rawEvents = metrics?.networkEvents || []
    const agentMap = new Map(downlineTable.map((r) => [r.agentId, r]))
    const seen = new Set()
    const list = []
    for (const ev of rawEvents) {
      if (!ev) continue
      const key = ev.id || ev.paymentId || `${ev.policyId}::${ev.installmentNumber}::${ev.businessDate}`
      if (seen.has(key)) continue
      seen.add(key)
      const agentRow = agentMap.get(ev.agentId)
      list.push({
        ...ev,
        agentName: (ev.agentName && ev.agentName !== '—') ? ev.agentName : (agentRow?.agentName || '—'),
        agentCode: (ev.agentCode && ev.agentCode !== '—') ? ev.agentCode : (agentRow?.sponsorCode || '—'),
      })
    }
    return list
  }, [metrics, downlineTable])

  const filteredBusinessEvents = useMemo(() => {
    let list = [...authorizedBusinessEvents]

    // Scope filter (Team vs Personal)
    if (bizScope === 'personal') {
      list = list.filter(ev => ev.agentId === uid)
    }

    // Plan Category (RD | FD | PENS)
    if (bizPlanType !== 'all') {
      list = list.filter(ev => ev.category === bizPlanType)
    }

    // Status
    if (bizStatus !== 'all') {
      list = list.filter(ev => (ev.status || 'completed').toLowerCase() === bizStatus.toLowerCase())
    }

    // Agent filter
    if (bizAgentFilter !== 'all') {
      list = list.filter(ev => ev.agentId === bizAgentFilter)
    }

    // Credit Date range
    if (bizFromDate) {
      list = list.filter(ev => (ev.businessDate || '') >= bizFromDate)
    }
    if (bizToDate) {
      list = list.filter(ev => (ev.businessDate || '') <= bizToDate)
    }

    // Search query
    if (bizSearch.trim()) {
      const q = bizSearch.toLowerCase().trim()
      list = list.filter(ev =>
        ev.policyNumber?.toLowerCase().includes(q) ||
        ev.customerName?.toLowerCase().includes(q) ||
        ev.customerCode?.toLowerCase().includes(q) ||
        ev.agentName?.toLowerCase().includes(q) ||
        ev.planCode?.toLowerCase().includes(q) ||
        productLongLabel(ev).toLowerCase().includes(q) ||
        ev.category?.toLowerCase().includes(q) ||
        `installment #${ev.installmentNumber || 1}`.includes(q)
      )
    }

    return list
  }, [authorizedBusinessEvents, bizScope, bizPlanType, bizStatus, bizAgentFilter, bizFromDate, bizToDate, bizSearch, uid])

  const filteredBusinessSummary = useMemo(() => {
    const round2 = (n) => Math.round((Number(n) || 0) * 100) / 100
    let total = 0
    let rd = 0
    let fd = 0
    let pension = 0
    for (const ev of filteredBusinessEvents) {
      const amt = Number(ev.creditAmount || 0)
      total += amt
      if (ev.category === 'RD') rd += amt
      else if (ev.category === 'PENS') pension += amt
      else fd += amt
    }
    return {
      total: round2(total),
      rd: round2(rd),
      fd: round2(fd),
      pension: round2(pension),
    }
  }, [filteredBusinessEvents])

  const totalBizPages = Math.max(1, Math.ceil(filteredBusinessEvents.length / BIZ_PER_PAGE))
  const paginatedBusinessEvents = useMemo(() => {
    const start = (bizPage - 1) * BIZ_PER_PAGE
    return filteredBusinessEvents.slice(start, start + BIZ_PER_PAGE)
  }, [filteredBusinessEvents, bizPage])

  useEffect(() => {
    setBizPage(1)
  }, [bizSearch, bizScope, bizPlanType, bizStatus, bizAgentFilter, bizFromDate, bizToDate, periodMode, selectedMonth, selectedYear])

  // ───────────────────────────────────────────────────────────────────────────
  // Excel Export Handler
  // ───────────────────────────────────────────────────────────────────────────
  const handleExportExcel = async () => {
    if (!profile) return toast.error('Profile not loaded')
    setExporting(true)
    try {
      exportAgentExcelReport({
        rootAgent: profile,
        metrics,
        downlineTable,
        policiesList: authorizedPolicies,
        businessEvents: authorizedBusinessEvents,
        periodLabel,
        rankSummary,
        isAgentScope: true // Strictly authorized team data only
      })
      toast.success(`Downloaded My Team Business Report (${periodLabel})`)
    } catch (err) {
      console.error('Failed to export Excel report:', err)
      toast.error('Export failed: ' + err.message)
    } finally {
      setExporting(false)
    }
  }

  // ───────────────────────────────────────────────────────────────────────────
  // Downline Member Drilldown Details
  // ───────────────────────────────────────────────────────────────────────────
  const selectedAgentDetails = useMemo(() => {
    if (!selectedAgentId) return null
    // Security check: Must be in authorized subtree
    if (!authorizedAgentIds.has(selectedAgentId)) return null

    const rpcAgentRow = (activeRpcTeam?.agents || []).find(a => a.agentId === selectedAgentId) || null
    const mergedRow = downlineTable.find(r => r.agentId === selectedAgentId) || null
    const agent = allProfiles.find(p => p.id === selectedAgentId) || (rpcAgentRow ? {
      id: rpcAgentRow.agentId,
      name: rpcAgentRow.name,
      sponsorCode: rpcAgentRow.sponsorCode,
      rank: rpcAgentRow.rank,
      status: rpcAgentRow.status,
      sponsorId: rpcAgentRow.sponsorId,
    } : null)
    if (!agent) return null

    const localMetrics = calculateAgentBusinessMetrics({
      agentId: selectedAgentId,
      allProfiles,
      policies: authorizedPolicies,
      payments: allPayments,
      commissions: allCommissions,
      customers: authorizedCustomers,
      hierarchyMap,
      month: activeMonthFilter,
      year: activeYearFilter,
    })

    const memberMetrics = rpcAgentRow ? {
      ...localMetrics,
      personalBusiness: rpcAgentRow.totalBusiness,
      directDownlineBusiness: mergedRow ? mergedRow.directDownlineBusiness : localMetrics.directDownlineBusiness,
      totalNetworkBusiness: mergedRow ? mergedRow.totalNetworkBusiness : localMetrics.totalNetworkBusiness,
      personalRDBusiness: rpcAgentRow.rdBusiness,
      personalFDBusiness: rpcAgentRow.fdBusiness,
      personalPensionBusiness: rpcAgentRow.pensionBusiness,
      networkRDBusiness: rpcAgentRow.rdBusiness,
      networkFDBusiness: rpcAgentRow.fdBusiness,
      networkPensionBusiness: rpcAgentRow.pensionBusiness,
      totalPolicies: mergedRow ? mergedRow.totalPolicies : Math.max(localMetrics.totalPolicies, rpcAgentRow.policiesCount),
    } : localMetrics

    const localChildren = hierarchyMap.getDirectChildren(selectedAgentId)
    const rpcChildren = (activeRpcTeam?.agents || [])
      .filter(a => a.sponsorId === selectedAgentId && a.agentId !== selectedAgentId)
      .map(a => ({
        id: a.agentId,
        name: a.name,
        sponsorCode: a.sponsorCode,
        rank: a.rank,
        status: a.status,
      }))
    const directChildren = rpcChildren.length > 0 ? rpcChildren : localChildren

    const directSponsor = agent.sponsorId
      ? (allProfiles.find(p => p.id === agent.sponsorId) ||
        (activeRpcTeam?.agents || []).find(a => a.agentId === agent.sponsorId) ||
        null)
      : null

    return {
      agent,
      metrics: memberMetrics,
      directChildren,
      directSponsor
    }
  }, [selectedAgentId, authorizedAgentIds, activeRpcTeam, downlineTable, allProfiles, authorizedPolicies, allPayments, allCommissions, authorizedCustomers, hierarchyMap, activeMonthFilter, activeYearFilter])

  const openDrilldown = (agentId) => {
    if (!authorizedAgentIds.has(agentId)) {
      toast.error('You are not authorized to view agents outside your downline.')
      return
    }
    setSelectedAgentId(agentId)
    setDrilldownModalOpen(true)
  }

  return (
    <div className="mx-auto max-w-7xl space-y-6">
      {/* ── Page Header ──────────────────────────────────────────────────── */}
      <div className="flex flex-wrap items-center justify-between gap-4 pb-4 border-b border-navy-4/50">
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-2 sm:gap-3">
            <h2 className="font-serif text-xl sm:text-2xl font-bold text-ink-1 tracking-tight">
              My Downline &amp; Team Business
            </h2>
            <RankBadge rank={profile?.rank || 1} size="md" showName />
          </div>
          <p className="text-xs text-ink-2 mt-0.5">
            Monitor your direct and network downline team, track business performance, and export certified team reports.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2 w-full sm:w-auto">
          <div className="inline-flex rounded border border-navy-4 bg-navy-2 p-0.5 text-xs">
            <button
              type="button"
              onClick={() => setPeriodMode('all')}
              className={`px-2.5 py-1 rounded text-[11px] font-bold transition-colors ${
                periodMode === 'all' ? 'bg-gold text-navy-1' : 'text-ink-2 hover:text-ink-1'
              }`}
            >
              All Time
            </button>
            <button
              type="button"
              onClick={() => setPeriodMode('month')}
              className={`px-2.5 py-1 rounded text-[11px] font-bold transition-colors ${
                periodMode === 'month' ? 'bg-gold text-navy-1' : 'text-ink-2 hover:text-ink-1'
              }`}
            >
              By Month
            </button>
          </div>
          {periodMode === 'month' && (
            <>
              <select
                aria-label="Downline Business Month"
                value={selectedMonth}
                onChange={(e) => setSelectedMonth(Number(e.target.value))}
                className="field text-xs py-1 px-2.5 w-auto"
              >
                {['January','February','March','April','May','June','July','August','September','October','November','December'].map((mName, idx) => (
                  <option key={mName} value={idx + 1}>{mName}</option>
                ))}
              </select>
              <select
                aria-label="Downline Business Year"
                value={selectedYear}
                onChange={(e) => setSelectedYear(Number(e.target.value))}
                className="field text-xs py-1 px-2.5 w-auto"
              >
                {[istInit.year - 1, istInit.year, istInit.year + 1].map((yVal) => (
                  <option key={yVal} value={yVal}>{yVal}</option>
                ))}
              </select>
            </>
          )}

          {can(CAP.RECRUIT) && profile?.rank > 1 && !isViewingAs && (
            <button
              type="button"
              onClick={() => setShowRecruit(true)}
              className="btn-gold py-2 text-xs px-3.5 sm:px-4 flex items-center justify-center gap-1.5 uppercase font-bold tracking-wider flex-1 sm:flex-initial"
            >
              <IPlus size={14} /> Recruit Agent
            </button>
          )}

          <button
            type="button"
            onClick={handleExportExcel}
            disabled={exporting || loading}
            className="btn-dark py-2 px-3.5 sm:px-4 text-xs font-bold flex items-center justify-center gap-2 border border-gold-1/30 hover:border-gold text-gold flex-1 sm:flex-initial"
            title="Download full 5-sheet team business workbook"
          >
            <IDownload size={14} className="shrink-0" />
            <span className="truncate">{exporting ? 'Generating Excel...' : 'Export Team Report (.xlsx)'}</span>
          </button>
        </div>
      </div>

      {/* ── Main Navigation Tabs ─────────────────────────────────────────── */}
      <div className="flex gap-2 border-b border-navy-4 overflow-x-auto whitespace-nowrap scrollbar-none">
        <button
          onClick={() => setActiveTab('dashboard')}
          className={`shrink-0 pb-2.5 px-3 sm:px-4 text-xs font-bold uppercase tracking-wider border-b-2 transition-all flex items-center gap-1.5 ${
            activeTab === 'dashboard'
              ? 'border-gold text-gold-1'
              : 'border-transparent text-ink-2 hover:text-ink-1'
          }`}
        >
          <IDashboard size={14} /> My Team Overview
        </button>

        <button
          onClick={() => setActiveTab('list')}
          className={`shrink-0 pb-2.5 px-3 sm:px-4 text-xs font-bold uppercase tracking-wider border-b-2 transition-all flex items-center gap-1.5 ${
            activeTab === 'list'
              ? 'border-gold text-gold-1'
              : 'border-transparent text-ink-2 hover:text-ink-1'
          }`}
        >
          <IUsers size={14} /> My Downline List ({downlineTable.length})
        </button>

        <button
          onClick={() => setActiveTab('tree')}
          className={`shrink-0 pb-2.5 px-3 sm:px-4 text-xs font-bold uppercase tracking-wider border-b-2 transition-all flex items-center gap-1.5 ${
            activeTab === 'tree'
              ? 'border-gold text-gold-1'
              : 'border-transparent text-ink-2 hover:text-ink-1'
          }`}
        >
          <INetwork size={14} /> My Genealogy Tree
        </button>

        <button
          onClick={() => setActiveTab('reports')}
          className={`shrink-0 pb-2.5 px-3 sm:px-4 text-xs font-bold uppercase tracking-wider border-b-2 transition-all flex items-center gap-1.5 ${
            activeTab === 'reports'
              ? 'border-gold text-gold-1'
              : 'border-transparent text-ink-2 hover:text-ink-1'
          }`}
        >
          <IDoc size={14} /> Team Business &amp; Excel Export
        </button>
      </div>

      {/* ── TAB 1: MY TEAM DASHBOARD ──────────────────────────────────────── */}
      {activeTab === 'dashboard' && (
        <div className="space-y-6">
          {loading ? (
            <SkeletonStats count={9} />
          ) : (
            <>
              {/* 9 Core KPI Summary Cards */}
              <div className="grid grid-cols-2 md:grid-cols-3 lg:grid-cols-5 gap-3.5">
                {/* 1. Direct Downline */}
                <div className="card p-4 space-y-1 bg-navy-3 border border-navy-4">
                  <div className="flex items-center justify-between text-ink-2 text-xs">
                    <span className="text-[10px] uppercase font-bold tracking-wider">Direct Downline</span>
                    <span className="p-1 rounded bg-gold-1/10 text-gold"><IUsers size={14} /></span>
                  </div>
                  <p className="text-xl font-bold font-serif text-ink-1">{metrics?.directDownlineCount || 0}</p>
                  <p className="text-[10px] text-ink-2">Directly sponsored agents</p>
                </div>

                {/* 2. Network Downline */}
                <div className="card p-4 space-y-1 bg-navy-3 border border-navy-4">
                  <div className="flex items-center justify-between text-ink-2 text-xs">
                    <span className="text-[10px] uppercase font-bold tracking-wider">Network Downline</span>
                    <span className="p-1 rounded bg-blue-500/10 text-blue-400"><INetwork size={14} /></span>
                  </div>
                  <p className="text-xl font-bold font-serif text-ink-1">{metrics?.networkDownlineCount || 0}</p>
                  <p className="text-[10px] text-ink-2">Total team across all levels</p>
                </div>

                {/* 3. Personal Business (Clickable) */}
                <button
                  type="button"
                  onClick={() => setModalView('total')}
                  className="card p-4 space-y-1 bg-navy-3 border border-navy-4 text-left hover:border-gold/40 transition-colors cursor-pointer"
                >
                  <div className="flex items-center justify-between text-ink-2 text-xs">
                    <span className="text-[10px] uppercase font-bold tracking-wider">Personal Business</span>
                    <span className="p-1 rounded bg-emerald-500/10 text-emerald-400"><ICash size={14} /></span>
                  </div>
                  <p className="text-xl font-bold font-serif text-ink-1">{formatINR(metrics?.personalBusiness || 0)}</p>
                  <p className="text-[10px] text-ink-2">Credited by you · Details &rarr;</p>
                </button>

                {/* 4. Direct Team Business */}
                <div className="card p-4 space-y-1 bg-navy-3 border border-navy-4">
                  <div className="flex items-center justify-between text-ink-2 text-xs">
                    <span className="text-[10px] uppercase font-bold tracking-wider">Direct Team Business</span>
                    <span className="p-1 rounded bg-purple-500/10 text-purple-400"><ITrophy size={14} /></span>
                  </div>
                  <p className="text-xl font-bold font-serif text-ink-1">{formatINR(metrics?.directDownlineBusiness || 0)}</p>
                  <p className="text-[10px] text-ink-2">By frontline agents</p>
                </div>

                {/* 5. Total Network / Team Business (Clickable) */}
                <button
                  type="button"
                  onClick={() => setModalView('team')}
                  className="card p-4 space-y-1 bg-navy-3 border border-gold-1/30 bg-gold-1/5 col-span-2 md:col-span-1 text-left hover:border-gold transition-colors cursor-pointer"
                >
                  <div className="flex items-center justify-between text-gold text-xs">
                    <span className="text-[10px] uppercase font-bold tracking-wider">Total Team Business</span>
                    <span className="p-1 rounded bg-gold/20 text-gold"><IShield size={14} /></span>
                  </div>
                  <p className="text-xl font-bold font-serif text-gold-1">{formatINR(metrics?.totalNetworkBusiness || 0)}</p>
                  <p className="text-[10px] text-ink-2">Personal + Downline · Breakdown &rarr;</p>
                </button>

                {/* 6. Total RD Business */}
                <div className="card p-4 space-y-1 bg-navy-3 border border-navy-4">
                  <div className="flex items-center justify-between text-ink-2 text-xs">
                    <span className="text-[10px] uppercase font-bold tracking-wider">Total RD Business</span>
                    <span className="p-1 rounded bg-amber-500/10 text-amber-400"><IDoc size={14} /></span>
                  </div>
                  <p className="text-xl font-bold font-serif text-ink-1">{formatINR(metrics?.networkRDBusiness || 0)}</p>
                  <p className="text-[10px] text-ink-2">Credited RD installments</p>
                </div>

                {/* 7. Total FD & Pension Business */}
                <div className="card p-4 space-y-1 bg-navy-3 border border-navy-4">
                  <div className="flex items-center justify-between text-ink-2 text-xs">
                    <span className="text-[10px] uppercase font-bold tracking-wider">FD &amp; Pension Business</span>
                    <span className="p-1 rounded bg-cyan-500/10 text-cyan-400"><ICash size={14} /></span>
                  </div>
                  <p className="text-xl font-bold font-serif text-ink-1">
                    {formatINR((metrics?.networkFDBusiness || 0) + (metrics?.networkPensionBusiness || 0))}
                  </p>
                  <p className="text-[10px] text-ink-2">
                    FD {formatINR(metrics?.networkFDBusiness || 0)} &middot; PENS {formatINR(metrics?.networkPensionBusiness || 0)}
                  </p>
                </div>

                {/* 8. Total Policies */}
                <div className="card p-4 space-y-1 bg-navy-3 border border-navy-4">
                  <div className="flex items-center justify-between text-ink-2 text-xs">
                    <span className="text-[10px] uppercase font-bold tracking-wider">Total Policies</span>
                    <span className="p-1 rounded bg-indigo-500/10 text-indigo-400"><IDoc size={14} /></span>
                  </div>
                  <p className="text-xl font-bold font-serif text-ink-1">{metrics?.totalPolicies || 0}</p>
                  <p className="text-[10px] text-ink-2">{metrics?.activePolicies || 0} active</p>
                </div>

                {/* 9. Total Customers */}
                <div className="card p-4 space-y-1 bg-navy-3 border border-navy-4">
                  <div className="flex items-center justify-between text-ink-2 text-xs">
                    <span className="text-[10px] uppercase font-bold tracking-wider">Total Customers</span>
                    <span className="p-1 rounded bg-teal-500/10 text-teal-400"><IUsers size={14} /></span>
                  </div>
                  <p className="text-xl font-bold font-serif text-ink-1">{metrics?.totalCustomers || 0}</p>
                  <p className="text-[10px] text-ink-2">CIF client network</p>
                </div>

                {/* Collections / Commissions Overview */}
                <div className="card p-4 space-y-1 bg-navy-3 border border-navy-4">
                  <div className="flex items-center justify-between text-ink-2 text-xs">
                    <span className="text-[10px] uppercase font-bold tracking-wider">Total Collections</span>
                    <span className="p-1 rounded bg-emerald-500/10 text-emerald-400"><ICash size={14} /></span>
                  </div>
                  <p className="text-xl font-bold font-serif text-ink-1">{formatINR(metrics?.totalCollections || 0)}</p>
                  <p className="text-[10px] text-ink-2">Realized ledger cash</p>
                </div>
              </div>

              {/* Rank Promotion Tracker & Network Distribution */}
              <div className="grid grid-cols-1 lg:grid-cols-3 gap-6">
                {/* Promotion Tracker */}
                <div className="card p-5 space-y-4 lg:col-span-2 bg-navy-3 border border-navy-4">
                  <div className="flex items-center justify-between pb-2 border-b border-navy-4">
                    <div className="flex items-center gap-2">
                      <ITrophy size={16} className="text-gold" />
                      <h3 className="text-xs font-bold uppercase tracking-wider text-gold-tan">
                        Next Rank Promotion Qualification Tracker
                      </h3>
                    </div>
                    {promoProgress?.nextRankObj && (
                      <span className="text-[10px] text-ink-2 font-mono">
                        Target: <strong className="text-gold-1">{promoProgress.nextRankObj.name} ({promoProgress.nextRankObj.code})</strong>
                      </span>
                    )}
                  </div>

                  {promoProgress ? (
                    <div className="space-y-4 text-xs">
                      {/* Personal Business Target */}
                      <div className="space-y-1.5">
                        <div className="flex justify-between font-semibold">
                          <span className="text-ink-2">1. Personal Lifetime Business Volume</span>
                          <span className="text-ink-1 font-mono">
                            {formatINR(promoProgress.personalAchieved)} / {formatINR(promoProgress.targetBv)}
                          </span>
                        </div>
                        <div className="w-full bg-navy-2 rounded-full h-2.5 overflow-hidden border border-navy-4">
                          <div
                            className={`h-2.5 rounded-full transition-all duration-300 ${
                              promoProgress.businessQualified ? 'bg-emerald-500' : 'bg-gold'
                            }`}
                            style={{
                              width: `${Math.min(100, Math.round((promoProgress.personalAchieved / (promoProgress.targetBv || 1)) * 100))}%`
                            }}
                          />
                        </div>
                        <div className="flex justify-between text-[10px]">
                          <span className="text-ink-2">
                            Completion: {Math.min(100, Math.round((promoProgress.personalAchieved / (promoProgress.targetBv || 1)) * 100))}%
                          </span>
                          <span className={promoProgress.businessQualified ? 'text-emerald-400 font-bold' : 'text-gold font-bold'}>
                            {promoProgress.businessQualified ? 'Requirement Met' : 'In Progress'}
                          </span>
                        </div>
                      </div>

                      {/* Downline Promotee Target */}
                      {promoProgress.reqCount > 0 && (
                        <div className="space-y-1.5 pt-2 border-t border-navy-4/50">
                          <div className="flex justify-between font-semibold">
                            <span className="text-ink-2">
                              2. Direct Downline Promotion ({promoProgress.reqCode}{promoProgress.altReqCount > 0 && promoProgress.altReqCode ? ` or ${promoProgress.altReqCount} ${promoProgress.altReqCode}` : ''})
                            </span>
                            <span className="text-ink-1 font-mono">
                              {promoProgress.qualifiedDownlineCount} / {promoProgress.reqCount} {promoProgress.reqCode}
                              {promoProgress.altReqCount > 0 && promoProgress.altReqCode ? ` · ${promoProgress.altQualifiedDownlineCount} / ${promoProgress.altReqCount} ${promoProgress.altReqCode}` : ''}
                            </span>
                          </div>
                          <div className="w-full bg-navy-2 rounded-full h-2.5 overflow-hidden border border-navy-4">
                            <div
                              className={`h-2.5 rounded-full transition-all duration-300 ${
                                promoProgress.downlineQualified ? 'bg-emerald-500' : 'bg-gold'
                              }`}
                              style={{
                                width: `${Math.min(100, Math.round(Math.max(
                                  promoProgress.qualifiedDownlineCount / promoProgress.reqCount,
                                  promoProgress.altReqCount > 0 ? promoProgress.altQualifiedDownlineCount / promoProgress.altReqCount : 0
                                ) * 100))}%`
                              }}
                            />
                          </div>
                          <div className="flex justify-between text-[10px]">
                            <span className="text-ink-2">
                              Required: {promoProgress.reqCount} {promoProgress.reqCode}
                              {promoProgress.altReqCount > 0 && promoProgress.altReqCode ? ` or ${promoProgress.altReqCount} ${promoProgress.altReqCode}` : ''}
                            </span>
                            <span className={promoProgress.downlineQualified ? 'text-emerald-400 font-bold' : 'text-gold font-bold'}>
                              {promoProgress.downlineQualified ? 'Requirement Met' : 'Pending'}
                            </span>
                          </div>
                        </div>
                      )}

                      <div className="pt-3 border-t border-navy-4 flex justify-between items-center">
                        <span className="text-ink-2 font-medium">Promotion Status:</span>
                        <span
                          className={`px-3 py-1 rounded text-[10px] uppercase font-extrabold tracking-wider border ${
                            promoProgress.isFullyQualified
                              ? 'bg-emerald-500/10 text-emerald-400 border-emerald-500/30'
                              : 'bg-gold-1/10 text-gold border-gold-1/25'
                          }`}
                        >
                          {promoProgress.isFullyQualified ? 'Eligible for Next Rank Promotion' : 'Qualification In Progress'}
                        </span>
                      </div>
                    </div>
                  ) : (
                    <div className="text-center py-6 text-xs text-ink-2">
                      <p className="font-semibold text-gold">Highest Rank Achieved</p>
                      <p className="text-[11px] mt-1">You hold the highest leadership tier in the APEX hierarchy.</p>
                    </div>
                  )}
                </div>

                {/* Team Rank Distribution */}
                <div className="card p-5 space-y-4 bg-navy-3 border border-navy-4">
                  <div className="flex items-center justify-between pb-2 border-b border-navy-4">
                    <h3 className="text-xs font-bold uppercase tracking-wider text-gold-tan">
                      Team Rank Breakdown
                    </h3>
                    <span className="text-[10px] text-ink-2 font-mono">{downlineTable.length} total</span>
                  </div>

                  {rankSummary.length > 0 ? (
                    <div className="space-y-2.5 max-h-[220px] overflow-y-auto pr-1">
                      {rankSummary.map(r => {
                        const rankInfo = getRank(r.rank)
                        const pct = Math.round((r.agentCount / (downlineTable.length || 1)) * 100)
                        return (
                          <div key={r.rank} className="flex justify-between items-center text-xs p-2 rounded bg-navy-2 border border-navy-4/50">
                            <div className="flex items-center gap-2">
                              <RankBadge rank={r.rank} size="sm" showName />
                            </div>
                            <div className="flex items-center gap-2">
                              <span className="text-ink-2 text-[10px]">{pct}%</span>
                              <span className="font-mono font-bold text-ink-1 px-2 py-0.5 rounded bg-navy-3 border border-navy-4">
                                {r.agentCount}
                              </span>
                            </div>
                          </div>
                        )
                      })}
                    </div>
                  ) : (
                    <p className="text-xs text-ink-2 italic text-center py-6">No sponsored downline registered yet.</p>
                  )}
                </div>
              </div>
            </>
          )}
        </div>
      )}

      {/* ── TAB 2: MY DOWNLINE LIST ────────────────────────────────────────── */}
      {activeTab === 'list' && (
        <div className="space-y-4">
          {/* Filter Bar */}
          <div className="card p-4 space-y-4 bg-navy-3 border border-navy-4">
            <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-6 gap-3">
              {/* Search */}
              <div className="lg:col-span-2">
                <label className="label">Search Downline Team</label>
                <div className="relative">
                  <input
                    type="text"
                    className="field text-xs pl-8"
                    placeholder="Search agent name, ID, or sponsor code..."
                    value={listSearch}
                    onChange={e => setListSearch(e.target.value)}
                  />
                  <ISearch size={14} className="absolute left-2.5 top-1/2 -translate-y-1/2 text-ink-2" />
                </div>
              </div>

              {/* Rank Filter */}
              <div>
                <label className="label">Rank Level</label>
                <select
                  className="field text-xs"
                  value={listRankFilter}
                  onChange={e => setListRankFilter(e.target.value)}
                >
                  <option value="all">All Ranks (1–18)</option>
                  {ranksConfig?.RANKS?.map(r => (
                    <option key={r.rank} value={r.rank}>
                      Rank {r.rank} — {r.code} ({r.name})
                    </option>
                  ))}
                </select>
              </div>

              {/* Status Filter */}
              <div>
                <label className="label">Agent Status</label>
                <select
                  className="field text-xs"
                  value={listStatusFilter}
                  onChange={e => setListStatusFilter(e.target.value)}
                >
                  <option value="all">All Statuses</option>
                  <option value="active">Active</option>
                  <option value="inactive">Inactive</option>
                </select>
              </div>

              {/* Sort By */}
              <div className="lg:col-span-2">
                <label className="label">Sort Agents By</label>
                <select
                  className="field text-xs"
                  value={listSortBy}
                  onChange={e => setListSortBy(e.target.value)}
                >
                  <option value="networkBiz_desc">Highest Network Business</option>
                  <option value="networkBiz_asc">Lowest Network Business</option>
                  <option value="personalBiz_desc">Highest Personal Business</option>
                  <option value="personalBiz_asc">Lowest Personal Business</option>
                  <option value="downlineBiz_desc">Highest Direct Downline Business</option>
                  <option value="directCount_desc">Most Direct Downline Agents</option>
                  <option value="rank_desc">Highest Rank Level</option>
                  <option value="rank_asc">Lowest Rank Level</option>
                </select>
              </div>
            </div>

            {/* Joining Date Range */}
            <div className="flex flex-wrap items-center justify-between gap-3 pt-2 border-t border-navy-4/50 text-xs">
              <div className="flex items-center gap-2">
                <span className="text-ink-2 text-[11px] font-semibold">Joining Date:</span>
                <input
                  type="date"
                  className="field text-xs py-1 px-2 w-36"
                  value={listFromDate}
                  onChange={e => setListFromDate(e.target.value)}
                />
                <span className="text-ink-2">to</span>
                <input
                  type="date"
                  className="field text-xs py-1 px-2 w-36"
                  value={listToDate}
                  onChange={e => setListToDate(e.target.value)}
                />
                {(listFromDate || listToDate) && (
                  <button
                    onClick={() => { setListFromDate(''); setListToDate('') }}
                    className="text-[10px] text-gold hover:underline ml-1"
                  >
                    Clear dates
                  </button>
                )}
              </div>

              <div className="text-ink-2 text-xs">
                Showing <strong>{filteredDownline.length}</strong> downline members
              </div>
            </div>
          </div>

          {/* Table */}
          {loading ? (
            <SkeletonTable rows={8} cols={10} />
          ) : filteredDownline.length === 0 ? (
            <EmptyState
              icon={<INetwork size={28} />}
              title="No downline members found"
              message="No agents match your filter criteria or you have not sponsored any downline members yet."
            />
          ) : (
            <div className="card overflow-hidden bg-navy-3 border border-navy-4">
              {/* Mobile Downline Cards */}
              <div className="divide-y divide-navy-4 md:hidden">
                {paginatedDownline.map((row) => (
                  <div key={`mob-dl-${row.agentId}`} className="p-3.5 space-y-2.5">
                    <div className="flex items-start justify-between gap-2">
                      <div className="min-w-0">
                        <p className="font-semibold text-sm text-ink-1 truncate">{row.agentName}</p>
                        <p className="text-[11px] font-mono text-ink-2">Code: {row.sponsorCode || '—'}</p>
                      </div>
                      <RankBadge rank={row.rank} size="sm" showName />
                    </div>
                    <div className="grid grid-cols-2 gap-2 text-xs pt-1 border-t border-navy-4/40">
                      <div>
                        <span className="text-[10px] uppercase text-ink-2 block">Personal Biz</span>
                        <span className="font-mono font-semibold text-ink-1">{formatINR(row.personalBusiness)}</span>
                      </div>
                      <div>
                        <span className="text-[10px] uppercase text-ink-2 block">Network Biz</span>
                        <span className="font-mono font-bold text-gold-1">{formatINR(row.totalNetworkBusiness)}</span>
                      </div>
                      <div>
                        <span className="text-[10px] uppercase text-ink-2 block">Team / Policies</span>
                        <span className="font-mono text-ink-1">{row.directDownlineCount} direct · {row.totalPolicies} pol</span>
                      </div>
                      <div>
                        <span className="text-[10px] uppercase text-ink-2 block">Joined</span>
                        <span className="text-ink-2">{row.joiningDate ? fmtDate(row.joiningDate) : '—'}</span>
                      </div>
                    </div>
                    <div className="pt-1 flex justify-end">
                      <button
                        type="button"
                        onClick={() => openDrilldown(row.agentId)}
                        className="btn-dark w-full justify-center py-1.5 px-3 text-[11px] font-bold text-gold border border-gold-1/30 rounded"
                      >
                        View Agent Details →
                      </button>
                    </div>
                  </div>
                ))}
              </div>

              <div className="hidden md:block table-wrap overflow-x-auto">
                <table className="tbl text-xs">
                  <thead>
                    <tr>
                      <th>Agent Name & Code</th>
                      <th>Agent ID</th>
                      <th>Rank</th>
                      <th>Joining Date</th>
                      <th className="text-center">Direct Downline</th>
                      <th className="text-right">Personal Business</th>
                      <th className="text-right">Total Network Business</th>
                      <th className="text-right">RD Business</th>
                      <th className="text-right">FD Business</th>
                      <th className="text-right">Pension</th>
                      <th className="text-center">Policies</th>
                      <th className="text-center">Action</th>
                    </tr>
                  </thead>
                  <tbody>
                    {paginatedDownline.map((row) => (
                      <tr
                        key={row.agentId}
                        className="hover:bg-navy-2/60 transition-colors"
                      >
                        <td>
                          <div className="flex flex-col">
                            <span className="font-semibold text-ink-1">{row.agentName}</span>
                            <span className="text-[10px] text-ink-2 font-mono">
                              Code: {row.sponsorCode || '—'}
                            </span>
                          </div>
                        </td>
                        <td className="font-mono text-[11px] text-ink-2">
                          {row.agentId ? `${row.agentId.slice(0, 8)}...` : '—'}
                        </td>
                        <td>
                          <RankBadge rank={row.rank} size="sm" showName />
                        </td>
                        <td className="text-ink-2 text-[11px]">
                          {row.joiningDate ? fmtDate(row.joiningDate) : '—'}
                        </td>
                        <td className="text-center font-mono font-bold text-ink-1">
                          {row.directDownlineCount}
                        </td>
                        <td className="text-right font-mono font-semibold text-ink-1">
                          {formatINR(row.personalBusiness)}
                        </td>
                        <td className="text-right font-mono font-bold text-gold-1">
                          {formatINR(row.totalNetworkBusiness)}
                        </td>
                        <td className="text-right font-mono text-ink-2">
                          {formatINR(row.rdBusiness)}
                        </td>
                        <td className="text-right font-mono text-ink-2">
                          {formatINR(row.fdBusiness)}
                        </td>
                        <td className="text-right font-mono text-ink-2">
                          {formatINR(row.pensionBusiness || 0)}
                        </td>
                        <td className="text-center font-mono font-semibold text-ink-1">
                          {row.totalPolicies}
                        </td>
                        <td className="text-center">
                          <button
                            type="button"
                            onClick={() => openDrilldown(row.agentId)}
                            className="btn-dark py-1 px-2.5 text-[11px] font-bold text-gold border border-gold-1/30 hover:border-gold hover:bg-gold-1/10 rounded"
                          >
                            View Details
                          </button>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>

              {/* Pagination */}
              {totalDownlinePages > 1 && (
                <div className="flex flex-wrap items-center justify-between gap-2 p-3 border-t border-navy-4 text-xs">
                  <span className="text-ink-2">
                    Page <strong>{listPage}</strong> of <strong>{totalDownlinePages}</strong>
                  </span>
                  <div className="flex flex-wrap gap-1.5">
                    <button
                      disabled={listPage <= 1}
                      onClick={() => setListPage(p => Math.max(1, p - 1))}
                      className="btn-dark py-1 px-2.5 text-xs disabled:opacity-40"
                    >
                      Previous
                    </button>
                    {Array.from({ length: totalDownlinePages }, (_, i) => i + 1).slice(
                      Math.max(0, listPage - 3),
                      Math.min(totalDownlinePages, listPage + 2)
                    ).map(p => (
                      <button
                        key={p}
                        onClick={() => setListPage(p)}
                        className={`py-1 px-2.5 rounded text-xs font-bold transition-all ${
                          p === listPage
                            ? 'bg-gold text-navy-1'
                            : 'bg-navy-2 text-ink-2 hover:text-ink-1'
                        }`}
                      >
                        {p}
                      </button>
                    ))}
                    <button
                      disabled={listPage >= totalDownlinePages}
                      onClick={() => setListPage(p => Math.min(totalDownlinePages, p + 1))}
                      className="btn-dark py-1 px-2.5 text-xs disabled:opacity-40"
                    >
                      Next
                    </button>
                  </div>
                </div>
              )}
            </div>
          )}
        </div>
      )}

      {/* ── TAB 3: MY GENEALOGY TREE ──────────────────────────────────────── */}
      {activeTab === 'tree' && (
        <div className="space-y-4">
          <div className="card p-4 bg-navy-3 border border-navy-4 flex items-center justify-between">
            <div>
              <h3 className="font-serif text-sm font-bold text-ink-1">Interactive Network Genealogy Tree</h3>
              <p className="text-xs text-ink-2">
                Click on any node to inspect that agent&apos;s credentials and business drilldown.
              </p>
            </div>
            <span className="text-xs text-gold font-bold bg-navy-2 px-3 py-1 rounded border border-navy-4">
              Root: {profile?.name} ({profile?.sponsorCode || 'Self'})
            </span>
          </div>

          <GenealogyTree
            rootId={uid}
            onSelectAgent={(agent) => {
              if (agent?.id) openDrilldown(agent.id)
            }}
          />
        </div>
      )}

      {/* ── TAB 4: TEAM BUSINESS & EXCEL EXPORT ────────────────────────────── */}
      {activeTab === 'reports' && (
        <div className="space-y-4">
          {/* Header Banner & Excel Export Button */}
          <div className="card p-5 bg-navy-3 border border-gold-1/30 flex flex-wrap items-center justify-between gap-4">
            <div className="space-y-1">
              <div className="flex flex-wrap items-center gap-2">
                <h3 className="font-serif text-lg font-bold text-gold">Download Certified Team Business Report</h3>
                <span
                  data-testid="tab4-period-badge"
                  className="px-2 py-0.5 rounded-full text-[10px] font-bold uppercase tracking-wider bg-gold-1/15 text-gold border border-gold-1/30"
                >
                  {periodLabel}
                </span>
              </div>
              <p className="text-xs text-ink-2">
                Generates a multi-sheet formatted Excel workbook (.xlsx) aligned to <strong>{periodLabel}</strong> with Agent Profile, Complete Downline Hierarchy,
                Period-Attributed Credited Business Events (Sheet 3), Agent-wise Totals, and Rank-wise Summaries.
              </p>
            </div>
            <button
              type="button"
              onClick={handleExportExcel}
              disabled={exporting || loading}
              className="btn-gold py-2.5 px-5 text-xs font-bold uppercase tracking-wider flex items-center gap-2 shadow-md hover:scale-[1.02] transition-transform"
            >
              <IDownload size={15} />
              {exporting ? 'Generating Excel Workbook...' : 'Download My Team Business Report (.xlsx)'}
            </button>
          </div>

          {/* Filters for Credited Business Events */}
          <div className="card p-4 space-y-3 bg-navy-3 border border-navy-4">
            <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-5 gap-3">
              {/* Search */}
              <div className="lg:col-span-2">
                <label className="label">Search Credited Business Records</label>
                <div className="relative">
                  <input
                    type="text"
                    className="field text-xs pl-8"
                    placeholder="Search policy #, client name, plan code, agent..."
                    value={bizSearch}
                    onChange={e => setBizSearch(e.target.value)}
                  />
                  <ISearch size={14} className="absolute left-2.5 top-1/2 -translate-y-1/2 text-ink-2" />
                </div>
              </div>

              {/* Scope */}
              <div>
                <label className="label">Business Scope</label>
                <select
                  className="field text-xs"
                  value={bizScope}
                  onChange={e => setBizScope(e.target.value)}
                >
                  <option value="all">Entire Team Downline</option>
                  <option value="personal">My Personal Business Only</option>
                </select>
              </div>

              {/* Plan Type */}
              <div>
                <label className="label">Plan Category</label>
                <select
                  className="field text-xs"
                  value={bizPlanType}
                  onChange={e => setBizPlanType(e.target.value)}
                >
                  <option value="all">All Plans (RD, FD &amp; Pension)</option>
                  <option value="RD">Recurring Deposit (RD)</option>
                  <option value="FD">Fixed Deposit (FD)</option>
                  <option value="PENS">Pension Plan (PENS)</option>
                </select>
              </div>

              {/* Selling Agent */}
              <div>
                <label className="label">Selling Agent</label>
                <select
                  className="field text-xs"
                  value={bizAgentFilter}
                  onChange={e => setBizAgentFilter(e.target.value)}
                >
                  <option value="all">All Downline Agents</option>
                  <option value={uid}>You ({profile?.name})</option>
                  {downlineTable
                    .filter(a => a.agentId !== uid)
                    .map(a => (
                      <option key={a.agentId} value={a.agentId}>
                        {a.agentName} ({a.sponsorCode})
                      </option>
                    ))}
                </select>
              </div>
            </div>

            {/* Date Range & Reconciliation Summary */}
            <div className="flex flex-wrap items-center justify-between gap-3 pt-2 border-t border-navy-4/50 text-xs">
              <div className="flex flex-wrap items-center gap-2">
                <span className="text-ink-2 text-[11px] font-semibold">Credit Date Range:</span>
                <input
                  type="date"
                  className="field text-xs py-1 px-2 w-36"
                  value={bizFromDate}
                  onChange={e => setBizFromDate(e.target.value)}
                />
                <span className="text-ink-2">to</span>
                <input
                  type="date"
                  className="field text-xs py-1 px-2 w-36"
                  value={bizToDate}
                  onChange={e => setBizToDate(e.target.value)}
                />
                {(bizFromDate || bizToDate) && (
                  <button
                    type="button"
                    onClick={() => { setBizFromDate(''); setBizToDate('') }}
                    className="text-[10px] text-gold hover:underline ml-1"
                  >
                    Clear dates
                  </button>
                )}
              </div>

              <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-ink-2 text-xs">
                <span>
                  Found <strong data-testid="tab4-events-count">{filteredBusinessEvents.length}</strong> credited{' '}
                  {filteredBusinessEvents.length === 1 ? 'event' : 'events'} ({periodLabel})
                </span>
                <span>&middot;</span>
                <span>
                  Total:{' '}
                  <strong data-testid="tab4-events-total" className="font-mono text-gold">
                    {formatINR(filteredBusinessSummary.total)}
                  </strong>
                  {' '}(RD {formatINR(filteredBusinessSummary.rd)} &middot; FD {formatINR(filteredBusinessSummary.fd)} &middot; PENS {formatINR(filteredBusinessSummary.pension)})
                </span>
              </div>
            </div>
          </div>

          {/* Business Details Table */}
          {loading ? (
            <SkeletonTable rows={8} cols={10} />
          ) : filteredBusinessEvents.length === 0 ? (
            <EmptyState
              icon={<IDoc size={28} />}
              title="No credited business events found"
              message={`No qualifying business events were credited in ${periodLabel} matching your selected filters.`}
            />
          ) : (
            <div className="card overflow-hidden bg-navy-3 border border-navy-4">
              {/* Mobile Business Cards */}
              <div className="divide-y divide-navy-4 md:hidden">
                {paginatedBusinessEvents.map((ev, idx) => (
                  <div key={`mob-biz-${ev.id || idx}`} className="p-3.5 space-y-2 text-xs">
                    <div className="flex items-start justify-between gap-2">
                      <div className="min-w-0">
                        <p className="font-mono font-bold text-gold truncate">{ev.policyNumber || '—'}</p>
                        <p className="font-semibold text-ink-1 truncate">{ev.customerName || '—'}</p>
                      </div>
                      <div className="text-right shrink-0">
                        <span className="font-mono font-bold text-ink-1 block">{formatINR(ev.creditAmount)}</span>
                        <span className="text-[10px] font-mono text-ink-2">
                          {ev.businessDate ? fmtDate(ev.businessDate) : '—'}
                        </span>
                      </div>
                    </div>
                    <div className="flex flex-wrap items-center justify-between gap-2 pt-1 border-t border-navy-4/40 text-[11px] text-ink-2">
                      <span>
                        {ev.category} &middot; {productShortLabel(ev)} &middot;{' '}
                        {ev.category === 'RD' ? `Inst #${ev.installmentNumber || 1}` : 'Deposit'} &middot; {ev.agentName || '—'}
                      </span>
                      <StatusBadge status={ev.status || 'completed'} />
                    </div>
                  </div>
                ))}
              </div>

              <div className="hidden md:block table-wrap overflow-x-auto">
                <table className="tbl text-xs">
                  <thead>
                    <tr>
                      <th>Customer ID</th>
                      <th>Customer Name</th>
                      <th>Policy / Account #</th>
                      <th>Plan Type</th>
                      <th>Plan Code</th>
                      <th>Credit Event</th>
                      <th className="text-right">Business Credit</th>
                      <th>Agent</th>
                      <th>Credit Date</th>
                      <th>Status</th>
                    </tr>
                  </thead>
                  <tbody>
                    {paginatedBusinessEvents.map((ev, idx) => {
                      const isRD = ev.category === 'RD'
                      const isPension = ev.category === 'PENS'
                      return (
                        <tr key={ev.id || idx} className="hover:bg-navy-2/60 transition-colors">
                          <td className="font-mono text-[11px] text-ink-2">
                            {ev.customerCode || ev.customerId || '—'}
                          </td>
                          <td className="font-semibold text-ink-1">
                            {ev.customerName || '—'}
                          </td>
                          <td className="font-mono font-semibold text-gold-1">
                            {ev.policyNumber || '—'}
                          </td>
                          <td>
                            <span
                              className={`px-2 py-0.5 rounded text-[10px] font-bold ${
                                isRD
                                  ? 'bg-amber-500/10 text-amber-400 border border-amber-500/20'
                                  : isPension
                                    ? 'bg-purple-500/10 text-purple-300 border border-purple-500/20'
                                    : 'bg-cyan-500/10 text-cyan-400 border border-cyan-500/20'
                              }`}
                            >
                              {isPension ? 'Pension' : ev.category}
                            </span>
                          </td>
                          <td className="font-mono text-ink-2">
                            {productShortLabel(ev)}
                          </td>
                          <td className="text-ink-2 whitespace-nowrap">
                            {isRD ? `Installment #${ev.installmentNumber || 1}` : 'Deposit Credited'}
                          </td>
                          <td className="text-right font-mono font-bold text-ink-1">
                            {formatINR(ev.creditAmount)}
                          </td>
                          <td>
                            <div className="flex flex-col">
                              <span className="text-ink-1 font-medium">{ev.agentName || '—'}</span>
                              <span className="font-mono text-[10px] text-ink-2">
                                {ev.agentCode && ev.agentCode !== '—'
                                  ? ev.agentCode
                                  : (ev.agentId ? `${ev.agentId.slice(0, 8)}...` : '—')}
                              </span>
                            </div>
                          </td>
                          <td className="font-mono text-ink-2 text-[11px] whitespace-nowrap">
                            {ev.businessDate ? fmtDate(ev.businessDate) : '—'}
                          </td>
                          <td>
                            <StatusBadge status={ev.status || 'completed'} />
                          </td>
                        </tr>
                      )
                    })}
                  </tbody>
                </table>
              </div>

              {/* Pagination */}
              {totalBizPages > 1 && (
                <div className="flex flex-wrap items-center justify-between gap-2 p-3 border-t border-navy-4 text-xs">
                  <span className="text-ink-2">
                    Page <strong>{bizPage}</strong> of <strong>{totalBizPages}</strong>
                  </span>
                  <div className="flex flex-wrap gap-1.5">
                    <button
                      disabled={bizPage <= 1}
                      onClick={() => setBizPage(p => Math.max(1, p - 1))}
                      className="btn-dark py-1 px-2.5 text-xs disabled:opacity-40"
                    >
                      Previous
                    </button>
                    {Array.from({ length: totalBizPages }, (_, i) => i + 1).slice(
                      Math.max(0, bizPage - 3),
                      Math.min(totalBizPages, bizPage + 2)
                    ).map(p => (
                      <button
                        key={p}
                        onClick={() => setBizPage(p)}
                        className={`py-1 px-2.5 rounded text-xs font-bold transition-all ${
                          p === bizPage
                            ? 'bg-gold text-navy-1'
                            : 'bg-navy-2 text-ink-2 hover:text-ink-1'
                        }`}
                      >
                        {p}
                      </button>
                    ))}
                    <button
                      disabled={bizPage >= totalBizPages}
                      onClick={() => setBizPage(p => Math.min(totalBizPages, p + 1))}
                      className="btn-dark py-1 px-2.5 text-xs disabled:opacity-40"
                    >
                      Next
                    </button>
                  </div>
                </div>
              )}
            </div>
          )}
        </div>
      )}

      {/* ── DRILLDOWN MODAL FOR DOWNLINE AGENT ────────────────────────────── */}
      {drilldownModalOpen && selectedAgentDetails && (
        <div className="fixed inset-0 z-50 flex items-start sm:items-center justify-center bg-black/70 p-2.5 sm:p-4 backdrop-blur-sm animate-fade-in overflow-y-auto">
          <div className="card w-full max-w-3xl my-auto max-h-[92dvh] overflow-y-auto p-4 sm:p-6 bg-navy-3 border border-gold-1/40 space-y-5 shadow-2xl">
            {/* Modal Header */}
            <div className="flex items-start justify-between gap-2 pb-3 border-b border-navy-4">
              <div className="space-y-1 min-w-0">
                <div className="flex flex-wrap items-center gap-2 sm:gap-3">
                  <h3 className="font-serif text-lg sm:text-xl font-bold text-ink-1 truncate">
                    {selectedAgentDetails.agent.name}
                  </h3>
                  <RankBadge rank={selectedAgentDetails.agent.rank || 1} size="sm" showName />
                  <StatusBadge status={selectedAgentDetails.agent.status || 'active'} />
                </div>
                <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-ink-2 font-mono">
                  <span>Code: <strong className="text-gold-1">{selectedAgentDetails.agent.sponsorCode || '—'}</strong></span>
                  <span>•</span>
                  <span className="break-all">ID: {selectedAgentDetails.agent.id}</span>
                  <span>•</span>
                  <span>Joined: {fmtDate(selectedAgentDetails.agent.createdAt)}</span>
                </div>
              </div>
              <button
                type="button"
                onClick={() => setDrilldownModalOpen(false)}
                className="flex h-8 w-8 shrink-0 items-center justify-center text-ink-2 hover:text-ink-1 rounded hover:bg-navy-4 transition-colors"
              >
                ✕
              </button>
            </div>

            {/* Performance Metric Cards */}
            <div>
              <h4 className="text-xs font-bold uppercase tracking-wider text-gold-tan mb-3">
                Agent Performance Metrics
              </h4>
              <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
                <div className="p-3 rounded bg-navy-2 border border-navy-4 space-y-1">
                  <span className="text-[10px] text-ink-2 uppercase font-semibold">Personal Business</span>
                  <p className="text-base font-bold font-serif text-ink-1">
                    {formatINR(selectedAgentDetails.metrics?.personalBusiness || 0)}
                  </p>
                </div>
                <div className="p-3 rounded bg-navy-2 border border-navy-4 space-y-1">
                  <span className="text-[10px] text-ink-2 uppercase font-semibold">Direct Downline Business</span>
                  <p className="text-base font-bold font-serif text-ink-1">
                    {formatINR(selectedAgentDetails.metrics?.directDownlineBusiness || 0)}
                  </p>
                </div>
                <div className="p-3 rounded bg-navy-2 border border-gold-1/30 space-y-1">
                  <span className="text-[10px] text-gold uppercase font-semibold">Total Network Business</span>
                  <p className="text-base font-bold font-serif text-gold-1">
                    {formatINR(selectedAgentDetails.metrics?.totalNetworkBusiness || 0)}
                  </p>
                </div>
                <div className="p-3 rounded bg-navy-2 border border-navy-4 space-y-1">
                  <span className="text-[10px] text-ink-2 uppercase font-semibold">Total Policies</span>
                  <p className="text-base font-bold font-serif text-ink-1">
                    {selectedAgentDetails.metrics?.totalPolicies || 0}
                  </p>
                </div>
                <div className="p-3 rounded bg-navy-2 border border-navy-4 space-y-1">
                  <span className="text-[10px] text-ink-2 uppercase font-semibold">RD Business</span>
                  <p className="text-base font-bold font-serif text-ink-1">
                    {formatINR(selectedAgentDetails.metrics?.personalRDBusiness ?? selectedAgentDetails.metrics?.networkRDBusiness ?? 0)}
                  </p>
                </div>
                <div className="p-3 rounded bg-navy-2 border border-navy-4 space-y-1">
                  <span className="text-[10px] text-ink-2 uppercase font-semibold">FD Business</span>
                  <p className="text-base font-bold font-serif text-ink-1">
                    {formatINR(selectedAgentDetails.metrics?.personalFDBusiness ?? selectedAgentDetails.metrics?.networkFDBusiness ?? 0)}
                  </p>
                </div>
                <div className="p-3 rounded bg-navy-2 border border-navy-4 space-y-1">
                  <span className="text-[10px] text-ink-2 uppercase font-semibold">Pension Business</span>
                  <p className="text-base font-bold font-serif text-ink-1">
                    {formatINR(selectedAgentDetails.metrics?.personalPensionBusiness ?? selectedAgentDetails.metrics?.networkPensionBusiness ?? 0)}
                  </p>
                </div>
                <div className="p-3 rounded bg-navy-2 border border-navy-4 space-y-1">
                  <span className="text-[10px] text-ink-2 uppercase font-semibold">Network Customers</span>
                  <p className="text-base font-bold font-serif text-ink-1">
                    {selectedAgentDetails.metrics?.totalCustomers || 0}
                  </p>
                </div>
                <div className="p-3 rounded bg-navy-2 border border-navy-4 space-y-1">
                  <span className="text-[10px] text-ink-2 uppercase font-semibold">Direct Team Size</span>
                  <p className="text-base font-bold font-serif text-ink-1">
                    {selectedAgentDetails.directChildren.length} agents
                  </p>
                </div>
              </div>
            </div>

            {/* Credited Business Events Breakdown */}
            <div className="space-y-2">
              <h4 className="text-xs font-bold uppercase tracking-wider text-gold-tan">
                Credited Business Records ({(drilldownAgentEvents.length ? drilldownAgentEvents : (selectedAgentDetails.metrics?.personalEvents || [])).length})
              </h4>
              {(drilldownAgentEvents.length ? drilldownAgentEvents : (selectedAgentDetails.metrics?.personalEvents || [])).length > 0 ? (
                <div className="card overflow-hidden bg-navy-2 border border-navy-4">
                  <div className="table-wrap max-h-52 overflow-y-auto">
                    <table className="tbl text-xs">
                      <thead>
                        <tr>
                          <th>Date</th>
                          <th>Policy #</th>
                          <th>Customer</th>
                          <th>Plan</th>
                          <th>Event</th>
                          <th className="text-right">Credit (₹)</th>
                        </tr>
                      </thead>
                      <tbody>
                        {(drilldownAgentEvents.length ? drilldownAgentEvents : (selectedAgentDetails.metrics?.personalEvents || [])).map((ev) => (
                          <tr key={ev.id}>
                            <td className="font-mono text-ink-2">{ev.businessDate ? fmtDate(ev.businessDate) : '—'}</td>
                            <td className="font-mono font-semibold text-gold">{ev.policyNumber || '—'}</td>
                            <td className="text-ink-1">{ev.customerName || '—'}</td>
                            <td className="text-ink-2">{productShortLabel(ev)}</td>
                            <td className="text-ink-2">{ev.category === 'RD' ? `Inst #${ev.installmentNumber || 1}` : 'Deposit'}</td>
                            <td className="text-right font-mono font-bold text-ink-1">{formatINR(ev.creditAmount)}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                </div>
              ) : (
                <p className="text-xs text-ink-2 italic p-3 bg-navy-2 rounded border border-navy-4 text-center">
                  No credited business events found for this agent in the selected period.
                </p>
              )}
            </div>

            {/* Direct Downline Members */}
            <div className="space-y-2">
              <h4 className="text-xs font-bold uppercase tracking-wider text-gold-tan">
                Direct Downline of {selectedAgentDetails.agent.name} ({selectedAgentDetails.directChildren.length})
              </h4>
              {selectedAgentDetails.directChildren.length > 0 ? (
                <div className="card overflow-hidden bg-navy-2 border border-navy-4">
                  <div className="table-wrap max-h-48 overflow-y-auto">
                    <table className="tbl text-xs">
                      <thead>
                        <tr>
                          <th>Agent Name</th>
                          <th>Agent Code</th>
                          <th>Rank</th>
                          <th>Status</th>
                          <th className="text-center">Action</th>
                        </tr>
                      </thead>
                      <tbody>
                        {selectedAgentDetails.directChildren.map(child => (
                          <tr key={child.id} className="hover:bg-navy-3/60">
                            <td className="font-semibold text-ink-1">{child.name}</td>
                            <td className="font-mono text-ink-2">{child.sponsorCode || '—'}</td>
                            <td><RankBadge rank={child.rank || 1} size="sm" showName /></td>
                            <td><StatusBadge status={child.status || 'active'} /></td>
                            <td className="text-center">
                              <button
                                type="button"
                                onClick={() => openDrilldown(child.id)}
                                className="text-[10px] text-gold hover:underline font-bold"
                              >
                                Drill down &rarr;
                              </button>
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                </div>
              ) : (
                <p className="text-xs text-ink-2 italic p-3 bg-navy-2 rounded border border-navy-4 text-center">
                  This agent has no direct downline recruits yet.
                </p>
              )}
            </div>

            {/* Modal Footer */}
            <div className="flex justify-end gap-2 pt-3 border-t border-navy-4">
              <button
                type="button"
                onClick={() => setDrilldownModalOpen(false)}
                className="btn-dark py-1.5 px-4 text-xs font-bold"
              >
                Close
              </button>
            </div>
          </div>
        </div>
      )}

      {/* ── Recruit Modal ────────────────────────────────────────────────── */}
      {showRecruit && (
        <MemberModal
          modal={{ mode: 'new' }}
          branches={branches || []}
          members={allProfiles || []}
          onClose={() => setShowRecruit(false)}
        />
      )}

      {/* ── Total / Team Detailed Breakdown Modals ───────────────────────── */}
      <TotalBusinessDetailModal
        open={modalView === 'total'}
        onClose={() => setModalView(null)}
        mode="total"
        agentId={uid}
        agentName={profile?.name}
        agentCode={profile?.sponsorCode}
        periodMode={periodMode}
        selectedMonth={selectedMonth}
        selectedYear={selectedYear}
        yearOptions={[istInit.year - 1, istInit.year, istInit.year + 1]}
        onChangePeriod={({ periodMode: mMode, month: mVal, year: yVal }) => {
          setPeriodMode(mMode)
          setSelectedMonth(mVal)
          setSelectedYear(yVal)
        }}
        localPolicies={authorizedPolicies}
        localPayments={allPayments}
      />

      <TeamBusinessDetailModal
        open={modalView === 'team'}
        onClose={() => setModalView(null)}
        rootAgentId={uid}
        rootAgentName={profile?.name}
        rootAgentCode={profile?.sponsorCode}
        periodMode={periodMode}
        selectedMonth={selectedMonth}
        selectedYear={selectedYear}
        yearOptions={[istInit.year - 1, istInit.year, istInit.year + 1]}
        onChangePeriod={({ periodMode: mMode, month: mVal, year: yVal }) => {
          setPeriodMode(mMode)
          setSelectedMonth(mVal)
          setSelectedYear(yVal)
        }}
      />
    </div>
  )
}
