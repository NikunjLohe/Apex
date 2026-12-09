import { productLongLabel } from '../../data/products'
import { useState, useMemo, useEffect } from 'react'
import * as xlsx from 'xlsx'
import { supabase, payoutsAPI, commissionsAPI, profilesAPI, policiesAPI, customersAPI, masterDataAPI } from '../../lib/supabase'
import { useRanks } from '../../contexts/RanksContext'
import { formatINR, fmtDate } from '../../utils/format'
import {
  getPayoutGross,
  getPayoutTds,
  getPayoutAdminCharge,
  getPayoutNet,
  buildPayoutExportData,
} from '../../utils/payoutHelpers'
import StatusBadge from '../../components/ui/StatusBadge'
import EmptyState from '../../components/ui/EmptyState'
import { SkeletonTable } from '../../components/ui/LoadingSkeleton'
import toast from 'react-hot-toast'
import { ICash, ICheck, IAlert, IClock, IUsers, IDoc } from '../../components/ui/icons'
import { Link } from 'react-router-dom'

const MONTHS = [
  { value: 1, label: 'January' },
  { value: 2, label: 'February' },
  { value: 3, label: 'March' },
  { value: 4, label: 'April' },
  { value: 5, label: 'May' },
  { value: 6, label: 'June' },
  { value: 7, label: 'July' },
  { value: 8, label: 'August' },
  { value: 9, label: 'September' },
  { value: 10, label: 'October' },
  { value: 11, label: 'November' },
  { value: 12, label: 'December' },
]

const rankNumberToCode = {
  1: 'AO', 2: 'AM', 3: 'ADM', 4: 'DM', 5: 'SDM', 6: 'CM', 7: 'AGM', 8: 'GM',
  9: 'ZM', 10: 'ED', 11: 'SED', 12: 'MD', 13: 'CMD', 14: 'AVP', 15: 'VP',
  16: 'SVP', 17: 'EVP', 18: 'MGD'
}

function getAbsorbedRanksText(comm) {
  if (Array.isArray(comm.compressedFromRank) && comm.compressedFromRank.length > 0) {
    return comm.compressedFromRank.map(r => rankNumberToCode[r] || r).join(', ')
  }
  if (comm.compressionReason && comm.compressionReason.includes('+')) {
    const match = comm.compressionReason.match(/\+(.*?)\s+Vacant/i) || comm.compressionReason.match(/\((.*?)\)/)
    if (match && match[1]) return match[1].replace(/\+/g, ', ')
  }
  return comm.compression ? 'Yes' : 'None'
}

