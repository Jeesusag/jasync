-- Preserve all existing invitations; install the guard while writers are
-- excluded so a consumed code cannot be made usable again.
LOCK TABLE pairing_codes IN SHARE ROW EXCLUSIVE MODE;

CREATE FUNCTION jasync_guard_pairing_consumption() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    IF OLD.consumed_at IS NOT NULL AND NEW.consumed_at IS DISTINCT FROM OLD.consumed_at THEN
        RAISE EXCEPTION 'pairing consumption is immutable' USING ERRCODE = '55000';
    END IF;
    RETURN NEW;
END;
$$;

CREATE TRIGGER jasync_immutable_pairing_consumption
BEFORE UPDATE ON pairing_codes
FOR EACH ROW EXECUTE FUNCTION jasync_guard_pairing_consumption();
