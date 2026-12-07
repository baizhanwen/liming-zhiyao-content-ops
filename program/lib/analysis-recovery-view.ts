import type { AnalysisReportView } from "./analysis-report-view";
import { moduleHasMissingResult } from "./analysis-report-availability";
import type { UnifiedModuleKey } from "./unified-report";

export type ModuleRecoveryFeedback = {
  module: UnifiedModuleKey | "canonical";
  tone: "pending" | "success" | "error";
  message: string;
};

/** Show recovery only for missing sections of the validated report. */
export function missingReportSections(view: AnalysisReportView | null) {
  if (!view || view.invalid || view.legacy) return [];
  return view.sections.filter(section => moduleHasMissingResult(section.status, section.findings.length));
}

export function reportRecoverySummary(view: AnalysisReportView | null) {
  const missing = missingReportSections(view);
  if (!missing.length) return null;
  const reasons = missing.map(section => `${section.name}（${section.reason || "缺少分析所需的材料"}）`);
  return `待补分析：${reasons.join("、")}。`;
}
