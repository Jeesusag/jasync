-- Freeze all participating histories while checking the reservation invariant
-- and installing protection. A contradiction must be investigated, not fixed
-- or discarded automatically.
LOCK TABLE revisions, cancelled_operations, operation_dispositions, operations
    IN SHARE ROW EXCLUSIVE MODE;

DO $$
BEGIN
    IF EXISTS (
        (SELECT vault_id, operation_id, 'revision'::text AS disposition FROM revisions
         UNION ALL
         SELECT vault_id, operation_id, 'cancelled'::text FROM cancelled_operations)
        EXCEPT SELECT vault_id, operation_id, disposition FROM operation_dispositions
    ) OR EXISTS (
        SELECT vault_id, operation_id, disposition FROM operation_dispositions
        EXCEPT
        (SELECT vault_id, operation_id, 'revision'::text FROM revisions
         UNION ALL
         SELECT vault_id, operation_id, 'cancelled'::text FROM cancelled_operations)
    ) THEN
        RAISE EXCEPTION 'operation history and dispositions disagree' USING ERRCODE = '23514';
    END IF;
END;
$$;

-- During the experimental phase no history is pruned or rewritten. Explicit
-- future retention and repair must be implemented as a reviewed migration.
CREATE FUNCTION jasync_reject_history_mutation() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    RAISE EXCEPTION 'operation history is immutable' USING ERRCODE = '55000';
END;
$$;

CREATE TRIGGER jasync_immutable_revisions BEFORE UPDATE OR DELETE ON revisions
FOR EACH ROW EXECUTE FUNCTION jasync_reject_history_mutation();
CREATE TRIGGER jasync_no_truncate_revisions BEFORE TRUNCATE ON revisions
FOR EACH STATEMENT EXECUTE FUNCTION jasync_reject_history_mutation();

CREATE TRIGGER jasync_immutable_cancellations BEFORE UPDATE OR DELETE ON cancelled_operations
FOR EACH ROW EXECUTE FUNCTION jasync_reject_history_mutation();
CREATE TRIGGER jasync_no_truncate_cancellations BEFORE TRUNCATE ON cancelled_operations
FOR EACH STATEMENT EXECUTE FUNCTION jasync_reject_history_mutation();

CREATE TRIGGER jasync_immutable_dispositions BEFORE UPDATE OR DELETE ON operation_dispositions
FOR EACH ROW EXECUTE FUNCTION jasync_reject_history_mutation();
CREATE TRIGGER jasync_no_truncate_dispositions BEFORE TRUNCATE ON operation_dispositions
FOR EACH STATEMENT EXECUTE FUNCTION jasync_reject_history_mutation();

CREATE TRIGGER jasync_immutable_operations BEFORE UPDATE OR DELETE ON operations
FOR EACH ROW EXECUTE FUNCTION jasync_reject_history_mutation();
CREATE TRIGGER jasync_no_truncate_operations BEFORE TRUNCATE ON operations
FOR EACH STATEMENT EXECUTE FUNCTION jasync_reject_history_mutation();
