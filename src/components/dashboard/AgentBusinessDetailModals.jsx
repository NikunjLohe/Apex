import { productLongLabel, productShortLabel } from '../../data/products'
import { useEffect, useMemo, useState } from 'react'
import { AnimatePresence, motion } from 'framer-motion'
import { businessAPI } from '../../lib/supabase'
import {
  extractCanonicalBusinessEvents,
  getCurrentIstMonthYear,
  summarizeAgentBusiness,
} from '../../lib/businessAnalytics'
import { useRanks } from '../../contexts/RanksContext'
import { formatINR, fmtDate } from '../../utils/format'
import StatusBadge from '../ui/StatusBadge'
import RankBadge from '../ui/RankBadge'
import { IClose, ISearch, IUsers, IShield } from '../ui/icons'

const MONTH_NAMES = [
  'January', 'February', 'March', 'April', 'May', 'June',
  'July', 'August', 'September', 'October', 'November', 'December',
]

function isRpcMissingError(err) {
  const msg = String(err?.message || '').toLowerCase()
  return (
    err?.code === 'PGRST202' ||
    err?.code === '42883' ||
    msg.includes('could not find the function') ||
    msg.includes('does not exist')
  )
}

function CategoryBadge({ category }) {
  if (category === 'RD') {
    return (
      <span className="inline-flex items-center px-2 py-0.5 rounded text-[10px] font-bold uppercase bg-amber-500/15 text-amber-300 border border-amber-500/30">
        RD
      </span>
    )
  }
  if (category === 'PENS') {
    return (
      <span className="inline-flex items-center px-2 py-0.5 rounded text-[10px] font-bold uppercase bg-purple-500/15 text-purple-300 border border-purple-500/30">
        Pension
      </span>
    )
  }
  return (
    <span className="inline-flex items-center px-2 py-0.5 rounded text-[10px] font-bold uppercase bg-cyan-500/15 text-cyan-300 border border-cyan-500/30">
      FD
    </span>
  )
}

