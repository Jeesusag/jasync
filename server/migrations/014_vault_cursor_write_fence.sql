-- Historical revisions cannot attest a condition that was not recorded.
-- The trigger applies only to future inserts and preserves existing rows.
-- The shared migration lock and table lock serialize with compliant writers.
LOCK TABLE revisions IN SHARE ROW EXCLUSIVE MODE;
ALTER TABLE revisions ADD COLUMN expected_vault_cursor bigint;
CREATE FUNCTION jasync_guard_revision_cursor() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE current_cursor bigint; folder_enabled boolean;
BEGIN
    SELECT cursor,folder_v4_enabled INTO STRICT current_cursor,folder_enabled FROM vaults WHERE id=NEW.vault_id FOR UPDATE;
    IF folder_enabled AND NEW.protocol_version <> 2 THEN
        RAISE EXCEPTION 'legacy revision blocked after folder activation' USING ERRCODE = '23514';
    END IF;
    IF NEW.protocol_version = 2 AND
       (NEW.base_cursor = 0 OR NEW.payload_format IN (3, 4)) THEN
        IF NEW.expected_vault_cursor IS NULL OR NEW.expected_vault_cursor <> current_cursor OR NEW.cursor - 1 <> current_cursor THEN
            RAISE EXCEPTION 'vault cursor precondition failed' USING ERRCODE = '23514';
        END IF;
    END IF;
    RETURN NEW;
END;
$$;

CREATE TRIGGER jasync_revision_cursor_guard
BEFORE INSERT ON revisions FOR EACH ROW EXECUTE FUNCTION jasync_guard_revision_cursor();
