-- A correction request carries the change it asks for: new times for an entry, its removal, or a missing entry to add.
-- Requests made before this keep kind 'message' and their written message.

ALTER TABLE hours_correction_requests ADD COLUMN kind TEXT NOT NULL DEFAULT 'message' CHECK(kind IN ('message','change','remove','add'));
ALTER TABLE hours_correction_requests ADD COLUMN proposed_start_local TEXT CHECK(proposed_start_local IS NULL OR proposed_start_local GLOB '[0-2][0-9]:[0-5][0-9]');
ALTER TABLE hours_correction_requests ADD COLUMN proposed_end_local TEXT CHECK(proposed_end_local IS NULL OR proposed_end_local GLOB '[0-2][0-9]:[0-5][0-9]');
ALTER TABLE hours_correction_requests ADD COLUMN proposed_duration_minutes INTEGER CHECK(proposed_duration_minutes IS NULL OR proposed_duration_minutes BETWEEN 1 AND 1440);
ALTER TABLE hours_correction_requests ADD COLUMN member_note TEXT CHECK(member_note IS NULL OR length(member_note) BETWEEN 1 AND 4000);

-- What a request asks for never changes after it is sent, like the rest of the request.
DROP TRIGGER hours_correction_request_immutable;
CREATE TRIGGER hours_correction_request_immutable BEFORE UPDATE ON hours_correction_requests
WHEN OLD.status!='open' OR NEW.status!='resolved' OR NEW.revision!=1 OR NEW.resolved_at IS NULL
  OR NEW.installation_id IS NOT OLD.installation_id OR NEW.id IS NOT OLD.id OR NEW.channel IS NOT OLD.channel
  OR NEW.attribution IS NOT OLD.attribution OR NEW.requester_member_id IS NOT OLD.requester_member_id
  OR NEW.entry_id IS NOT OLD.entry_id OR NEW.claimed_service_date IS NOT OLD.claimed_service_date
  OR NEW.message IS NOT OLD.message OR NEW.key_hash IS NOT OLD.key_hash OR NEW.fingerprint IS NOT OLD.fingerprint
  OR NEW.created_at IS NOT OLD.created_at
  OR NEW.kind IS NOT OLD.kind OR NEW.proposed_start_local IS NOT OLD.proposed_start_local OR NEW.proposed_end_local IS NOT OLD.proposed_end_local
  OR NEW.proposed_duration_minutes IS NOT OLD.proposed_duration_minutes OR NEW.member_note IS NOT OLD.member_note
BEGIN SELECT RAISE(ABORT,'hours_correction_request_immutable'); END;