function EventBreakdownRecords({ items = [], emptyMessage = 'No credited business events in the selected period.' }) {
  if (!items.length) {
    return (
      <div className="p-6 text-center text-xs text-ink-2 border border-dashed border-navy-4 rounded-card bg-navy-2/30">
        {emptyMessage}
      </div>
    )
  }

  return (
    <>
      {/* Desktop / Tablet Table */}
      <div className="hidden md:block table-wrap border border-navy-4 rounded-card">
        <table className="tbl text-xs">
          <thead className="bg-navy-2 sticky top-0 z-10">
            <tr>
              <th>Date</th>
              <th>Policy Number</th>
              <th>Customer</th>
              <th>Plan</th>
              <th>Category</th>
              <th>Business Credit Event</th>
              <th>Status</th>
              <th className="text-right">Credit Amount</th>
            </tr>
          </thead>
          <tbody>
            {items.map((item) => (
              <tr key={item.id || `${item.policyId}-${item.installmentNumber}-${item.businessDate}`}>
                <td className="font-mono whitespace-nowrap text-ink-2">
                  {item.businessDate ? fmtDate(item.businessDate) : '—'}
                </td>
                <td className="font-mono font-semibold text-gold">{item.policyNumber || '—'}</td>
                <td className="text-ink-1">{item.customerName || '—'}</td>
                <td className="font-semibold text-ink-2" title={item.planCode}>{productShortLabel(item)}</td>
                <td><CategoryBadge category={item.category} /></td>
                <td className="text-ink-2">
                  {item.category === 'RD'
                    ? `Installment #${item.installmentNumber || 1}`
                    : 'Deposit Credited'}
                </td>
                <td><StatusBadge status={item.status || 'completed'} /></td>
                <td className="text-right font-mono font-bold text-ink-1">
                  {formatINR(item.creditAmount || 0)}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      {/* Mobile Cards (320px - 767px, zero horizontal overflow) */}
      <div className="md:hidden space-y-2.5">
        {items.map((item) => (
          <div
            key={item.id || `${item.policyId}-${item.installmentNumber}-${item.businessDate}`}
            className="p-3 rounded-card bg-navy-2/60 border border-navy-4 space-y-2 text-xs"
          >
            <div className="flex items-start justify-between gap-2">
              <div className="min-w-0">
                <div className="flex flex-wrap items-center gap-1.5">
                  <span className="font-mono font-bold text-gold break-all">{item.policyNumber || '—'}</span>
                  <CategoryBadge category={item.category} />
                </div>
                <p className="text-ink-1 font-medium truncate mt-0.5">{item.customerName || '—'}</p>
              </div>
              <div className="text-right shrink-0">
                <p className="font-mono font-extrabold text-sm text-ink-1">
                  {formatINR(item.creditAmount || 0)}
                </p>
                <p className="text-[10px] text-ink-2 font-mono">
                  {item.businessDate ? fmtDate(item.businessDate) : '—'}
                </p>
              </div>
            </div>
            <div className="flex flex-wrap items-center justify-between gap-2 pt-1.5 border-t border-navy-4/60 text-[11px] text-ink-2">
              <span>
                <strong className="text-ink-1">{productShortLabel(item)}</strong>
                {' · '}
                {item.category === 'RD'
                  ? `Installment #${item.installmentNumber || 1}`
                  : 'Deposit Credited'}
              </span>
              <StatusBadge status={item.status || 'completed'} />
            </div>
          </div>
        ))}
      </div>
    </>
  )
}

/**
 * TotalBusinessDetailModal
 * Displays Agent Total Business or Fresh Business (RD, FD, Pension + supporting records)
 * with exact KPI reconciliation and responsive layout.
 */
export function TotalBusinessDetailModal({
  open,
  onClose,
  mode = 'total', // 'total' | 'fresh'
  agentId,
  agentName,
  agentCode,
  periodMode = 'all',
  selectedMonth,
  selectedYear,
  onChangePeriod,
  yearOptions = [],
  localPolicies = [],
  localPayments = [],
}) {
  const istNow = useMemo(() => getCurrentIstMonthYear(), [])
  const [localPeriodMode, setLocalPeriodMode] = useState(mode === 'fresh' ? 'month' : periodMode)
  const [localMonth, setLocalMonth] = useState(selectedMonth || istNow.month)
  const [localYear, setLocalYear] = useState(selectedYear || istNow.year)
  const [categoryFilter, setCategoryFilter] = useState('ALL')
  const [search, setSearch] = useState('')
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState('')
  const [breakdown, setBreakdown] = useState(null)

  useEffect(() => {
    if (!open) {
      setBreakdown(null)
      setError('')
      return
    }
    setLocalPeriodMode(mode === 'fresh' ? 'month' : periodMode)
    setLocalMonth(selectedMonth || istNow.month)
    setLocalYear(selectedYear || istNow.year)
    setCategoryFilter('ALL')
    setSearch('')
  }, [open, mode, periodMode, selectedMonth, selectedYear, istNow.month, istNow.year])

  useEffect(() => {
    if (!open) return undefined
    const onKey = (e) => {
      if (e.key === 'Escape') onClose?.()
    }
    window.addEventListener('keydown', onKey)
    document.body.style.overflow = 'hidden'
    return () => {
      window.removeEventListener('keydown', onKey)
      document.body.style.overflow = ''
    }
  }, [open, onClose])

  useEffect(() => {
    if (!open || !agentId) return
    let active = true
    setLoading(true)
    setError('')
    setBreakdown(null)

    const queryMonth = mode === 'fresh' || localPeriodMode === 'month' ? Number(localMonth) : null
    const queryYear = mode === 'fresh' || localPeriodMode === 'month' ? Number(localYear) : null

    businessAPI
      .getAgentBusinessBreakdown({ agentId, month: queryMonth, year: queryYear })
      .then((res) => {
        if (active) setBreakdown(res)
      })
      .catch((err) => {
        if (!active) return
        if (isRpcMissingError(err)) {
          const events = extractCanonicalBusinessEvents({
            policies: localPolicies,
            payments: localPayments,
            allowedAgentIds: new Set([agentId]),
          })
          setBreakdown(
            summarizeAgentBusiness({
              events,
              agentId,
              month: queryMonth,
              year: queryYear,
              freshMonth: Number(localMonth),
              freshYear: Number(localYear),
            })
          )
        } else {
          setError(err.message || 'Could not load business breakdown.')
          setBreakdown(null)
        }
      })
      .finally(() => {
        if (active) setLoading(false)
      })

    return () => {
      active = false
    }
  }, [open, agentId, mode, localPeriodMode, localMonth, localYear, localPolicies, localPayments])

  const effectivePeriodLabel =
    mode === 'fresh' || localPeriodMode === 'month'
      ? `${MONTH_NAMES[Number(localMonth) - 1] || localMonth} ${localYear}`
      : 'All Time'

  const items = useMemo(() => {
    if (!breakdown) return []
    const base =
      mode === 'fresh' && localPeriodMode !== 'month'
        ? (breakdown.freshItems || breakdown.items || [])
        : (breakdown.items || [])
    return base.filter((it) => {
      if (categoryFilter !== 'ALL' && it.category !== categoryFilter) return false
      if (search.trim()) {
        const q = search.trim().toLowerCase()
        const haystack = [
          it.policyNumber,
          it.customerName,
          it.planCode,
          productLongLabel(it),
          it.category,
          `installment #${it.installmentNumber}`,
        ]
          .filter(Boolean)
          .join(' ')
          .toLowerCase()
        if (!haystack.includes(q)) return false
      }
      return true
    })
  }, [breakdown, mode, localPeriodMode, categoryFilter, search])

  const summary = useMemo(() => {
    if (!breakdown) {
      return { total: 0, rd: 0, fd: 0, pension: 0, rdInst: 0, rdPol: 0, fdPol: 0, pensPol: 0 }
    }
    if (mode === 'fresh' && breakdown.month == null) {
      return {
        total: breakdown.freshBusiness || 0,
        rd: breakdown.freshRdBusiness || 0,
        fd: breakdown.freshFdBusiness || 0,
        pension: breakdown.freshPensionBusiness || 0,
        rdInst: (breakdown.freshItems || []).filter((i) => i.category === 'RD').length,
        rdPol: new Set((breakdown.freshItems || []).filter((i) => i.category === 'RD').map((i) => i.policyId)).size,
        fdPol: new Set((breakdown.freshItems || []).filter((i) => i.category === 'FD').map((i) => i.policyId)).size,
        pensPol: new Set((breakdown.freshItems || []).filter((i) => i.category === 'PENS').map((i) => i.policyId)).size,
      }
    }
    return {
      total: breakdown.totalBusiness || 0,
      rd: breakdown.rdBusiness || 0,
      fd: breakdown.fdBusiness || 0,
      pension: breakdown.pensionBusiness || 0,
      rdInst: breakdown.rdInstallmentsCount || 0,
      rdPol: breakdown.rdPoliciesCount || 0,
      fdPol: breakdown.fdPoliciesCount || 0,
      pensPol: breakdown.pensionPoliciesCount || 0,
    }
  }, [breakdown, mode])

  const filteredSum = useMemo(
    () => Math.round(items.reduce((s, i) => s + Number(i.creditAmount || 0), 0) * 100) / 100,
    [items]
  )

  const handlePeriodSwitch = (nextMode, nextMonth, nextYear) => {
    setLocalPeriodMode(nextMode)
    setLocalMonth(nextMonth)
    setLocalYear(nextYear)
    onChangePeriod?.({ periodMode: nextMode, month: nextMonth, year: nextYear })
  }

  return (
    <AnimatePresence>
      {open && (
        <motion.div
          initial={{ opacity: 0 }}
          animate={{ opacity: 1 }}
          exit={{ opacity: 0 }}
          className="fixed inset-0 z-50 flex items-center justify-center p-2.5 sm:p-4"
        >
          <div className="absolute inset-0 bg-navy-1/80 backdrop-blur-sm" onClick={onClose} />

          <motion.div
            role="dialog"
            aria-modal="true"
            aria-label={mode === 'fresh' ? 'Fresh Business Breakdown' : 'Total Business Breakdown'}
            initial={{ opacity: 0, scale: 0.97, y: 12 }}
            animate={{ opacity: 1, scale: 1, y: 0 }}
            exit={{ opacity: 0, scale: 0.97, y: 12 }}
            className="card relative z-10 w-full max-w-5xl max-h-[92dvh] flex flex-col overflow-hidden bg-navy-3 border border-gold-1/30 p-3.5 sm:p-6 shadow-2xl"
          >
            {/* Header */}
            <div className="flex items-start justify-between gap-2 pb-3 border-b border-navy-4 shrink-0">
              <div className="min-w-0 space-y-1">
                <div className="flex flex-wrap items-center gap-2">
                  <h3 className="font-serif text-base sm:text-xl font-bold text-ink-1">
                    {mode === 'fresh' ? 'Fresh Business Breakdown' : 'Total Business Breakdown'}
                  </h3>
                  <span
                    data-testid="modal-period-badge"
                    className="px-2 py-0.5 rounded-full text-[10px] font-bold uppercase tracking-wider bg-gold-1/15 text-gold border border-gold-1/30"
                  >
                    {effectivePeriodLabel}
                  </span>
                </div>
                <p className="text-[11px] sm:text-xs text-ink-2">
                  {agentName || 'Agent'}{agentCode ? ` (${agentCode})` : ''} — RD credited per eligible installment; FD &amp; Pension credited per qualifying deposit.
                </p>
              </div>
              <button
                type="button"
                aria-label="Close breakdown modal"
                onClick={onClose}
                className="rounded-md border border-navy-4 bg-navy-2 p-1.5 text-ink-2 hover:text-ink-1 shrink-0"
              >
                <IClose size={16} />
              </button>
            </div>

            {/* Period Filter + Search */}
            <div className="py-3 flex flex-col sm:flex-row sm:items-center justify-between gap-2.5 border-b border-navy-4/60 shrink-0">
              <div className="flex flex-wrap items-center gap-2 text-xs">
                {mode !== 'fresh' && (
                  <div className="inline-flex rounded border border-navy-4 bg-navy-2 p-0.5">
                    <button
                      type="button"
                      onClick={() => handlePeriodSwitch('all', istNow.month, istNow.year)}
                      className={`px-2.5 py-1 rounded text-[11px] font-bold transition-colors ${
                        localPeriodMode === 'all' ? 'bg-gold text-navy-1' : 'text-ink-2 hover:text-ink-1'
                      }`}
                    >
                      All Time
                    </button>
                    <button
                      type="button"
                      onClick={() => handlePeriodSwitch('month', localMonth, localYear)}
                      className={`px-2.5 py-1 rounded text-[11px] font-bold transition-colors ${
                        localPeriodMode === 'month' ? 'bg-gold text-navy-1' : 'text-ink-2 hover:text-ink-1'
                      }`}
                    >
                      By Month
                    </button>
                  </div>
                )}

                {(mode === 'fresh' || localPeriodMode === 'month') && (
                  <>
                    <select
                      aria-label="Business Breakdown Month"
                      value={localMonth}
                      onChange={(e) => handlePeriodSwitch('month', Number(e.target.value), localYear)}
                      className="field text-xs py-1 px-2.5 w-auto"
                    >
                      {MONTH_NAMES.map((m, idx) => (
                        <option key={m} value={idx + 1}>{m}</option>
                      ))}
                    </select>
                    <select
                      aria-label="Business Breakdown Year"
                      value={localYear}
                      onChange={(e) => handlePeriodSwitch('month', localMonth, Number(e.target.value))}
                      className="field text-xs py-1 px-2.5 w-auto"
                    >
                      {(yearOptions.length ? yearOptions : [istNow.year - 1, istNow.year, istNow.year + 1]).map((y) => (
                        <option key={y} value={y}>{y}</option>
                      ))}
                    </select>
                  </>
                )}
              </div>

              <div className="flex flex-wrap items-center gap-2">
                <div className="flex flex-wrap gap-1">
                  {['ALL', 'RD', 'FD', 'PENS'].map((cat) => (
                    <button
                      key={cat}
                      type="button"
                      onClick={() => setCategoryFilter(cat)}
                      className={`px-2.5 py-1 rounded text-[10px] font-bold uppercase border transition-colors ${
                        categoryFilter === cat
                          ? 'bg-gold-1/20 text-gold border-gold'
                          : 'bg-navy-2 text-ink-2 border-navy-4 hover:text-ink-1'
                      }`}
                    >
                      {cat === 'PENS' ? 'Pension' : cat}
                    </button>
                  ))}
                </div>

                <div className="relative flex-1 sm:w-52 min-w-[140px]">
                  <ISearch size={14} className="pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 text-ink-2" />
                  <input
                    value={search}
                    onChange={(e) => setSearch(e.target.value)}
                    placeholder="Filter policy / client..."
                    className="field w-full pl-8 py-1 text-xs"
                  />
                </div>
              </div>
            </div>

            {/* Summary KPIs */}
            <div className="grid grid-cols-2 lg:grid-cols-4 gap-2.5 sm:gap-3 py-3 shrink-0">
              <div className="p-3 rounded-card bg-navy-2/70 border border-gold-1/30 min-w-0">
                <span className="text-[10px] uppercase font-bold tracking-wider text-gold block">
                  {mode === 'fresh' ? 'Fresh Business' : 'Total Business'}
                </span>
                <span className="text-base sm:text-lg font-bold font-serif text-gold block mt-0.5 truncate" data-testid="modal-total-business">
                  {formatINR(summary.total)}
                </span>
                <span className="text-[10px] text-ink-2">RD + FD + Pension</span>
              </div>
              <div className="p-3 rounded-card bg-navy-2/70 border border-navy-4 min-w-0">
                <span className="text-[10px] uppercase font-bold tracking-wider text-ink-2 block">RD Business</span>
                <span className="text-base sm:text-lg font-bold font-serif text-ink-1 block mt-0.5 truncate" data-testid="modal-rd-business">
                  {formatINR(summary.rd)}
                </span>
                <span className="text-[10px] text-ink-2">
                  {summary.rdInst} inst &middot; {summary.rdPol} policies
                </span>
              </div>
              <div className="p-3 rounded-card bg-navy-2/70 border border-navy-4 min-w-0">
                <span className="text-[10px] uppercase font-bold tracking-wider text-ink-2 block">FD Business</span>
                <span className="text-base sm:text-lg font-bold font-serif text-ink-1 block mt-0.5 truncate" data-testid="modal-fd-business">
                  {formatINR(summary.fd)}
                </span>
                <span className="text-[10px] text-ink-2">{summary.fdPol} policies</span>
              </div>
              <div className="p-3 rounded-card bg-navy-2/70 border border-navy-4 min-w-0">
                <span className="text-[10px] uppercase font-bold tracking-wider text-ink-2 block">Pension Business</span>
                <span className="text-base sm:text-lg font-bold font-serif text-ink-1 block mt-0.5 truncate" data-testid="modal-pension-business">
                  {formatINR(summary.pension)}
                </span>
                <span className="text-[10px] text-ink-2">{summary.pensPol} policies</span>
              </div>
            </div>

            {/* Scrollable Body */}
            <div className="flex-1 overflow-y-auto min-h-0 pr-0.5 space-y-3">
              {loading ? (
                <div className="py-10 text-center text-xs text-ink-2">Loading credited business records...</div>
              ) : error ? (
                <div className="p-4 rounded-card bg-bad/10 border border-bad/30 text-xs text-bad">{error}</div>
              ) : (
                <EventBreakdownRecords
                  items={items}
                  emptyMessage={`No qualifying business credited in ${effectivePeriodLabel}.`}
                />
              )}
            </div>

            {/* Reconciliation Footer */}
            <div className="pt-3 mt-3 border-t border-navy-4 flex flex-wrap items-center justify-between gap-2 text-[11px] sm:text-xs shrink-0">
              <div className="text-ink-2">
                Reconciliation: <strong className="font-mono text-ink-1">{formatINR(summary.rd)}</strong> (RD) +{' '}
                <strong className="font-mono text-ink-1">{formatINR(summary.fd)}</strong> (FD) +{' '}
                <strong className="font-mono text-ink-1">{formatINR(summary.pension)}</strong> (Pension) ={' '}
                <strong className="font-mono text-gold">{formatINR(summary.total)}</strong>
              </div>
              <div className="text-ink-2">
                Showing <strong>{items.length}</strong> entries &middot; Sum:{' '}
                <strong className="font-mono text-ink-1">{formatINR(filteredSum)}</strong>
              </div>
            </div>
          </motion.div>
        </motion.div>
      )}
    </AnimatePresence>
  )
}

/**
 * TeamBusinessDetailModal
 * Displays Combined Team Business, Agent-wise Breakdown (RD, FD, Pension, Total),
 * Exact Team Reconciliation, and Hierarchy-Scoped Individual Agent Drilldown.
 */
export function TeamBusinessDetailModal({
  open,
  onClose,
  rootAgentId,
  rootAgentName,
  rootAgentCode,
  periodMode = 'all',
  selectedMonth,
  selectedYear,
  onChangePeriod,
  yearOptions = [],
}) {
  const istNow = useMemo(() => getCurrentIstMonthYear(), [])
  const { getRank } = useRanks()

  const [localPeriodMode, setLocalPeriodMode] = useState(periodMode)
  const [localMonth, setLocalMonth] = useState(selectedMonth || istNow.month)
  const [localYear, setLocalYear] = useState(selectedYear || istNow.year)
  const [search, setSearch] = useState('')
  const [levelScope, setLevelScope] = useState('all') // 'all' | 'self' | 'direct' | 'indirect'
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState('')
  const [teamData, setTeamData] = useState(null)

  // Individual agent drilldown state
  const [inspectedAgent, setInspectedAgent] = useState(null)
  const [agentLoading, setAgentLoading] = useState(false)
  const [agentError, setAgentError] = useState('')
  const [agentDetail, setAgentDetail] = useState(null)

  useEffect(() => {
    if (!open) {
      setTeamData(null)
      setError('')
      setInspectedAgent(null)
      setAgentDetail(null)
      setAgentError('')
      return
    }
    setLocalPeriodMode(periodMode)
    setLocalMonth(selectedMonth || istNow.month)
    setLocalYear(selectedYear || istNow.year)
    setSearch('')
    setLevelScope('all')
    setInspectedAgent(null)
    setAgentDetail(null)
    setAgentError('')
  }, [open, periodMode, selectedMonth, selectedYear, istNow.month, istNow.year])

  useEffect(() => {
    if (!open) return undefined
    const onKey = (e) => {
      if (e.key === 'Escape') {
        if (inspectedAgent) setInspectedAgent(null)
        else onClose?.()
      }
    }
    window.addEventListener('keydown', onKey)
    document.body.style.overflow = 'hidden'
    return () => {
      window.removeEventListener('keydown', onKey)
      document.body.style.overflow = ''
    }
  }, [open, onClose, inspectedAgent])

  const queryMonth = localPeriodMode === 'month' ? Number(localMonth) : null
  const queryYear = localPeriodMode === 'month' ? Number(localYear) : null

  useEffect(() => {
    if (!open || !rootAgentId) return
    let active = true
    setLoading(true)
    setError('')
    setTeamData(null)

    businessAPI
      .getTeamBusinessBreakdown({
        rootAgentId,
        month: queryMonth,
        year: queryYear,
      })
      .then((res) => {
        if (active) setTeamData(res)
      })
      .catch((err) => {
        if (!active) return
        setError(err.message || 'Could not load hierarchy team business breakdown.')
        setTeamData(null)
      })
      .finally(() => {
        if (active) setLoading(false)
      })

    return () => {
      active = false
    }
  }, [open, rootAgentId, queryMonth, queryYear])

  // Load drilldown records when an agent is inspected
  useEffect(() => {
    if (!open || !inspectedAgent?.agentId) return
    let active = true
    setAgentLoading(true)
    setAgentError('')
    setAgentDetail(null)

    businessAPI
      .getAgentBusinessBreakdown({
        agentId: inspectedAgent.agentId,
        month: queryMonth,
        year: queryYear,
      })
      .then((res) => {
        if (active) setAgentDetail(res)
      })
      .catch((err) => {
        if (!active) return
        setAgentError(err.message || 'Could not load individual agent business records.')
        setAgentDetail(null)
      })
      .finally(() => {
        if (active) setAgentLoading(false)
      })

    return () => {
      active = false
    }
  }, [open, inspectedAgent, queryMonth, queryYear])

  const periodLabel =
    localPeriodMode === 'month'
      ? `${MONTH_NAMES[Number(localMonth) - 1] || localMonth} ${localYear}`
      : 'All Time'

  const filteredAgents = useMemo(() => {
    const list = teamData?.agents || []
    return list.filter((a) => {
      if (levelScope === 'self' && !a.isSelf) return false
      if (levelScope === 'direct' && a.depth !== 1) return false
      if (levelScope === 'indirect' && a.depth < 2) return false
      if (search.trim()) {
        const q = search.trim().toLowerCase()
        const hay = `${a.name} ${a.sponsorCode} ${a.agentId}`.toLowerCase()
        if (!hay.includes(q)) return false
      }
      return true
    })
  }, [teamData, levelScope, search])

  const filteredTotals = useMemo(() => {
    const round2 = (n) => Math.round((Number(n) || 0) * 100) / 100
    const sumRD = filteredAgents.reduce((s, a) => s + a.rdBusiness, 0)
    const sumFD = filteredAgents.reduce((s, a) => s + a.fdBusiness, 0)
    const sumPens = filteredAgents.reduce((s, a) => s + a.pensionBusiness, 0)
    const sumTotal = filteredAgents.reduce((s, a) => s + a.totalBusiness, 0)
    return {
      rd: round2(sumRD),
      fd: round2(sumFD),
      pension: round2(sumPens),
      total: round2(sumTotal),
    }
  }, [filteredAgents])

  const handlePeriodSwitch = (nextMode, nextMonth, nextYear) => {
    setLocalPeriodMode(nextMode)
    setLocalMonth(nextMonth)
    setLocalYear(nextYear)
    onChangePeriod?.({ periodMode: nextMode, month: nextMonth, year: nextYear })
  }

  return (
    <AnimatePresence>
      {open && (
        <motion.div
          initial={{ opacity: 0 }}
          animate={{ opacity: 1 }}
          exit={{ opacity: 0 }}
          className="fixed inset-0 z-50 flex items-center justify-center p-2.5 sm:p-4"
        >
          <div className="absolute inset-0 bg-navy-1/80 backdrop-blur-sm" onClick={onClose} />

          <motion.div
            role="dialog"
            aria-modal="true"
            aria-label="Team Business Breakdown"
            initial={{ opacity: 0, scale: 0.97, y: 12 }}
            animate={{ opacity: 1, scale: 1, y: 0 }}
            exit={{ opacity: 0, scale: 0.97, y: 12 }}
            className="card relative z-10 w-full max-w-6xl max-h-[92dvh] flex flex-col overflow-hidden bg-navy-3 border border-emerald-500/30 p-3.5 sm:p-6 shadow-2xl"
          >
            {/* Header */}
            <div className="flex items-start justify-between gap-2 pb-3 border-b border-navy-4 shrink-0">
              <div className="min-w-0 space-y-1">
                <div className="flex flex-wrap items-center gap-2">
                  {inspectedAgent && (
                    <button
                      type="button"
                      onClick={() => {
                        setInspectedAgent(null)
                        setAgentDetail(null)
                      }}
                      className="px-2.5 py-1 rounded text-[11px] font-bold bg-navy-2 border border-navy-4 text-gold hover:border-gold"
                    >
                      &larr; Team List
                    </button>
                  )}
                  <h3 className="font-serif text-base sm:text-xl font-bold text-ink-1 flex items-center gap-2">
                    <IShield size={18} className="text-emerald-400 shrink-0" />
                    {inspectedAgent
                      ? `${inspectedAgent.name} (${inspectedAgent.sponsorCode || 'Agent'})`
                      : 'Team Business Detailed View'}
                  </h3>
                  <span className="px-2 py-0.5 rounded-full text-[10px] font-bold uppercase tracking-wider bg-emerald-500/15 text-emerald-400 border border-emerald-500/30">
                    {periodLabel}
                  </span>
                </div>
                <p className="text-[11px] sm:text-xs text-ink-2">
                  {inspectedAgent
                    ? `Agent ID: ${inspectedAgent.agentId} · Individual attributed business records`
                    : `${rootAgentName || 'Leader'}${rootAgentCode ? ` (${rootAgentCode})` : ''} + permitted downline hierarchy (single-counted, verified by sponsor hierarchy).`}
                </p>
              </div>
              <button
                type="button"
                aria-label="Close team business modal"
                onClick={onClose}
                className="rounded-md border border-navy-4 bg-navy-2 p-1.5 text-ink-2 hover:text-ink-1 shrink-0"
              >
                <IClose size={16} />
              </button>
            </div>

            {/* Period Filter + Filters */}
            <div className="py-3 flex flex-col sm:flex-row sm:items-center justify-between gap-2.5 border-b border-navy-4/60 shrink-0">
              <div className="flex flex-wrap items-center gap-2 text-xs">
                <div className="inline-flex rounded border border-navy-4 bg-navy-2 p-0.5">
                  <button
                    type="button"
                    onClick={() => handlePeriodSwitch('all', istNow.month, istNow.year)}
                    className={`px-2.5 py-1 rounded text-[11px] font-bold transition-colors ${
                      localPeriodMode === 'all' ? 'bg-gold text-navy-1' : 'text-ink-2 hover:text-ink-1'
                    }`}
                  >
                    All Time
                  </button>
                  <button
                    type="button"
                    onClick={() => handlePeriodSwitch('month', localMonth, localYear)}
                    className={`px-2.5 py-1 rounded text-[11px] font-bold transition-colors ${
                      localPeriodMode === 'month' ? 'bg-gold text-navy-1' : 'text-ink-2 hover:text-ink-1'
                    }`}
                  >
                    By Month
                  </button>
                </div>

                {localPeriodMode === 'month' && (
                  <>
                    <select
                      aria-label="Team Breakdown Month"
                      value={localMonth}
                      onChange={(e) => handlePeriodSwitch('month', Number(e.target.value), localYear)}
                      className="field text-xs py-1 px-2.5 w-auto"
                    >
                      {MONTH_NAMES.map((m, idx) => (
                        <option key={m} value={idx + 1}>{m}</option>
                      ))}
                    </select>
                    <select
                      aria-label="Team Breakdown Year"
                      value={localYear}
                      onChange={(e) => handlePeriodSwitch('month', localMonth, Number(e.target.value))}
                      className="field text-xs py-1 px-2.5 w-auto"
                    >
                      {(yearOptions.length ? yearOptions : [istNow.year - 1, istNow.year, istNow.year + 1]).map((y) => (
                        <option key={y} value={y}>{y}</option>
                      ))}
                    </select>
                  </>
                )}
              </div>

              {!inspectedAgent && (
                <div className="flex flex-wrap items-center gap-2">
                  <select
                    aria-label="Team Hierarchy Scope"
                    value={levelScope}
                    onChange={(e) => setLevelScope(e.target.value)}
                    className="field text-xs py-1 px-2.5 w-auto"
                  >
                    <option value="all">Entire Permitted Team</option>
                    <option value="self">You (Self) Only</option>
                    <option value="direct">Direct Frontline (L1)</option>
                    <option value="indirect">Indirect Downline (L2+)</option>
                  </select>
                  <div className="relative flex-1 sm:w-52 min-w-[140px]">
                    <ISearch size={14} className="pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 text-ink-2" />
                    <input
                      value={search}
                      onChange={(e) => setSearch(e.target.value)}
                      placeholder="Search agent name / ID..."
                      className="field w-full pl-8 py-1 text-xs"
                    />
                  </div>
                </div>
              )}
            </div>

            {!inspectedAgent ? (
              <>
                {/* Combined Team KPI Strip */}
                <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-6 gap-2.5 py-3 shrink-0">
                  <div className="p-2.5 rounded-card bg-emerald-500/10 border border-emerald-500/30 min-w-0">
                    <span className="text-[9px] uppercase font-bold tracking-wider text-emerald-400 block">Combined Team</span>
                    <span className="text-sm sm:text-base font-bold font-serif text-ink-1 block mt-0.5 truncate" data-testid="team-modal-combined">
                      {formatINR(teamData?.combinedTeamBusiness || 0)}
                    </span>
                  </div>
                  <div className="p-2.5 rounded-card bg-navy-2/70 border border-navy-4 min-w-0">
                    <span className="text-[9px] uppercase font-bold tracking-wider text-ink-2 block">Personal</span>
                    <span className="text-sm sm:text-base font-bold font-serif text-ink-1 block mt-0.5 truncate">
                      {formatINR(teamData?.personalBusiness || 0)}
                    </span>
                  </div>
                  <div className="p-2.5 rounded-card bg-navy-2/70 border border-navy-4 min-w-0">
                    <span className="text-[9px] uppercase font-bold tracking-wider text-ink-2 block">Downline Total</span>
                    <span className="text-sm sm:text-base font-bold font-serif text-ink-1 block mt-0.5 truncate">
                      {formatINR(teamData?.downlineBusiness || 0)}
                    </span>
                  </div>
                  <div className="p-2.5 rounded-card bg-navy-2/70 border border-navy-4 min-w-0">
                    <span className="text-[9px] uppercase font-bold tracking-wider text-ink-2 block">Team RD</span>
                    <span className="text-sm sm:text-base font-bold font-serif text-ink-1 block mt-0.5 truncate">
                      {formatINR(teamData?.teamRdBusiness || 0)}
                    </span>
                  </div>
                  <div className="p-2.5 rounded-card bg-navy-2/70 border border-navy-4 min-w-0">
                    <span className="text-[9px] uppercase font-bold tracking-wider text-ink-2 block">Team FD</span>
                    <span className="text-sm sm:text-base font-bold font-serif text-ink-1 block mt-0.5 truncate">
                      {formatINR(teamData?.teamFdBusiness || 0)}
                    </span>
                  </div>
                  <div className="p-2.5 rounded-card bg-navy-2/70 border border-navy-4 min-w-0">
                    <span className="text-[9px] uppercase font-bold tracking-wider text-ink-2 block">Team Pension</span>
                    <span className="text-sm sm:text-base font-bold font-serif text-ink-1 block mt-0.5 truncate">
                      {formatINR(teamData?.teamPensionBusiness || 0)}
                    </span>
                  </div>
                </div>

                {/* Agent-wise Breakdown List */}
                <div className="flex-1 overflow-y-auto min-h-0 pr-0.5">
                  {loading ? (
                    <div className="py-10 text-center text-xs text-ink-2">Loading team hierarchy business breakdown...</div>
                  ) : error ? (
                    <div className="p-4 rounded-card bg-bad/10 border border-bad/30 text-xs text-bad">{error}</div>
                  ) : filteredAgents.length === 0 ? (
                    <div className="p-6 text-center text-xs text-ink-2 border border-dashed border-navy-4 rounded-card">
                      No team members match the current filter.
                    </div>
                  ) : (
                    <>
                      {/* Desktop / Tablet Table */}
                      <div className="hidden md:block table-wrap border border-navy-4 rounded-card">
                        <table className="tbl text-xs">
                          <thead className="bg-navy-2 sticky top-0 z-10">
                            <tr>
                              <th>Agent Name &amp; ID</th>
                              <th>Level</th>
                              <th>Rank</th>
                              <th className="text-right">RD Business</th>
                              <th className="text-right">FD Business</th>
                              <th className="text-right">Pension Business</th>
                              <th className="text-right text-gold">Agent Total</th>
                              <th className="text-center">Records</th>
                            </tr>
                          </thead>
                          <tbody>
                            {filteredAgents.map((a) => {
                              const rk = getRank(a.rank || 1)
                              return (
                                <tr key={a.agentId} className={a.isSelf ? 'bg-gold-1/5' : ''}>
                                  <td>
                                    <div className="font-semibold text-ink-1 flex items-center gap-1.5">
                                      <IUsers size={12} className="text-gold shrink-0" />
                                      <span>{a.name}</span>
                                      {a.isSelf && (
                                        <span className="text-[9px] font-bold uppercase px-1.5 py-0.5 rounded bg-gold-1/20 text-gold">
                                          You
                                        </span>
                                      )}
                                    </div>
                                    <div className="text-[10px] font-mono text-ink-2">
                                      Code: {a.sponsorCode || '—'} &middot; ID: {String(a.agentId).slice(0, 8)}...
                                    </div>
                                  </td>
                                  <td>
                                    <span className="text-[10px] font-bold uppercase px-2 py-0.5 rounded bg-navy-2 border border-navy-4 text-ink-2">
                                      {a.isSelf ? 'Self' : `Level ${a.depth}`}
                                    </span>
                                  </td>
                                  <td>
                                    <RankBadge rank={a.rank || 1} size="sm" showName={false} />
                                    <span className="ml-1 text-[10px] text-ink-2">{rk?.code || ''}</span>
                                  </td>
                                  <td className="text-right font-mono text-ink-1">{formatINR(a.rdBusiness)}</td>
                                  <td className="text-right font-mono text-ink-1">{formatINR(a.fdBusiness)}</td>
                                  <td className="text-right font-mono text-ink-1">{formatINR(a.pensionBusiness)}</td>
                                  <td className="text-right font-mono font-bold text-gold">{formatINR(a.totalBusiness)}</td>
                                  <td className="text-center">
                                    <button
                                      type="button"
                                      onClick={() => setInspectedAgent(a)}
                                      className="btn-dark py-1 px-2.5 text-[10px] font-bold text-gold border border-gold-1/30 hover:border-gold rounded"
                                    >
                                      Inspect
                                    </button>
                                  </td>
                                </tr>
                              )
                            })}
                          </tbody>
                          <tfoot className="bg-navy-2 font-bold border-t border-navy-4">
                            <tr>
                              <td colSpan={3} className="text-ink-1 uppercase text-[11px]">
                                Subtotal ({filteredAgents.length} Agents)
                              </td>
                              <td className="text-right font-mono text-ink-1">{formatINR(filteredTotals.rd)}</td>
                              <td className="text-right font-mono text-ink-1">{formatINR(filteredTotals.fd)}</td>
                              <td className="text-right font-mono text-ink-1">{formatINR(filteredTotals.pension)}</td>
                              <td className="text-right font-mono text-emerald-400">{formatINR(filteredTotals.total)}</td>
                              <td />
                            </tr>
                          </tfoot>
                        </table>
                      </div>

                      {/* Mobile Cards */}
                      <div className="md:hidden space-y-2.5">
                        {filteredAgents.map((a) => (
                          <div
                            key={a.agentId}
                            className={`p-3 rounded-card border space-y-2 text-xs ${
                              a.isSelf ? 'bg-gold-1/5 border-gold-1/30' : 'bg-navy-2/60 border-navy-4'
                            }`}
                          >
                            <div className="flex items-start justify-between gap-2">
                              <div className="min-w-0">
                                <div className="flex flex-wrap items-center gap-1.5">
                                  <span className="font-semibold text-ink-1">{a.name}</span>
                                  {a.isSelf ? (
                                    <span className="text-[9px] font-bold uppercase px-1.5 py-0.5 rounded bg-gold-1/20 text-gold">
                                      Self
                                    </span>
                                  ) : (
                                    <span className="text-[9px] font-bold uppercase px-1.5 py-0.5 rounded bg-navy-3 text-ink-2 border border-navy-4">
                                      L{a.depth}
                                    </span>
                                  )}
                                </div>
                                <p className="text-[10px] font-mono text-ink-2 truncate">
                                  {a.sponsorCode || '—'} &middot; {String(a.agentId).slice(0, 8)}...
                                </p>
                              </div>
                              <div className="text-right shrink-0">
                                <span className="font-mono font-extrabold text-sm text-gold block">
                                  {formatINR(a.totalBusiness)}
                                </span>
                                <span className="text-[10px] text-ink-2">Agent Total</span>
                              </div>
                            </div>

                            <div className="grid grid-cols-3 gap-1.5 pt-1.5 border-t border-navy-4/60 text-[11px]">
                              <div>
                                <span className="text-ink-2 block text-[9px] uppercase">RD</span>
                                <span className="font-mono font-semibold text-ink-1">{formatINR(a.rdBusiness)}</span>
                              </div>
                              <div>
                                <span className="text-ink-2 block text-[9px] uppercase">FD</span>
                                <span className="font-mono font-semibold text-ink-1">{formatINR(a.fdBusiness)}</span>
                              </div>
                              <div>
                                <span className="text-ink-2 block text-[9px] uppercase">Pension</span>
                                <span className="font-mono font-semibold text-ink-1">{formatINR(a.pensionBusiness)}</span>
                              </div>
                            </div>

                            <div className="pt-1">
                              <button
                                type="button"
                                onClick={() => setInspectedAgent(a)}
                                className="btn-dark w-full py-1.5 text-[11px] font-bold text-gold border border-gold-1/30 rounded"
                              >
                                Inspect Agent Records &rarr;
                              </button>
                            </div>
                          </div>
                        ))}
                      </div>
                    </>
                  )}
                </div>

                {/* Team Reconciliation Footer */}
                <div className="pt-3 mt-3 border-t border-navy-4 flex flex-wrap items-center justify-between gap-2 text-[11px] sm:text-xs shrink-0">
                  <div className="text-ink-2">
                    Team Total Reconciliation: <strong className="font-mono text-ink-1">{formatINR(teamData?.teamRdBusiness || 0)}</strong> (RD) +{' '}
                    <strong className="font-mono text-ink-1">{formatINR(teamData?.teamFdBusiness || 0)}</strong> (FD) +{' '}
                    <strong className="font-mono text-ink-1">{formatINR(teamData?.teamPensionBusiness || 0)}</strong> (Pension) ={' '}
                    <strong className="font-mono text-emerald-400">{formatINR(teamData?.combinedTeamBusiness || 0)}</strong>
                  </div>
                  <div className="text-ink-2">
                    Listed Agents Total: <strong className="font-mono text-ink-1">{formatINR(filteredTotals.total)}</strong>
                  </div>
                </div>
              </>
            ) : (
              /* View B: Individual Agent Drilldown Records */
              <>
                <div className="grid grid-cols-2 lg:grid-cols-4 gap-2.5 sm:gap-3 py-3 shrink-0">
                  <div className="p-3 rounded-card bg-navy-2/70 border border-gold-1/30 min-w-0">
                    <span className="text-[10px] uppercase font-bold tracking-wider text-gold block">Agent Total</span>
                    <span className="text-base font-bold font-serif text-gold block mt-0.5 truncate">
                      {formatINR(agentDetail?.totalBusiness ?? inspectedAgent.totalBusiness ?? 0)}
                    </span>
                  </div>
                  <div className="p-3 rounded-card bg-navy-2/70 border border-navy-4 min-w-0">
                    <span className="text-[10px] uppercase font-bold tracking-wider text-ink-2 block">RD Business</span>
                    <span className="text-base font-bold font-serif text-ink-1 block mt-0.5 truncate">
                      {formatINR(agentDetail?.rdBusiness ?? inspectedAgent.rdBusiness ?? 0)}
                    </span>
                  </div>
                  <div className="p-3 rounded-card bg-navy-2/70 border border-navy-4 min-w-0">
                    <span className="text-[10px] uppercase font-bold tracking-wider text-ink-2 block">FD Business</span>
                    <span className="text-base font-bold font-serif text-ink-1 block mt-0.5 truncate">
                      {formatINR(agentDetail?.fdBusiness ?? inspectedAgent.fdBusiness ?? 0)}
                    </span>
                  </div>
                  <div className="p-3 rounded-card bg-navy-2/70 border border-navy-4 min-w-0">
                    <span className="text-[10px] uppercase font-bold tracking-wider text-ink-2 block">Pension Business</span>
                    <span className="text-base font-bold font-serif text-ink-1 block mt-0.5 truncate">
                      {formatINR(agentDetail?.pensionBusiness ?? inspectedAgent.pensionBusiness ?? 0)}
                    </span>
                  </div>
                </div>

                <div className="flex-1 overflow-y-auto min-h-0 pr-0.5">
                  {agentLoading ? (
                    <div className="py-10 text-center text-xs text-ink-2">Loading agent business records...</div>
                  ) : agentError ? (
                    <div className="p-4 rounded-card bg-bad/10 border border-bad/30 text-xs text-bad">{agentError}</div>
                  ) : (
                    <EventBreakdownRecords
                      items={agentDetail?.items || []}
                      emptyMessage={`No credited business records for ${inspectedAgent.name} in ${periodLabel}.`}
                    />
                  )}
                </div>

                <div className="pt-3 mt-3 border-t border-navy-4 flex flex-wrap items-center justify-between gap-2 text-[11px] sm:text-xs shrink-0">
                  <span className="text-ink-2">
                    Reconciles to agent contribution: <strong className="font-mono text-gold">{formatINR(agentDetail?.totalBusiness ?? inspectedAgent.totalBusiness ?? 0)}</strong>
                  </span>
                  <span className="text-ink-2">
                    Records shown: <strong>{agentDetail?.items?.length || 0}</strong>
                  </span>
                </div>
              </>
            )}
          </motion.div>
        </motion.div>
      )}
    </AnimatePresence>
  )
}
