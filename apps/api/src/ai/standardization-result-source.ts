import { sql, type RawBuilder, type Selectable } from 'kysely';
import type { AiStandardizationResultTable } from '../database/types.js';

export const resultRequestError = sql<string | null>`case when r.reason_code='request_outcome_unknown'
  then (select request_error from product_identity_decisions d where d.product_id=r.product_id and d.job_id=r.job_id) end`;

export function standardizationResultSource(productId?: RawBuilder<unknown>) {
  return sql<Selectable<AiStandardizationResultTable>>`(select * from product_identity_results
    ${productId === undefined ? sql`` : sql`where product_id=${productId}`})`;
}
