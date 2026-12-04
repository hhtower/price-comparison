import { Pool, type buildConnector } from 'undici';
import { ProxyEndpointError } from './transport-error.js';

/** Wrap only the connector to the proxy, never CONNECT or the target TLS connector. */
export function proxyEndpointConnector(connect: buildConnector.connector): buildConnector.connector {
  return (options, callback) => connect(options, (error, socket) => {
    if (error) {
      const cancelled = error.name === 'AbortError'
        || ['ABORT_ERR', 'UND_ERR_ABORTED'].includes(Reflect.get(error, 'code'));
      callback(cancelled ? error : new ProxyEndpointError(error), null);
    } else callback(null, socket);
  });
}

export function proxyClientFactory(origin: URL, options: Pool.Options): Pool {
  if (typeof options.connect !== 'function') throw new Error('Proxy endpoint connector is required');
  return new Pool(origin, { ...options, connect: proxyEndpointConnector(options.connect) });
}
