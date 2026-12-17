import { mkdtemp, open, rm } from 'node:fs/promises';
import { dirname, join, relative } from 'node:path';
import { fileRecords } from '@runeditrun/rer/modules/portability/files';
import { PortabilityError } from '@runeditrun/rer/modules/portability';
import { RerError } from '@runeditrun/rer/errors';
import { projectArchive } from '../../src/crank/archive-policy.mjs';

async function* verifiedRecords({ path, signal }) {
  try {
    for await (const record of fileRecords(path)) {
      signal?.throwIfAborted();
      yield record;
    }
  } catch (error) {
    if (error.message === 'archive_json') throw new RerError('invalid_archive', 'Restore refused: invalid archive JSON.', 2);
    if (!(error instanceof PortabilityError)) throw error;
    const refused = error.status === 409;
    throw new RerError(refused ? 'restore_refused' : 'transfer_failed', 'Archive verification failed (' + error.code.split(':')[0] + ').', refused ? 4 : 1);
  }
}

// rer loads the default policy but does not call Crank's Data v2 projection.
// Keep the source intact and let the ordinary importer verify and stage the
// projected file with the same destination, later journal and safety checks.
export async function restoreFile(context, restore) {
  const { root, store } = context, input = relative(root, context.path);
  let directory, file, projected;
  try {
    const original = await projectArchive(() => verifiedRecords(context), async record => {
      if (!file) {
        // The runner already secured this command's private directory.
        directory = await mkdtemp(join(dirname(store.logPath), 'crank-restore-'));
        projected = join(directory, 'archive.rer');
        file = await open(projected, 'wx', 0o600);
      }
      await file.writeFile(JSON.stringify(record) + '\n');
    }).finally(() => file?.close());
    if (!original) return await restore(context);
    const receipt = await restore({ ...context, path: projected });
    return { ...receipt, input, normalizedArchiveHash: receipt.archiveHash, normalizedContentHash: receipt.contentHash,
      archiveHash: original.archiveHash, contentHash: original.contentHash };
  } catch (error) {
    // A runner refusal may include a retry command. Keep the actual input path.
    if (projected && error instanceof RerError) error.message = error.message.replace(relative(root, projected), () => input);
    throw error;
  } finally {
    if (directory) await rm(directory, { recursive: true, force: true });
  }
}
