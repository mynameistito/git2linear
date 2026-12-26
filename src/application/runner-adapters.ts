import { Effect, flow, Predicate, Schema } from "effect";

import {
  IdentitySchema,
  ProjectSchema,
  RepositorySchema,
} from "../domain/reconciliation";
import type { GitHubClient } from "../providers/github";
import { ProviderFailureSchema } from "../providers/http";
import type { ProviderError, ProviderResult } from "../providers/http";
import type { LinearOperations } from "../providers/linear";
import { PersistenceError } from "./persistence-error";
import type {
  ReconciliationStore,
  RepositoryStatus,
  RunnerOptions,
} from "./runner";

export { ReconciliationError } from "./reconciliation-error";

const SummarySchema = Schema.Struct({
  alreadyConfigured: Schema.Number,
  created: Schema.Number,
  discovered: Schema.Number,
  failed: Schema.Number,
  manualActionRequired: Schema.Number,
  repaired: Schema.Number,
  skipped: Schema.Number,
});

export const CheckpointSchema = Schema.Struct({
  attempts: Schema.Number,
  change: Schema.Literals(["none", "created", "repaired"]),
  cursor: Schema.NullOr(Schema.String),
  index: Schema.Number,
  inventoryAttempts: Schema.optionalKey(Schema.Number),
  page: Schema.Number,
  phase: Schema.Literals(["repositories", "projects", "reconcile"]),
  projects: Schema.Array(ProjectSchema).pipe(Schema.mutable),
  providerFailure: Schema.optionalKey(ProviderFailureSchema),
  repositories: Schema.Array(RepositorySchema).pipe(Schema.mutable),
  summary: SummarySchema,
});

const StatusSchema = Schema.Struct({
  dryRun: Schema.optionalKey(Schema.Boolean),
  hookId: Schema.optionalKey(Schema.Number),
  manualActionRequired: Schema.Literal(true),
  outcome: Schema.Literals([
    "already-configured",
    "created",
    "repaired",
    "skipped",
    "failed",
  ]),
  ping: Schema.Literals(["not-requested", "accepted", "failed"]),
  pingDelivery: Schema.optionalKey(
    Schema.Literals(["verified", "failed", "pending"])
  ),
  plannedActions: Schema.optionalKey(Schema.Array(Schema.String)),
  pushProcessing: Schema.Literal("unverified"),
  reason: Schema.String,
  runId: Schema.optionalKey(Schema.String),
  supportedStateVerified: Schema.optionalKey(Schema.Boolean),
});

type EffectPort<T> = {
  [K in keyof T]: T[K] extends (...args: infer A) => Promise<infer R>
    ? (...args: A) => Effect.Effect<R, PersistenceError>
    : never;
};

/** Durable persistence operations. */
export type NativeStore = EffectPort<ReconciliationStore> & {
  readonly beginRun?: (runId: string) => void;
};

type ProviderPort<T> = {
  [K in keyof T]: T[K] extends (...args: infer A) => Promise<infer R>
    ? (...args: A) => Effect.Effect<R, PersistenceError>
    : never;
};

/** Native runner dependencies. */
export interface NativeOptions {
  github: ProviderPort<RunnerOptions["github"]>;
  linear: ProviderPort<RunnerOptions["linear"]>;
  store: NativeStore;
  owner: string;
  teamId: string;
  teamKey: string;
  endpoint?: string;
}

const promise = <T>(operation: string, run: () => Promise<T>) =>
  Effect.tryPromise({
    catch: () => new PersistenceError({ operation }),
    try: run,
  });

/** Adapt fixture persistence.
 * @param store - Promise based store.
 * @returns Native store.
 */
const legacyStore = (store: ReconciliationStore): NativeStore => ({
  identities: () => promise("identities", store.identities),
  intent: (id, kind) =>
    promise("intent", async () => await store.intent(id, kind)),
  record: (id, status) =>
    promise("record", async () => {
      await store.record(id, status);
    }),
  saveIdentity: (identity) =>
    promise("save-identity", async () => {
      await store.saveIdentity(identity);
    }),
});

/** Adapt fixture provider ports.
 * @param options - Promise based ports.
 * @returns Native dependencies.
 */
export const adaptLegacy = (options: RunnerOptions): NativeOptions => ({
  ...options,
  github: {
    createHook: (repo) =>
      promise(
        "github-create",
        async () => await options.github.createHook(repo)
      ),
    deliveries: (repo, id) =>
      promise(
        "github-deliveries",
        async () => await options.github.deliveries(repo, id)
      ),
    listHooks: (repo) =>
      promise("github-hooks", async () => await options.github.listHooks(repo)),
    listRepositoryPage: (page) =>
      promise(
        "github-page",
        async () => await options.github.listRepositoryPage(page)
      ),
    pingHook: (repo, id) =>
      promise(
        "github-ping",
        async () => await options.github.pingHook(repo, id)
      ),
    repairHook: (repo, id) =>
      promise(
        "github-repair",
        async () => await options.github.repairHook(repo, id)
      ),
  },
  linear: {
    attach: (input) =>
      promise("linear-attach", async () => await options.linear.attach(input)),
    create: (input) =>
      promise("linear-create", async () => await options.linear.create(input)),
    page: (cursor) =>
      promise("linear-page", async () => await options.linear.page(cursor)),
    rename: (id, name) =>
      promise(
        "linear-rename",
        async () => await options.linear.rename(id, name)
      ),
    verifyTeam: (id, key) =>
      promise(
        "linear-team",
        async () => await options.linear.verifyTeam(id, key)
      ),
  },
  store: legacyStore(options.store),
});

