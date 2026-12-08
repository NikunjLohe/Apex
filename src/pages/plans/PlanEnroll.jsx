import { useEffect, useMemo, useState } from 'react'
import { useForm } from 'react-hook-form'
import { zodResolver } from '@hookform/resolvers/zod'
import { useNavigate, useParams } from 'react-router-dom'
import { format } from 'date-fns'
import toast from 'react-hot-toast'
import { useAuth } from '../../contexts/AuthContext'
import { getCustomer } from '../../lib/customers'
import { getPlansMaster } from '../../lib/supabase/masterData'
import { planSchema } from '../../lib/schemas'
import { createPlan } from '../../lib/plans'
import { computePlan } from '../../lib/calc'
import { useRanks } from '../../contexts/RanksContext'
import { formatINR, fmtDate } from '../../utils/format'
import EmptyState from '../../components/ui/EmptyState'
import { SkeletonForm } from '../../components/ui/LoadingSkeleton'
import { PRODUCT_LIST, getProduct, resolveInternalPlanCode, productLongLabel } from '../../data/products'

export default function PlanEnroll() {
  const { id } = useParams()
  const navigate = useNavigate()
  const { profile } = useAuth()
  const { config } = useRanks()

  const [customer, setCustomer] = useState(null)
  const [plansMasterData, setPlansMasterData] = useState([])
  const [loading, setLoading] = useState(true)
  const [plansMasterLoading, setPlansMasterLoading] = useState(true)
  const [submitting, setSubmitting] = useState(false)

  useEffect(() => {
    let mounted = true
    setLoading(true)

    getCustomer(id)
      .then((data) => {
        if (!mounted) return
        setCustomer(data)
        setLoading(false)
      })
      .catch((err) => {
        if (!mounted) return
        console.error('[PlanEnroll] Failed to load customer:', err)
        setCustomer(null)
        setLoading(false)
      })

    setPlansMasterLoading(true)
    getPlansMaster()
      .then((data) => {
        if (!mounted) return
        setPlansMasterData(data || [])
        setPlansMasterLoading(false)
      })
      .catch((err) => {
        if (!mounted) return
        console.error('[PlanEnroll] Failed to load plans_master:', err)
        setPlansMasterData([])
        setPlansMasterLoading(false)
      })

    return () => { mounted = false }
  }, [id])

  const activePlans = useMemo(() => {
    return (plansMasterData || []).filter(p => (p.status || 'active').toLowerCase() !== 'inactive')
  }, [plansMasterData])

  const defaultPlanCode = useMemo(() => {
    return activePlans[0]?.code || 'RD-3Y'
  }, [activePlans])

  const { register, handleSubmit, watch, setValue, formState: { errors } } = useForm({
    resolver: zodResolver(planSchema),
    defaultValues: { productCode: 'JJMWP', tenureYears: 3, type: defaultPlanCode, startDate: format(new Date(), 'yyyy-MM-dd'), paymentDate: 1 },
  })

  const productCode = watch('productCode')
  const tenureYears = Number(watch('tenureYears'))
  const selectedProduct = getProduct(productCode) || PRODUCT_LIST[0]

  // Keep tenure within the product's allowed list
  useEffect(() => {
    if (!selectedProduct.tenures.includes(tenureYears)) {
      setValue('tenureYears', selectedProduct.tenures.includes(3) ? 3 : selectedProduct.tenures[0])
    }
  }, [selectedProduct, tenureYears, setValue])

  // Resolve the internal plan code (RD/FD/PENS + years) used by all calculations
  useEffect(() => {
    try {
      setValue('type', resolveInternalPlanCode(selectedProduct.code, tenureYears, activePlans))
    } catch {
      // tenure is corrected by the effect above
    }
  }, [selectedProduct, tenureYears, activePlans, setValue])

  const type = watch('type')
  const monthlyAmount = watch('monthlyAmount')
  const fdAmount = watch('fdAmount')
  const startDate = watch('startDate')

  const selectedPlanObj = useMemo(() => {
    return activePlans.find(p => p.code === type)
  }, [activePlans, type])

  const rd = useMemo(() => {
    if (!selectedPlanObj) return String(type).toUpperCase().startsWith('RD')
    return (selectedPlanObj.type || 'RD').toUpperCase() === 'RD'
  }, [selectedPlanObj, type])

  const preview = useMemo(() => {
    try {
      return computePlan({
        type,
        monthlyAmount: Number(monthlyAmount) || 0,
        fdAmount: Number(fdAmount) || 0,
        startDate: startDate ? new Date(startDate) : new Date(),
        ranksConfig: config,
      })
    } catch {
      return null
    }
  }, [type, monthlyAmount, fdAmount, startDate, config])

  if (loading || plansMasterLoading) return <div className="mx-auto max-w-3xl"><SkeletonForm fields={4} /></div>
  if (!customer) return <EmptyState title="Customer not found" />

  const onSubmit = async (form) => {
    setSubmitting(true)
    const tId = toast.loading('Creating plan…')
    try {
      const selectedPlan = activePlans.find(p => p.code === form.type)
      const isPens = String(form.type).toUpperCase().startsWith('PENS') || selectedPlan?.type === 'PENS'
      const enrichedForm = {
        ...form,
        policyYear: Number(form.tenureYears) || form.policyYear,
        planType: isPens ? 'PENS' : (selectedPlan?.type || (form.type.startsWith('RD') ? 'RD' : 'FD'))
      }
      const { planAccountNumber } = await createPlan({
        form: enrichedForm,
        customer,
        agent: { uid: profile?.uid, name: profile?.name, branchId: profile?.branchId },
        ranksConfig: config,
      })
      toast.success(`Plan created · ${planAccountNumber}`, { id: tId })
      navigate(`/customers/${id}`)
    } catch (e) {
      toast.error(e.message || 'Could not create plan', { id: tId })
    } finally {
      setSubmitting(false)
    }
  }

  return (
    <div className="mx-auto grid max-w-4xl gap-5 lg:grid-cols-[1fr,320px]">
      <form onSubmit={handleSubmit(onSubmit)} className="space-y-5" noValidate>
        <div className="card p-5">
          <p className="mb-1 text-sm text-ink-2">Enrolling</p>
          <p className="font-semibold text-ink-1">{customer.name} <span className="font-mono text-xs text-gold">· {customer.accountNumber}</span></p>
        </div>

        <div className="card space-y-4 p-5">
          <div>
            <label className="label">Plan *</label>
            <select className="field text-xs" {...register('productCode')}>
              {PRODUCT_LIST.map((p) => (
                <option key={p.code} value={p.code}>{p.name} ({p.code}) — {p.categoryLabel}</option>
              ))}
            </select>
          </div>
          <div>
            <label className="label">Tenure *</label>
            <select className="field text-xs" {...register('tenureYears')}>
              {selectedProduct.tenures.map((y) => (
                <option key={y} value={y}>{y} {y === 1 ? 'Year' : 'Years'}{selectedProduct.category === 'RD' ? ` (${y * 12} Months)` : ''}</option>
              ))}
            </select>
            <input type="hidden" {...register('type')} />
            {errors.type && <p className="err">{errors.type.message}</p>}
          </div>

          {rd ? (
            <div className="grid gap-4 sm:grid-cols-2">
              <div>
                <label className="label">Monthly Installment * (min ₹500)</label>
                <input type="number" className="field" min={500} step={100} {...register('monthlyAmount')} />
                {errors.monthlyAmount && <p className="err">{errors.monthlyAmount.message}</p>}
              </div>
              <div>
                <label className="label">Payment Day * (1–28)</label>
                <input type="number" className="field" min={1} max={28} {...register('paymentDate')} />
                {errors.paymentDate && <p className="err">{errors.paymentDate.message}</p>}
              </div>
            </div>
          ) : (
            <div>
              <label className="label">Lump Sum Amount * (min ₹5,000)</label>
              <input type="number" className="field" min={5000} step={500} {...register('fdAmount')} />
              {errors.fdAmount && <p className="err">{errors.fdAmount.message}</p>}
            </div>
          )}

          <div>
            <label className="label">Start Date *</label>
            <input type="date" className="field" {...register('startDate')} />
            {errors.startDate && <p className="err">{errors.startDate.message}</p>}
          </div>
        </div>

        <div className="flex justify-end gap-2">
          <button type="button" onClick={() => navigate(`/customers/${id}`)} className="btn-ghost">Cancel</button>
          <button type="submit" disabled={submitting} className="btn-gold">{submitting ? 'Creating…' : 'Create Plan'}</button>
        </div>
      </form>

      {/* Preview */}
      <div className="lg:sticky lg:top-20 lg:self-start">
        <div className="card p-5">
          <h3 className="mb-4 text-sm font-bold uppercase tracking-wider text-gold">Plan Summary</h3>
          {preview ? (
            <dl className="space-y-2.5 text-sm">
              <Row k="Plan" v={productLongLabel({ planCode: type, productCode: selectedProduct.code })} />
              {rd ? <Row k="Monthly" v={formatINR(monthlyAmount || 0)} /> : <Row k="Amount" v={formatINR(fdAmount || 0)} />}
              <Row k="Start" v={fmtDate(preview.startDate)} />
              <Row k="Maturity" v={fmtDate(preview.maturityDate)} />
              <Row k="Installments" v={preview.totalInstallments} />
              <Row k="Rate" v={`${preview.ratePct.toFixed(2)}% p.a.`} />
              <div className="my-2 border-t border-navy-4" />
              <Row k="Maturity Amount" v={formatINR(preview.maturityAmount)} highlight />
            </dl>
          ) : (
            <p className="text-sm text-ink-2">Fill the form to preview.</p>
          )}
        </div>
      </div>
    </div>
  )
}

function Row({ k, v, highlight }) {
  return (
    <div className="flex items-center justify-between gap-3">
      <dt className="text-ink-2">{k}</dt>
      <dd className={highlight ? 'text-lg font-bold text-gold' : 'font-medium text-ink-1'}>{v}</dd>
    </div>
  )
}
