-- 0015: organisation branding (Phase 3, lane S3). Shown on the public verify and holder pages and in
-- certificate e-mails. cm_app already holds SELECT, UPDATE on tenants (0001), which covers new columns.

ALTER TABLE tenants
  -- File name under STORAGE_DIR/logos/, made by the server (never from the upload): a re-encoded PNG.
  ADD COLUMN logo_key    text CHECK (logo_key ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.png$'),
  -- #rrggbb, lower case. The server refuses a colour on which no text colour reaches 4.5:1.
  ADD COLUMN brand_color text CHECK (brand_color ~ '^#[0-9a-f]{6}$');
