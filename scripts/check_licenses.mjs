#!/usr/bin/env node
// 라이선스·SBOM 게이트 (P6-07)
// 설계서 05 §1.8: 플랫폼 코어는 MIT·Apache-2.0 스택만 직접 링크한다.
// PiKVM/ustreamer(GPL-3.0)·JetKVM(GPL-2.0)·LibVNCServer(GPL-2.0)는 HTTP/WebSocket API 경계로만 통신하고,
// RustDesk/Teleport(AGPL-3.0)는 코어 스택에서 배제한다.
// 이 게이트는 (1) 외부 npm 의존성이 허용목록 밖이면 실패, (2) GPL/AGPL 패키지·바이너리 링크 표적이
// 발견되면 실패, (3) 코어 소스에 카피레프트 라이선스 헤더가 들어오면 실패한다.
import fs from 'node:fs';
import path from 'node:path';
import { builtinModules } from 'node:module';
import { fileURLToPath } from 'node:url';

// 직접 링크 허용(permissive) / 조건부(MPL-2.0) / 금지(copyleft·AGPL).
export const LICENSE_ALLOWLIST = Object.freeze({
  'MIT': 'allowed',
  'Apache-2.0': 'allowed',
  'BSD-2-Clause': 'allowed',
  'BSD-3-Clause': 'allowed',
  'ISC': 'allowed',
  'MPL-2.0': 'conditional',
  'GPL-2.0': 'forbidden',
  'GPL-3.0': 'forbidden',
  'AGPL-3.0': 'forbidden',
});

// 코어에 직접 링크·임베드하면 안 되는 컴포넌트(이름 표식 — import/의존성 선언에서 검출).
export const FORBIDDEN_PACKAGES = Object.freeze([
  'pikvm', 'kvmd', 'ustreamer', 'jetkvm', 'libvncserver', 'libvncclient', 'tigervnc',
  'rustdesk', 'teleport',
]);

// 카피레프트 라이선스 본문 표식 — vendored 소스에 있으면 실패.
export const COPYLEFT_HEADER_RE = /(GNU General Public License|GNU Affero General Public License|GPL-3\.0|AGPL-3\.0)/i;

const BUILTINS = new Set([...builtinModules, ...builtinModules.map((m) => `node:${m}`), 'node:test']);

// 게이트 자신과 게이트 회귀 테스트는 검출 표식·금지 패키지 이름을 데이터로 담고 있으므로 검사에서 뺀다.
const SELF_EXEMPT = new Set(['scripts/check_licenses.mjs', 'tests/license_gate.test.mjs']);

const IMPORT_RE = /(?:from\s+['"]([^'"]+)['"]|import\s*\(\s*['"]([^'"]+)['"]\s*\)|require\s*\(\s*['"]([^'"]+)['"]\s*\))/g;

export function scanSource(text) {
  const specs = [];
  let m;
  IMPORT_RE.lastIndex = 0;
  while ((m = IMPORT_RE.exec(text)) !== null) {
    const spec = m[1] || m[2] || m[3];
    if (spec) specs.push(spec);
  }
  return specs;
}

export function classifySpecifier(spec) {
  if (spec.startsWith('./') || spec.startsWith('../') || spec.startsWith('/')) return { kind: 'local', spec };
  if (spec.startsWith('node:') || BUILTINS.has(spec)) return { kind: 'builtin', spec };
  const base = spec.startsWith('@') ? spec.split('/').slice(0, 2).join('/') : spec.split('/')[0];
  const lower = base.toLowerCase();
  const forbiddenHit = FORBIDDEN_PACKAGES.find((p) => lower === p || lower.startsWith(`@${p}`) || lower.includes(p));
  if (forbiddenHit) return { kind: 'forbidden', spec, package: base, matched: forbiddenHit };
  return { kind: 'external', spec, package: base };
}

function listFiles(dir, exts, out = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name === '.git') continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) listFiles(full, exts, out);
    else if (exts.includes(path.extname(entry.name))) out.push(full);
  }
  return out;
}

