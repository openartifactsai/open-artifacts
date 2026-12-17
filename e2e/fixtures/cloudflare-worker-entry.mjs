// The site Worker's entry e2e/cloudflare-worker-entry.test.mjs builds with (OA_WORKER_ENTRY=<this file>): the product
// Worker with one route in front of it.
import BUILD from 'open-artifacts:build';
import product from '../../packages/host-cloudflare/src/worker.ts';

export { ArtifactObject, SiteHubObject } from '../../packages/host-cloudflare/src/worker.ts';

export default {
  ...product,
  fetch(request, env, ctx) {
    if (new URL(request.url).pathname === '/e2e-worker-entry') return Response.json({ version: BUILD.version });
    return product.fetch(request, env, ctx);
  },
};
