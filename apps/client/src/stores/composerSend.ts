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

// Native edits precede the next JS revision callback. Capture them before
// unmount or send acknowledgement, unless the stored draft was moved/replaced.
export function createDraftRevision(nativeRevision: () => number, draftRevision: () => number | undefined) {
  let savedNative: number | undefined;
  let savedDraft: number | undefined;
  return {
    markSaved() {
      savedNative = nativeRevision();
      savedDraft = draftRevision();
    },
    changed: () => nativeRevision() !== savedNative,
    capture(recordEdit: () => void) {
      if (nativeRevision() !== savedNative && draftRevision() === savedDraft) recordEdit();
    },
  };
}
