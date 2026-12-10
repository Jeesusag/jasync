-- Preserve existing envelopes and history. New recovery envelopes must be
-- established before any revision. Serialize with vault revision writers.
LOCK TABLE vault_recovery_envelopes IN SHARE ROW EXCLUSIVE MODE;

CREATE FUNCTION jasync_guard_initial_recovery() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE current_cursor bigint;
BEGIN
    SELECT cursor INTO STRICT current_cursor FROM vaults WHERE id=NEW.vault_id FOR UPDATE;
    IF current_cursor <> 0 THEN
        RAISE EXCEPTION 'recovery initialization requires empty history' USING ERRCODE = '23514';
    END IF;
    RETURN NEW;
END;
$$;

CREATE TRIGGER jasync_initial_recovery_guard BEFORE INSERT ON vault_recovery_envelopes
FOR EACH ROW EXECUTE FUNCTION jasync_guard_initial_recovery();
CREATE TRIGGER jasync_immutable_recovery BEFORE UPDATE OR DELETE ON vault_recovery_envelopes
FOR EACH ROW EXECUTE FUNCTION jasync_reject_history_mutation();
CREATE TRIGGER jasync_no_truncate_recovery BEFORE TRUNCATE ON vault_recovery_envelopes
FOR EACH STATEMENT EXECUTE FUNCTION jasync_reject_history_mutation();
