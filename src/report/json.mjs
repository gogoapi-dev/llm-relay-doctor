import { redactDeep } from '../security.mjs';

export function renderJsonReport(report, apiKey = '') {
  const safe = redactDeep(report, apiKey);
  return `${JSON.stringify(safe, null, 2)}\n`;
}
