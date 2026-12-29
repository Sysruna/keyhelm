import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import {
  LICENSE_ALLOWLIST,
  FORBIDDEN_PACKAGES,
  scanSource,
  classifySpecifier,
  checkRepo,
} from '../scripts/check_licenses.mjs';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const SCRIPT = fileURLToPath(new URL('../scripts/check_licenses.mjs', import.meta.url));

test('classifySpecifier separates local, node builtin, forbidden copyleft and unknown packages', () => {
  assert.equal(classifySpecifier('./x.mjs').kind, 'local');
  assert.equal(classifySpecifier('../y.mjs').kind, 'local');
  assert.equal(classifySpecifier('node:fs').kind, 'builtin');
  assert.equal(classifySpecifier('node:test').kind, 'builtin');
  assert.equal(classifySpecifier('assert/strict').kind, 'builtin');
  assert.equal(classifySpecifier('pikvm').kind, 'forbidden');
  assert.equal(classifySpecifier('kvmd-client').kind, 'forbidden');
  assert.equal(classifySpecifier('rustdesk').kind, 'forbidden');
  assert.equal(classifySpecifier('teleport').kind, 'forbidden');
  assert.equal(classifySpecifier('left-pad').kind, 'external');
  assert.equal(classifySpecifier('@scope/pkg').kind, 'external');
});

test('scanSource finds static, dynamic and require imports', () => {
  const specs = scanSource(`
    import a from './a.mjs';
    import { b } from "node:crypto";
    const c = await import('../c.mjs');
    const d = require('pikvm');
  `);
  assert.deepEqual(specs, ['./a.mjs', 'node:crypto', '../c.mjs', 'pikvm']);
});

test('the repository passes the gate with zero external dependencies', () => {
  const sbom = checkRepo({ root: ROOT });
  assert.equal(sbom.ok, true, JSON.stringify(sbom.violations));
  assert.equal(sbom.zero_external_dependencies, true);
  assert.equal(sbom.external_imports.length, 0);
  assert.ok(sbom.scanned_files >= 20);
  assert.ok(sbom.builtin_modules.includes('fs'));
  assert.ok(sbom.builtin_modules.includes('crypto'));
  assert.ok(sbom.violations.filter((v) => v.rule !== 'copyleft_header').length === 0);
});

test('a clean temp repo with only builtin imports passes', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'akvm-lic-'));
  await fs.writeFile(path.join(dir, 'ok.mjs'), "import fs from 'node:fs';\nexport const x = 1;\n");
  const sbom = checkRepo({ root: dir });
  assert.equal(sbom.ok, true);
  assert.equal(sbom.scanned_files, 1);
});

test('copyleft imports, GPL headers and unallowlisted npm dependencies fail the gate', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'akvm-lic-'));
  await fs.mkdir(path.join(dir, 'src'));
  await fs.writeFile(path.join(dir, 'src', 'a.mjs'), "import pikvm from 'pikvm';\n");
  await fs.writeFile(path.join(dir, 'src', 'b.mjs'), '// GNU General Public License v3\nimport fs from "node:fs";\n');
  await fs.writeFile(path.join(dir, 'package.json'), JSON.stringify({
    name: 'bad', version: '1.0.0', license: 'GPL-3.0',
    dependencies: { 'left-pad': '^1.0.0', kvmd: '^1.0.0' },
  }));
  const sbom = checkRepo({ root: dir });
  assert.equal(sbom.ok, false);
  const rules = sbom.violations.map((v) => v.rule);
  assert.ok(rules.includes('forbidden_package'));
  assert.ok(rules.includes('copyleft_header'));
  assert.ok(rules.includes('forbidden_dependency'));
  assert.ok(rules.includes('npm_dependency_not_allowlisted'));
  assert.ok(rules.includes('project_license_forbidden'));
  assert.equal(LICENSE_ALLOWLIST['Apache-2.0'], 'allowed');
  assert.equal(LICENSE_ALLOWLIST['AGPL-3.0'], 'forbidden');
  assert.ok(FORBIDDEN_PACKAGES.includes('ustreamer'));
});

test('CLI exits 0 on this repository and prints an SBOM with --json', () => {
  const res = spawnSync(process.execPath, [SCRIPT, '--json', `--root=${ROOT}`], { encoding: 'utf8' });
  assert.equal(res.status, 0, res.stderr);
  const sbom = JSON.parse(res.stdout);
  assert.equal(sbom.ok, true);
  assert.equal(sbom.generator, 'keyhelm-license-gate/1.0');
  const plain = spawnSync(process.execPath, [SCRIPT, `--root=${ROOT}`], { encoding: 'utf8' });
  assert.equal(plain.status, 0);
  assert.match(plain.stdout, /\[license-gate\]/);
});
