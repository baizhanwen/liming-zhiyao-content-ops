CREATE TABLE subtitle_inspections (
  id TEXT PRIMARY KEY NOT NULL,
  organization_id TEXT NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  video_id TEXT NOT NULL REFERENCES videos(id) ON DELETE CASCADE,
  media_asset_id TEXT NOT NULL REFERENCES media_assets(id) ON DELETE CASCADE,
  start_ms INTEGER NOT NULL,
  end_ms INTEGER NOT NULL CHECK (start_ms >= 0 AND end_ms > start_ms AND end_ms - start_ms <= 30000),
  status TEXT NOT NULL CHECK (status IN ('queued', 'running', 'completed', 'failed')),
  lease_token TEXT,
  lease_expires_at TEXT,
  attempts INTEGER NOT NULL DEFAULT 0,
  result_json TEXT,
  error_code TEXT,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL
);
CREATE UNIQUE INDEX idx_subtitle_inspections_window
  ON subtitle_inspections(organization_id, project_id, video_id, media_asset_id, start_ms, end_ms);
CREATE INDEX idx_subtitle_inspections_queue ON subtitle_inspections(status, created_at);
CREATE INDEX idx_subtitle_inspections_expiry ON subtitle_inspections(project_id, expires_at);
