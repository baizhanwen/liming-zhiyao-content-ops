export function moduleHasMissingResult(status: string, findingCount: number) {
  return (status === "completed" || status === "failed" || status === "not_acquired") && findingCount === 0;
}
