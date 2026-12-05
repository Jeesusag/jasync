-- Cancellation is durable: a delayed first submission may never resurrect it.
CREATE TABLE cancelled_operations (
    vault_id uuid NOT NULL,
    operation_id uuid NOT NULL,
    device_id uuid NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (vault_id, operation_id),
    FOREIGN KEY (vault_id, device_id) REFERENCES devices(vault_id, id)
);
