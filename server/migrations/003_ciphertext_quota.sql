-- Account for encrypted revision bytes, including history. No revision is removed.
ALTER TABLE vaults ADD COLUMN stored_ciphertext_bytes bigint NOT NULL DEFAULT 0 CHECK (stored_ciphertext_bytes >= 0);
UPDATE vaults AS v
SET stored_ciphertext_bytes = COALESCE((
    SELECT sum(octet_length(r.ciphertext))::bigint
    FROM revisions AS r WHERE r.vault_id = v.id
), 0);

-- Count inserts even if an older API binary is briefly still connected during
-- an upgrade. Quota enforcement itself still requires the newer API binary.
CREATE FUNCTION jasync_account_ciphertext() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    UPDATE vaults
    SET stored_ciphertext_bytes = stored_ciphertext_bytes + octet_length(NEW.ciphertext)
    WHERE id = NEW.vault_id;
    RETURN NEW;
END;
$$;
CREATE TRIGGER jasync_count_revision_bytes AFTER INSERT ON revisions
FOR EACH ROW EXECUTE FUNCTION jasync_account_ciphertext();
