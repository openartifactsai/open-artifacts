/**
 * Orca's side of a plugin's panel, as strict as the real one (1.4.330) about what passes between a panel and the
 * plugin's worker: a request of at most 64 KiB, 120 requests in 10 seconds (refused with `rate_limited` before the
 * worker sees them), 256 waiting at once, and an answer of at most 1 MiB, 10,000 values and 100 levels. Everything is
 * copied as JSON on its way. Used by the unit tests here and by `e2e/orca-page.test.mjs`.
 */

export const ORCA_LIMITS = Object.freeze({ request: 64 * 1024, answer: 1024 * 1024, values: 10_000, depth: 100, waiting: 256, most: 120, perMs: 10_000 });

const refusal = (code, message, extra = {}) => Object.assign(new Error(message), { code, ...extra });

/** How many values `value` holds, and how deep. */
function measure(value, depth = 0) {
  if (value === null || typeof value !== 'object') return { values: 1, depth };
  const out = { values: 1, depth };
  for (const item of Object.values(value)) {
    const inner = measure(item, depth + 1);
    out.values += inner.values;
    out.depth = Math.max(out.depth, inner.depth);
  }
  return out;
}

/**
 * `handlers`: the worker's (`orca.panels.handle`), by name; more may be added later. `request` is the panel's
 * `orca.plugin.request`; `seen` what it asked, `refused` what the host turned down.
 */
export function orcaHost(handlers = {}, limits = {}) {
  const limit = { ...ORCA_LIMITS, ...limits };
  const seen = [];
  const refused = [];
  let times = [];
  let waiting = 0;

  async function request(name, input = null, { signal } = {}) {
    const no = (error) => {
      refused.push({ name, code: error.code });
      throw error;
    };
    const sent = JSON.stringify(input ?? null);
    if (Buffer.byteLength(sent) > limit.request) no(refusal('payload_too_large', `${name}: the request is ${Buffer.byteLength(sent)} bytes`));
    const now = Date.now();
    times = times.filter((at) => now - at < limit.perMs);
    if (times.length >= limit.most) no(refusal('rate_limited', 'too many requests', { retryAfterMs: times[0] + limit.perMs - now }));
    times.push(now);
    if (waiting >= limit.waiting) no(refusal('too_many_requests', 'too many requests are waiting'));
    const handler = handlers[name];
    if (!handler) no(refusal('unknown_request', `no handler for ${name}`));
    seen.push({ name, input: JSON.parse(sent), bytes: Buffer.byteLength(sent) });
    waiting += 1;
    try {
      const answer = await handler(JSON.parse(sent), { panel: { id: 'library' }, signal: signal ?? new AbortController().signal });
      const back = JSON.stringify(answer ?? null);
      if (Buffer.byteLength(back) > limit.answer) no(refusal('response_too_large', `${name}: the answer is ${Buffer.byteLength(back)} bytes`));
      const { values, depth } = measure(JSON.parse(back));
      if (values > limit.values || depth > limit.depth) no(refusal('response_too_large', `${name}: the answer holds ${values} values, ${depth} deep`));
      return JSON.parse(back);
    } finally {
      waiting -= 1;
    }
  }

  return { request, handlers, seen, refused, count: (name) => seen.filter((one) => one.name === name).length };
}
