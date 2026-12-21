import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const ROOT = path.resolve(import.meta.dirname, '..');

function walkJs(dir) {
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walkJs(full));
    else if (entry.name.endsWith('.js') || entry.name.endsWith('.mjs')) out.push(full);
  }
  return out;
}

function fail(msg) {
  console.error(`FAIL: ${msg}`);
  process.exit(1);
}

// 1. CommonJS / SW syntax checks
for (const rel of ['server.js', 'sw.js']) {
  execFileSync(process.execPath, ['--check', path.join(ROOT, rel)], { stdio: 'inherit' });
  console.log(`OK syntax: ${rel}`);
}

// 2. ES Modules syntax + import resolution checks
const jsFiles = walkJs(path.join(ROOT, 'js')).sort();
for (const full of jsFiles) {
  const rel = path.relative(ROOT, full).replace(/\\/g, '/');
  const code = fs.readFileSync(full, 'utf8');
  execFileSync(process.execPath, ['--input-type=module', '--check'], {
    input: code,
    stdio: ['pipe', 'inherit', 'inherit']
  });

  const imports = [...code.matchAll(/\bfrom\s+['"](\.[^'"]+)['"]/g)];
  for (const m of imports) {
    const target = path.resolve(path.dirname(full), m[1]);
    if (!fs.existsSync(target)) fail(`Broken relative import '${m[1]}' in ${rel}`);
  }
  console.log(`OK module: ${rel}`);
}

// 3. JSON files validity
for (const rel of ['package.json', 'manifest.json']) {
  JSON.parse(fs.readFileSync(path.join(ROOT, rel), 'utf8'));
  console.log(`OK json: ${rel}`);
}

// 4. Verify sw.js APP_SHELL_ASSETS exist AND cover every js/** module
const swCode = fs.readFileSync(path.join(ROOT, 'sw.js'), 'utf8');
const shellMatch = swCode.match(/APP_SHELL_ASSETS\s*=\s*\[([\s\S]*?)\];/);
if (!shellMatch) fail('Could not locate APP_SHELL_ASSETS in sw.js');
const assetPaths = [...shellMatch[1].matchAll(/'\.\/([^']*)'/g)].map((m) => m[1]);
const assetSet = new Set(assetPaths);
for (const rel of assetPaths) {
  if (!rel) continue;
  if (!fs.existsSync(path.join(ROOT, rel))) fail(`Missing SW asset: ./${rel}`);
}
for (const full of jsFiles) {
  const rel = path.relative(ROOT, full).replace(/\\/g, '/');
  if (!assetSet.has(rel)) fail(`JS module '${rel}' is missing from sw.js APP_SHELL_ASSETS`);
}
console.log(`OK sw.js assets: ${assetPaths.length} paths verified (100% js/** coverage)`);

// 5. Verify zero unused icons in js/ui/icons.js
const htmlText = fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8');
const nonIconsCode = jsFiles
  .filter((f) => !f.endsWith(`${path.sep}icons.js`))
  .map((f) => fs.readFileSync(f, 'utf8'))
  .join('\n');
const iconsSrc = fs.readFileSync(path.join(ROOT, 'js', 'ui', 'icons.js'), 'utf8');
const iconNames = [...iconsSrc.matchAll(/^\s*(\w+):\s*\(/gm)].map((m) => m[1]);
for (const name of iconNames) {
  const usedInJs = new RegExp(`icons\\.${name}\\b`).test(nonIconsCode);
  const usedInHtml = new RegExp(`data-icon=["']${name}["']`).test(htmlText);
  if (!usedInJs && !usedInHtml) fail(`Unused icon '${name}' in js/ui/icons.js`);
}
console.log(`OK icons: all ${iconNames.length} icons are actively used`);

console.log(`\nALL CHECKS PASSED (${jsFiles.length + 2} JS files).`);