const result = <T>(
  effect: Effect.Effect<T, ProviderError>
): Effect.Effect<ProviderResult<T>> =>
  effect.pipe(
    Effect.match({
      onFailure: (error): ProviderResult<T> => ({ error, ok: false }),
      onSuccess: (value): ProviderResult<T> => ({ ok: true, value }),
    })
  );

/** Wire native provider ports.
 * @param github - GitHub operations.
 * @param linear - Linear operations.
 * @param store - Persistence operations.
 * @param owner - GitHub owner.
 * @param teamId - Linear team.
 * @param teamKey - Expected Linear team key.
 * @param endpoint - Native webhook endpoint.
 * @returns Native dependencies.
 */
export const nativeOptions = (
  github: GitHubClient["effects"],
  linear: LinearOperations,
  store: NativeStore,
  owner: string,
  teamId: string,
  teamKey: string,
  endpoint?: string
): NativeOptions => ({
  github: {
    createHook: (repo) => result(github.createHook(repo)),
    deliveries: (repo, id) => result(github.deliveries(repo, id)),
    listHooks: (repo) => result(github.listHooks(repo)),
    listRepositoryPage: (page) => result(github.listRepositoryPage(page)),
    pingHook: (repo, id) => result(github.pingHook(repo, id)),
    repairHook: (repo, id) => result(github.repairHook(repo, id)),
  },
  linear: {
    attach: (input) => result(linear.attach(input)),
    create: (input) => result(linear.create(input)),
    page: (cursor) => result(linear.page(cursor)),
    rename: (id, name) => result(linear.rename(id, name)),
    verifyTeam: (id, key) => result(linear.verifyTeam(id, key)),
  },
  endpoint,
  owner,
  store,
  teamId,
  teamKey,
});

interface StoragePort {
  readonly get: DurableObjectStorage["get"];
  readonly list: (options: { prefix: string }) => Promise<Map<string, unknown>>;
  readonly put: (
    key: string,
    value: string | typeof IdentitySchema.Type | RepositoryStatus
  ) => Promise<void>;
}

const decodeIdentity = flow(
  Schema.decodeUnknownEffect(IdentitySchema),
  Effect.mapError(() => new PersistenceError({ operation: "decode-identity" }))
);

interface Entry {
  identity: typeof IdentitySchema.Type;
  canonical: boolean;
}

// RunCoordinator serializes steps and this adapter owns all identity writes.
const identityStore = (
  storage: StoragePort
): Pick<NativeStore, "beginRun" | "identities" | "saveIdentity"> => {
  let activeRun: string | undefined;
  let cache: Map<string, Entry> | null = null;

  const identities = Effect.fn("Persistence.identities")(
    function* identities() {
      if (cache) {
        return Array.from(cache.values(), (entry) => entry.identity);
      }

      const values = yield* promise(
        "identities",
        async () => await storage.list({ prefix: "identity:" })
      );

      const decoded = new Map<string, Entry>();

      for (const [key, value] of values) {
        const identity = yield* decodeIdentity(value);

        const canonical =
          Predicate.isObject(value) &&
          Object.keys(value).length === Object.keys(identity).length;

        decoded.set(key, { canonical, identity });
      }

      cache = decoded;

      return Array.from(decoded.values(), (entry) => entry.identity);
    }
  );

  const saveIdentity: NativeStore["saveIdentity"] = Effect.fn(
    "Persistence.saveIdentity"
  )(function* saveIdentity(identity) {
    const value = yield* decodeIdentity(identity);
    const key = `identity:${value.repositoryId}`;
    const previous = cache?.get(key);

    if (
      previous?.canonical === true &&
      previous.identity.repositoryId === value.repositoryId &&
      previous.identity.projectId === value.projectId &&
      previous.identity.repositoryUrl === value.repositoryUrl
    ) {
      return;
    }

    // A rejected or interrupted put may already have committed.
    const snapshot = cache;
    cache = null;
    yield* promise("save-identity", async () => {
      await storage.put(key, value);
    });
    snapshot?.set(key, { canonical: true, identity: value });
    cache = snapshot;
  });

  return {
    beginRun(runId) {
      if (activeRun !== runId) {
        activeRun = runId;
        cache = null;
      }
    },
    identities,
    saveIdentity,
  };
};

/** Adapt durable storage.
 * @param storage - Durable storage.
 * @returns Persistence operations.
 */
export const nativePersistenceService = (
  storage: StoragePort
): NativeStore => ({
  ...identityStore(storage),
  intent: Effect.fn("Persistence.intent")(function* intent(id, kind) {
    const key = `intent:${id}:${kind}`;
    const found = yield* promise("intent", async () => await storage.get(key));

    if (found !== undefined) {
      return yield* Schema.decodeUnknownEffect(Schema.String)(found).pipe(
        Effect.mapError(
          () => new PersistenceError({ operation: "decode-intent" })
        )
      );
    }

    const value = crypto.randomUUID();
    yield* promise("intent", async () => {
      await storage.put(key, value);
    });

    return value;
  }),
  record: Effect.fn("Persistence.record")(function* record(
    id,
    status: RepositoryStatus
  ) {
    const value = yield* Schema.decodeUnknownEffect(StatusSchema)(status).pipe(
      Effect.mapError(
        () => new PersistenceError({ operation: "decode-status" })
      )
    );

    yield* promise("record", async () => {
      await storage.put(`repository:${value.runId}:${id}`, value);
    });
  }),
});
