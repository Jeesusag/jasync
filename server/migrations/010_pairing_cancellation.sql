-- Preserve existing consumption and binding records while installing a
-- durable, immutable receipt for cancellation retries.
LOCK TABLE pairing_codes IN SHARE ROW EXCLUSIVE MODE;

ALTER TABLE pairing_codes ADD COLUMN cancellation_hash bytea;
ALTER TABLE pairing_codes ADD CONSTRAINT jasync_pairing_cancellation_valid
    CHECK (cancellation_hash IS NULL OR
        (consumed_at IS NOT NULL AND redeemed_device_id IS NULL AND octet_length(cancellation_hash) = 32));

CREATE FUNCTION jasync_guard_pairing_cancellation() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    IF OLD.consumed_at IS NOT NULL AND NEW.cancellation_hash IS DISTINCT FROM OLD.cancellation_hash THEN
        RAISE EXCEPTION 'pairing cancellation is immutable' USING ERRCODE = '55000';
    END IF;
    RETURN NEW;
END;
$$;

CREATE TRIGGER jasync_immutable_pairing_cancellation
BEFORE UPDATE ON pairing_codes
FOR EACH ROW EXECUTE FUNCTION jasync_guard_pairing_cancellation();
