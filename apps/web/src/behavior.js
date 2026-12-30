let capture;

export function linkActions(activate) {
  return { onClick: activate, onAuxClick: event => { if (event.button === 1) activate(event); } };
}

export function recordBehavior(name, context) {
  try { capture?.(name, context); } catch { return; }
}

export function quoteContext(entry, standardProductId, offer, rank, minimum, quantity, sort) {
  const amount = value => value != null && Number.isFinite(Number(value)) ? Number(value) : undefined;
  return { entry, standardProductId, productId: offer.productId, shopId: offer.shopId,
    feature: offer.membershipKind, price: amount(offer.price), currency: offer.currency,
    total: amount(offer.settlementTotalAmount), quantity: quantity ?? offer.settlementQuantity,
    minimum: amount(minimum), rank, sort, available: !offer.stale && offer.inStock !== false };
}

export function exposure(context) {
  return capture ? JSON.stringify(context) : undefined;
}

export function observeBehavior(send, getScope) {
  const seen = new Set();
  const waiting = new Map();
  let batch = [];
  let scope;
  let timer;
  function flush() {
    clearTimeout(timer);
    if (!batch.length) return;
    const events = batch;
    batch = [];
    try { Promise.resolve(send(events,scope)).catch(() => {}); } catch { return; }
  }
  capture = (name, context) => {
    const next = getScope?.();
    if (next !== scope) { flush(); seen.clear(); scope = next; }
    batch.push({ ...context, name, id: crypto.randomUUID(), at: Date.now() });
    if (batch.length === 1) timer = setTimeout(flush, 300);
    if (batch.length >= 20 || name === 'outbound' || name === 'assistant_outbound' || name === 'logout') flush();
  };
  function cancel(target) {
    clearTimeout(waiting.get(target));
    waiting.delete(target);
  }
  const observer = typeof IntersectionObserver === 'function' && new IntersectionObserver(entries => {
    for (const { target, intersectionRatio, isIntersecting } of entries) {
      cancel(target);
      const value = target.dataset.exposure;
      if (!value || document.hidden || !isIntersecting || intersectionRatio < 0.5) continue;
      waiting.set(target, setTimeout(() => {
        waiting.delete(target);
        if (document.hidden || !target.isConnected || target.dataset.exposure !== value) return;
        let data;
        try { data = JSON.parse(value); } catch { return; }
        const key = JSON.stringify([data.entry, data.control, data.standardProductId, data.feature, data.shopId, data.productId, data.rank, data.slot]);
        if (getScope?.() === scope && seen.has(key)) return;
        seen.add(key);
        recordBehavior('exposure', data);
      }, 1000));
    }
  }, { threshold: 0.5 });
  function watch(node, added) {
    if (!observer || node.nodeType !== 1) return;
    const update = target => {
      cancel(target);
      observer.unobserve(target);
      if (added && target.dataset.exposure) observer.observe(target);
    };
    if (node.dataset.exposure) update(node);
    node.querySelectorAll('[data-exposure]').forEach(update);
  }
  const changes = new MutationObserver(records => {
    for (const mutation of records) {
      if (mutation.type === 'attributes') {
        cancel(mutation.target);
        observer.unobserve(mutation.target);
        if (mutation.target.dataset.exposure) observer.observe(mutation.target);
      }
      mutation.removedNodes.forEach(node => watch(node, false));
      mutation.addedNodes.forEach(node => watch(node, true));
    }
  });
  function visibility() {
    waiting.forEach((_, target) => cancel(target));
    if (document.hidden) flush();
    else watch(document.body, true);
  }
  if (observer) {
    watch(document.body, true);
    changes.observe(document.body, { childList: true, subtree: true, attributeFilter: ['data-exposure'] });
  }
  document.addEventListener('visibilitychange', visibility);
  window.addEventListener('pagehide', flush);
  return () => {
    capture = undefined;
    changes.disconnect();
    if (observer) observer.disconnect();
    waiting.forEach((_, target) => cancel(target));
    document.removeEventListener('visibilitychange', visibility);
    window.removeEventListener('pagehide', flush);
    flush();
  };
}
