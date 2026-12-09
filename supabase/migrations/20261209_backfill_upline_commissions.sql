-- ============================================================================
-- APEX PERFORMANCE PORTAL — BACKFILL MISSING UPLINE COMMISSIONS
-- Target Environment: Supabase Project (qiqjclgmetycxfjeozvm)
-- Date: 2026-12-09 (IST)
-- Prerequisite: 20261208_jj_commission_rates.sql
-- Execution Policy: MANUAL REVIEW & EXECUTION VIA SUPABASE SQL EDITOR ONLY.
--
-- Why: before 20261208_jj_commission_rates.sql, commission_master stored each
-- rank's OWN share while the engine treated rates as running totals, so every
-- senior above the seller was calculated as ₹0 and only the seller was paid.
--
-- What this does, for every completed (non-reversed) payment:
--   - Re-walks the CURRENT sponsor chain above the policy's agent with the new
--     JJ product rates (same rules as record_payment_and_commission).
--   - INSERTS a commission_ledger row only for agents who have NO row yet for
--     that payment. Existing rows (incl. the seller's) are never changed.
--   - New rows are 'unpaid', dated to the payment's IST month/year; the next
--     generate_monthly_payouts run picks them up (late entries carry forward).
--   - Never touches payouts or rows already allocated/paid.
-- Safe to re-run: agents already holding a row for a payment are skipped.
--
-- HOW TO RUN
--   Step 1 (preview): run the file as-is (apply => FALSE on the last lines).
--                     Nothing is saved; it lists every row that would be added,
--                     with a TOTAL line at the top.
--   Step 2 (apply):   change FALSE to TRUE on the last lines and run again.
-- ============================================================================

CREATE OR REPLACE FUNCTION pg_temp.apex_backfill_upline_commissions(p_apply BOOLEAN)
RETURNS TABLE (
    policy_number TEXT,
    installment_number INT,
    agent_name TEXT,
    agent_code TEXT,
    receiving_rank INT,
    percentage NUMERIC,
    amount NUMERIC,
    pay_month INT,
    pay_year INT
)
LANGUAGE plpgsql
AS $fn$
DECLARE
    pay RECORD;
    pol RECORD;
    v_agent RECORD;
    v_agent_id UUID;
    v_visited UUID[];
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
    v_hi_rank INT;
    v_hi_rate NUMERIC;
    v_eff NUMERIC;
    v_gap INT[];
    v_paid_ist TIMESTAMP;
    v_seller_rank INT;
    v_rank_codes CONSTANT VARCHAR(10)[] := ARRAY[
        'AO','AM','ADM','DM','SDM','CM','AGM','GM','ZM',
        'ED','SED','MD','CMD','AVP','VP','SVP','EVP','MGD'
    ];
BEGIN
    FOR pay IN
        SELECT p.* FROM public.payments p
        WHERE LOWER(COALESCE(p.status::TEXT, '')) = 'completed'
        ORDER BY p.paid_date, p.installment_number
    LOOP
        SELECT * INTO pol FROM public.policies WHERE id = pay.policy_id;
        CONTINUE WHEN pol.id IS NULL;

        v_is_rd := (UPPER(COALESCE(pol.plan_type::TEXT, '')) = 'RD') OR (UPPER(COALESCE(pol.plan_code, '')) LIKE 'RD%');
        v_is_pension := (UPPER(COALESCE(pol.plan_type::TEXT, '')) = 'PENS') OR (UPPER(COALESCE(pol.plan_code, '')) LIKE 'PENS%');
        -- Same eligibility as the engine: every RD installment, or the single FD/PENS deposit
        CONTINUE WHEN NOT (v_is_rd OR COALESCE(pay.installment_number, 1) = 1);

        v_term := COALESCE(pol.policy_year, 1);
        CONTINUE WHEN v_term < 1 OR v_term > 5;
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
        v_visited := ARRAY[]::UUID[];
        v_hi_rank := 0;
        v_hi_rate := 0;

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
                      IF p_apply THEN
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
                                || ') [Backfill 2026-12-09]',
                            v_gap,
                            EXTRACT(MONTH FROM v_paid_ist)::INT, EXTRACT(YEAR FROM v_paid_ist)::INT, 'unpaid'
                        );
                      END IF;

                        policy_number := pol.policy_number;
                        installment_number := pay.installment_number;
                        agent_name := v_agent.name;
                        agent_code := v_agent.sponsor_code;
                        receiving_rank := v_rank;
                        percentage := ROUND(v_eff * 100.0, 4);
                        amount := ROUND(pay.amount * v_eff, 2);
                        pay_month := EXTRACT(MONTH FROM v_paid_ist)::INT;
                        pay_year := EXTRACT(YEAR FROM v_paid_ist)::INT;
                        RETURN NEXT;
                    END IF;

                    v_hi_rate := v_rate;
                END IF;
                v_hi_rank := v_rank;
            END IF;

            v_agent_id := v_agent.sponsor_id;
        END LOOP;
    END LOOP;
END;
$fn$;

-- ----------------------------------------------------------------------------
-- Run: FALSE = preview only (nothing saved)   |   TRUE = add the rows
-- ----------------------------------------------------------------------------
WITH r AS (
    SELECT * FROM pg_temp.apex_backfill_upline_commissions(FALSE)
)
SELECT '== TOTAL ==' AS policy_number, NULL::INT AS installment_number,
       COUNT(*) || ' rows / ' || COUNT(DISTINCT r.agent_code) || ' agents' AS agent_name,
       NULL AS agent_code, NULL::INT AS receiving_rank, NULL::NUMERIC AS percentage,
       COALESCE(SUM(r.amount), 0) AS amount, NULL::INT AS pay_month, NULL::INT AS pay_year, 0 AS sort_key
FROM r
UNION ALL
SELECT r.policy_number, r.installment_number, r.agent_name, r.agent_code, r.receiving_rank,
       r.percentage, r.amount, r.pay_month, r.pay_year, 1
FROM r
ORDER BY sort_key, policy_number, installment_number, receiving_rank;
