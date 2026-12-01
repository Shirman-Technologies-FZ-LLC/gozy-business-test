-- ============================================================
-- GOZY — T2: "any ride, any day" switch per account   (AK, 2 Nov 2026)
-- File: packages/db/sql/commute/13_any_day_rides.sql
--
-- Commute Flex: Mon–Fri are for the commute, no ride before the package starts.
-- An account with any_day_rides = true skips BOTH rules: any on-demand ride or
-- schedule on any day — booked, sent to the driver app and charged as usual.
-- Default false for everyone. Safe to run twice.
-- ============================================================

alter table subscribers add column if not exists any_day_rides boolean not null default false;

-- ── How to use (run one line at a time) ─────────────────────
-- ON  by gozy ID:     update subscribers set any_day_rides = true  where member_ref = 'DR00001-1';
-- ON  by phone:       update subscribers set any_day_rides = true  where phone = '6580333615';
-- OFF:                update subscribers set any_day_rides = false where member_ref = 'DR00001-1';
-- Who has it on:      select member_ref, name, phone from subscribers where any_day_rides;
