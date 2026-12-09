-- ============================================================================
-- APEX PERFORMANCE PORTAL — POLICY PAYMENT AMOUNT CORRECTION (ADMIN)
-- Target Environment: Supabase Project (qiqjclgmetycxfjeozvm)
-- Date: 2026-12-09 (IST)
-- Prerequisites: 20261208_jj_product_codes.sql, 20261208_jj_commission_rates.sql
-- Execution Policy: MANUAL REVIEW & EXECUTION VIA SUPABASE SQL EDITOR ONLY.
--
-- Problem: when an admin corrects a policy's amount (Correct Credentials), the
-- already-recorded payment(s) and their commission stayed at the old amount,
-- so dashboards, MFA, CMD and commission were wrong.
--
-- Adds:
--   1. apex_add_missing_payment_commissions(payment_id)   [internal only]
--      Walks the current sponsor chain with the same rules as
--      record_payment_and_commission and inserts ledger rows for agents that
--      have no row yet on that payment.
--   2. correct_policy_payments_admin(policy_id, reason)   [active admins only]
--      Brings every completed payment of the policy to the policy's amount
--      (RD: monthly_amount, FD/Pension: fd_amount):
--        - commission not yet in a payout  -> deleted and recalculated
--        - commission already in a payout  -> unchanged; a TOP-UP row (same %,
--          on the difference) is added as 'unpaid' for the next payout run.
--          Lowering an amount that is already in a payout is refused.
--      Updates policies.total_paid. MFA & CMD recalculate through the existing
--      payments triggers.
-- Safe & idempotent: re-running changes nothing once amounts match.
-- ============================================================================

BEGIN;

-- ----------------------------------------------------------------------------
-- 1. Internal helper: add missing commission rows for one payment
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.apex_add_missing_payment_commissions(p_payment_id UUID)
RETURNS INTEGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $fn$
DECLARE
    pay RECORD;
    pol RECORD;
    v_agent RECORD;
    v_agent_id UUID;
    v_visited UUID[] := ARRAY[]::UUID[];
    v_is_rd BOOLEAN;
    v_is_pension BOOLEAN;
    v_term INT;
    v_pyear INT;
    v_old_pyear INT;
    v_product TEXT;
    v_code TEXT;
    v_use_product BOOLEAN;
    v_rank INT;
    v_rate NUMERIC;
    v_hi_rank INT := 0;
    v_hi_rate NUMERIC := 0;
    v_eff NUMERIC;
    v_gap INT[];
    v_paid_ist TIMESTAMP;
    v_seller_rank INT;
    v_added INT := 0;
    v_rank_codes CONSTANT VARCHAR(10)[] := ARRAY[
        'AO','AM','ADM','DM','SDM','CM','AGM','GM','ZM',
        'ED','SED','MD','CMD','AVP','VP','SVP','EVP','MGD'
    ];
