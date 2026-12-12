import { createHash } from "node:crypto";
import type { ActorRef } from "./schemas.js";
import type { EventLedger } from "./ledger.js";
import {
  composeContextPack,
  renderContextPackForWorker,
  DEFAULT_CONTEXT_CONFIG,
  type ContextCompositionOptions,
  type ContextConfig,
  type ContextPack,
  type ContextTaskClass,
  type ContextStrategy,
} from "./context.js";

/**
 * Material the bridge needs to build a ContextPack. The portable core
 * cannot reach into the filesystem, so a host adapter is responsible for
 * filling these fields from the live workspace, the ledger, the rules
 * catalog, and the architecture docs.
 */
export interface ContextBridgeSource {
  files: ContextCompositionOptions["fileContents"];
  symbols: ContextCompositionOptions["selectedSymbols"];
  history: ContextCompositionOptions["historyEvents"];
  rules: ContextCompositionOptions["rules"];
  architectureDocs: ContextCompositionOptions["architectureDocs"];
  skills: ContextCompositionOptions["skills"];
}

/**
 * Compute a ContextPack for one Work and persist the selection as a
 * `context.pack-selected` event. The pack itself is returned to the
 * caller (currently Crew) which can carry it into the worker or store
 * it to the worker; the event carries the content digest and shape. Replay
 * can identify the selected bytes if the pack is retained by the host.
 */
export class ContextBridge {
  readonly #ledger: EventLedger;
  readonly #source: ContextBridgeSource;
  readonly #config: ContextConfig;
  readonly #idFactory: () => string;
  readonly #now: () => Date;

  constructor(options: ContextBridgeOptions) {
    this.#ledger = options.ledger;
    this.#source = options.source;
    this.#config = options.config ?? DEFAULT_CONTEXT_CONFIG;
    this.#idFactory = options.idFactory ?? (() => globalThis.crypto.randomUUID());
    this.#now = options.now ?? (() => new Date());
  }

  /**
   * Build a ContextPack for the given Work, persist it, and return it.
   * The returned pack has the full fragment list; the event records
   * only the identity and shape.
   */
  async select(input: {
    work: import("./schemas.js").WorkContract;
    taskId: string;
    attemptId: string;
    streamId: string;
    actor: ActorRef;
  }): Promise<ContextPack> {
    const pack = composeContextPack(
      input.work,
      input.taskId,
      input.attemptId,
      {
        fileContents: this.#source.files,
        selectedSymbols: this.#source.symbols,
        historyEvents: this.#source.history,
        rules: this.#source.rules,
        architectureDocs: this.#source.architectureDocs,
        skills: this.#source.skills,
      },
      this.#config,
      this.#now,
    );
    const digest = packDigest(pack);
    await this.#ledger.append({
      id: `event:context:${this.#idFactory()}`,
      schemaVersion: 1,
      type: "context.pack-selected",
      streamId: input.streamId,
      workId: input.work.id,
      taskId: input.taskId,
      attemptId: input.attemptId,
      actor: { id: input.actor.id, kind: "automation" },
      occurredAt: this.#now().toISOString(),
      recordedAt: this.#now().toISOString(),
      evidence: [],
      payload: {
        packId: pack.id,
        digest,
        taskClass: pack.taskClass as ContextTaskClass,
        strategy: pack.strategy as ContextStrategy,
        totalTokens: pack.totalTokens,
        fragmentCount: pack.fragments.length,
        markers: pack.markers,
      },
    } as Parameters<EventLedger["append"]>[0]);
    return pack;
  }
}

export interface ContextBridgeOptions {
  ledger: EventLedger;
  source: ContextBridgeSource;
  config?: ContextConfig;
  idFactory?: () => string;
  now?: () => Date;
}

/** Binds the exact serialized pack handed to the provider, not just its shape. */
function packDigest(pack: ContextPack): string {
  return `sha256:${createHash("sha256").update(renderContextPackForWorker(pack)).digest("hex")}`;
}
