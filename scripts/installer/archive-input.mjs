import { RerError } from '@runeditrun/rer/errors';
import { PortabilityError } from '@runeditrun/rer/modules/portability';
import { fileRecords } from '@runeditrun/rer/modules/portability/files';
import { readLegacyArchive } from '@runeditrun/rer/modules/portability/format';

// Projection reads the original before the runner sees it. Keep validation
// failures on the same structured CLI door, without retrying a mutable path.
export async function* inputRecords({ path, legacyRecovery }) {
  try {
    yield* fileRecords(path, legacyRecovery?.acknowledged === true ? readLegacyArchive : undefined);
  } catch (error) {
    if (!(error instanceof PortabilityError)) throw error;
    const reason = error.code.split(':')[0];
    if (reason === 'legacy_archive_unverifiable') {
      throw new RerError('restore_refused', 'Restore refused (legacy_archive_unverifiable): version 1 metadata cannot be authenticated. Re-export from the original installation, or run rer import --legacy-v1 --acknowledge-unverified-metadata --input FILE --output exports/recovered-v2.rer in an empty installation.', 4);
    }
    const guidance = 'Keep the original archive. Re-export from the original installation with rer export --output exports/recovered.rer, then retry rer import --input exports/recovered.rer.';
    if (reason === 'archive_json') throw new RerError('invalid_archive', 'Restore refused: the archive is damaged or incomplete. ' + guidance, 2);
    const refused = error.status === 409;
    throw new RerError(refused ? 'restore_refused' : 'transfer_failed', `Restore refused (${reason}): archive verification failed. ${guidance}`, refused ? 4 : 1);
  }
}
