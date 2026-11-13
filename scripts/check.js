// `npm run check -- [--json] [--verify-wait=<seconds>] <store-id> <product-url> [more-urls...]`
//
// Electron refuses to start when anything follows a URL on its command line
// (a guard against link-handler argument injection), so the arguments are
// handed to the app through an environment variable instead.
const { spawnSync } = require('node:child_process');
const electron = require('electron'); // resolves to the path of the Electron binary

const result = spawnSync(electron, ['.', '--check-price'], {
  cwd: require('node:path').join(__dirname, '..'),
  stdio: 'inherit',
  env: { ...process.env, MICROTRACK_CHECK_ARGS: JSON.stringify(process.argv.slice(2)) },
});
process.exit(result.status ?? 1);
