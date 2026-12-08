import { productLongLabel, productShortLabel } from '../../data/products'
import { useEffect, useMemo, useState } from 'react'
import { policiesAPI } from '../../lib/supabase'
import { useAuth } from '../../contexts/AuthContext'
import { formatINR, fmtDate, toDate, daysBetween } from '../../utils/format'
import { shareWhatsApp, reminderMessage } from '../../lib/whatsapp'
import EmptyState from '../../components/ui/EmptyState'
import { SkeletonTable } from '../../components/ui/LoadingSkeleton'
import { IAlert, IWhatsapp } from '../../components/ui/icons'

export default function Defaulters() {
  const { profile, isSuperAdmin } = useAuth()
  const agentUid = profile?.uid || profile?.id
  const scopeOwn = !isSuperAdmin

  const [plansData, setPlansData] = useState([])
  const [loading, setLoading] = useState(true)

  useEffect(() => {
    let mounted = true
    setLoading(true)

    const filters = { status: 'active' }
    if (scopeOwn && agentUid) filters.agentId = agentUid

    policiesAPI.listPolicies(filters)
      .then(res => {
        if (mounted) {
          setPlansData(res || [])
          setLoading(false)
        }
      })
      .catch(err => {
        console.error('Failed to load active policies:', err)
        if (mounted) setLoading(false)
      })

    return () => { mounted = false }
  }, [scopeOwn, agentUid])

  const defaulters = useMemo(() => {
    const today = new Date()
    today.setHours(0, 0, 0, 0)
    return plansData
      .filter((p) => {
        if (scopeOwn && p.agentId !== agentUid) return false
        const due = toDate(p.nextDueDate)
        return due && due < today
      })
      .map((p) => ({
        ...p,
        daysOverdue: daysBetween(today, toDate(p.nextDueDate)),
        amountDue: p.monthlyAmount || p.installmentAmount || p.fdAmount || 0
      }))
      .sort((a, b) => b.daysOverdue - a.daysOverdue)
  }, [plansData, scopeOwn, agentUid])

  return (
    <div className="mx-auto max-w-6xl space-y-4">
      <div className="card flex flex-wrap items-center justify-between gap-3 p-4">
        <div className="flex items-center gap-3">
          <span className="flex h-10 w-10 shrink-0 items-center justify-center rounded-card border border-danger/30 bg-danger/10 text-danger"><IAlert size={20} /></span>
          <div>
            <p className="text-sm text-ink-2">Total overdue installments</p>
            <p className="text-xl font-bold text-ink-1">{defaulters.length}</p>
          </div>
        </div>
        <div className="sm:text-right">
          <p className="text-sm text-ink-2">Amount due</p>
          <p className="text-xl font-bold text-danger">{formatINR(defaulters.reduce((s, d) => s + d.amountDue, 0))}</p>
        </div>
      </div>

      {loading ? (
        <SkeletonTable rows={8} cols={6} />
      ) : !defaulters.length ? (
        <EmptyState icon={<IAlert size={24} />} title="No defaulters" message="All active plans are up to date. 🎉" />
      ) : (
        <>
          <div className="space-y-2.5 md:hidden">
            {defaulters.map((d) => (
              <div key={`mob-def-${d.id}`} className="card p-3.5 space-y-2.5">
                <div className="flex items-start justify-between gap-2">
                  <div className="min-w-0">
                    <p className="font-semibold text-sm text-ink-1 truncate">{d.customerName}</p>
                    <p className="font-mono text-[11px] text-gold">{d.customerAccount}</p>
                  </div>
                  <span className="rounded-full bg-danger/10 px-2 py-0.5 text-xs font-bold text-danger shrink-0">{d.daysOverdue}d overdue</span>
                </div>
                <div className="grid grid-cols-2 gap-2 text-xs pt-1.5 border-t border-navy-4/40">
                  <div><span className="text-[10px] uppercase text-ink-2 block">Due Date</span><span className="text-ink-1">{fmtDate(d.nextDueDate)}</span></div>
                  <div><span className="text-[10px] uppercase text-ink-2 block">Amount Due</span><span className="font-bold text-danger">{formatINR(d.amountDue)}</span></div>
                  <div><span className="text-[10px] uppercase text-ink-2 block">Plan</span><span className="text-ink-1">{productShortLabel(d)}</span></div>
                  <div><span className="text-[10px] uppercase text-ink-2 block">Agent</span><span className="text-ink-1 truncate block">{d.agentName || '—'}</span></div>
                </div>
                <button
                  type="button"
                  onClick={() => shareWhatsApp(reminderMessage({ name: d.customerName, amount: d.amountDue, planAccount: d.planAccountNumber || d.policyNumber, dueDate: d.nextDueDate, agentName: d.agentName }), null)}
                  className="w-full inline-flex items-center justify-center gap-1.5 rounded-card border border-ok/30 px-3 py-2 text-xs font-semibold text-ok hover:bg-ok/10"
                >
                  <IWhatsapp size={15} /> Send WhatsApp Reminder
                </button>
              </div>
            ))}
          </div>
          <div className="hidden md:block table-wrap overflow-x-auto">
            <table className="tbl">
              <thead><tr><th>Customer</th><th>Plan</th><th>Due Date</th><th>Days Overdue</th><th>Amount Due</th><th>Agent</th><th></th></tr></thead>
              <tbody>
                {defaulters.map((d) => (
                  <tr key={d.id}>
                    <td className="font-medium text-ink-1">{d.customerName}<div className="font-mono text-[11px] text-gold">{d.customerAccount}</div></td>
                    <td className="text-ink-2" title={productLongLabel(d)}>{productShortLabel(d)}</td>
                    <td className="text-ink-2">{fmtDate(d.nextDueDate)}</td>
                    <td><span className="rounded-full bg-danger/10 px-2 py-0.5 text-xs font-bold text-danger">{d.daysOverdue}d</span></td>
                    <td className="font-semibold">{formatINR(d.amountDue)}</td>
                    <td className="text-ink-2">{d.agentName || '—'}</td>
                    <td>
                      <button
                        type="button"
                        onClick={() => shareWhatsApp(reminderMessage({ name: d.customerName, amount: d.amountDue, planAccount: d.planAccountNumber || d.policyNumber, dueDate: d.nextDueDate, agentName: d.agentName }), null)}
                        className="inline-flex items-center gap-1.5 rounded-card border border-ok/30 px-2.5 py-1.5 text-xs font-semibold text-ok hover:bg-ok/10"
                      >
                        <IWhatsapp size={15} /> Remind
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </>
      )}
    </div>
  )
}
