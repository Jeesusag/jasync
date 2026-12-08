-- Preserve historical ciphertext and its version-1 interpretation. New
-- version-2 metadata is nullable only for version 1; application support is
-- introduced separately and must validate and authenticate this metadata.
LOCK TABLE revisions IN SHARE ROW EXCLUSIVE MODE;
ALTER TABLE revisions ADD COLUMN payload_format smallint;
ALTER TABLE revisions DROP CONSTRAINT revisions_protocol_version_check;
ALTER TABLE revisions ADD CONSTRAINT jasync_revision_format_valid
    CHECK ((protocol_version = 1 AND payload_format IS NULL) OR
           (protocol_version = 2 AND payload_format IS NOT NULL AND payload_format BETWEEN 1 AND 4));
