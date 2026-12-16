/** Only a completed original analysis counts towards video delivery targets.
 * Transcript edits use manual:* when the user asks to analyse again. */
export function analysisWorkKindSql(alias: "job" | "aj") {
  return `CASE
    WHEN ${alias}.idempotency_key LIKE 'material-import:%' THEN 'import'
    WHEN ${alias}.idempotency_key LIKE 'transcript:%' THEN 'transcript'
    WHEN ${alias}.idempotency_key LIKE 'reanalyze:%' OR ${alias}.idempotency_key LIKE 'manual:%' THEN 'reanalysis'
    ELSE 'analysis' END`;
}
