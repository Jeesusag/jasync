-- Experimental schema. No automatic pruning; encrypted revisions are immutable.
CREATE TABLE IF NOT EXISTS vaults (
    id uuid PRIMARY KEY,
    cursor bigint NOT NULL DEFAULT 0 CHECK (cursor >= 0)
);
CREATE TABLE IF NOT EXISTS devices (
    id uuid PRIMARY KEY,
    vault_id uuid NOT NULL REFERENCES vaults(id),
    token_hash bytea NOT NULL UNIQUE CHECK (octet_length(token_hash) = 32),
    revoked_at timestamptz,
    UNIQUE (vault_id, id)
);
CREATE TABLE IF NOT EXISTS pairing_codes (
    code_hash bytea PRIMARY KEY CHECK (octet_length(code_hash) = 32),
    vault_id uuid NOT NULL REFERENCES vaults(id),
    issued_by uuid NOT NULL,
    expires_at timestamptz NOT NULL,
    consumed_at timestamptz,
    FOREIGN KEY (vault_id, issued_by) REFERENCES devices(vault_id, id)
);
CREATE TABLE IF NOT EXISTS revisions (
    vault_id uuid NOT NULL REFERENCES vaults(id),
    cursor bigint NOT NULL CHECK (cursor > 0),
    file_id uuid NOT NULL,
    base_cursor bigint NOT NULL CHECK (base_cursor >= 0),
    device_id uuid NOT NULL,
    operation_id uuid NOT NULL,
    kind text NOT NULL CHECK (kind IN ('put', 'delete')),
    protocol_version integer NOT NULL CHECK (protocol_version = 1),
    nonce bytea NOT NULL CHECK (octet_length(nonce) = 12),
    ciphertext bytea NOT NULL CHECK (octet_length(ciphertext) >= 16),
    created_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (vault_id, cursor),
    UNIQUE (vault_id, operation_id),
    FOREIGN KEY (vault_id, device_id) REFERENCES devices(vault_id, id)
);
CREATE INDEX IF NOT EXISTS revisions_file_history ON revisions(vault_id, file_id, cursor DESC);
CREATE TABLE IF NOT EXISTS files (
    vault_id uuid NOT NULL REFERENCES vaults(id),
    id uuid NOT NULL,
    current_cursor bigint NOT NULL,
    PRIMARY KEY (vault_id, id),
    FOREIGN KEY (vault_id, current_cursor) REFERENCES revisions(vault_id, cursor)
);
CREATE TABLE IF NOT EXISTS operations (
    vault_id uuid NOT NULL,
    id uuid NOT NULL,
    request_hash bytea NOT NULL CHECK (octet_length(request_hash) = 32),
    result_cursor bigint NOT NULL,
    PRIMARY KEY (vault_id, id),
    FOREIGN KEY (vault_id, result_cursor) REFERENCES revisions(vault_id, cursor)
);
