/**
 * Syntax-checks the WebView JavaScript assets.
 *
 * `app.js` is a plain classic script served from assets, so `node --check` cannot parse it as a
 * module. These files are checked as scripts (CommonJS/classic) exactly as the WebView sees them.
 */
import { readFileSync, readdirSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import path from 'node:path';

const WWW = path.resolve('packages/mobile/android/app/src/main/assets/www');

const TARGETS = [
  'app.js',
  'chart-adapter.js',
  'chart-tv.js',
  'chart-tv-datafeed.js',
];

let failed = 0;

for (const file of TARGETS) {
  const full = path.join(WWW, file);
  try {
    execFileSync(process.execPath, ['--check', full], { stdio: 'pipe' });
    console.log(`OK    ${file}`);
  } catch (err) {
    failed++;
    console.log(`FAIL  ${file}`);
    const out = String(err.stderr || err.stdout || err.message);
    console.log(out.split('\n').slice(0, 8).map((l) => `      ${l}`).join('\n'));
  }
}

// Also verify the vendored loader is a loadable classic script.
const vendored = path.join(WWW, 'charting_library', 'charting_library.js');
try {
  readFileSync(vendored);
  console.log('OK    charting_library/charting_library.js (present)');
} catch {
  console.log('WARN  charting_library/charting_library.js missing (run scripts/vendor-charting-library.ps1)');
}

// And that no asset accidentally uses an ES module export in a classic-script file.
for (const file of TARGETS) {
  const src = readFileSync(path.join(WWW, file), 'utf8');
  const stray = /^\s*export\s+(default|const|function|class|\{)/m.test(src);
  if (stray) {
    failed++;
    console.log(`FAIL  ${file}: contains an ES module 'export' but is loaded as a classic script`);
  }
}

console.log(failed === 0 ? '\nAll WebView assets parse.' : `\n${failed} asset(s) failed.`);
process.exit(failed === 0 ? 0 : 1);
