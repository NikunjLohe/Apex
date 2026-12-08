import { productLongLabel, productShortLabel } from '../../data/products'
import { useEffect, useMemo, useState } from 'react'
import toast from 'react-hot-toast'
import { useAuth } from '../../contexts/AuthContext'
import { cmdAPI } from '../../lib/supabase'
import {
  CMD_ANNUAL_SLABS,
  getCurrentIstFinancialYear,
  getFinancialYearBounds,
  getCmdStatusMessage,
  isClosedCmdFinancialYear,
  isFutureCmdFinancialYear,
} from '../../lib/cmd'
import { formatINR, formatCompactINR, fmtDate } from '../../utils/format'
import EmptyState from '../../components/ui/EmptyState'
import RankBadge from '../../components/ui/RankBadge'
import { SkeletonStats, SkeletonTable } from '../../components/ui/LoadingSkeleton'
import {
  ITrophy,
  ICalendar,
  IClock,
  IShield,
  IAlert,
  ISearch,
  IDoc,
} from '../../components/ui/icons'

const MONTH_NAMES = [
  'January', 'February', 'March', 'April', 'May', 'June',
  'July', 'August', 'September', 'October', 'November', 'December',
]

function CmdStatusBadge({ status }) {
  const styles = {
    achieved: 'bg-ok/15 text-ok border-ok/30',
    in_progress: 'bg-gold-1/15 text-gold-tan border-gold-1/30',
    not_achieved: 'bg-red-50 text-red-700 border-red-200',
    not_applicable: 'bg-navy-2 text-ink-2 border-navy-4',
  }
  const labels = {
    achieved: 'Achieved',
    in_progress: 'In Progress',
    not_achieved: 'Not Achieved',
    not_applicable: 'Not Applicable',
  }
  const key = status || 'in_progress'
  return (
    <span className={`inline-flex items-center px-2.5 py-0.5 rounded-full text-[11px] font-bold uppercase tracking-wide border ${styles[key] || styles.in_progress}`}>
      {labels[key] || key}
    </span>
  )
}

function PayoutStatusPill({ status }) {
  const styles = {
    paid: 'bg-emerald-500/15 text-emerald-400 border-emerald-500/30',
    approved: 'bg-sky-500/15 text-sky-400 border-sky-500/30',
    eligible: 'bg-gold-1/15 text-gold border-gold-1/30',
    pending: 'bg-navy-2 text-ink-2 border-navy-4',
    not_eligible: 'bg-navy-2 text-ink-3 border-navy-4',
  }
  const labels = {
    paid: 'Reward Paid',
    approved: 'Approved',
    eligible: 'Eligible for Payout',
    pending: 'Pending Target',
    not_eligible: 'Not Eligible',
  }
  const key = status || 'pending'
  return (
    <span className={`inline-flex items-center px-2 py-0.5 rounded text-[10px] font-bold uppercase border ${styles[key] || styles.pending}`}>
      {labels[key] || key}
    </span>
  )
}

function PlanTypeBadge({ type }) {
  if (type === 'RD') {
    return <span className="px-2 py-0.5 rounded text-[10px] font-bold uppercase bg-amber-500/15 text-amber-300 border border-amber-500/30">RD</span>
  }
  if (type === 'PENS') {
    return <span className="px-2 py-0.5 rounded text-[10px] font-bold uppercase bg-purple-500/15 text-purple-300 border border-purple-500/30">Pension</span>
  }
  return <span className="px-2 py-0.5 rounded text-[10px] font-bold uppercase bg-cyan-500/15 text-cyan-300 border border-cyan-500/30">FD</span>
}

function WeightBadge({ pct, years }) {
  const cls =
    Number(pct) >= 100
      ? 'bg-emerald-500/15 text-emerald-400 border-emerald-500/30'
      : Number(pct) >= 50
        ? 'bg-sky-500/15 text-sky-400 border-sky-500/30'
        : 'bg-amber-500/15 text-amber-400 border-amber-500/30'
  return (
    <span
      title={`${years}Y policy tenure receives ${pct}% CMD business credit weight`}
      className={`inline-flex items-center px-2 py-0.5 rounded text-[10px] font-mono font-bold border ${cls}`}
    >
      {years}Y · {Number(pct)}%
    </span>
  )
}

