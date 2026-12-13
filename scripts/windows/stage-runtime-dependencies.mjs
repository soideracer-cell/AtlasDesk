import assert from 'node:assert/strict';
import { cp, lstat, mkdir, readFile, realpath } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, sep } from 'node:path';
import process from 'node:process';

const work = await realpath(process.argv[2]);
const output = process.argv[3];
const sourceModules = join(work, 'node_modules');
const found = new Set();
const developmentFolders = new Set([
  'test',
  'tests',
  '__tests__',
  'benchmark',
  'benchmarks',
  'coverage',
]);
const within = (root, path) => {
  const name = relative(root, path);
  return !isAbsolute(name) && name !== '..' && !name.startsWith('..' + sep);
};
const manifest = async (directory) =>
  JSON.parse(await readFile(join(directory, 'package.json'), 'utf8'));

async function resolvePackage(from, name) {
  assert(/^(?:@[a-z0-9._-]+\/)?[a-z0-9._-]+$/i.test(name) && !name.includes('..'));
  for (let current = from; within(work, current); current = dirname(current)) {
    if (current.endsWith(sep + 'node_modules')) continue;
    const candidate = join(current, 'node_modules', name);
    try {
      const meta = await lstat(join(candidate, 'package.json'));
      if (!meta.isFile() || !within(sourceModules, await realpath(candidate)))
        throw new Error('Production dependency is not a physical installed package: ' + name);
      return candidate;
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
  }
}

async function walk(directory) {
  const info = await manifest(directory);
  const optional = new Set(Object.keys(info.optionalDependencies ?? {}));
  for (const [name, spec] of Object.entries({
    ...info.peerDependencies,
    ...info.dependencies,
    ...info.optionalDependencies,
  })) {
    if (name === '@atlasdesk/shared' && spec.startsWith('workspace:')) continue;
    if (info.peerDependenciesMeta?.[name]?.optional) optional.add(name);
    const dependency = await resolvePackage(directory, name);
    if (!dependency) {
      if (optional.has(name)) continue;
      throw new Error('Missing production dependency: ' + name);
    }
    if (found.has(dependency)) continue;
    found.add(dependency);
    await walk(dependency);
  }
}
await walk(join(work, 'server'));
await mkdir(output, { recursive: true });
for (const packageRoot of [...found].sort((a, b) => a.length - b.length)) {
  const target = join(output, relative(sourceModules, packageRoot));
  const metadata = await manifest(packageRoot);
  const entryPoints = JSON.stringify({
    main: metadata.main,
    exports: metadata.exports,
    bin: metadata.bin,
  });
  await cp(packageRoot, target, {
    recursive: true,
    verbatimSymlinks: true,
    filter: (path) => {
      const first = relative(packageRoot, path).split(sep)[0];
      if (first === 'node_modules') return false;
      return !developmentFolders.has(first) || entryPoints.includes(first + '/');
    },
  });
}
process.stdout.write('Staged production packages: ' + found.size + '\n');
