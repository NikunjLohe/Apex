-- ============================================================================
-- APEX PERFORMANCE PORTAL — ANNUAL CMD AWARDS SYSTEM (INDIAN FINANCIAL YEAR)
-- Target Environment: Supabase Project (qiqjclgmetycxfjeozvm)
-- Date: 2026-12-02
-- Description:
--   Standalone Annual CMD Awards tables, financial-year calculation engine,
--   historical snapshot & locking triggers, automatic open-FY sync triggers,
--   and strict RLS policies.
--   - Operates strictly on Indian Financial Year: 1 April to 31 March (IST).
--   - Resets to ₹0 on 1 April every year (zero carry-forward across FYs).
--   - Policy tenure weighting (identical percentages to MFA, standalone funcs):
--       1 Year = 25% | 2 Years = 50% | 3 Years & Above = 100%.
--   - RD: Counts actual eligible completed monthly installments paid within the
--     selected FY (IST payment month/FY), weighted by policy tenure. Never
--     counts full RD principal upfront; never counts unpaid/pending/failed/
--     reversed/duplicate installments; resets to zero on 1 April every FY.
--   - FD & Pension: Single-deposit attribution once per policy on its earliest
--     qualifying completed payment date (IST FY), weighted by policy tenure.
--   - Ranks 1–10 use official annual CMD targets & cash rewards; Ranks 11–18
--     preserve their existing CMD targets & rewards unchanged.
--   - Does NOT modify MFA tables/functions/records, commission_ledger, payouts,
--     or underlying policy/payment records.
-- Safe & Idempotent: May be re-run safely without duplicating or overwriting
-- finalized/locked financial-year records.
-- ============================================================================

BEGIN;

-- ----------------------------------------------------------------------------
-- 1. Tables
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.agent_cmd_records (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    agent_id UUID NOT NULL REFERENCES public.profiles(id) ON DELETE CASCADE,
    fy_start_year INTEGER NOT NULL CHECK (fy_start_year BETWEEN 2020 AND 2100),
    fy_end_year INTEGER NOT NULL CHECK (fy_end_year = fy_start_year + 1),
    fy_label TEXT NOT NULL,
    fy_start_date DATE NOT NULL,
    fy_end_date DATE NOT NULL,

    -- Immutable financial-year snapshots (captured at initialization; protected from mid-year/future overwrites)
    rank_snapshot INTEGER NOT NULL,
    rank_code_snapshot TEXT NOT NULL,
    rank_name_snapshot TEXT NOT NULL,
    agent_name_snapshot TEXT,
    sponsor_code_snapshot TEXT,
    agent_status_snapshot TEXT NOT NULL DEFAULT 'active',
    cmd_target_snapshot NUMERIC(14,2) NOT NULL DEFAULT 0,
    cmd_reward_snapshot NUMERIC(14,2) NOT NULL DEFAULT 0,

    -- Backend-computed annual business & award figures
    raw_business_total NUMERIC(14,2) NOT NULL DEFAULT 0,
    rd_raw_business NUMERIC(14,2) NOT NULL DEFAULT 0,
    fd_raw_business NUMERIC(14,2) NOT NULL DEFAULT 0,
    pension_raw_business NUMERIC(14,2) NOT NULL DEFAULT 0,

    total_cmd_business NUMERIC(14,2) NOT NULL DEFAULT 0,
    rd_cmd_business NUMERIC(14,2) NOT NULL DEFAULT 0,
    fd_cmd_business NUMERIC(14,2) NOT NULL DEFAULT 0,
    pension_cmd_business NUMERIC(14,2) NOT NULL DEFAULT 0,

    remaining_amount NUMERIC(14,2) NOT NULL DEFAULT 0,
    achievement_pct NUMERIC(8,2) NOT NULL DEFAULT 0,
    is_qualified BOOLEAN NOT NULL DEFAULT false,
    reward_earned NUMERIC(14,2) NOT NULL DEFAULT 0,
    status TEXT NOT NULL DEFAULT 'in_progress'
        CHECK (status IN ('in_progress', 'achieved', 'not_achieved', 'not_applicable')),
    award_payout_status TEXT NOT NULL DEFAULT 'pending'
        CHECK (award_payout_status IN ('pending', 'eligible', 'approved', 'paid', 'not_eligible')),

    rd_installments_count INTEGER NOT NULL DEFAULT 0,
    contributions_count INTEGER NOT NULL DEFAULT 0,
    monthly_breakdown JSONB NOT NULL DEFAULT '[]'::jsonb,

    -- Historical sealing & audit trail
    is_locked BOOLEAN NOT NULL DEFAULT false,
    locked_at TIMESTAMPTZ,
    locked_by UUID REFERENCES public.profiles(id) ON DELETE SET NULL,
    achieved_at TIMESTAMPTZ,
    last_calculated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),

    -- Strictly one CMD annual record/award per agent per financial year
    CONSTRAINT uq_agent_cmd_records_agent_fy UNIQUE (agent_id, fy_start_year)
);

CREATE INDEX IF NOT EXISTS idx_agent_cmd_records_fy
    ON public.agent_cmd_records (fy_start_year DESC);
CREATE INDEX IF NOT EXISTS idx_agent_cmd_records_agent_fy
    ON public.agent_cmd_records (agent_id, fy_start_year DESC);
CREATE INDEX IF NOT EXISTS idx_agent_cmd_records_status
    ON public.agent_cmd_records (fy_start_year DESC, status);

CREATE TABLE IF NOT EXISTS public.agent_cmd_contributions (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    cmd_record_id UUID NOT NULL REFERENCES public.agent_cmd_records(id) ON DELETE CASCADE,
    agent_id UUID NOT NULL REFERENCES public.profiles(id) ON DELETE CASCADE,
    fy_start_year INTEGER NOT NULL CHECK (fy_start_year BETWEEN 2020 AND 2100),
    policy_id UUID NOT NULL REFERENCES public.policies(id) ON DELETE CASCADE,
    payment_id UUID NOT NULL REFERENCES public.payments(id) ON DELETE CASCADE,
    policy_number TEXT NOT NULL,
    customer_id UUID REFERENCES public.customers(id) ON DELETE SET NULL,
    customer_name TEXT,
    plan_code TEXT NOT NULL,
    plan_type TEXT NOT NULL CHECK (plan_type IN ('RD', 'FD', 'PENS')),
    duration_years INTEGER NOT NULL CHECK (duration_years >= 1),
    installment_number INTEGER NOT NULL DEFAULT 1 CHECK (installment_number >= 1),
    business_date DATE NOT NULL,
    month INTEGER NOT NULL CHECK (month BETWEEN 1 AND 12),
    year INTEGER NOT NULL CHECK (year BETWEEN 2020 AND 2100),

    raw_business_amount NUMERIC(14,2) NOT NULL CHECK (raw_business_amount >= 0),
    weight_percentage NUMERIC(5,2) NOT NULL CHECK (weight_percentage IN (25.00, 50.00, 100.00)),
    cmd_eligible_amount NUMERIC(14,2) NOT NULL CHECK (cmd_eligible_amount >= 0),

    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),

    -- A payment can never be counted twice toward CMD
    CONSTRAINT uq_agent_cmd_contrib_payment UNIQUE (payment_id)
);

-- An RD installment (policy_id + installment_number) can never be counted twice
CREATE UNIQUE INDEX IF NOT EXISTS uq_agent_cmd_contrib_rd_policy_inst
    ON public.agent_cmd_contributions (policy_id, installment_number)
    WHERE plan_type = 'RD';

-- An FD or Pension policy can never be counted more than once across its lifetime
CREATE UNIQUE INDEX IF NOT EXISTS uq_agent_cmd_contrib_single_deposit
    ON public.agent_cmd_contributions (policy_id)
    WHERE plan_type IN ('FD', 'PENS');

CREATE INDEX IF NOT EXISTS idx_agent_cmd_contrib_record
    ON public.agent_cmd_contributions (cmd_record_id);
CREATE INDEX IF NOT EXISTS idx_agent_cmd_contrib_agent_fy
    ON public.agent_cmd_contributions (agent_id, fy_start_year DESC, business_date DESC);
CREATE INDEX IF NOT EXISTS idx_agent_cmd_contrib_policy
    ON public.agent_cmd_contributions (policy_id, fy_start_year DESC);

-- ----------------------------------------------------------------------------
-- 2. Pure Indian Financial Year & CMD Rule Helpers (IST-consistent)
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.get_ist_fy_start_year(
    p_ref_ts TIMESTAMPTZ DEFAULT now()
)
RETURNS INTEGER
LANGUAGE plpgsql
STABLE
SET search_path = public
AS $$
DECLARE
    v_ist_date DATE := (COALESCE(p_ref_ts, now()) AT TIME ZONE 'Asia/Kolkata')::DATE;
    v_year INTEGER := EXTRACT(YEAR FROM v_ist_date)::INTEGER;
    v_month INTEGER := EXTRACT(MONTH FROM v_ist_date)::INTEGER;
BEGIN
    IF v_month >= 4 THEN
        RETURN v_year;
    END IF;
    RETURN v_year - 1;
END;
$$;

CREATE OR REPLACE FUNCTION public.get_date_fy_start_year(p_date DATE)
RETURNS INTEGER
LANGUAGE plpgsql
IMMUTABLE
SET search_path = public
AS $$
DECLARE
    v_year INTEGER := EXTRACT(YEAR FROM p_date)::INTEGER;
    v_month INTEGER := EXTRACT(MONTH FROM p_date)::INTEGER;
