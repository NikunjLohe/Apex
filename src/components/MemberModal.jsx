import { useMemo, useRef, useState, useEffect } from 'react'
import { useForm } from 'react-hook-form'
import { zodResolver } from '@hookform/resolvers/zod'
import toast from 'react-hot-toast'
import { where } from 'firebase/firestore'
import { Link } from 'react-router-dom'
import { useAuth } from '../contexts/AuthContext'
import { useCollection, fetchCollection, useDoc } from '../hooks/useFirestore'
import { memberSchema } from '../lib/schemas'
import { createMember, updateMember } from '../lib/admin'
import { useRanks } from '../contexts/RanksContext'
import { fmtDate, formatINR } from '../utils/format'
import RankBadge from './ui/RankBadge'
import StatusBadge from './ui/StatusBadge'
import ConfirmDialog from './ui/ConfirmDialog'
import { SkeletonTable, SkeletonStats } from './ui/LoadingSkeleton'
import { IClose, ICash, ITrophy, IShield } from './ui/icons'
import { computeEarnings } from '../lib/earnings'
import { cmdAPI } from '../lib/supabase'
import {
  getCurrentIstFinancialYear,
  getFinancialYearBounds,
  isClosedCmdFinancialYear,
  isFutureCmdFinancialYear,
} from '../lib/cmd'

const CMD_STATUS_META = {
  achieved: { label: 'Achieved', cls: 'bg-ok/15 text-ok border-ok/30' },
  in_progress: { label: 'In Progress', cls: 'bg-gold-1/15 text-gold-1 border-gold-1/30' },
  not_achieved: { label: 'Not Achieved', cls: 'bg-red-500/10 text-red-400 border-red-500/30' },
  not_applicable: { label: 'Not Applicable', cls: 'bg-navy-2 text-ink-2 border-navy-4' },
}

