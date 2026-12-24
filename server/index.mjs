// Runs the panel. Under pm2 as "docket"; see ecosystem.config.cjs beside this file.
import * as store from '../lib/store.mjs';
import { createPanel } from './panel.mjs';

const port = Number(process.env.DOCKET_PORT) || 7770;
// All interfaces, so the phone reaches it over the tailnet; panel.mjs turns away
// anyone who is not on this machine, the local network or the tailnet.
const host = process.env.DOCKET_HOST || '::';

const panel = createPanel({ store });
await panel.listen(port, host);
console.log(`docket: panel on http://localhost:${port}`);

for (const signal of ['SIGINT', 'SIGTERM']) {
  process.once(signal, () => panel.close().then(() => process.exit(0)));
}