BEGIN
    SELECT * INTO pay FROM public.payments WHERE id = p_payment_id;
    IF pay.id IS NULL OR LOWER(COALESCE(pay.status::TEXT, '')) <> 'completed' THEN
        RETURN 0;
    END IF;
    SELECT * INTO pol FROM public.policies WHERE id = pay.policy_id;
    IF pol.id IS NULL THEN
        RETURN 0;
    END IF;

    v_is_rd := (UPPER(COALESCE(pol.plan_type::TEXT, '')) = 'RD') OR (UPPER(COALESCE(pol.plan_code, '')) LIKE 'RD%');
    v_is_pension := (UPPER(COALESCE(pol.plan_type::TEXT, '')) = 'PENS') OR (UPPER(COALESCE(pol.plan_code, '')) LIKE 'PENS%');
    IF NOT (v_is_rd OR COALESCE(pay.installment_number, 1) = 1) THEN
        RETURN 0;
    END IF;

    v_term := COALESCE(pol.policy_year, 1);
    IF v_term < 1 OR v_term > 5 THEN
        RETURN 0;
    END IF;
    IF v_is_rd THEN
        v_pyear := LEAST(v_term, GREATEST(1, CEIL(COALESCE(pay.installment_number, 1)::NUMERIC / 12.0)::INT));
    ELSE
        v_pyear := v_term;
    END IF;

    v_old_pyear := v_pyear;
    IF NOT v_is_rd AND v_old_pyear <> 1 AND NOT EXISTS (
        SELECT 1 FROM public.commission_master
        WHERE UPPER(TRIM(plan_code)) = UPPER(TRIM(pol.plan_code)) AND policy_year = v_old_pyear
    ) THEN
        v_old_pyear := 1;
    END IF;

    v_product := UPPER(NULLIF(BTRIM(COALESCE(pol.product_code, '')), ''));
    IF v_product IS NULL THEN
        v_product := CASE WHEN v_is_pension THEN 'JJGLMP' WHEN v_is_rd THEN 'JJMWP' ELSE 'JJSD' END;
    END IF;
    v_code := v_product || '-' || v_term || 'Y';
    SELECT EXISTS (
        SELECT 1 FROM public.commission_master
        WHERE UPPER(TRIM(plan_code)) = v_code AND policy_year = v_pyear AND rank_level <= 10
    ) INTO v_use_product;
    IF NOT v_use_product THEN
        v_pyear := v_old_pyear;
    END IF;

    v_paid_ist := pay.paid_date AT TIME ZONE 'Asia/Kolkata';
    SELECT COALESCE(rank, 1) INTO v_seller_rank FROM public.profiles WHERE id = pol.agent_id;

    v_agent_id := pol.agent_id;
    WHILE v_agent_id IS NOT NULL AND NOT (v_agent_id = ANY(v_visited)) LOOP
        v_visited := ARRAY_APPEND(v_visited, v_agent_id);
        SELECT * INTO v_agent FROM public.profiles WHERE id = v_agent_id;
        EXIT WHEN v_agent.id IS NULL;

        v_rank := COALESCE(v_agent.rank, 1);
        IF v_rank > v_hi_rank THEN
            v_rate := NULL;
            IF v_use_product THEN
                SELECT cm.commission_rate INTO v_rate FROM public.commission_master cm
                WHERE UPPER(TRIM(cm.plan_code)) = v_code AND cm.policy_year = v_pyear AND cm.rank_level = v_rank;
            ELSE
                SELECT cm.commission_rate INTO v_rate FROM public.commission_master cm
                WHERE UPPER(TRIM(cm.plan_code)) = UPPER(TRIM(pol.plan_code)) AND cm.policy_year = v_old_pyear AND cm.rank_level = v_rank;
            END IF;
            v_rate := COALESCE(v_rate, 0);

            IF v_rate > v_hi_rate THEN
                v_eff := v_rate - v_hi_rate;
                v_gap := ARRAY[]::INT[];
                FOR r IN (v_hi_rank + 1)..(v_rank - 1) LOOP
                    v_gap := ARRAY_APPEND(v_gap, r);
                END LOOP;

                IF NOT EXISTS (
                    SELECT 1 FROM public.commission_ledger cl
                    WHERE cl.payment_id = pay.id AND cl.agent_id = v_agent.id
                ) THEN
                    INSERT INTO public.commission_ledger (
                        agent_id, customer_id, policy_id, payment_id, receiving_rank, receiving_rank_code,
                        plan_code, plan_type, policy_year, installment_number, business_amount, percentage, amount,
                        original_rank, original_agent_id, commission_type, compression, compression_reason,
                        compressed_from_ranks, month, year, status
                    ) VALUES (
                        v_agent.id, pol.customer_id, pol.id, pay.id, v_rank, v_rank_codes[LEAST(GREATEST(v_rank, 1), 18)],
                        pol.plan_code, pol.plan_type, v_pyear, pay.installment_number, pay.amount,
                        ROUND(v_eff * 100.0, 4), ROUND(pay.amount * v_eff, 2), v_seller_rank, pol.agent_id,
                        CASE WHEN v_agent.id = pol.agent_id THEN 'direct'::public.comm_type_enum ELSE 'upline'::public.comm_type_enum END,
                        COALESCE(ARRAY_LENGTH(v_gap, 1), 0) > 0,
                        v_rank_codes[LEAST(GREATEST(v_rank, 1), 18)]
                            || CASE WHEN v_agent.id = pol.agent_id THEN ' Commission (Direct' ELSE ' Commission (Upline' END
                            || CASE WHEN COALESCE(ARRAY_LENGTH(v_gap, 1), 0) > 0
                                    THEN CASE WHEN v_agent.id = pol.agent_id THEN ' + Vacant Lower Ranks' ELSE ' + Vacant Upline Ranks' END
                                    ELSE '' END
                            || ')',
                        v_gap,
                        EXTRACT(MONTH FROM v_paid_ist)::INT, EXTRACT(YEAR FROM v_paid_ist)::INT, 'unpaid'
                    );
                    v_added := v_added + 1;
                END IF;

                v_hi_rate := v_rate;
            END IF;
            v_hi_rank := v_rank;
        END IF;

        v_agent_id := v_agent.sponsor_id;
    END LOOP;

    RETURN v_added;
