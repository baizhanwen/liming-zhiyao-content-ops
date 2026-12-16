-- Keep the frequent capacity and worker ownership checks off the job history.
CREATE INDEX analysis_jobs_live_lease_idx
  ON analysis_jobs(lease_expires_at, lease_owner, video_id)
  WHERE lease_owner IS NOT NULL;
