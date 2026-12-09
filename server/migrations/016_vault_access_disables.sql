-- Administrative offboarding receipts are durable and never rewritten. They
-- contain no credentials or plaintext vault data and are not used by the API.
CREATE TABLE vault_access_disables (
    operation_id uuid PRIMARY KEY,
    vault_id uuid NOT NULL REFERENCES vaults(id),
    created_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE TRIGGER jasync_immutable_vault_access_disables
BEFORE UPDATE OR DELETE ON vault_access_disables
FOR EACH ROW EXECUTE FUNCTION jasync_reject_history_mutation();
CREATE TRIGGER jasync_no_truncate_vault_access_disables
BEFORE TRUNCATE ON vault_access_disables
FOR EACH STATEMENT EXECUTE FUNCTION jasync_reject_history_mutation();
