import type { ArchivePolicy, Manifest, Part, Closing } from '@runeditrun/rer/internal/modules/portability/index.mjs';
declare const policy: ArchivePolicy;
export default policy;

type ArchiveRecord = Manifest | Part | Closing;
/** Both passes must verify the original. Returns its closing record only when projected. */
export function projectArchive(
  read: () => Iterable<ArchiveRecord> | AsyncIterable<ArchiveRecord>,
  write: (record: ArchiveRecord) => void | Promise<void>,
): Promise<Closing | undefined>;

/** Project an already verified archive onto current installation-local exclusions. */
export function restoreArchive(records: ArchiveRecord[]): Promise<ArchiveRecord[]>;
