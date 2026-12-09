-- ============================================================================
-- APEX PERFORMANCE PORTAL — MONTHLY PAYOUT = COMMISSION + MFA + CMD
-- Target Environment: Supabase Project (qiqjclgmetycxfjeozvm)
-- Date: 2026-12-09 (IST)
-- Execution Policy: MANUAL REVIEW & EXECUTION VIA SUPABASE SQL EDITOR ONLY.
--
-- Payout for a month (generate_monthly_payouts) now contains:
--   1. Commission       : unpaid commission_ledger rows up to the cycle (as before)
--   2. MFA reward       : every ACHIEVED monthly MFA (reward_earned > 0) for that
--                         month or earlier that has not been paid yet
--   3. CMD award        : every QUALIFIED annual CMD award whose financial year
--                         ended (31 March) on or before the cycle — i.e. paid in
--                         the March payout — not yet paid / not marked paid by hand
--   + Life business     : agent's own lifetime business up to the cycle (display)
--
--   TDS 5% + admin 5% are deducted from COMMISSION ONLY; MFA & CMD are paid in full.
--   gross_amount = commission + MFA + CMD;  net = gross - TDS - admin.
--   Minimum net payout ₹100 (unchanged); below it everything carries forward.
--   Re-running for a month merges new items into payouts still 'generated'.
--
-- Each reward is linked once in payout_rewards (UNIQUE), so it can never be
-- paid twice. When a payout is approved/paid, linked CMD awards follow
-- (award_payout_status approved/paid) so the CMD Awards page stays in sync.
-- Safe & idempotent: may be re-run.
-- ============================================================================

BEGIN;

-- ----------------------------------------------------------------------------
-- 1. Payout breakdown columns
-- ----------------------------------------------------------------------------
ALTER TABLE public.payouts ADD COLUMN IF NOT EXISTS commission_amount NUMERIC(14,2);
ALTER TABLE public.payouts ADD COLUMN IF NOT EXISTS mfa_amount NUMERIC(14,2) NOT NULL DEFAULT 0;
ALTER TABLE public.payouts ADD COLUMN IF NOT EXISTS cmd_amount NUMERIC(14,2) NOT NULL DEFAULT 0;
ALTER TABLE public.payouts ADD COLUMN IF NOT EXISTS life_business NUMERIC(16,2);

-- Existing payouts were commission-only
UPDATE public.payouts SET commission_amount = gross_amount WHERE commission_amount IS NULL;

-- ----------------------------------------------------------------------------
-- 2. Reward links (one row per MFA month / CMD year paid in a payout)
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.payout_rewards (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    payout_id UUID NOT NULL REFERENCES public.payouts(id) ON DELETE CASCADE,
    agent_id UUID NOT NULL REFERENCES public.profiles(id) ON DELETE CASCADE,
    reward_type TEXT NOT NULL CHECK (reward_type IN ('MFA', 'CMD')),
    source_record_id UUID NOT NULL,
    period_label TEXT NOT NULL,
    period_month INTEGER,
    period_year INTEGER,
    rank_code TEXT,
    target_amount NUMERIC(14,2),
    achieved_amount NUMERIC(14,2),
    amount NUMERIC(14,2) NOT NULL CHECK (amount > 0),
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    CONSTRAINT uq_payout_rewards_source UNIQUE (reward_type, source_record_id)
);
CREATE INDEX IF NOT EXISTS idx_payout_rewards_payout ON public.payout_rewards (payout_id);
CREATE INDEX IF NOT EXISTS idx_payout_rewards_agent ON public.payout_rewards (agent_id);

ALTER TABLE public.payout_rewards ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "payout_rewards_select" ON public.payout_rewards;
CREATE POLICY "payout_rewards_select" ON public.payout_rewards
    FOR SELECT TO authenticated
    USING (
        agent_id = auth.uid()
        OR COALESCE(public.is_admin(), false)
        OR COALESCE(public.is_super_admin(), false)
    );
REVOKE ALL ON TABLE public.payout_rewards FROM anon;
REVOKE INSERT, UPDATE, DELETE, TRUNCATE ON TABLE public.payout_rewards FROM authenticated;
GRANT SELECT ON TABLE public.payout_rewards TO authenticated;

