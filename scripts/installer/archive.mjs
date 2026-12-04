import { mkdtemp, rm } from 'node:fs/promises';
import { createWriteStream } from 'node:fs';
import { join, relative } from 'node:path';
import { tmpdir } from 'node:os';
import { pipeline } from 'node:stream/promises';
import { localPortability } from '@runeditrun/rer/portability';
import { fileRecords } from '@runeditrun/rer/internal/modules/portability/files.mjs';
import { planAuthorityProjection, projectAuthority } from '../../src/crank/archive-authority.mjs';

const native = localPortability({ database: 'foundation', policyModule: 'src/crank/archive-policy.mjs', transient: ['local runtime caches and logs'] });

export const portability = {
  ...native,
  async import(context) {
    if (context.legacyRecovery) return native.import(context);
    const plan = await planAuthorityProjection(fileRecords(context.path));
    if (!plan) return native.import(context);
    const dir = await mkdtemp(join(tmpdir(), 'crank-restore-'));
    try {
      const path = join(dir, 'archive.rer');
      async function* lines() {
        for await (const record of projectAuthority(plan, fileRecords(context.path))) yield JSON.stringify(record) + '\n';
      }
      await pipeline(lines(), createWriteStream(path, { flags: 'wx', mode: 0o600 }), { signal: context.signal });
      const receipt = await native.import({ ...context, path });
      return { ...receipt, input: relative(context.root, context.path), sourceArchiveHash: plan.sourceHash };
    } finally { await rm(dir, { recursive: true, force: true }); }
  },
};
