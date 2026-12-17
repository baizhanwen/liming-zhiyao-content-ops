import { metricUtcSql } from "./metric-time";

// The first successful publication inserts a snapshot. Corrections update
// that row in place and preserve its creator. Older imports may lack one.
export const publicationCreditSql = `
  SELECT p.id, p.organization_id, p.project_id,
         COALESCE(snapshot.created_by, p.updated_by) AS publisher,
         ${metricUtcSql("COALESCE(p.published_at, snapshot.created_at, p.updated_at)")} AS credited_at
  FROM publication_records p
  LEFT JOIN published_copy_records snapshot ON snapshot.publication_id = p.id
    AND snapshot.organization_id = p.organization_id AND snapshot.project_id = p.project_id
    AND snapshot.source_type = 'publication'
  WHERE p.status = 'published'`;
