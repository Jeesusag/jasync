-- Existing redemptions remain unbound and can never be converted into a
-- retryable redemption. Installation excludes concurrent invitation writers.
LOCK TABLE pairing_codes IN SHARE ROW EXCLUSIVE MODE;

ALTER TABLE pairing_codes ADD COLUMN redeemed_device_id uuid;
ALTER TABLE pairing_codes ADD CONSTRAINT jasync_pairing_redeemed_device_fk
    FOREIGN KEY (vault_id, redeemed_device_id) REFERENCES devices(vault_id, id);
ALTER TABLE pairing_codes ADD CONSTRAINT jasync_pairing_redeemed_requires_consumption
    CHECK (redeemed_device_id IS NULL OR consumed_at IS NOT NULL);

CREATE FUNCTION jasync_guard_pairing_binding() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    IF OLD.consumed_at IS NOT NULL AND NEW.redeemed_device_id IS DISTINCT FROM OLD.redeemed_device_id THEN
        RAISE EXCEPTION 'pairing binding is immutable' USING ERRCODE = '55000';
    END IF;
    RETURN NEW;
END;
$$;

CREATE TRIGGER jasync_immutable_pairing_binding
BEFORE UPDATE ON pairing_codes
FOR EACH ROW EXECUTE FUNCTION jasync_guard_pairing_binding();
