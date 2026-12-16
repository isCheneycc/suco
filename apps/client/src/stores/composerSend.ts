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
