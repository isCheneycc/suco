// The guard belongs to an in-flight send, so remounting an editor neither resets nor advances it.
// An empty editor may have no draft revision, including on attachment-only sends.
export class ComposerSend {
  private readonly submittedRev: number | null;
  private edited = false;

  constructor(rev: number | null) {
    this.submittedRev = rev;
  }

  onEdit() {
    this.edited = true;
  }

  canClear(currentRev: number | null) {
    return !this.edited && this.submittedRev === currentRev;
  }
}

// Native edits precede the next JS update callback. Capture them before
// unmount or send acknowledgement, unless the stored draft was moved/replaced.
// `docChanged` distinguishes real document edits from selection-only revision bumps.
export function createDraftRevision(
  nativeRevision: () => number,
  draftRevision: () => number | undefined,
  docChanged: () => boolean = () => true,
) {
  let savedNative: number | undefined;
  let savedDraft: number | undefined;
  return {
    markSaved() {
      savedNative = nativeRevision();
      savedDraft = draftRevision();
    },
    changed: () => nativeRevision() !== savedNative && docChanged(),
    capture(recordEdit: () => void) {
      if (nativeRevision() === savedNative) return;
      if (!docChanged()) {
        savedNative = nativeRevision();
        return;
      }
      if (draftRevision() === savedDraft) recordEdit();
    },
  };
}
