'use strict';
// Netlify build step: writes web/config.js from the site's environment variables.
const fs = require('fs');
const path = require('path');

const cfg = {
  supabaseUrl: process.env.SUPABASE_URL || '',
  supabaseAnonKey: process.env.SUPABASE_ANON_KEY || '',
  appName: process.env.APP_NAME || 'MIMOS Pulse',
  orgName: process.env.ORG_NAME || 'MIMOS Academy',
  allowSignup: process.env.ALLOW_SIGNUP !== 'false',
};
if (!cfg.supabaseUrl || !cfg.supabaseAnonKey) {
  console.warn('WARNING: SUPABASE_URL and SUPABASE_ANON_KEY are not set. The site will build but cannot sign in or run sessions.');
}
fs.writeFileSync(path.join(__dirname, '..', 'web', 'config.js'), `window.PULSE_CONFIG = ${JSON.stringify(cfg, null, 2)};\n`);
console.log('Wrote web/config.js for', cfg.supabaseUrl || '(no Supabase project yet)');
