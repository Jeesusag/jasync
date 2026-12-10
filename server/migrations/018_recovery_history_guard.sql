-- Retain the previous function for historical schema compatibility. Replace
-- only the trigger binding after excluding concurrent recovery inserts.
LOCK TABLE vault_recovery_envelopes IN SHARE ROW EXCLUSIVE MODE;

CREATE FUNCTION jasync_guard_initial_recovery_with_history() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE current_cursor bigint; has_revisions boolean;
BEGIN
    SELECT cursor INTO STRICT current_cursor FROM vaults WHERE id=NEW.vault_id FOR UPDATE;
    SELECT EXISTS(SELECT 1 FROM revisions WHERE vault_id=NEW.vault_id) INTO has_revisions;
    IF current_cursor <> 0 OR has_revisions THEN
        RAISE EXCEPTION 'recovery initialization requires empty history' USING ERRCODE = '23514';
    END IF;
    RETURN NEW;
END;
$$;

DROP TRIGGER jasync_initial_recovery_guard ON vault_recovery_envelopes;
CREATE TRIGGER jasync_initial_recovery_guard BEFORE INSERT ON vault_recovery_envelopes
FOR EACH ROW EXECUTE FUNCTION jasync_guard_initial_recovery_with_history();
