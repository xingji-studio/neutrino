// Plan/UI fixtures supply an explicit abstract completion. Actual filesystem,
// proof freshness, denial and provider accounting are tested in test-standard-quality.
export function isStandardFixtureReview(messages) {
  return messages[0]?.content?.includes("independent completion reviewer for Standard");
}
export function standardReviewPayload(body) {
  if (typeof body === "string") return JSON.parse(body);
  const records = body.filter(message => message.role === "user").map(message => JSON.parse(message.content));
  const phase = records.findIndex(record => record.review_phase);
  if (phase === -1) throw new Error("Completion review fixture did not receive a phase assignment");
  const candidate = Object.assign({}, ...records.slice(0, phase + 1));
  for (const batch of records.slice(phase + 1)) {
    if (batch.inspections) candidate.inspections.push(...batch.inspections);
    if (batch.previously_read_versions) candidate.previously_read_versions = batch.previously_read_versions;
    if (batch.review_recovery) candidate.review_recovery = batch.review_recovery;
  }
  return candidate;
}
export function standardFixtureFinish(messages, tools, report) {
  if (!tools?.some(t => t.function.name === "finish_standard_task")) return;
  const step = messages.findLast(m => m.role === "user" && /^Neutrino runtime notice[^\n]*\nYou are executing step \d+ of \d+/.test(m.content ?? ""));
  const index = step?.content.match(/You are executing step (\d+) of (\d+)/);
  if (index && index[1] !== index[2]) return;
  const system = messages[0]?.content ?? "";
  if (!system.includes("Completion checkpoint initially required: true") &&
      !messages.some(m => m.role === "user" && m.content?.includes("Completion is not recorded"))) return;
  const line = system.split("\n").find(s => s.startsWith("Acceptance inventory ("));
  if (!line) throw new Error("Completion fixture missing original requirement inventory");
  const requirements = JSON.parse(line.slice(line.indexOf(": ") + 2));
  const evidence = [...new Set(messages.filter(m => m.role === "tool").flatMap(m =>
    [...String(m.content).matchAll(/\[Task evidence: ([^;]+); status=completed\]/g)].map(x => x[1])))];
  return { id: "fixture-completion", name: "finish_standard_task", arguments: JSON.stringify({
    status: "completed", report, artifact_paths: [], unresolved: [], reason: "Complete the scripted abstract deliverable",
    checks: requirements.map(r => ({ requirement_id: r.id, detail: report, evidence_ids: evidence })),
  }) };
}
export const standardFixtureAssessment = JSON.stringify({ accepted: true, unresolved: [], reason: "The scripted abstract deliverable covers the requested plan step" });