export default function Payouts() {
  const { config, getRank } = useRanks()
  const [selectedMonth, setSelectedMonth] = useState(new Date().getMonth() + 1)
  const [selectedYear, setSelectedYear] = useState(new Date().getFullYear())

  const [loading, setLoading] = useState(false)
  const [payoutsList, setPayoutsList] = useState([])
  const [usersMap, setUsersMap] = useState({})
  const [generating, setGenerating] = useState(false)
  const [exporting, setExporting] = useState(false)

  // Load existing payouts for selected month & year along with users map for current bank details
  const fetchPayouts = async () => {
    setLoading(true)
    try {
      const [list, profiles] = await Promise.all([
        payoutsAPI.listPayouts({ month: selectedMonth, year: selectedYear }),
        profilesAPI.listProfiles()
      ])
      const uMap = {}
      ;(profiles || []).forEach(d => {
        uMap[d.id] = d
      })
      setUsersMap(uMap)
      setPayoutsList(list || [])
    } catch (err) {
      console.error('Error fetching payouts:', err)
      toast.error('Failed to load payouts')
    } finally {
      setLoading(false)
    }
  }

  useEffect(() => {
    fetchPayouts()
  }, [selectedMonth, selectedYear])

  // READ-ONLY Excel Export Handler
  const handleExportExcel = async () => {
    if (payoutsList.length === 0) {
      toast.error('No payout data available for export.')
      return
    }

    setExporting(true)
    const toastId = toast.loading('Generating Payout Excel Report...')

    try {
      // 1. Fetch payout-linked commissions (including carried-forward entries from earlier months)
      //    plus cycle-month commissions for legacy pre-FK fallback (Read-Only)
      const payoutIds = payoutsList.map(p => p.id).filter(Boolean)
      const [payoutLinkedComms, cycleComms, profiles, plans, custs] = await Promise.all([
        payoutIds.length > 0 ? commissionsAPI.listCommissions({ payoutIds }).catch(() => []) : Promise.resolve([]),
        commissionsAPI.listCommissions({ month: selectedMonth, year: selectedYear }).catch(() => []),
        profilesAPI.listProfiles().catch(() => []),
        policiesAPI.listPolicies().catch(() => []),
        customersAPI.listCustomers().catch(() => []),
      ])

      const exportUsersMap = {}
      ;(profiles || []).forEach(d => { exportUsersMap[d.id] = d })

      const plansMap = {}
      ;(plans || []).forEach(d => { plansMap[d.id] = d })

      const custMap = {}
      ;(custs || []).forEach(d => { custMap[d.id] = d })

      // 2. Reconcile per-agent summaries & payout-associated commission entries
      const { agentSummaries, exportComms, totals } = buildPayoutExportData({
        payoutsList,
        payoutLinkedComms,
        cycleComms,
        usersMap: exportUsersMap,
        rankNumberToCode,
        selectedMonth,
        selectedYear,
      })

      if (agentSummaries.length === 0) {
        toast.error('No payout data available for export.', { id: toastId })
        setExporting(false)
        return
      }

      const {
        totalGross,
        totalTds,
        totalAdmin,
        totalNet,
        totalEntries,
        uniquePoliciesCount,
        uniqueCustomersCount,
      } = totals

      const monthLabel = (MONTHS.find(m => m.value === selectedMonth)?.label || 'Month').toUpperCase()
      const generatedDateStr = new Date().toLocaleDateString('en-IN', { day: '2-digit', month: 'short', year: 'numeric' })
      const formatCommPeriod = (c) => {
        const mObj = MONTHS.find(m => m.value === Number(c.month))
        return c.month && c.year ? `${mObj?.label || c.month} ${c.year}` : '—'
      }

      // ── HELPER: Format Cell Types & Widths ──
      const autoFitColumns = (worksheet, dataArray) => {
        if (!dataArray || dataArray.length === 0) return
        const keys = Object.keys(dataArray[0])
        const colWidths = keys.map(key => {
          let maxLen = String(key).length
          dataArray.forEach(row => {
            const val = row[key]
            if (val !== null && val !== undefined) {
              const len = String(val).length
              if (len > maxLen) maxLen = len
            }
          })
          return { wch: Math.min(Math.max(maxLen + 4, 12), 45) }
        })
        worksheet['!cols'] = colWidths
      }

      // ── SHEET 1: Payout Summary ───────────────────────────────────────────
      const summaryHeaderRows = [
        ['APEX MULTISOLUTIONS'],
        ['COMMISSION PAYOUT REPORT'],
        [''],
        ['Payout Month:', MONTHS[selectedMonth - 1]?.label || selectedMonth],
        ['Payout Year:', selectedYear],
        ['Generated Date:', generatedDateStr],
        [''],
        ['SUMMARY METRICS', 'VALUE'],
        ['Total Agents', agentSummaries.length],
        ['Total Policies', uniquePoliciesCount],
        ['Total Customers', uniqueCustomersCount],
        ['Total Commission Entries', totalEntries],
        ['Total Commission (₹)', totals.totalCommission ?? totalGross],
        ['Total MFA Rewards (₹)', totals.totalMfa || 0],
        ['Total CMD Awards (₹)', totals.totalCmd || 0],
        ['Total Gross (₹)', totalGross],
        ['Total TDS 5% (₹)', totalTds],
        ['Total Admin Charge 5% (₹)', totalAdmin],
        ['Other Deductions (₹)', 0],
        ['TOTAL NET PAYABLE (₹)', totalNet],
        [''],
        ['AGENT-WISE PAYOUT SUMMARY'],
        []
      ]

      const agentSummaryTable = agentSummaries.map((a, idx) => ({
        'Sr. No.': idx + 1,
        'Agent Code': String(a.agentCode || '—'),
        'Agent Name': String(a.agentName || '—'),
        'Rank': String(a.rank || '—'),
        'Number of Policies / Entries': a.policiesCount,
        'Life Business (₹)': a.lifeBusiness != null ? Number(Number(a.lifeBusiness).toFixed(2)) : '',
        'Gross Commission (₹)': Number(a.grossCommission.toFixed(2)),
        'MFA Reward (₹)': Number((a.mfaReward || 0).toFixed(2)),
        'CMD Award (₹)': Number((a.cmdAward || 0).toFixed(2)),
        'Total Gross (₹)': Number((a.grossTotal ?? a.grossCommission).toFixed(2)),
        'TDS 5% (₹)': Number(a.tds.toFixed(2)),
        'Admin Charge 5% (₹)': Number(a.adminCharge.toFixed(2)),
        'Other Deductions (₹)': 0,
        'Net Payable (₹)': Number(a.netPayable.toFixed(2)),
        'Status': String(a.status || 'generated')
      }))

      // Append totals row
      agentSummaryTable.push({
        'Sr. No.': '',
        'Agent Code': 'TOTALS',
        'Agent Name': '',
        'Rank': '',
        'Number of Policies / Entries': totalEntries,
        'Life Business (₹)': '',
        'Gross Commission (₹)': Number((totals.totalCommission ?? totalGross).toFixed(2)),
        'MFA Reward (₹)': Number((totals.totalMfa || 0).toFixed(2)),
        'CMD Award (₹)': Number((totals.totalCmd || 0).toFixed(2)),
        'Total Gross (₹)': Number(totalGross.toFixed(2)),
        'TDS 5% (₹)': Number(totalTds.toFixed(2)),
        'Admin Charge 5% (₹)': Number(totalAdmin.toFixed(2)),
        'Other Deductions (₹)': 0,
        'Net Payable (₹)': Number(totalNet.toFixed(2)),
        'Status': ''
      })

      const ws1 = xlsx.utils.aoa_to_sheet(summaryHeaderRows)
      xlsx.utils.sheet_add_json(ws1, agentSummaryTable, { origin: 'A21' })
      autoFitColumns(ws1, agentSummaryTable)

      // ── SHEET 2: Policy Details ───────────────────────────────────────────
      const policyDetailsRows = exportComms.map((c, idx) => {
        const u = exportUsersMap[c.agentId] || {}
        const plan = plansMap[c.policyId] || Object.values(plansMap).find(p => p.planAccountNumber === c.policyNumber || p.policyNumber === c.policyNumber) || {}
        const cust = custMap[c.customerId] || Object.values(custMap).find(cs => cs.customerId === c.customerAccount || cs.accountNumber === c.customerAccount) || {}

        const isGap = c.compression === true || (c.commissionType === 'adjustment') || Boolean(c.compressionReason && c.compressionReason.includes('Vacant'))
        const absorbedRanksText = getAbsorbedRanksText(c)

        const commGross = c.amount || 0
        const commTds = commGross * 0.05
        const commAdmin = commGross * 0.05
        const commNet = commGross - commTds - commAdmin

        const bank = u.bankDetails || {}
        const hasBank = Boolean(bank.bankName?.trim() && bank.accountNumber?.trim() && bank.ifscCode?.trim())

        return {
          'Sr. No.': idx + 1,
          'Agent Code': { v: String(u.sponsorCode || u.agentCode || c.sponsorCode || '—'), t: 's' },
          'Agent Name': String(c.agentName || u.name || '—'),
          'Agent Rank': String(c.receivingRank || u.rank || '—'),
          'Agent Designation': String(c.receivingRankCode || rankNumberToCode[u.rank] || '—'),
          'Agent Mobile': String(u.phone || '—'),
          'Agent Email': String(u.email || '—'),
          'PAN Number': { v: String(u.pan || u.panNumber || '—'), t: 's' },

          'Account Holder Name': String(bank.accountHolderName?.trim() || u.name || (hasBank ? '—' : 'Bank Details Pending')),
          'Bank Name': String(bank.bankName?.trim() || (hasBank ? '—' : 'Bank Details Pending')),
          'Account Number': { v: String(bank.accountNumber?.trim() || (hasBank ? '—' : 'Bank Details Pending')), t: 's' },
          'IFSC Code': { v: String(bank.ifscCode?.trim() || (hasBank ? '—' : 'Bank Details Pending')), t: 's' },
          'Bank Branch': String(bank.branch?.trim() || (hasBank ? '—' : 'Bank Details Pending')),

          'Customer CIF ID': { v: String(c.customerAccount || cust.customerId || '—'), t: 's' },
          'Customer Name': String(c.customerName || cust.name || '—'),
          'Customer Mobile': String(cust.phone || '—'),
          'Customer Address': String(cust.address || '—'),

          'Policy Number': { v: String(c.policyNumber || plan.policyNumber || '—'), t: 's' },
          Plan: productLongLabel({ ...plan, ...c, planCode: c.planCode || plan.type, productCode: c.productCode || plan.productCode }),
          'Plan Code': String(c.planCode || plan.type || '—'),
          'Plan Type': String(c.planType || plan.planType || '—'),
          'Policy Start Date': plan.startDate ? (plan.startDate.toDate ? plan.startDate.toDate().toISOString().split('T')[0] : String(plan.startDate).split('T')[0]) : '—',
          'FD Amount (₹)': Number((plan.fdAmount || (plan.planType === 'FD' ? plan.amount : 0) || 0).toFixed(2)),
          'Maturity Amount (₹)': Number((plan.maturityAmount || 0).toFixed(2)),
          'RD Monthly Amount (₹)': Number((plan.monthlyAmount || 0).toFixed(2)),
          'Total Policy Amount (₹)': Number((plan.totalPaid || plan.fdAmount || c.businessAmount || 0).toFixed(2)),
          'Policy Status': String(plan.status || 'active'),

          'Commission Period': formatCommPeriod(c),
          'Payment Date': c.calculationDate ? (c.calculationDate.toDate ? c.calculationDate.toDate().toISOString().split('T')[0] : String(c.calculationDate).split('T')[0]) : '—',
          'Payment / Business Amount (₹)': Number((c.businessAmount || 0).toFixed(2)),
          'Policy Year': c.policyYear || 1,
          'Installment Number': c.installmentNumber || c.installment || 1,

          'Commission Type': String(c.commissionType || 'direct'),
          'Commission Rate (%)': Number((c.percentage || 0).toFixed(2)),
          'Gross Commission (₹)': Number(commGross.toFixed(2)),
          'Gap Commission': isGap ? 'Yes' : 'No',
          'Absorbed Lower Ranks': String(absorbedRanksText || '—'),
          'Commission Reason': String(c.compressionReason || '—'),

          'TDS 5% (₹)': Number(commTds.toFixed(2)),
          'Admin Charge 5% (₹)': Number(commAdmin.toFixed(2)),
          'Other Deductions (₹)': 0,
          'Net Payable (₹)': Number(commNet.toFixed(2))
        }
      })

      const ws2 = xlsx.utils.json_to_sheet(policyDetailsRows)
      autoFitColumns(ws2, policyDetailsRows)

      // ── SHEET 3: Commission Details ───────────────────────────────────────────
      const commDetailsRows = exportComms.map((c, idx) => {
        const isGap = c.compression === true || (c.commissionType === 'adjustment') || Boolean(c.compressionReason && c.compressionReason.includes('Vacant'))
        return {
          'Sr. No.': idx + 1,
          'Commission Entry ID': { v: String(c.id), t: 's' },
          'Commission Period': formatCommPeriod(c),
          'Agent Code': { v: String(c.sponsorCode || '—'), t: 's' },
          'Agent Name': String(c.agentName || '—'),
          'Receiving Rank': String(`${c.receivingRank || ''} (${c.receivingRankCode || ''})`),
          'Policy Number': { v: String(c.policyNumber || '—'), t: 's' },
          'Customer Name': String(c.customerName || '—'),
          Plan: productLongLabel(c),
          'Plan Code': String(c.planCode || '—'),
          'Plan Type': String(c.planType || '—'),
          'Policy Year': c.policyYear || 1,
          'Installment #': c.installmentNumber || c.installment || 1,
          'Business Amount (₹)': Number((c.businessAmount || 0).toFixed(2)),
          'Commission Rate (%)': Number((c.percentage || 0).toFixed(2)),
          'Commission Amount (₹)': Number((c.amount || 0).toFixed(2)),
          'Commission Type': String(c.commissionType || 'direct'),
          'Gap Commission': isGap ? 'Yes' : 'No',
          'Absorbed Lower Ranks': String(getAbsorbedRanksText(c) || '—'),
          'Compression Reason': String(c.compressionReason || '—'),
          'Status': String(c.status || 'unpaid'),
          'Calculation Date': c.calculationDate ? (c.calculationDate.toDate ? c.calculationDate.toDate().toISOString().split('T')[0] : String(c.calculationDate).split('T')[0]) : '—'
        }
      })

      const ws3 = xlsx.utils.json_to_sheet(commDetailsRows)
      autoFitColumns(ws3, commDetailsRows)

      // ── SHEET 4: Bank Payout ──────────────────────────────────────────────────
      const bankHeaderRows = [
        ['APEX MULTISOLUTIONS'],
        ['BANK PAYOUT INSTRUCTION / RECONCILIATION REPORT'],
        [''],
        ['Payout Month:', MONTHS[selectedMonth - 1]?.label || selectedMonth],
        ['Payout Year:', selectedYear],
        ['Generated Date:', generatedDateStr],
        [''],
        []
      ]

      const bankPayoutRows = agentSummaries.map((a, idx) => ({
        'Sr. No.': idx + 1,
        'Agent Code': { v: String(a.agentCode || '—'), t: 's' },
        'Agent Name': String(a.agentName || '—'),
        'PAN Number': { v: String(a.pan || '—'), t: 's' },
        'Account Holder Name': String(a.accountHolder || 'Bank Details Pending'),
        'Bank Name': String(a.bankName || 'Bank Details Pending'),
        'Account Number': { v: String(a.accountNumber || 'Bank Details Pending'), t: 's' },
        'IFSC Code': { v: String(a.ifsc || 'Bank Details Pending'), t: 's' },
        'Bank Branch': String(a.branch || 'Bank Details Pending'),
        'Life Business (₹)': a.lifeBusiness != null ? Number(Number(a.lifeBusiness).toFixed(2)) : '',
        'Gross Commission (₹)': Number(a.grossCommission.toFixed(2)),
        'MFA Reward (₹)': Number((a.mfaReward || 0).toFixed(2)),
        'CMD Award (₹)': Number((a.cmdAward || 0).toFixed(2)),
        'Total Gross (₹)': Number((a.grossTotal ?? a.grossCommission).toFixed(2)),
        'TDS 5% (₹)': Number(a.tds.toFixed(2)),
        'Admin Charge 5% (₹)': Number(a.adminCharge.toFixed(2)),
        'Other Deductions (₹)': 0,
        'Net Payable (₹)': Number(a.netPayable.toFixed(2)),
        'Payout ID': { v: String(a.payoutId || '—'), t: 's' },
        'Payout Period': String(`${MONTHS[selectedMonth - 1]?.label || selectedMonth} ${selectedYear}`),
        'Status': String(a.status || 'generated')
      }))

      // Append Bank Payout Totals row
      bankPayoutRows.push({
        'Sr. No.': '',
        'Agent Code': 'TOTALS',
        'Agent Name': '',
        'PAN Number': '',
        'Account Holder Name': '',
        'Bank Name': '',
        'Account Number': '',
        'IFSC Code': '',
        'Bank Branch': '',
        'Life Business (₹)': '',
        'Gross Commission (₹)': Number((totals.totalCommission ?? totalGross).toFixed(2)),
        'MFA Reward (₹)': Number((totals.totalMfa || 0).toFixed(2)),
        'CMD Award (₹)': Number((totals.totalCmd || 0).toFixed(2)),
        'Total Gross (₹)': Number(totalGross.toFixed(2)),
        'TDS 5% (₹)': Number(totalTds.toFixed(2)),
        'Admin Charge 5% (₹)': Number(totalAdmin.toFixed(2)),
        'Other Deductions (₹)': 0,
        'Net Payable (₹)': Number(totalNet.toFixed(2)),
        'Payout ID': '',
        'Payout Period': '',
        'Status': ''
      })

      const ws4 = xlsx.utils.aoa_to_sheet(bankHeaderRows)
      xlsx.utils.sheet_add_json(ws4, bankPayoutRows, { origin: 'A9' })
      autoFitColumns(ws4, bankPayoutRows)

      // ── BUILD WORKBOOK ────────────────────────────────────────────────────────
      const wb = xlsx.utils.book_new()
      xlsx.utils.book_append_sheet(wb, ws1, 'Payout Summary')
      xlsx.utils.book_append_sheet(wb, ws2, 'Policy Details')
      xlsx.utils.book_append_sheet(wb, ws3, 'Commission Details')
      xlsx.utils.book_append_sheet(wb, ws4, 'Bank Payout')

      const fileName = `APEX_PAYOUT_${monthLabel}_${selectedYear}.xlsx`
      xlsx.writeFile(wb, fileName)

      toast.success('Payout Excel exported successfully!', { id: toastId })
    } catch (err) {
      console.error('Error exporting Payout Excel:', err)
      toast.error(`Export failed: ${err.message}`, { id: toastId })
    } finally {
      setExporting(false)
    }
  }

  // Generate Payout calculation process via Supabase RPC
  const handleGeneratePayouts = async () => {
    // Guard View As Agent
    const session = JSON.parse(sessionStorage.getItem('apex_impersonation') || '{}')
    if (session?.active || session?.is_read_only) {
      toast.error('READ-ONLY: Payout generation is disabled in View As Agent mode.')
      return
    }

    setGenerating(true)
    const toastId = toast.loading('Calculating monthly Commission Bills via Supabase RPC...')
    try {
      const res = await payoutsAPI.generateMonthlyPayouts(selectedMonth, selectedYear)
      const updatedMsg = res?.payouts_updated > 0 ? ` · Updated: ${res.payouts_updated}` : ''
      const carryMsg = res?.carried_forward_entries > 0 ? ` · Carried-forward entries: ${res.carried_forward_entries}` : ''
      const skippedMsg = res?.skipped_below_threshold > 0
        ? ` · Held (< ₹100 min): ${res.skipped_below_threshold}`
        : ''
      const rewardMsg = (res?.mfa_rewards_added || res?.cmd_awards_added)
        ? ` · MFA rewards: ${res?.mfa_rewards_added || 0} · CMD awards: ${res?.cmd_awards_added || 0}`
        : ''
      toast.success(`Payout Generation Complete! Created: ${res?.payouts_created || 0}${updatedMsg}${carryMsg}${skippedMsg}${rewardMsg}`, { id: toastId })
      fetchPayouts()
    } catch (err) {
      console.error('Error generating payouts:', err)
      toast.error(`Calculation failed: ${err.message}`, { id: toastId })
    } finally {
      setGenerating(false)
    }
  }

  // Update payout status
  const handleUpdateStatus = async (payoutId, nextStatus) => {
    // Guard View As Agent
    const session = JSON.parse(sessionStorage.getItem('apex_impersonation') || '{}')
    if (session?.active || session?.is_read_only) {
      toast.error('READ-ONLY: Payout status changes are disabled in View As Agent mode.')
      return
    }

    const loader = toast.loading(`Updating payout status to ${nextStatus}...`)
    try {
      await payoutsAPI.updatePayoutStatus(payoutId, nextStatus)
      toast.success(`Payout successfully marked as ${nextStatus}!`, { id: loader })
      fetchPayouts()
    } catch (err) {
      console.error('Error updating payout status:', err)
      toast.error(`Failed to update payout status: ${err.message}`, { id: loader })
    }
  }

  return (
    <div className="mx-auto max-w-6xl space-y-6">
      {/* Title */}
      <div className="flex justify-between items-center border-b border-navy-4/50 pb-4">
        <div>
          <h2 className="font-serif text-2xl font-bold text-ink-1 tracking-tight">Commission Payout Engine</h2>
          <p className="text-xs text-ink-2">
            Generate and approve monthly Commission Bills (minimum ₹100.00 net payable threshold; earned commissions under ₹100 stay unpaid in the agent ledger and carry forward automatically to future payout cycles).
          </p>
        </div>
      </div>

      {/* Control bar */}
      <div className="card p-4 sm:p-5 bg-navy-3 border border-navy-4 flex flex-col lg:flex-row lg:items-end gap-4 justify-between">
        <div className="grid grid-cols-1 sm:flex gap-3 sm:gap-4 w-full lg:w-auto">
          <div className="w-full sm:w-44">
            <label className="label">Select Target Month</label>
            <select className="field text-xs font-semibold w-full" value={selectedMonth} onChange={e => setSelectedMonth(Number(e.target.value))}>
              {MONTHS.map(m => <option key={m.value} value={m.value}>{m.label}</option>)}
            </select>
          </div>
          <div className="w-full sm:w-32">
            <label className="label">Select Year</label>
            <select className="field text-xs font-semibold w-full" value={selectedYear} onChange={e => setSelectedYear(Number(e.target.value))}>
              {Array.from({ length: 5 }, (_, i) => new Date().getFullYear() - 2 + i).map(y => (
                <option key={y} value={y}>{y}</option>
              ))}
            </select>
          </div>
        </div>

        <div className="flex flex-wrap gap-2.5 sm:gap-3 items-center w-full lg:w-auto">
          <button 
            onClick={handleGeneratePayouts} 
            disabled={generating} 
            className="btn-gold px-4 sm:px-6 py-2.5 text-xs uppercase tracking-wider font-bold flex-1 sm:flex-initial justify-center"
          >
            {generating ? 'Calculating...' : 'Generate Commission Bills'}
          </button>

          {payoutsList.length > 0 ? (
            <button
              onClick={handleExportExcel}
              disabled={exporting}
              className="btn-dark px-4 sm:px-6 py-2.5 text-xs uppercase tracking-wider font-bold border border-gold/40 hover:border-gold text-gold flex items-center justify-center gap-2 flex-1 sm:flex-initial"
            >
              <IDoc size={16} />
              {exporting ? 'Exporting...' : 'Export Payout Excel'}
            </button>
          ) : (
            <button
              disabled
              title="No payout data available for export."
              className="btn-dark px-6 py-2.5 text-xs uppercase tracking-wider font-bold opacity-50 cursor-not-allowed border border-navy-4 text-ink-2 flex items-center gap-2"
            >
              <IDoc size={16} />
              Export Payout Excel
            </button>
          )}
        </div>
      </div>

      {/* Grid List */}
      {loading ? (
        <SkeletonTable rows={6} cols={9} />
      ) : payoutsList.length === 0 ? (
        <EmptyState 
          icon={<ICash size={24} />} 
          title="No Commission Bills" 
          message="Run payout generation to compute commissions for this month. (No payout data available for export.)"
        />
      ) : (
        <div className="card p-5 space-y-4">
          <div className="flex justify-between items-center">
            <h3 className="text-sm font-bold uppercase tracking-wider text-gold-tan">
              Payout Batch Summary ({payoutsList.length} Agents)
            </h3>
          </div>

          <div className="table-wrap">
            <table className="tbl text-xs">
              <thead>
                <tr>
                  <th>Agent Details</th>
                  <th>Bank Details</th>
                  <th>Entries</th>
                  <th>Commission</th>
                  <th>MFA Reward</th>
                  <th>CMD Award</th>
                  <th className="text-red-400">TDS (5%)</th>
                  <th className="text-red-400">Admin (5%)</th>
                  <th className="text-gold">Net Payable</th>
                  <th>Status</th>
                  <th className="text-right">Actions</th>
                </tr>
              </thead>
              <tbody>
                {payoutsList.map(p => {
                  const u = usersMap[p.agentId] || {}
                  const bank = u.bankDetails || {}
                  const hasBankDetails = Boolean(bank.bankName?.trim() && bank.accountNumber?.trim() && bank.ifscCode?.trim())

                  return (
                    <tr key={p.id}>
                      <td>
                        <span className="font-semibold text-ink-1 block">{u.name || p.agentName || '—'}</span>
                        <span className="text-[10px] text-ink-2 font-mono">
                          Code: {u.sponsorCode || p.agentCode || '—'} | PAN: {u.pan || u.panNumber || p.panNumber || '—'}
                        </span>
                        {p.lifeBusiness != null && (
                          <span className="block text-[10px] text-ink-2">Life Business: <span className="font-semibold text-ink-1">{formatINR(p.lifeBusiness)}</span></span>
                        )}
                      </td>
                      <td>
                        {hasBankDetails ? (
                          <div className="text-[11px] leading-tight space-y-0.5">
                            <div className="font-semibold text-ink-1">{bank.bankName}</div>
                            <div className="font-mono text-ink-2 text-[10px]">A/C: {bank.accountNumber} | IFSC: {bank.ifscCode}</div>
                            <div className="text-[10px] text-ink-2">Branch: {bank.branch || '—'}</div>
                          </div>
                        ) : (
                          <span className="inline-block px-2 py-0.5 text-[10px] font-bold bg-amber-500/15 text-amber-400 border border-amber-500/30 rounded">
                            Bank Details Pending
                          </span>
                        )}
                      </td>
                      <td className="font-mono text-ink-1 font-bold">{p.policiesCount}</td>
                      <td className="text-ink-1 font-semibold">{formatINR(p.commissionAmount ?? getPayoutGross(p))}</td>
                      <td className={p.mfaAmount > 0 ? 'text-ok font-semibold' : 'text-ink-2'}>{p.mfaAmount > 0 ? formatINR(p.mfaAmount) : '—'}</td>
                      <td className={p.cmdAmount > 0 ? 'text-ok font-semibold' : 'text-ink-2'}>{p.cmdAmount > 0 ? formatINR(p.cmdAmount) : '—'}</td>
                      <td className="text-red-400 font-semibold">{formatINR(getPayoutTds(p))}</td>
                      <td className="text-red-400 font-semibold">{formatINR(getPayoutAdminCharge(p))}</td>
                      <td className="text-gold font-bold text-sm">{formatINR(getPayoutNet(p))}</td>
                      <td>
                        <StatusBadge status={p.status} />
                      </td>
                      <td className="text-right space-x-2">
                        <Link 
                          to={`/admin/commission-bill/${p.id}`} 
                          className="btn-dark py-1 px-3 text-[10px] uppercase font-bold"
                        >
                          View Bill
                        </Link>
                        {p.status === 'generated' && (
                          <button 
                            onClick={() => handleUpdateStatus(p.id, 'approved')} 
                            className="btn-gold py-1 px-3 text-[10px] uppercase font-bold"
                          >
                            Approve
                          </button>
                        )}
                        {p.status === 'approved' && (
                          <button 
                            onClick={() => handleUpdateStatus(p.id, 'paid')} 
                            className="btn-ok py-1 px-3 text-[10px] uppercase font-bold bg-ok text-white rounded hover:bg-ok/80"
                          >
                            Mark Paid
                          </button>
                        )}
                        {p.status === 'paid' && (
                          <span className="text-[10px] text-ink-2 italic font-medium block mt-1">
                            Paid {p.paidDate ? fmtDate(p.paidDate) : ''}
                          </span>
                        )}
                      </td>
                    </tr>
                  )
                })}
              </tbody>
            </table>
          </div>
        </div>
      )}
    </div>
  )
}
