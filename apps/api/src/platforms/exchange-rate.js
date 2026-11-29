export const FX_URL = 'https://cdn.jsdelivr.net/npm/@fawazahmed0/currency-api@latest/v1/currencies/cny.json';

export async function usdPerCnyRate(fetchImpl, signal, injected) {
  signal?.throwIfAborted();
  let usd = injected;
  if (usd === undefined) {
    const response = await fetchImpl(FX_URL, { headers: { accept: 'application/json' }, redirect: 'error', ...(signal ? { signal } : {}) });
    if (!response.ok) {
      const error = new Error(`exchange rate HTTP ${response.status}`);
      if ([403, 429].includes(response.status)) error.name = 'CrawlerBlockedError';
      throw error;
    }
    usd = (await response.json())?.cny?.usd;
  }
  signal?.throwIfAborted();
  if ((typeof usd !== 'string' && typeof usd !== 'number') || !/^\d+(?:\.\d{1,12})?$/.test(String(usd))) throw new Error('invalid exchange rate');
  const [whole, fraction = ''] = String(usd).split('.');
  const scaled = BigInt(whole + fraction);
  if (scaled <= 0n) throw new Error('invalid exchange rate');
  return { scaled, digits: BigInt(fraction.length) };
}

// The feed quotes USD per CNY. Divide exact decimal amounts and round half-up once to CNY cents.
export function usdToCny(amount, rate) {
  if (!/^\d{1,12}(?:\.\d{1,12})?$/.test(String(amount))) throw new Error('invalid USD amount');
  const [whole, fraction = ''] = String(amount).split('.');
  const numerator = BigInt(whole + fraction) * 10n ** (rate.digits + 2n);
  const denominator = rate.scaled * 10n ** BigInt(fraction.length);
  const cents = (numerator + denominator / 2n) / denominator;
  if (cents >= 100000000000000n) throw new Error('converted price exceeds storage limit');
  return `${cents / 100n}.${String(cents % 100n).padStart(2, '0')}`;
}

/** Reuse the official-reference snapshot when the crawler egress cannot reach the FX feed. */
export async function latestCnyPerUsd(db) {
  const row = await db.selectFrom('official_reference_jobs').select('snapshot').where('task_key', '=', 'fx').orderBy('id', 'desc').executeTakeFirst();
  const usd = row?.snapshot?.cny?.usd;
  return typeof usd === 'number' && usd > 0 ? String(usd) : undefined;
}