export default function CmdAwards() {
  const { profile } = useAuth()
  const istFy = useMemo(() => getCurrentIstFinancialYear(), [])
  const [selectedFy, setSelectedFy] = useState(istFy.fyStartYear)
  const [activeTab, setActiveTab] = useState('monthly') // 'monthly' | 'ledger' | 'history' | 'slabs'
  const [ledgerTypeFilter, setLedgerTypeFilter] = useState('ALL')
  const [ledgerMonthFilter, setLedgerMonthFilter] = useState('ALL')
  const [ledgerSearch, setLedgerSearch] = useState('')
  const [loading, setLoading] = useState(true)
  const [data, setData] = useState({
    backendReady: true,
    fyStartYear: istFy.fyStartYear,
    isClosedFy: false,
    isFutureFy: false,
    periodLocked: false,
    currentRecord: null,
    contributions: [],
    history: [],
  })

  const fyBounds = useMemo(() => getFinancialYearBounds(selectedFy), [selectedFy])
  const selectedClosed = useMemo(() => isClosedCmdFinancialYear(selectedFy), [selectedFy])
  const selectedFuture = useMemo(() => isFutureCmdFinancialYear(selectedFy), [selectedFy])

  useEffect(() => {
    if (!profile?.id) return
    let active = true
    setLoading(true)
    setLedgerMonthFilter('ALL')

    const shouldAutoSync = !isClosedCmdFinancialYear(selectedFy) && !isFutureCmdFinancialYear(selectedFy)

    cmdAPI
      .getAgentCmdDashboardData({
        agentProfile: profile,
        fyStartYear: selectedFy,
        autoSync: shouldAutoSync,
      })
      .then((res) => {
        if (!active) return
        setData(res)
      })
      .catch((err) => {
        console.error('[CmdAwards] Load error:', err)
        toast.error(err.message || 'Could not load Annual CMD Awards data.')
      })
      .finally(() => {
        if (active) setLoading(false)
      })

    return () => {
      active = false
    }
  }, [profile, selectedFy])

  const fyOptions = useMemo(() => {
    const set = new Set([istFy.fyStartYear - 1, istFy.fyStartYear, istFy.fyStartYear + 1])
    ;(data.history || []).forEach((h) => {
      if (h.fyStartYear) set.add(Number(h.fyStartYear))
    })
    return Array.from(set).sort((a, b) => b - a)
  }, [data.history, istFy.fyStartYear])

  const rec = data.currentRecord
  const contributions = useMemo(() => data.contributions || [], [data.contributions])
  const monthlyBreakdown = useMemo(() => rec?.monthlyBreakdown || [], [rec])
  const history = useMemo(() => data.history || [], [data.history])

  const filteredContributions = useMemo(() => {
    return contributions.filter((c) => {
      if (ledgerTypeFilter !== 'ALL' && c.planType !== ledgerTypeFilter) return false
      if (ledgerMonthFilter !== 'ALL' && `${c.year}-${c.month}` !== ledgerMonthFilter) return false
      if (ledgerSearch.trim()) {
        const q = ledgerSearch.trim().toLowerCase()
        const hay = `${c.policyNumber} ${c.customerName} ${c.planCode} ${productLongLabel(c)} ${c.planType} installment #${c.installmentNumber}`.toLowerCase()
        if (!hay.includes(q)) return false
      }
      return true
    })
  }, [contributions, ledgerTypeFilter, ledgerMonthFilter, ledgerSearch])

  const filteredTotals = useMemo(() => {
    const round2 = (n) => Math.round((Number(n) || 0) * 100) / 100
    return {
      raw: round2(filteredContributions.reduce((s, c) => s + Number(c.rawBusinessAmount || 0), 0)),
      eligible: round2(filteredContributions.reduce((s, c) => s + Number(c.cmdEligibleAmount || 0), 0)),
    }
  }, [filteredContributions])

  const monthlyTotals = useMemo(() => {
    const round2 = (n) => Math.round((Number(n) || 0) * 100) / 100
    return {
      raw: round2(monthlyBreakdown.reduce((s, m) => s + Number(m.rawTotal || 0), 0)),
      rd: round2(monthlyBreakdown.reduce((s, m) => s + Number(m.rdCmd || 0), 0)),
      fd: round2(monthlyBreakdown.reduce((s, m) => s + Number(m.fdCmd || 0), 0)),
      pension: round2(monthlyBreakdown.reduce((s, m) => s + Number(m.pensionCmd || 0), 0)),
      total: round2(monthlyBreakdown.reduce((s, m) => s + Number(m.totalCmd || 0), 0)),
      rdInst: monthlyBreakdown.reduce((s, m) => s + Number(m.rdInstallmentsCount || 0), 0),
    }
  }, [monthlyBreakdown])

  const progressPct = Math.min(100, Math.max(0, Number(rec?.achievementPct || 0)))
  const currentRank = Number(profile?.rank || 1)
  const snapshotRank = Number(rec?.rankSnapshot || currentRank)
  const rankChangedMidYear = Boolean(rec && snapshotRank !== currentRank)

  const ranks1To10 = useMemo(() => Object.values(CMD_ANNUAL_SLABS).filter((s) => s.rank <= 10), [])
  const ranks11To18 = useMemo(() => Object.values(CMD_ANNUAL_SLABS).filter((s) => s.rank > 10), [])

  if (loading) {
    return (
      <div className="mx-auto max-w-6xl space-y-6">
        <div className="card h-28 animate-pulse bg-navy-2" />
        <SkeletonStats count={5} />
        <SkeletonTable rows={6} cols={6} />
      </div>
    )
  }

  return (
    <div className="mx-auto max-w-6xl space-y-6">
      {/* ── Header & Financial Year Selector ─────────────────────────────── */}
      <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-4 border-b border-navy-4/50 pb-4">
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-2">
            <h1 className="font-serif text-xl sm:text-2xl font-extrabold text-ink-1 tracking-tight flex items-center gap-2">
              <ITrophy size={22} className="text-gold shrink-0" /> CMD Annual Awards
            </h1>
            <span
              data-testid="cmd-fy-badge"
              className="px-2.5 py-0.5 rounded-full text-[11px] font-bold uppercase tracking-wider bg-gold-1/15 text-gold border border-gold-1/30"
            >
              {fyBounds.fyDisplayLabel}
            </span>
            {data.periodLocked || selectedClosed ? (
              <span className="px-2 py-0.5 rounded-full text-[10px] font-bold uppercase bg-navy-2 text-ink-2 border border-navy-4">
                Closed · Read-Only
              </span>
            ) : selectedFuture ? (
              <span className="px-2 py-0.5 rounded-full text-[10px] font-bold uppercase bg-amber-500/15 text-amber-400 border border-amber-500/30">
                Upcoming FY
              </span>
            ) : (
              <span className="px-2 py-0.5 rounded-full text-[10px] font-bold uppercase bg-emerald-500/15 text-emerald-400 border border-emerald-500/30">
                Active FY
              </span>
            )}
          </div>
          <p className="text-xs text-ink-2 mt-1" data-testid="cmd-fy-dates">
            Indian Financial Year: <strong>1 April {fyBounds.fyStartYear}</strong> to{' '}
            <strong>31 March {fyBounds.fyEndYear}</strong> (IST) &middot; Annual CMD business resets to ₹0 every 1 April.
          </p>
        </div>

        <div className="flex items-center gap-2 w-full sm:w-auto">
          <div className="hidden sm:flex items-center gap-1.5 text-xs text-ink-2">
            <ICalendar size={14} className="text-gold-tan" />
            <span>Financial Year:</span>
          </div>
          <select
            aria-label="CMD Financial Year"
            value={selectedFy}
            onChange={(e) => setSelectedFy(Number(e.target.value))}
            className="field py-1.5 text-xs font-semibold flex-1 sm:flex-initial sm:w-44"
          >
            {fyOptions.map((fy) => {
              const b = getFinancialYearBounds(fy)
              const tag = fy === istFy.fyStartYear ? ' (Current)' : fy < istFy.fyStartYear ? ' (Closed)' : ' (Upcoming)'
              return (
                <option key={fy} value={fy}>
                  {b.fyDisplayLabel}{tag}
                </option>
              )
            })}
          </select>
        </div>
      </div>

      {/* Backend migration status banner if migration not applied yet */}
      {!data.backendReady && (
        <div className="p-3.5 rounded-card bg-amber-500/10 border border-amber-500/30 text-xs text-amber-300 flex items-start gap-2.5">
          <IAlert size={16} className="shrink-0 mt-0.5" />
          <div>
            <strong>Preview Mode:</strong> Displaying live client calculation mirror. Apply SQL migration{' '}
            <code className="font-mono">20261202_cmd_annual_awards.sql</code> in Supabase to enable persisted snapshots and FY locking.
          </div>
        </div>
      )}

      {/* ── Primary Annual Progress & Award Summary Card ─────────────────── */}
      <div className="card p-4 sm:p-6 bg-navy-3 border border-gold-1/30 space-y-4">
        <div className="flex flex-col md:flex-row md:items-center justify-between gap-3">
          <div className="space-y-1">
            <div className="flex flex-wrap items-center gap-2">
              <RankBadge rank={snapshotRank} size="md" showName />
              <CmdStatusBadge status={rec?.status || 'in_progress'} />
              <PayoutStatusPill status={rec?.awardPayoutStatus || 'pending'} />
            </div>
            <p className="text-xs text-ink-2 pt-0.5">
              {getCmdStatusMessage({
                status: rec?.status,
                remainingAmount: rec?.remainingAmount,
                cmdReward: rec?.cmdReward,
                cmdTarget: rec?.cmdTarget,
                fyDisplayLabel: fyBounds.fyDisplayLabel,
              })}
            </p>
            {rankChangedMidYear && (
              <p className="text-[11px] text-amber-300">
                Note: Your FY {fyBounds.fyStartYear}–{String(fyBounds.fyEndYear).slice(-2)} CMD target &amp; reward remain locked to your snapshotted rank (Rank {snapshotRank} · {rec?.rankCodeSnapshot}) to protect historical award integrity.
              </p>
            )}
          </div>

          <div className="text-left md:text-right shrink-0">
            <span className="text-[10px] uppercase tracking-wider font-bold text-ink-2 block">
              Annual Cash Reward
            </span>
            <span className="font-serif text-2xl sm:text-3xl font-extrabold text-gold block leading-tight" data-testid="cmd-cash-reward">
              {formatINR(rec?.cmdReward || 0)}
            </span>
            <span className="text-[11px] text-ink-2">
              Earned: <strong className={rec?.rewardEarned > 0 ? 'text-ok' : 'text-ink-1'}>{formatINR(rec?.rewardEarned || 0)}</strong>
            </span>
          </div>
        </div>

        {/* Progress Bar */}
        <div className="space-y-1.5">
          <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
            <span className="text-ink-2">
              Eligible Annual Business:{' '}
              <strong className="font-mono text-ink-1" data-testid="cmd-eligible-business">
                {formatINR(rec?.totalCmdBusiness || 0)}
              </strong>
              {' '}of{' '}
              <strong className="font-mono text-gold" data-testid="cmd-annual-target">
                {formatINR(rec?.cmdTarget || 0)}
              </strong>
            </span>
            <span className="font-mono font-bold text-gold" data-testid="cmd-achievement-pct">
              {Number(rec?.achievementPct || 0).toFixed(2)}%
            </span>
          </div>
          <div className="h-3 w-full rounded-full bg-navy-2 border border-navy-4 overflow-hidden">
            <div
              className={`h-full rounded-full transition-all duration-500 ${rec?.isQualified ? 'bg-ok' : 'bg-gold'}`}
              style={{ width: `${progressPct}%` }}
            />
          </div>
          <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] text-ink-2">
            <span>
              Remaining to Qualify:{' '}
              <strong className="font-mono text-ink-1" data-testid="cmd-remaining">
                {formatINR(rec?.remainingAmount || 0)}
              </strong>
            </span>
            <span>
              Raw Collected ({fyBounds.fyDisplayLabel}):{' '}
              <strong className="font-mono text-ink-1">{formatINR(rec?.rawBusinessTotal || 0)}</strong>
              {' '}· {rec?.contributionsCount || 0} qualifying entries ({rec?.rdInstallmentsCount || 0} RD installments)
            </span>
          </div>
        </div>
      </div>

      {/* ── Product-Wise Business Breakdown KPIs (RD / FD / Pension) ─────── */}
      <div className="grid grid-cols-1 sm:grid-cols-3 gap-3.5">
        <div className="card p-4 bg-navy-3 border border-navy-4 border-t-4 border-t-amber-500 space-y-1">
          <div className="flex items-center justify-between">
            <span className="text-[10px] uppercase font-bold tracking-wider text-ink-2">RD CMD Eligible Business</span>
            <PlanTypeBadge type="RD" />
          </div>
          <p className="text-xl font-bold font-serif text-ink-1" data-testid="cmd-rd-business">
            {formatINR(rec?.rdCmdBusiness || 0)}
          </p>
          <p className="text-[11px] text-ink-2">
            Raw Paid: <span className="font-mono text-ink-1">{formatINR(rec?.rdRawBusiness || 0)}</span> &middot;{' '}
            {rec?.rdInstallmentsCount || 0} paid {rec?.rdInstallmentsCount === 1 ? 'installment' : 'installments'} in FY
          </p>
        </div>

        <div className="card p-4 bg-navy-3 border border-navy-4 border-t-4 border-t-cyan-500 space-y-1">
          <div className="flex items-center justify-between">
            <span className="text-[10px] uppercase font-bold tracking-wider text-ink-2">FD CMD Eligible Business</span>
            <PlanTypeBadge type="FD" />
          </div>
          <p className="text-xl font-bold font-serif text-ink-1" data-testid="cmd-fd-business">
            {formatINR(rec?.fdCmdBusiness || 0)}
          </p>
          <p className="text-[11px] text-ink-2">
            Raw Paid: <span className="font-mono text-ink-1">{formatINR(rec?.fdRawBusiness || 0)}</span> &middot; Tenure weighted
          </p>
        </div>

        <div className="card p-4 bg-navy-3 border border-navy-4 border-t-4 border-t-purple-500 space-y-1">
          <div className="flex items-center justify-between">
            <span className="text-[10px] uppercase font-bold tracking-wider text-ink-2">Pension CMD Eligible Business</span>
            <PlanTypeBadge type="PENS" />
          </div>
          <p className="text-xl font-bold font-serif text-ink-1" data-testid="cmd-pension-business">
            {formatINR(rec?.pensionCmdBusiness || 0)}
          </p>
          <p className="text-[11px] text-ink-2">
            Raw Paid: <span className="font-mono text-ink-1">{formatINR(rec?.pensionRawBusiness || 0)}</span> &middot; Tenure weighted
          </p>
        </div>
      </div>

      {/* ── Policy Tenure Weighting & April Reset Explainer ──────────────── */}
      <div className="card p-4 bg-navy-2/50 border border-navy-4 space-y-2 text-xs">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <span className="font-bold uppercase tracking-wider text-[11px] text-gold-tan flex items-center gap-1.5">
            <IShield size={14} className="text-gold" /> CMD Tenure Weighting &amp; Financial Year Rules
          </span>
          <div className="flex flex-wrap items-center gap-1.5">
            <span className="px-2 py-0.5 rounded font-mono text-[10px] font-bold bg-amber-500/15 text-amber-400 border border-amber-500/30">
              1 Year = 25%
            </span>
            <span className="px-2 py-0.5 rounded font-mono text-[10px] font-bold bg-sky-500/15 text-sky-400 border border-sky-500/30">
              2 Years = 50%
            </span>
            <span className="px-2 py-0.5 rounded font-mono text-[10px] font-bold bg-emerald-500/15 text-emerald-400 border border-emerald-500/30">
              3 Years &amp; Above = 100%
            </span>
          </div>
        </div>
        <p className="text-ink-2 leading-relaxed">
          Weighting is based strictly on <strong className="text-ink-1">policy tenure</strong> (not agent rank).
          For <strong className="text-ink-1">RD policies</strong>, only actual eligible completed monthly installments paid between{' '}
          <strong className="text-ink-1">1 April</strong> and <strong className="text-ink-1">31 March (IST)</strong> are counted month by month (never full principal upfront); on{' '}
          <strong className="text-ink-1">1 April</strong>, every RD starts from ₹0 for the new financial year.{' '}
          <strong className="text-ink-1">FD &amp; Pension</strong> count once per policy on their qualifying deposit date, weighted by policy tenure.
        </p>
      </div>

      {/* ── Navigation Tabs ──────────────────────────────────────────────── */}
      <div className="flex gap-2 border-b border-navy-4 overflow-x-auto whitespace-nowrap scrollbar-none">
        {[
          { id: 'monthly', label: `Month-Wise Breakdown (${fyBounds.fyDisplayLabel})`, Icon: ICalendar },
          { id: 'ledger', label: `RD Installments & Deposits (${contributions.length})`, Icon: IDoc },
          { id: 'history', label: `Historical Financial Years (${history.length})`, Icon: IClock },
          { id: 'slabs', label: 'CMD Annual Award Slabs', Icon: ITrophy },
        ].map(({ id, label, Icon }) => (
          <button
            key={id}
            type="button"
            onClick={() => setActiveTab(id)}
            className={`shrink-0 pb-2.5 px-3 sm:px-4 text-xs font-bold uppercase tracking-wider border-b-2 transition-all flex items-center gap-1.5 ${
              activeTab === id
                ? 'border-gold text-gold-1'
                : 'border-transparent text-ink-2 hover:text-ink-1'
            }`}
          >
            <Icon size={14} /> {label}
          </button>
        ))}
      </div>

      {/* ── TAB 1: MONTH-WISE BREAKDOWN (APRIL – MARCH) ──────────────────── */}
      {activeTab === 'monthly' && (
        <div className="card overflow-hidden bg-navy-3 border border-navy-4">
          <div className="p-4 border-b border-navy-4 flex flex-wrap items-center justify-between gap-2">
            <div>
              <h2 className="font-serif text-sm sm:text-base font-bold text-ink-1">
                Month-Wise CMD Business Breakdown (April {fyBounds.fyStartYear} – March {fyBounds.fyEndYear})
              </h2>
              <p className="text-[11px] text-ink-2">
                Click any active month to inspect the exact RD installments and FD/Pension deposits counted in that month.
              </p>
            </div>
            <span className="text-xs font-mono font-bold text-gold">
              Annual Total: {formatINR(monthlyTotals.total)}
            </span>
          </div>

          {/* Mobile cards */}
          <div className="divide-y divide-navy-4 md:hidden">
            {monthlyBreakdown.map((m) => (
              <button
                key={`mob-m-${m.year}-${m.month}`}
                type="button"
                onClick={() => {
                  if (m.entriesCount > 0) {
                    setLedgerMonthFilter(`${m.year}-${m.month}`)
                    setActiveTab('ledger')
                  }
                }}
                className="w-full text-left p-3.5 space-y-1.5 hover:bg-navy-2/40 transition-colors"
              >
                <div className="flex items-center justify-between text-xs">
                  <span className="font-bold text-ink-1">{m.label || `${MONTH_NAMES[m.month - 1]} ${m.year}`}</span>
                  <span className="font-mono font-bold text-gold">{formatINR(m.totalCmd)}</span>
                </div>
                <div className="flex flex-wrap justify-between gap-1 text-[11px] text-ink-2 font-mono">
                  <span>RD {formatINR(m.rdCmd)} ({m.rdInstallmentsCount} inst)</span>
                  <span>FD {formatINR(m.fdCmd)} · PENS {formatINR(m.pensionCmd)}</span>
                </div>
              </button>
            ))}
          </div>

          {/* Desktop table */}
          <div className="hidden md:block table-wrap overflow-x-auto">
            <table className="tbl text-xs">
              <thead>
                <tr>
                  <th>Financial Year Month</th>
                  <th className="text-right">Raw Paid (₹)</th>
                  <th className="text-right">RD Weighted (₹)</th>
                  <th className="text-center">RD Inst.</th>
                  <th className="text-right">FD Weighted (₹)</th>
                  <th className="text-right">Pension Weighted (₹)</th>
                  <th className="text-right text-gold">CMD Eligible (₹)</th>
                  <th className="text-center">Inspect</th>
                </tr>
              </thead>
              <tbody>
                {monthlyBreakdown.map((m) => (
                  <tr key={`${m.year}-${m.month}`} className={m.entriesCount > 0 ? 'hover:bg-navy-2/60' : 'opacity-70'}>
                    <td className="font-semibold text-ink-1">
                      {MONTH_NAMES[m.month - 1] || m.month} {m.year}
                    </td>
                    <td className="text-right font-mono text-ink-2">{formatINR(m.rawTotal)}</td>
                    <td className="text-right font-mono text-ink-1">{formatINR(m.rdCmd)}</td>
                    <td className="text-center font-mono text-ink-2">{m.rdInstallmentsCount}</td>
                    <td className="text-right font-mono text-ink-1">{formatINR(m.fdCmd)}</td>
                    <td className="text-right font-mono text-ink-1">{formatINR(m.pensionCmd)}</td>
                    <td className="text-right font-mono font-bold text-gold">{formatINR(m.totalCmd)}</td>
                    <td className="text-center">
                      {m.entriesCount > 0 ? (
                        <button
                          type="button"
                          onClick={() => {
                            setLedgerMonthFilter(`${m.year}-${m.month}`)
                            setActiveTab('ledger')
                          }}
                          className="text-[11px] font-bold text-gold hover:underline"
                        >
                          {m.entriesCount} {m.entriesCount === 1 ? 'entry' : 'entries'} &rarr;
                        </button>
                      ) : (
                        <span className="text-[11px] text-ink-3">—</span>
                      )}
                    </td>
                  </tr>
                ))}
                <tr className="bg-navy-2/70 font-bold border-t-2 border-navy-4">
                  <td className="text-gold uppercase">Annual Total ({fyBounds.fyDisplayLabel})</td>
                  <td className="text-right font-mono text-ink-1">{formatINR(monthlyTotals.raw)}</td>
                  <td className="text-right font-mono text-ink-1">{formatINR(monthlyTotals.rd)}</td>
                  <td className="text-center font-mono text-ink-1">{monthlyTotals.rdInst}</td>
                  <td className="text-right font-mono text-ink-1">{formatINR(monthlyTotals.fd)}</td>
                  <td className="text-right font-mono text-ink-1">{formatINR(monthlyTotals.pension)}</td>
                  <td className="text-right font-mono text-gold">{formatINR(monthlyTotals.total)}</td>
                  <td className="text-center font-mono text-ink-2">{contributions.length}</td>
                </tr>
              </tbody>
            </table>
          </div>
        </div>
      )}

      {/* ── TAB 2: RD INSTALLMENT & DEPOSIT VERIFICATION LEDGER ─────────── */}
      {activeTab === 'ledger' && (
        <div className="space-y-4">
          <div className="card p-4 bg-navy-3 border border-navy-4 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
            <div className="flex flex-wrap items-center gap-2">
              {['ALL', 'RD', 'FD', 'PENS'].map((cat) => (
                <button
                  key={cat}
                  type="button"
                  onClick={() => setLedgerTypeFilter(cat)}
                  className={`px-2.5 py-1 rounded text-[10px] font-bold uppercase border transition-colors ${
                    ledgerTypeFilter === cat
                      ? 'bg-gold-1/20 text-gold border-gold'
                      : 'bg-navy-2 text-ink-2 border-navy-4 hover:text-ink-1'
                  }`}
                >
                  {cat === 'PENS' ? 'Pension' : cat}
                </button>
              ))}

              <select
                aria-label="Filter by Month"
                value={ledgerMonthFilter}
                onChange={(e) => setLedgerMonthFilter(e.target.value)}
                className="field text-xs py-1 px-2.5 w-auto"
              >
                <option value="ALL">All Months (Apr – Mar)</option>
                {monthlyBreakdown.map((m) => (
                  <option key={`${m.year}-${m.month}`} value={`${m.year}-${m.month}`}>
                    {MONTH_NAMES[m.month - 1]} {m.year} ({m.entriesCount})
                  </option>
                ))}
              </select>
            </div>

            <div className="relative w-full sm:w-64">
              <ISearch size={14} className="pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 text-ink-2" />
              <input
                type="text"
                value={ledgerSearch}
                onChange={(e) => setLedgerSearch(e.target.value)}
                placeholder="Search policy #, client, plan..."
                className="field w-full pl-8 py-1.5 text-xs"
              />
            </div>
          </div>

          {filteredContributions.length === 0 ? (
            <EmptyState
              icon={<IDoc size={26} />}
              title="No qualifying CMD contributions"
              message={`No eligible RD installments or FD/Pension deposits matched your filters in ${fyBounds.fyDisplayLabel}.`}
            />
          ) : (
            <div className="card overflow-hidden bg-navy-3 border border-navy-4">
              {/* Mobile cards */}
              <div className="divide-y divide-navy-4 md:hidden">
                {filteredContributions.map((c) => (
                  <div key={`mob-c-${c.id}`} className="p-3.5 space-y-2 text-xs">
                    <div className="flex items-start justify-between gap-2">
                      <div className="min-w-0">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <span className="font-mono font-bold text-gold">{c.policyNumber}</span>
                          <PlanTypeBadge type={c.planType} />
                          <WeightBadge pct={c.weightPercentage} years={c.durationYears} />
                        </div>
                        <p className="text-ink-1 font-medium truncate mt-0.5">{c.customerName}</p>
                      </div>
                      <div className="text-right shrink-0">
                        <p className="font-mono font-bold text-gold">{formatINR(c.cmdEligibleAmount)}</p>
                        <p className="text-[10px] font-mono text-ink-2">Raw: {formatINR(c.rawBusinessAmount)}</p>
                      </div>
                    </div>
                    <div className="flex flex-wrap items-center justify-between gap-1 pt-1.5 border-t border-navy-4/50 text-[11px] text-ink-2">
                      <span>
                        {productShortLabel(c)} &middot; {c.planType === 'RD' ? `Installment #${c.installmentNumber}` : 'Single Deposit'}
                      </span>
                      <span className="font-mono">{c.businessDate ? fmtDate(c.businessDate) : '—'}</span>
                    </div>
                  </div>
                ))}
              </div>

              {/* Desktop table */}
              <div className="hidden md:block table-wrap overflow-x-auto">
                <table className="tbl text-xs">
                  <thead>
                    <tr>
                      <th>Payment Date (IST)</th>
                      <th>Policy #</th>
                      <th>Customer</th>
                      <th>Category</th>
                      <th>Plan / Tenure</th>
                      <th>Counted Event</th>
                      <th className="text-right">Raw Paid (₹)</th>
                      <th className="text-center">Weight</th>
                      <th className="text-right text-gold">CMD Eligible (₹)</th>
                    </tr>
                  </thead>
                  <tbody>
                    {filteredContributions.map((c) => (
                      <tr key={c.id} className="hover:bg-navy-2/60">
                        <td className="font-mono text-ink-2 whitespace-nowrap">
                          {c.businessDate ? fmtDate(c.businessDate) : '—'}
                        </td>
                        <td className="font-mono font-semibold text-gold">{c.policyNumber}</td>
                        <td className="text-ink-1">{c.customerName}</td>
                        <td><PlanTypeBadge type={c.planType} /></td>
                        <td className="font-mono text-ink-2" title={c.planCode}>{productShortLabel({ ...c, planCode: c.planCode, duration: c.durationYears })}</td>
                        <td className="text-ink-2 whitespace-nowrap">
                          {c.planType === 'RD' ? `Installment #${c.installmentNumber}` : 'Deposit Credited'}
                        </td>
                        <td className="text-right font-mono text-ink-2">{formatINR(c.rawBusinessAmount)}</td>
                        <td className="text-center">
                          <WeightBadge pct={c.weightPercentage} years={c.durationYears} />
                        </td>
                        <td className="text-right font-mono font-bold text-gold">{formatINR(c.cmdEligibleAmount)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>

              <div className="p-3 border-t border-navy-4 bg-navy-2/40 flex flex-wrap items-center justify-between gap-2 text-xs text-ink-2">
                <span>
                  Showing <strong>{filteredContributions.length}</strong> entries in {fyBounds.fyDisplayLabel}
                </span>
                <span>
                  Raw Sum: <strong className="font-mono text-ink-1">{formatINR(filteredTotals.raw)}</strong> &middot;{' '}
                  CMD Eligible Sum: <strong className="font-mono text-gold">{formatINR(filteredTotals.eligible)}</strong>
                </span>
              </div>
            </div>
          )}
        </div>
      )}

      {/* ── TAB 3: HISTORICAL FINANCIAL YEARS ────────────────────────────── */}
      {activeTab === 'history' && (
        <div className="card overflow-hidden bg-navy-3 border border-navy-4">
          <div className="p-4 border-b border-navy-4">
            <h2 className="font-serif text-sm sm:text-base font-bold text-ink-1">
              Historical Financial-Year CMD Award Records
            </h2>
            <p className="text-[11px] text-ink-2">
              Finalized financial years preserve snapshotted rank, target, achieved business, and earned reward in read-only audit mode.
            </p>
          </div>
          {history.length === 0 ? (
            <div className="p-6">
              <EmptyState
                icon={<IClock size={24} />}
                title="No historical CMD records yet"
                message="Your financial-year CMD award records will be archived here automatically."
              />
            </div>
          ) : (
            <div className="table-wrap overflow-x-auto">
              <table className="tbl text-xs">
                <thead>
                  <tr>
                    <th>Financial Year</th>
                    <th>Rank Snapshot</th>
                    <th className="text-right">Eligible Business</th>
                    <th className="text-right">Annual Target</th>
                    <th className="text-right">Achievement</th>
                    <th className="text-right">Cash Reward Earned</th>
                    <th>Award Status</th>
                    <th>Payout</th>
                    <th className="text-center">Action</th>
                  </tr>
                </thead>
                <tbody>
                  {history.map((h) => (
                    <tr key={`${h.fyStartYear}-${h.id || 'h'}`} className={h.fyStartYear === selectedFy ? 'bg-gold-1/5' : 'hover:bg-navy-2/50'}>
                      <td className="font-mono font-bold text-ink-1 whitespace-nowrap">
                        {h.fyDisplayLabel}
                        {h.isLocked && <span className="ml-1.5 text-[10px] text-ink-2 font-normal">(Locked)</span>}
                      </td>
                      <td>
                        <RankBadge rank={h.rankSnapshot} size="sm" showName />
                      </td>
                      <td className="text-right font-mono font-semibold text-ink-1">{formatINR(h.totalCmdBusiness)}</td>
                      <td className="text-right font-mono text-ink-2">{formatINR(h.cmdTarget)}</td>
                      <td className="text-right font-mono font-bold text-gold">{Number(h.achievementPct || 0).toFixed(2)}%</td>
                      <td className="text-right font-mono font-bold text-ok">{formatINR(h.rewardEarned)}</td>
                      <td><CmdStatusBadge status={h.status} /></td>
                      <td><PayoutStatusPill status={h.awardPayoutStatus} /></td>
                      <td className="text-center">
                        <button
                          type="button"
                          onClick={() => {
                            setSelectedFy(h.fyStartYear)
                            setActiveTab('monthly')
                          }}
                          className="text-[11px] font-bold text-gold hover:underline"
                        >
                          View FY &rarr;
                        </button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      )}

      {/* ── TAB 4: OFFICIAL CMD ANNUAL AWARD SLABS (RANKS 1–18) ──────────── */}
      {activeTab === 'slabs' && (
        <div className="space-y-4">
          <div className="card overflow-hidden bg-navy-3 border border-gold-1/30">
            <div className="p-4 border-b border-navy-4">
              <h2 className="font-serif text-sm sm:text-base font-bold text-gold">
                Annual CMD Award Slabs — Ranks 1 to 10 (AO – ED)
              </h2>
              <p className="text-[11px] text-ink-2 mt-0.5">
                Official Indian Financial Year (1 April – 31 March) annual targets and cash rewards.
              </p>
            </div>
            <div className="table-wrap overflow-x-auto">
              <table className="tbl text-xs">
                <thead>
                  <tr>
                    <th>No.</th>
                    <th>Rank</th>
                    <th className="text-right">Annual CMD Target</th>
                    <th className="text-right">Cash Reward</th>
                  </tr>
                </thead>
                <tbody>
                  {ranks1To10.map((s) => (
                    <tr key={s.rank} className={s.rank === snapshotRank ? 'bg-gold-1/10' : ''}>
                      <td className="font-mono text-ink-2">{s.rank}</td>
                      <td>
                        <span className="font-bold text-ink-1">{s.code}</span>
                        <span className="ml-2 text-ink-2">{s.name}</span>
                        {s.rank === snapshotRank && (
                          <span className="ml-2 rounded-full bg-gold-1/20 px-2 py-0.5 text-[10px] font-bold text-gold">
                            YOUR FY RANK
                          </span>
                        )}
                      </td>
                      <td className="text-right font-mono font-semibold text-ink-1">
                        {formatINR(s.cmdTarget)} <span className="text-[10px] text-ink-2">({formatCompactINR(s.cmdTarget)})</span>
                      </td>
                      <td className="text-right font-mono font-bold text-gold">{formatINR(s.cmdReward)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>

          <div className="card overflow-hidden bg-navy-3 border border-navy-4">
            <div className="p-4 border-b border-navy-4">
              <h2 className="font-serif text-sm sm:text-base font-bold text-ink-1">
                Senior Leadership CMD Slabs — Ranks 11 to 18 (Preserved Existing Rules)
              </h2>
            </div>
            <div className="table-wrap overflow-x-auto">
              <table className="tbl text-xs">
                <thead>
                  <tr>
                    <th>No.</th>
                    <th>Rank</th>
                    <th className="text-right">Annual CMD Target</th>
                    <th className="text-right">Cash Reward</th>
                  </tr>
                </thead>
                <tbody>
                  {ranks11To18.map((s) => (
                    <tr key={s.rank} className={s.rank === snapshotRank ? 'bg-gold-1/10' : ''}>
                      <td className="font-mono text-ink-2">{s.rank}</td>
                      <td>
                        <span className="font-bold text-ink-1">{s.code}</span>
                        <span className="ml-2 text-ink-2">{s.name}</span>
                        {s.rank === snapshotRank && (
                          <span className="ml-2 rounded-full bg-gold-1/20 px-2 py-0.5 text-[10px] font-bold text-gold">
                            YOUR FY RANK
                          </span>
                        )}
                      </td>
                      <td className="text-right font-mono text-ink-2">
                        {formatINR(s.cmdTarget)} <span className="text-[10px]">({formatCompactINR(s.cmdTarget)})</span>
                      </td>
                      <td className="text-right font-mono font-semibold text-gold">{formatINR(s.cmdReward)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        </div>
      )}
    </div>
  )
}
