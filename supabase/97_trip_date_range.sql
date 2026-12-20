-- A TRIP'S DATES FALL BETWEEN 2000 AND 2100.
--
-- 96 only checked that the last day is not before the first. A date picker
-- takes a mistyped year as readily as a real one (0202-06-03 for 2026-06-03),
-- and the trip report counts every day of a trip that has happened, so a trip
-- reaching back centuries made every redraw count hundreds of thousands of
-- days. The app refuses such a date at save (TRIP_DATE_MIN / TRIP_DATE_MAX in
-- app/trips.js); this holds it for any other way a row arrives, a restore
-- included.
--
-- No row broke it when it was added.

alter table public.trips
  add constraint trips_dates_in_range
  check (
    start_date between date '2000-01-01' and date '2100-12-31'
    and (end_date is null or end_date <= date '2100-12-31')
  );
