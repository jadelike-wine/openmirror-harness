// Shared fail-closed gate. No execution or connector dependencies.
export function decideGate({ task, write, reviewA, reviewB, reworkRounds = 0 }) {
  const reasons = []
  let breaker = null

  if (!task?.agentSafe) {
    return {
      decision: 'reject',
      reason: 'task is not agent-safe; requires a human MR',
      breaker: { kind: 'not-agent-safe', task },
      rework: false,
    }
  }
  if (!write?.commitSha) {
    return {
      decision: 'reject',
      reason: 'no write receipt; nothing to review',
      breaker: { kind: 'no-write' },
      rework: false,
    }
  }
  const riskHigh = [reviewA, reviewB].some((r) => r?.risk === 'high')
  const rejected = [reviewA, reviewB].some((r) => r?.verdict === 'reject')
  if (riskHigh) reasons.push('high-risk finding blocks auto-merge')
  if (rejected) reasons.push('at least one reviewer rejected (fail-closed)')
  const proceed = !rejected && !riskHigh
  if (!proceed) breaker = { kind: rejected ? 'review-reject' : 'high-risk', rejectRounds: 1 }
  // A review-reject with actionable feedback is reworkable; a high-risk finding or
  // a task already past its rework budget goes to a human, not back to the writer.
  const MAX_ROUNDS = 3
  const feedback = [
    ...(reviewA?.issues ?? []),
    ...(reviewA?.fixes ?? []),
    ...(reviewB?.issues ?? []),
    ...(reviewB?.fixes ?? []),
  ]
  const canRework = rejected && !riskHigh && feedback.length > 0 && reworkRounds < MAX_ROUNDS
  return {
    decision: proceed ? 'proceed' : canRework ? 'rework' : 'reject',
    reason: proceed
      ? 'both reviewers passed, no high risk'
      : canRework
        ? `reworkable rejection (round ${reworkRounds + 1}/${MAX_ROUNDS})`
        : reasons.join('; '),
    breaker,
    rework: canRework,
    checks: write.checks,
  }
}
