/**
 * What the Linear events ingest persists, and who may write it.
 *
 *   {prefix}/buffer.bin               the ring buffer (buffer.ts). Sealed.
 *   {prefix}/webhooks-<event>.bin     subscriptions to one event type. Sealed.
 *   {prefix}/lease.json               which process reads Linear. Plain.
 *
 * `{prefix}` is `linear-events/<slug>` by default, in strad's shared state
 * bucket. Everything sealed is under the mount's own key with magic `LNE1`.
 *
 * ONE WRITER, by the shared `Lease`: the newest process claims it, a write
 * conflict is settled by it, and a superseded process takes it back once the
 * owner's heartbeat is stale. The rules are the Gmail source's.
 */
import {
  Lease,
  open,
  PreconditionFailed,
  seal,
  type BlobStore,
  type LeaseView,
  type SealFormat,
} from "./state-store.js";
import type { BufferDoc } from "./buffer.js";
import { REGISTRY_OBJECT, type RegistryStore } from "./webhook/registry.js";

export { LEASE_CHECK_MS, type LeaseView } from "./state-store.js";

const FORMAT: SealFormat = {
  magic: "LNE1",
  what: "a sealed Linear events object",
  keyVariable: "LINEAR_EVENTS_STATE_ENCRYPTION_KEY",
  recovery:
    "Restore the previous key, or delete the object: the next boot starts an empty buffer from now, and recovers " +
    "nothing older.",
};

export class SupersededError extends Error {
  constructor() {
    super(
      "Another process has taken over this mount's Linear events (a newer deploy, or a second replica). This one " +
        "has stopped polling Linear and writing the buffer.",
    );
    this.name = "SupersededError";
  }
}

export class EventsStore {
  private bufferGeneration: string | null | undefined;
  private readonly leaseHolder: Lease;

  constructor(
    private readonly blobs: BlobStore,
    private readonly key: Buffer,
    private readonly prefix: string,
    clock: () => number = Date.now,
  ) {
    this.leaseHolder = new Lease(blobs, this.name("lease.json"), { clock });
  }

  private name(suffix: string): string {
    return `${this.prefix}/${suffix}`;
  }

  get superseded(): boolean {
    return this.leaseHolder.superseded;
  }

  get lease(): LeaseView {
    return this.leaseHolder.view;
  }

  async claimLease(): Promise<void> {
    await this.leaseHolder.claim();
  }

  async checkLease(force = false): Promise<boolean> {
    return this.leaseHolder.check(force);
  }

  async reclaimIfStale(staleAfterMs: number): Promise<boolean> {
    return this.leaseHolder.reclaimIfStale(staleAfterMs);
  }

  /**
   * One event type's subscriptions, as the webhook engine's store. The engine
   * keeps one registry and knows nothing of event types, and this source has
   * three, so each type gets an engine and a registry object of its own.
   */
  registryFor(eventType: string): RegistryStore {
    const named = (suffix: string) =>
      suffix === REGISTRY_OBJECT ? suffix.replace(/\.bin$/, `-${eventType}.bin`) : suffix;
    return {
      readDoc: (suffix) => this.readDoc(named(suffix)),
      writeDoc: (suffix, doc, ifGeneration) => this.writeDoc(named(suffix), doc, ifGeneration),
    };
  }

  private async readDoc<T>(suffix: string): Promise<{ doc: T | null; generation: string | null }> {
    const name = this.name(suffix);
    const blob = await this.blobs.read(name);
    if (!blob) return { doc: null, generation: null };
    return {
      doc: JSON.parse(open(this.key, name, blob.data, FORMAT).toString("utf8")) as T,
      generation: blob.generation,
    };
  }

  private async writeDoc(suffix: string, doc: unknown, ifGeneration: string | null): Promise<string> {
    const name = this.name(suffix);
    return this.blobs.write(name, seal(this.key, name, Buffer.from(JSON.stringify(doc)), FORMAT), ifGeneration);
  }

  async readBuffer(): Promise<BufferDoc | null> {
    const { doc, generation } = await this.readDoc<BufferDoc>("buffer.bin");
    this.bufferGeneration = generation;
    return doc;
  }

  /**
   * Conditional. On a conflict, when this process still holds the lease, the
   * other writer's document is folded in by `merge` and written once more.
   */
  async writeBuffer(doc: BufferDoc, merge: (theirs: BufferDoc) => BufferDoc): Promise<void> {
    if (this.superseded) throw new SupersededError();
    const name = this.name("buffer.bin");
    const sealed = (d: BufferDoc) => seal(this.key, name, Buffer.from(JSON.stringify(d)), FORMAT);
    try {
      this.bufferGeneration = await this.blobs.write(name, sealed(doc), this.bufferGeneration);
    } catch (err) {
      if (!(err instanceof PreconditionFailed)) throw err;
      if (!(await this.checkLease(true))) throw new SupersededError();
      const theirs = await this.readBuffer();
      this.bufferGeneration = await this.blobs.write(name, sealed(theirs ? merge(theirs) : doc), this.bufferGeneration);
    }
  }
}
