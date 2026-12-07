import type { AgentRun } from '../types/contracts.js';

/** A single paired observation. It is not a statistical estimate. */
export function comparePairedObservations(baseline: AgentRun, candidate: AgentRun) {
  const reasons: string[] = [];
  if (baseline.variant !== 'baseline' || candidate.variant !== 'candidate') reasons.push('variants_invalid');
  if (baseline.taskId !== candidate.taskId || baseline.commitSha !== candidate.commitSha || baseline.repositoryFingerprint !== candidate.repositoryFingerprint) reasons.push('different_task_or_snapshot');
  if (baseline.agentName !== candidate.agentName || baseline.modelId !== candidate.modelId || baseline.adapterVersion !== candidate.adapterVersion) reasons.push('different_agent_or_model');
  if (baseline.traceCompleteness !== 'complete' || candidate.traceCompleteness !== 'complete') reasons.push('trace_incomplete');
  if (baseline.status !== 'success' || candidate.status !== 'success' || !baseline.validation.passed || !candidate.validation.passed) reasons.push('validation_not_passed');
  const sameCommands = JSON.stringify(baseline.validation.commands) === JSON.stringify(candidate.validation.commands);
  if (!sameCommands || !baseline.validation.commands.length) reasons.push('checks_differ_or_missing');
  if (!['provider', 'adapter'].includes(baseline.tokens.source) || baseline.tokens.source !== candidate.tokens.source || !baseline.tokens.semantics || baseline.tokens.semantics !== candidate.tokens.semantics) reasons.push('token_source_or_semantics_unverified');
  const valid = (n: unknown): n is number => typeof n === 'number' && Number.isSafeInteger(n) && n >= 0;
  const inputs = [baseline.tokens.input, candidate.tokens.input], outputs = [baseline.tokens.output, candidate.tokens.output];
  if (!inputs.every(valid) || !outputs.every(valid)) reasons.push('token_counts_missing');
  const b = baseline.tokens.input, c = candidate.tokens.input;
  const inputDifference = reasons.length === 0 && valid(b) && b > 0 && valid(c) ? (b - c) / b : null;
  return {
    baseline: { tokens: baseline.tokens, status: baseline.status, validation: baseline.validation.passed, durationMs: baseline.durationMs ?? null, toolCalls: baseline.toolCalls ?? null },
    candidate: { tokens: candidate.tokens, status: candidate.status, validation: candidate.validation.passed, durationMs: candidate.durationMs ?? null, toolCalls: candidate.toolCalls ?? null },
    comparable: reasons.length === 0, reasons, observedInputReduction: inputDifference,
    note: 'One pair only: no general savings, statistical significance, subscription quota impact, or business/visual equivalence is established. Run independent repeated trials with matching cache conditions; validation commands do not replace human review.'
  };
}
