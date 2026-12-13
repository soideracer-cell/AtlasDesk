import { readFile } from 'node:fs/promises';
import { z } from 'zod';

export const serverVersion = z
  .object({ version: z.string().min(1).max(64) })
  .parse(JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'))).version;
