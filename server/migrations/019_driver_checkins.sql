-- "Are you driving?" check-ins the system sent to a driver by itself (see services/driverWatch.js).
-- The table is how it remembers, across restarts, who it already asked, so a driver is never asked again and again.
CREATE TABLE driver_checkins (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL REFERENCES companies (id) ON DELETE CASCADE,
  driver_id  uuid NOT NULL,
  truck_id   uuid,
  reason     text NOT NULL CHECK (reason IN ('stopped', 'no_signal')),
  minutes    integer NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (driver_id, company_id) REFERENCES drivers (id, company_id) ON DELETE CASCADE
);
CREATE INDEX driver_checkins_driver_idx ON driver_checkins (driver_id, created_at DESC);