-- ----------------------------------------------------------------------------
-- 3. Payout generator
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.generate_monthly_payouts(
    p_month INTEGER,
    p_year INTEGER
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
    c_min_payout CONSTANT NUMERIC(12,2) := 100.00;
    v_target_ym INTEGER;
    v_cycle_end TIMESTAMPTZ;
    v_created INTEGER := 0;
    v_updated INTEGER := 0;
    v_skipped INTEGER := 0;
    v_carried_forward_entries INTEGER := 0;
    v_mfa_added INTEGER := 0;
    v_cmd_added INTEGER := 0;
    v_agent_rec RECORD;
    v_existing RECORD;
    v_eligible_ids UUID[];
    v_unpaid_count INTEGER;
    v_prior_count INTEGER;
    v_comm NUMERIC(14,2);
    v_mfa NUMERIC(14,2);
    v_cmd NUMERIC(14,2);
    v_mfa_n INTEGER;
    v_cmd_n INTEGER;
    v_tot_comm NUMERIC(14,2);
    v_tot_mfa NUMERIC(14,2);
    v_tot_cmd NUMERIC(14,2);
    v_gross NUMERIC(14,2);
    v_tds NUMERIC(14,2);
    v_admin NUMERIC(14,2);
    v_net NUMERIC(14,2);
    v_life NUMERIC(16,2);
    v_payout_id UUID;
BEGIN
    IF COALESCE(auth.role(), '') <> 'service_role'
       AND NOT (COALESCE(public.is_admin(), false) OR COALESCE(public.is_super_admin(), false)) THEN
        RAISE EXCEPTION 'Unauthorized: only authorized administrators can generate payouts';
    END IF;

    IF p_month IS NULL OR p_month < 1 OR p_month > 12 OR p_year IS NULL OR p_year < 2000 THEN
        RAISE EXCEPTION 'Invalid payout cycle period: month=%, year=%', p_month, p_year;
    END IF;

    v_target_ym := (p_year * 100) + p_month;
    -- First moment after the cycle month, in IST
    v_cycle_end := (make_date(p_year, p_month, 1) + INTERVAL '1 month')::TIMESTAMP AT TIME ZONE 'Asia/Kolkata';

    -- Eligible MFA rewards (achieved, unpaid, up to the cycle month)
    CREATE TEMP TABLE IF NOT EXISTS _po_mfa (id UUID, agent_id UUID, month INT, year INT, rank_code TEXT, target NUMERIC, credit NUMERIC, amount NUMERIC) ON COMMIT DROP;
    TRUNCATE _po_mfa;
    INSERT INTO _po_mfa
    SELECT r.id, r.agent_id, r.month, r.year, r.rank_code_snapshot, r.mfa_target_snapshot, r.total_mfa_credit, r.reward_earned
    FROM public.agent_mfa_records r
    WHERE ((r.year * 100) + r.month) <= v_target_ym
      AND (r.status = 'achieved' OR COALESCE(r.is_qualified, false))
      AND COALESCE(r.reward_earned, 0) > 0
      AND NOT EXISTS (SELECT 1 FROM public.payout_rewards pr WHERE pr.reward_type = 'MFA' AND pr.source_record_id = r.id);

    -- Eligible CMD awards (qualified, FY ended on/before this cycle, not paid)
    CREATE TEMP TABLE IF NOT EXISTS _po_cmd (id UUID, agent_id UUID, fy_label TEXT, fy_end_year INT, rank_code TEXT, target NUMERIC, achieved NUMERIC, amount NUMERIC) ON COMMIT DROP;
    TRUNCATE _po_cmd;
    INSERT INTO _po_cmd
    SELECT c.id, c.agent_id, c.fy_label, c.fy_end_year, c.rank_code_snapshot, c.cmd_target_snapshot, c.total_cmd_business, c.reward_earned
    FROM public.agent_cmd_records c
    WHERE (((c.fy_start_year + 1) * 100) + 3) <= v_target_ym
      AND COALESCE(c.is_qualified, false)
      AND COALESCE(c.reward_earned, 0) > 0
      AND COALESCE(c.award_payout_status, 'pending') NOT IN ('paid', 'not_eligible')
      AND NOT EXISTS (SELECT 1 FROM public.payout_rewards pr WHERE pr.reward_type = 'CMD' AND pr.source_record_id = c.id);

    FOR v_agent_rec IN
        SELECT a.agent_id FROM (
            SELECT cl.agent_id
            FROM public.commission_ledger cl
            WHERE ((cl.year * 100) + cl.month) <= v_target_ym
              AND cl.status = 'unpaid'
              AND cl.payout_id IS NULL
              AND COALESCE(cl.amount, 0) > 0
            UNION
            SELECT m.agent_id FROM _po_mfa m
            UNION
            SELECT c.agent_id FROM _po_cmd c
        ) a
        ORDER BY a.agent_id
    LOOP
        SELECT *
        INTO v_existing
        FROM public.payouts p
        WHERE p.agent_id = v_agent_rec.agent_id
          AND p.month = p_month
          AND p.year = p_year
        ORDER BY p.generated_date DESC
        LIMIT 1
        FOR UPDATE;

        -- Approved/paid payouts are never modified; new items carry forward.
        IF v_existing.id IS NOT NULL AND v_existing.status <> 'generated' THEN
            CONTINUE;
        END IF;

        -- Commission rows
        WITH locked_rows AS (
            SELECT cl.id, cl.amount, cl.month, cl.year
            FROM public.commission_ledger cl
            WHERE cl.agent_id = v_agent_rec.agent_id
              AND ((cl.year * 100) + cl.month) <= v_target_ym
              AND cl.status = 'unpaid'
              AND cl.payout_id IS NULL
              AND COALESCE(cl.amount, 0) > 0
            ORDER BY cl.id
            FOR UPDATE
        )
        SELECT ARRAY_AGG(lr.id),
               COUNT(*)::INTEGER,
               COUNT(*) FILTER (WHERE ((lr.year * 100) + lr.month) < v_target_ym)::INTEGER,
               ROUND(COALESCE(SUM(lr.amount), 0)::NUMERIC, 2)
        INTO v_eligible_ids, v_unpaid_count, v_prior_count, v_comm
        FROM locked_rows lr;

        SELECT COALESCE(SUM(amount), 0), COUNT(*) INTO v_mfa, v_mfa_n FROM _po_mfa WHERE agent_id = v_agent_rec.agent_id;
        SELECT COALESCE(SUM(amount), 0), COUNT(*) INTO v_cmd, v_cmd_n FROM _po_cmd WHERE agent_id = v_agent_rec.agent_id;

        IF COALESCE(v_comm, 0) + v_mfa + v_cmd <= 0 THEN
            CONTINUE;
        END IF;

        v_tot_comm := ROUND(COALESCE(CASE WHEN v_existing.id IS NOT NULL THEN COALESCE(v_existing.commission_amount, v_existing.gross_amount - COALESCE(v_existing.mfa_amount, 0) - COALESCE(v_existing.cmd_amount, 0)) ELSE 0 END, 0) + COALESCE(v_comm, 0), 2);
        v_tot_mfa := ROUND(COALESCE(CASE WHEN v_existing.id IS NOT NULL THEN v_existing.mfa_amount ELSE 0 END, 0) + v_mfa, 2);
        v_tot_cmd := ROUND(COALESCE(CASE WHEN v_existing.id IS NOT NULL THEN v_existing.cmd_amount ELSE 0 END, 0) + v_cmd, 2);
        v_tds := ROUND(v_tot_comm * 0.05, 2);
        v_admin := ROUND(v_tot_comm * 0.05, 2);
        v_gross := v_tot_comm + v_tot_mfa + v_tot_cmd;
        v_net := ROUND(v_gross - v_tds - v_admin, 2);

        IF v_net < c_min_payout THEN
            v_skipped := v_skipped + 1;
            CONTINUE;
        END IF;

        -- Agent's own lifetime business up to the end of the cycle month
        SELECT ROUND(COALESCE(SUM(pay.amount), 0)::NUMERIC, 2) INTO v_life
        FROM public.payments pay
        JOIN public.policies pol ON pol.id = pay.policy_id
        WHERE pol.agent_id = v_agent_rec.agent_id
          AND LOWER(COALESCE(pay.status::TEXT, '')) = 'completed'
          AND pay.paid_date < v_cycle_end;

        IF v_existing.id IS NULL THEN
            INSERT INTO public.payouts (
                agent_id, month, year, policies_count,
                gross_amount, tds_amount, admin_charge, net_amount,
                commission_amount, mfa_amount, cmd_amount, life_business,
                status, generated_date
            ) VALUES (
                v_agent_rec.agent_id, p_month, p_year, COALESCE(v_unpaid_count, 0),
                v_gross, v_tds, v_admin, v_net,
                v_tot_comm, v_tot_mfa, v_tot_cmd, v_life,
                'generated', NOW()
            )
            RETURNING id INTO v_payout_id;
            v_created := v_created + 1;
        ELSE
            v_payout_id := v_existing.id;
            UPDATE public.payouts
            SET policies_count = COALESCE(policies_count, 0) + COALESCE(v_unpaid_count, 0),
                gross_amount = v_gross,
                tds_amount = v_tds,
                admin_charge = v_admin,
                net_amount = v_net,
                commission_amount = v_tot_comm,
                mfa_amount = v_tot_mfa,
                cmd_amount = v_tot_cmd,
                life_business = v_life
            WHERE id = v_payout_id;
            v_updated := v_updated + 1;
        END IF;

        IF COALESCE(v_unpaid_count, 0) > 0 THEN
            UPDATE public.commission_ledger
            SET status = 'allocated',
                payout_id = v_payout_id
            WHERE id = ANY(v_eligible_ids)
              AND status = 'unpaid'
              AND payout_id IS NULL;
        END IF;

        INSERT INTO public.payout_rewards (payout_id, agent_id, reward_type, source_record_id, period_label, period_month, period_year, rank_code, target_amount, achieved_amount, amount)
        SELECT v_payout_id, m.agent_id, 'MFA', m.id,
               TO_CHAR(make_date(m.year, m.month, 1), 'Mon YYYY'), m.month, m.year, m.rank_code, m.target, m.credit, m.amount
        FROM _po_mfa m WHERE m.agent_id = v_agent_rec.agent_id;

        INSERT INTO public.payout_rewards (payout_id, agent_id, reward_type, source_record_id, period_label, period_month, period_year, rank_code, target_amount, achieved_amount, amount)
        SELECT v_payout_id, c.agent_id, 'CMD', c.id,
               'FY ' || c.fy_label, 3, c.fy_end_year, c.rank_code, c.target, c.achieved, c.amount
        FROM _po_cmd c WHERE c.agent_id = v_agent_rec.agent_id;

        -- Linked CMD awards move to 'approved' (awaiting payment)
        UPDATE public.agent_cmd_records
        SET award_payout_status = 'approved', updated_at = now()
        WHERE id IN (SELECT c.id FROM _po_cmd c WHERE c.agent_id = v_agent_rec.agent_id)
          AND award_payout_status NOT IN ('approved', 'paid');

        v_mfa_added := v_mfa_added + v_mfa_n;
        v_cmd_added := v_cmd_added + v_cmd_n;
        v_carried_forward_entries := v_carried_forward_entries + COALESCE(v_prior_count, 0);
    END LOOP;

    RETURN jsonb_build_object(
        'success', true,
        'month', p_month,
        'year', p_year,
        'payouts_created', v_created,
        'payouts_updated', v_updated,
        'skipped_below_threshold', v_skipped,
        'carried_forward_entries', v_carried_forward_entries,
        'mfa_rewards_added', v_mfa_added,
        'cmd_awards_added', v_cmd_added,
        'minimum_threshold', c_min_payout
    );
END;
$$;

REVOKE ALL ON FUNCTION public.generate_monthly_payouts(INTEGER, INTEGER) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.generate_monthly_payouts(INTEGER, INTEGER) TO authenticated;

-- ----------------------------------------------------------------------------
-- 4. Keep CMD award status in step with the payout that carries it
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.trg_payouts_sync_cmd_award_status()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
    IF LOWER(NEW.status::TEXT) IN ('approved', 'paid')
       AND LOWER(COALESCE(OLD.status::TEXT, '')) IS DISTINCT FROM LOWER(NEW.status::TEXT) THEN
        UPDATE public.agent_cmd_records c
        SET award_payout_status = LOWER(NEW.status::TEXT), updated_at = now()
        FROM public.payout_rewards pr
        WHERE pr.payout_id = NEW.id
          AND pr.reward_type = 'CMD'
          AND pr.source_record_id = c.id
          AND c.award_payout_status <> 'paid';
    END IF;
    RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_payouts_sync_cmd_award_status ON public.payouts;
CREATE TRIGGER trg_payouts_sync_cmd_award_status
AFTER UPDATE OF status ON public.payouts
FOR EACH ROW
EXECUTE FUNCTION public.trg_payouts_sync_cmd_award_status();

REVOKE ALL ON FUNCTION public.trg_payouts_sync_cmd_award_status() FROM PUBLIC, anon, authenticated;

COMMIT;
