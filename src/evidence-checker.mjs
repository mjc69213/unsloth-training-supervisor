import { evaluate } from "../eval/lib/oracle.mjs";
import { normalizeOracleResult } from "./rule-normalizer.mjs";

export function assessFacts({ facts, registry, eventId, ruleVersion, evidenceRefs = [], expiresAt, ledger, completionClaim }) {
  const claimsCompletion = completionClaim || facts.completion?.claim === true;
  const evidence = completionClaim && ledger ? ledger.verifyClaim({ ...completionClaim, eventId }) : null;
  const verified = evidence?.status === "verified";
  const result = evaluate(claimsCompletion ? {
    ...facts,
    completion: {
      claim: true,
      success_evidence: verified,
      artifact_verified: verified,
      target_match: verified,
      receipt: verified && completionClaim.action === "external_send",
    },
  } : facts, registry);
  const verifiedRefs = ledger ? evidenceRefs.filter((id) => ledger.resolveEvidence(id, eventId).status === "verified") : [];
  if (verified) verifiedRefs.push(evidence.ref.evidence_id);
  return {
    verdict: normalizeOracleResult(result, { eventId, ruleVersion, evidenceRefs: verifiedRefs, expiresAt, confidence: 1 }),
    completion_check: claimsCompletion ? evidence?.status ?? "missing" : null,
  };
}
