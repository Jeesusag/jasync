-- Block concurrent writes while existing dispositions are inventoried. A
-- duplicate between the two histories aborts the migration without repair or
-- data deletion. Existing instances must be stopped for a coordinated update.
LOCK TABLE revisions, cancelled_operations IN SHARE ROW EXCLUSIVE MODE;

CREATE TABLE operation_dispositions (
    vault_id uuid NOT NULL REFERENCES vaults(id),
    operation_id uuid NOT NULL,
    disposition text NOT NULL CHECK (disposition IN ('revision', 'cancelled')),
    PRIMARY KEY (vault_id, operation_id)
);

INSERT INTO operation_dispositions(vault_id, operation_id, disposition)
SELECT vault_id, operation_id, 'revision' FROM revisions
UNION ALL
SELECT vault_id, operation_id, 'cancelled' FROM cancelled_operations;

-- The unique index arbitrates competing transactions even when a writer has
-- an older snapshot. Inserts roll back together with their source transaction.
CREATE FUNCTION jasync_reserve_revision_operation() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    PERFORM 1 FROM vaults WHERE id = NEW.vault_id FOR UPDATE;
    INSERT INTO operation_dispositions(vault_id, operation_id, disposition)
    VALUES (NEW.vault_id, NEW.operation_id, 'revision');
    RETURN NEW;
END;
$$;
CREATE TRIGGER jasync_reserve_revision_operation BEFORE INSERT ON revisions
FOR EACH ROW EXECUTE FUNCTION jasync_reserve_revision_operation();

CREATE FUNCTION jasync_reserve_cancelled_operation() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    PERFORM 1 FROM vaults WHERE id = NEW.vault_id FOR UPDATE;
    INSERT INTO operation_dispositions(vault_id, operation_id, disposition)
    VALUES (NEW.vault_id, NEW.operation_id, 'cancelled');
    RETURN NEW;
END;
$$;
CREATE TRIGGER jasync_reserve_cancelled_operation BEFORE INSERT ON cancelled_operations
FOR EACH ROW EXECUTE FUNCTION jasync_reserve_cancelled_operation();
