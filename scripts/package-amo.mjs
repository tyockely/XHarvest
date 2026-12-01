/**
 * X-Vault Mozilla Add-ons (AMO) Preflight Validator & ZIP Packager
 *
 * 1. Validates manifest.json against Firefox MV3 + AMO rules (including data_collection_permissions).
 * 2. Audits all packaged JS/HTML files for AMO addons-linter blockers (innerHTML, eval, inline scripts).
 * 3. Packages only clean extension runtime files with manifest.json at the ZIP root into dist/.
 */
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const DIST_DIR = path.join(ROOT, 'dist');

const RUNTIME_FILES = [
  'manifest.json',
  'background.js',
  'content.js',
  'styles.css',
  'popup.html',
  'popup.css',
  'popup.js',
  'lib/lru-cache.js',
  'lib/filename.js',
  'lib/m3u8-parser.js',
  'vendor/xvault-remuxer.js',
  'icons/icon-16.png',
  'icons/icon-32.png',
  'icons/icon-48.png',
  'icons/icon-128.png'
];

const errors = [];
const warnings = [];

function check(cond, msg) {
  if (!cond) errors.push(msg);
}

// 1. Validate manifest.json
const manifestPath = path.join(ROOT, 'manifest.json');
const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));

check(manifest.manifest_version === 3, 'manifest_version must be 3');
check(typeof manifest.name === 'string' && manifest.name.length > 0 && manifest.name.length <= 45,
  `name length (${manifest.name?.length}) should be 1..45 chars for AMO`);
check(typeof manifest.version === 'string' && /^\d+(\.\d+){0,3}$/.test(manifest.version),
  `version "${manifest.version}" must follow Mozilla version format`);
check(typeof manifest.description === 'string' && manifest.description.length <= 132,
  `description length (${manifest.description?.length}) should be <= 132 chars for AMO`);

const gecko = manifest.browser_specific_settings?.gecko;
check(Boolean(gecko), 'Missing browser_specific_settings.gecko');
check(
  typeof gecko?.id === 'string' &&
    (/^\{[0-9a-f-]{36}\}$/i.test(gecko.id) || /^[a-zA-Z0-9-._]*@[a-zA-Z0-9-._]+$/.test(gecko.id)),
  `Invalid gecko.id: ${gecko?.id}`
);

const dcp = gecko?.data_collection_permissions;
check(
  Array.isArray(dcp?.required) && dcp.required.length > 0,
  'Missing mandatory browser_specific_settings.gecko.data_collection_permissions.required for AMO'
);

const minMajor = parseInt(String(gecko?.strict_min_version || '0').split('.')[0], 10);
check(
  minMajor >= 140,
  `strict_min_version (${gecko?.strict_min_version}) must be >= 140.0 when data_collection_permissions is declared`
);

// Verify all manifest-referenced files exist and are included in RUNTIME_FILES
const runtimeSet = new Set(RUNTIME_FILES);
const referenced = [
  ...Object.values(manifest.icons || {}),
  ...Object.values(manifest.action?.default_icon || {}),
  manifest.action?.default_popup,
  ...(manifest.background?.scripts || []),
  ...(manifest.content_scripts || []).flatMap((cs) => [...(cs.js || []), ...(cs.css || [])])
].filter(Boolean);

for (const rel of referenced) {
  check(fs.existsSync(path.join(ROOT, rel)), `Referenced file missing on disk: ${rel}`);
  check(runtimeSet.has(rel), `Referenced file missing from package list: ${rel}`);
}

for (const rel of RUNTIME_FILES) {
  check(fs.existsSync(path.join(ROOT, rel)), `Runtime file missing: ${rel}`);
}

// 2. Static security audit (AMO addons-linter checks)
const forbiddenJsPatterns = [
  { rx: /\.\s*innerHTML\s*=/g, label: 'innerHTML assignment (AMO UNSAFE_VAR_ASSIGNMENT)' },
  { rx: /\.\s*outerHTML\s*=/g, label: 'outerHTML assignment' },
  { rx: /\.\s*insertAdjacentHTML\s*\(/g, label: 'insertAdjacentHTML call' },
  { rx: /\bdocument\s*\.\s*write\s*\(/g, label: 'document.write call' },
  { rx: /\beval\s*\(/g, label: 'eval() call' },
  { rx: /\bnew\s+Function\s*\(/g, label: 'new Function() call' }
];

for (const rel of RUNTIME_FILES) {
  const full = path.join(ROOT, rel);
  if (rel.endsWith('.js')) {
    const src = fs.readFileSync(full, 'utf8');
    // Check syntax via node --check
    try {
      execFileSync(process.execPath, ['--check', full], { stdio: 'pipe' });
    } catch (e) {
      errors.push(`Syntax error in ${rel}: ${e.stderr?.toString() || e.message}`);
    }
    for (const { rx, label } of forbiddenJsPatterns) {
      if (rx.test(src)) {
        errors.push(`Forbidden pattern in ${rel}: ${label}`);
      }
    }
  } else if (rel.endsWith('.html')) {
    const html = fs.readFileSync(full, 'utf8');
    if (/<script(?![^>]*\bsrc=)[^>]*>/i.test(html)) {
      errors.push(`Inline <script> detected in ${rel} (violates MV3 CSP)`);
    }
    if (/<(?:script|link)[^>]+https?:\/\//i.test(html)) {
      errors.push(`Remote script/stylesheet detected in ${rel} (forbidden on AMO)`);
    }
  }
}

if (errors.length > 0) {
  console.error('AMO Preflight Validation FAILED:');
  for (const err of errors) console.error('  FAIL:', err);
  process.exit(1);
}

console.log('AMO Preflight Validation PASSED (0 errors, 0 warnings).');

// 3. Build clean ZIP with manifest.json at archive root (no macOS metadata)
fs.mkdirSync(DIST_DIR, { recursive: true });
const zipName = `x-vault-${manifest.version}.zip`;
const zipPath = path.join(DIST_DIR, zipName);
fs.rmSync(zipPath, { force: true });

execFileSync('zip', ['-X', '-q', zipPath, ...RUNTIME_FILES], { cwd: ROOT });

// 4. Verify archive integrity and print listing
execFileSync('unzip', ['-t', '-q', zipPath]);
const listing = execFileSync('unzip', ['-l', zipPath], { encoding: 'utf8' });
const sizeBytes = fs.statSync(zipPath).size;

console.log(`\nCreated AMO-ready package: ${zipPath} (${(sizeBytes / 1024).toFixed(1)} KB)\n`);
console.log(listing);
