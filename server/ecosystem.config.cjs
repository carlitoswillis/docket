// pm2 start server/ecosystem.config.cjs
const path = require('node:path');

module.exports = {
  apps: [{
    name: 'docket',
    script: 'server/index.mjs',
    cwd: path.join(__dirname, '..'),
    env: { DOCKET_PORT: 7770 },
    autorestart: true,
    restart_delay: 2000,
  }],
};