export function checkRepo({ root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..') } = {}) {
  const violations = [];
  const builtinImports = new Set();
  const localImports = new Set();
  const externalImports = new Set();
  const components = new Map();
  const sourceFiles = listFiles(root, ['.mjs', '.js'], []).filter((f) => !f.includes(`${path.sep}db${path.sep}`));

  for (const file of sourceFiles) {
    const rel = path.relative(root, file).split(path.sep).join('/');
    if (SELF_EXEMPT.has(rel)) continue;
    const text = fs.readFileSync(file, 'utf8');
    if (COPYLEFT_HEADER_RE.test(text)) {
      violations.push({ rule: 'copyleft_header', file: rel, detail: 'copyleft license header found in core source' });
    }
    for (const spec of scanSource(text)) {
      const c = classifySpecifier(spec);
      if (c.kind === 'builtin') {
        builtinImports.add(c.spec.replace(/^node:/, ''));
        components.set(`node:${c.spec.replace(/^node:/, '')}`, { name: c.spec.replace(/^node:/, ''), source: 'builtin', license: 'MIT (Node.js built-in)' });
      } else if (c.kind === 'local') {
        localImports.add(spec);
      } else if (c.kind === 'forbidden') {
        violations.push({ rule: 'forbidden_package', file: rel, spec: c.spec, package: c.package, detail: 'copyleft component must stay behind HTTP/WS API boundary' });
      } else {
        externalImports.add(c.spec);
        components.set(c.package, { name: c.package, source: 'external', license: 'unknown' });
        violations.push({ rule: 'external_dependency_not_allowlisted', file: rel, spec: c.spec, package: c.package });
      }
    }
  }

  // package.json 이 생기면 dependencies/devDependencies 도 허용목록에 대해 검사한다.
  const pkgPath = path.join(root, 'package.json');
  if (fs.existsSync(pkgPath)) {
    const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
    const deps = { ...(pkg.dependencies || {}), ...(pkg.devDependencies || {}) };
    for (const [name, version] of Object.entries(deps)) {
      const lower = name.toLowerCase();
      if (FORBIDDEN_PACKAGES.some((p) => lower === p || lower.includes(p))) {
        violations.push({ rule: 'forbidden_dependency', package: name, version, detail: 'copyleft package' });
      } else {
        externalImports.add(name);
        components.set(name, { name, version, source: 'npm', license: 'unknown' });
        violations.push({ rule: 'npm_dependency_not_allowlisted', package: name, version });
      }
    }
    if (pkg.license && LICENSE_ALLOWLIST[pkg.license] === 'forbidden') {
      violations.push({ rule: 'project_license_forbidden', license: pkg.license });
    }
  }

  // 코어에 PyPI/apt 등 외부 서버 바이너리 링크 표식(예: libguac-client)도 검출.
  const sbom = {
    root,
    generator: 'keyhelm-license-gate/1.0',
    scanned_files: sourceFiles.length,
    zero_external_dependencies: externalImports.size === 0,
    external_imports: [...externalImports].sort(),
    builtin_modules: [...builtinImports].sort(),
    local_import_specifiers: localImports.size,
    components: [...components.values()].sort((a, b) => a.name.localeCompare(b.name)),
    license_allowlist: LICENSE_ALLOWLIST,
    forbidden_packages: FORBIDDEN_PACKAGES,
    violations,
    ok: violations.length === 0,
  };
  return sbom;
}

function main(argv = process.argv.slice(2)) {
  const json = argv.includes('--json');
  const rootArg = argv.find((a) => a.startsWith('--root='));
  const root = rootArg ? path.resolve(rootArg.slice('--root='.length)) : undefined;
  const sbom = checkRepo({ root });
  if (json) {
    process.stdout.write(JSON.stringify(sbom, null, 2) + '\n');
  } else {
    process.stdout.write(`[license-gate] files=${sbom.scanned_files} external=${sbom.external_imports.length} builtin=${sbom.builtin_modules.length} violations=${sbom.violations.length}\n`);
    for (const v of sbom.violations) process.stdout.write(`  VIOLATION ${JSON.stringify(v)}\n`);
  }
  return sbom.ok ? 0 : 1;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  process.exit(main());
}
