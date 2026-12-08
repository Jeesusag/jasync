-- The fence is disabled for every existing vault. Enabling it is a separate,
-- operator-controlled future step; current clients do not support format 4.
LOCK TABLE vaults, devices IN SHARE ROW EXCLUSIVE MODE;
ALTER TABLE vaults ADD COLUMN folder_v4_enabled boolean NOT NULL DEFAULT false;

CREATE FUNCTION jasync_guard_folder_activation() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    IF TG_OP = 'INSERT' THEN
        IF NEW.folder_v4_enabled THEN
            RAISE EXCEPTION 'new vaults must start with folder support disabled' USING ERRCODE = '55000';
        END IF;
        RETURN NEW;
    END IF;
    IF OLD.folder_v4_enabled AND NOT NEW.folder_v4_enabled THEN
        RAISE EXCEPTION 'folder capability activation is irreversible' USING ERRCODE = '55000';
    END IF;
    IF NOT OLD.folder_v4_enabled AND NEW.folder_v4_enabled THEN
        IF current_setting('transaction_isolation') <> 'read committed' THEN
            RAISE EXCEPTION 'folder activation requires read committed' USING ERRCODE = '55000';
        END IF;
        IF NOT EXISTS (SELECT 1 FROM devices WHERE vault_id=OLD.id AND revoked_at IS NULL)
           OR EXISTS (SELECT 1 FROM devices WHERE vault_id=OLD.id AND revoked_at IS NULL AND folder_v4_supported IS DISTINCT FROM true) THEN
            RAISE EXCEPTION 'active devices must declare folder support' USING ERRCODE = '55000';
        END IF;
    END IF;
    RETURN NEW;
END;
$$;

CREATE TRIGGER jasync_folder_activation_guard
BEFORE INSERT OR UPDATE ON vaults FOR EACH ROW EXECUTE FUNCTION jasync_guard_folder_activation();

CREATE FUNCTION jasync_guard_folder_device() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE enabled boolean;
BEGIN
    IF current_setting('transaction_isolation') <> 'read committed' THEN
        RAISE EXCEPTION 'device capability changes require read committed' USING ERRCODE = '55000';
    END IF;
    SELECT folder_v4_enabled INTO STRICT enabled FROM vaults WHERE id=NEW.vault_id FOR UPDATE;
    IF enabled AND NEW.revoked_at IS NULL AND NEW.folder_v4_supported IS DISTINCT FROM true THEN
        RAISE EXCEPTION 'active device lacks folder support' USING ERRCODE = '55000';
    END IF;
    RETURN NEW;
END;
$$;

CREATE TRIGGER jasync_folder_device_guard
BEFORE INSERT OR UPDATE ON devices FOR EACH ROW EXECUTE FUNCTION jasync_guard_folder_device();
