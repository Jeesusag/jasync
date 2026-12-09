-- Historical content revisions remain unchanged; only new inserts are fenced.
-- Older writers holding a table lock finish before this migration commits.
LOCK TABLE revisions IN SHARE ROW EXCLUSIVE MODE;

CREATE FUNCTION jasync_guard_v2_content_cursor() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE current_cursor bigint;
BEGIN
    IF NEW.protocol_version = 2 AND NEW.base_cursor <> 0 AND NEW.payload_format IN (1, 2) THEN
        SELECT cursor INTO STRICT current_cursor FROM vaults WHERE id=NEW.vault_id FOR UPDATE;
        IF NEW.expected_vault_cursor IS NULL OR NEW.expected_vault_cursor <> current_cursor OR NEW.cursor - 1 <> current_cursor THEN
            RAISE EXCEPTION 'vault cursor precondition failed' USING ERRCODE = '23514';
        END IF;
    END IF;
    RETURN NEW;
END;
$$;

CREATE TRIGGER jasync_v2_content_cursor_guard
BEFORE INSERT ON revisions FOR EACH ROW EXECUTE FUNCTION jasync_guard_v2_content_cursor();
