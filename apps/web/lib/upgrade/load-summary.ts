import { isValidBundleHash, summariseReport, verifyBundleForPage } from './report-model';
import { createFsReportSource } from './report-source';

/** The summary of a stored, intact bundle; null for anything else. */
export async function loadReportSummary(bundleHash: string) {
  if (!isValidBundleHash(bundleHash)) return null;
  try {
    const raw = await createFsReportSource().loadRawBundle(bundleHash);
    if (raw === null) return null;
    const check = verifyBundleForPage(bundleHash, raw);
    return check.status === 'ok' ? summariseReport(check.bundle!) : null;
  } catch {
    return null;
  }
}
