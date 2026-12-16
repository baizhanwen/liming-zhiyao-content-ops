import { env } from "cloudflare:workers";

type BuildEnv = typeof env & {
  BUILD_ID?: string;
  SERVER_DATABASE_STATUS?: () => { count: number; version: string };
  SERVER_MEDIA_STATUS?: () => string;
  ANALYSIS_CONTRACT_VERSION?: string;
  LOCAL_RUNTIME_SOURCE_ID?: string;
};

const runtime = env as BuildEnv;

export const buildInfo = {
  buildId: runtime.BUILD_ID?.trim() || "unknown",
  analysisContractVersion: runtime.ANALYSIS_CONTRACT_VERSION?.trim() || "analysis.v12",
  localRuntimeSourceId: runtime.LOCAL_RUNTIME_SOURCE_ID?.trim() || null,
} as const;

export const serverDatabaseStatus = runtime.SERVER_DATABASE_STATUS;
export const serverMediaStatus = runtime.SERVER_MEDIA_STATUS;