END;
$fn$;

REVOKE ALL ON FUNCTION public.apex_add_missing_payment_commissions(UUID) FROM PUBLIC, anon, authenticated;

-- ----------------------------------------------------------------------------
-- 2. Admin RPC: correct recorded payment amounts to the policy amount
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.correct_policy_payments_admin(
    p_policy_id UUID,
    p_reason TEXT DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $fn$
DECLARE
    v_caller UUID := auth.uid();
    v_policy RECORD;
    v_pay RECORD;
    v_is_rd BOOLEAN;
    v_expected NUMERIC(14,2);
    v_old NUMERIC(14,2);
    v_diff NUMERIC(14,2);
    v_locked BOOLEAN;
    v_now_ist TIMESTAMP := NOW() AT TIME ZONE 'Asia/Kolkata';
    v_corrected INT := 0;
    v_recalculated INT := 0;
    v_topups INT := 0;
    v_rows INT;
    v_details JSONB := '[]'::JSONB;
BEGIN
    IF COALESCE(auth.role(), '') <> 'service_role' THEN
        IF v_caller IS NULL THEN
            RAISE EXCEPTION 'Authentication required' USING ERRCODE = '42501';
        END IF;
        IF public.is_impersonating() THEN
            RAISE EXCEPTION 'READ-ONLY: Payment correction is blocked during View-As-Agent impersonation'
                USING ERRCODE = '42501';
        END IF;
        IF NOT (COALESCE(public.is_admin(), FALSE) OR COALESCE(public.is_super_admin(), FALSE)) THEN
            RAISE EXCEPTION 'Unauthorized: only active administrators can correct payments'
                USING ERRCODE = '42501';
        END IF;
    END IF;

    IF p_policy_id IS NULL THEN
        RAISE EXCEPTION 'Policy ID is required' USING ERRCODE = '22000';
    END IF;

    SELECT * INTO v_policy FROM public.policies WHERE id = p_policy_id FOR UPDATE;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'Policy not found: %', p_policy_id USING ERRCODE = 'P0002';
    END IF;

    v_is_rd := (UPPER(COALESCE(v_policy.plan_type::TEXT, '')) = 'RD') OR (UPPER(COALESCE(v_policy.plan_code, '')) LIKE 'RD%');
    v_expected := ROUND(CASE WHEN v_is_rd THEN COALESCE(v_policy.monthly_amount, 0) ELSE COALESCE(v_policy.fd_amount, 0) END::NUMERIC, 2);
    IF v_expected <= 0 THEN
        RAISE EXCEPTION 'Policy % has no valid amount to correct payments to.', v_policy.policy_number USING ERRCODE = '22000';
    END IF;

    FOR v_pay IN
        SELECT * FROM public.payments
        WHERE policy_id = p_policy_id
          AND LOWER(COALESCE(status::TEXT, '')) = 'completed'
          AND ABS(COALESCE(amount, 0) - v_expected) > 0.01
        ORDER BY installment_number
        FOR UPDATE
    LOOP
        v_old := ROUND(COALESCE(v_pay.amount, 0)::NUMERIC, 2);
        v_diff := v_expected - v_old;

        PERFORM 1 FROM public.commission_ledger cl WHERE cl.payment_id = v_pay.id FOR UPDATE;
        SELECT EXISTS (
            SELECT 1 FROM public.commission_ledger cl
            WHERE cl.payment_id = v_pay.id
              AND (cl.payout_id IS NOT NULL OR LOWER(COALESCE(cl.status, '')) IN ('allocated', 'paid'))
        ) INTO v_locked;

        IF v_locked AND v_diff < 0 THEN
            RAISE EXCEPTION 'Cannot lower installment #% of policy % from % to %: its commission is already in a payout. Contact the system administrator.',
                v_pay.installment_number, v_policy.policy_number, v_old, v_expected
                USING ERRCODE = '22000';
        END IF;

        UPDATE public.payments SET amount = v_expected WHERE id = v_pay.id;

        IF NOT v_locked THEN
            -- Commission not paid out yet: recalculate from scratch on the new amount
            DELETE FROM public.commission_ledger WHERE payment_id = v_pay.id;
            v_rows := public.apex_add_missing_payment_commissions(v_pay.id);
            v_recalculated := v_recalculated + v_rows;
        ELSE
            -- Commission already in a payout: keep it, add a top-up on the difference
            INSERT INTO public.commission_ledger (
                agent_id, customer_id, policy_id, payment_id, receiving_rank, receiving_rank_code,
                plan_code, plan_type, policy_year, installment_number, business_amount, percentage, amount,
                original_rank, original_agent_id, commission_type, compression, compression_reason,
                compressed_from_ranks, month, year, status
            )
            SELECT l.agent_id, l.customer_id, l.policy_id, l.payment_id, l.receiving_rank, l.receiving_rank_code,
                   l.plan_code, l.plan_type, l.policy_year, l.installment_number,
                   v_diff, l.percentage, ROUND(v_diff * l.percentage / 100.0, 2),
                   l.original_rank, l.original_agent_id, l.commission_type, l.compression,
                   COALESCE(l.compression_reason, '') || ' [Top-up: amount corrected ' || v_old || ' to ' || v_expected || ']',
                   l.compressed_from_ranks,
                   EXTRACT(MONTH FROM v_now_ist)::INT, EXTRACT(YEAR FROM v_now_ist)::INT, 'unpaid'
            FROM public.commission_ledger l
            WHERE l.payment_id = v_pay.id
              AND ABS(COALESCE(l.business_amount, 0) - v_old) <= 0.01;
            GET DIAGNOSTICS v_rows = ROW_COUNT;
            v_topups := v_topups + v_rows;
            -- Anyone in the chain with no row at all gets their full share
            v_recalculated := v_recalculated + public.apex_add_missing_payment_commissions(v_pay.id);
        END IF;

        v_corrected := v_corrected + 1;
        v_details := v_details || JSONB_BUILD_OBJECT(
            'installment', v_pay.installment_number,
            'old_amount', v_old,
            'new_amount', v_expected,
            'method', CASE WHEN v_locked THEN 'top_up' ELSE 'recalculated' END
        );
    END LOOP;

    UPDATE public.policies
    SET total_paid = COALESCE((
            SELECT SUM(amount) FROM public.payments
            WHERE policy_id = p_policy_id AND LOWER(COALESCE(status::TEXT, '')) = 'completed'
        ), 0),
        updated_at = TIMEZONE('utc', NOW())
    WHERE id = p_policy_id;

    RETURN JSONB_BUILD_OBJECT(
        'success', TRUE,
        'policy_number', v_policy.policy_number,
        'expected_amount', v_expected,
        'payments_corrected', v_corrected,
        'commission_rows_recalculated', v_recalculated,
        'commission_topup_rows', v_topups,
        'reason', p_reason,
        'details', v_details
    );
END;
$fn$;

REVOKE ALL ON FUNCTION public.correct_policy_payments_admin(UUID, TEXT) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.correct_policy_payments_admin(UUID, TEXT) TO authenticated;

COMMIT;
