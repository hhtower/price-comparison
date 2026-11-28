import type { BudgetedRequest } from './standardization-request.js';

const envelope = 'Return one JSON object with only the required keys. items must be an array, not a boolean, object or null.';
const ids = 'Return every requested item ID exactly once as a string, without extra IDs. Use only that item\'s allowed candidate IDs.';
const evidence = 'Cite only an existing string or number leaf of the current item, with its item-relative path and an exact nonempty verbatim quote. Never invent evidence.';
const fields = 'Follow the original output schema exactly: required keys, JSON types, allowed values and length limits. Do not add explanations or extra fields.';
const corrections: Readonly<Record<string, string>> = {
  invalid_json: 'Return a complete valid JSON object without Markdown, comments or surrounding text.',
  invalid_review_envelope: envelope, items_type_invalid: envelope,
  missing_item_id: ids, duplicate_item_id: ids, item_id_unknown: ids, invalid_item_id: ids,
  items_limit_exceeded: ids, unknown_candidate_id: ids,
  citation_missing: evidence, citation_path_invalid: evidence, citation_type_invalid: evidence,
  citation_quote_mismatch: evidence, evidence_count_invalid: evidence,
  invalid_review_item: fields, invalid_review: fields, invalid_type: fields,
  missing_field: fields, unexpected_field: fields, empty_string: fields,
  string_too_long: fields, control_character: fields, invalid_null_reason: fields,
};

/** Only persisted, fully accounted responses can authorize another paid reservation. */
export function protocolRepairFeedback(batch: Record<string, unknown>): string | undefined {
  const used = batch.request_budget_used;
  const limit = batch.request_budget_limit;
  if (batch.step !== 'request' || typeof used !== 'number' || !Number.isSafeInteger(used) || used < 1
    || typeof limit !== 'number' || !Number.isSafeInteger(limit) || used >= limit
    || batch.confirmed_requests !== used || batch.unknown_requests !== 0) return;
  const diagnostic = batch.response_diagnostic;
  if (!diagnostic || typeof diagnostic !== 'object' || Array.isArray(diagnostic)) return;
  const { version, finishReason, phase, code } = diagnostic as Record<string, unknown>;
  if (version !== 'response-audit-20261023-v1' || finishReason !== 'stop'
    || !['json', 'schema', 'evidence'].includes(String(phase))
    || typeof code !== 'string' || !Object.hasOwn(corrections, code)) return;
  // Fixed text only: diagnostic paths, provider messages and rejected output are untrusted.
  return `Protocol correction for the previous complete response (${code}): ${corrections[code]}
Re-evaluate the same frozen input and return the entire response in the original required format.
All original business, reference and evidence constraints still apply. A protocol correction is not an instruction to approve a proposal or force a match.`;
}

/** Shared by exact request preparation and transport; never modifies the frozen input. */
export function withProtocolRepairFeedback<T extends BudgetedRequest>(request: T, batch: Record<string, unknown>): T {
  const feedback = protocolRepairFeedback(batch);
  if (!feedback) {
    if (batch.error_source === 'invalid_response' || batch.retry_class === 'invalid_response') {
      throw new Error('Protocol repair requires a complete diagnostic and confirmed remaining request budget');
    }
    return request;
  }
  return { ...request, messages: [...request.messages, { role: 'system', content: feedback }] };
}
