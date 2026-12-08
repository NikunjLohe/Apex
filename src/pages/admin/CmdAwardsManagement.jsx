import { productShortLabel } from '../../data/products'
import { useEffect, useMemo, useState } from 'react'
import * as xlsx from 'xlsx'
import toast from 'react-hot-toast'
import { cmdAPI } from '../../lib/supabase'
import {
  CMD_ANNUAL_SLABS,
  getCurrentIstFinancialYear,
  getFinancialYearBounds,
  isClosedCmdFinancialYear,
  isFutureCmdFinancialYear,
  buildCmdExcelSheetsData,
} from '../../lib/cmd'
import { formatINR, fmtDate } from '../../utils/format'
import EmptyState from '../../components/ui/EmptyState'
import RankBadge from '../../components/ui/RankBadge'
import { SkeletonStats, SkeletonTable } from '../../components/ui/LoadingSkeleton'
import {
  ITrophy,
  ISearch,
  IDownload,
  ICalendar,
  IUsers,
  ICheck,
  IAlert,
  IClock,
  IClose,
  IShield,
} from '../../components/ui/icons'

const MONTH_NAMES = [
  'January', 'February', 'March', 'April', 'May', 'June',
  'July', 'August', 'September', 'October', 'November', 'December',
]

function StatusPill({ status }) {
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
    not_applicable: 'N/A',
  }
  return (
    <span className={`inline-flex items-center px-2 py-0.5 rounded text-[10px] font-bold uppercase border ${styles[status] || styles.in_progress}`}>
      {labels[status] || status}
    </span>
  )
}

function PayoutPill({ status }) {
  const styles = {
    paid: 'bg-emerald-500/15 text-emerald-400 border-emerald-500/30',
    approved: 'bg-sky-500/15 text-sky-400 border-sky-500/30',
    eligible: 'bg-gold-1/15 text-gold border-gold-1/30',
    pending: 'bg-navy-2 text-ink-2 border-navy-4',
    not_eligible: 'bg-navy-2 text-ink-3 border-navy-4',
  }
  const labels = {
    paid: 'Paid',
    approved: 'Approved',
    eligible: 'Eligible',
    pending: 'Pending',
    not_eligible: 'Not Eligible',
  }
  return (
    <span className={`inline-flex items-center px-2 py-0.5 rounded text-[10px] font-bold uppercase border ${styles[status] || styles.pending}`}>
      {labels[status] || status}
    </span>
  )
}

