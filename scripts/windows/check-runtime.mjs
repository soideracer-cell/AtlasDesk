import assert from 'node:assert/strict';
import { readFile, realpath } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { join, relative, isAbsolute, sep } from 'node:path';
import process from 'node:process';
import { pathToFileURL } from 'node:url';

const root = await realpath(process.argv[2]);
const metadata = join(root, 'server', 'package.json');
const require = createRequire(metadata);
const { dependencies } = JSON.parse(await readFile(metadata, 'utf8'));
for (const name of Object.keys(dependencies)) {
  const entry = name === '@modelcontextprotocol/sdk' ? name + '/server/mcp.js' : name;
  const path = relative(root, await realpath(require.resolve(entry)));
  assert(!isAbsolute(path) && path !== '..' && !path.startsWith('..' + sep), name);
}
const sharp = require('sharp');
const image = await sharp({ create: { width: 1, height: 1, channels: 3, background: '#ffffff' } })
  .png()
  .toBuffer();
assert(image.length > 0);
for (const filename of ['app', 'mcp/tools'].map((entry) => `server/dist/${entry}.js`)) {
  await import(pathToFileURL(join(root, filename)).href);
}
