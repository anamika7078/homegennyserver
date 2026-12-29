-- LOCAL TEST COPY ONLY (5433). Removes what `KEEP=1 node scratch/_live_test_care_routines.js` leaves (Cr* homes, ZR-* staff,
-- routines named "... <6 digits>"). Never run it against the server.
BEGIN;
CREATE TEMP TABLE k_staff AS SELECT id, user_id FROM staff_applicants WHERE staff_code LIKE 'ZR-%';
CREATE TEMP TABLE k_cust AS SELECT id, user_id FROM finance_customers WHERE customer_name ~ '^Cr[A-G] Household [0-9]+$';
CREATE TEMP TABLE k_pl AS SELECT id FROM placements WHERE staff_id IN (SELECT id FROM k_staff) OR client_id IN (SELECT id FROM k_cust);
DELETE FROM care_item_remarks WHERE client_id IN (SELECT id FROM k_cust);
DELETE FROM care_handovers WHERE client_id IN (SELECT id FROM k_cust);
DELETE FROM food_profiles WHERE client_id IN (SELECT id FROM k_cust);
DELETE FROM shift_logs WHERE placement_id IN (SELECT id FROM k_pl);
DELETE FROM escalation_logs WHERE metadata->>'placement_id' IN (SELECT id::text FROM k_pl);
DELETE FROM placements WHERE id IN (SELECT id FROM k_pl);
DELETE FROM notifications WHERE user_id IN (SELECT user_id FROM k_staff UNION SELECT user_id FROM k_cust);
UPDATE staff_applicants SET user_id = NULL, deleted_at = NOW() WHERE id IN (SELECT id FROM k_staff);
DELETE FROM user_sessions WHERE user_id IN (SELECT user_id FROM k_staff UNION SELECT user_id FROM k_cust);
DELETE FROM staff_location_pings WHERE staff_id IN (SELECT id FROM k_staff);
DELETE FROM finance_customers WHERE id IN (SELECT id FROM k_cust);
DELETE FROM users WHERE id IN (SELECT user_id FROM k_staff UNION SELECT user_id FROM k_cust);
ALTER TABLE care_routine_versions DISABLE TRIGGER care_append_only_care_routine_versions;
DELETE FROM care_routine_versions WHERE routine_id IN (SELECT id FROM care_routines WHERE name ~ ' [0-9]{6}$');
ALTER TABLE care_routine_versions ENABLE TRIGGER care_append_only_care_routine_versions;
DELETE FROM care_routines WHERE name ~ ' [0-9]{6}$';
SELECT (SELECT count(*) FROM k_pl) placements, (SELECT count(*) FROM k_cust) homes, (SELECT count(*) FROM care_routines) routines_left;
COMMIT;
