export { createDoctorApp, doctorSettingsProblems, type DoctorApp, type DoctorAppOverrides } from './app.ts';
export { classifyAudience, classifyError, extractDiagnostics, fingerprintError, normalizeErrorText, OPERATOR_CATEGORIES, type ExportedArtifact, type ExportedSession, type ExportedTranscriptEntry } from './classify.ts';
export { openDoctorDb, type DoctorDb, type IncidentFilter } from './db.ts';
export { manifest } from './manifest.ts';
export { runProbes, type ProbeInput } from './probes.ts';
export { DOCTOR_REPORT_KIND, DOCTOR_REPORT_PATH, doctorReportKind } from './report.ts';
export { createScanner, type DoctorScanner, type ScanHints } from './scanner.ts';
export { DOCTOR_TOOL_INFOS, doctorMcpTools, doctorSessionExtensions, type DoctorToolDeps } from './tools.ts';
export type {
  DiagnosticCategory,
  DiagnosticEvent,
  DiagnosticSeverity,
  DoctorIncident,
  DoctorOccurrence,
  DoctorProbeResult,
  DoctorReport,
  DoctorSettings,
  IncidentAudience,
  IncidentStatus,
  ProbeStatus,
  SessionScanInput,
} from './types.ts';
