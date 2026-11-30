-- ============================================================================
-- APEX PERFORMANCE PORTAL — PER-INSTALLMENT RD COMMISSION & MFA PARITY
-- Target Environment: Supabase Project (qiqjclgmetycxfjeozvm)
-- Prerequisites:
--   20261125_mfa_system.sql
--   20261126_cascading_mfa.sql
--   20261127_mfa_historical_integrity.sql
--
-- Purpose:
--   1. Align MFA with Monthly RD Installment Collection:
--      - Every completed payment on an active/matured policy (Installment #1,
--        #2, #3, ...) is evaluated individually in the calendar (month, year)
--        in Asia/Kolkata IST when that installment is actually paid.
--      - For RD plans, each installment counts ONLY its own paid installment
--        amount (never x12 annualized), weighted by plan duration
--        (1Y = 25%, 2Y = 50%, 3Y+ = 100%).
--      - If multiple installments of the same RD policy are paid in the SAME
--        calendar month, ALL paid installments in that month count toward that
--        same month's MFA (and commission).
--      - Preserve 100% immutability for closed/locked historical months.
--   2. Re-sync unlocked current-month (Nov 2026 IST) MFA contributions and
--      cascading allocations.
-- ============================================================================

BEGIN;

-- ----------------------------------------------------------------------------
-- 1. Schema Upgrade: Per-Payment Granularity on MFA Contributions & Traces
-- ----------------------------------------------------------------------------
ALTER TABLE public.agent_mfa_contributions
    ADD COLUMN IF NOT EXISTS payment_id UUID REFERENCES public.payments(id) ON DELETE CASCADE,
    ADD COLUMN IF NOT EXISTS installment_number INTEGER NOT NULL DEFAULT 1;

DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM pg_constraint
        WHERE conrelid = 'public.agent_mfa_contributions'::regclass
          AND conname = 'chk_agent_mfa_contrib_inst_pos'
    ) THEN
        ALTER TABLE public.agent_mfa_contributions
            ADD CONSTRAINT chk_agent_mfa_contrib_inst_pos CHECK (installment_number >= 1);
    END IF;
END $$;

ALTER TABLE public.agent_mfa_contributions
    DROP CONSTRAINT IF EXISTS uq_agent_mfa_contributions_policy;

-- Safe backfill of payment_id & installment_number on unlocked rows only
UPDATE public.agent_mfa_contributions c
SET
    payment_id = fp.id,
    installment_number = GREATEST(1, COALESCE(fp.installment_number, 1)),
    updated_at = now()
FROM (
    SELECT DISTINCT ON (pay.policy_id)
        pay.policy_id,
        pay.id,
        pay.installment_number
    FROM public.payments pay
    WHERE LOWER(COALESCE(pay.status::TEXT, 'completed')) = 'completed'
    ORDER BY pay.policy_id, pay.installment_number ASC, pay.paid_date ASC, pay.created_at ASC
) fp
WHERE c.policy_id = fp.policy_id
  AND c.payment_id IS NULL
  AND NOT public.is_mfa_period_closed_or_locked(c.month, c.year)
  AND NOT EXISTS (
      SELECT 1
      FROM public.agent_mfa_contributions c2
      WHERE c2.payment_id = fp.id
        AND c2.id <> c.id
  );

DROP INDEX IF EXISTS public.uq_agent_mfa_contrib_payment;
CREATE UNIQUE INDEX uq_agent_mfa_contrib_payment
    ON public.agent_mfa_contributions (payment_id)
    WHERE payment_id IS NOT NULL;

DROP INDEX IF EXISTS public.uq_agent_mfa_contrib_policy_nopay;
CREATE UNIQUE INDEX uq_agent_mfa_contrib_policy_nopay
    ON public.agent_mfa_contributions (policy_id)
    WHERE payment_id IS NULL;

CREATE INDEX IF NOT EXISTS idx_agent_mfa_contributions_policy_inst
    ON public.agent_mfa_contributions (policy_id, installment_number);

-- Upgrade cascading allocation table to support multiple installments per policy/month
ALTER TABLE public.agent_mfa_cascading_allocations
    ADD COLUMN IF NOT EXISTS payment_id UUID,
    ADD COLUMN IF NOT EXISTS installment_number INTEGER NOT NULL DEFAULT 1;

ALTER TABLE public.agent_mfa_cascading_allocations
    DROP CONSTRAINT IF EXISTS uq_mfa_cascade_policy_period_seq;

DROP INDEX IF EXISTS public.uq_mfa_cascade_contrib_seq;
CREATE UNIQUE INDEX uq_mfa_cascade_contrib_seq
    ON public.agent_mfa_cascading_allocations (source_contribution_id, allocation_sequence)
    WHERE source_contribution_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_mfa_cascade_source_contrib
    ON public.agent_mfa_cascading_allocations (source_contribution_id, allocation_sequence);

-- Upgrade hierarchy issue audit log table to link per-contribution installment context
ALTER TABLE public.mfa_hierarchy_issues
    ADD COLUMN IF NOT EXISTS source_contribution_id UUID,
    ADD COLUMN IF NOT EXISTS installment_number INTEGER NOT NULL DEFAULT 1;

-- ----------------------------------------------------------------------------
-- 2. Update Delete Cleanup Trigger (Safe NULL Check on GUC)
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.trg_contrib_after_delete()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
    IF COALESCE(current_setting('apex.in_mfa_cascade', true), '0') <> '1'
       AND NOT public.is_mfa_period_closed_or_locked(OLD.month, OLD.year) THEN
        PERFORM public.recalculate_cascading_mfa_month(OLD.month, OLD.year);
    END IF;
    RETURN OLD;
END;
$$;

