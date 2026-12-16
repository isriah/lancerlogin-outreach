-- Discord check-in and check-out for today's Event, off until an Admin turns it on.

CREATE TABLE hours_check_in_settings (
  installation_id TEXT PRIMARY KEY REFERENCES installations(id) ON DELETE CASCADE,
  enabled INTEGER NOT NULL DEFAULT 0 CHECK(enabled IN (0,1)),
  post_events INTEGER NOT NULL DEFAULT 0 CHECK(post_events IN (0,1)),
  channel_id TEXT CHECK(channel_id IS NULL OR length(channel_id) BETWEEN 10 AND 24),
  channel_name TEXT CHECK(channel_name IS NULL OR length(channel_name) BETWEEN 1 AND 100),
  revision INTEGER NOT NULL DEFAULT 0 CHECK(revision>=0),
  updated_at TEXT NOT NULL,
  CHECK(post_events=0 OR channel_id IS NOT NULL)
);

-- Only check-ins still waiting for an end time. Recording the hours, or discarding, deletes the row.
CREATE TABLE hours_check_ins (
  installation_id TEXT NOT NULL REFERENCES installations(id) ON DELETE CASCADE,
  id TEXT NOT NULL CHECK(length(id) BETWEEN 1 AND 40),
  member_id TEXT NOT NULL REFERENCES members(id) ON DELETE CASCADE,
  activity_id TEXT NOT NULL,
  service_date TEXT NOT NULL CHECK(length(service_date)=10),
  checked_in_ms INTEGER NOT NULL CHECK(checked_in_ms>0),
  created_at TEXT NOT NULL,
  PRIMARY KEY(installation_id,id),
  FOREIGN KEY(installation_id,activity_id) REFERENCES hours_activities(installation_id,id) ON DELETE CASCADE
);
-- A member is checked in to one Event at a time; a forgotten one from another day does not block today's.
CREATE UNIQUE INDEX hours_check_ins_one_per_day ON hours_check_ins(installation_id,member_id,service_date);
CREATE INDEX hours_check_ins_activity ON hours_check_ins(installation_id,activity_id);

-- The channel message for each Event's day. No foreign key: it is delivery history that a restore leaves out.
CREATE TABLE hours_check_in_posts (
  installation_id TEXT NOT NULL REFERENCES installations(id) ON DELETE CASCADE,
  activity_id TEXT NOT NULL,
  service_date TEXT NOT NULL,
  channel_id TEXT NOT NULL,
  message_id TEXT,
  attempts INTEGER NOT NULL DEFAULT 1 CHECK(attempts>=1),
  next_attempt_ms INTEGER NOT NULL,
  last_error TEXT CHECK(last_error IS NULL OR length(last_error)<=300),
  created_at TEXT NOT NULL,
  PRIMARY KEY(installation_id,activity_id,service_date)
);
