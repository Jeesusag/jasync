-- NULL means unknown, including all pre-existing and newly linked devices.
-- This inventory is informational; it does not enable folder revisions.
ALTER TABLE devices ADD COLUMN folder_v4_supported boolean;