BEGIN
    IF p_date IS NULL THEN
        RETURN NULL;
    END IF;
    IF v_month >= 4 THEN
        RETURN v_year;
    END IF;
    RETURN v_year - 1;
END;
$$;

CREATE OR REPLACE FUNCTION public.get_cmd_fy_bounds(p_fy_start_year INTEGER)
RETURNS TABLE (
    fy_start_year INTEGER,
    fy_end_year INTEGER,
    fy_label TEXT,
    fy_start_date DATE,
    fy_end_date DATE
)
LANGUAGE plpgsql
IMMUTABLE
SET search_path = public
AS $$
DECLARE
    v_start INTEGER := COALESCE(p_fy_start_year, 2026);
    v_end INTEGER := v_start + 1;
BEGIN
    RETURN QUERY SELECT
        v_start,
        v_end,
        ('FY ' || v_start::TEXT || '-' || RIGHT(v_end::TEXT, 2))::TEXT,
        make_date(v_start, 4, 1),
        make_date(v_end, 3, 31);
END;
$$;

-- Standalone policy duration resolver for CMD (never mutates MFA functions)
CREATE OR REPLACE FUNCTION public.get_cmd_policy_duration_years(
    p_plan_code TEXT,
    p_plan_type TEXT,
    p_policy_year INTEGER,
    p_total_installments INTEGER
)
RETURNS INTEGER
LANGUAGE plpgsql
IMMUTABLE
SET search_path = public
AS $$
DECLARE
    v_match TEXT[];
    v_yrs INTEGER;
BEGIN
    v_match := regexp_match(UPPER(COALESCE(p_plan_code, '')), '([0-9]+)Y$');
    IF v_match IS NOT NULL AND array_length(v_match, 1) >= 1 THEN
        v_yrs := v_match[1]::INTEGER;
        IF v_yrs >= 1 THEN
            RETURN v_yrs;
        END IF;
    END IF;

    IF COALESCE(p_policy_year, 0) >= 1 THEN
        RETURN p_policy_year;
    END IF;

    IF (UPPER(COALESCE(p_plan_type, '')) = 'RD' OR UPPER(COALESCE(p_plan_code, '')) LIKE 'RD%')
       AND COALESCE(p_total_installments, 0) >= 12 THEN
        RETURN GREATEST(1, ROUND(p_total_installments::NUMERIC / 12.0)::INTEGER);
    END IF;

    RETURN 1;
END;
$$;

-- Tenure weighting: 1Y = 25%, 2Y = 50%, 3Y+ = 100%
CREATE OR REPLACE FUNCTION public.get_cmd_credit_percentage(p_duration_years INTEGER)
RETURNS NUMERIC(5,2)
LANGUAGE plpgsql
IMMUTABLE
SET search_path = public
AS $$
BEGIN
    IF COALESCE(p_duration_years, 1) <= 1 THEN
        RETURN 25.00;
    ELSIF p_duration_years = 2 THEN
        RETURN 50.00;
    ELSE
        RETURN 100.00;
    END IF;
END;
$$;

-- Official Annual CMD Award Slabs:
--   Ranks 1–10: Updated annual CMD targets & cash rewards
--   Ranks 11–18: Existing CMD targets & rewards preserved unchanged
CREATE OR REPLACE FUNCTION public.get_cmd_slab_for_rank(p_rank INTEGER)
RETURNS TABLE (
    rank INTEGER,
    rank_code TEXT,
    rank_name TEXT,
    cmd_target NUMERIC(14,2),
    cmd_reward NUMERIC(14,2)
)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
    v_rank INTEGER := COALESCE(p_rank, 1);
    v_code TEXT;
    v_name TEXT;
    v_target NUMERIC(14,2) := 0;
    v_reward NUMERIC(14,2) := 0;
BEGIN
    CASE v_rank
        WHEN 1  THEN v_code := 'AO';  v_name := 'Administrative Officer';          v_target := 500000;    v_reward := 10000;
        WHEN 2  THEN v_code := 'AM';  v_name := 'Assistant Manager';               v_target := 1500000;   v_reward := 15000;
        WHEN 3  THEN v_code := 'ADM'; v_name := 'Administrative Division Manager'; v_target := 2500000;   v_reward := 25000;
        WHEN 4  THEN v_code := 'DM';  v_name := 'Division Manager';                v_target := 4000000;   v_reward := 40000;
        WHEN 5  THEN v_code := 'SDM'; v_name := 'Senior Division Manager';         v_target := 6000000;   v_reward := 60000;
        WHEN 6  THEN v_code := 'CM';  v_name := 'Chief Manager';                   v_target := 8000000;   v_reward := 80000;
        WHEN 7  THEN v_code := 'AGM'; v_name := 'Assistant General Manager';       v_target := 12000000;  v_reward := 120000;
        WHEN 8  THEN v_code := 'GM';  v_name := 'General Manager';                 v_target := 15000000;  v_reward := 150000;
        WHEN 9  THEN v_code := 'ZM';  v_name := 'Zonal Manager';                   v_target := 20000000;  v_reward := 225000;
        WHEN 10 THEN v_code := 'ED';  v_name := 'Executive Director';              v_target := 30000000;  v_reward := 350000;
        -- Existing CMD slabs for Ranks 11–18 preserved unchanged
        WHEN 11 THEN v_code := 'SED'; v_name := 'Sr. Executive Director';          v_target := 30000000;  v_reward := 225000;
        WHEN 12 THEN v_code := 'MD';  v_name := 'Marketing Director';              v_target := 40000000;  v_reward := 300000;
        WHEN 13 THEN v_code := 'CMD'; v_name := 'Chief Marketing Director';        v_target := 55000000;  v_reward := 412500;
        WHEN 14 THEN v_code := 'AVP'; v_name := 'Asst. Vice President';            v_target := 70000000;  v_reward := 525000;
        WHEN 15 THEN v_code := 'VP';  v_name := 'Vice President';                  v_target := 90000000;  v_reward := 675000;
        WHEN 16 THEN v_code := 'SVP'; v_name := 'Senior Vice President';           v_target := 110000000; v_reward := 550000;
        WHEN 17 THEN v_code := 'EVP'; v_name := 'Executive Vice President';        v_target := 150000000; v_reward := 750000;
        WHEN 18 THEN v_code := 'MGD'; v_name := 'Managing Director';               v_target := 200000000; v_reward := 1000000;
        ELSE         v_code := 'AO';  v_name := 'Administrative Officer';          v_target := 0;         v_reward := 0;
    END CASE;

    RETURN QUERY SELECT v_rank, v_code, v_name, v_target, v_reward;
END;
$$;

CREATE OR REPLACE FUNCTION public.is_cmd_fy_closed_or_locked(
    p_fy_start_year INTEGER,
    p_agent_id UUID DEFAULT NULL
)
RETURNS BOOLEAN
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
    v_cur_fy INTEGER := public.get_ist_fy_start_year(now());
BEGIN
    IF p_fy_start_year IS NULL THEN
        RETURN false;
    END IF;

    -- Past financial years (before current IST FY) are permanently closed
    IF p_fy_start_year < v_cur_fy THEN
        RETURN true;
    END IF;

    IF p_agent_id IS NOT NULL THEN
        RETURN EXISTS (
            SELECT 1
            FROM public.agent_cmd_records r
            WHERE r.fy_start_year = p_fy_start_year
              AND r.agent_id = p_agent_id
              AND r.is_locked = true
        );
    END IF;

    RETURN EXISTS (
        SELECT 1
        FROM public.agent_cmd_records r
        WHERE r.fy_start_year = p_fy_start_year
          AND r.is_locked = true
    );
END;
$$;

-- ----------------------------------------------------------------------------
-- 3. Historical Immutability Triggers on CMD Tables
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.trg_protect_locked_agent_cmd_record()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
    v_cur_fy INTEGER := public.get_ist_fy_start_year(now());
