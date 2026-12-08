-- Existing receipts remain NULL: they never declared folder support as part
-- of their original redemption. Only the new protocol may bind true.
LOCK TABLE pairing_codes IN SHARE ROW EXCLUSIVE MODE;
ALTER TABLE pairing_codes ADD COLUMN redeemed_folder_v4 boolean;
ALTER TABLE pairing_codes ADD CONSTRAINT jasync_pairing_folder_support_valid
    CHECK (redeemed_folder_v4 IS NULL OR
        (redeemed_folder_v4 AND consumed_at IS NOT NULL AND redeemed_device_id IS NOT NULL));

CREATE FUNCTION jasync_guard_pairing_folder_support() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    IF OLD.consumed_at IS NOT NULL AND NEW.redeemed_folder_v4 IS DISTINCT FROM OLD.redeemed_folder_v4 THEN
        RAISE EXCEPTION 'pairing capability binding is immutable' USING ERRCODE = '55000';
    END IF;
    RETURN NEW;
END;
$$;

CREATE TRIGGER jasync_immutable_pairing_folder_support
BEFORE UPDATE ON pairing_codes
FOR EACH ROW EXECUTE FUNCTION jasync_guard_pairing_folder_support();
