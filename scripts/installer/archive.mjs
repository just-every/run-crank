import { mkdtemp, rm } from 'node:fs/promises';
import { createWriteStream } from 'node:fs';
import { join, relative } from 'node:path';
import { tmpdir } from 'node:os';
import { pipeline } from 'node:stream/promises';
import { localPortability } from '@runeditrun/rer/portability';
import { inputRecords } from './archive-input.mjs';
import { planAuthorityProjection, projectAuthority } from '../../src/crank/archive-authority.mjs';

const native = localPortability({ database: 'foundation', policyModule: 'src/crank/archive-policy.mjs', transient: ['local runtime caches and logs'] });

export const portability = {
  ...native,
  async import(context) {
    const plan = await planAuthorityProjection(inputRecords(context));
    if (!plan) return native.import(context);
    const dir = await mkdtemp(join(tmpdir(), 'crank-restore-'));
    try {
      const path = join(dir, 'archive.rer');
      async function* lines() {
        for await (const record of projectAuthority(plan, inputRecords(context))) yield JSON.stringify(record) + '\n';
      }
      await pipeline(lines(), createWriteStream(path, { flags: 'wx', mode: 0o600 }), { signal: context.signal });
      const receipt = await native.import({ ...context, path });
      return { ...receipt, input: relative(context.root, context.path), ...(plan.manifest.version === 2 && { sourceArchiveHash: plan.fingerprint }) };
    } finally { await rm(dir, { recursive: true, force: true }); }
  },
};
