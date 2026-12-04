import { parse, type DefaultTreeAdapterTypes } from 'parse5';

export type CrawlerResponseClass = 'ok' | 'blocked' | 'server_error';

export function isChallengeHtml(html: string): boolean {
  if (/cf-chl|_cf_chl_opt/i.test(html)) return true;

  const pending: DefaultTreeAdapterTypes.Node[] = [parse(html, { scriptingEnabled: false })];
  const text: string[] = [];
  while (pending.length > 0) {
    const node = pending.pop()!;
    if (['script', 'style', 'template'].includes(node.nodeName)) continue;
    // Embedded verification controls do not make the containing shop a challenge page.
    if ('attrs' in node && node.attrs.some(({ name, value }) =>
      name === 'class' && /(?:^|\s)(?:g-recaptcha|h-captcha|cf-turnstile)(?:\s|$)/i.test(value))) continue;
    if ('value' in node) text.push(node.value);
    if ('childNodes' in node) {
      if (node.nodeName === 'title' || node.nodeName === 'h1') {
        const title = node.childNodes.map(child => 'value' in child ? child.value : '').join('').trim();
        if (/^(?:just a moment[.!\u2026]*|captcha(?: verification| challenge)?|security (?:check|challenge|verification))$/i.test(title)) return true;
      }
      for (let i = node.childNodes.length - 1; i >= 0; i--) pending.push(node.childNodes[i]!);
    }
  }
  return /\b(?:verify (?:that )?you are human|checking your browser|enable javascript and cookies)\b/i.test(text.join(' ').replace(/\s+/g, ' '));
}

export function classifyResponse(status: number, headers: Readonly<Record<string, string | null | undefined>>): CrawlerResponseClass {
  if (status === 403 || status === 429) return 'blocked';
  if (status >= 500) {
    const mitigated = headers['cf-mitigated'];
    return typeof mitigated === 'string' && mitigated.toLowerCase() === 'challenge' ? 'blocked' : 'server_error';
  }
  return 'ok';
}