BEGIN
    IF TG_OP = 'DELETE' THEN
        IF COALESCE(OLD.is_locked, false) = true OR OLD.fy_start_year < v_cur_fy THEN
            RAISE EXCEPTION 'Closed/locked CMD financial year record (% for agent %) cannot be deleted',
                OLD.fy_label, OLD.agent_id;
        END IF;
        RETURN OLD;
    END IF;

    -- Protect locked or closed-FY records from unlocking or mutating snapshots/financials.
    -- Permitted exceptions:
    --   1) One-time finalization sealing (OLD.is_locked = false -> NEW.is_locked = true) without altering snapshots/business totals.
    --   2) Advancing award_payout_status (e.g. eligible -> approved -> paid) on qualified records.
    IF COALESCE(OLD.is_locked, false) = true OR OLD.fy_start_year < v_cur_fy THEN
        IF COALESCE(OLD.is_locked, false) = true AND COALESCE(NEW.is_locked, false) = false THEN
            RAISE EXCEPTION 'Locked CMD historical record (% for agent %) cannot be unlocked',
                OLD.fy_label, OLD.agent_id;
        END IF;

        IF (OLD.agent_id IS DISTINCT FROM NEW.agent_id)
           OR (OLD.fy_start_year IS DISTINCT FROM NEW.fy_start_year)
           OR (OLD.fy_end_year IS DISTINCT FROM NEW.fy_end_year)
           OR (OLD.fy_label IS DISTINCT FROM NEW.fy_label)
           OR (OLD.fy_start_date IS DISTINCT FROM NEW.fy_start_date)
           OR (OLD.fy_end_date IS DISTINCT FROM NEW.fy_end_date)
           OR (OLD.agent_name_snapshot IS DISTINCT FROM NEW.agent_name_snapshot)
           OR (OLD.sponsor_code_snapshot IS DISTINCT FROM NEW.sponsor_code_snapshot)
           OR (OLD.achieved_at IS DISTINCT FROM NEW.achieved_at)
           OR (OLD.rank_snapshot IS DISTINCT FROM NEW.rank_snapshot)
           OR (OLD.rank_code_snapshot IS DISTINCT FROM NEW.rank_code_snapshot)
           OR (OLD.rank_name_snapshot IS DISTINCT FROM NEW.rank_name_snapshot)
           OR (OLD.agent_status_snapshot IS DISTINCT FROM NEW.agent_status_snapshot)
           OR (OLD.cmd_target_snapshot IS DISTINCT FROM NEW.cmd_target_snapshot)
           OR (OLD.cmd_reward_snapshot IS DISTINCT FROM NEW.cmd_reward_snapshot)
           OR (OLD.raw_business_total IS DISTINCT FROM NEW.raw_business_total)
           OR (OLD.rd_raw_business IS DISTINCT FROM NEW.rd_raw_business)
           OR (OLD.fd_raw_business IS DISTINCT FROM NEW.fd_raw_business)
           OR (OLD.pension_raw_business IS DISTINCT FROM NEW.pension_raw_business)
           OR (OLD.total_cmd_business IS DISTINCT FROM NEW.total_cmd_business)
           OR (OLD.rd_cmd_business IS DISTINCT FROM NEW.rd_cmd_business)
           OR (OLD.fd_cmd_business IS DISTINCT FROM NEW.fd_cmd_business)
           OR (OLD.pension_cmd_business IS DISTINCT FROM NEW.pension_cmd_business)
           OR (OLD.remaining_amount IS DISTINCT FROM NEW.remaining_amount)
           OR (OLD.achievement_pct IS DISTINCT FROM NEW.achievement_pct)
           OR (OLD.is_qualified IS DISTINCT FROM NEW.is_qualified)
           OR (OLD.reward_earned IS DISTINCT FROM NEW.reward_earned)
           OR (OLD.rd_installments_count IS DISTINCT FROM NEW.rd_installments_count)
           OR (OLD.contributions_count IS DISTINCT FROM NEW.contributions_count)
           OR (OLD.monthly_breakdown IS DISTINCT FROM NEW.monthly_breakdown)
           OR (
               (OLD.status IS DISTINCT FROM NEW.status)
               AND NOT (COALESCE(OLD.is_locked, false) = false AND COALESCE(NEW.is_locked, false) = true)
           )
           OR (
               (OLD.locked_at IS DISTINCT FROM NEW.locked_at OR OLD.locked_by IS DISTINCT FROM NEW.locked_by)
               AND NOT (COALESCE(OLD.is_locked, false) = false AND COALESCE(NEW.is_locked, false) = true)
           ) THEN
            RAISE EXCEPTION 'Closed/locked CMD historical record (% for agent %) is read-only',
                OLD.fy_label, OLD.agent_id;
        END IF;
    END IF;

    RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_agent_cmd_records_protect_locked ON public.agent_cmd_records;
CREATE TRIGGER trg_agent_cmd_records_protect_locked
BEFORE UPDATE OR DELETE ON public.agent_cmd_records
FOR EACH ROW
EXECUTE FUNCTION public.trg_protect_locked_agent_cmd_record();

CREATE OR REPLACE FUNCTION public.trg_protect_locked_agent_cmd_contrib()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
    IF TG_OP = 'DELETE' THEN
        IF public.is_cmd_fy_closed_or_locked(OLD.fy_start_year, OLD.agent_id) THEN
            RAISE EXCEPTION 'Closed/locked CMD FY (%) contributions cannot be deleted', OLD.fy_start_year;
        END IF;
        RETURN OLD;
    END IF;

    IF TG_OP = 'UPDATE' AND OLD.fy_start_year IS NOT NULL THEN
        IF public.is_cmd_fy_closed_or_locked(OLD.fy_start_year, OLD.agent_id) THEN
            RAISE EXCEPTION 'Closed/locked CMD FY (%) contributions cannot be modified', OLD.fy_start_year;
        END IF;
    END IF;

    IF public.is_cmd_fy_closed_or_locked(NEW.fy_start_year, NEW.agent_id) THEN
        RAISE EXCEPTION 'Closed/locked CMD FY (%) contributions cannot be written', NEW.fy_start_year;
    END IF;

    RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_agent_cmd_contrib_protect_locked ON public.agent_cmd_contributions;
CREATE TRIGGER trg_agent_cmd_contrib_protect_locked
BEFORE INSERT OR UPDATE OR DELETE ON public.agent_cmd_contributions
FOR EACH ROW
EXECUTE FUNCTION public.trg_protect_locked_agent_cmd_contrib();