export default function MemberModal({ modal, branches, members, settings, fyStartYear, onClose }) {
  const { profile } = useAuth()
  const isSuperAdmin = profile?.isSuperAdmin === true

  const { config, nextRank, getRank } = useRanks()
  const RANKS = config.RANKS
  const isEdit = modal.mode === 'edit'
  const m = modal.member
  const [saving, setSaving] = useState(false)
  const submitLockRef = useRef(false)
  const [activeTab, setActiveTab] = useState('performance') // 'performance' | 'profile' | 'edit'
  const [createdAgent, setCreatedAgent] = useState(null)

  // Performance data states
  const [ownPlans, setOwnPlans] = useState([])
  const [ownPayments, setOwnPayments] = useState([])
  const [downlinePlans, setDownlinePlans] = useState([])
  const [statsLoading, setStatsLoading] = useState(true)

  // Authoritative Annual CMD Awards preview state (Indian Financial Year ledger)
  const istFy = useMemo(() => getCurrentIstFinancialYear(), [])
  const [selectedCmdFy, setSelectedCmdFy] = useState(() => Number(fyStartYear) || istFy.fyStartYear)
  const [cmdData, setCmdData] = useState(null)
  const [cmdLoading, setCmdLoading] = useState(false)
  const [cmdError, setCmdError] = useState(null)
  const [cmdRetryTick, setCmdRetryTick] = useState(0)

  const cmdAgentProfile = useMemo(() => {
    if (!m?.id) return null
    return {
      id: m.id,
      name: m.name,
      sponsorCode: m.sponsorCode,
      rank: m.rank,
      status: m.status,
      role: m.role,
      isAdmin: m.isAdmin,
      isSuperAdmin: m.isSuperAdmin,
    }
  }, [m?.id, m?.name, m?.sponsorCode, m?.rank, m?.status, m?.role, m?.isAdmin, m?.isSuperAdmin])

  useEffect(() => {
    setSelectedCmdFy(Number(fyStartYear) || istFy.fyStartYear)
  }, [m?.id, fyStartYear, istFy.fyStartYear])

  const initialSponsorCode = useMemo(() => {
    if (isEdit) {
      if (!m?.referredBy || !members) return ''
      return members.find(u => u.id === m.referredBy)?.sponsorCode || ''
    } else {
      return ''
    }
  }, [isEdit, m?.referredBy, members])

  const initialRank = useMemo(() => {
    if (isEdit) return m?.rank || 1
    // For agents recruiting, default to Rank 1 (AO) since it is below all other ranks
    return 1
  }, [isEdit, m?.rank])

  const { register, handleSubmit, watch, setValue, formState: { errors } } = useForm({
    resolver: zodResolver(memberSchema),
    defaultValues: {
      name: m?.name || '',
      email: m?.email || '',
      phone: m?.phone || '',
      rank: initialRank,
      branchId: m?.branchId || (!isSuperAdmin ? profile?.branchId || '' : ''),
      isSuperAdmin: m?.isSuperAdmin || false,
      status: m?.status || 'active',
      referredBy: m?.referredBy || (!isSuperAdmin ? profile?.uid || '' : ''),
      sponsorCode: m?.sponsorCode || '',
      password: '',
      address: m?.address || '',
      dob: m?.dob || '',
      sponsorCodeInput: initialSponsorCode,
      panNumber: m?.panNumber || '',
    },
  })

  const sponsorCodeInputVal = watch('sponsorCodeInput')

  // Fetch performance data if in edit mode
  useEffect(() => {
    if (!isEdit || !m?.id) {
      setStatsLoading(false)
      return
    }
    let cancelled = false
      ; (async () => {
        try {
          setStatsLoading(true)
          const plansData = await fetchCollection('plans', [where('agentId', '==', m.id)])
          const paymentsData = await fetchCollection('payments', [where('agentId', '==', m.id)])

          // Fetch downline plans
          const downlineUsers = await fetchCollection('users', [where('referredBy', '==', m.id)])
          const dlIds = downlineUsers.map((d) => d.id).slice(0, 10)
          let dlPlansData = []
          if (dlIds.length > 0) {
            dlPlansData = await fetchCollection('plans', [where('agentId', 'in', dlIds)])
          }

          if (!cancelled) {
            setOwnPlans(plansData)
            setOwnPayments(paymentsData)
            setDownlinePlans(dlPlansData)
          }
        } catch (e) {
          console.error('Error fetching member details:', e)
        } finally {
          if (!cancelled) setStatsLoading(false)
        }
      })()
    return () => { cancelled = true }
  }, [isEdit, m?.id])

  // Fetch authoritative Annual CMD Awards ledger data for selected/current FY (read-only, no sync writes)
  useEffect(() => {
    if (!isEdit || !cmdAgentProfile?.id) {
      setCmdData(null)
      setCmdError(null)
      setCmdLoading(false)
      return
    }
    let cancelled = false
    setCmdLoading(true)
    setCmdError(null)

    cmdAPI
      .getAgentCmdDashboardData({
        agentProfile: cmdAgentProfile,
        fyStartYear: selectedCmdFy,
        autoSync: false,
      })
      .then((res) => {
        if (!cancelled) setCmdData(res || null)
      })
      .catch((err) => {
        console.error('[MemberModal] CMD ledger load error:', err)
        if (!cancelled) {
          setCmdData(null)
          setCmdError(err?.message || 'Could not load CMD Annual Awards data.')
        }
      })
      .finally(() => {
        if (!cancelled) setCmdLoading(false)
      })

    return () => {
      cancelled = true
    }
  }, [isEdit, cmdAgentProfile, selectedCmdFy, cmdRetryTick])

  const cmdFyBounds = useMemo(() => getFinancialYearBounds(selectedCmdFy), [selectedCmdFy])
  const cmdFyOptions = useMemo(() => {
    const set = new Set([istFy.fyStartYear - 1, istFy.fyStartYear, istFy.fyStartYear + 1, selectedCmdFy])
    ;(cmdData?.history || []).forEach((h) => {
      if (h?.fyStartYear) set.add(Number(h.fyStartYear))
    })
    return Array.from(set).sort((a, b) => b - a)
  }, [cmdData?.history, istFy.fyStartYear, selectedCmdFy])
  const cmdRecord = cmdData?.currentRecord || null
  const cmdIsClosed = isClosedCmdFinancialYear(selectedCmdFy)
  const cmdIsFuture = isFutureCmdFinancialYear(selectedCmdFy)
  const cmdIsLocked = Boolean(cmdData?.periodLocked || cmdRecord?.isLocked || cmdIsClosed)
  const cmdStatusMeta = CMD_STATUS_META[cmdRecord?.status] || CMD_STATUS_META.in_progress
  const cmdProgressPct = Math.max(0, Math.min(100, Number(cmdRecord?.achievementPct || 0)))

  const model = useMemo(() => {
    if (!isEdit || statsLoading) return null
    return computeEarnings({
      rank: m?.rank || 1,
      ownPlans,
      payments: ownPayments,
      downlinePlans,
      ranksConfig: config,
    })
  }, [isEdit, statsLoading, m?.rank, ownPlans, ownPayments, downlinePlans, config])

  const sortedPayments = useMemo(() => {
    return [...ownPayments].sort((a, b) => new Date(b.paidDate) - new Date(a.paidDate)).slice(0, 5)
  }, [ownPayments])

  const branchName = (bid) => branches.find((b) => b.id === bid)?.name || '—'
  const memberName = (uid) => members.find((x) => x.id === uid)?.name || '—'

  const selectedSponsor = useMemo(() => {
    // If blank: Super Admin has no sponsor, Agent defaults to themselves
    if (!sponsorCodeInputVal?.trim()) {
      if (!isSuperAdmin && profile) return profile  // agent defaults to self
      return null
    }
    if (!members) return null
    const clean = sponsorCodeInputVal.trim().toUpperCase()
    return members.find(u => u.sponsorCode?.toUpperCase() === clean) || null
  }, [sponsorCodeInputVal, members, isSuperAdmin, profile])

  const cannotRecruit = useMemo(() => {
    return selectedSponsor && Number(selectedSponsor.rank) === 1
  }, [selectedSponsor])

  // Filter allowed ranks
  const activeRanks = useMemo(() => {
    let list = RANKS.filter(r => r.status !== 'inactive' || r.rank === m?.rank)
    if (selectedSponsor) {
      // Ranks strictly below the effective sponsor's rank
      list = list.filter(r => r.rank < selectedSponsor.rank || r.rank === m?.rank)
    } else if (isEdit && isSuperAdmin) {
      // Super Admin editing a root agent (no sponsor) can keep or assign any active rank
    } else if (isEdit && m?.rank) {
      list = list.filter(r => r.rank === m.rank)
    } else if (!isEdit && isSuperAdmin) {
      // Super Admin no sponsor → all ranks for root agent
    } else {
      return []
    }
    return list
  }, [RANKS, m?.rank, selectedSponsor, isEdit, isSuperAdmin])

  const currentRank = watch('rank')

  useEffect(() => {
    if (isEdit || !activeRanks.length) return
    const isRankAllowed = activeRanks.some((r) => Number(r.rank) === Number(currentRank))
    if (!isRankAllowed) {
      setValue('rank', activeRanks[0].rank)
    }
  }, [isEdit, activeRanks, currentRank, setValue])

  const onInvalid = (fieldErrors) => {
    const firstErr = Object.values(fieldErrors || {}).find((err) => err?.message)
    toast.error(firstErr?.message || 'Please check the highlighted form fields.')
  }

  const submit = async (form) => {
    if (saving || submitLockRef.current) return
    submitLockRef.current = true
    setSaving(true)
    let createdSuccessfully = false
    try {
      // Enforce PAN uppercase
      if (form.panNumber) form.panNumber = form.panNumber.toUpperCase()

      // Frontend Uniqueness Checks
      if (form.panNumber) {
        const panDup = (members || []).find(u => u.panNumber === form.panNumber)
        if (panDup && (!isEdit || panDup.id !== m.id)) {
          toast.error('PAN number is already registered to another agent')
          setSaving(false)
          return
        }
      }

      // Agent ID uniqueness check (when entering manual Agent ID)
      if (form.sponsorCode && form.sponsorCode.trim()) {
        const cleanAgentId = form.sponsorCode.trim().toUpperCase()
        const agentIdDup = (members || []).find(u => u.sponsorCode?.toUpperCase() === cleanAgentId)
        if (agentIdDup && (!isEdit || agentIdDup.id !== m.id)) {
          toast.error(`Agent ID "${cleanAgentId}" is already assigned to another agent`)
          setSaving(false)
          return
        }
        form.sponsorCode = cleanAgentId
      }

      const phoneDup = (members || []).find(u => u.phone === form.phone)
      if (phoneDup && (!isEdit || phoneDup.id !== m.id)) {
        toast.error('Phone number is already registered to another agent')
        setSaving(false)
        return
      }

      if (form.email && form.email.trim()) {
        const emailDup = (members || []).find(u => u.email?.toLowerCase() === form.email.trim().toLowerCase())
        if (emailDup && (!isEdit || emailDup.id !== m.id)) {
          toast.error('Email address is already registered to another agent')
          setSaving(false)
          return
        }
      }

      // Sponsor lookup & hierarchy rules enforcement
      let finalReferredBy = null
      const sponsorCodeInput = form.sponsorCodeInput?.trim()
      if (!sponsorCodeInput) {
        if (isSuperAdmin) {
          // Super Admin + blank = root agent, no sponsor
          finalReferredBy = null
        } else {
          // Agent + blank = recruit directly under themselves
          finalReferredBy = profile?.uid || null
        }
      } else {
        if (isEdit && sponsorCodeInput.toUpperCase() === m.sponsorCode?.toUpperCase()) {
          toast.error('Agent cannot sponsor themselves')
          setSaving(false)
          return
        }
        const sponsorObj = (members || []).find(u => u.sponsorCode?.toUpperCase() === sponsorCodeInput.toUpperCase())
        if (!sponsorObj) {
          toast.error('Invalid Sponsor ID: Sponsor agent does not exist')
          setSaving(false)
          return
        }
        if (Number(sponsorObj.rank) === 1) {
          toast.error('This sponsor cannot recruit new members')
          setSaving(false)
          return
        }
        finalReferredBy = sponsorObj.id
      }

      form.referredBy = finalReferredBy

      // Frontend Sponsor Rank restriction (enforce on creation or when rank/sponsor changes)
      const rankOrSponsorChanged =
        !isEdit ||
        Number(form.rank) !== Number(m?.rank) ||
        (finalReferredBy || null) !== (m?.referredBy || null)

      if (finalReferredBy && rankOrSponsorChanged) {
        const sponsorObj = (members || []).find(u => u.id === finalReferredBy)
        if (sponsorObj && !sponsorObj.isSuperAdmin) {
          const sponsorRank = Number(sponsorObj.rank || 1)
          const recruitRank = Number(form.rank)
          if (recruitRank >= sponsorRank) {
            toast.error(`Recruitment Rank Violation: Allowed ranks are only below Rank ${sponsorRank}`)
            setSaving(false)
            return
          }
        }
      }

      const cleanForm = { ...form }
      delete cleanForm.sponsorCodeInput
      cleanForm.branchId = cleanForm.branchId && String(cleanForm.branchId).trim() ? String(cleanForm.branchId).trim() : null
      cleanForm.referredBy = finalReferredBy || null

      if (isEdit) {
        if (!isSuperAdmin || Boolean(cleanForm.isSuperAdmin) === Boolean(m?.isSuperAdmin)) {
          delete cleanForm.isSuperAdmin
        }
        await updateMember(m.id, cleanForm)
        toast.success('Member updated')
        onClose()
      } else {
        const trimmedPassword = (form.password || '').trim()
        const tempPassword = trimmedPassword || `Apex@${Math.floor(1000 + Math.random() * 9000)}`
        const { uid: newUid, sponsorCode: newSponsorCode, email: createdEmail } = await createMember(cleanForm, tempPassword)

        const generatedEmail = createdEmail || (cleanForm.email ? cleanForm.email.trim().toLowerCase() : `${newSponsorCode.toLowerCase()}@apex.local`)

        createdSuccessfully = true
        setCreatedAgent({
          id: newUid,
          name: form.name,
          sponsorCode: newSponsorCode,
          email: generatedEmail,
          password: tempPassword,
          phone: form.phone
        })
      }
    } catch (e) {
      toast.error(e.message || 'Could not save member')
    } finally {
      if (!createdSuccessfully) {
        submitLockRef.current = false
        setSaving(false)
      }
    }
  }

  // Credentials success modal popup
  if (createdAgent) {
    const loginUrl = window.location.origin
    const cleanPhone = (createdAgent.phone || '').replace(/\D/g, '')
    const formattedPhone = cleanPhone.length === 10 ? `91${cleanPhone}` : cleanPhone
    const whatsappMessage = `*Welcome to Apex Multisolutions!*

Dear *${createdAgent.name}*,

Your agent account has been created successfully. Here are your official login credentials:

━━━━━━━━━━━━━━━━━━━
👤 *Agent ID (Login Code):* ${createdAgent.sponsorCode}
📧 *Login Email:* ${createdAgent.email}
🔑 *Password:* ${createdAgent.password}
🌐 *Portal URL:* ${loginUrl}
━━━━━━━━━━━━━━━━━━━

Please log in to your performance portal using your Agent ID or Email with the temporary password provided above.

_Welcome to the Apex Family!_`
    const encoded = encodeURIComponent(whatsappMessage)
    const whatsappUrl = `https://wa.me/${formattedPhone}?text=${encoded}`

    const handleCopy = () => {
      const credentialsText = `Apex Multisolutions Agent Credentials:\nAgent Name: ${createdAgent.name}\nAgent ID: ${createdAgent.sponsorCode}\nLogin Email: ${createdAgent.email}\nPassword: ${createdAgent.password}\nPortal URL: ${loginUrl}`
      navigator.clipboard.writeText(credentialsText).catch(err => {
        console.warn('Clipboard write failed:', err)
      })
      toast.success('Credentials copied to clipboard!')
    }

    const handleWhatsApp = () => {
      window.open(whatsappUrl, '_blank')
    }

    const handleFinish = () => {
      setCreatedAgent(null)
      onClose()
    }

    return (
      <div className="fixed inset-0 z-50 flex items-start sm:items-center justify-center p-3 sm:p-4 bg-navy-1/80 backdrop-blur-sm animate-fade-in overflow-y-auto">
        <div className="card relative z-10 w-full max-w-md p-4 sm:p-6 border border-navy-4 space-y-4 shadow-2xl my-auto max-h-[92dvh] overflow-y-auto">
          <div className="flex items-center justify-between gap-2 border-b border-navy-4/50 pb-3">
            <h3 className="text-base sm:text-lg font-bold text-ink-1 flex items-center gap-2">
              <span className="flex h-7 w-7 shrink-0 items-center justify-center rounded-full bg-emerald-500/20 text-emerald-400 text-sm font-bold">✓</span>
              Agent Onboarded Successfully
            </h3>
            <button type="button" onClick={handleFinish} className="flex h-8 w-8 shrink-0 items-center justify-center rounded text-ink-2 hover:text-ink-1">
              ✕
            </button>
          </div>

          <p className="text-xs text-ink-2 leading-relaxed">
            New agent account created and registered in the authentication system. Share login credentials directly with the agent:
          </p>

          <div className="bg-navy-2 border border-navy-4 p-4 rounded-card space-y-2.5 text-xs">
            <div>
              <span className="block text-[10px] text-ink-2 font-mono uppercase tracking-wider">Agent Name</span>
              <span className="text-ink-1 font-semibold text-sm">{createdAgent.name}</span>
            </div>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-2 pt-1 border-t border-navy-4/40">
              <div>
                <span className="block text-[10px] text-ink-2 font-mono uppercase tracking-wider">Agent ID (Login Code)</span>
                <span className="text-gold font-bold font-mono text-sm">{createdAgent.sponsorCode}</span>
              </div>
              <div>
                <span className="block text-[10px] text-ink-2 font-mono uppercase tracking-wider">WhatsApp Phone</span>
                <span className="text-ink-1 font-mono">{createdAgent.phone || '—'}</span>
              </div>
            </div>
            <div className="pt-1 border-t border-navy-4/40">
              <span className="block text-[10px] text-ink-2 font-mono uppercase tracking-wider">Login Email</span>
              <span className="text-ink-1 font-bold font-mono">{createdAgent.email}</span>
            </div>
            <div className="pt-1 border-t border-navy-4/40">
              <span className="block text-[10px] text-ink-2 font-mono uppercase tracking-wider">Initial Password</span>
              <span className="text-amber-400 font-bold font-mono text-sm select-all bg-navy-3 px-2 py-0.5 rounded border border-navy-4 inline-block mt-0.5">
                {createdAgent.password}
              </span>
            </div>
          </div>

          {/* Primary Action: Direct WhatsApp Dispatch */}
          <div className="space-y-2 pt-1">
            <button
              type="button"
              onClick={handleWhatsApp}
              className="w-full flex items-center justify-center gap-2 py-3 px-4 rounded-card bg-[#25D366] hover:bg-[#1EBE5D] text-white font-bold text-sm shadow-md transition-all active:scale-[0.99] cursor-pointer"
            >
              <svg className="w-5 h-5 fill-current" viewBox="0 0 24 24">
                <path d="M.057 24l1.687-6.163c-1.041-1.804-1.588-3.849-1.587-5.946.003-6.556 5.338-11.891 11.893-11.891 3.181.001 6.167 1.24 8.413 3.488 2.245 2.248 3.481 5.236 3.48 8.414-.003 6.557-5.338 11.892-11.893 11.892-1.99-.001-3.951-.5-5.688-1.448l-6.305 1.654zm6.597-3.807c1.676.995 3.276 1.591 5.392 1.592 5.448 0 9.886-4.434 9.889-9.885.002-5.462-4.415-9.89-9.881-9.892-5.452 0-9.887 4.434-9.889 9.884-.001 2.225.651 3.891 1.746 5.634l-.999 3.648 3.742-.981zm11.387-5.464c-.074-.124-.272-.198-.57-.347-.297-.149-1.758-.868-2.031-.967-.272-.099-.47-.149-.669.149-.198.297-.768.967-.941 1.165-.173.198-.347.223-.644.074-.297-.149-1.255-.462-2.39-1.475-.883-.788-1.48-1.761-1.653-2.059-.173-.297-.018-.458.13-.606.134-.133.297-.347.446-.521.151-.172.2-.296.3-.495.099-.198.05-.372-.025-.521-.075-.148-.669-1.611-.916-2.206-.242-.579-.487-.501-.669-.51l-.57-.01c-.198 0-.52.074-.792.372s-1.04 1.016-1.04 2.479 1.065 2.876 1.213 3.074c.149.198 2.095 3.2 5.076 4.487.709.306 1.263.489 1.694.626.712.226 1.36.194 1.872.118.571-.085 1.758-.719 2.006-1.413.248-.695.248-1.29.173-1.414z" />
              </svg>
              <span>Send Credentials on WhatsApp</span>
            </button>

            <div className="flex flex-col sm:flex-row gap-2">
              <button
                type="button"
                onClick={handleCopy}
                className="btn-ghost flex-1 py-2 text-xs font-semibold uppercase tracking-wider border border-navy-4"
              >
                📋 Copy Credentials
              </button>
              <button
                type="button"
                onClick={handleFinish}
                className="btn-primary flex-1 py-2 text-xs font-semibold uppercase tracking-wider"
              >
                Done
              </button>
            </div>
          </div>
        </div>
      </div>
    )
  }

  // Adding a member: render the standard ConfirmDialog modal
  if (!isEdit) {
    return (
      <ConfirmDialog
        open
        title="Add member"
        confirmLabel="Create"
        loading={saving}
        confirmDisabled={cannotRecruit || (sponsorCodeInputVal?.trim() && !selectedSponsor)}
        onConfirm={handleSubmit(submit, onInvalid)}
        onClose={onClose}
      >
        <form className="mt-3 space-y-2" onSubmit={handleSubmit(submit, onInvalid)} autoComplete="off">
          {/* Fake fields to defeat browser autofill */}
          <div style={{ position: 'absolute', opacity: 0, height: 0, width: 0, overflow: 'hidden' }}>
            <input type="text" name="chrome-username-dummy" tabIndex="-1" />
            <input type="password" name="chrome-password-dummy" tabIndex="-1" />
          </div>
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
            <div className="sm:col-span-2">
              <label className="label">Full name</label>
              <input className="field" autoComplete="off" {...register('name')} />
              {errors.name && <p className="err">{errors.name.message}</p>}
            </div>
            <div>
              <label className="label">Phone</label>
              <input className="field" maxLength={10} autoComplete="off" {...register('phone')} />
              {errors.phone && <p className="err">{errors.phone.message}</p>}
            </div>
            <div>
              <label className="label">Date of Birth</label>
              <input className="field" type="date" {...register('dob')} />
              {errors.dob && <p className="err">{errors.dob.message}</p>}
            </div>

            <div>
              <label className="label">Rank</label>
              <select
                className="field"
                disabled={!selectedSponsor && sponsorCodeInputVal?.trim()}
                {...register('rank', { valueAsNumber: true })}
              >
                {activeRanks.length === 0 ? (
                  <option value="">— No eligible ranks —</option>
                ) : (
                  <>
                    <option value="">— Select a rank —</option>
                    {activeRanks.map((r) => <option key={r.rank} value={r.rank}>{r.rank}. {r.code} — {r.name}</option>)}
                  </>
                )}
              </select>
              {errors.rank && <p className="err">{errors.rank.message}</p>}
            </div>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
            <div className="sm:col-span-2">
              <label className="label">Address</label>
              <textarea className="field h-12 resize-none" autoComplete="off" {...register('address')} />
              {errors.address && <p className="err">{errors.address.message}</p>}
            </div>
            <div>
              <label className="label">PAN Number</label>
              <input className="field font-mono uppercase" maxLength={10} autoComplete="off" {...register('panNumber')} />
              {errors.panNumber && <p className="err">{errors.panNumber.message}</p>}
            </div>
            <div>
              <label className="label">Agent ID</label>
              <input 
                className="field font-mono uppercase" 
                placeholder="e.g. JJ00001 (or leave blank to auto-generate)" 
                autoComplete="off" 
                {...register('sponsorCode')} 
              />
              <p className="text-[10px] text-ink-2 mt-1">Leave blank to auto-generate sequential JJ Agent ID</p>
            </div>

            <div>
              <label className="label">Sponsor ID</label>
              <input
                className="field font-mono uppercase"
                placeholder={`e.g. ${settings?.agentPrefix || 'JJ'}00001 or SM00006`}
                autoComplete="off"
                readOnly
                onFocus={(e) => e.target.removeAttribute('readOnly')}
                {...register('sponsorCodeInput')}
              />
              {selectedSponsor ? (
                cannotRecruit ? (
                  <p className="text-danger text-[10px] mt-1 font-semibold">
                    ✗ This sponsor cannot recruit new members.
                  </p>
                ) : !isSuperAdmin && !sponsorCodeInputVal?.trim() ? (
                  // Agent with blank sponsor: show default message
                  <p className="text-sky-400 text-[10px] mt-1 font-semibold">
                    ℹ Leave blank to recruit directly under you ({selectedSponsor.name})
                  </p>
                ) : (
                  <p className="text-emerald-500 text-[10px] mt-1 font-semibold">
                    ✓ Sponsor: {selectedSponsor.name} ({getRank(selectedSponsor.rank).code})
                  </p>
                )
              ) : sponsorCodeInputVal?.trim() ? (
                <p className="text-danger text-[10px] mt-1 font-semibold">
                  ✗ Invalid Sponsor ID
                </p>
              ) : null}
            </div>

            {isSuperAdmin ? (
              <div>
                <label className="label">Status</label>
                <select className="field" {...register('status')}>
                  <option value="active">Active</option>
                  <option value="inactive">Inactive</option>
                </select>
              </div>
            ) : (
              <div>
                <label className="label">Status</label>
                <input type="hidden" value="active" {...register('status')} />
                <input className="field bg-navy-2/60 text-ink-2" disabled value="Active" />
              </div>
            )}
          </div>

          <div className="grid grid-cols-1 gap-2 mt-2">
            <div>
              <label className="label">Email address (optional)</label>
              <input
                type="text"
                className="field"
                autoComplete="new-password"
                placeholder={isSuperAdmin ? "Custom email or leave blank for auto" : "Leave blank for auto-generated login"}
                {...register('email')}
              />
              {errors.email && <p className="err">{errors.email.message}</p>}
            </div>
            <div>
              <label className="label">Temporary Password (optional)</label>
              <input className="field" type="password" autoComplete="new-password" placeholder="Auto-generated if blank" {...register('password')} />
              {errors.password && <p className="err">{errors.password.message}</p>}
            </div>
          </div>

          {isSuperAdmin && (
            <div className="flex items-center gap-2 pb-1 text-sm text-ink-2 mt-2">
              <input type="checkbox" id="isSuperAdmin" className="accent-gold-1 h-4 w-4" {...register('isSuperAdmin')} />
              <label htmlFor="isSuperAdmin" className="text-xs font-semibold text-ink-1">Super Admin Account</label>
            </div>
          )}
        </form>
      </ConfirmDialog>
    )
  }

  // Editing a member: render the large tabbed Master-Detail modal
  return (
    <div className="fixed inset-0 z-50 flex items-start sm:items-center justify-center bg-navy-1/85 p-2.5 sm:p-4 backdrop-blur-sm overflow-y-auto">
      <div className="card relative z-10 w-full max-w-3xl bg-navy-3 border border-navy-4 p-4 sm:p-6 shadow-xl my-auto max-h-[92dvh] overflow-y-auto flex flex-col space-y-4">
        {/* Header */}
        <div className="flex items-start justify-between gap-2 border-b border-navy-4 pb-3">
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-2">
              <h3 className="font-serif text-lg sm:text-xl font-bold text-ink-1 tracking-tight truncate">{m?.name}</h3>
              <RankBadge rank={m?.rank} size="sm" />
            </div>
            <p className="text-xs text-ink-2 mt-0.5">Agent Details & Performance Profiling</p>
          </div>
          <button type="button" onClick={onClose} className="flex h-8 w-8 shrink-0 items-center justify-center rounded text-ink-2 hover:text-ink-1">
            <IClose size={19} />
          </button>
        </div>

        {/* Tab Selection */}
        <div className="flex gap-1.5 border-b border-navy-4/50 pb-2 overflow-x-auto whitespace-nowrap">
          <button
            type="button"
            onClick={() => setActiveTab('performance')}
            className={`px-3.5 py-1.5 text-xs font-bold uppercase rounded-md tracking-wider transition-all ${activeTab === 'performance' ? 'bg-gold-1 text-white shadow-sm font-semibold' : 'text-ink-2 hover:bg-navy-4/30'
              }`}
          >
            Overview & Performance
          </button>
          <button
            type="button"
            onClick={() => setActiveTab('profile')}
            className={`px-3.5 py-1.5 text-xs font-bold uppercase rounded-md tracking-wider transition-all ${activeTab === 'profile' ? 'bg-gold-1 text-white shadow-sm font-semibold' : 'text-ink-2 hover:bg-navy-4/30'
              }`}
          >
            Bank & Identity Details
          </button>
          <button
            type="button"
            onClick={() => setActiveTab('edit')}
            className={`px-3.5 py-1.5 text-xs font-bold uppercase rounded-md tracking-wider transition-all ${activeTab === 'edit' ? 'bg-gold-1 text-white shadow-sm font-semibold' : 'text-ink-2 hover:bg-navy-4/30'
              }`}
          >
            Edit Settings
          </button>
        </div>

        {/* Tab Content */}
        <div className="flex-1 min-h-[360px]">
          {activeTab === 'performance' && (
            statsLoading ? (
              <div className="space-y-4 pt-4"><SkeletonStats count={4} /><SkeletonTable rows={4} cols={4} /></div>
            ) : model ? (
              <div className="space-y-5 pt-1">
                {/* Metrics Grid */}
                <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
                  <div className="border border-navy-4 bg-navy-2/40 p-3 rounded-card">
                    <span className="text-[10px] text-ink-2 uppercase font-bold tracking-wider">Earnings (Month)</span>
                    <p className="text-lg font-bold text-gold-1 font-serif mt-1">{formatINR(model.totalThisMonth)}</p>
                  </div>
                  <div className="border border-navy-4 bg-navy-2/40 p-3 rounded-card">
                    <span className="text-[10px] text-ink-2 uppercase font-bold tracking-wider">MDA Accrual</span>
                    <p className="text-lg font-bold text-ink-1 font-serif mt-1">{formatINR(model.mda)}</p>
                  </div>
                  <div className="border border-navy-4 bg-navy-2/40 p-3 rounded-card">
                    <span className="text-[10px] text-ink-2 uppercase font-bold tracking-wider">MFA Payout</span>
                    <p className="text-lg font-bold text-ink-1 font-serif mt-1">{formatINR(model.mfa)}</p>
                  </div>
                  <div className="border border-navy-4 bg-navy-2/40 p-3 rounded-card">
                    <span className="text-[10px] text-ink-2 uppercase font-bold tracking-wider">Pension Accrued</span>
                    <p className="text-lg font-bold text-ink-1 font-serif mt-1">{formatINR(model.fdAccrual)}</p>
                  </div>
                </div>

                {/* Progress Indicators */}
                <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
                  <div className="border border-navy-4 p-4 rounded-card bg-navy-3">
                    <div className="flex items-center gap-1.5 text-xs font-bold text-ink-1 mb-2">
                      <ITrophy size={16} className="text-[#8D7952]" /> Performance Bonus
                    </div>
                    {model.pb.target > 0 ? (
                      <div className="space-y-1">
                        <div className="flex justify-between text-[11px] text-ink-2">
                          <span>{formatINR(model.pb.current)} / {formatINR(model.pb.target)}</span>
                          <span className={model.pb.achieved ? 'text-ok font-semibold' : ''}>
                            {model.pb.achieved ? `Earned ${formatINR(model.pb.amount)}` : `Reward ${formatINR(model.pb.amount)}`}
                          </span>
                        </div>
                        <div className="h-2 bg-navy-2 rounded-full overflow-hidden">
                          <div className={`h-full ${model.pb.achieved ? 'bg-ok' : 'bg-gold-1'}`} style={{ width: `${Math.max(0, Math.min(100, model.pb.progress))}%` }} />
                        </div>
                      </div>
                    ) : (
                      <p className="text-[11px] text-ink-2 italic">No performance targets active.</p>
                    )}
                  </div>

                  <div
                    className="border border-navy-4 p-4 rounded-card bg-navy-3 space-y-2.5"
                    data-testid="member-modal-cmd-card"
                  >
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="flex items-center gap-1.5 text-xs font-bold text-ink-1">
                        <IShield size={16} className="text-[#8D7952] shrink-0" />
                        <span>CMD Annual Award</span>
                      </div>
                      <div className="flex items-center gap-1.5">
                        <select
                          aria-label="Member CMD Financial Year"
                          value={selectedCmdFy}
                          onChange={(e) => setSelectedCmdFy(Number(e.target.value))}
                          className="field py-0.5 px-1.5 text-[10px] font-mono font-semibold w-auto"
                        >
                          {cmdFyOptions.map((fy) => {
                            const b = getFinancialYearBounds(fy)
                            return (
                              <option key={fy} value={fy}>
                                {b.fyDisplayLabel}
                              </option>
                            )
                          })}
                        </select>
                        {!cmdLoading && !cmdError && cmdRecord && (
                          <span
                            data-testid="member-modal-cmd-status"
                            className={`text-[9px] px-1.5 py-0.5 rounded font-bold uppercase border ${cmdStatusMeta.cls}`}
                          >
                            {cmdStatusMeta.label}
                          </span>
                        )}
                      </div>
                    </div>

                    {cmdLoading ? (
                      <div className="space-y-2 py-1" data-testid="member-modal-cmd-loading">
                        <div className="h-3 w-3/4 rounded bg-navy-2 animate-pulse" />
                        <div className="h-2 w-full rounded-full bg-navy-2 animate-pulse" />
                        <p className="text-[10px] text-ink-2">Loading {cmdFyBounds.fyDisplayLabel} CMD ledger...</p>
                      </div>
                    ) : cmdError ? (
                      <div
                        className="rounded border border-red-500/30 bg-red-500/10 p-2.5 text-[11px] text-red-400 flex items-center justify-between gap-2"
                        data-testid="member-modal-cmd-error"
                      >
                        <span className="truncate">{cmdError}</span>
                        <button
                          type="button"
                          onClick={() => setCmdRetryTick((t) => t + 1)}
                          className="shrink-0 px-2 py-0.5 rounded text-[10px] font-bold uppercase border border-red-400/40 hover:bg-red-500/20"
                        >
                          Retry
                        </button>
                      </div>
                    ) : !cmdRecord ? (
                      <p className="text-[11px] text-ink-2 italic py-1" data-testid="member-modal-cmd-empty">
                        No CMD annual award record found for {cmdFyBounds.fyDisplayLabel}.
                      </p>
                    ) : cmdRecord.status === 'not_applicable' || Number(cmdRecord.cmdTarget || 0) <= 0 ? (
                      <div className="space-y-1 py-0.5" data-testid="member-modal-cmd-na">
                        <p className="text-[11px] text-ink-2 italic">
                          No annual CMD target configured for this account in {cmdFyBounds.fyDisplayLabel}.
                        </p>
                      </div>
                    ) : (
                      <div className="space-y-1.5">
                        <div className="flex flex-wrap items-baseline justify-between gap-1 text-[11px] text-ink-2">
                          <span data-testid="member-modal-cmd-business">
                            <strong className="font-mono text-ink-1">{formatINR(cmdRecord.totalCmdBusiness)}</strong>
                            {' / '}
                            <span className="font-mono">{formatINR(cmdRecord.cmdTarget)}</span>
                            <span className="ml-1 font-mono text-gold">
                              ({Number(cmdRecord.achievementPct || 0).toFixed(1)}%)
                            </span>
                          </span>
                          <span
                            data-testid="member-modal-cmd-reward"
                            className={cmdRecord.isQualified ? 'text-ok font-semibold font-mono' : 'font-mono'}
                          >
                            {cmdRecord.isQualified
                              ? `Earned ${formatINR(cmdRecord.rewardEarned)}`
                              : `Reward ${formatINR(cmdRecord.cmdReward)}`}
                          </span>
                        </div>
                        <div className="h-2 bg-navy-2 rounded-full overflow-hidden">
                          <div
                            className={`h-full transition-all ${cmdRecord.isQualified ? 'bg-ok' : 'bg-gold-1'}`}
                            style={{ width: `${cmdProgressPct}%` }}
                          />
                        </div>
                        <div className="flex flex-wrap items-center justify-between gap-1 text-[10px] text-ink-2 font-mono">
                          <span>
                            RD {formatINR(cmdRecord.rdCmdBusiness)} ({cmdRecord.rdInstallmentsCount || 0}) · FD {formatINR(cmdRecord.fdCmdBusiness)} · PENS {formatINR(cmdRecord.pensionCmdBusiness)}
                          </span>
                          <span>Rem: {formatINR(cmdRecord.remainingAmount)}</span>
                        </div>
                      </div>
                    )}

                    <div className="flex flex-wrap items-center justify-between gap-1 pt-1 border-t border-navy-4/50 text-[10px] text-ink-2">
                      <span className="font-mono">
                        {cmdFyBounds.fyStartDate} – {cmdFyBounds.fyEndDate} IST
                        {cmdIsLocked ? ' · Read-Only' : cmdIsFuture ? ' · Upcoming' : ''}
                      </span>
                      <Link
                        to={isSuperAdmin || profile?.isAdmin ? '/admin/cmd-awards' : '/cmd-awards'}
                        onClick={onClose}
                        className="font-bold text-gold hover:underline"
                      >
                        Full CMD Ledger &rarr;
                      </Link>
                    </div>
                  </div>
                </div>

                {/* Recent Collections */}
                <div>
                  <h4 className="text-xs font-bold uppercase tracking-wider text-gold-tan mb-2.5">
                    Recent Collections by Agent
                  </h4>
                  {sortedPayments.length ? (
                    <div className="table-wrap">
                      <table className="tbl text-xs">
                        <thead>
                          <tr>
                            <th>Receipt</th>
                            <th>Customer</th>
                            <th>Amount</th>
                            <th>Mode</th>
                            <th>Date</th>
                          </tr>
                        </thead>
                        <tbody>
                          {sortedPayments.map((p) => (
                            <tr key={p.id}>
                              <td className="font-mono text-[10px] text-ink-2">{p.receiptNumber}</td>
                              <td className="text-ink-1 font-medium">{p.customerName || '—'}</td>
                              <td className="font-semibold text-ink-1">{formatINR(p.amount)}</td>
                              <td className="uppercase font-medium text-ink-2">{p.paymentMode}</td>
                              <td className="text-ink-2">{fmtDate(p.paidDate)}</td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  ) : (
                    <div className="text-xs text-ink-2 italic bg-navy-2/30 p-4 rounded-card border border-navy-4/50 text-center">
                      No collections recorded by this agent.
                    </div>
                  )}
                </div>
              </div>
            ) : (
              <p className="text-xs text-ink-2 italic pt-4">No performance metrics generated.</p>
            )
          )}

          {activeTab === 'profile' && (
            <div className="space-y-4 pt-1">
              <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
                {/* Credentials */}
                <div className="border border-navy-4 p-4 rounded-card space-y-3 bg-navy-2/30">
                  <h4 className="text-xs font-bold uppercase tracking-wider text-gold-tan pb-1 border-b border-navy-4/50">
                    System Credentials
                  </h4>
                  <div className="grid grid-cols-2 gap-2 text-xs">
                    <div>
                      <span className="block text-[10px] text-ink-2">Agent ID</span>
                      <span className="font-semibold text-ink-1 font-mono">{m?.sponsorCode || '—'}</span>
                    </div>
                    <div>
                      <span className="block text-[10px] text-ink-2">Security Status</span>
                      <span className={`font-bold ${m?.mustChangePassword ? 'text-gold' : 'text-ok'}`}>
                        {m?.mustChangePassword ? 'Change Required' : 'Verified'}
                      </span>
                    </div>
                  </div>
                </div>

                {/* Identity Documents */}
                <div className="border border-navy-4 p-4 rounded-card space-y-3 bg-navy-2/30">
                  <h4 className="text-xs font-bold uppercase tracking-wider text-gold-tan pb-1 border-b border-navy-4/50">
                    Identity Documents
                  </h4>
                  <div className="grid grid-cols-2 gap-2 text-xs">
                    <div>
                      <span className="block text-[10px] text-ink-2">Aadhaar Number</span>
                      <span className="font-semibold text-ink-1 font-mono">{m?.aadhaar || '—'}</span>
                    </div>
                    <div>
                      <span className="block text-[10px] text-ink-2">PAN Card Number</span>
                      <span className="font-semibold text-ink-1 font-mono uppercase">{m?.panNumber || '—'}</span>
                    </div>
                  </div>
                </div>
              </div>

              {/* Personal Details */}
              <div className="border border-navy-4 p-4 rounded-card space-y-3 bg-navy-2/30">
                <h4 className="text-xs font-bold uppercase tracking-wider text-gold-tan pb-1 border-b border-navy-4/50">
                  Personal Details
                </h4>
                <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 text-xs">
                  <div>
                    <span className="block text-[10px] text-ink-2">Date of Birth</span>
                    <span className="font-semibold text-ink-1">{m?.dob || '—'}</span>
                  </div>
                  <div>
                    <span className="block text-[10px] text-ink-2">Address</span>
                    <span className="font-semibold text-ink-1 whitespace-pre-wrap">{m?.address || '—'}</span>
                  </div>
                </div>
              </div>

              {/* Bank Details */}
              <div className="border border-navy-4 p-4 rounded-card space-y-3 bg-navy-2/30">
                <h4 className="text-xs font-bold uppercase tracking-wider text-gold-tan pb-1 border-b border-navy-4/50">
                  Bank Account Information
                </h4>
                {m?.profileCompleted ? (
                  <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 text-xs">
                    <div>
                      <span className="block text-[10px] text-ink-2">Account Holder Name</span>
                      <span className="font-semibold text-ink-1">{m.bankDetails?.accountHolderName || '—'}</span>
                    </div>
                    <div>
                      <span className="block text-[10px] text-ink-2">Bank Name</span>
                      <span className="font-semibold text-ink-1">{m.bankDetails?.bankName || '—'}</span>
                    </div>
                    <div>
                      <span className="block text-[10px] text-ink-2">Account Number</span>
                      <span className="font-semibold text-ink-1 font-mono">{m.bankDetails?.accountNumber || '—'}</span>
                    </div>
                    <div>
                      <span className="block text-[10px] text-ink-2">IFSC Code</span>
                      <span className="font-semibold text-ink-1 font-mono uppercase">{m.bankDetails?.ifscCode || '—'}</span>
                    </div>
                    <div className="sm:col-span-2">
                      <span className="block text-[10px] text-ink-2">Branch Name</span>
                      <span className="font-semibold text-ink-1">{m.bankDetails?.branch || '—'}</span>
                    </div>
                  </div>
                ) : (
                  <p className="text-xs text-ink-2 italic text-center py-2">Agent has not completed their onboarding registration details yet.</p>
                )}
              </div>

              {/* Sponsorship details */}
              <div className="border border-navy-4 p-4 rounded-card text-xs space-y-2 bg-navy-2/30">
                <div className="grid grid-cols-2 gap-2">
                  <div><span className="block text-[10px] text-ink-2">Sponsor / Upline</span><span className="font-medium text-ink-1">{m?.referredBy ? memberName(m.referredBy) : '—'}</span></div>
                  <div><span className="block text-[10px] text-ink-2">Joined Date</span><span className="font-medium text-ink-1">{fmtDate(m?.joinDate)}</span></div>
                </div>
              </div>
            </div>
          )}

          {activeTab === 'edit' && (
            <form id="edit-member-form" className="space-y-3.5 pt-1" onSubmit={handleSubmit(submit, onInvalid)}>
              {/* Fake fields to defeat browser autofill */}
              <div style={{ position: 'absolute', opacity: 0, height: 0, width: 0, overflow: 'hidden' }}>
                <input type="text" name="chrome-username-dummy" tabIndex="-1" />
                <input type="password" name="chrome-password-dummy" tabIndex="-1" />
              </div>
              <div><label className="label">Full name</label><input className="field" {...register('name')} />{errors.name && <p className="err">{errors.name.message}</p>}</div>
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div><label className="label">Email</label><input className="field bg-navy-2/60 text-ink-2" type="email" disabled {...register('email')} />{errors.email && <p className="err">{errors.email.message}</p>}</div>
                <div><label className="label">Phone</label><input className="field" maxLength={10} {...register('phone')} />{errors.phone && <p className="err">{errors.phone.message}</p>}</div>
              </div>
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div><label className="label">Date of Birth</label><input className="field" type="date" {...register('dob')} />{errors.dob && <p className="err">{errors.dob.message}</p>}</div>
                <div><label className="label">PAN Number</label><input className="field font-mono uppercase" maxLength={10} placeholder="ABCDE1234F" {...register('panNumber')} />{errors.panNumber && <p className="err">{errors.panNumber.message}</p>}</div>
              </div>
              <div><label className="label">Address</label><textarea className="field h-16 resize-none" {...register('address')} />{errors.address && <p className="err">{errors.address.message}</p>}</div>
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div>
                  <label className="label">Rank</label>
                  <select
                    className="field"
                    disabled={!isSuperAdmin || (!selectedSponsor && !isEdit)}
                    {...register('rank', { valueAsNumber: true })}
                  >
                    {!selectedSponsor && !isEdit ? (
                      <option value="">— Enter a valid Sponsor ID first —</option>
                    ) : (
                      activeRanks.map((r) => <option key={r.rank} value={r.rank}>{r.rank}. {r.code} — {r.name}</option>)
                    )}
                  </select>
                  {errors.rank && <p className="err">{errors.rank.message}</p>}
                </div>
                <div>
                  <label className="label">Sponsor ID (Agent Code)</label>
                  <input
                    className="field font-mono uppercase"
                    placeholder={`e.g. ${settings?.agentPrefix || 'JJ'}00001 or SM00006`}
                    disabled={!isSuperAdmin}
                    autoComplete="new-password"
                    {...register('sponsorCodeInput')}
                  />
                  {isSuperAdmin && selectedSponsor && (
                    cannotRecruit ? (
                      <p className="text-danger text-[10px] mt-1 font-semibold">
                        ✗ This sponsor cannot recruit new members.
                      </p>
                    ) : (
                      <p className="text-emerald-500 text-[10px] mt-1 font-semibold">
                        ✓ Sponsor: {selectedSponsor.name} ({getRank(selectedSponsor.rank).code})
                      </p>
                    )
                  )}
                  {isSuperAdmin && !selectedSponsor && sponsorCodeInputVal?.trim() && (
                    <p className="text-danger text-[10px] mt-1 font-semibold">
                      ✗ Invalid Sponsor ID
                    </p>
                  )}
                </div>
              </div>
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div><label className="label">Agent Code (Sponsor Code)</label><input className="field font-mono" disabled {...register('sponsorCode')} /></div>
                <div>
                  <label className="label">Status</label>
                  <select className="field" disabled={!isSuperAdmin} {...register('status')}>
                    <option value="active">Active</option>
                    <option value="inactive">Inactive</option>
                  </select>
                </div>
              </div>
              {isSuperAdmin && (
                <div className="flex items-center gap-2 pt-1">
                  <input type="checkbox" id="isSuperAdmin" className="accent-gold-1 h-4 w-4" {...register('isSuperAdmin')} />
                  <label htmlFor="isSuperAdmin" className="text-sm font-semibold text-ink-1">Super Admin Account</label>
                </div>
              )}
            </form>
          )}
        </div>

        {/* Footer Actions */}
        <div className="flex flex-col-reverse sm:flex-row sm:justify-end gap-2 pt-3 border-t border-navy-4/50">
          <button type="button" onClick={onClose} className="btn-ghost w-full sm:w-auto justify-center">
            Close
          </button>
          {activeTab === 'edit' && isSuperAdmin && (
            <button
              type="submit"
              form="edit-member-form"
              disabled={saving || cannotRecruit || Boolean(sponsorCodeInputVal?.trim() && !selectedSponsor)}
              className="btn-gold px-6 w-full sm:w-auto justify-center"
            >
              {saving ? 'Saving...' : 'Save Settings'}
            </button>
          )}
        </div>
      </div>
    </div>
  )
}
