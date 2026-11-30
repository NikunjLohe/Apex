-- ============================================================================
-- APEX PERFORMANCE PORTAL — FRESH-BUSINESS (1ST INSTALLMENT ONLY) RD MFA RULE
-- Target Environment: Supabase Project (qiqjclgmetycxfjeozvm)
-- Prerequisites:
--   20261125_mfa_system.sql
--   20261126_cascading_mfa.sql
--   20261127_mfa_historical_integrity.sql
--   20261129_rd_installment_commission_mfa.sql
--
-- Purpose:
--   1. Commission keeps counting EVERY paid RD installment (#1, #2, #3, ...)
--      using that paid installment's amount in the IST month it was paid.
--   2. MFA counts ONLY Fresh Business (Installment #1 / initial payment once
--      per policy, in the IST month Installment #1 was paid):
--      - RD1Y = 25%, RD2Y = 50%, RD3Y+ = 100% of Installment #1 amount (never x12).
--      - Subsequent RD renewal installments (#2, #3, ...) NEVER generate MFA
--        credits (neither in the same month nor in future months).
--   3. Cleans up any open/unlocked inst #2+ MFA contributions (e.g. Nov 2026
--      inst #2 on APEX-PLN-24604 / APEX-PLN-40190) and recalculates cascading
--      MFA while keeping closed/locked past months and commission_ledger untouched.
-- ============================================================================

BEGIN;

-- ----------------------------------------------------------------------------
-- 1. Upgrade sync_policy_mfa_contribution_ex: Fresh Business (#1 Only) for MFA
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
    v_fresh_pay_id UUID := NULL;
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

    -- C1. Policy has explicit completed payment rows: count ONLY Fresh Business (Installment #1)
    IF v_completed_cnt > 0 THEN
        v_fresh_pay_id := NULL;
        SELECT id, amount, paid_date, installment_number, created_at
        INTO v_pay
        FROM public.payments
        WHERE policy_id = v_pol.id
          AND LOWER(COALESCE(status::TEXT, 'completed')) = 'completed'
          AND COALESCE(installment_number, 1) = 1
        ORDER BY paid_date ASC, created_at ASC, id ASC
        LIMIT 1;

        IF FOUND THEN
            v_fresh_pay_id := v_pay.id;
        END IF;

        -- Remove any stale/renewal unlocked contributions (installment_number <> 1, NULL payment_id, etc.)
        FOR v_stale IN
            SELECT c.id, c.month, c.year
            FROM public.agent_mfa_contributions c
            WHERE c.policy_id = v_pol.id
              AND NOT public.is_mfa_period_closed_or_locked(c.month, c.year)
              AND (
                  v_fresh_pay_id IS NULL
                  OR c.payment_id IS DISTINCT FROM v_fresh_pay_id
                  OR c.installment_number <> 1
              )
        LOOP
            v_ym := (v_stale.year * 100) + v_stale.month;
            IF NOT (v_ym = ANY(v_dirty_periods)) THEN
                v_dirty_periods := array_append(v_dirty_periods, v_ym);
            END IF;
            DELETE FROM public.agent_mfa_contributions WHERE id = v_stale.id;
        END LOOP;

        IF v_fresh_pay_id IS NOT NULL THEN
            SELECT * INTO v_old_contrib
            FROM public.agent_mfa_contributions
            WHERE payment_id = v_pay.id;

            -- Preserve locked historical contribution untouched
            IF v_old_contrib.id IS NULL
               OR NOT public.is_mfa_period_closed_or_locked(v_old_contrib.month, v_old_contrib.year) THEN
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
                ELSE
                    v_biz_date := COALESCE(
                        (v_pay.paid_date AT TIME ZONE 'Asia/Kolkata')::DATE,
                        v_pol.start_date,
                        (v_pol.created_at AT TIME ZONE 'Asia/Kolkata')::DATE,
                        (now() AT TIME ZONE 'Asia/Kolkata')::DATE
                    );
                    v_month := EXTRACT(MONTH FROM v_biz_date)::INTEGER;
                    v_year := EXTRACT(YEAR FROM v_biz_date)::INTEGER;
                    v_inst_num := 1;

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
                        END IF;
                    END IF;
                END IF;
            END IF;
        END IF;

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
-- 2. Update sync_monthly_mfa_cycle to Sync Fresh Business (#1 Only) + Stale Cleanup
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
                  AND COALESCE(pay.installment_number, 1) = 1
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
                        AND COALESCE(pay.installment_number, 1) = 1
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
-- 3. Re-sync Open Current Month Policies (Removes Renewal Inst #2+ from MFA Only)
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

REVOKE ALL ON FUNCTION public.sync_policy_mfa_contribution_ex(UUID, BOOLEAN) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.sync_monthly_mfa_cycle(INTEGER, INTEGER) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.sync_monthly_mfa_cycle(INTEGER, INTEGER) TO authenticated;

COMMIT;
