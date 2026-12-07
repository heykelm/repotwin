import { expect, it } from 'vitest';
import { comparePairedObservations } from '../src/experiments/paired-observations.js';
import type { AgentRun } from '../src/types/contracts.js';
const run = (variant: 'baseline' | 'candidate'): AgentRun => ({ schemaVersion:'1', runId:variant, taskId:'task', repositoryFingerprint:'abc', commitSha:'sha', variant, agentName:'a', modelId:'m', adapterVersion:'1', startedAt:'2026-01-01', status:'success', tokens:{input: variant === 'baseline' ? 100 : 80, output:10, cachedInput:20, source:'provider', semantics:'input includes cached'}, validation:{commands:['test'], passed:true}, traceCompleteness:'complete', artifacts:{} });
it('compares only matched successful observations with documented token semantics', () => {
  expect(comparePairedObservations(run('baseline'),run('candidate')).observedInputReduction).toBeCloseTo(.2);
  const candidate=run('candidate'); candidate.traceCompleteness='partial';
  expect(comparePairedObservations(run('baseline'),candidate)).toMatchObject({comparable:false,observedInputReduction:null,reasons:['trace_incomplete']});
  candidate.traceCompleteness='complete'; candidate.modelId='different';
  expect(comparePairedObservations(run('baseline'),candidate).observedInputReduction).toBeNull();
});
