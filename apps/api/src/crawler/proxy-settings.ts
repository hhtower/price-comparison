export function readProxySettings(environment: NodeJS.ProcessEnv) {
  const proxies = (environment.CRAWLER_PROXIES ?? '').split(',').map(item => item.trim()).filter(Boolean);
  return { proxies, publicProxyUrl: proxies[0] };
}