-- ----------------------------------------------------------------------------
-- 4. Read-Only Authoritative SQL CMD Breakdown RPC (Any FY, Zero Side-Effects)
--    - Enforces auth.uid() / get_downline / Admin access control.
--    - Applies exact Indian FY (Apr 1 – Mar 31 IST), April reset, RD monthly
--      installment attribution, FD/Pension single-deposit attribution, and
--      25% / 50% / 100% policy tenure weighting.
--    - If a locked/persisted record exists for a closed FY, callers can inspect
--      that immutable snapshot without triggering recalculations.
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.compute_agent_cmd_breakdown(
    p_agent_id UUID DEFAULT NULL,
    p_fy_start_year INTEGER DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
    v_caller UUID := auth.uid();
    v_target_id UUID;
    v_is_admin BOOLEAN := false;
    v_in_downline BOOLEAN := false;
    v_cur_fy INTEGER := public.get_ist_fy_start_year(now());
    v_fy INTEGER := COALESCE(p_fy_start_year, v_cur_fy);
    v_bounds RECORD;
    v_profile RECORD;
    v_existing RECORD;
    v_slab RECORD;
    v_rank_snap INTEGER;
    v_code_snap TEXT;
    v_name_snap TEXT;
    v_target_snap NUMERIC(14,2) := 0;
    v_reward_snap NUMERIC(14,2) := 0;
    v_raw_total NUMERIC(14,2) := 0;
    v_rd_raw NUMERIC(14,2) := 0;
    v_fd_raw NUMERIC(14,2) := 0;
    v_pens_raw NUMERIC(14,2) := 0;
    v_cmd_total NUMERIC(14,2) := 0;
    v_rd_cmd NUMERIC(14,2) := 0;
    v_fd_cmd NUMERIC(14,2) := 0;
    v_pens_cmd NUMERIC(14,2) := 0;
    v_remaining NUMERIC(14,2) := 0;
    v_pct NUMERIC(8,2) := 0;
    v_qualified BOOLEAN := false;
    v_reward_earned NUMERIC(14,2) := 0;
    v_status TEXT := 'in_progress';
    v_rd_inst_cnt INTEGER := 0;
    v_contrib_cnt INTEGER := 0;
    v_monthly JSONB := '[]'::jsonb;
    v_items JSONB := '[]'::jsonb;
BEGIN
    IF v_caller IS NULL AND COALESCE(auth.role(), '') <> 'service_role' THEN
        RAISE EXCEPTION 'Authentication required';
    END IF;

    v_target_id := COALESCE(p_agent_id, v_caller);
    IF v_target_id IS NULL THEN
        RAISE EXCEPTION 'Agent ID is required';
    END IF;

    IF COALESCE(auth.role(), '') = 'service_role' THEN
        v_is_admin := true;
    ELSE
        v_is_admin := COALESCE(public.is_admin(), false) OR COALESCE(public.is_super_admin(), false);
    END IF;

    IF NOT v_is_admin AND v_target_id <> v_caller THEN
        SELECT EXISTS (
            SELECT 1 FROM public.get_downline(v_caller) d WHERE d.id = v_target_id
        ) INTO v_in_downline;
        IF NOT v_in_downline THEN
            RAISE EXCEPTION 'Unauthorized: agent % is outside your hierarchy scope', v_target_id;
        END IF;
    END IF;

    IF v_fy < 2020 OR v_fy > 2100 THEN
        RAISE EXCEPTION 'Invalid financial year start: %', v_fy;
    END IF;

    SELECT * INTO v_bounds FROM public.get_cmd_fy_bounds(v_fy);

    SELECT id, name, sponsor_code, rank, role, status, is_admin, is_super_admin
    INTO v_profile
    FROM public.profiles
    WHERE id = v_target_id;

    IF v_profile.id IS NULL THEN
        RAISE EXCEPTION 'Agent profile not found: %', v_target_id;
    END IF;

    SELECT * INTO v_existing
    FROM public.agent_cmd_records
    WHERE agent_id = v_target_id AND fy_start_year = v_fy;

    -- If an immutable locked/closed stored record exists, return it verbatim (never recompute from mutable live rows!)
    IF v_existing.id IS NOT NULL AND (v_existing.is_locked = true OR v_fy < v_cur_fy) THEN
        SELECT COALESCE(
            jsonb_agg(
                jsonb_build_object(
                    'id', c.id,
                    'payment_id', c.payment_id,
                    'policy_id', c.policy_id,
                    'policy_number', c.policy_number,
                    'customer_id', c.customer_id,
                    'customer_name', COALESCE(c.customer_name, '—'),
                    'plan_code', c.plan_code,
                    'plan_type', c.plan_type,
                    'duration_years', c.duration_years,
                    'installment_number', c.installment_number,
                    'business_date', c.business_date,
                    'month', c.month,
                    'year', c.year,
                    'fy_start_year', c.fy_start_year,
                    'raw_business_amount', c.raw_business_amount,
                    'weight_percentage', c.weight_percentage,
                    'cmd_eligible_amount', c.cmd_eligible_amount
                )
                ORDER BY c.business_date DESC, c.installment_number DESC, c.id DESC
            ),
            '[]'::jsonb
        )
        INTO v_items
        FROM public.agent_cmd_contributions c
        WHERE c.cmd_record_id = v_existing.id;

        RETURN jsonb_build_object(
            'source', 'locked_snapshot',
            'record_id', v_existing.id,
            'agent_id', v_existing.agent_id,
            'fy_start_year', v_existing.fy_start_year,
            'fy_end_year', v_existing.fy_end_year,
            'fy_label', v_existing.fy_label,
            'fy_start_date', v_existing.fy_start_date,
            'fy_end_date', v_existing.fy_end_date,
            'is_locked', v_existing.is_locked,
            'is_closed_fy', (v_existing.fy_start_year < v_cur_fy),
            'is_future_fy', (v_existing.fy_start_year > v_cur_fy),
            'rank_snapshot', v_existing.rank_snapshot,
            'rank_code_snapshot', v_existing.rank_code_snapshot,
            'rank_name_snapshot', v_existing.rank_name_snapshot,
            'cmd_target', v_existing.cmd_target_snapshot,
            'cmd_reward', v_existing.cmd_reward_snapshot,
            'raw_business_total', v_existing.raw_business_total,
            'rd_raw_business', v_existing.rd_raw_business,
            'fd_raw_business', v_existing.fd_raw_business,
            'pension_raw_business', v_existing.pension_raw_business,
            'total_cmd_business', v_existing.total_cmd_business,
            'rd_cmd_business', v_existing.rd_cmd_business,
            'fd_cmd_business', v_existing.fd_cmd_business,
            'pension_cmd_business', v_existing.pension_cmd_business,
            'remaining_amount', v_existing.remaining_amount,
            'achievement_pct', v_existing.achievement_pct,
            'is_qualified', v_existing.is_qualified,
            'reward_earned', v_existing.reward_earned,
            'status', v_existing.status,
            'award_payout_status', v_existing.award_payout_status,
            'rd_installments_count', v_existing.rd_installments_count,
            'contributions_count', v_existing.contributions_count,
            'monthly_breakdown', v_existing.monthly_breakdown,
            'items', v_items
        );
    END IF;

    -- Use existing FY snapshot if already initialized, else resolve from current profile rank
    IF v_existing.id IS NOT NULL THEN
        v_rank_snap := v_existing.rank_snapshot;
        v_code_snap := v_existing.rank_code_snapshot;
        v_name_snap := v_existing.rank_name_snapshot;
        v_target_snap := v_existing.cmd_target_snapshot;
        v_reward_snap := v_existing.cmd_reward_snapshot;
    ELSE
        SELECT * INTO v_slab FROM public.get_cmd_slab_for_rank(COALESCE(v_profile.rank, 1));
        v_rank_snap := v_slab.rank;
        v_code_snap := v_slab.rank_code;
        v_name_snap := v_slab.rank_name;
        IF COALESCE(v_profile.is_super_admin, false)
           OR COALESCE(v_profile.is_admin, false)
           OR LOWER(COALESCE(v_profile.role::TEXT, 'agent')) IN ('admin', 'super_admin') THEN
            v_target_snap := 0;
            v_reward_snap := 0;
        ELSE
            v_target_snap := v_slab.cmd_target;
            v_reward_snap := v_slab.cmd_reward;
        END IF;
    END IF;

    WITH fy_months AS (
        SELECT
            gs AS seq,
            CASE WHEN gs <= 9 THEN gs + 3 ELSE gs - 9 END AS m,
            CASE WHEN gs <= 9 THEN v_fy ELSE v_fy + 1 END AS y
        FROM generate_series(1, 12) gs
    ),
    valid_payments AS (
        SELECT
            pay.id AS payment_id,
            pay.policy_id,
            pol.agent_id,
            pol.customer_id,
            COALESCE(c.name, '—') AS customer_name,
            COALESCE(pol.policy_number, '—') AS policy_number,
            COALESCE(pol.plan_code, pol.plan_type::TEXT, 'RD') AS plan_code,
            public.resolve_plan_category(pol.plan_type::TEXT, pol.plan_code::TEXT) AS plan_type,
            public.get_cmd_policy_duration_years(
                pol.plan_code::TEXT,
                pol.plan_type::TEXT,
                pol.policy_year,
                pol.total_installments
            ) AS duration_years,
            GREATEST(1, COALESCE(pay.installment_number, 1))::INTEGER AS installment_number,
            ROUND(COALESCE(NULLIF(pay.amount, 0), pol.monthly_amount, pol.fd_amount, 0)::NUMERIC, 2) AS raw_payment_amount,
            ROUND(COALESCE(pol.monthly_amount, 0)::NUMERIC, 2) AS monthly_amount,
            ROUND(COALESCE(pol.fd_amount, 0)::NUMERIC, 2) AS fd_amount,
            (COALESCE(pay.paid_date, pay.created_at) AT TIME ZONE 'Asia/Kolkata')::DATE AS business_date,
            COALESCE(pay.paid_date, pay.created_at) AS credited_at
        FROM public.payments pay
        JOIN public.policies pol ON pol.id = pay.policy_id
        LEFT JOIN public.customers c ON c.id = pol.customer_id
        WHERE pol.agent_id = v_target_id
          AND LOWER(COALESCE(pol.status::TEXT, 'active')) NOT IN ('cancelled', 'rejected')
          AND LOWER(COALESCE(pay.status::TEXT, '')) = 'completed'
          AND COALESCE(pay.paid_date, pay.created_at) IS NOT NULL
    ),
    deduped AS (
        SELECT
            vp.*,
            EXTRACT(MONTH FROM vp.business_date)::INTEGER AS biz_month,
            EXTRACT(YEAR FROM vp.business_date)::INTEGER AS biz_year,
            public.get_date_fy_start_year(vp.business_date) AS event_fy,
            CASE
                WHEN vp.plan_type = 'RD' THEN ROUND(COALESCE(NULLIF(vp.raw_payment_amount, 0), vp.monthly_amount, 0)::NUMERIC, 2)
                ELSE ROUND(COALESCE(NULLIF(vp.fd_amount, 0), NULLIF(vp.raw_payment_amount, 0), 0)::NUMERIC, 2)
            END AS raw_business_amount,
            public.get_cmd_credit_percentage(vp.duration_years) AS weight_percentage,
            CASE
                WHEN vp.plan_type = 'RD' THEN ROW_NUMBER() OVER (
                    PARTITION BY vp.policy_id, vp.installment_number
                    ORDER BY vp.business_date ASC, vp.credited_at ASC, vp.payment_id ASC
                )
                ELSE ROW_NUMBER() OVER (
                    PARTITION BY vp.policy_id
                    ORDER BY vp.business_date ASC, vp.installment_number ASC, vp.credited_at ASC, vp.payment_id ASC
                )
            END AS attribution_rn
        FROM valid_payments vp
    ),
    fy_events AS (
        SELECT
            d.*,
            ROUND((d.raw_business_amount * d.weight_percentage) / 100.0, 2) AS cmd_eligible_amount
        FROM deduped d
        WHERE d.attribution_rn = 1
          AND d.raw_business_amount > 0
          AND d.event_fy = v_fy
          AND d.business_date >= v_bounds.fy_start_date
          AND d.business_date <= v_bounds.fy_end_date
    ),
    monthly_agg AS (
        SELECT
            fm.seq,
            fm.m AS month,
            fm.y AS year,
            to_char(make_date(fm.y, fm.m, 1), 'Mon YYYY') AS label,
            COALESCE(ROUND(SUM(fe.raw_business_amount), 2), 0) AS raw_total,
            COALESCE(ROUND(SUM(fe.cmd_eligible_amount) FILTER (WHERE fe.plan_type = 'RD'), 2), 0) AS rd_cmd,
            COALESCE(ROUND(SUM(fe.cmd_eligible_amount) FILTER (WHERE fe.plan_type = 'FD'), 2), 0) AS fd_cmd,
            COALESCE(ROUND(SUM(fe.cmd_eligible_amount) FILTER (WHERE fe.plan_type = 'PENS'), 2), 0) AS pension_cmd,
            COALESCE(ROUND(SUM(fe.cmd_eligible_amount), 2), 0) AS total_cmd,
            COALESCE(COUNT(*) FILTER (WHERE fe.plan_type = 'RD'), 0)::INTEGER AS rd_installments_count,
            COALESCE(COUNT(fe.payment_id), 0)::INTEGER AS entries_count
        FROM fy_months fm
        LEFT JOIN fy_events fe ON fe.biz_month = fm.m AND fe.biz_year = fm.y
        GROUP BY fm.seq, fm.m, fm.y
    )
    SELECT
        COALESCE((SELECT ROUND(SUM(raw_business_amount), 2) FROM fy_events), 0),
        COALESCE((SELECT ROUND(SUM(raw_business_amount), 2) FROM fy_events WHERE plan_type = 'RD'), 0),
        COALESCE((SELECT ROUND(SUM(raw_business_amount), 2) FROM fy_events WHERE plan_type = 'FD'), 0),
        COALESCE((SELECT ROUND(SUM(raw_business_amount), 2) FROM fy_events WHERE plan_type = 'PENS'), 0),
        COALESCE((SELECT ROUND(SUM(cmd_eligible_amount), 2) FROM fy_events), 0),
        COALESCE((SELECT ROUND(SUM(cmd_eligible_amount), 2) FROM fy_events WHERE plan_type = 'RD'), 0),
        COALESCE((SELECT ROUND(SUM(cmd_eligible_amount), 2) FROM fy_events WHERE plan_type = 'FD'), 0),
        COALESCE((SELECT ROUND(SUM(cmd_eligible_amount), 2) FROM fy_events WHERE plan_type = 'PENS'), 0),
        COALESCE((SELECT COUNT(*) FROM fy_events WHERE plan_type = 'RD'), 0)::INTEGER,
        COALESCE((SELECT COUNT(*) FROM fy_events), 0)::INTEGER,
        COALESCE((
            SELECT jsonb_agg(
                jsonb_build_object(
                    'month', ma.month,
                    'year', ma.year,
                    'label', ma.label,
                    'raw_total', ma.raw_total,
                    'rd_cmd', ma.rd_cmd,
                    'fd_cmd', ma.fd_cmd,
                    'pension_cmd', ma.pension_cmd,
                    'total_cmd', ma.total_cmd,
                    'rd_installments_count', ma.rd_installments_count,
                    'entries_count', ma.entries_count
                )
                ORDER BY ma.seq ASC
            )
            FROM monthly_agg ma
        ), '[]'::jsonb),
        COALESCE((
            SELECT jsonb_agg(
                jsonb_build_object(
                    'id', fe.payment_id,
                    'payment_id', fe.payment_id,
                    'policy_id', fe.policy_id,
                    'policy_number', fe.policy_number,
                    'customer_id', fe.customer_id,
                    'customer_name', fe.customer_name,
                    'plan_code', fe.plan_code,
                    'plan_type', fe.plan_type,
                    'duration_years', fe.duration_years,
                    'installment_number', fe.installment_number,
                    'business_date', fe.business_date,
                    'month', fe.biz_month,
                    'year', fe.biz_year,
                    'fy_start_year', fe.event_fy,
                    'raw_business_amount', fe.raw_business_amount,
                    'weight_percentage', fe.weight_percentage,
                    'cmd_eligible_amount', fe.cmd_eligible_amount
                )
                ORDER BY fe.business_date DESC, fe.credited_at DESC, fe.installment_number DESC
            )
            FROM fy_events fe
        ), '[]'::jsonb)
    INTO
        v_raw_total,
        v_rd_raw,
        v_fd_raw,
        v_pens_raw,
        v_cmd_total,
        v_rd_cmd,
        v_fd_cmd,
        v_pens_cmd,
        v_rd_inst_cnt,
        v_contrib_cnt,
        v_monthly,
        v_items;

    IF v_target_snap > 0 AND v_reward_snap > 0 THEN
        v_remaining := GREATEST(0, ROUND(v_target_snap - v_cmd_total, 2));
        v_pct := ROUND((v_cmd_total / v_target_snap) * 100.0, 2);
        v_qualified := (v_cmd_total >= v_target_snap);
        v_reward_earned := CASE WHEN v_qualified THEN v_reward_snap ELSE 0 END;

        IF v_qualified THEN
            v_status := 'achieved';
        ELSIF v_fy < v_cur_fy THEN
            v_status := 'not_achieved';
        ELSE
            v_status := 'in_progress';
        END IF;
    ELSE
        v_remaining := 0;
        v_pct := 0;
        v_qualified := false;
        v_reward_earned := 0;
        v_status := 'not_applicable';
    END IF;

    RETURN jsonb_build_object(
        'source', 'live_compute',
        'record_id', v_existing.id,
        'agent_id', v_target_id,
        'fy_start_year', v_bounds.fy_start_year,
        'fy_end_year', v_bounds.fy_end_year,
        'fy_label', v_bounds.fy_label,
        'fy_start_date', v_bounds.fy_start_date,
        'fy_end_date', v_bounds.fy_end_date,
        'is_locked', COALESCE(v_existing.is_locked, false),
        'is_closed_fy', (v_fy < v_cur_fy),
        'is_future_fy', (v_fy > v_cur_fy),
        'rank_snapshot', v_rank_snap,
        'rank_code_snapshot', v_code_snap,
        'rank_name_snapshot', v_name_snap,
        'cmd_target', v_target_snap,
        'cmd_reward', v_reward_snap,
        'raw_business_total', v_raw_total,
        'rd_raw_business', v_rd_raw,
        'fd_raw_business', v_fd_raw,
        'pension_raw_business', v_pens_raw,
        'total_cmd_business', v_cmd_total,
        'rd_cmd_business', v_rd_cmd,
        'fd_cmd_business', v_fd_cmd,
        'pension_cmd_business', v_pens_cmd,
        'remaining_amount', v_remaining,
        'achievement_pct', v_pct,
        'is_qualified', v_qualified,
        'reward_earned', v_reward_earned,
        'status', v_status,
        'award_payout_status', COALESCE(v_existing.award_payout_status, CASE WHEN v_qualified THEN 'eligible' WHEN v_fy < v_cur_fy THEN 'not_eligible' ELSE 'pending' END),
        'rd_installments_count', v_rd_inst_cnt,
        'contributions_count', v_contrib_cnt,
        'monthly_breakdown', v_monthly,
        'items', v_items
    );
END;
$$;

-- ----------------------------------------------------------------------------
-- 5. Snapshot Initializer & Open-FY Persistence Engine
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.ensure_agent_cmd_record(
    p_agent_id UUID,
    p_fy_start_year INTEGER
)
RETURNS UUID
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
    v_record_id UUID;
    v_cur_fy INTEGER := public.get_ist_fy_start_year(now());
    v_profile RECORD;
    v_slab RECORD;
    v_bounds RECORD;
    v_initial_status TEXT := 'in_progress';
    v_initial_payout TEXT := 'pending';
BEGIN
    SELECT id INTO v_record_id
    FROM public.agent_cmd_records
    WHERE agent_id = p_agent_id AND fy_start_year = p_fy_start_year;

    IF v_record_id IS NOT NULL THEN
        -- Existing FY record MUST preserve its snapshotted rank, target, and reward.
        RETURN v_record_id;
    END IF;

    -- Never auto-create records for closed past FYs or future FYs that have not started
    IF p_fy_start_year <> v_cur_fy THEN
        RETURN NULL;
    END IF;

    SELECT id, name, sponsor_code, rank, role, status, is_super_admin, is_admin
    INTO v_profile
    FROM public.profiles
    WHERE id = p_agent_id;

    IF v_profile.id IS NULL THEN
        RETURN NULL;
    END IF;

    -- Exclude admin / super-admin accounts from field-agent CMD awards
    IF COALESCE(v_profile.is_super_admin, false)
       OR COALESCE(v_profile.is_admin, false)
       OR LOWER(COALESCE(v_profile.role::TEXT, 'agent')) IN ('admin', 'super_admin') THEN
        RETURN NULL;
    END IF;

    SELECT * INTO v_bounds FROM public.get_cmd_fy_bounds(p_fy_start_year);
    SELECT * INTO v_slab FROM public.get_cmd_slab_for_rank(COALESCE(v_profile.rank, 1));

    IF COALESCE(v_slab.cmd_target, 0) <= 0 OR COALESCE(v_slab.cmd_reward, 0) <= 0 THEN
        v_initial_status := 'not_applicable';
        v_initial_payout := 'not_eligible';
    END IF;

    INSERT INTO public.agent_cmd_records (
        agent_id,
        fy_start_year,
        fy_end_year,
        fy_label,
        fy_start_date,
        fy_end_date,
        rank_snapshot,
        rank_code_snapshot,
        rank_name_snapshot,
        agent_name_snapshot,
        sponsor_code_snapshot,
        agent_status_snapshot,
        cmd_target_snapshot,
        cmd_reward_snapshot,
        status,
        award_payout_status
    )
    VALUES (
        p_agent_id,
        v_bounds.fy_start_year,
        v_bounds.fy_end_year,
        v_bounds.fy_label,
        v_bounds.fy_start_date,
        v_bounds.fy_end_date,
        v_slab.rank,
        v_slab.rank_code,
        v_slab.rank_name,
        v_profile.name,
        v_profile.sponsor_code,
        LOWER(COALESCE(v_profile.status::TEXT, 'active')),
        v_slab.cmd_target,
        v_slab.cmd_reward,
        v_initial_status,
        v_initial_payout
    )
    ON CONFLICT (agent_id, fy_start_year) DO NOTHING;

    SELECT id INTO v_record_id
    FROM public.agent_cmd_records
    WHERE agent_id = p_agent_id AND fy_start_year = p_fy_start_year;

    RETURN v_record_id;
END;
$$;

CREATE OR REPLACE FUNCTION public.recalculate_agent_cmd_fy(
    p_agent_id UUID,
    p_fy_start_year INTEGER
)
RETURNS BOOLEAN
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
    v_cur_fy INTEGER := public.get_ist_fy_start_year(now());
    v_rec RECORD;
    v_rec_id UUID;
    v_bounds RECORD;
    v_raw_total NUMERIC(14,2) := 0;
    v_rd_raw NUMERIC(14,2) := 0;
    v_fd_raw NUMERIC(14,2) := 0;
    v_pens_raw NUMERIC(14,2) := 0;
    v_cmd_total NUMERIC(14,2) := 0;
    v_rd_cmd NUMERIC(14,2) := 0;
    v_fd_cmd NUMERIC(14,2) := 0;
    v_pens_cmd NUMERIC(14,2) := 0;
    v_remaining NUMERIC(14,2) := 0;
    v_pct NUMERIC(8,2) := 0;
    v_qualified BOOLEAN := false;
    v_reward NUMERIC(14,2) := 0;
    v_status TEXT := 'in_progress';
    v_payout_status TEXT := 'pending';
    v_rd_inst_cnt INTEGER := 0;
    v_contrib_cnt INTEGER := 0;
    v_monthly JSONB := '[]'::jsonb;
BEGIN
    -- Strictly refuse closed past FYs and future FYs
    IF p_fy_start_year IS NULL OR p_fy_start_year <> v_cur_fy THEN
        RETURN false;
    END IF;

    IF public.is_cmd_fy_closed_or_locked(p_fy_start_year, p_agent_id) THEN
        RETURN false;
    END IF;

    v_rec_id := public.ensure_agent_cmd_record(p_agent_id, p_fy_start_year);
    IF v_rec_id IS NULL THEN
        RETURN false;
    END IF;

    SELECT * INTO v_rec
    FROM public.agent_cmd_records
    WHERE id = v_rec_id
    FOR UPDATE;

    IF v_rec.id IS NULL OR COALESCE(v_rec.is_locked, false) = true THEN
        RETURN false;
    END IF;

    SELECT * INTO v_bounds FROM public.get_cmd_fy_bounds(p_fy_start_year);

    -- Rebuild only unlocked contributions for this agent & open FY cleanly inside the transaction
    DELETE FROM public.agent_cmd_contributions
    WHERE cmd_record_id = v_rec.id;

    WITH valid_payments AS (
        SELECT
            pay.id AS payment_id,
            pay.policy_id,
            pol.agent_id,
            pol.customer_id,
            COALESCE(c.name, '—') AS customer_name,
            COALESCE(pol.policy_number, '—') AS policy_number,
            COALESCE(pol.plan_code, pol.plan_type::TEXT, 'RD') AS plan_code,
            public.resolve_plan_category(pol.plan_type::TEXT, pol.plan_code::TEXT) AS plan_type,
            public.get_cmd_policy_duration_years(
                pol.plan_code::TEXT,
                pol.plan_type::TEXT,
                pol.policy_year,
                pol.total_installments
            ) AS duration_years,
            GREATEST(1, COALESCE(pay.installment_number, 1))::INTEGER AS installment_number,
            ROUND(COALESCE(NULLIF(pay.amount, 0), pol.monthly_amount, pol.fd_amount, 0)::NUMERIC, 2) AS raw_payment_amount,
            ROUND(COALESCE(pol.monthly_amount, 0)::NUMERIC, 2) AS monthly_amount,
            ROUND(COALESCE(pol.fd_amount, 0)::NUMERIC, 2) AS fd_amount,
            (COALESCE(pay.paid_date, pay.created_at) AT TIME ZONE 'Asia/Kolkata')::DATE AS business_date,
            COALESCE(pay.paid_date, pay.created_at) AS credited_at
        FROM public.payments pay
        JOIN public.policies pol ON pol.id = pay.policy_id
        LEFT JOIN public.customers c ON c.id = pol.customer_id
        WHERE pol.agent_id = p_agent_id
          AND LOWER(COALESCE(pol.status::TEXT, 'active')) NOT IN ('cancelled', 'rejected')
          AND LOWER(COALESCE(pay.status::TEXT, '')) = 'completed'
          AND COALESCE(pay.paid_date, pay.created_at) IS NOT NULL
    ),
    deduped AS (
        SELECT
            vp.*,
            EXTRACT(MONTH FROM vp.business_date)::INTEGER AS biz_month,
            EXTRACT(YEAR FROM vp.business_date)::INTEGER AS biz_year,
            public.get_date_fy_start_year(vp.business_date) AS event_fy,
            CASE
                WHEN vp.plan_type = 'RD' THEN ROUND(COALESCE(NULLIF(vp.raw_payment_amount, 0), vp.monthly_amount, 0)::NUMERIC, 2)
                ELSE ROUND(COALESCE(NULLIF(vp.fd_amount, 0), NULLIF(vp.raw_payment_amount, 0), 0)::NUMERIC, 2)
            END AS raw_business_amount,
            public.get_cmd_credit_percentage(vp.duration_years) AS weight_percentage,
            CASE
                WHEN vp.plan_type = 'RD' THEN ROW_NUMBER() OVER (
                    PARTITION BY vp.policy_id, vp.installment_number
                    ORDER BY vp.business_date ASC, vp.credited_at ASC, vp.payment_id ASC
                )
                ELSE ROW_NUMBER() OVER (
                    PARTITION BY vp.policy_id
                    ORDER BY vp.business_date ASC, vp.installment_number ASC, vp.credited_at ASC, vp.payment_id ASC
                )
            END AS attribution_rn
        FROM valid_payments vp
    )
    INSERT INTO public.agent_cmd_contributions (
        cmd_record_id,
        agent_id,
        fy_start_year,
        policy_id,
        payment_id,
        policy_number,
        customer_id,
        customer_name,
        plan_code,
        plan_type,
        duration_years,
        installment_number,
        business_date,
        month,
        year,
        raw_business_amount,
        weight_percentage,
        cmd_eligible_amount
    )
    SELECT
        v_rec.id,
        p_agent_id,
        p_fy_start_year,
        d.policy_id,
        d.payment_id,
        d.policy_number,
        d.customer_id,
        d.customer_name,
        d.plan_code,
        d.plan_type,
        d.duration_years,
        d.installment_number,
        d.business_date,
        d.biz_month,
        d.biz_year,
        d.raw_business_amount,
        d.weight_percentage,
        ROUND((d.raw_business_amount * d.weight_percentage) / 100.0, 2)
    FROM deduped d
    WHERE d.attribution_rn = 1
      AND d.raw_business_amount > 0
      AND d.event_fy = p_fy_start_year
      AND d.business_date >= v_bounds.fy_start_date
      AND d.business_date <= v_bounds.fy_end_date
    ON CONFLICT DO NOTHING;

    WITH fy_months AS (
        SELECT
            gs AS seq,
            CASE WHEN gs <= 9 THEN gs + 3 ELSE gs - 9 END AS m,
            CASE WHEN gs <= 9 THEN p_fy_start_year ELSE p_fy_start_year + 1 END AS y
        FROM generate_series(1, 12) gs
    ),
    monthly_agg AS (
        SELECT
            fm.seq,
            fm.m AS month,
            fm.y AS year,
            to_char(make_date(fm.y, fm.m, 1), 'Mon YYYY') AS label,
            COALESCE(ROUND(SUM(c.raw_business_amount), 2), 0) AS raw_total,
            COALESCE(ROUND(SUM(c.cmd_eligible_amount) FILTER (WHERE c.plan_type = 'RD'), 2), 0) AS rd_cmd,
            COALESCE(ROUND(SUM(c.cmd_eligible_amount) FILTER (WHERE c.plan_type = 'FD'), 2), 0) AS fd_cmd,
            COALESCE(ROUND(SUM(c.cmd_eligible_amount) FILTER (WHERE c.plan_type = 'PENS'), 2), 0) AS pension_cmd,
            COALESCE(ROUND(SUM(c.cmd_eligible_amount), 2), 0) AS total_cmd,
            COALESCE(COUNT(*) FILTER (WHERE c.plan_type = 'RD'), 0)::INTEGER AS rd_installments_count,
            COALESCE(COUNT(c.id), 0)::INTEGER AS entries_count
        FROM fy_months fm
        LEFT JOIN public.agent_cmd_contributions c
               ON c.cmd_record_id = v_rec.id
              AND c.month = fm.m
              AND c.year = fm.y
        GROUP BY fm.seq, fm.m, fm.y
    )
    SELECT
        COALESCE((SELECT ROUND(SUM(raw_business_amount), 2) FROM public.agent_cmd_contributions WHERE cmd_record_id = v_rec.id), 0),
        COALESCE((SELECT ROUND(SUM(raw_business_amount), 2) FROM public.agent_cmd_contributions WHERE cmd_record_id = v_rec.id AND plan_type = 'RD'), 0),
        COALESCE((SELECT ROUND(SUM(raw_business_amount), 2) FROM public.agent_cmd_contributions WHERE cmd_record_id = v_rec.id AND plan_type = 'FD'), 0),
        COALESCE((SELECT ROUND(SUM(raw_business_amount), 2) FROM public.agent_cmd_contributions WHERE cmd_record_id = v_rec.id AND plan_type = 'PENS'), 0),
        COALESCE((SELECT ROUND(SUM(cmd_eligible_amount), 2) FROM public.agent_cmd_contributions WHERE cmd_record_id = v_rec.id), 0),
        COALESCE((SELECT ROUND(SUM(cmd_eligible_amount), 2) FROM public.agent_cmd_contributions WHERE cmd_record_id = v_rec.id AND plan_type = 'RD'), 0),
        COALESCE((SELECT ROUND(SUM(cmd_eligible_amount), 2) FROM public.agent_cmd_contributions WHERE cmd_record_id = v_rec.id AND plan_type = 'FD'), 0),
        COALESCE((SELECT ROUND(SUM(cmd_eligible_amount), 2) FROM public.agent_cmd_contributions WHERE cmd_record_id = v_rec.id AND plan_type = 'PENS'), 0),
        COALESCE((SELECT COUNT(*) FROM public.agent_cmd_contributions WHERE cmd_record_id = v_rec.id AND plan_type = 'RD'), 0)::INTEGER,
        COALESCE((SELECT COUNT(*) FROM public.agent_cmd_contributions WHERE cmd_record_id = v_rec.id), 0)::INTEGER,
        COALESCE((
            SELECT jsonb_agg(
                jsonb_build_object(
                    'month', ma.month,
                    'year', ma.year,
                    'label', ma.label,
                    'raw_total', ma.raw_total,
                    'rd_cmd', ma.rd_cmd,
                    'fd_cmd', ma.fd_cmd,
                    'pension_cmd', ma.pension_cmd,
                    'total_cmd', ma.total_cmd,
                    'rd_installments_count', ma.rd_installments_count,
                    'entries_count', ma.entries_count
                )
                ORDER BY ma.seq ASC
            )
            FROM monthly_agg ma
        ), '[]'::jsonb)
    INTO
        v_raw_total,
        v_rd_raw,
        v_fd_raw,
        v_pens_raw,
        v_cmd_total,
        v_rd_cmd,
        v_fd_cmd,
        v_pens_cmd,
        v_rd_inst_cnt,
        v_contrib_cnt,
        v_monthly;

    -- Evaluate strictly against immutable snapshotted target & reward
    IF v_rec.cmd_target_snapshot > 0 AND v_rec.cmd_reward_snapshot > 0 THEN
        v_remaining := GREATEST(0, ROUND(v_rec.cmd_target_snapshot - v_cmd_total, 2));
        v_pct := ROUND((v_cmd_total / v_rec.cmd_target_snapshot) * 100.0, 2);
        v_qualified := (v_cmd_total >= v_rec.cmd_target_snapshot);
        v_reward := CASE WHEN v_qualified THEN v_rec.cmd_reward_snapshot ELSE 0 END;
        v_status := CASE WHEN v_qualified THEN 'achieved' ELSE 'in_progress' END;

        -- Preserve approved/paid payout statuses once granted
        IF v_rec.award_payout_status IN ('approved', 'paid') THEN
            v_payout_status := v_rec.award_payout_status;
        ELSIF v_qualified THEN
            v_payout_status := 'eligible';
        ELSE
            v_payout_status := 'pending';
        END IF;
    ELSE
        v_remaining := 0;
        v_pct := 0;
        v_qualified := false;
        v_reward := 0;
        v_status := 'not_applicable';
        v_payout_status := 'not_eligible';
    END IF;

    UPDATE public.agent_cmd_records
    SET
        raw_business_total = v_raw_total,
        rd_raw_business = v_rd_raw,
        fd_raw_business = v_fd_raw,
        pension_raw_business = v_pens_raw,
        total_cmd_business = v_cmd_total,
        rd_cmd_business = v_rd_cmd,
        fd_cmd_business = v_fd_cmd,
        pension_cmd_business = v_pens_cmd,
        remaining_amount = v_remaining,
        achievement_pct = v_pct,
        is_qualified = v_qualified,
        reward_earned = v_reward,
        status = v_status,
        award_payout_status = v_payout_status,
        rd_installments_count = v_rd_inst_cnt,
        contributions_count = v_contrib_cnt,
        monthly_breakdown = v_monthly,
        achieved_at = CASE WHEN v_qualified THEN COALESCE(achieved_at, now()) ELSE achieved_at END,
        last_calculated_at = now(),
        updated_at = now()
    WHERE id = v_rec.id;

    RETURN true;
END;
$$;

-- ----------------------------------------------------------------------------
-- 6. Authenticated RPCs: Open-FY Sync, Admin FY Finalize/Lock & Payout Status
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.sync_cmd_financial_year(
    p_fy_start_year INTEGER DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
    v_caller UUID := auth.uid();
    v_is_admin BOOLEAN := false;
    v_cur_fy INTEGER := public.get_ist_fy_start_year(now());
    v_fy INTEGER := COALESCE(p_fy_start_year, v_cur_fy);
    v_agent_rec RECORD;
    v_synced INTEGER := 0;
    v_skipped INTEGER := 0;
BEGIN
    IF v_caller IS NULL AND COALESCE(auth.role(), '') <> 'service_role' THEN
        RAISE EXCEPTION 'Authentication required';
    END IF;

    IF COALESCE(auth.role(), '') = 'service_role' THEN
        v_is_admin := true;
    ELSE
        v_is_admin := COALESCE(public.is_admin(), false) OR COALESCE(public.is_super_admin(), false);
    END IF;

    IF v_fy < v_cur_fy THEN
        RETURN jsonb_build_object(
            'success', false,
            'locked', true,
            'reason', 'closed_fy_locked',
            'fy_start_year', v_fy,
            'current_ist_fy', v_cur_fy
        );
    END IF;

    IF v_fy > v_cur_fy THEN
        RETURN jsonb_build_object(
            'success', false,
            'future_fy', true,
            'reason', 'future_fy_not_started',
            'fy_start_year', v_fy,
            'current_ist_fy', v_cur_fy
        );
    END IF;

    IF v_is_admin THEN
        FOR v_agent_rec IN
            SELECT p.id
            FROM public.profiles p
            WHERE COALESCE(p.is_super_admin, false) = false
              AND COALESCE(p.is_admin, false) = false
              AND LOWER(COALESCE(p.role::TEXT, 'agent')) NOT IN ('admin', 'super_admin')
            ORDER BY p.id
        LOOP
            IF public.recalculate_agent_cmd_fy(v_agent_rec.id, v_fy) THEN
                v_synced := v_synced + 1;
            ELSE
                v_skipped := v_skipped + 1;
            END IF;
        END LOOP;
    ELSE
        IF public.recalculate_agent_cmd_fy(v_caller, v_fy) THEN
            v_synced := 1;
        ELSE
            v_skipped := 1;
        END IF;
    END IF;

    RETURN jsonb_build_object(
        'success', true,
        'fy_start_year', v_fy,
        'records_synced', v_synced,
        'records_skipped', v_skipped
    );
END;
$$;

CREATE OR REPLACE FUNCTION public.finalize_cmd_financial_year(
    p_fy_start_year INTEGER
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
    v_caller UUID := auth.uid();
    v_is_admin BOOLEAN := false;
    v_cur_fy INTEGER := public.get_ist_fy_start_year(now());
    v_locked_cnt INTEGER := 0;
BEGIN
    IF v_caller IS NULL AND COALESCE(auth.role(), '') <> 'service_role' THEN
        RAISE EXCEPTION 'Authentication required';
    END IF;

    IF COALESCE(auth.role(), '') = 'service_role' THEN
        v_is_admin := true;
    ELSE
        v_is_admin := COALESCE(public.is_admin(), false) OR COALESCE(public.is_super_admin(), false);
    END IF;

    IF NOT v_is_admin THEN
        RAISE EXCEPTION 'Unauthorized: only administrators can finalize and lock a CMD financial year';
    END IF;

    IF p_fy_start_year IS NULL OR p_fy_start_year > v_cur_fy THEN
        RAISE EXCEPTION 'Cannot finalize a future CMD financial year (%)', p_fy_start_year;
    END IF;

    -- Refresh unlocked current-FY rows once before sealing
    IF p_fy_start_year = v_cur_fy THEN
        PERFORM public.sync_cmd_financial_year(p_fy_start_year);
    END IF;

    -- Mark unqualified open records as not_achieved/not_eligible upon finalization, then seal is_locked = true
    UPDATE public.agent_cmd_records
    SET
        status = CASE
            WHEN cmd_target_snapshot <= 0 THEN 'not_applicable'
            WHEN is_qualified THEN 'achieved'
            ELSE 'not_achieved'
        END,
        award_payout_status = CASE
            WHEN award_payout_status IN ('approved', 'paid') THEN award_payout_status
            WHEN is_qualified THEN 'eligible'
            ELSE 'not_eligible'
        END,
        is_locked = true,
        locked_at = COALESCE(locked_at, now()),
        locked_by = COALESCE(locked_by, v_caller),
        updated_at = now()
    WHERE fy_start_year = p_fy_start_year
      AND COALESCE(is_locked, false) = false;

    GET DIAGNOSTICS v_locked_cnt = ROW_COUNT;

    RETURN jsonb_build_object(
        'success', true,
        'fy_start_year', p_fy_start_year,
        'records_locked', v_locked_cnt
    );
END;
$$;

CREATE OR REPLACE FUNCTION public.update_cmd_award_payout_status(
    p_record_id UUID,
    p_payout_status TEXT
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
    v_caller UUID := auth.uid();
    v_is_admin BOOLEAN := false;
    v_rec RECORD;
    v_next TEXT := LOWER(BTRIM(COALESCE(p_payout_status, '')));
BEGIN
    IF v_caller IS NULL AND COALESCE(auth.role(), '') <> 'service_role' THEN
        RAISE EXCEPTION 'Authentication required';
    END IF;

    IF COALESCE(auth.role(), '') = 'service_role' THEN
        v_is_admin := true;
    ELSE
        v_is_admin := COALESCE(public.is_admin(), false) OR COALESCE(public.is_super_admin(), false);
    END IF;

    IF NOT v_is_admin THEN
        RAISE EXCEPTION 'Unauthorized: only administrators can update CMD award payout status';
    END IF;

    IF v_next NOT IN ('eligible', 'approved', 'paid') THEN
        RAISE EXCEPTION 'Invalid CMD award payout status: %', p_payout_status;
    END IF;

    SELECT * INTO v_rec
    FROM public.agent_cmd_records
    WHERE id = p_record_id
    FOR UPDATE;

    IF v_rec.id IS NULL THEN
        RAISE EXCEPTION 'CMD record not found: %', p_record_id;
    END IF;

    IF NOT COALESCE(v_rec.is_qualified, false) OR COALESCE(v_rec.reward_earned, 0) <= 0 THEN
        RAISE EXCEPTION 'Only qualified CMD award records can be approved or paid';
    END IF;

    IF v_rec.award_payout_status = 'paid' THEN
        RAISE EXCEPTION 'IMMUTABLE: Paid CMD awards cannot be modified';
    END IF;

    UPDATE public.agent_cmd_records
    SET
        award_payout_status = v_next,
        updated_at = now()
    WHERE id = v_rec.id;

    RETURN jsonb_build_object(
        'success', true,
        'record_id', v_rec.id,
        'award_payout_status', v_next
    );
END;
$$;

-- ----------------------------------------------------------------------------
-- 7. Automatic Open-FY Sync Triggers on Payments & Policies (Non-Interfering)
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.trg_sync_cmd_on_payment()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
    v_cur_fy INTEGER := public.get_ist_fy_start_year(now());
    v_pol_id UUID;
    v_agent_id UUID;
    v_fy INTEGER;
BEGIN
    v_pol_id := COALESCE(NEW.policy_id, OLD.policy_id);
    IF v_pol_id IS NULL THEN
        RETURN COALESCE(NEW, OLD);
    END IF;

    SELECT agent_id INTO v_agent_id FROM public.policies WHERE id = v_pol_id;
    IF v_agent_id IS NULL THEN
        RETURN COALESCE(NEW, OLD);
    END IF;

    IF TG_OP IN ('INSERT', 'UPDATE') AND COALESCE(NEW.paid_date, NEW.created_at) IS NOT NULL THEN
        v_fy := public.get_ist_fy_start_year(COALESCE(NEW.paid_date, NEW.created_at));
        IF v_fy = v_cur_fy AND NOT public.is_cmd_fy_closed_or_locked(v_fy, v_agent_id) THEN
            PERFORM public.recalculate_agent_cmd_fy(v_agent_id, v_fy);
        END IF;
    END IF;

    IF TG_OP IN ('DELETE', 'UPDATE') AND COALESCE(OLD.paid_date, OLD.created_at) IS NOT NULL THEN
        v_fy := public.get_ist_fy_start_year(COALESCE(OLD.paid_date, OLD.created_at));
        IF v_fy = v_cur_fy
           AND NOT public.is_cmd_fy_closed_or_locked(v_fy, v_agent_id)
           AND EXISTS (
               SELECT 1 FROM public.agent_cmd_records r
               WHERE r.agent_id = v_agent_id AND r.fy_start_year = v_fy
           ) THEN
            PERFORM public.recalculate_agent_cmd_fy(v_agent_id, v_fy);
        END IF;
    END IF;

    RETURN COALESCE(NEW, OLD);
END;
$$;

DROP TRIGGER IF EXISTS trg_payments_sync_cmd ON public.payments;
CREATE TRIGGER trg_payments_sync_cmd
AFTER INSERT OR UPDATE OR DELETE ON public.payments
FOR EACH ROW
EXECUTE FUNCTION public.trg_sync_cmd_on_payment();

CREATE OR REPLACE FUNCTION public.trg_sync_cmd_on_policy()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
    v_cur_fy INTEGER := public.get_ist_fy_start_year(now());
BEGIN
    IF TG_OP IN ('UPDATE', 'DELETE') AND OLD.agent_id IS NOT NULL THEN
        IF NOT public.is_cmd_fy_closed_or_locked(v_cur_fy, OLD.agent_id)
           AND EXISTS (
               SELECT 1 FROM public.agent_cmd_records r
               WHERE r.agent_id = OLD.agent_id AND r.fy_start_year = v_cur_fy
           ) THEN
            PERFORM public.recalculate_agent_cmd_fy(OLD.agent_id, v_cur_fy);
        END IF;
    END IF;

    IF TG_OP = 'UPDATE' AND NEW.agent_id IS NOT NULL AND NEW.agent_id IS DISTINCT FROM OLD.agent_id THEN
        IF NOT public.is_cmd_fy_closed_or_locked(v_cur_fy, NEW.agent_id)
           AND EXISTS (
               SELECT 1 FROM public.agent_cmd_records r
               WHERE r.agent_id = NEW.agent_id AND r.fy_start_year = v_cur_fy
           ) THEN
            PERFORM public.recalculate_agent_cmd_fy(NEW.agent_id, v_cur_fy);
        END IF;
    END IF;

    RETURN COALESCE(NEW, OLD);
END;
$$;

DROP TRIGGER IF EXISTS trg_policies_sync_cmd ON public.policies;
CREATE TRIGGER trg_policies_sync_cmd
AFTER UPDATE OF status, plan_code, plan_type, policy_year, monthly_amount, fd_amount, agent_id OR DELETE ON public.policies
FOR EACH ROW
EXECUTE FUNCTION public.trg_sync_cmd_on_policy();

-- ----------------------------------------------------------------------------
-- 8. Row Level Security (Strict Agent Self-Isolation + Admin Audit Access)
-- ----------------------------------------------------------------------------
ALTER TABLE public.agent_cmd_records ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.agent_cmd_contributions ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "agent_cmd_records_select_policy" ON public.agent_cmd_records;
CREATE POLICY "agent_cmd_records_select_policy"
    ON public.agent_cmd_records
    FOR SELECT
    TO authenticated
    USING (
        agent_id = auth.uid()
        OR COALESCE(public.is_admin(), false)
        OR COALESCE(public.is_super_admin(), false)
    );

DROP POLICY IF EXISTS "agent_cmd_contributions_select_policy" ON public.agent_cmd_contributions;
CREATE POLICY "agent_cmd_contributions_select_policy"
    ON public.agent_cmd_contributions
    FOR SELECT
    TO authenticated
    USING (
        agent_id = auth.uid()
        OR COALESCE(public.is_admin(), false)
        OR COALESCE(public.is_super_admin(), false)
    );

-- ----------------------------------------------------------------------------
-- 9. Table Write Restrictions & Strict Function Privileges (Supabase-safe)
--    Explicitly revokes default `anon` / `authenticated` / `PUBLIC` privileges
--    on ALL internal SECURITY DEFINER & trigger functions, then grants EXECUTE
--    only on the audited client-facing RPCs and pure read helpers.
-- ----------------------------------------------------------------------------
REVOKE INSERT, UPDATE, DELETE, TRUNCATE ON public.agent_cmd_records FROM PUBLIC, anon, authenticated;
REVOKE INSERT, UPDATE, DELETE, TRUNCATE ON public.agent_cmd_contributions FROM PUBLIC, anon, authenticated;

REVOKE ALL ON FUNCTION public.get_ist_fy_start_year(TIMESTAMPTZ) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.get_date_fy_start_year(DATE) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.get_cmd_fy_bounds(INTEGER) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.get_cmd_policy_duration_years(TEXT, TEXT, INTEGER, INTEGER) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.get_cmd_credit_percentage(INTEGER) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.get_cmd_slab_for_rank(INTEGER) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.is_cmd_fy_closed_or_locked(INTEGER, UUID) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.trg_protect_locked_agent_cmd_record() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.trg_protect_locked_agent_cmd_contrib() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.compute_agent_cmd_breakdown(UUID, INTEGER) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.ensure_agent_cmd_record(UUID, INTEGER) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.recalculate_agent_cmd_fy(UUID, INTEGER) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.sync_cmd_financial_year(INTEGER) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.finalize_cmd_financial_year(INTEGER) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.update_cmd_award_payout_status(UUID, TEXT) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.trg_sync_cmd_on_payment() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.trg_sync_cmd_on_policy() FROM PUBLIC, anon, authenticated;

GRANT EXECUTE ON FUNCTION public.get_ist_fy_start_year(TIMESTAMPTZ) TO authenticated;
GRANT EXECUTE ON FUNCTION public.get_date_fy_start_year(DATE) TO authenticated;
GRANT EXECUTE ON FUNCTION public.get_cmd_fy_bounds(INTEGER) TO authenticated;
GRANT EXECUTE ON FUNCTION public.get_cmd_policy_duration_years(TEXT, TEXT, INTEGER, INTEGER) TO authenticated;
GRANT EXECUTE ON FUNCTION public.get_cmd_credit_percentage(INTEGER) TO authenticated;
GRANT EXECUTE ON FUNCTION public.get_cmd_slab_for_rank(INTEGER) TO authenticated;
GRANT EXECUTE ON FUNCTION public.compute_agent_cmd_breakdown(UUID, INTEGER) TO authenticated;
GRANT EXECUTE ON FUNCTION public.sync_cmd_financial_year(INTEGER) TO authenticated;
GRANT EXECUTE ON FUNCTION public.finalize_cmd_financial_year(INTEGER) TO authenticated;
GRANT EXECUTE ON FUNCTION public.update_cmd_award_payout_status(UUID, TEXT) TO authenticated;

COMMIT;