-- ----------------------------------------------------------------------------
-- 3. Upgrade Cascading MFA Month Rebuilder (Multi-Installment + Clean GUC Reset)
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.recalculate_cascading_mfa_month(
    p_month INTEGER,
    p_year INTEGER
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
    v_batch_id UUID := gen_random_uuid();
    v_now_ym INTEGER;
    v_rec_ym INTEGER;
    v_locked_count INTEGER := 0;

    v_c RECORD;
    v_origin_prof RECORD;
    v_origin_rec RECORD;
    v_origin_rec_id UUID;
    v_origin_status TEXT;

    v_curr_id UUID;
    v_curr_name TEXT;
    v_curr_code TEXT;
    v_curr_rec_id UUID;
    v_curr_sponsor_id UUID;

    v_sup_prof RECORD;
    v_sup_rec RECORD;
    v_sup_rec_id UUID;
    v_sup_status TEXT;

    v_seq INTEGER;
    v_depth INTEGER;
    v_max_depth CONSTANT INTEGER := 30;
    v_visited UUID[];
    v_path JSONB;

    v_remaining NUMERIC(14,2);
    v_rem_target NUMERIC(14,2);
    v_apply NUMERIC(14,2);
    v_excess NUMERIC(14,2);
    v_alloc_type TEXT;

    v_rec RECORD;
    v_pct NUMERIC(8,2);
    v_rem_amt NUMERIC(14,2);
    v_qualified BOOLEAN;
    v_reward NUMERIC(14,2);
    v_status TEXT;

    v_issues_count INTEGER := 0;
    v_policies_processed INTEGER := 0;
    v_issue_type TEXT;
    v_unalloc_reason TEXT;
    v_audit_count INTEGER := 0;
BEGIN
    IF p_month IS NULL OR p_year IS NULL THEN
        RETURN jsonb_build_object('success', false, 'reason', 'invalid_period');
    END IF;

    -- Prevent nested trigger reentry while inside engine
    IF COALESCE(current_setting('apex.in_mfa_cascade', true), '0') = '1' THEN
        RETURN jsonb_build_object('success', true, 'skipped_reentry', true);
    END IF;

    -- Serialize concurrent modifications per (year, month)
    PERFORM pg_advisory_xact_lock(91827364, (p_year * 100) + p_month);

    v_now_ym := public.get_ist_ym();
    v_rec_ym := (p_year * 100) + p_month;

    -- Seal any lingering unlocked historical rows & refuse recalculation for closed past months
    IF v_rec_ym < v_now_ym THEN
        UPDATE public.agent_mfa_records
        SET is_locked = true
        WHERE month = p_month
          AND year = p_year
          AND COALESCE(is_locked, false) = false;

        RETURN jsonb_build_object(
            'success', false,
            'locked', true,
            'read_only', true,
            'reason', 'closed_month_locked',
            'month', p_month,
            'year', p_year
        );
    END IF;

    -- Refuse recalculation if period is explicitly locked
    SELECT COUNT(*) FILTER (WHERE COALESCE(is_locked, false) = true)
    INTO v_locked_count
    FROM public.agent_mfa_records
    WHERE month = p_month AND year = p_year;

    IF v_locked_count > 0 THEN
        RETURN jsonb_build_object(
            'success', false,
            'locked', true,
            'read_only', true,
            'reason', 'period_is_locked',
            'month', p_month,
            'year', p_year
        );
    END IF;

    PERFORM set_config('apex.in_mfa_cascade', '1', true);

    -- Sync open current/future month sponsor & agent status snapshots before traversal
    UPDATE public.agent_mfa_records r
    SET
        sponsor_id_snapshot = p.sponsor_id,
        agent_status_snapshot = LOWER(COALESCE(p.status::TEXT, 'active')),
        status_snapshot_uncertain = false
    FROM public.profiles p
    WHERE r.agent_id = p.id
      AND r.month = p_month
      AND r.year = p_year
      AND NOT COALESCE(r.is_locked, false)
      AND (
          r.sponsor_id_snapshot IS DISTINCT FROM p.sponsor_id
          OR r.agent_status_snapshot IS DISTINCT FROM LOWER(COALESCE(p.status::TEXT, 'active'))
          OR r.status_snapshot_uncertain = true
      );

    -- Clear prior period trace & issues safely inside locked transaction
    DELETE FROM public.agent_mfa_cascading_allocations
    WHERE month = p_month AND year = p_year;

    DELETE FROM public.mfa_hierarchy_issues
    WHERE month = p_month AND year = p_year;

    -- Reset all period accumulators cleanly while preserving rank/target/reward/sponsor/status snapshots
    UPDATE public.agent_mfa_records
    SET
        raw_business_total = 0,
        own_business_total = 0,
        own_mfa_credit_generated = 0,
        own_mfa_credit_applied = 0,
        cascading_mfa_credit_received = 0,
        total_mfa_credit = 0,
        excess_credit_passed_up = 0,
        excess_unallocated_credit = 0,
        contributions_count = 0,
        cascading_in_count = 0
    WHERE month = p_month AND year = p_year;

    -- Replay all qualifying monthly installment contributions in deterministic chronological order
    FOR v_c IN
        SELECT
            c.*,
            p.created_at AS policy_created_at
        FROM public.agent_mfa_contributions c
        JOIN public.policies p ON p.id = c.policy_id
        WHERE c.month = p_month AND c.year = p_year
        ORDER BY
            c.business_date ASC,
            p.created_at ASC,
            COALESCE(c.installment_number, 1) ASC,
            c.policy_id ASC,
            COALESCE(c.payment_id::TEXT, '') ASC,
            c.id ASC
    LOOP
        v_policies_processed := v_policies_processed + 1;

        SELECT id, name, sponsor_code, sponsor_id, rank, role, status::TEXT AS status_txt, is_admin, is_super_admin
        INTO v_origin_prof
        FROM public.profiles
        WHERE id = v_c.agent_id;

        IF v_origin_prof.id IS NULL THEN
            CONTINUE;
        END IF;

        v_origin_rec_id := public.ensure_agent_mfa_record(v_c.agent_id, p_month, p_year);
        IF v_origin_rec_id IS NULL THEN
            CONTINUE;
        END IF;

        SELECT * INTO v_origin_rec
        FROM public.agent_mfa_records
        WHERE id = v_origin_rec_id
        FOR UPDATE;

        v_origin_status := LOWER(COALESCE(
            v_origin_rec.agent_status_snapshot,
            v_origin_prof.status_txt,
            'active'
        ));

        -- Step 1: Originating Agent Self Allocation
        v_remaining := COALESCE(v_c.mfa_credit, 0);

        IF v_origin_rec.mfa_target_snapshot > 0
           AND v_origin_status = 'active' THEN
            v_rem_target := GREATEST(0, ROUND(v_origin_rec.mfa_target_snapshot - v_origin_rec.total_mfa_credit, 2));
        ELSE
            v_rem_target := 0;
        END IF;

        v_apply := LEAST(v_remaining, v_rem_target);
        v_excess := ROUND(v_remaining - v_apply, 2);

        IF v_c.mfa_record_id IS DISTINCT FROM v_origin_rec.id THEN
            UPDATE public.agent_mfa_contributions
            SET mfa_record_id = v_origin_rec.id
            WHERE id = v_c.id;
        END IF;

        UPDATE public.agent_mfa_records
        SET
            raw_business_total = raw_business_total + v_c.business_amount,
            own_business_total = own_business_total + v_c.business_amount,
            own_mfa_credit_generated = own_mfa_credit_generated + v_c.mfa_credit,
            own_mfa_credit_applied = own_mfa_credit_applied + v_apply,
            total_mfa_credit = total_mfa_credit + v_apply,
            contributions_count = contributions_count + 1
        WHERE id = v_origin_rec.id;

        v_curr_sponsor_id := v_origin_rec.sponsor_id_snapshot;
        v_seq := 1;
        v_depth := 0;
        v_visited := ARRAY[v_origin_prof.id];
        v_path := jsonb_build_array(
            jsonb_build_object(
                'seq', 1,
                'agent_id', v_origin_prof.id,
                'agent_code', COALESCE(v_origin_prof.sponsor_code, ''),
                'agent_name', COALESCE(v_origin_prof.name, ''),
                'rank', v_origin_rec.rank_snapshot,
                'rank_code', v_origin_rec.rank_code_snapshot,
                'target', v_origin_rec.mfa_target_snapshot,
                'allocation_type', 'self_own',
                'status', v_origin_status,
                'applied', v_apply,
                'excess_up', v_excess
            )
        );

        INSERT INTO public.agent_mfa_cascading_allocations (
            month, year, policy_id, source_contribution_id, payment_id, installment_number,
            policy_number, business_date, plan_code, plan_type, duration_years,
            original_business_amount, mfa_percentage, originating_mfa_credit,
            originating_agent_id, originating_agent_name, originating_agent_code,
            source_agent_id, source_agent_name, source_agent_code,
            recipient_agent_id, recipient_agent_name, recipient_agent_code,
            recipient_mfa_record_id, allocation_sequence, allocation_type,
            incoming_credit, applied_amount, excess_passed_up,
            recipient_rank_snapshot, recipient_rank_code_snapshot,
            recipient_target_snapshot, recipient_reward_snapshot,
            reporting_sponsor_id_snapshot, hierarchy_path, batch_run_id
        )
        VALUES (
            p_month, p_year, v_c.policy_id, v_c.id, v_c.payment_id, COALESCE(v_c.installment_number, 1),
            v_c.policy_number, v_c.business_date, v_c.plan_code, v_c.plan_type, v_c.duration_years,
            v_c.business_amount, v_c.mfa_percentage, v_c.mfa_credit,
            v_origin_prof.id, v_origin_prof.name, v_origin_prof.sponsor_code,
            v_origin_prof.id, v_origin_prof.name, v_origin_prof.sponsor_code,
            v_origin_prof.id, v_origin_prof.name, v_origin_prof.sponsor_code,
            v_origin_rec.id, v_seq, 'self_own',
            v_remaining, v_apply, v_excess,
            v_origin_rec.rank_snapshot, v_origin_rec.rank_code_snapshot,
            v_origin_rec.mfa_target_snapshot, v_origin_rec.mfa_reward_snapshot,
            v_curr_sponsor_id, v_path, v_batch_id
        );

        -- Step 2+: Traverse Direct Reporting Hierarchy Upward While Excess Remains
        v_remaining := v_excess;
        v_curr_id := v_origin_prof.id;
        v_curr_name := v_origin_prof.name;
        v_curr_code := v_origin_prof.sponsor_code;
        v_curr_rec_id := v_origin_rec.id;

        WHILE v_remaining > 0 LOOP
            v_seq := v_seq + 1;
            v_depth := v_depth + 1;

            -- Case A: No superior above
            IF v_curr_sponsor_id IS NULL THEN
                IF v_curr_rec_id IS NOT NULL THEN
                    UPDATE public.agent_mfa_records
                    SET excess_unallocated_credit = excess_unallocated_credit + v_remaining
                    WHERE id = v_curr_rec_id;
                END IF;

                INSERT INTO public.agent_mfa_cascading_allocations (
                    month, year, policy_id, source_contribution_id, payment_id, installment_number,
                    policy_number, business_date, plan_code, plan_type, duration_years,
                    original_business_amount, mfa_percentage, originating_mfa_credit,
                    originating_agent_id, originating_agent_name, originating_agent_code,
                    source_agent_id, source_agent_name, source_agent_code,
                    recipient_agent_id, recipient_agent_name, recipient_agent_code,
                    recipient_mfa_record_id, allocation_sequence, allocation_type,
                    incoming_credit, applied_amount, excess_passed_up,
                    unallocated_amount, unallocated_reason,
                    hierarchy_path, batch_run_id
                )
                VALUES (
                    p_month, p_year, v_c.policy_id, v_c.id, v_c.payment_id, COALESCE(v_c.installment_number, 1),
                    v_c.policy_number, v_c.business_date, v_c.plan_code, v_c.plan_type, v_c.duration_years,
                    v_c.business_amount, v_c.mfa_percentage, v_c.mfa_credit,
                    v_origin_prof.id, v_origin_prof.name, v_origin_prof.sponsor_code,
                    v_curr_id, v_curr_name, v_curr_code,
                    NULL, NULL, NULL,
                    NULL, v_seq, 'unallocated_excess',
                    v_remaining, 0, 0,
                    v_remaining, 'no_superior',
                    v_path, v_batch_id
                );
                EXIT;
            END IF;

            -- Case B: Self-referential or Multi-Hop Cycle Guard
            IF v_curr_sponsor_id = ANY(v_visited) THEN
                v_issue_type := CASE WHEN v_curr_sponsor_id = v_curr_id THEN 'self_referential_cycle' ELSE 'hierarchy_cycle' END;
                v_unalloc_reason := CASE WHEN v_curr_sponsor_id = v_curr_id THEN 'self_referential_cycle' ELSE 'hierarchy_cycle_detected' END;
                v_issues_count := v_issues_count + 1;

                IF v_curr_rec_id IS NOT NULL THEN
                    UPDATE public.agent_mfa_records
                    SET excess_unallocated_credit = excess_unallocated_credit + v_remaining
                    WHERE id = v_curr_rec_id;
                END IF;

                INSERT INTO public.mfa_hierarchy_issues (
                    month, year, policy_id, source_contribution_id, installment_number,
                    policy_number, originating_agent_id,
                    agent_id, sponsor_id, issue_type, affected_credit, details
                )
                VALUES (
                    p_month, p_year, v_c.policy_id, v_c.id, COALESCE(v_c.installment_number, 1),
                    v_c.policy_number, v_origin_prof.id,
                    v_curr_id, v_curr_sponsor_id, v_issue_type, v_remaining,
                    jsonb_build_object('path', v_path, 'cycle_target', v_curr_sponsor_id)
                );

                INSERT INTO public.agent_mfa_cascading_allocations (
                    month, year, policy_id, source_contribution_id, payment_id, installment_number,
                    policy_number, business_date, plan_code, plan_type, duration_years,
                    original_business_amount, mfa_percentage, originating_mfa_credit,
                    originating_agent_id, originating_agent_name, originating_agent_code,
                    source_agent_id, source_agent_name, source_agent_code,
                    recipient_agent_id, recipient_mfa_record_id,
                    allocation_sequence, allocation_type,
                    incoming_credit, applied_amount, excess_passed_up,
                    unallocated_amount, unallocated_reason,
                    reporting_sponsor_id_snapshot, hierarchy_path, batch_run_id
                )
                VALUES (
                    p_month, p_year, v_c.policy_id, v_c.id, v_c.payment_id, COALESCE(v_c.installment_number, 1),
                    v_c.policy_number, v_c.business_date, v_c.plan_code, v_c.plan_type, v_c.duration_years,
                    v_c.business_amount, v_c.mfa_percentage, v_c.mfa_credit,
                    v_origin_prof.id, v_origin_prof.name, v_origin_prof.sponsor_code,
                    v_curr_id, v_curr_name, v_curr_code,
                    NULL, NULL, v_seq, 'unallocated_excess',
                    v_remaining, 0, 0,
                    v_remaining, v_unalloc_reason,
                    v_curr_sponsor_id, v_path, v_batch_id
                );
                EXIT;
            END IF;

            -- Case C: Max Depth Safety Guard
            IF v_depth > v_max_depth THEN
                v_issues_count := v_issues_count + 1;

                IF v_curr_rec_id IS NOT NULL THEN
                    UPDATE public.agent_mfa_records
                    SET excess_unallocated_credit = excess_unallocated_credit + v_remaining
                    WHERE id = v_curr_rec_id;
                END IF;

                INSERT INTO public.mfa_hierarchy_issues (
                    month, year, policy_id, source_contribution_id, installment_number,
                    policy_number, originating_agent_id,
                    agent_id, sponsor_id, issue_type, affected_credit, details
                )
                VALUES (
                    p_month, p_year, v_c.policy_id, v_c.id, COALESCE(v_c.installment_number, 1),
                    v_c.policy_number, v_origin_prof.id,
                    v_curr_id, v_curr_sponsor_id, 'max_depth_exceeded', v_remaining,
                    jsonb_build_object('path', v_path, 'max_depth', v_max_depth)
                );

                INSERT INTO public.agent_mfa_cascading_allocations (
                    month, year, policy_id, source_contribution_id, payment_id, installment_number,
                    policy_number, business_date, plan_code, plan_type, duration_years,
                    original_business_amount, mfa_percentage, originating_mfa_credit,
                    originating_agent_id, originating_agent_name, originating_agent_code,
                    source_agent_id, source_agent_name, source_agent_code,
                    recipient_agent_id, recipient_mfa_record_id,
                    allocation_sequence, allocation_type,
                    incoming_credit, applied_amount, excess_passed_up,
                    unallocated_amount, unallocated_reason,
                    reporting_sponsor_id_snapshot, hierarchy_path, batch_run_id
                )
                VALUES (
                    p_month, p_year, v_c.policy_id, v_c.id, v_c.payment_id, COALESCE(v_c.installment_number, 1),
                    v_c.policy_number, v_c.business_date, v_c.plan_code, v_c.plan_type, v_c.duration_years,
                    v_c.business_amount, v_c.mfa_percentage, v_c.mfa_credit,
                    v_origin_prof.id, v_origin_prof.name, v_origin_prof.sponsor_code,
                    v_curr_id, v_curr_name, v_curr_code,
                    NULL, NULL, v_seq, 'unallocated_excess',
                    v_remaining, 0, 0,
                    v_remaining, 'max_depth_exceeded',
                    v_curr_sponsor_id, v_path, v_batch_id
                );
                EXIT;
            END IF;

            -- Fetch Superior Profile
            SELECT id, name, sponsor_code, sponsor_id, rank, role, status::TEXT AS status_txt, is_admin, is_super_admin
            INTO v_sup_prof
            FROM public.profiles
            WHERE id = v_curr_sponsor_id;

            -- Case D: Missing / Deleted Superior
            IF v_sup_prof.id IS NULL THEN
                v_issues_count := v_issues_count + 1;

                IF v_curr_rec_id IS NOT NULL THEN
                    UPDATE public.agent_mfa_records
                    SET excess_unallocated_credit = excess_unallocated_credit + v_remaining
                    WHERE id = v_curr_rec_id;
                END IF;

                INSERT INTO public.mfa_hierarchy_issues (
                    month, year, policy_id, source_contribution_id, installment_number,
                    policy_number, originating_agent_id,
                    agent_id, sponsor_id, issue_type, affected_credit, details
                )
                VALUES (
                    p_month, p_year, v_c.policy_id, v_c.id, COALESCE(v_c.installment_number, 1),
                    v_c.policy_number, v_origin_prof.id,
                    v_curr_id, v_curr_sponsor_id, 'missing_superior', v_remaining,
                    jsonb_build_object('path', v_path, 'missing_sponsor_id', v_curr_sponsor_id)
                );

                INSERT INTO public.agent_mfa_cascading_allocations (
                    month, year, policy_id, source_contribution_id, payment_id, installment_number,
                    policy_number, business_date, plan_code, plan_type, duration_years,
                    original_business_amount, mfa_percentage, originating_mfa_credit,
                    originating_agent_id, originating_agent_name, originating_agent_code,
                    source_agent_id, source_agent_name, source_agent_code,
                    recipient_agent_id, recipient_mfa_record_id,
                    allocation_sequence, allocation_type,
                    incoming_credit, applied_amount, excess_passed_up,
                    unallocated_amount, unallocated_reason,
                    reporting_sponsor_id_snapshot, hierarchy_path, batch_run_id
                )
                VALUES (
                    p_month, p_year, v_c.policy_id, v_c.id, v_c.payment_id, COALESCE(v_c.installment_number, 1),
                    v_c.policy_number, v_c.business_date, v_c.plan_code, v_c.plan_type, v_c.duration_years,
                    v_c.business_amount, v_c.mfa_percentage, v_c.mfa_credit,
                    v_origin_prof.id, v_origin_prof.name, v_origin_prof.sponsor_code,
                    v_curr_id, v_curr_name, v_curr_code,
                    NULL, NULL, v_seq, 'unallocated_excess',
                    v_remaining, 0, 0,
                    v_remaining, 'missing_superior',
                    v_curr_sponsor_id, v_path, v_batch_id
                );
                EXIT;
            END IF;

            -- Case E: Admin / Super-Admin Account Reached in Reporting Chain
            IF COALESCE(v_sup_prof.is_super_admin, false)
               OR COALESCE(v_sup_prof.is_admin, false)
               OR LOWER(COALESCE(v_sup_prof.role::TEXT, 'agent')) IN ('admin', 'super_admin') THEN
                v_issues_count := v_issues_count + 1;

                IF v_curr_rec_id IS NOT NULL THEN
                    UPDATE public.agent_mfa_records
                    SET excess_unallocated_credit = excess_unallocated_credit + v_remaining
                    WHERE id = v_curr_rec_id;
                END IF;

                INSERT INTO public.mfa_hierarchy_issues (
                    month, year, policy_id, source_contribution_id, installment_number,
                    policy_number, originating_agent_id,
                    agent_id, sponsor_id, issue_type, affected_credit, details
                )
                VALUES (
                    p_month, p_year, v_c.policy_id, v_c.id, COALESCE(v_c.installment_number, 1),
                    v_c.policy_number, v_origin_prof.id,
                    v_curr_id, v_sup_prof.id, 'admin_in_hierarchy', v_remaining,
                    jsonb_build_object('path', v_path, 'admin_code', v_sup_prof.sponsor_code)
                );

                INSERT INTO public.agent_mfa_cascading_allocations (
                    month, year, policy_id, source_contribution_id, payment_id, installment_number,
                    policy_number, business_date, plan_code, plan_type, duration_years,
                    original_business_amount, mfa_percentage, originating_mfa_credit,
                    originating_agent_id, originating_agent_name, originating_agent_code,
                    source_agent_id, source_agent_name, source_agent_code,
                    recipient_agent_id, recipient_mfa_record_id,
                    allocation_sequence, allocation_type,
                    incoming_credit, applied_amount, excess_passed_up,
                    unallocated_amount, unallocated_reason,
                    reporting_sponsor_id_snapshot, hierarchy_path, batch_run_id
                )
                VALUES (
                    p_month, p_year, v_c.policy_id, v_c.id, v_c.payment_id, COALESCE(v_c.installment_number, 1),
                    v_c.policy_number, v_c.business_date, v_c.plan_code, v_c.plan_type, v_c.duration_years,
                    v_c.business_amount, v_c.mfa_percentage, v_c.mfa_credit,
                    v_origin_prof.id, v_origin_prof.name, v_origin_prof.sponsor_code,
                    v_curr_id, v_curr_name, v_curr_code,
                    NULL, NULL, v_seq, 'unallocated_excess',
                    v_remaining, 0, 0,
                    v_remaining, 'admin_in_hierarchy',
                    v_sup_prof.id, v_path, v_batch_id
                );
                EXIT;
            END IF;

            -- Ensure superior's monthly record & check snapshot
            v_sup_rec_id := public.ensure_agent_mfa_record(v_sup_prof.id, p_month, p_year);
            SELECT * INTO v_sup_rec
            FROM public.agent_mfa_records
            WHERE id = v_sup_rec_id
            FOR UPDATE;

            v_sup_status := LOWER(COALESCE(
                v_sup_rec.agent_status_snapshot,
                v_sup_prof.status_txt,
                'active'
            ));

            -- Case F: Non-active Superior -> skip upward
            IF v_sup_status <> 'active' THEN
                v_issues_count := v_issues_count + 1;
                v_issue_type := CASE WHEN v_sup_status = 'suspended' THEN 'suspended_superior' ELSE 'inactive_superior' END;
                v_visited := array_append(v_visited, v_sup_prof.id);

                IF v_curr_rec_id IS NOT NULL THEN
                    UPDATE public.agent_mfa_records
                    SET excess_credit_passed_up = excess_credit_passed_up + v_remaining
                    WHERE id = v_curr_rec_id;
                END IF;

                v_path := v_path || jsonb_build_array(
                    jsonb_build_object(
                        'seq', v_seq,
                        'agent_id', v_sup_prof.id,
                        'agent_code', COALESCE(v_sup_prof.sponsor_code, ''),
                        'agent_name', COALESCE(v_sup_prof.name, ''),
                        'rank', v_sup_rec.rank_snapshot,
                        'rank_code', v_sup_rec.rank_code_snapshot,
                        'target', v_sup_rec.mfa_target_snapshot,
                        'allocation_type', 'skipped_inactive',
                        'status', v_sup_status,
                        'applied', 0,
                        'excess_up', v_remaining
                    )
                );

                INSERT INTO public.mfa_hierarchy_issues (
                    month, year, policy_id, source_contribution_id, installment_number,
                    policy_number, originating_agent_id,
                    agent_id, sponsor_id, issue_type, affected_credit, details
                )
                VALUES (
                    p_month, p_year, v_c.policy_id, v_c.id, COALESCE(v_c.installment_number, 1),
                    v_c.policy_number, v_origin_prof.id,
                    v_sup_prof.id, v_sup_rec.sponsor_id_snapshot, v_issue_type, v_remaining,
                    jsonb_build_object('path', v_path, 'superior_status', v_sup_status)
                );

                INSERT INTO public.agent_mfa_cascading_allocations (
                    month, year, policy_id, source_contribution_id, payment_id, installment_number,
                    policy_number, business_date, plan_code, plan_type, duration_years,
                    original_business_amount, mfa_percentage, originating_mfa_credit,
                    originating_agent_id, originating_agent_name, originating_agent_code,
                    source_agent_id, source_agent_name, source_agent_code,
                    recipient_agent_id, recipient_agent_name, recipient_agent_code,
                    recipient_mfa_record_id, allocation_sequence, allocation_type,
                    incoming_credit, applied_amount, excess_passed_up,
                    recipient_rank_snapshot, recipient_rank_code_snapshot,
                    recipient_target_snapshot, recipient_reward_snapshot,
                    reporting_sponsor_id_snapshot, hierarchy_path, batch_run_id
                )
                VALUES (
                    p_month, p_year, v_c.policy_id, v_c.id, v_c.payment_id, COALESCE(v_c.installment_number, 1),
                    v_c.policy_number, v_c.business_date, v_c.plan_code, v_c.plan_type, v_c.duration_years,
                    v_c.business_amount, v_c.mfa_percentage, v_c.mfa_credit,
                    v_origin_prof.id, v_origin_prof.name, v_origin_prof.sponsor_code,
                    v_curr_id, v_curr_name, v_curr_code,
                    v_sup_prof.id, v_sup_prof.name, v_sup_prof.sponsor_code,
                    v_sup_rec.id, v_seq, 'skipped_inactive',
                    v_remaining, 0, v_remaining,
                    v_sup_rec.rank_snapshot, v_sup_rec.rank_code_snapshot,
                    v_sup_rec.mfa_target_snapshot, v_sup_rec.mfa_reward_snapshot,
                    v_sup_rec.sponsor_id_snapshot, v_path, v_batch_id
                );

                v_curr_id := v_sup_prof.id;
                v_curr_name := v_sup_prof.name;
                v_curr_code := v_sup_prof.sponsor_code;
                v_curr_rec_id := NULL;
                v_curr_sponsor_id := v_sup_rec.sponsor_id_snapshot;
                CONTINUE;
            END IF;

            -- Case G: Superior is Rank 11–18 (No MFA Eligibility)
            IF v_sup_rec.rank_snapshot NOT BETWEEN 1 AND 10 OR COALESCE(v_sup_rec.mfa_target_snapshot, 0) <= 0 THEN
                IF v_curr_rec_id IS NOT NULL THEN
                    UPDATE public.agent_mfa_records
                    SET excess_unallocated_credit = excess_unallocated_credit + v_remaining
                    WHERE id = v_curr_rec_id;
                END IF;

                INSERT INTO public.agent_mfa_cascading_allocations (
                    month, year, policy_id, source_contribution_id, payment_id, installment_number,
                    policy_number, business_date, plan_code, plan_type, duration_years,
                    original_business_amount, mfa_percentage, originating_mfa_credit,
                    originating_agent_id, originating_agent_name, originating_agent_code,
                    source_agent_id, source_agent_name, source_agent_code,
                    recipient_agent_id, recipient_mfa_record_id,
                    allocation_sequence, allocation_type,
                    incoming_credit, applied_amount, excess_passed_up,
                    unallocated_amount, unallocated_reason,
                    recipient_rank_snapshot, recipient_rank_code_snapshot,
                    reporting_sponsor_id_snapshot, hierarchy_path, batch_run_id
                )
                VALUES (
                    p_month, p_year, v_c.policy_id, v_c.id, v_c.payment_id, COALESCE(v_c.installment_number, 1),
                    v_c.policy_number, v_c.business_date, v_c.plan_code, v_c.plan_type, v_c.duration_years,
                    v_c.business_amount, v_c.mfa_percentage, v_c.mfa_credit,
                    v_origin_prof.id, v_origin_prof.name, v_origin_prof.sponsor_code,
                    v_curr_id, v_curr_name, v_curr_code,
                    NULL, NULL, v_seq, 'unallocated_excess',
                    v_remaining, 0, 0,
                    v_remaining, 'no_eligible_mfa_superior',
                    v_sup_rec.rank_snapshot, v_sup_rec.rank_code_snapshot,
                    v_sup_prof.id, v_path, v_batch_id
                );
                EXIT;
            END IF;

            -- Case H: Active Eligible Rank 1–10 Superior -> Allocate up to remaining target, forward remainder
            IF v_curr_rec_id IS NOT NULL THEN
                UPDATE public.agent_mfa_records
                SET excess_credit_passed_up = excess_credit_passed_up + v_remaining
                WHERE id = v_curr_rec_id;
            END IF;

            v_visited := array_append(v_visited, v_sup_prof.id);
            v_rem_target := GREATEST(0, ROUND(v_sup_rec.mfa_target_snapshot - v_sup_rec.total_mfa_credit, 2));
            v_apply := LEAST(v_remaining, v_rem_target);
            v_excess := ROUND(v_remaining - v_apply, 2);

            IF v_apply = 0 AND v_rem_target = 0 THEN
                v_alloc_type := 'pass_through';
            ELSE
                v_alloc_type := 'cascading_from_downline';
            END IF;

            IF v_apply > 0 THEN
                UPDATE public.agent_mfa_records
                SET
                    cascading_mfa_credit_received = cascading_mfa_credit_received + v_apply,
                    total_mfa_credit = total_mfa_credit + v_apply,
                    cascading_in_count = cascading_in_count + 1
                WHERE id = v_sup_rec.id;
            END IF;

            v_curr_sponsor_id := v_sup_rec.sponsor_id_snapshot;

            v_path := v_path || jsonb_build_array(
                jsonb_build_object(
                    'seq', v_seq,
                    'agent_id', v_sup_prof.id,
                    'agent_code', COALESCE(v_sup_prof.sponsor_code, ''),
                    'agent_name', COALESCE(v_sup_prof.name, ''),
                    'rank', v_sup_rec.rank_snapshot,
                    'rank_code', v_sup_rec.rank_code_snapshot,
                    'target', v_sup_rec.mfa_target_snapshot,
                    'allocation_type', v_alloc_type,
                    'status', v_sup_status,
                    'applied', v_apply,
                    'excess_up', v_excess
                )
            );

            INSERT INTO public.agent_mfa_cascading_allocations (
                month, year, policy_id, source_contribution_id, payment_id, installment_number,
                policy_number, business_date, plan_code, plan_type, duration_years,
                original_business_amount, mfa_percentage, originating_mfa_credit,
                originating_agent_id, originating_agent_name, originating_agent_code,
                source_agent_id, source_agent_name, source_agent_code,
                recipient_agent_id, recipient_agent_name, recipient_agent_code,
                recipient_mfa_record_id, allocation_sequence, allocation_type,
                incoming_credit, applied_amount, excess_passed_up,
                recipient_rank_snapshot, recipient_rank_code_snapshot,
                recipient_target_snapshot, recipient_reward_snapshot,
                reporting_sponsor_id_snapshot, hierarchy_path, batch_run_id
            )
            VALUES (
                p_month, p_year, v_c.policy_id, v_c.id, v_c.payment_id, COALESCE(v_c.installment_number, 1),
                v_c.policy_number, v_c.business_date, v_c.plan_code, v_c.plan_type, v_c.duration_years,
                v_c.business_amount, v_c.mfa_percentage, v_c.mfa_credit,
                v_origin_prof.id, v_origin_prof.name, v_origin_prof.sponsor_code,
                v_curr_id, v_curr_name, v_curr_code,
                v_sup_prof.id, v_sup_prof.name, v_sup_prof.sponsor_code,
                v_sup_rec.id, v_seq, v_alloc_type,
                v_remaining, v_apply, v_excess,
                v_sup_rec.rank_snapshot, v_sup_rec.rank_code_snapshot,
                v_sup_rec.mfa_target_snapshot, v_sup_rec.mfa_reward_snapshot,
                v_curr_sponsor_id, v_path, v_batch_id
            );

            v_remaining := v_excess;
            v_curr_id := v_sup_prof.id;
            v_curr_name := v_sup_prof.name;
            v_curr_code := v_sup_prof.sponsor_code;
            v_curr_rec_id := v_sup_rec.id;
        END LOOP;
    END LOOP;

    -- Final Pass: Compute remaining_amount, achievement_pct, reward_earned, status for all period records
    FOR v_rec IN
        SELECT *
        FROM public.agent_mfa_records
        WHERE month = p_month AND year = p_year
        FOR UPDATE
    LOOP
        IF v_rec.mfa_target_snapshot > 0 AND v_rec.mfa_reward_snapshot > 0 THEN
            v_rem_amt := GREATEST(0, ROUND(v_rec.mfa_target_snapshot - v_rec.total_mfa_credit, 2));
            v_pct := ROUND((v_rec.total_mfa_credit / v_rec.mfa_target_snapshot) * 100.0, 2);
            v_qualified := v_rec.total_mfa_credit >= v_rec.mfa_target_snapshot;
            v_reward := CASE WHEN v_qualified THEN v_rec.mfa_reward_snapshot ELSE 0 END;

            IF v_qualified THEN
                v_status := 'achieved';
            ELSIF v_rec_ym < v_now_ym THEN
                v_status := 'missed';
            ELSE
                v_status := 'in_progress';
            END IF;
        ELSE
            v_rem_amt := 0;
            v_pct := 0;
            v_qualified := false;
            v_reward := 0;
            v_status := 'not_applicable';
        END IF;

        UPDATE public.agent_mfa_records
        SET
            remaining_amount = v_rem_amt,
            achievement_pct = v_pct,
            is_qualified = v_qualified,
            reward_earned = v_reward,
            status = v_status,
            last_calculated_at = now(),
            updated_at = now()
        WHERE id = v_rec.id;
    END LOOP;

    -- Log distinct hierarchy anomalies into public.audit_logs safely (non-fatal)
    IF v_issues_count > 0 THEN
        BEGIN
            INSERT INTO public.audit_logs (
                type, action, target_uid, target_agent_code, reason, new_values, success
            )
            SELECT
                'MFA_HIERARCHY_ANOMALY',
                'CASCADING_MFA_' || UPPER(i.issue_type),
                LEFT(COALESCE(i.agent_id::TEXT, i.originating_agent_id::TEXT, ''), 128),
                COALESCE(p.sponsor_code, ''),
                format('Cascading MFA hierarchy issue (%s) for %s/%s: %s on policy %s (Inst #%s)',
                    i.issue_type, i.month, i.year, i.affected_credit, COALESCE(i.policy_number, '—'), COALESCE(i.installment_number, 1)),
                jsonb_build_object(
                    'month', i.month,
                    'year', i.year,
                    'issue_type', i.issue_type,
                    'policy_id', i.policy_id,
                    'source_contribution_id', i.source_contribution_id,
                    'installment_number', COALESCE(i.installment_number, 1),
                    'agent_id', i.agent_id,
                    'sponsor_id', i.sponsor_id,
                    'affected_credit', i.affected_credit
                ),
                true
            FROM public.mfa_hierarchy_issues i
            LEFT JOIN public.profiles p ON p.id = i.agent_id
            WHERE i.month = p_month
              AND i.year = p_year
              AND NOT EXISTS (
                  SELECT 1 FROM public.audit_logs a
                  WHERE a.type = 'MFA_HIERARCHY_ANOMALY'
                    AND a.action = 'CASCADING_MFA_' || UPPER(i.issue_type)
                    AND a.target_uid = LEFT(COALESCE(i.agent_id::TEXT, i.originating_agent_id::TEXT, ''), 128)
                    AND COALESCE(a.new_values->>'source_contribution_id', a.new_values->>'policy_id') =
                        COALESCE(i.source_contribution_id::TEXT, i.policy_id::TEXT)
              );
            GET DIAGNOSTICS v_audit_count = ROW_COUNT;
        EXCEPTION WHEN OTHERS THEN
            v_audit_count := 0;
        END;
    END IF;

    -- Always clear reentry flag before exiting so caller can recalculate multiple months in one txn
    PERFORM set_config('apex.in_mfa_cascade', '0', true);

    RETURN jsonb_build_object(
        'success', true,
        'locked', false,
        'batch_id', v_batch_id,
        'month', p_month,
        'year', p_year,
        'policies_processed', v_policies_processed,
        'issues_detected', v_issues_count,
        'audit_logs_created', v_audit_count
    );
END;
$$;

-- ----------------------------------------------------------------------------
-- 4. Per-Payment Policy Sync Function (Counts Every Paid RD Installment)
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.sync_policy_mfa_contribution_ex(
    p_policy_id UUID,
    p_recalculate_cascade BOOLEAN DEFAULT true
)
RETURNS VOID
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
    v_pol RECORD;
    v_agent RECORD;
    v_pay RECORD;
    v_old_contrib RECORD;
    v_stale RECORD;
    v_cust_name TEXT;
    v_is_rd BOOLEAN;
    v_biz_date DATE;
    v_month INTEGER;
    v_year INTEGER;
    v_inst_num INTEGER;
    v_dur INTEGER;
    v_pct NUMERIC(5,2);
    v_biz_amount NUMERIC(14,2);
    v_credit NUMERIC(14,2);
    v_rec_id UUID;
    v_completed_cnt INTEGER := 0;
    v_has_valid_payment BOOLEAN := false;
    v_dirty_periods INTEGER[] := ARRAY[]::INTEGER[];
    v_ym INTEGER;
    v_prev_cascade_guc TEXT;
BEGIN
    v_prev_cascade_guc := COALESCE(NULLIF(current_setting('apex.in_mfa_cascade', true), ''), '0');
    PERFORM set_config('apex.in_mfa_cascade', '1', true);

    SELECT * INTO v_pol
    FROM public.policies
    WHERE id = p_policy_id;

    -- A. Policy deleted, cancelled/lapsed, or unassigned -> clean up unlocked contributions only
    IF v_pol.id IS NULL
       OR LOWER(COALESCE(v_pol.status::TEXT, 'active')) NOT IN ('active', 'matured')
       OR v_pol.agent_id IS NULL THEN
        FOR v_stale IN
            SELECT id, month, year
            FROM public.agent_mfa_contributions
            WHERE policy_id = p_policy_id
              AND NOT public.is_mfa_period_closed_or_locked(month, year)
        LOOP
            v_ym := (v_stale.year * 100) + v_stale.month;
            IF NOT (v_ym = ANY(v_dirty_periods)) THEN
                v_dirty_periods := array_append(v_dirty_periods, v_ym);
            END IF;
            DELETE FROM public.agent_mfa_contributions WHERE id = v_stale.id;
        END LOOP;

        PERFORM set_config('apex.in_mfa_cascade', v_prev_cascade_guc, true);
        IF p_recalculate_cascade AND array_length(v_dirty_periods, 1) IS NOT NULL THEN
            FOR v_ym IN SELECT unnest(v_dirty_periods) ORDER BY 1 LOOP
                PERFORM public.recalculate_cascading_mfa_month(v_ym % 100, v_ym / 100);
            END LOOP;
        END IF;
        RETURN;
    END IF;

    -- B. Verify agent eligibility (exclude admin / super_admin accounts)
    SELECT id, rank, role, is_super_admin, is_admin
    INTO v_agent
    FROM public.profiles
    WHERE id = v_pol.agent_id;

    IF v_agent.id IS NULL
       OR COALESCE(v_agent.is_super_admin, false)
       OR COALESCE(v_agent.is_admin, false)
       OR LOWER(COALESCE(v_agent.role::TEXT, 'agent')) IN ('admin', 'super_admin') THEN
        FOR v_stale IN
            SELECT id, month, year
            FROM public.agent_mfa_contributions
            WHERE policy_id = p_policy_id
              AND NOT public.is_mfa_period_closed_or_locked(month, year)
        LOOP
            v_ym := (v_stale.year * 100) + v_stale.month;
            IF NOT (v_ym = ANY(v_dirty_periods)) THEN
                v_dirty_periods := array_append(v_dirty_periods, v_ym);
            END IF;
            DELETE FROM public.agent_mfa_contributions WHERE id = v_stale.id;
        END LOOP;

        PERFORM set_config('apex.in_mfa_cascade', v_prev_cascade_guc, true);
        IF p_recalculate_cascade AND array_length(v_dirty_periods, 1) IS NOT NULL THEN
            FOR v_ym IN SELECT unnest(v_dirty_periods) ORDER BY 1 LOOP
                PERFORM public.recalculate_cascading_mfa_month(v_ym % 100, v_ym / 100);
            END LOOP;
        END IF;
        RETURN;
    END IF;

    v_is_rd := (
        UPPER(COALESCE(v_pol.plan_type::TEXT, '')) = 'RD'
        OR UPPER(COALESCE(v_pol.plan_code::TEXT, '')) LIKE 'RD%'
    );
    v_dur := public.get_policy_duration_years(
        v_pol.plan_code::TEXT, v_pol.plan_type::TEXT, v_pol.policy_year, v_pol.total_installments
    );
    v_pct := public.get_mfa_credit_percentage(v_dur);
    SELECT name INTO v_cust_name FROM public.customers WHERE id = v_pol.customer_id;

    SELECT COUNT(*)
    INTO v_completed_cnt
    FROM public.payments
    WHERE policy_id = v_pol.id
      AND LOWER(COALESCE(status::TEXT, 'completed')) = 'completed';

    -- C1. Policy has explicit completed payment rows: sync EVERY completed payment independently
    IF v_completed_cnt > 0 THEN
        -- Remove any stale unlocked fallback (payment_id IS NULL) or reversed/deleted payment contribution
        FOR v_stale IN
            SELECT c.id, c.month, c.year
            FROM public.agent_mfa_contributions c
            WHERE c.policy_id = v_pol.id
              AND NOT public.is_mfa_period_closed_or_locked(c.month, c.year)
              AND (
                  c.payment_id IS NULL
                  OR NOT EXISTS (
                      SELECT 1
                      FROM public.payments pay
                      WHERE pay.id = c.payment_id
                        AND pay.policy_id = v_pol.id
                        AND LOWER(COALESCE(pay.status::TEXT, 'completed')) = 'completed'
                  )
              )
        LOOP
            v_ym := (v_stale.year * 100) + v_stale.month;
            IF NOT (v_ym = ANY(v_dirty_periods)) THEN
                v_dirty_periods := array_append(v_dirty_periods, v_ym);
            END IF;
            DELETE FROM public.agent_mfa_contributions WHERE id = v_stale.id;
        END LOOP;

        FOR v_pay IN
            SELECT id, amount, paid_date, installment_number, created_at
            FROM public.payments
            WHERE policy_id = v_pol.id
              AND LOWER(COALESCE(status::TEXT, 'completed')) = 'completed'
            ORDER BY installment_number ASC, paid_date ASC, created_at ASC
        LOOP
            SELECT * INTO v_old_contrib
            FROM public.agent_mfa_contributions
            WHERE payment_id = v_pay.id;

            -- Preserve locked historical contribution untouched
            IF v_old_contrib.id IS NOT NULL
               AND public.is_mfa_period_closed_or_locked(v_old_contrib.month, v_old_contrib.year) THEN
                CONTINUE;
            END IF;

            IF v_is_rd THEN
                v_biz_amount := COALESCE(
                    NULLIF(v_pay.amount, 0),
                    NULLIF(v_pol.monthly_amount, 0),
                    0
                );
            ELSE
                v_biz_amount := COALESCE(
                    NULLIF(v_pay.amount, 0),
                    NULLIF(v_pol.fd_amount, 0),
                    0
                );
            END IF;

            IF v_biz_amount <= 0 THEN
                IF v_old_contrib.id IS NOT NULL THEN
                    v_ym := (v_old_contrib.year * 100) + v_old_contrib.month;
                    IF NOT (v_ym = ANY(v_dirty_periods)) THEN
                        v_dirty_periods := array_append(v_dirty_periods, v_ym);
                    END IF;
                    DELETE FROM public.agent_mfa_contributions WHERE id = v_old_contrib.id;
                END IF;
                CONTINUE;
            END IF;

            v_biz_date := COALESCE(
                (v_pay.paid_date AT TIME ZONE 'Asia/Kolkata')::DATE,
                v_pol.start_date,
                (v_pol.created_at AT TIME ZONE 'Asia/Kolkata')::DATE,
                (now() AT TIME ZONE 'Asia/Kolkata')::DATE
            );
            v_month := EXTRACT(MONTH FROM v_biz_date)::INTEGER;
            v_year := EXTRACT(YEAR FROM v_biz_date)::INTEGER;
            v_inst_num := GREATEST(1, COALESCE(v_pay.installment_number, 1));

            -- Never write into a closed/locked historical month
            IF public.is_mfa_period_closed_or_locked(v_month, v_year) THEN
                CONTINUE;
            END IF;

            IF v_old_contrib.id IS NOT NULL
               AND (v_old_contrib.month <> v_month OR v_old_contrib.year <> v_year) THEN
                v_ym := (v_old_contrib.year * 100) + v_old_contrib.month;
                IF NOT (v_ym = ANY(v_dirty_periods)) THEN
                    v_dirty_periods := array_append(v_dirty_periods, v_ym);
                END IF;
            END IF;

            v_credit := ROUND((v_biz_amount * v_pct) / 100.0, 2);
            v_rec_id := public.ensure_agent_mfa_record(v_pol.agent_id, v_month, v_year);
            IF v_rec_id IS NULL THEN
                CONTINUE;
            END IF;

            IF v_old_contrib.id IS NOT NULL THEN
                UPDATE public.agent_mfa_contributions
                SET
                    mfa_record_id = v_rec_id,
                    agent_id = v_pol.agent_id,
                    policy_number = v_pol.policy_number::TEXT,
                    customer_id = v_pol.customer_id,
                    customer_name = v_cust_name::TEXT,
                    plan_code = UPPER(COALESCE(v_pol.plan_code::TEXT, '')),
                    plan_type = UPPER(COALESCE(v_pol.plan_type::TEXT, CASE WHEN v_is_rd THEN 'RD' ELSE 'FD' END)),
                    duration_years = v_dur,
                    business_date = v_biz_date,
                    month = v_month,
                    year = v_year,
                    installment_number = v_inst_num,
                    business_amount = v_biz_amount,
                    mfa_percentage = v_pct,
                    mfa_credit = v_credit,
                    updated_at = now()
                WHERE id = v_old_contrib.id;
            ELSE
                INSERT INTO public.agent_mfa_contributions (
                    mfa_record_id, agent_id, policy_id, payment_id, installment_number,
                    policy_number, customer_id, customer_name, plan_code, plan_type,
                    duration_years, business_date, month, year,
                    business_amount, mfa_percentage, mfa_credit
                )
                VALUES (
                    v_rec_id, v_pol.agent_id, v_pol.id, v_pay.id, v_inst_num,
                    v_pol.policy_number::TEXT, v_pol.customer_id, v_cust_name::TEXT,
                    UPPER(COALESCE(v_pol.plan_code::TEXT, '')),
                    UPPER(COALESCE(v_pol.plan_type::TEXT, CASE WHEN v_is_rd THEN 'RD' ELSE 'FD' END)),
                    v_dur, v_biz_date, v_month, v_year,
                    v_biz_amount, v_pct, v_credit
                )
                ON CONFLICT (payment_id) WHERE payment_id IS NOT NULL DO UPDATE SET
                    mfa_record_id = EXCLUDED.mfa_record_id,
                    agent_id = EXCLUDED.agent_id,
                    policy_number = EXCLUDED.policy_number,
                    customer_id = EXCLUDED.customer_id,
                    customer_name = EXCLUDED.customer_name,
                    plan_code = EXCLUDED.plan_code,
                    plan_type = EXCLUDED.plan_type,
                    duration_years = EXCLUDED.duration_years,
                    business_date = EXCLUDED.business_date,
                    month = EXCLUDED.month,
                    year = EXCLUDED.year,
                    installment_number = EXCLUDED.installment_number,
                    business_amount = EXCLUDED.business_amount,
                    mfa_percentage = EXCLUDED.mfa_percentage,
                    mfa_credit = EXCLUDED.mfa_credit,
                    updated_at = now();
            END IF;

            v_ym := (v_year * 100) + v_month;
            IF NOT (v_ym = ANY(v_dirty_periods)) THEN
                v_dirty_periods := array_append(v_dirty_periods, v_ym);
            END IF;
        END LOOP;

    -- C2. Legacy/fallback path: policy marked paid without explicit rows in public.payments
    ELSE
        -- Remove any stale unlocked payment-backed rows
        FOR v_stale IN
            SELECT id, month, year
            FROM public.agent_mfa_contributions
            WHERE policy_id = v_pol.id
              AND payment_id IS NOT NULL
              AND NOT public.is_mfa_period_closed_or_locked(month, year)
        LOOP
            v_ym := (v_stale.year * 100) + v_stale.month;
            IF NOT (v_ym = ANY(v_dirty_periods)) THEN
                v_dirty_periods := array_append(v_dirty_periods, v_ym);
            END IF;
            DELETE FROM public.agent_mfa_contributions WHERE id = v_stale.id;
        END LOOP;

        SELECT * INTO v_old_contrib
        FROM public.agent_mfa_contributions
        WHERE policy_id = v_pol.id
          AND payment_id IS NULL;

        IF v_old_contrib.id IS NOT NULL
           AND public.is_mfa_period_closed_or_locked(v_old_contrib.month, v_old_contrib.year) THEN
            PERFORM set_config('apex.in_mfa_cascade', v_prev_cascade_guc, true);
            RETURN;
        END IF;

        v_has_valid_payment := (
            COALESCE(v_pol.paid_installments, 0) >= 1
            OR COALESCE(v_pol.total_paid, 0) > 0
        );

        IF v_is_rd THEN
            v_biz_amount := COALESCE(
                NULLIF(v_pol.monthly_amount, 0),
                NULLIF(v_pol.total_paid, 0),
                0
            );
        ELSE
            v_biz_amount := COALESCE(
                NULLIF(v_pol.fd_amount, 0),
                NULLIF(v_pol.total_paid, 0),
                0
            );
        END IF;

        IF NOT v_has_valid_payment OR v_biz_amount <= 0 THEN
            IF v_old_contrib.id IS NOT NULL THEN
                v_ym := (v_old_contrib.year * 100) + v_old_contrib.month;
                IF NOT (v_ym = ANY(v_dirty_periods)) THEN
                    v_dirty_periods := array_append(v_dirty_periods, v_ym);
                END IF;
                DELETE FROM public.agent_mfa_contributions WHERE id = v_old_contrib.id;
            END IF;
        ELSE
            v_biz_date := COALESCE(
                v_pol.start_date,
                (v_pol.created_at AT TIME ZONE 'Asia/Kolkata')::DATE,
                (now() AT TIME ZONE 'Asia/Kolkata')::DATE
            );
            v_month := EXTRACT(MONTH FROM v_biz_date)::INTEGER;
            v_year := EXTRACT(YEAR FROM v_biz_date)::INTEGER;

            IF NOT public.is_mfa_period_closed_or_locked(v_month, v_year) THEN
                IF v_old_contrib.id IS NOT NULL
                   AND (v_old_contrib.month <> v_month OR v_old_contrib.year <> v_year) THEN
                    v_ym := (v_old_contrib.year * 100) + v_old_contrib.month;
                    IF NOT (v_ym = ANY(v_dirty_periods)) THEN
                        v_dirty_periods := array_append(v_dirty_periods, v_ym);
                    END IF;
                END IF;

                v_credit := ROUND((v_biz_amount * v_pct) / 100.0, 2);
                v_rec_id := public.ensure_agent_mfa_record(v_pol.agent_id, v_month, v_year);
                IF v_rec_id IS NOT NULL THEN
                    IF v_old_contrib.id IS NOT NULL THEN
                        UPDATE public.agent_mfa_contributions
                        SET
                            mfa_record_id = v_rec_id,
                            agent_id = v_pol.agent_id,
                            policy_number = v_pol.policy_number::TEXT,
                            customer_id = v_pol.customer_id,
                            customer_name = v_cust_name::TEXT,
                            plan_code = UPPER(COALESCE(v_pol.plan_code::TEXT, '')),
                            plan_type = UPPER(COALESCE(v_pol.plan_type::TEXT, CASE WHEN v_is_rd THEN 'RD' ELSE 'FD' END)),
                            duration_years = v_dur,
                            business_date = v_biz_date,
                            month = v_month,
                            year = v_year,
                            installment_number = 1,
                            business_amount = v_biz_amount,
                            mfa_percentage = v_pct,
                            mfa_credit = v_credit,
                            updated_at = now()
                        WHERE id = v_old_contrib.id;
                    ELSE
                        INSERT INTO public.agent_mfa_contributions (
                            mfa_record_id, agent_id, policy_id, payment_id, installment_number,
                            policy_number, customer_id, customer_name, plan_code, plan_type,
                            duration_years, business_date, month, year,
                            business_amount, mfa_percentage, mfa_credit
                        )
                        VALUES (
                            v_rec_id, v_pol.agent_id, v_pol.id, NULL, 1,
                            v_pol.policy_number::TEXT, v_pol.customer_id, v_cust_name::TEXT,
                            UPPER(COALESCE(v_pol.plan_code::TEXT, '')),
                            UPPER(COALESCE(v_pol.plan_type::TEXT, CASE WHEN v_is_rd THEN 'RD' ELSE 'FD' END)),
                            v_dur, v_biz_date, v_month, v_year,
                            v_biz_amount, v_pct, v_credit
                        )
                        ON CONFLICT (policy_id) WHERE payment_id IS NULL DO UPDATE SET
                            mfa_record_id = EXCLUDED.mfa_record_id,
                            agent_id = EXCLUDED.agent_id,
                            policy_number = EXCLUDED.policy_number,
                            customer_id = EXCLUDED.customer_id,
                            customer_name = EXCLUDED.customer_name,
                            plan_code = EXCLUDED.plan_code,
                            plan_type = EXCLUDED.plan_type,
                            duration_years = EXCLUDED.duration_years,
                            business_date = EXCLUDED.business_date,
                            month = EXCLUDED.month,
                            year = EXCLUDED.year,
                            installment_number = 1,
                            business_amount = EXCLUDED.business_amount,
                            mfa_percentage = EXCLUDED.mfa_percentage,
                            mfa_credit = EXCLUDED.mfa_credit,
                            updated_at = now();
                    END IF;

                    v_ym := (v_year * 100) + v_month;
                    IF NOT (v_ym = ANY(v_dirty_periods)) THEN
                        v_dirty_periods := array_append(v_dirty_periods, v_ym);
                    END IF;
                END IF;
            END IF;
        END IF;
    END IF;

    PERFORM set_config('apex.in_mfa_cascade', v_prev_cascade_guc, true);

    IF p_recalculate_cascade AND array_length(v_dirty_periods, 1) IS NOT NULL THEN
        FOR v_ym IN SELECT unnest(v_dirty_periods) ORDER BY 1 LOOP
            IF NOT public.is_mfa_period_closed_or_locked(v_ym % 100, v_ym / 100) THEN
                PERFORM public.recalculate_cascading_mfa_month(v_ym % 100, v_ym / 100);
            END IF;
        END LOOP;
    END IF;
END;
$$;

-- ----------------------------------------------------------------------------
-- 5. Upgrade sync_monthly_mfa_cycle to Sync Policies With ANY Installment in Month
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.sync_monthly_mfa_cycle(
    p_month INTEGER DEFAULT EXTRACT(MONTH FROM (now() AT TIME ZONE 'Asia/Kolkata')::DATE)::INTEGER,
    p_year INTEGER DEFAULT EXTRACT(YEAR FROM (now() AT TIME ZONE 'Asia/Kolkata')::DATE)::INTEGER
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
    v_caller UUID := auth.uid();
    v_is_admin BOOLEAN := false;
    v_now_ym INTEGER;
    v_rec_ym INTEGER;
    v_agent RECORD;
    v_pol RECORD;
    v_count INTEGER := 0;
    v_cascade_res JSONB;
BEGIN
    IF v_caller IS NULL THEN
        RAISE EXCEPTION 'Authentication required';
    END IF;

    IF p_month IS NULL OR p_year IS NULL THEN
        RAISE EXCEPTION 'Valid month and year are required';
    END IF;

    v_now_ym := public.get_ist_ym();
    v_rec_ym := (p_year * 100) + p_month;

    IF v_rec_ym < v_now_ym THEN
        UPDATE public.agent_mfa_records
        SET is_locked = true
        WHERE month = p_month
          AND year = p_year
          AND COALESCE(is_locked, false) = false;

        RETURN jsonb_build_object(
            'success', false,
            'locked', true,
            'read_only', true,
            'reason', 'closed_month_locked',
            'month', p_month,
            'year', p_year,
            'records_synced', 0,
            'policies_processed', 0,
            'issues_detected', 0
        );
    END IF;

    IF public.is_mfa_period_closed_or_locked(p_month, p_year) THEN
        RETURN jsonb_build_object(
            'success', false,
            'locked', true,
            'read_only', true,
            'reason', 'period_is_locked',
            'month', p_month,
            'year', p_year,
            'records_synced', 0,
            'policies_processed', 0,
            'issues_detected', 0
        );
    END IF;

    IF v_rec_ym > v_now_ym THEN
        RETURN jsonb_build_object(
            'success', false,
            'future_period', true,
            'read_only', true,
            'reason', 'future_month_not_started',
            'month', p_month,
            'year', p_year,
            'records_synced', 0,
            'policies_processed', 0,
            'issues_detected', 0
        );
    END IF;

    v_is_admin := COALESCE(public.is_admin(), false) OR COALESCE(public.is_super_admin(), false);

    IF v_is_admin THEN
        FOR v_agent IN
            SELECT id
            FROM public.profiles
            WHERE COALESCE(is_super_admin, false) = false
              AND COALESCE(is_admin, false) = false
              AND LOWER(COALESCE(role::TEXT, 'agent')) NOT IN ('admin', 'super_admin')
              AND COALESCE(rank, 1) BETWEEN 1 AND 10
              AND LOWER(COALESCE(status::TEXT, 'active')) = 'active'
        LOOP
            IF public.ensure_agent_mfa_record(v_agent.id, p_month, p_year) IS NOT NULL THEN
                v_count := v_count + 1;
            END IF;
        END LOOP;

        FOR v_pol IN
            SELECT DISTINCT p.id
            FROM public.policies p
            WHERE EXISTS (
                SELECT 1
                FROM public.payments pay
                WHERE pay.policy_id = p.id
                  AND LOWER(COALESCE(pay.status::TEXT, 'completed')) = 'completed'
                  AND EXTRACT(MONTH FROM COALESCE((pay.paid_date AT TIME ZONE 'Asia/Kolkata')::DATE, p.start_date, (p.created_at AT TIME ZONE 'Asia/Kolkata')::DATE)) = p_month
                  AND EXTRACT(YEAR FROM COALESCE((pay.paid_date AT TIME ZONE 'Asia/Kolkata')::DATE, p.start_date, (p.created_at AT TIME ZONE 'Asia/Kolkata')::DATE)) = p_year
            )
            OR (
                NOT EXISTS (
                    SELECT 1 FROM public.payments pay
                    WHERE pay.policy_id = p.id
                      AND LOWER(COALESCE(pay.status::TEXT, 'completed')) = 'completed'
                )
                AND EXTRACT(MONTH FROM COALESCE(p.start_date, (p.created_at AT TIME ZONE 'Asia/Kolkata')::DATE)) = p_month
                AND EXTRACT(YEAR FROM COALESCE(p.start_date, (p.created_at AT TIME ZONE 'Asia/Kolkata')::DATE)) = p_year
            )
            OR EXISTS (
                SELECT 1
                FROM public.agent_mfa_contributions c
                WHERE c.policy_id = p.id
                  AND c.month = p_month
                  AND c.year = p_year
            )
        LOOP
            PERFORM public.sync_policy_mfa_contribution_ex(v_pol.id, false);
        END LOOP;
    ELSE
        PERFORM public.ensure_agent_mfa_record(v_caller, p_month, p_year);
        FOR v_pol IN
            SELECT DISTINCT p.id
            FROM public.policies p
            WHERE p.agent_id = v_caller
              AND (
                  EXISTS (
                      SELECT 1
                      FROM public.payments pay
                      WHERE pay.policy_id = p.id
                        AND LOWER(COALESCE(pay.status::TEXT, 'completed')) = 'completed'
                        AND EXTRACT(MONTH FROM COALESCE((pay.paid_date AT TIME ZONE 'Asia/Kolkata')::DATE, p.start_date, (p.created_at AT TIME ZONE 'Asia/Kolkata')::DATE)) = p_month
                        AND EXTRACT(YEAR FROM COALESCE((pay.paid_date AT TIME ZONE 'Asia/Kolkata')::DATE, p.start_date, (p.created_at AT TIME ZONE 'Asia/Kolkata')::DATE)) = p_year
                  )
                  OR (
                      NOT EXISTS (
                          SELECT 1 FROM public.payments pay
                          WHERE pay.policy_id = p.id
                            AND LOWER(COALESCE(pay.status::TEXT, 'completed')) = 'completed'
                      )
                      AND EXTRACT(MONTH FROM COALESCE(p.start_date, (p.created_at AT TIME ZONE 'Asia/Kolkata')::DATE)) = p_month
                      AND EXTRACT(YEAR FROM COALESCE(p.start_date, (p.created_at AT TIME ZONE 'Asia/Kolkata')::DATE)) = p_year
                  )
                  OR EXISTS (
                      SELECT 1
                      FROM public.agent_mfa_contributions c
                      WHERE c.policy_id = p.id
                        AND c.month = p_month
                        AND c.year = p_year
                  )
              )
        LOOP
            PERFORM public.sync_policy_mfa_contribution_ex(v_pol.id, false);
        END LOOP;
        v_count := 1;
    END IF;

    v_cascade_res := public.recalculate_cascading_mfa_month(p_month, p_year);

    RETURN jsonb_build_object(
        'success', COALESCE((v_cascade_res->>'success')::BOOLEAN, true),
        'locked', COALESCE((v_cascade_res->>'locked')::BOOLEAN, false),
        'cascading_enabled', true,
        'month', p_month,
        'year', p_year,
        'records_synced', v_count,
        'policies_processed', COALESCE((v_cascade_res->>'policies_processed')::INTEGER, 0),
        'issues_detected', COALESCE((v_cascade_res->>'issues_detected')::INTEGER, 0)
    );
END;
$$;

-- ----------------------------------------------------------------------------
-- 6. Re-sync Open Current Month Policies (Counts Existing Inst #2+ in Nov 2026)
-- ----------------------------------------------------------------------------
DO $$
DECLARE
    v_cur_ym INTEGER := public.get_ist_ym();
    v_cur_m INTEGER := v_cur_ym % 100;
    v_cur_y INTEGER := v_cur_ym / 100;
    v_pol RECORD;
BEGIN
    FOR v_pol IN
        SELECT DISTINCT p.id
        FROM public.policies p
        WHERE EXISTS (
            SELECT 1
            FROM public.payments pay
            WHERE pay.policy_id = p.id
              AND LOWER(COALESCE(pay.status::TEXT, 'completed')) = 'completed'
              AND EXTRACT(YEAR FROM COALESCE((pay.paid_date AT TIME ZONE 'Asia/Kolkata')::DATE, p.start_date, (p.created_at AT TIME ZONE 'Asia/Kolkata')::DATE))::INTEGER * 100
                + EXTRACT(MONTH FROM COALESCE((pay.paid_date AT TIME ZONE 'Asia/Kolkata')::DATE, p.start_date, (p.created_at AT TIME ZONE 'Asia/Kolkata')::DATE))::INTEGER >= v_cur_ym
        )
        OR EXISTS (
            SELECT 1
            FROM public.agent_mfa_contributions c
            WHERE c.policy_id = p.id
              AND ((c.year * 100) + c.month) >= v_cur_ym
        )
    LOOP
        PERFORM public.sync_policy_mfa_contribution_ex(v_pol.id, false);
    END LOOP;

    IF NOT public.is_mfa_period_closed_or_locked(v_cur_m, v_cur_y) THEN
        PERFORM public.recalculate_cascading_mfa_month(v_cur_m, v_cur_y);
    END IF;
END $$;

REVOKE ALL ON FUNCTION public.recalculate_cascading_mfa_month(INTEGER, INTEGER) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.sync_policy_mfa_contribution_ex(UUID, BOOLEAN) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.sync_monthly_mfa_cycle(INTEGER, INTEGER) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.sync_monthly_mfa_cycle(INTEGER, INTEGER) TO authenticated;

COMMIT;