export default function CmdAwardsManagement() {
  const istFy = useMemo(() => getCurrentIstFinancialYear(), [])
  const [selectedFy, setSelectedFy] = useState(istFy.fyStartYear)
  const [rankFilter, setRankFilter] = useState('all')
  const [statusFilter, setStatusFilter] = useState('all')
  const [search, setSearch] = useState('')
  const [loading, setLoading] = useState(true)
  const [syncing, setSyncing] = useState(false)
  const [locking, setLocking] = useState(false)
  const [exporting, setExporting] = useState(false)

  const [cycle, setCycle] = useState({
    backendReady: true,
    fyStartYear: istFy.fyStartYear,
    isClosedFy: false,
    isFutureFy: false,
    periodLocked: false,
    records: [],
    contribByAgent: {},
    profiles: [],
    totalTracked: 0,
    achievedCount: 0,
    notAchievedCount: 0,
    totalCmdBusiness: 0,
    totalRdCmd: 0,
    totalFdCmd: 0,
    totalPensionCmd: 0,
    totalRewardsEarned: 0,
  })

  // Agent inspection drawer/modal
  const [inspectedRecord, setInspectedRecord] = useState(null)
  const [agentHistory, setAgentHistory] = useState([])
  const [historyLoading, setHistoryLoading] = useState(false)
  const [inspectTab, setInspectTab] = useState('monthly') // 'monthly' | 'contribs' | 'history'

  const fyBounds = useMemo(() => getFinancialYearBounds(selectedFy), [selectedFy])
  const selectedClosed = useMemo(() => isClosedCmdFinancialYear(selectedFy), [selectedFy])
  const selectedFuture = useMemo(() => isFutureCmdFinancialYear(selectedFy), [selectedFy])
  const isPeriodLocked = Boolean(cycle.periodLocked || selectedClosed)

  const loadFy = async (autoSync = true) => {
    setLoading(true)
    try {
      const canSync = autoSync && !isClosedCmdFinancialYear(selectedFy) && !isFutureCmdFinancialYear(selectedFy)
      const res = await cmdAPI.listAdminCmdFinancialYear({
        fyStartYear: selectedFy,
        autoSync: canSync,
      })
      setCycle(res)
    } catch (err) {
      console.error('[CmdAwardsManagement] Load error:', err)
      toast.error(err.message || 'Could not load CMD Annual Awards financial year.')
    } finally {
      setLoading(false)
    }
  }

  useEffect(() => {
    loadFy(!selectedClosed && !selectedFuture)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectedFy])

  const handleSync = async () => {
    const session = JSON.parse(sessionStorage.getItem('apex_impersonation') || '{}')
    if (session?.active || session?.is_read_only) {
      toast.error('READ-ONLY: CMD sync is disabled in View As Agent mode.')
      return
    }
    if (isPeriodLocked) {
      toast.error(`${fyBounds.fyDisplayLabel} is closed/locked (read-only).`)
      return
    }
    if (selectedFuture) {
      toast.error(`${fyBounds.fyDisplayLabel} has not started yet.`)
      return
    }
    setSyncing(true)
    const tid = toast.loading(`Synchronizing CMD Annual Awards for ${fyBounds.fyDisplayLabel}...`)
    try {
      const res = await cmdAPI.syncCmdFinancialYear(selectedFy)
      if (res?.locked || res?.futureFy || res?.readOnlySkipped) {
        toast.error('Financial year is locked or not yet open; no historical records modified.', { id: tid })
      } else if (!res?.backendReady) {
        toast.success('Refreshed live preview (apply 20261202_cmd_annual_awards.sql to persist).', { id: tid })
      } else {
        toast.success(`Synced ${res.records_synced || 0} agents for ${fyBounds.fyDisplayLabel}.`, { id: tid })
      }
      await loadFy(false)
    } catch (err) {
      toast.error(err.message || 'CMD sync failed', { id: tid })
    } finally {
      setSyncing(false)
    }
  }

  const handleFinalizeLock = async () => {
    const session = JSON.parse(sessionStorage.getItem('apex_impersonation') || '{}')
    if (session?.active || session?.is_read_only) {
      toast.error('READ-ONLY: Finalizing CMD FY is disabled in View As Agent mode.')
      return
    }
    if (selectedFuture) {
      toast.error('Cannot finalize an upcoming financial year.')
      return
    }
    const ok = window.confirm(
      `Finalize and permanently LOCK ${fyBounds.fyDisplayLabel}?\n\nOnce locked, business figures, rank snapshots, and earned CMD awards for ${fyBounds.fyDisplayLabel} become read-only and cannot be recalculated.`
    )
    if (!ok) return

    setLocking(true)
    const tid = toast.loading(`Finalizing & locking ${fyBounds.fyDisplayLabel}...`)
    try {
      const res = await cmdAPI.finalizeCmdFinancialYear(selectedFy)
      toast.success(`Finalized ${fyBounds.fyDisplayLabel} (${res?.records_locked || 0} records locked).`, { id: tid })
      await loadFy(false)
    } catch (err) {
      toast.error(err.message || 'Finalization failed', { id: tid })
    } finally {
      setLocking(false)
    }
  }

  const handlePayoutStatus = async (rec, nextStatus) => {
    const tid = toast.loading(`Updating CMD award status to ${nextStatus}...`)
    try {
      await cmdAPI.updateCmdAwardPayoutStatus(rec.id, nextStatus)
      toast.success(`Award marked as ${nextStatus}!`, { id: tid })
      await loadFy(false)
    } catch (err) {
      toast.error(err.message || 'Status update failed', { id: tid })
    }
  }

  const handleInspectAgent = async (rec) => {
    setInspectedRecord(rec)
    setInspectTab('monthly')
    setAgentHistory([])
    setHistoryLoading(true)
    try {
      const hist = await cmdAPI.getAgentCmdHistoryAdmin(rec.agentId)
      setAgentHistory(hist || [])
    } catch (err) {
      console.error('[CmdAwardsManagement] History load error:', err)
    } finally {
      setHistoryLoading(false)
    }
  }

  const filteredRecords = useMemo(() => {
    return (cycle.records || []).filter((r) => {
      if (rankFilter === 'ranks_1_10' && Number(r.rankSnapshot) > 10) return false
      if (rankFilter === 'ranks_11_18' && Number(r.rankSnapshot) <= 10) return false
      if (rankFilter !== 'all' && rankFilter !== 'ranks_1_10' && rankFilter !== 'ranks_11_18') {
        if (String(r.rankSnapshot) !== String(rankFilter)) return false
      }
      if (statusFilter !== 'all' && r.status !== statusFilter) return false
      if (search.trim()) {
        const q = search.trim().toLowerCase()
        const hay = `${r.agentName} ${r.sponsorCode} ${r.rankCodeSnapshot}`.toLowerCase()
        if (!hay.includes(q)) return false
      }
      return true
    })
  }, [cycle.records, rankFilter, statusFilter, search])

  const handleExportExcel = () => {
    if (!filteredRecords.length) {
      toast.error('No CMD records to export.')
      return
    }
    setExporting(true)
    try {
      const filteredContribMap = {}
      filteredRecords.forEach((r) => {
        filteredContribMap[r.agentId] = cycle.contribByAgent?.[r.agentId] || []
      })
      const { bounds, summaryRows, agentRows, contribRows } = buildCmdExcelSheetsData({
        fyStartYear: selectedFy,
        records: filteredRecords,
        contributionsByAgent: filteredContribMap,
      })

      const wb = xlsx.utils.book_new()
      const ws1 = xlsx.utils.aoa_to_sheet(summaryRows)
      ws1['!cols'] = [{ wch: 34 }, { wch: 42 }]
      xlsx.utils.book_append_sheet(wb, ws1, 'FY Summary')

      const ws2 = xlsx.utils.json_to_sheet(agentRows)
      xlsx.utils.book_append_sheet(wb, ws2, 'Agent CMD Standings')

      const ws3 = xlsx.utils.json_to_sheet(contribRows)
      xlsx.utils.book_append_sheet(wb, ws3, 'Credited Contributions')

      const fileName = `APEX_CMD_AWARDS_${bounds.fyLabel.replace(/\s+/g, '_')}.xlsx`
      xlsx.writeFile(wb, fileName)
      toast.success(`Exported ${fileName}`)
    } catch (err) {
      toast.error(`Export failed: ${err.message}`)
    } finally {
      setExporting(false)
    }
  }

  const fyOptions = [istFy.fyStartYear + 1, istFy.fyStartYear, istFy.fyStartYear - 1, istFy.fyStartYear - 2]

  return (
    <div className="mx-auto max-w-7xl space-y-6">
      {/* ── Header ───────────────────────────────────────────────────────── */}
      <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-4 border-b border-navy-4/50 pb-4">
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-2">
            <h1 className="font-serif text-xl sm:text-2xl font-extrabold text-ink-1 tracking-tight flex items-center gap-2">
              <ITrophy size={22} className="text-gold shrink-0" /> CMD Annual Awards Management
            </h1>
            <span className="px-2.5 py-0.5 rounded-full text-[11px] font-bold uppercase bg-gold-1/15 text-gold border border-gold-1/30">
              {fyBounds.fyDisplayLabel}
            </span>
            {isPeriodLocked && (
              <span className="px-2 py-0.5 rounded-full text-[10px] font-bold uppercase bg-navy-2 text-ink-2 border border-navy-4">
                Locked · Read-Only
              </span>
            )}
          </div>
          <p className="text-xs text-ink-2 mt-1">
            Indian Financial Year ({fyBounds.fyStartDate} to {fyBounds.fyEndDate} IST) &middot; Tenure Weights: 1Y = 25%, 2Y = 50%, 3Y+ = 100% &middot; Annual 1 April Reset.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <div className="flex items-center gap-1.5">
            <ICalendar size={14} className="text-gold-tan" />
            <select
              aria-label="Admin CMD Financial Year"
              value={selectedFy}
              onChange={(e) => setSelectedFy(Number(e.target.value))}
              className="field py-1.5 text-xs font-semibold w-40"
            >
              {fyOptions.map((fy) => {
                const b = getFinancialYearBounds(fy)
                return (
                  <option key={fy} value={fy}>
                    {b.fyDisplayLabel}{fy === istFy.fyStartYear ? ' (Current)' : ''}
                  </option>
                )
              })}
            </select>
          </div>

          <button
            type="button"
            onClick={handleSync}
            disabled={syncing || loading || isPeriodLocked || selectedFuture}
            className="btn-gold py-1.5 px-3.5 text-xs font-bold uppercase tracking-wider disabled:opacity-40"
          >
            {syncing ? 'Syncing...' : 'Sync Open FY'}
          </button>

          {cycle.backendReady && !isPeriodLocked && !selectedFuture && (
            <button
              type="button"
              onClick={handleFinalizeLock}
              disabled={locking || loading}
              className="btn-dark py-1.5 px-3.5 text-xs font-bold uppercase tracking-wider border border-amber-500/40 text-amber-300 hover:border-amber-400 disabled:opacity-40"
            >
              {locking ? 'Locking...' : 'Finalize & Lock FY'}
            </button>
          )}

          <button
            type="button"
            onClick={handleExportExcel}
            disabled={exporting || loading || filteredRecords.length === 0}
            className="btn-dark py-1.5 px-3.5 text-xs font-bold border border-gold-1/30 text-gold hover:border-gold flex items-center gap-1.5 disabled:opacity-40"
          >
            <IDownload size={14} /> {exporting ? 'Exporting...' : 'Export Excel'}
          </button>
        </div>
      </div>

      {!cycle.backendReady && (
        <div className="p-3.5 rounded-card bg-amber-500/10 border border-amber-500/30 text-xs text-amber-300 flex items-start gap-2.5">
          <IAlert size={16} className="shrink-0 mt-0.5" />
          <div>
            <strong>Preview Mode:</strong> Apply <code className="font-mono">supabase/migrations/20261202_cmd_annual_awards.sql</code> in Supabase SQL Editor to persist snapshots, lock financial years, and approve CMD cash awards.
          </div>
        </div>
      )}

      {/* ── KPI Summary Cards ────────────────────────────────────────────── */}
      {loading ? (
        <SkeletonStats count={4} />
      ) : (
        <div className="grid grid-cols-2 lg:grid-cols-4 gap-3.5">
          <div className="card p-4 bg-navy-3 border border-navy-4 space-y-1">
            <span className="text-[10px] uppercase font-bold tracking-wider text-ink-2 flex items-center justify-between">
              Tracked Field Agents <IUsers size={14} className="text-gold" />
            </span>
            <p className="text-xl font-bold font-serif text-ink-1">{cycle.totalTracked}</p>
            <p className="text-[11px] text-ink-2">
              {cycle.achievedCount} achieved &middot; {cycle.notAchievedCount} active/pending
            </p>
          </div>

          <div className="card p-4 bg-navy-3 border border-gold-1/30 space-y-1">
            <span className="text-[10px] uppercase font-bold tracking-wider text-gold flex items-center justify-between">
              Eligible CMD Business <IShield size={14} className="text-gold" />
            </span>
            <p className="text-xl font-bold font-serif text-gold">{formatINR(cycle.totalCmdBusiness)}</p>
            <p className="text-[10px] text-ink-2 truncate">
              RD {formatINR(cycle.totalRdCmd)} · FD {formatINR(cycle.totalFdCmd)} · PENS {formatINR(cycle.totalPensionCmd)}
            </p>
          </div>

          <div className="card p-4 bg-navy-3 border border-navy-4 space-y-1">
            <span className="text-[10px] uppercase font-bold tracking-wider text-ink-2 flex items-center justify-between">
              Qualified Agents <ICheck size={14} className="text-ok" />
            </span>
            <p className="text-xl font-bold font-serif text-ok">{cycle.achievedCount}</p>
            <p className="text-[11px] text-ink-2">100%+ of annual FY target</p>
          </div>

          <div className="card p-4 bg-navy-3 border border-navy-4 space-y-1">
            <span className="text-[10px] uppercase font-bold tracking-wider text-ink-2 flex items-center justify-between">
              Cash Rewards Unlocked <ITrophy size={14} className="text-gold" />
            </span>
            <p className="text-xl font-bold font-serif text-ink-1">{formatINR(cycle.totalRewardsEarned)}</p>
            <p className="text-[11px] text-ink-2">Across qualified agents in {fyBounds.fyDisplayLabel}</p>
          </div>
        </div>
      )}

      {/* ── Filters ──────────────────────────────────────────────────────── */}
      <div className="card p-4 bg-navy-3 border border-navy-4 grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3">
        <div className="relative lg:col-span-2">
          <ISearch size={14} className="pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 text-ink-2" />
          <input
            type="text"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder="Search agent name, code, rank..."
            className="field w-full pl-8 py-1.5 text-xs"
          />
        </div>

        <select
          aria-label="Filter by Rank"
          value={rankFilter}
          onChange={(e) => setRankFilter(e.target.value)}
          className="field text-xs py-1.5"
        >
          <option value="all">All Ranks (1–18)</option>
          <option value="ranks_1_10">Ranks 1–10 (AO – ED)</option>
          <option value="ranks_11_18">Ranks 11–18 (SED – MGD)</option>
          {Object.values(CMD_ANNUAL_SLABS).map((s) => (
            <option key={s.rank} value={s.rank}>
              Rank {s.rank} — {s.code} ({s.name})
            </option>
          ))}
        </select>

        <select
          aria-label="Filter by Status"
          value={statusFilter}
          onChange={(e) => setStatusFilter(e.target.value)}
          className="field text-xs py-1.5"
        >
          <option value="all">All Award Statuses</option>
          <option value="achieved">Achieved</option>
          <option value="in_progress">In Progress</option>
          <option value="not_achieved">Not Achieved</option>
          <option value="not_applicable">Not Applicable</option>
        </select>
      </div>

      {/* ── Standings Table ──────────────────────────────────────────────── */}
      {loading ? (
        <SkeletonTable rows={8} cols={10} />
      ) : filteredRecords.length === 0 ? (
        <EmptyState
          icon={<ITrophy size={26} />}
          title="No CMD records found"
          message={`No agent CMD records matched your filters for ${fyBounds.fyDisplayLabel}.`}
        />
      ) : (
        <div className="card overflow-hidden bg-navy-3 border border-navy-4">
          <div className="table-wrap overflow-x-auto">
            <table className="tbl text-xs">
              <thead>
                <tr>
                  <th>Agent</th>
                  <th>FY Rank Snapshot</th>
                  <th className="text-right">RD (₹)</th>
                  <th className="text-right">FD (₹)</th>
                  <th className="text-right">Pension (₹)</th>
                  <th className="text-right text-gold">Eligible CMD (₹)</th>
                  <th className="text-right">Target (₹)</th>
                  <th className="text-right">%</th>
                  <th className="text-right">Reward (₹)</th>
                  <th>Status</th>
                  <th>Payout</th>
                  <th className="text-right">Actions</th>
                </tr>
              </thead>
              <tbody>
                {filteredRecords.map((r) => (
                  <tr key={`${r.agentId}-${r.fyStartYear}`} className="hover:bg-navy-2/50">
                    <td>
                      <div className="flex flex-col">
                        <span className="font-semibold text-ink-1">{r.agentName}</span>
                        <span className="font-mono text-[10px] text-ink-2">{r.sponsorCode}</span>
                      </div>
                    </td>
                    <td>
                      <RankBadge rank={r.rankSnapshot} size="sm" showName />
                    </td>
                    <td className="text-right font-mono text-ink-2">{formatINR(r.rdCmdBusiness)}</td>
                    <td className="text-right font-mono text-ink-2">{formatINR(r.fdCmdBusiness)}</td>
                    <td className="text-right font-mono text-ink-2">{formatINR(r.pensionCmdBusiness)}</td>
                    <td className="text-right font-mono font-bold text-gold">{formatINR(r.totalCmdBusiness)}</td>
                    <td className="text-right font-mono text-ink-2">{formatINR(r.cmdTarget)}</td>
                    <td className="text-right font-mono font-bold text-ink-1">{Number(r.achievementPct || 0).toFixed(1)}%</td>
                    <td className="text-right font-mono font-bold text-ok">{formatINR(r.rewardEarned)}</td>
                    <td><StatusPill status={r.status} /></td>
                    <td><PayoutPill status={r.awardPayoutStatus} /></td>
                    <td className="text-right whitespace-nowrap space-x-1.5">
                      {cycle.backendReady && r.id && r.isQualified && r.awardPayoutStatus === 'eligible' && (
                        <button
                          type="button"
                          onClick={() => handlePayoutStatus(r, 'approved')}
                          className="px-2 py-0.5 rounded text-[10px] font-bold bg-sky-500/15 text-sky-300 border border-sky-500/30 hover:bg-sky-500/25"
                        >
                          Approve
                        </button>
                      )}
                      {cycle.backendReady && r.id && r.isQualified && r.awardPayoutStatus === 'approved' && (
                        <button
                          type="button"
                          onClick={() => handlePayoutStatus(r, 'paid')}
                          className="px-2 py-0.5 rounded text-[10px] font-bold bg-emerald-500/15 text-emerald-300 border border-emerald-500/30 hover:bg-emerald-500/25"
                        >
                          Mark Paid
                        </button>
                      )}
                      <button
                        type="button"
                        onClick={() => handleInspectAgent(r)}
                        className="px-2 py-0.5 rounded text-[10px] font-bold bg-navy-2 text-gold border border-gold-1/30 hover:border-gold"
                      >
                        Inspect
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {/* ── Agent Inspector Modal ────────────────────────────────────────── */}
      {inspectedRecord && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/75 p-2.5 sm:p-4 backdrop-blur-sm">
          <div className="card w-full max-w-4xl max-h-[92dvh] flex flex-col overflow-hidden bg-navy-3 border border-gold-1/40 p-4 sm:p-6 shadow-2xl">
            <div className="flex items-start justify-between gap-2 pb-3 border-b border-navy-4 shrink-0">
              <div className="space-y-1 min-w-0">
                <div className="flex flex-wrap items-center gap-2">
                  <h2 className="font-serif text-lg font-bold text-ink-1">{inspectedRecord.agentName}</h2>
                  <RankBadge rank={inspectedRecord.rankSnapshot} size="sm" showName />
                  <StatusPill status={inspectedRecord.status} />
                </div>
                <p className="text-xs text-ink-2 font-mono">
                  {inspectedRecord.sponsorCode} &middot; {inspectedRecord.fyDisplayLabel} ({inspectedRecord.fyStartDate} – {inspectedRecord.fyEndDate})
                </p>
              </div>
              <button
                type="button"
                aria-label="Close CMD inspector"
                onClick={() => setInspectedRecord(null)}
                className="rounded-md border border-navy-4 bg-navy-2 p-1.5 text-ink-2 hover:text-ink-1"
              >
                <IClose size={16} />
              </button>
            </div>

            <div className="grid grid-cols-2 sm:grid-cols-4 gap-2.5 py-3 shrink-0 text-xs">
              <div className="p-2.5 rounded bg-navy-2 border border-gold-1/30">
                <span className="text-[10px] uppercase text-gold block">Eligible CMD</span>
                <strong className="font-mono text-sm text-gold">{formatINR(inspectedRecord.totalCmdBusiness)}</strong>
              </div>
              <div className="p-2.5 rounded bg-navy-2 border border-navy-4">
                <span className="text-[10px] uppercase text-ink-2 block">Annual Target</span>
                <strong className="font-mono text-sm text-ink-1">{formatINR(inspectedRecord.cmdTarget)}</strong>
              </div>
              <div className="p-2.5 rounded bg-navy-2 border border-navy-4">
                <span className="text-[10px] uppercase text-ink-2 block">Remaining</span>
                <strong className="font-mono text-sm text-ink-1">{formatINR(inspectedRecord.remainingAmount)}</strong>
              </div>
              <div className="p-2.5 rounded bg-navy-2 border border-navy-4">
                <span className="text-[10px] uppercase text-ink-2 block">Cash Reward</span>
                <strong className="font-mono text-sm text-ok">{formatINR(inspectedRecord.rewardEarned)}</strong>
              </div>
            </div>

            <div className="flex gap-2 border-b border-navy-4 text-xs shrink-0 mb-3">
              {[
                { id: 'monthly', label: 'Month-Wise (Apr–Mar)' },
                { id: 'contribs', label: `Installments & Deposits (${(cycle.contribByAgent?.[inspectedRecord.agentId] || []).length})` },
                { id: 'history', label: `FY History (${agentHistory.length})` },
              ].map((t) => (
                <button
                  key={t.id}
                  type="button"
                  onClick={() => setInspectTab(t.id)}
                  className={`pb-2 px-3 font-bold uppercase tracking-wider border-b-2 ${
                    inspectTab === t.id ? 'border-gold text-gold' : 'border-transparent text-ink-2 hover:text-ink-1'
                  }`}
                >
                  {t.label}
                </button>
              ))}
            </div>

            <div className="flex-1 overflow-y-auto min-h-0">
              {inspectTab === 'monthly' && (
                <div className="table-wrap">
                  <table className="tbl text-xs">
                    <thead>
                      <tr>
                        <th>Month</th>
                        <th className="text-right">RD (₹)</th>
                        <th className="text-center">RD Inst</th>
                        <th className="text-right">FD (₹)</th>
                        <th className="text-right">Pension (₹)</th>
                        <th className="text-right text-gold">Total CMD (₹)</th>
                      </tr>
                    </thead>
                    <tbody>
                      {(inspectedRecord.monthlyBreakdown || []).map((m) => (
                        <tr key={`${m.year}-${m.month}`}>
                          <td className="font-semibold text-ink-1">{MONTH_NAMES[m.month - 1]} {m.year}</td>
                          <td className="text-right font-mono text-ink-2">{formatINR(m.rdCmd)}</td>
                          <td className="text-center font-mono text-ink-2">{m.rdInstallmentsCount}</td>
                          <td className="text-right font-mono text-ink-2">{formatINR(m.fdCmd)}</td>
                          <td className="text-right font-mono text-ink-2">{formatINR(m.pensionCmd)}</td>
                          <td className="text-right font-mono font-bold text-gold">{formatINR(m.totalCmd)}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}

              {inspectTab === 'contribs' && (
                <div className="table-wrap">
                  {(cycle.contribByAgent?.[inspectedRecord.agentId] || []).length === 0 ? (
                    <p className="text-xs text-ink-2 p-6 text-center italic">No qualifying contributions in {inspectedRecord.fyDisplayLabel}.</p>
                  ) : (
                    <table className="tbl text-xs">
                      <thead>
                        <tr>
                          <th>Date (IST)</th>
                          <th>Policy #</th>
                          <th>Plan</th>
                          <th>Event</th>
                          <th className="text-right">Raw (₹)</th>
                          <th className="text-center">Weight</th>
                          <th className="text-right text-gold">Eligible (₹)</th>
                        </tr>
                      </thead>
                      <tbody>
                        {(cycle.contribByAgent?.[inspectedRecord.agentId] || []).map((c) => (
                          <tr key={c.id}>
                            <td className="font-mono text-ink-2">{c.businessDate ? fmtDate(c.businessDate) : '—'}</td>
                            <td className="font-mono text-gold">{c.policyNumber}</td>
                            <td className="font-mono text-ink-2" title={c.planCode}>{productShortLabel({ ...c, duration: c.durationYears })}</td>
                            <td className="text-ink-2">{c.planType === 'RD' ? `Inst #${c.installmentNumber}` : 'Deposit'}</td>
                            <td className="text-right font-mono text-ink-2">{formatINR(c.rawBusinessAmount)}</td>
                            <td className="text-center font-mono font-bold text-ink-1">{c.weightPercentage}%</td>
                            <td className="text-right font-mono font-bold text-gold">{formatINR(c.cmdEligibleAmount)}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  )}
                </div>
              )}

              {inspectTab === 'history' && (
                historyLoading ? (
                  <p className="text-xs text-ink-2 p-6 text-center">Loading historical FY records...</p>
                ) : agentHistory.length === 0 ? (
                  <p className="text-xs text-ink-2 p-6 text-center italic">No persisted historical FY records yet.</p>
                ) : (
                  <div className="table-wrap">
                    <table className="tbl text-xs">
                      <thead>
                        <tr>
                          <th>FY</th>
                          <th>Rank Snapshot</th>
                          <th className="text-right">Eligible</th>
                          <th className="text-right">Target</th>
                          <th className="text-right">Reward</th>
                          <th>Status</th>
                          <th>Locked</th>
                        </tr>
                      </thead>
                      <tbody>
                        {agentHistory.map((h) => (
                          <tr key={h.id || h.fyStartYear}>
                            <td className="font-mono font-bold text-ink-1">{h.fyDisplayLabel}</td>
                            <td><RankBadge rank={h.rankSnapshot} size="sm" showName /></td>
                            <td className="text-right font-mono text-ink-1">{formatINR(h.totalCmdBusiness)}</td>
                            <td className="text-right font-mono text-ink-2">{formatINR(h.cmdTarget)}</td>
                            <td className="text-right font-mono font-bold text-ok">{formatINR(h.rewardEarned)}</td>
                            <td><StatusPill status={h.status} /></td>
                            <td className="text-ink-2">{h.isLocked ? <span className="inline-flex items-center gap-1"><IClock size={12} /> Locked</span> : 'Open'}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                )
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  )
}
