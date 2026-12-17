import fs from "node:fs";
import express from "express";
import cors from "cors";
import rateLimit from "express-rate-limit";
import pg from "pg";
import {
  AppsV1Api,
  CoreV1Api,
  CustomObjectsApi,
  KubeConfig,
} from "@kubernetes/client-node";

/**
 * Express application that exposes the cluster snapshot consumed by the React visualization.
 */
const app = express();
const port = process.env.PORT || 8080;

app.set("trust proxy", 1);
app.use(cors());
app.use(express.json());

/** Proxies/CDNs must not cache snapshot or operator-status — demo query params must always hit origin. */
app.use((req, res, next) => {
  const p = req.path ?? "";
  if (p.includes("snapshot") || p.includes("operator-status")) {
    res.setHeader(
      "Cache-Control",
      "private, no-store, no-cache, must-revalidate",
    );
  }
  next();
});

/**
 * Service information tracked in the snapshot. Derived from known deployments or manual POSTs.
 */
type ServiceStatus = {
  id: string;
  name: string;
  description: string;
  lastUpdated: string;
  status?: "available" | "degraded" | "unavailable";
  availableReplicas?: number;
  message?: string;
};

/**
 * Aggregated snapshot shared with the frontend.
 */
type ClusterSnapshot = {
  clusterName: string;
  updatedAt: string;
  services: ServiceStatus[];
};

/**
 * In-memory store that keeps the latest cluster snapshot. All pollers and API handlers interact with
 * this store so the frontend can always pull a single coherent object.
 */
class SnapshotStore {
  private clusterName: string;
  private services = new Map<string, ServiceStatus>();

  constructor(clusterName: string) {
    this.clusterName = clusterName;
  }

  public setClusterName(name: string) {
    this.clusterName = name;
  }

  public getSnapshot(): ClusterSnapshot {
    return {
      clusterName: this.clusterName,
      updatedAt: new Date().toISOString(),
      services: Array.from(this.services.values()).sort((a, b) =>
        a.name.localeCompare(b.name),
      ),
    };
  }

  public replaceSnapshot(partial: Partial<ClusterSnapshot>) {
    if (partial.clusterName) {
      this.clusterName = partial.clusterName;
    }

    this.services.clear();
    partial.services?.forEach((service) => {
      const status: ServiceStatus = {
        ...service,
        lastUpdated: service.lastUpdated ?? new Date().toISOString(),
      };
      this.services.set(status.id, status);
    });
  }

  public upsertService(service: ServiceStatus) {
    this.services.set(service.id, service);
  }

  public removeService(id: string) {
    this.services.delete(id);
  }
}

const snapshotStore = new SnapshotStore(process.env.CLUSTER_NAME || "playground");

let triggerDeploymentPoll: (() => Promise<void>) | null = null;
let kubeConfigRef: KubeConfig | null = null;

/**
 * Helper used by refresh endpoints/query params to run the deployment poller synchronously on demand.
 */
const runRefreshPollers = async () => {
  if (triggerDeploymentPoll) {
    await triggerDeploymentPoll();
  }
};

app.get("/healthz", (_req, res) => {
  res.json({ status: "ok" });
});

/**
 * Route helper that allows us to serve the visualization backend under multiple URL prefixes
 * (e.g. /snapshot locally and /visualization/api/snapshot behind the public ingress).
 */
const snapshotPaths = ["/snapshot", "/visualization-shop/api/snapshot"];
const snapshotPostPaths = ["/snapshot", "/visualization-shop/api/snapshot"];
const snapshotRefreshPaths = [
  "/snapshot/refresh",
  "/visualization-shop/api/snapshot/refresh",
];

const operatorStatusPaths = [
  "/operator-status",
  "/visualization-shop/api/operator-status",
];

/**
 * Return the current snapshot. Optional `?refresh=1` forces pollers to run before responding.
 */
app.get(snapshotPaths, async (req, res) => {
  if (req.query.sharableVisualizationMock === "true") {
    res.json({
      ...mockSharableVisualizationSnapshot,
      updatedAt: new Date().toISOString(),
    });
    return;
  }
  if (
    req.query.queueSplittingMock === "true" ||
    req.query.chatSplittingMock === "true" ||
    req.query.multipleSessionMock === "true" ||
    req.query.dbBranchMock === "true" ||
    req.query.ciRunnerMock === "true" ||
    req.query.previewSyncMock === "true"
  ) {
    res.json(mockSnapshot);
    return;
  }
  try {
    const wantsRefresh =
      req.query.refresh === "1" || req.query.refresh === "true";
    if (wantsRefresh) {
      await runRefreshPollers();
    }
    res.json(snapshotStore.getSnapshot());
  } catch (error) {
    console.error(
      "Snapshot retrieval failed",
      error instanceof Error ? error.message : error,
    );
    res.status(500).json({
      error:
        error instanceof Error
          ? error.message
          : "Failed to retrieve snapshot. See server logs for details.",
    });
  }
});

/**
 * Replace the snapshot with user-provided data (handy for demos without a real cluster).
 */
app.post(snapshotPostPaths, (req, res) => {
  const body = req.body as Partial<ClusterSnapshot>;
  snapshotStore.replaceSnapshot(body);
  res.json(snapshotStore.getSnapshot());
});

/**
 * Force both pollers to run and return the updated snapshot.
 */
app.post(snapshotRefreshPaths, async (_req, res) => {
  try {
    await runRefreshPollers();
    res.json(snapshotStore.getSnapshot());
  } catch (error) {
    console.error(
      "Snapshot refresh failed",
      error instanceof Error ? error.message : error,
    );
    res.status(500).json({
      error:
        error instanceof Error
          ? error.message
          : "Failed to refresh snapshot. See server logs for details.",
    });
  }
});

/**
 * Rich session data from the mirrord operator's MirrordClusterSession CRD.
 */
type OperatorSession = {
  sessionId: string;
  target: {
    kind: string;
    name: string;
    container?: string | undefined;
    apiVersion?: string | undefined;
  };
  namespace: string;
  owner: {
    username: string;
    k8sUsername: string;
    hostname: string;
  };
  branchName?: string | undefined;
  /** Session key (`spec.key`): the `mirrord-session` baggage value the session's HTTP filter matches. */
  key?: string | undefined;
  createdAt: string;
  connectedAt?: string | undefined;
  durationSeconds?: number | undefined;
  copyTarget?: {
    scaleDown: boolean;
    copyPodName?: string | undefined;
    originalTargetDeployment?: string | undefined;
  } | undefined;
};

type KafkaEphemeralTopic = {
  topicName: string;
  sessionId: string;
  clientConfig: string;
  topicType: "Filtered" | "Fallback";
};

type SqsEphemeralQueue = {
  queueName: string;
  originalQueueName: string;
  sessionId: string;
  consumer: string;
  jqFilter?: string;
};

/** Ephemeral RabbitMQ queues observed on consumer pods during mirrord queue splitting. */
type RmqEphemeralQueue = {
  queueName: string;
  originalQueueName: string;
  sessionId: string;
  consumer: string;
  queueType: "Filtered" | "Fallback";
};

/** Ephemeral Temporal task queues from mirrord Temporal splitting. */
type TemporalEphemeralQueue = {
  queueName: string;
  originalQueueName: string;
  sessionId: string;
  consumer: string;
  queueType: "Filtered" | "Fallback";
};

/**
 * One split queue parsed from a MirrordClusterSplitSession CR
 * (queues.mirrord.metalbear.co/v1). The operator records every queue-splitting
 * session in this single CRD regardless of broker kind (kafka, sqs, rmq,
 * googlePubSub, azureServiceBus, redisPubSub, temporal, bullMq); the legacy
 * per-kind CRs (MirrordSqsSession, MirrordRMQSession, MirrordKafkaEphemeralTopic)
 * are no longer written by current operator versions.
 */
type SplitSessionQueue = {
  kind: string;
  queueId: string;
  sessionId: string;
  /** Target workload consuming the queue. */
  consumer: string;
  namespace: string;
  jqFilter?: string;
  /** Original queue/topic name (or URL) -> ephemeral mirrord name for this session. */
  nameMappings: Record<string, string>;
  /** Env vars the operator rewrites on the consumer workload. */
  envVarNames: string[];
};

type PgBranchDatabase = {
  name: string;
  namespace: string;
  branchId: string;
  targetDeployment: string;
  copyMode: string;
  postgresVersion: string;
  phase: string;
  expireTime?: string;
  connectionUrl?: string;
  owners: { username: string; k8sUsername: string; hostname: string }[];
};

type PreviewSession = {
  name: string;
  namespace: string;
  key: string;
  target: {
    kind: string;
    name: string;
    container: string;
  };
  image: string;
  ttlSecs: number;
  phase: string;
  podName?: string;
  failureMessage?: string;
  startedAt?: string;
  /** Who created the preview. An email username is cut at the "@". */
  owner?: string;
  /** Set only for `mirrord preview sync` previews: the pod runs code synced from a local machine. */
  sync?: PreviewSyncStatus;
};

/** Code sync state of a `mirrord preview sync` preview, from the PreviewSession spec and status. */
type PreviewSyncStatus = {
  /** True while the `mirrord preview sync` CLI is connected. The preview keeps running without it. */
  cliAttached: boolean;
  /** Number of syncs applied so far. */
  generation?: number;
  lastSyncedAt?: string;
  /** State of the app process in the pod, for example "running". */
  appState?: string;
  /** Directories in the pod that receive the synced files. */
  remotePaths: string[];
};

type OperatorStatusResponse = {
  sessions: OperatorSession[];
  sessionCount: number;
  kafkaTopics: KafkaEphemeralTopic[];
  sqsQueues: SqsEphemeralQueue[];
  rmqQueues: RmqEphemeralQueue[];
  temporalQueues?: TemporalEphemeralQueue[];
  /** Split queues of broker kinds the UI has no dedicated section for yet
   * (googlePubSub, azureServiceBus, redisPubSub, bullMq). */
  otherQueueSplits?: SplitSessionQueue[];
  pgBranches: PgBranchDatabase[];
  previewSessions: PreviewSession[];
  fetchedAt: string;
};

/**
 * Query MirrordClusterSession custom resources from the operator CRD.
 * Returns structured session data including user, target, and timing info.
 */
const fetchOperatorSessions = async (
  kubeConfig: KubeConfig,
): Promise<OperatorSession[]> => {
  const customApi = kubeConfig.makeApiClient(CustomObjectsApi);
  const coreApi = kubeConfig.makeApiClient(CoreV1Api);
  const result = await customApi.listClusterCustomObject({
    group: "mirrord.metalbear.co",
    version: "v1alpha",
    plural: "mirrordclustersessions",
  });

  const body = result as { items?: Array<Record<string, unknown>> };
  const items = body.items ?? [];
  const now = Date.now();

  const sessions: OperatorSession[] = [];

  for (const item of items) {
    const metadata = (item.metadata ?? {}) as Record<string, unknown>;
    const spec = (item.spec ?? {}) as Record<string, unknown>;
    const status = (item.status ?? {}) as Record<string, unknown>;
    const target = (spec.target ?? {}) as Record<string, unknown>;
    const owner = (spec.owner ?? {}) as Record<string, unknown>;
    const jiraMetrics = (spec.jiraMetrics ?? {}) as Record<string, unknown>;
    const specCopyTarget = spec.copyTarget as Record<string, unknown> | undefined;
    const statusCopyTarget = status.copyTarget as Record<string, unknown> | undefined;

    const createdAt =
      (metadata.creationTimestamp as string) ?? new Date().toISOString();
    const connectedAt = status.connectedTimestamp as string | undefined;

    const createdMs = new Date(createdAt).getTime();
    const durationSeconds = Math.floor((now - createdMs) / 1000);

    let copyTarget: OperatorSession["copyTarget"];
    if (specCopyTarget) {
      const copyPodName = (statusCopyTarget?.name as string) ?? (target.name as string);
      const ns = (spec.namespace as string) ?? "default";
      let originalTargetDeployment: string | undefined;
      try {
        const pod = await coreApi.readNamespacedPod({ name: copyPodName, namespace: ns });
        const annotation = pod?.metadata?.annotations?.["operator.metalbear.co/copy-target-state"];
        if (annotation) {
          const parsed = JSON.parse(annotation);
          originalTargetDeployment = parsed?.spec?.target?.deployment as string | undefined;
        }
      } catch (err) {
        console.warn(`Failed to read copy pod ${copyPodName} in ${ns}:`, (err as Error).message ?? err);
      }
      copyTarget = {
        scaleDown: Boolean(specCopyTarget.scaledown),
        copyPodName,
        originalTargetDeployment,
      };
    }

    sessions.push({
      sessionId: (metadata.name as string) ?? "unknown",
      target: {
        kind: (target.kind as string) ?? "Unknown",
        name: (target.name as string) ?? "unknown",
        container: target.container as string | undefined,
        apiVersion: target.apiVersion as string | undefined,
      },
      namespace: (spec.namespace as string) ?? "default",
      owner: {
        username: (owner.username as string) ?? "unknown",
        k8sUsername: (owner.k8sUsername as string) ?? "unknown",
        hostname: (owner.hostname as string) ?? "unknown",
      },
      branchName: jiraMetrics.branchName as string | undefined,
      key: spec.key as string | undefined,
      createdAt,
      connectedAt,
      durationSeconds: Number.isFinite(durationSeconds)
        ? durationSeconds
        : undefined,
      copyTarget,
    });
  }

  return sessions;
};

/**
 * Legacy Kafka split topics (MirrordKafkaTopicsConsumer flow).
 */
const fetchLegacyKafkaEphemeralTopics = async (
  kubeConfig: KubeConfig,
): Promise<KafkaEphemeralTopic[]> => {
  const customApi = kubeConfig.makeApiClient(CustomObjectsApi);
  try {
    const result = await customApi.listClusterCustomObject({
      group: "queues.mirrord.metalbear.co",
      version: "v1alpha",
      plural: "mirrordkafkaephemeraltopics",
    });
    const body = result as { items?: Array<Record<string, unknown>> };
    const items = body.items ?? [];

    return items.map((item) => {
      const metadata = (item.metadata ?? {}) as Record<string, unknown>;
      const spec = (item.spec ?? {}) as Record<string, unknown>;
      const labels = (metadata.labels ?? {}) as Record<string, string>;

      const topicName = (spec.name as string) ?? "unknown";
      return {
        topicName,
        sessionId: labels["operator.metalbear.co/session-id"] ?? "unknown",
        clientConfig: (spec.clientConfig as string) ?? "unknown",
        topicType: topicName.includes("-fallback-") ? "Fallback" as const : "Filtered" as const,
      };
    });
  } catch (err) {
    console.warn(
      "Failed to list MirrordKafkaEphemeralTopics:",
      err instanceof Error ? err.message : err,
    );
    return [];
  }
};

const kafkaTopicTypeFromName = (topicName: string): KafkaEphemeralTopic["topicType"] =>
  topicName.includes("-fallback-") ? "Fallback" : "Filtered";

/**
 * Kafka split topics from MirrordSplitConfig sessions (operator >= 3.170).
 * Reads MirrordClusterSplitSession; filtered topics from status.tmpResources,
 * fallback topics from the target pod's patched KAFKA_TOPIC env.
 */
/**
 * List MirrordClusterSplitSession CRs and flatten them into one entry per split
 * queue, across all broker kinds. Ephemeral names live in kind-specific maps on
 * `status.ready.tmpResources` (`queue` for RMQ, `topic` for Kafka, `subscription`
 * for SQS, `channel` for pub/sub brokers, `taskQueue` for task queues); only the
 * maps relevant to the queue's kind are populated, so all are merged blindly.
 */
const fetchClusterSplitQueues = async (
  kubeConfig: KubeConfig,
): Promise<SplitSessionQueue[]> => {
  const customApi = kubeConfig.makeApiClient(CustomObjectsApi);
  const out: SplitSessionQueue[] = [];

  let items: Array<Record<string, unknown>> = [];
  try {
    const result = await customApi.listClusterCustomObject({
      group: "queues.mirrord.metalbear.co",
      version: "v1",
      plural: "mirrordclustersplitsessions",
    });
    const body = result as { items?: Array<Record<string, unknown>> };
    items = body.items ?? [];
  } catch (err) {
    console.warn(
      "Failed to list MirrordClusterSplitSessions:",
      err instanceof Error ? err.message : err,
    );
    return out;
  }

  for (const item of items) {
    const metadata = (item.metadata ?? {}) as Record<string, unknown>;
    const spec = (item.spec ?? {}) as Record<string, unknown>;
    const status = (item.status ?? {}) as Record<string, unknown>;
    const labels = (metadata.labels ?? {}) as Record<string, string>;
    const sessionId = labels["operator.metalbear.co/session-id"] ?? "unknown";
    const target = (spec.target ?? {}) as Record<string, unknown>;
    const consumer = (target.name as string) ?? "unknown";
    const namespace = (spec.namespace as string) ?? defaultNamespace;

    const ready = (status.ready ?? {}) as Record<string, unknown>;
    const tmpResources = (ready.tmpResources ?? []) as Array<Record<string, unknown>>;
    const envUpdates =
      (ready.envUpdates ?? {}) as Record<string, Array<{ name?: string }>>;
    const envVarNames = [
      ...new Set(
        Object.values(envUpdates)
          .flat()
          .map((e) => e?.name)
          .filter((n): n is string => Boolean(n)),
      ),
    ];

    const queues = (spec.queues ?? []) as Array<Record<string, unknown>>;
    for (const queue of queues) {
      const queueId = (queue.id as string) ?? "unknown";
      const nameMappings: Record<string, string> = {};
      for (const resource of tmpResources) {
        if (resource.queueId !== queueId) continue;
        for (const field of ["queue", "topic", "subscription", "channel", "taskQueue"]) {
          const mapping = (resource[field] ?? {}) as Record<string, string>;
          for (const [original, ephemeral] of Object.entries(mapping)) {
            if (ephemeral) nameMappings[original] = ephemeral;
          }
        }
      }
      const entry: SplitSessionQueue = {
        kind: (queue.kind as string) ?? "unknown",
        queueId,
        sessionId,
        consumer,
        namespace,
        nameMappings,
        envVarNames,
      };
      const jqFilter = queue.jqFilter as string | undefined;
      if (jqFilter !== undefined) entry.jqFilter = jqFilter;
      out.push(entry);
    }
  }

  return out;
};

const fetchKafkaFromClusterSplitSessions = async (
  kubeConfig: KubeConfig,
  splitQueues: SplitSessionQueue[],
): Promise<KafkaEphemeralTopic[]> => {
  const coreApi = kubeConfig.makeApiClient(CoreV1Api);
  const topics: KafkaEphemeralTopic[] = [];

  for (const queue of splitQueues) {
    if (queue.kind !== "kafka") continue;

    const filteredTopicNames = new Set<string>();
    for (const topicName of Object.values(queue.nameMappings)) {
      filteredTopicNames.add(topicName);
      topics.push({
        topicName,
        sessionId: queue.sessionId,
        clientConfig: "shop-kafka-connection",
        topicType: kafkaTopicTypeFromName(topicName),
      });
    }

    try {
      const podsResult = await coreApi.listNamespacedPod({
        namespace: queue.namespace,
        labelSelector: `app=${queue.consumer}`,
      });
      const seenFallback = new Set<string>();
      for (const pod of podsResult.items ?? []) {
        const containers = pod.spec?.containers ?? [];
        const main = containers.find((c) => c.name === "main") ?? containers[0];
        const env = main?.env ?? [];
        const kafkaTopic = env.find((e) => e.name === "KAFKA_TOPIC");
        const topicName = (typeof kafkaTopic?.value === "string" ? kafkaTopic.value : "").trim();
        if (!topicName.startsWith("mirrord-")) continue;
        if (filteredTopicNames.has(topicName)) continue;
        if (seenFallback.has(topicName)) continue;
        seenFallback.add(topicName);
        topics.push({
          topicName,
          sessionId: queue.sessionId,
          clientConfig: "shop-kafka-connection",
          topicType: "Fallback",
        });
      }
    } catch (err) {
      console.warn(
        `Failed to list pods for Kafka consumer ${queue.consumer} in ${queue.namespace}:`,
        err instanceof Error ? err.message : err,
      );
    }
  }

  return topics;
};

/**
 * Kafka ephemeral topics from active queue-splitting sessions.
 * Merges legacy MirrordKafkaEphemeralTopic CRs with MirrordClusterSplitSession (MirrordSplitConfig).
 */
const fetchKafkaEphemeralTopics = async (
  kubeConfig: KubeConfig,
  splitQueues: SplitSessionQueue[],
): Promise<KafkaEphemeralTopic[]> => {
  const [legacyTopics, splitSessionTopics] = await Promise.all([
    fetchLegacyKafkaEphemeralTopics(kubeConfig),
    fetchKafkaFromClusterSplitSessions(kubeConfig, splitQueues),
  ]);

  const seen = new Set<string>();
  const merged: KafkaEphemeralTopic[] = [];
  for (const topic of [...legacyTopics, ...splitSessionTopics]) {
    const key = `${topic.sessionId}:${topic.topicName}`;
    if (seen.has(key)) continue;
    seen.add(key);
    merged.push(topic);
  }
  return merged;
};

/**
 * Query legacy MirrordSqsSession custom resources from the operator CRD.
 * Only populated by pre-MirrordClusterSplitSession operator versions.
 */
const fetchLegacySqsEphemeralQueues = async (
  kubeConfig: KubeConfig,
): Promise<SqsEphemeralQueue[]> => {
  const customApi = kubeConfig.makeApiClient(CustomObjectsApi);
  const result = await customApi.listClusterCustomObject({
    group: "queues.mirrord.metalbear.co",
    version: "v1alpha",
    plural: "mirrordsqssessions",
  });

  const body = result as { items?: Array<Record<string, unknown>> };
  const items = body.items ?? [];
  const queues: SqsEphemeralQueue[] = [];

  for (const item of items) {
    const metadata = (item.metadata ?? {}) as Record<string, unknown>;
    const spec = (item.spec ?? {}) as Record<string, unknown>;
    const status = (item.status ?? {}) as Record<string, unknown>;
    const labels = (metadata.labels ?? {}) as Record<string, string>;
    const sessionId = labels["mirrord-session"] ?? (spec.sessionId as string) ?? "unknown";
    const consumer = ((spec.queueConsumer as Record<string, unknown>)?.name as string) ?? "unknown";
    const jqFilters = (spec.queueJqFilters ?? {}) as Record<string, string>;
    const ready = (status["Ready"] ?? {}) as Record<string, unknown>;
    const envUpdates = (ready.envUpdates ?? {}) as Record<string, Record<string, string>>;

    for (const [, mapping] of Object.entries(envUpdates)) {
      const outputUrl = mapping.outputName ?? "";
      const originalUrl = mapping.originalName ?? "";
      const queueName = outputUrl.split("/").pop() ?? outputUrl;
      const originalQueueName = originalUrl.split("/").pop() ?? originalUrl;
      const jqFilter: string | undefined = Object.values(jqFilters)[0];
      const entry: SqsEphemeralQueue = { queueName, originalQueueName, sessionId, consumer };
      if (jqFilter !== undefined) entry.jqFilter = jqFilter;
      queues.push(entry);
    }
  }

  return queues;
};

/** SQS name mappings hold full queue URLs; the queue name is the last path segment. */
const fetchSqsFromClusterSplitSessions = (
  splitQueues: SplitSessionQueue[],
): SqsEphemeralQueue[] => {
  const queues: SqsEphemeralQueue[] = [];
  for (const queue of splitQueues) {
    if (queue.kind !== "sqs") continue;
    for (const [originalUrl, sessionUrl] of Object.entries(queue.nameMappings)) {
      const queueName = sessionUrl.split("/").pop() ?? sessionUrl;
      const originalQueueName = originalUrl.split("/").pop() ?? originalUrl;
      const entry: SqsEphemeralQueue = {
        queueName,
        originalQueueName,
        sessionId: queue.sessionId,
        consumer: queue.consumer,
      };
      if (queue.jqFilter !== undefined) entry.jqFilter = queue.jqFilter;
      queues.push(entry);
    }
  }
  return queues;
};

/**
 * Ephemeral SQS queues from active queue-splitting sessions.
 * Merges legacy MirrordSqsSession CRs with MirrordClusterSplitSession.
 */
const fetchSqsEphemeralQueues = async (
  kubeConfig: KubeConfig,
  splitQueues: SplitSessionQueue[],
): Promise<SqsEphemeralQueue[]> => {
  const legacyQueues = await fetchLegacySqsEphemeralQueues(kubeConfig).catch((err) => {
    console.warn(
      "Failed to list legacy MirrordSqsSessions:",
      err instanceof Error ? err.message : err,
    );
    return [] as SqsEphemeralQueue[];
  });

  const seen = new Set<string>();
  const merged: SqsEphemeralQueue[] = [];
  for (const queue of [...legacyQueues, ...fetchSqsFromClusterSplitSessions(splitQueues)]) {
    const key = `${queue.sessionId}:${queue.queueName}`;
    if (seen.has(key)) continue;
    seen.add(key);
    merged.push(queue);
  }
  return merged;
};

const deriveRmqOriginalQueueName = (mirrordQueue: string): string => {
  const collapsed = mirrordQueue.replace(/-fallback-/g, "-");
  const known = "order-notifications";
  if (collapsed.endsWith(known)) return known;
  const tail = collapsed.replace(/^mirrord-[a-z0-9-]+-/i, "");
  return tail || known;
};

/**
 * Discover ephemeral mirrord RabbitMQ queues from legacy MirrordRMQSession CRs.
 * Only populated by pre-MirrordClusterSplitSession operator versions. Emits:
 *   - Filtered: queue from `status.Ready.envUpdates.<env>.outputName` (consumed by local user).
 *   - Fallback: queue from the consumer pod's actual env value (consumed by the deployed pod;
 *     mirrord patches it to a `mirrord-main-<id>-...` queue).
 */
const fetchLegacyRmqEphemeralQueues = async (
  kubeConfig: KubeConfig,
): Promise<RmqEphemeralQueue[]> => {
  const customApi = kubeConfig.makeApiClient(CustomObjectsApi);
  const coreApi = kubeConfig.makeApiClient(CoreV1Api);
  const out: RmqEphemeralQueue[] = [];

  let items: Array<Record<string, unknown>> = [];
  try {
    const result = await customApi.listClusterCustomObject({
      group: "queues.mirrord.metalbear.co",
      version: "v1alpha",
      plural: "mirrordrmqsessions",
    });
    const body = result as { items?: Array<Record<string, unknown>> };
    items = body.items ?? [];
  } catch (err) {
    console.warn(
      "Failed to list MirrordRMQSessions:",
      err instanceof Error ? err.message : err,
    );
    return out;
  }

  for (const item of items) {
    const metadata = (item.metadata ?? {}) as Record<string, unknown>;
    const spec = (item.spec ?? {}) as Record<string, unknown>;
    const status = (item.status ?? {}) as Record<string, unknown>;
    const labels = (metadata.labels ?? {}) as Record<string, string>;
    const sessionId =
      labels["operator.metalbear.co/session-id"] ??
      (spec.sessionId as string) ??
      "unknown";
    const queueConsumer = (spec.queueConsumer ?? {}) as Record<string, unknown>;
    const consumer = (queueConsumer.name as string) ?? "unknown";
    const consumerNs = (spec.namespace as string) ?? defaultNamespace;
    const ready = (status["Ready"] ?? {}) as Record<string, unknown>;
    const envUpdates =
      (ready.envUpdates ?? {}) as Record<string, Record<string, string>>;

    const filterOutputs = new Set<string>();
    const envVarOriginals: { envVar: string; originalName: string }[] = [];

    for (const [envVar, mapping] of Object.entries(envUpdates)) {
      const outputName = (mapping.outputName ?? "").trim();
      const originalName = (mapping.originalName ?? "").trim();
      if (!outputName) continue;
      filterOutputs.add(outputName);
      envVarOriginals.push({ envVar, originalName });
      out.push({
        queueName: outputName,
        originalQueueName:
          originalName || deriveRmqOriginalQueueName(outputName),
        sessionId,
        consumer,
        queueType: "Filtered",
      });
    }

    if (envVarOriginals.length === 0 || consumer === "unknown") continue;

    try {
      const podsResult = await coreApi.listNamespacedPod({
        namespace: consumerNs,
        labelSelector: `app=${consumer}`,
      });
      const seen = new Set<string>();
      for (const pod of podsResult.items ?? []) {
        const containers = pod.spec?.containers ?? [];
        const main = containers.find((c) => c.name === "main") ?? containers[0];
        const env = main?.env ?? [];
        for (const { envVar, originalName } of envVarOriginals) {
          const e = env.find((x) => x.name === envVar);
          const raw = (typeof e?.value === "string" ? e.value : "").trim();
          if (!raw.startsWith("mirrord-")) continue;
          if (filterOutputs.has(raw)) continue;
          if (seen.has(raw)) continue;
          seen.add(raw);
          out.push({
            queueName: raw,
            originalQueueName:
              originalName || deriveRmqOriginalQueueName(raw),
            sessionId,
            consumer,
            queueType: "Fallback",
          });
        }
      }
    } catch (err) {
      console.warn(
        `Failed to list pods for RMQ consumer ${consumer} in ${consumerNs}:`,
        err instanceof Error ? err.message : err,
      );
    }
  }

  return out;
};

/**
 * Ephemeral RMQ queues from MirrordClusterSplitSession CRs. Emits:
 *   - Filtered: the session queue from `status.ready.tmpResources[].queue`
 *     (consumed by the local user).
 *   - Fallback: queue from the consumer pod's actual env value (consumed by the
 *     deployed pod; mirrord patches it to a `mirrord-main-<id>-...` queue).
 */
const fetchRmqFromClusterSplitSessions = async (
  kubeConfig: KubeConfig,
  splitQueues: SplitSessionQueue[],
): Promise<RmqEphemeralQueue[]> => {
  const coreApi = kubeConfig.makeApiClient(CoreV1Api);
  const out: RmqEphemeralQueue[] = [];

  for (const queue of splitQueues) {
    if (queue.kind !== "rmq") continue;

    const filterOutputs = new Set<string>();
    for (const [originalName, sessionQueue] of Object.entries(queue.nameMappings)) {
      filterOutputs.add(sessionQueue);
      out.push({
        queueName: sessionQueue,
        originalQueueName: originalName,
        sessionId: queue.sessionId,
        consumer: queue.consumer,
        queueType: "Filtered",
      });
    }

    if (queue.envVarNames.length === 0 || queue.consumer === "unknown") continue;

    try {
      const podsResult = await coreApi.listNamespacedPod({
        namespace: queue.namespace,
        labelSelector: `app=${queue.consumer}`,
      });
      const seen = new Set<string>();
      for (const pod of podsResult.items ?? []) {
        const containers = pod.spec?.containers ?? [];
        const main = containers.find((c) => c.name === "main") ?? containers[0];
        const env = main?.env ?? [];
        for (const envVarName of queue.envVarNames) {
          const e = env.find((x) => x.name === envVarName);
          const raw = (typeof e?.value === "string" ? e.value : "").trim();
          if (!raw.startsWith("mirrord-")) continue;
          if (filterOutputs.has(raw)) continue;
          if (seen.has(raw)) continue;
          seen.add(raw);
          out.push({
            queueName: raw,
            originalQueueName:
              Object.keys(queue.nameMappings)[0] ?? deriveRmqOriginalQueueName(raw),
            sessionId: queue.sessionId,
            consumer: queue.consumer,
            queueType: "Fallback",
          });
        }
      }
    } catch (err) {
      console.warn(
        `Failed to list pods for RMQ consumer ${queue.consumer} in ${queue.namespace}:`,
        err instanceof Error ? err.message : err,
      );
    }
  }

  return out;
};

const temporalQueueTypeFromName = (queueName: string): TemporalEphemeralQueue["queueType"] =>
  queueName.includes("-fallback-") ? "Fallback" : "Filtered";

const fetchTemporalFromClusterSplitSessions = async (
  kubeConfig: KubeConfig,
  splitQueues: SplitSessionQueue[],
): Promise<TemporalEphemeralQueue[]> => {
  const coreApi = kubeConfig.makeApiClient(CoreV1Api);
  const out: TemporalEphemeralQueue[] = [];

  for (const queue of splitQueues) {
    if (queue.kind !== "temporal") continue;
    const filteredNames = new Set<string>();
    const originalName = Object.keys(queue.nameMappings)[0] ?? queue.queueId;
    for (const [original, ephemeral] of Object.entries(queue.nameMappings)) {
      filteredNames.add(ephemeral);
      out.push({
        queueName: ephemeral,
        originalQueueName: original,
        sessionId: queue.sessionId,
        consumer: queue.consumer,
        queueType: temporalQueueTypeFromName(ephemeral),
      });
    }

    try {
      const podsResult = await coreApi.listNamespacedPod({
        namespace: queue.namespace,
        labelSelector: `app=${queue.consumer}`,
      });
      const seenFallback = new Set<string>();
      for (const pod of podsResult.items ?? []) {
        const containers = pod.spec?.containers ?? [];
        const main = containers.find((c) => c.name === "main") ?? containers[0];
        const env = main?.env ?? [];
        const taskQueue = env.find((e) => e.name === "TEMPORAL_TASK_QUEUE");
        const queueName = (typeof taskQueue?.value === "string" ? taskQueue.value : "").trim();
        if (!queueName.startsWith("mirrord-")) continue;
        if (filteredNames.has(queueName)) continue;
        if (seenFallback.has(queueName)) continue;
        seenFallback.add(queueName);
        out.push({
          queueName,
          originalQueueName: originalName,
          sessionId: queue.sessionId,
          consumer: queue.consumer,
          queueType: "Fallback",
        });
      }
    } catch (err) {
      console.warn(
        `Failed to list pods for Temporal consumer ${queue.consumer} in ${queue.namespace}:`,
        err instanceof Error ? err.message : err,
      );
    }
  }

  return out;
};

/**
 * Ephemeral RMQ queues from active queue-splitting sessions.
 * Merges legacy MirrordRMQSession CRs with MirrordClusterSplitSession.
 */
const fetchRmqEphemeralQueues = async (
  kubeConfig: KubeConfig,
  splitQueues: SplitSessionQueue[],
): Promise<RmqEphemeralQueue[]> => {
  const [legacyQueues, splitSessionQueues] = await Promise.all([
    fetchLegacyRmqEphemeralQueues(kubeConfig),
    fetchRmqFromClusterSplitSessions(kubeConfig, splitQueues),
  ]);

  const seen = new Set<string>();
  const merged: RmqEphemeralQueue[] = [];
  for (const queue of [...legacyQueues, ...splitSessionQueues]) {
    const key = `${queue.sessionId}:${queue.queueName}`;
    if (seen.has(key)) continue;
    seen.add(key);
    merged.push(queue);
  }
  return merged;
};

/**
 * Query PgBranchDatabase custom resources from the operator CRD.
 * Returns branch data including target deployment, phase, and owner info.
 */
const fetchPgBranchDatabases = async (
  kubeConfig: KubeConfig,
): Promise<PgBranchDatabase[]> => {
  const customApi = kubeConfig.makeApiClient(CustomObjectsApi);
  // Fetch from both the new "branchdatabases" and legacy "pgbranchdatabases" CRDs
  const [newResult, legacyResult] = await Promise.all([
    customApi.listNamespacedCustomObject({
      group: "dbs.mirrord.metalbear.co",
      version: "v1alpha1",
      namespace: defaultNamespace,
      plural: "branchdatabases",
    }).catch((err) => {
      console.error(`[db-branches] ERROR fetching branchdatabases:`, err instanceof Error ? err.message : err);
      return { items: [] };
    }),
    customApi.listNamespacedCustomObject({
      group: "dbs.mirrord.metalbear.co",
      version: "v1alpha1",
      namespace: defaultNamespace,
      plural: "pgbranchdatabases",
    }).catch((err) => {
      console.error(`[db-branches] ERROR fetching pgbranchdatabases:`, err instanceof Error ? err.message : err);
      return { items: [] };
    }),
  ]);

  const newItems = (newResult as { items?: Array<Record<string, unknown>> }).items ?? [];
  const legacyItems = (legacyResult as { items?: Array<Record<string, unknown>> }).items ?? [];
  console.log(`[db-branches] CRD query: ${newItems.length} new (branchdatabases), ${legacyItems.length} legacy (pgbranchdatabases), namespace: ${defaultNamespace}`);
  if (newItems.length > 0) console.log(`[db-branches] new CRD raw items:`, JSON.stringify(newItems.map(i => ({ name: (i.metadata as any)?.name, spec: i.spec, status: i.status })), null, 2));
  if (newItems.length === 0 && legacyItems.length === 0) {
    console.log(`[db-branches] raw newResult keys:`, Object.keys(newResult as object));
    console.log(`[db-branches] raw newResult:`, JSON.stringify(newResult).substring(0, 500));
  }

  const mapItem = (item: Record<string, unknown>, isNew: boolean): PgBranchDatabase => {
    const metadata = (item.metadata ?? {}) as Record<string, unknown>;
    const spec = (item.spec ?? {}) as Record<string, unknown>;
    const status = (item.status ?? {}) as Record<string, unknown>;
    const target = (spec.target ?? {}) as Record<string, unknown>;
    const sessionInfo = (status.sessionInfo ?? {}) as Record<string, Record<string, unknown>>;

    const owners = Object.values(sessionInfo).map((session) => {
      const owner = (session.owner ?? {}) as Record<string, unknown>;
      return {
        username: (owner.username as string) ?? "unknown",
        k8sUsername: (owner.k8sUsername as string) ?? "unknown",
        hostname: (owner.hostname as string) ?? "unknown",
      };
    });

    const connectionUrl =
      (status.connectionUrl as string) ??
      (status.connectionString as string) ??
      undefined;

    const pgOpts = (spec.postgresOptions ?? {}) as Record<string, unknown>;
    const pgCopy = (pgOpts.copy ?? {}) as Record<string, unknown>;
    const legacyCopy = (spec.copy ?? {}) as Record<string, unknown>;

    return {
      name: (metadata.name as string) ?? "unknown",
      namespace: (metadata.namespace as string) ?? defaultNamespace,
      branchId: (spec.id as string) ?? "unknown",
      targetDeployment: isNew
        ? (target.name as string) ?? "unknown"
        : (target.deployment as string) ?? "unknown",
      copyMode: isNew
        ? (pgCopy.mode as string) ?? "unknown"
        : (legacyCopy.mode as string) ?? "unknown",
      postgresVersion: isNew
        ? (spec.version as string) ?? "unknown"
        : (spec.postgresVersion as string) ?? "unknown",
      phase: (status.phase as string) ?? "unknown",
      expireTime: (status.expireTime as string) ?? undefined,
      connectionUrl,
      owners,
    };
  };

  return [
    ...newItems.map((item) => mapItem(item, true)),
    ...legacyItems.map((item) => mapItem(item, false)),
  ];
};

/**
 * Query PreviewSession custom resources from the operator CRD.
 * Returns preview session data including target, key, phase, and pod info.
 */
const fetchPreviewSessions = async (
  kubeConfig: KubeConfig,
): Promise<PreviewSession[]> => {
  const customApi = kubeConfig.makeApiClient(CustomObjectsApi);
  const result = await customApi.listNamespacedCustomObject({
    group: "preview.mirrord.metalbear.co",
    version: "v1alpha",
    namespace: defaultNamespace,
    plural: "previewsessions",
  });

  const body = result as { items?: Array<Record<string, unknown>> };
  const items = body.items ?? [];

  return items.map((item) => {
    const metadata = (item.metadata ?? {}) as Record<string, unknown>;
    const spec = (item.spec ?? {}) as Record<string, unknown>;
    const status = (item.status ?? {}) as Record<string, unknown>;
    const target = (spec.target ?? {}) as Record<string, unknown>;
    const owner = (spec.owner ?? {}) as Record<string, unknown>;
    const ownerUsername = typeof owner.username === "string" ? owner.username.split("@")[0] : undefined;
    const specSync = spec.sync as Record<string, unknown> | undefined;
    const statusSync = (status.sync ?? {}) as Record<string, unknown>;
    const syncApp = (statusSync.app ?? {}) as Record<string, unknown>;
    const syncEntries = Array.isArray(specSync?.entries)
      ? (specSync.entries as Array<Record<string, unknown>>)
      : [];
    const sync: PreviewSyncStatus | undefined = specSync
      ? {
          cliAttached: statusSync.cliAttached === true,
          ...(typeof statusSync.generation === "number" ? { generation: statusSync.generation } : {}),
          ...(typeof statusSync.lastSyncedAt === "string" ? { lastSyncedAt: statusSync.lastSyncedAt } : {}),
          ...(typeof syncApp.state === "string" ? { appState: syncApp.state } : {}),
          remotePaths: syncEntries
            .map((entry) => entry.remote)
            .filter((remote): remote is string => typeof remote === "string"),
        }
      : undefined;

    return {
      name: (metadata.name as string) ?? "unknown",
      namespace: (metadata.namespace as string) ?? defaultNamespace,
      key: (spec.key as string) ?? "unknown",
      target: {
        kind: (target.kind as string) ?? "Deployment",
        name: (target.name as string) ?? "unknown",
        container: (target.container as string) ?? "main",
      },
      image: (spec.image as string) ?? "unknown",
      ttlSecs: (spec.ttlSecs as number) ?? 0,
      phase: (status.phase as string) ?? "unknown",
      podName: (status.podName as string) ?? undefined,
      failureMessage: (status.failureMessage as string) ?? undefined,
      startedAt: (status.startedAt as string) ?? undefined,
      ...(ownerUsername ? { owner: ownerUsername } : {}),
      ...(sync ? { sync } : {}),
    };
  });
};

const dynamicPgConnections = new Map<string, string>();

const sanitizeHostname = (raw: string): string =>
  raw
    .toLowerCase()
    .replace(/[^a-z0-9-]/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "");

const refreshDynamicPgConnections = (_branches: PgBranchDatabase[]) => {
  // Clear cached connections so the next "View Data" click always goes through
  // resolvePgBranchConnection(), which discovers the correct database name from
  // the branch pod instead of relying on the CRD's connectionUrl (which may
  // omit or default the database name, causing queries to hit the wrong DB).
  dynamicPgConnections.clear();
};

/**
 * Return active mirrord operator sessions and Kafka ephemeral topics.
 */
app.get(operatorStatusPaths, async (req, res) => {
  const requestUseMock = req.query.queueSplittingMock === "true";
  const requestUseChatSplittingMock = req.query.chatSplittingMock === "true";
  const requestUseDbBranchMock = req.query.dbBranchMock === "true";
  const requestUseMultipleSessionMock = req.query.multipleSessionMock === "true";
  const requestUseCiRunnerMock = req.query.ciRunnerMock === "true";
  const requestUseSharableVisualizationMock =
    req.query.sharableVisualizationMock === "true";
  if (requestUseCiRunnerMock) {
    const response: OperatorStatusResponse = {
      ...mockCiRunnerOperatorStatus,
      fetchedAt: new Date().toISOString(),
    };
    res.json(response);
    return;
  }
  // ?preview-sync=true: one `mirrord preview sync` preview, with the local machine that syncs code into it.
  if (req.query.previewSyncMock === "true") {
    const response: OperatorStatusResponse = {
      ...mockPreviewSyncOperatorStatus,
      fetchedAt: new Date().toISOString(),
    };
    res.json(response);
    return;
  }
  if (requestUseMultipleSessionMock) {
    const response: OperatorStatusResponse = {
      ...mockMultipleSessionsOperatorStatus,
      pgBranches: requestUseDbBranchMock ? mockPgBranches : [],
      previewSessions: mockMultipleSessionsOperatorStatus.previewSessions,
      fetchedAt: new Date().toISOString(),
    };
    res.json(response);
    return;
  }
  if (requestUseChatSplittingMock) {
    const response: OperatorStatusResponse = {
      ...mockChatSplittingOperatorStatus,
      fetchedAt: new Date().toISOString(),
    };
    res.json(response);
    return;
  }
  if (requestUseMock) {
    const sessionsMerged =
      requestUseDbBranchMock
        ? [...mockOperatorStatus.sessions, mockDbBranchSession]
        : mockOperatorStatus.sessions;
    const sessionsDeduped = [
      ...new Map(sessionsMerged.map((s) => [s.sessionId, s])).values(),
    ];
    const response: OperatorStatusResponse = {
      ...mockOperatorStatus,
      pgBranches: requestUseDbBranchMock ? mockPgBranches : [],
      previewSessions: mockOperatorStatus.previewSessions,
      sessions: sessionsDeduped,
      sessionCount: sessionsDeduped.length,
      fetchedAt: new Date().toISOString(),
    };
    res.json(response);
    return;
  }
  // ?sharable_visualization=true — sharable demo snapshot shape + single Adna / inventory-service session.
  if (requestUseSharableVisualizationMock) {
    const s = mockSharableVisualizationOperatorSession;
    const durationSeconds = Math.floor(
      (Date.now() - new Date(s.createdAt).getTime()) / 1000,
    );
    const response: OperatorStatusResponse = {
      sessions: [{ ...s, durationSeconds }],
      sessionCount: 1,
      kafkaTopics: [],
      sqsQueues: [],
      rmqQueues: [],
      pgBranches: [],
      previewSessions: [],
      fetchedAt: new Date().toISOString(),
    };
    res.json(response);
    return;
  }
  // db_branch=true alone: Ari + branch demo only (no other canned sessions / queue visuals).
  if (requestUseDbBranchMock) {
    const response: OperatorStatusResponse = {
      sessions: [mockDbBranchSession],
      sessionCount: 1,
      kafkaTopics: [],
      sqsQueues: [],
      rmqQueues: [],
      pgBranches: mockPgBranches,
      previewSessions: [],
      fetchedAt: new Date().toISOString(),
    };
    res.json(response);
    return;
  }
  if (!kubeConfigRef) {
    res.status(503).json({
      error: "Kubernetes configuration unavailable; cannot query operator sessions.",
    });
    return;
  }
  const kubeConfig = kubeConfigRef;
  try {
    // Single list of MirrordClusterSplitSessions shared by the kafka/sqs/rmq
    // fetchers; each derives its kind from the same result.
    const splitQueuesPromise = fetchClusterSplitQueues(kubeConfig);
    const [sessions, splitQueues, kafkaTopics, sqsQueues, rmqQueues, temporalQueues, pgBranches, previewSessions] = await Promise.all([
      fetchOperatorSessions(kubeConfig).catch((err) => {
        console.warn("Failed to fetch operator sessions:", err instanceof Error ? err.message : err);
        return [] as OperatorSession[];
      }),
      splitQueuesPromise,
      splitQueuesPromise.then((sq) => fetchKafkaEphemeralTopics(kubeConfig, sq)).catch((err) => {
        console.warn("Failed to fetch kafka topics:", err instanceof Error ? err.message : err);
        return [] as KafkaEphemeralTopic[];
      }),
      splitQueuesPromise.then((sq) => fetchSqsEphemeralQueues(kubeConfig, sq)).catch((err) => {
        console.warn("Failed to fetch SQS sessions:", err instanceof Error ? err.message : err);
        return [] as SqsEphemeralQueue[];
      }),
      splitQueuesPromise.then((sq) => fetchRmqEphemeralQueues(kubeConfig, sq)).catch((err) => {
        console.warn("Failed to fetch RMQ ephemeral queues:", err instanceof Error ? err.message : err);
        return [] as RmqEphemeralQueue[];
      }),
      splitQueuesPromise.then((sq) => fetchTemporalFromClusterSplitSessions(kubeConfig, sq)).catch((err) => {
        console.warn("Failed to fetch Temporal task queues:", err instanceof Error ? err.message : err);
        return [] as TemporalEphemeralQueue[];
      }),
      fetchPgBranchDatabases(kubeConfig).catch((err) => {
        console.warn("Failed to fetch pg branches:", err instanceof Error ? err.message : err);
        return [] as PgBranchDatabase[];
      }),
      fetchPreviewSessions(kubeConfig).catch((err) => {
        console.warn("Failed to fetch preview sessions:", err instanceof Error ? err.message : err);
        return [] as PreviewSession[];
      }),
    ]);
    const allSessions = sessions;
    const handledKinds = new Set(["kafka", "sqs", "rmq", "temporal"]);
    const otherQueueSplits = splitQueues.filter((q) => !handledKinds.has(q.kind));
    console.log(`[db-branches] fetched ${pgBranches.length} branch(es):`, JSON.stringify(pgBranches, null, 2));
    refreshDynamicPgConnections(pgBranches);
    const response: OperatorStatusResponse = {
      sessions: allSessions,
      sessionCount: allSessions.length,
      kafkaTopics,
      sqsQueues,
      rmqQueues,
      temporalQueues,
      otherQueueSplits,
      pgBranches,
      previewSessions,
      fetchedAt: new Date().toISOString(),
    };
    res.json(response);
  } catch (error) {
    console.error(
      "Operator status fetch failed",
      error instanceof Error ? error.message : error,
    );
    res.status(500).json({
      error:
        error instanceof Error
          ? error.message
          : "Failed to fetch operator sessions. See server logs for details.",
    });
  }
});

type KnownDeployment = {
  id: string;
  name: string;
  description: string;
  deployment: string;
  namespace?: string;
};

/**
 * Deployments we poll for status information. Each entry becomes a service node in the snapshot.
 */
const knownDeployments: KnownDeployment[] = [
  {
    id: "mirrord-operator",
    name: "mirrord operator",
    description: "Injects mirrord sessions",
    deployment: "mirrord-operator",
    namespace: "mirrord",
  },
  {
    id: "metal-mart-frontend",
    name: "metal-mart-frontend",
    description: "Next.js storefront",
    deployment: "metal-mart-frontend",
  },
  {
    id: "inventory-service",
    name: "inventory-service",
    description: "Product catalog & stock management",
    deployment: "inventory-service",
  },
  {
    id: "order-service",
    name: "order-service",
    description: "Order orchestration",
    deployment: "order-service",
  },
  {
    id: "payment-service",
    name: "payment-service",
    description: "Mock payment processor",
    deployment: "payment-service",
  },
  {
    id: "delivery-service",
    name: "delivery-service",
    description: "Kafka consumer & delivery tracking",
    deployment: "delivery-service",
  },
  {
    id: "fulfillment-worker",
    name: "fulfillment-worker",
    description: "Temporal worker for order fulfillment",
    deployment: "fulfillment-worker",
  },
  {
    id: "notifications-service",
    name: "notifications-service",
    description: "RabbitMQ consumer for order notification events",
    deployment: "notifications-service",
  },
  {
    id: "receipt-service",
    name: "receipt-service",
    description: "Receipt generation & delivery",
    deployment: "receipt-service",
  },
  {
    id: "chat-service",
    name: "chat-service",
    description: "Kafka-backed support chat with SSE streaming",
    deployment: "chat-service",
  },
];

/** Sharable demo: playground-shaped snapshot + single Adna session on inventory-service (?sharableVisualizationMock). */
const mockSharableVisualizationSnapshot: ClusterSnapshot = {
  clusterName: "playground",
  updatedAt: "2026-05-03T00:26:10.131Z",
  services: [
    {
      id: "chat-service",
      name: "chat-service",
      description: "Kafka-backed support chat with SSE streaming",
      lastUpdated: "2026-05-03T00:26:02.400Z",
      status: "available",
      availableReplicas: 1,
    },
    {
      id: "delivery-service",
      name: "delivery-service",
      description: "Kafka consumer & delivery tracking",
      lastUpdated: "2026-05-03T00:26:02.400Z",
      status: "available",
      availableReplicas: 1,
    },
    {
      id: "inventory-service",
      name: "inventory-service",
      description: "Product catalog & stock management",
      lastUpdated: "2026-05-03T00:26:02.401Z",
      status: "available",
      availableReplicas: 1,
    },
    {
      id: "metal-mart-frontend",
      name: "metal-mart-frontend",
      description: "Next.js storefront",
      lastUpdated: "2026-05-03T00:26:02.398Z",
      status: "available",
      availableReplicas: 1,
    },
    {
      id: "mirrord-operator",
      name: "mirrord operator",
      description: "Injects mirrord sessions",
      lastUpdated: "2026-05-03T00:26:02.398Z",
      status: "available",
      availableReplicas: 1,
    },
    {
      id: "notifications-service",
      name: "notifications-service",
      description: "RabbitMQ consumer for order notification events",
      lastUpdated: "2026-05-03T00:26:02.399Z",
      status: "available",
      availableReplicas: 1,
    },
    {
      id: "order-service",
      name: "order-service",
      description: "Order orchestration",
      lastUpdated: "2026-05-03T00:26:02.399Z",
      status: "available",
      availableReplicas: 1,
    },
    {
      id: "payment-service",
      name: "payment-service",
      description: "Mock payment processor",
      lastUpdated: "2026-05-03T00:26:02.400Z",
      status: "available",
      availableReplicas: 1,
    },
    {
      id: "receipt-service",
      name: "receipt-service",
      description: "Receipt generation & delivery",
      lastUpdated: "2026-05-03T00:26:02.397Z",
      status: "available",
      availableReplicas: 1,
    },
  ],
};

const mockSharableVisualizationOperatorSession: OperatorSession = {
  sessionId: "838a524f05fe0a8e",
  target: {
    kind: "Deployment",
    name: "inventory-service",
    container: "main",
    apiVersion: "apps/v1",
  },
  namespace: "shop",
  owner: {
    username: "Adna",
    k8sUsername: "adnal@metalbear.com",
    hostname: "Adnas-MacBook-Air.local",
  },
  branchName: "sharable-visualization",
  createdAt: "2026-05-03T00:25:29Z",
  connectedAt: "2026-05-03T00:26:35.032112Z",
  durationSeconds: 66,
};

/**
 * Mock deployment snapshot for demo query params (?queueSplittingMock / ?multipleSessionMock / ?dbBranchMock).
 */
const mockSnapshot: ClusterSnapshot = {
  clusterName: "mock-playground",
  updatedAt: new Date().toISOString(),
  services: knownDeployments.map((d) => ({
    id: d.id,
    name: d.name,
    description: d.description,
    lastUpdated: new Date().toISOString(),
    status: "available" as const,
    availableReplicas: 2,
  })),
};

const mockSqsQueues: SqsEphemeralQueue[] = [
  {
    queueName: "mirrord-phxgypecfv-payments",
    originalQueueName: "payments",
    sessionId: "DC190DEE9C7F8651",
    consumer: "payment-service",
    jqFilter: ".Body | fromjson | .customer_email | test(\"metalbear\\\\.com\")",
  },
];

const mockOperatorStatus: OperatorStatusResponse = {
  sessions: [
    {
      sessionId: "2f585742d0784ac0",
      target: { kind: "Deployment", name: "ip-visit-counter", container: "main", apiVersion: "apps/v1" },
      namespace: "ip-visit-counter",
      owner: { username: "Aviram Hassan", k8sUsername: "aviram@metalbear.com", hostname: "Avirams-MacBook-Pro-2.local" },
      createdAt: "2026-02-18T07:36:04Z",
      connectedAt: "2026-02-18T07:56:13.864240Z",
      durationSeconds: 1211,
    },
    {
      sessionId: "504d016ef5980f1a",
      target: { kind: "Deployment", name: "delivery-service", container: "main", apiVersion: "apps/v1" },
      namespace: "shop",
      owner: { username: "Ari Sprung", k8sUsername: "aris@metalbear.com", hostname: "Aris-MacBook-Pro.local" },
      branchName: "shop-visual",
      createdAt: "2026-02-18T07:27:49Z",
      connectedAt: "2026-02-18T07:56:14.217820Z",
      durationSeconds: 1706,
    },
    {
      sessionId: "786f862af51aa05f",
      target: { kind: "Deployment", name: "order-service", container: "main", apiVersion: "apps/v1" },
      namespace: "shop",
      owner: { username: "Ari Sprung", k8sUsername: "aris@metalbear.com", hostname: "Aris-MacBook-Pro.local" },
      branchName: "shop-visual",
      createdAt: "2026-02-18T07:27:27Z",
      connectedAt: "2026-02-18T07:56:13.244857Z",
      durationSeconds: 1728,
    },
    {
      sessionId: "923b94707a8b122e",
      target: { kind: "Deployment", name: "delivery-service", container: "main", apiVersion: "apps/v1" },
      namespace: "shop",
      owner: { username: "Aviram Hassan", k8sUsername: "aviram@metalbear.com", hostname: "Avirams-MacBook-Pro-2.local" },
      createdAt: "2026-02-18T07:51:48Z",
      connectedAt: "2026-02-18T07:56:15.195898Z",
      durationSeconds: 267,
    },
    {
      sessionId: "bf386eb54ddcb9a1",
      target: { kind: "Deployment", name: "visualization-shop-frontend", container: "frontend", apiVersion: "apps/v1" },
      namespace: "visualization-shop",
      owner: { username: "Ari Sprung", k8sUsername: "aris@metalbear.com", hostname: "Aris-MacBook-Pro.local" },
      branchName: "shop-visual",
      createdAt: "2026-02-18T07:48:51Z",
      connectedAt: "2026-02-18T07:56:15.322586Z",
      durationSeconds: 444,
    },
    {
      sessionId: "ed62c28e08c05a4b",
      target: { kind: "Deployment", name: "visualization-shop-backend", container: "backend", apiVersion: "apps/v1" },
      namespace: "visualization-shop",
      owner: { username: "Ari Sprung", k8sUsername: "aris@metalbear.com", hostname: "Aris-MacBook-Pro.local" },
      branchName: "shop-visual",
      createdAt: "2026-02-18T07:46:51Z",
      connectedAt: "2026-02-18T07:56:15.398127Z",
      durationSeconds: 564,
    },
    {
      sessionId: "cafebabe50505050",
      target: { kind: "Deployment", name: "notifications-service", container: "main", apiVersion: "apps/v1" },
      namespace: "shop",
      owner: { username: "Ari Sprung", k8sUsername: "aris@metalbear.com", hostname: "Aris-MacBook-Pro.local" },
      branchName: "shop-visual",
      createdAt: "2026-02-18T07:50:00Z",
      connectedAt: "2026-02-18T07:56:10.000000Z",
      durationSeconds: 400,
    },
  ],
  sessionCount: 7,
  kafkaTopics: [
    {
      topicName: "mirrord-tmp-kmhkbbzgki-orders",
      sessionId: "504d016ef5980f1a",
      clientConfig: "shop-kafka-connection",
      topicType: "Filtered",
    },
    {
      topicName: "mirrord-tmp-kmhkbbzgki-fallback-orders",
      sessionId: "504d016ef5980f1a",
      clientConfig: "shop-kafka-connection",
      topicType: "Fallback",
    },
  ],
  sqsQueues: mockSqsQueues,
  rmqQueues: [
    {
      queueName: "mirrord-main-demoabc-order-notifications",
      originalQueueName: "order-notifications",
      sessionId: "cafebabe50505050",
      consumer: "notifications-service",
      queueType: "Filtered",
    },
    {
      queueName: "mirrord-main-demoabc-fallback-order-notifications",
      originalQueueName: "order-notifications",
      sessionId: "cafebabe50505050",
      consumer: "notifications-service",
      queueType: "Fallback",
    },
  ],
  pgBranches: [],
  previewSessions: [],
  fetchedAt: new Date().toISOString(),
};

/**
 * Mock for ?chatSplittingMock — a single Kafka split session on chat-service,
 * mirroring the delivery-service pattern in mockOperatorStatus but focused on
 * the support-chat topic for demoing chat message routing.
 */
const mockChatSplittingOperatorStatus: OperatorStatusResponse = {
  sessions: [
    {
      sessionId: "7a1c44be90d2ff38",
      target: { kind: "Deployment", name: "chat-service", container: "main", apiVersion: "apps/v1" },
      namespace: "shop",
      owner: { username: "Ari Sprung", k8sUsername: "aris@metalbear.com", hostname: "Aris-MacBook-Pro.local" },
      branchName: "feat/support-chat-kafka",
      createdAt: "2026-02-18T07:27:49Z",
      connectedAt: "2026-02-18T07:56:14.217820Z",
      durationSeconds: 1706,
    },
  ],
  sessionCount: 1,
  kafkaTopics: [
    {
      topicName: "mirrord-tmp-xqzrwbndlp-support-chat",
      sessionId: "7a1c44be90d2ff38",
      clientConfig: "shop-kafka-connection",
      topicType: "Filtered",
    },
    {
      topicName: "mirrord-tmp-xqzrwbndlp-fallback-support-chat",
      sessionId: "7a1c44be90d2ff38",
      clientConfig: "shop-kafka-connection",
      topicType: "Fallback",
    },
  ],
  sqsQueues: [],
  rmqQueues: [],
  pgBranches: [],
  previewSessions: [],
  fetchedAt: new Date().toISOString(),
};

const mockPgBranches: PgBranchDatabase[] = [
  {
    name: "order-service-pg-branch-255bc",
    namespace: "shop",
    branchId: "ari-branch-db",
    targetDeployment: "order-service",
    copyMode: "schema",
    postgresVersion: "16.0",
    phase: "Ready",
    expireTime: "2026-02-19T08:50:57.701063Z",
    owners: [
      { username: "Ari Sprung", k8sUsername: "aris@metalbear.com", hostname: "Aris-MacBook-Pro.local" },
    ],
  },
];

const mockMultipleSessionsOperatorStatus: OperatorStatusResponse = {
  sessions: [
    {
      sessionId: "2f585742d0784ac0",
      target: { kind: "Deployment", name: "ip-visit-counter", container: "main", apiVersion: "apps/v1" },
      namespace: "ip-visit-counter",
      owner: { username: "Aviram Hassan", k8sUsername: "aviram@metalbear.com", hostname: "Avirams-MacBook-Pro-2.local" },
      createdAt: "2026-02-18T07:36:04Z",
      connectedAt: "2026-02-18T07:56:13.864240Z",
      durationSeconds: 1211,
    },
    {
      sessionId: "504d016ef5980f1a",
      target: { kind: "Deployment", name: "delivery-service", container: "main", apiVersion: "apps/v1" },
      namespace: "shop",
      owner: { username: "Ari Sprung", k8sUsername: "aris@metalbear.com", hostname: "Aris-MacBook-Pro.local" },
      branchName: "shop-visual",
      createdAt: "2026-02-18T07:27:49Z",
      connectedAt: "2026-02-18T07:56:14.217820Z",
      durationSeconds: 1706,
    },
    {
      sessionId: "786f862af51aa05f",
      target: { kind: "Deployment", name: "order-service", container: "main", apiVersion: "apps/v1" },
      namespace: "shop",
      owner: { username: "Ari Sprung", k8sUsername: "aris@metalbear.com", hostname: "Aris-MacBook-Pro.local" },
      branchName: "shop-visual",
      createdAt: "2026-02-18T07:27:27Z",
      connectedAt: "2026-02-18T07:56:13.244857Z",
      durationSeconds: 1728,
    },
    {
      sessionId: "923b94707a8b122e",
      target: { kind: "Deployment", name: "delivery-service", container: "main", apiVersion: "apps/v1" },
      namespace: "shop",
      owner: { username: "Aviram Hassan", k8sUsername: "aviram@metalbear.com", hostname: "Avirams-MacBook-Pro-2.local" },
      createdAt: "2026-02-18T07:51:48Z",
      connectedAt: "2026-02-18T07:56:15.195898Z",
      durationSeconds: 267,
    },
    {
      sessionId: "bf386eb54ddcb9a1",
      target: { kind: "Deployment", name: "visualization-shop-frontend", container: "frontend", apiVersion: "apps/v1" },
      namespace: "visualization-shop",
      owner: { username: "Ari Sprung", k8sUsername: "aris@metalbear.com", hostname: "Aris-MacBook-Pro.local" },
      branchName: "shop-visual",
      createdAt: "2026-02-18T07:48:51Z",
      connectedAt: "2026-02-18T07:56:15.322586Z",
      durationSeconds: 444,
    },
    {
      sessionId: "ed62c28e08c05a4b",
      target: { kind: "Deployment", name: "visualization-shop-backend", container: "backend", apiVersion: "apps/v1" },
      namespace: "visualization-shop",
      owner: { username: "Ari Sprung", k8sUsername: "aris@metalbear.com", hostname: "Aris-MacBook-Pro.local" },
      branchName: "shop-visual",
      createdAt: "2026-02-18T07:46:51Z",
      connectedAt: "2026-02-18T07:56:15.398127Z",
      durationSeconds: 564,
    },
    {
      sessionId: "fd5532528u664b",
      target: { kind: "Deployment", name: "metal-mart-frontend", container: "main", apiVersion: "apps/v1" },
      namespace: "shop",
      owner: { username: "Adna Lokisic", k8sUsername: "adna@metalbear.com", hostname: "Adna-MacBook-Pro.local" },
      branchName: "shop-visual",
      createdAt: "2026-02-18T07:46:51Z",
      connectedAt: "2026-02-18T07:56:15.398127Z",
      durationSeconds: 233,
    },
    {
      sessionId: "ed62c2528u664b",
      target: { kind: "Deployment", name: "payment-service", container: "main", apiVersion: "apps/v1" },
      namespace: "shop",
      owner: { username: "Karlo Dabrovic", k8sUsername: "karlo@metalbear.com", hostname: "Karlo-MacBook-Pro.local" },
      branchName: "shop-visual",
      createdAt: "2026-02-18T07:46:51Z",
      connectedAt: "2026-02-18T07:56:15.398127Z",
      durationSeconds: 233,
    },
  ],
  sessionCount: 8,
  kafkaTopics: [],
  sqsQueues: [],
  rmqQueues: [],
  pgBranches: [],
  previewSessions: [
    {
      name: "preview-session-deployment-metal-mart-frontend-4c0c7e57",
      namespace: "shop",
      key: "demo-gh-env",
      target: { kind: "Deployment", name: "metal-mart-frontend", container: "main" },
      image: "ghcr.io/metalbear-co/playground-metal-mart-frontend:preview-demo-gh-env-42f9da14b055016b0796534c4d320eb95df08dd5",
      ttlSecs: 7200,
      phase: "Ready",
      podName: "preview-pod-deployment-metal-mart-frontend-4c0c7e57",
      startedAt: "2026-03-22T07:55:14.492466Z",
    },
    {
      name: "preview-session-deployment-order-service-53b43acb",
      namespace: "shop",
      key: "demo-gh-env",
      target: { kind: "Deployment", name: "payment-service", container: "main" },
      image: "ghcr.io/metalbear-co/playground-order-service:preview-demo-gh-env-42f9da14b055016b0796534c4d320eb95df08dd5",
      ttlSecs: 7200,
      phase: "Ready",
      podName: "preview-pod-deployment-order-service-53b43acb",
      startedAt: "2026-03-22T07:53:46.462729Z",
    },
  ],
  fetchedAt: new Date().toISOString(),
};

const mockPreviewSyncOperatorStatus: OperatorStatusResponse = {
  sessions: [],
  sessionCount: 0,
  kafkaTopics: [],
  sqsQueues: [],
  rmqQueues: [],
  pgBranches: [],
  previewSessions: [
    {
      name: "deployment-inventory-service-holiday-sale-fd276c44",
      namespace: "shop",
      key: "holiday-sale",
      target: { kind: "Deployment", name: "inventory-service", container: "main" },
      image: "",
      ttlSecs: 3600,
      phase: "Ready",
      startedAt: "2026-12-17T11:25:25.854398Z",
      owner: "ari",
      sync: {
        cliAttached: true,
        generation: 14,
        lastSyncedAt: "2026-12-17T11:32:00.463800Z",
        appState: "running",
        remotePaths: ["/app"],
      },
    },
  ],
  fetchedAt: "2026-12-17T11:36:41.701Z",
};

const mockCiRunnerOperatorStatus: OperatorStatusResponse = {
  sessions: [
    {
      sessionId: "53d05e61363b6bdb",
      target: {
        kind: "Deployment",
        name: "order-service",
        container: "main",
        apiVersion: "apps/v1",
      },
      namespace: "shop",
      owner: {
        username: "unknown",
        k8sUsername: "github-gke-deployer@playground-383912.iam.gserviceaccount.com",
        hostname: "runnervmeorf1",
      },
      branchName: "testing-ci",
      createdAt: "2026-05-13T04:28:36Z",
      connectedAt: "2026-05-13T04:28:45.010350Z",
      durationSeconds: 12,
    },
    {
      sessionId: "cc8ec0440518d57a",
      target: {
        kind: "Deployment",
        name: "order-service",
        container: "main",
        apiVersion: "apps/v1",
      },
      namespace: "shop",
      owner: {
        username: "Ari Sprung",
        k8sUsername: "aris@metalbear.com",
        hostname: "Aris-MacBook-Pro.local",
      },
      branchName: "visual-ci-runner",
      createdAt: "2026-05-13T04:27:16Z",
      connectedAt: "2026-05-13T04:27:25.006619Z",
      durationSeconds: 92,
    },
  ],
  sessionCount: 2,
  kafkaTopics: [],
  sqsQueues: [],
  rmqQueues: [],
  pgBranches: [],
  previewSessions: [],
  fetchedAt: "2026-05-13T04:28:48.139Z",
};

const mockDbBranchSession: OperatorSession = {
  sessionId: "786f862af51aa05f",
  target: { kind: "Deployment", name: "order-service", container: "main", apiVersion: "apps/v1" },
  namespace: "shop",
  owner: { username: "Ari Sprung", k8sUsername: "aris@metalbear.com", hostname: "Aris-MacBook-Pro.local" },
  branchName: "shop-visual",
  createdAt: "2026-02-18T07:27:27Z",
  connectedAt: "2026-02-18T07:56:13.244857Z",
  durationSeconds: 1728,
};

const defaultNamespace = process.env.WATCH_NAMESPACE || "shop";
const pollIntervalMs = Number(process.env.WATCH_INTERVAL_MS ?? "10000");

const K8S_SERVICE_ACCOUNT_TOKEN_PATH =
  "/var/run/secrets/kubernetes.io/serviceaccount/token";

/**
 * In-cluster config only when pod SA exists; otherwise ~/.kube/config.
 * loadFromCluster() does not throw — without this guard, local runs use https://undefined:undefined.
 */
const loadKubeConfiguration = (): KubeConfig | null => {
  const kubeConfig = new KubeConfig();
  const inCluster =
    Boolean(process.env.KUBERNETES_SERVICE_HOST) &&
    fs.existsSync(K8S_SERVICE_ACCOUNT_TOKEN_PATH);

  if (inCluster) {
    kubeConfig.loadFromCluster();
    console.log("Loaded in-cluster Kubernetes configuration");
    return kubeConfig;
  }

  try {
    kubeConfig.loadFromDefault();
    console.log("Loaded local kubeconfig");
    return kubeConfig;
  } catch {
    console.warn(
      "Kubernetes configuration not found; automatic snapshot updates disabled.",
    );
    return null;
  }
};

const startDeploymentPoller = (kubeConfig: KubeConfig) => {
  const appsApi = kubeConfig.makeApiClient(AppsV1Api);

  /**
   * Poll Kubernetes Deployments listed in `knownDeployments` and update the snapshot with their status.
   */
  const poll = async () => {
    await Promise.all(
      knownDeployments.map(async (service) => {
        const namespace = service.namespace ?? defaultNamespace;

        try {
          const deployment = await appsApi.readNamespacedDeploymentStatus({
            name: service.deployment,
            namespace,
          });
          const available = deployment.status?.availableReplicas ?? 0;

          if (available > 0) {
            snapshotStore.upsertService({
              id: service.id,
              name: service.name,
              description: service.description,
              lastUpdated: new Date().toISOString(),
              status: "available",
              availableReplicas: available,
            });
          } else {
            snapshotStore.removeService(service.id);
          }
        } catch (error) {
          console.warn(
            `Failed to read deployment ${service.deployment} in namespace ${namespace}`,
            error instanceof Error ? error.message : error,
          );
          snapshotStore.upsertService({
            id: service.id,
            name: service.name,
            description: service.description,
            lastUpdated: new Date().toISOString(),
            status: "degraded",
            message:
              error instanceof Error ? error.message : "Unknown Kubernetes error",
          });
        }
      }),
    ).then(() => {
      const snapshot = snapshotStore.getSnapshot();
      console.log(
        `[deployment-poller] ${new Date().toISOString()} - ` +
          `${snapshot.services.length} services tracked`,
      );
    });
  };

  const runPoll = async () => {
    try {
      await poll();
    } catch (error) {
      console.error(
        "Deployment poll failed",
        error instanceof Error ? error.message : error,
      );
      throw error;
    }
  };

  runPoll().catch(() => {
    /* error logged above */
  });
  setInterval(() => {
    runPoll().catch(() => {
      /* error logged above */
    });
  }, pollIntervalMs);

  return runPoll;
};

kubeConfigRef = loadKubeConfiguration();
if (kubeConfigRef) {
  triggerDeploymentPoll = startDeploymentPoller(kubeConfigRef);
} else {
  console.warn(
    "Kubernetes configuration unavailable; snapshot watchers are disabled.",
  );
}

// ---------------------------------------------------------------------------
// Database viewer endpoints
// ---------------------------------------------------------------------------

const staticDbConnections: Record<string, string | undefined> = {
  "postgres-inventory": process.env.PG_INVENTORY_URL,
  "postgres-orders": process.env.PG_ORDERS_URL,
  "postgres-deliveries": process.env.PG_DELIVERIES_URL,
};

/**
 * Resolve a pg-branch connection on demand by querying the cluster for the
 * branch pod (via label selector) and the target deployment's DATABASE_URL.
 */
const resolvePgBranchConnection = async (
  dbId: string,
): Promise<string | undefined> => {
  if (!kubeConfigRef || !dbId.startsWith("pg-branch-")) return undefined;

  const coreApi = kubeConfigRef.makeApiClient(CoreV1Api);
  const customApi = kubeConfigRef.makeApiClient(CustomObjectsApi);

  // Find the BranchDatabase CR whose sanitized name matches dbId
  // Query both new "branchdatabases" and legacy "pgbranchdatabases" CRDs
  const [newResult, legacyResult] = await Promise.all([
    customApi.listNamespacedCustomObject({
      group: "dbs.mirrord.metalbear.co",
      version: "v1alpha1",
      namespace: defaultNamespace,
      plural: "branchdatabases",
    }).catch(() => ({ items: [] })),
    customApi.listNamespacedCustomObject({
      group: "dbs.mirrord.metalbear.co",
      version: "v1alpha1",
      namespace: defaultNamespace,
      plural: "pgbranchdatabases",
    }).catch(() => ({ items: [] })),
  ]);
  const newItems = (newResult as { items?: Array<Record<string, unknown>> }).items ?? [];
  const legacyItems = (legacyResult as { items?: Array<Record<string, unknown>> }).items ?? [];
  const items = [...newItems, ...legacyItems];
  console.log("[db-resolve] looking for dbId=%s, found %d CRD(s):", dbId, items.length, items.map(i => ((i.metadata as any)?.name)));

  const branch = items.find((item) => {
    const name = ((item.metadata as Record<string, unknown>)?.name as string) ?? "";
    const sanitized = `pg-branch-${sanitizeHostname(name)}`;
    console.log(`[db-resolve] comparing: "${sanitized}" === "${dbId}" → ${sanitized === dbId}`);
    return sanitized === dbId;
  });
  if (!branch) {
    console.warn(`[db-resolve] no matching branch found for dbId="${dbId}"`);
    return undefined;
  }

  const metadata = (branch.metadata ?? {}) as Record<string, unknown>;
  const branchName = metadata.name as string;

  // Find the branch pod via owner label
  const podList = await coreApi.listNamespacedPod({
    namespace: defaultNamespace,
    labelSelector: `db-owner-name=${branchName}`,
  });
  const pod = podList.items?.[0];
  if (!pod?.status?.podIP) {
    console.warn(`[db-resolve] branch pod for "${branchName}" has no IP yet`);
    return undefined;
  }

  const podIp = pod.status.podIP;
  console.log(`[db-resolve] found branch pod: ${pod.metadata?.name}, IP: ${podIp}`);
  const container = pod.spec?.containers?.[0];
  const envVars = container?.env ?? [];
  const password =
    envVars.find((e) => e.name === "POSTGRES_PASSWORD")?.value ??
    "postgres";
  const user =
    envVars.find((e) => e.name === "POSTGRES_USER")?.value ?? "postgres";

  // Discover the actual database name by querying the branch pod.
  // The schema may be copied into a named database (e.g. "orders") but mirrord
  // may route app connections to "postgres", so we check which database actually
  // has data in user tables, falling back to the first with user tables.
  const discoverUrl = `postgresql://${user}:${password}@${podIp}:5432/postgres`;
  const discoverPool = new pg.Pool({
    connectionString: discoverUrl,
    max: 1,
    connectionTimeoutMillis: 10000,
  });
  let dbName: string | undefined;
  try {
    const result = await discoverPool.query(
      `SELECT datname FROM pg_database
       WHERE datistemplate = false
       ORDER BY datname`,
    );
    const candidates: string[] = result.rows.map((r: { datname: string }) => r.datname);
    console.log(`[db-resolve] candidate databases: ${candidates.join(", ")}`);

    // Check each candidate for user tables with actual data.
    // We query tables directly instead of relying on pg_stat_user_tables
    // because stats counters (n_tup_ins) may be 0 in branch pods where data
    // was loaded via file copy rather than INSERT.
    let foundData = false;
    for (const candidate of candidates) {
      const checkPool = new pg.Pool({
        connectionString: `postgresql://${user}:${password}@${podIp}:5432/${candidate}`,
        max: 1,
        connectionTimeoutMillis: 5000,
      });
      try {
        const tablesResult = await checkPool.query(
          `SELECT table_name FROM information_schema.tables
           WHERE table_schema = 'public' AND table_type = 'BASE TABLE'
           ORDER BY table_name LIMIT 5`,
        );
        if (tablesResult.rows.length === 0) continue;

        // Track first DB with user tables as fallback
        if (!dbName) {
          dbName = candidate;
        }

        // Check if any table actually has rows
        for (const row of tablesResult.rows) {
          const dataCheck = await checkPool.query(
            `SELECT EXISTS(SELECT 1 FROM "${row.table_name}" LIMIT 1) AS has_rows`,
          );
          if (dataCheck.rows[0]?.has_rows) {
            dbName = candidate;
            foundData = true;
            console.log(`[db-resolve] found database with data: "${candidate}" (table: ${row.table_name})`);
            break;
          }
        }
        if (foundData) break;
      } finally {
        checkPool.end().catch(() => {});
      }
    }
    console.log(`[db-resolve] discovered database name: "${dbName}" from branch pod ${podIp}`);
  } catch (err) {
    // Pod may still be starting — return undefined so the caller retries
    // on the next request instead of caching a wrong fallback.
    console.warn(`[db-resolve] failed to discover db name from ${podIp}:`, err instanceof Error ? err.message : err);
    return undefined;
  } finally {
    discoverPool.end().catch(() => {});
  }

  if (!dbName) {
    // No user database found yet (schema copy may still be in progress)
    return undefined;
  }

  const connectionUrl = `postgresql://${user}:${password}@${podIp}:5432/${dbName}`;
  console.log(`[db-resolve] resolved connection for "${dbId}": postgresql://${user}:***@${podIp}:5432/${dbName}`);
  dynamicPgConnections.set(dbId, connectionUrl);
  return connectionUrl;
};

const resolveDbConnection = async (dbId: string): Promise<string | undefined> => {
  if (staticDbConnections[dbId]) return staticDbConnections[dbId];
  if (dynamicPgConnections.has(dbId)) return dynamicPgConnections.get(dbId);
  return resolvePgBranchConnection(dbId);
};

const pgPools = new Map<string, pg.Pool>();

const getPool = (connectionString: string): pg.Pool => {
  let pool = pgPools.get(connectionString);
  if (!pool) {
    console.log(`Creating pg pool for: ${connectionString.replace(/\/\/([^:]+):([^@]+)@/, "//$1:***@")}`);
    pool = new pg.Pool({
      connectionString,
      max: 3,
      idleTimeoutMillis: 30000,
      connectionTimeoutMillis: 30000,
    });
    pgPools.set(connectionString, pool);
  }
  return pool;
};

const dbTablesPaths = ["/db/:dbId/tables", "/visualization-shop/api/db/:dbId/tables"];
const dbTableDataPaths = ["/db/:dbId/tables/:tableName", "/visualization-shop/api/db/:dbId/tables/:tableName"];

const dbRateLimiter = rateLimit({
  windowMs: 60_000,
  max: 60,
  standardHeaders: true,
  legacyHeaders: false,
});

app.get(dbTablesPaths, dbRateLimiter, async (req, res) => {
  const dbId = req.params.dbId ?? "";
  let connectionString = await resolveDbConnection(dbId);
  if (!connectionString) {
    res.status(404).json({ error: "No connection configured for the requested database" });
    return;
  }

  try {
    const pool = getPool(connectionString);
    const result = await pool.query(
      `SELECT table_name FROM information_schema.tables
       WHERE table_schema = 'public'
       ORDER BY table_name`,
    );
    res.json({
      dbId,
      tables: result.rows.map((r: { table_name: string }) => r.table_name),
    });
  } catch (error) {
    // If the connection failed and this was a cached dynamic connection, invalidate and retry once
    if (dynamicPgConnections.has(dbId)) {
      console.warn("Connection failed for cached db:", dbId, "— retrying with fresh resolution");
      const oldConn = dynamicPgConnections.get(dbId)!;
      dynamicPgConnections.delete(dbId);
      const oldPool = pgPools.get(oldConn);
      if (oldPool) {
        pgPools.delete(oldConn);
        oldPool.end().catch(() => {});
      }
      connectionString = await resolvePgBranchConnection(dbId);
      if (connectionString) {
        try {
          const pool = getPool(connectionString);
          const result = await pool.query(
            `SELECT table_name FROM information_schema.tables
             WHERE table_schema = 'public'
             ORDER BY table_name`,
          );
          res.json({
            dbId,
            tables: result.rows.map((r: { table_name: string }) => r.table_name),
          });
          return;
        } catch (retryError) {
          console.error("Retry also failed for db:", dbId, retryError instanceof Error ? retryError.message : retryError);
          res.status(500).json({
            error: retryError instanceof Error ? retryError.message : "Failed to list tables",
          });
          return;
        }
      }
    }
    console.error("Failed to list tables for db:", dbId, error instanceof Error ? error.message : error);
    res.status(500).json({
      error: error instanceof Error ? error.message : "Failed to list tables",
    });
  }
});

const queryTableData = async (pool: pg.Pool, dbId: string, tableName: string, page: number, pageSize: number) => {
  const tableCheck = await pool.query(
    `SELECT table_name FROM information_schema.tables
     WHERE table_schema = 'public' AND table_name = $1`,
    [tableName],
  );
  if (tableCheck.rows.length === 0) return null;

  const validatedTable: string = tableCheck.rows[0].table_name;
  const countResult = await pool.query(
    `SELECT COUNT(*) AS total FROM "${validatedTable}"`,
  );
  const totalRows = parseInt(countResult.rows[0].total);
  const totalPages = Math.ceil(totalRows / pageSize);
  const offset = (page - 1) * pageSize;
  const dataResult = await pool.query(
    `SELECT * FROM "${validatedTable}" ORDER BY ctid DESC LIMIT $1 OFFSET $2`,
    [pageSize, offset],
  );
  return {
    dbId,
    tableName: validatedTable,
    columns: dataResult.fields.map((f) => f.name),
    rows: dataResult.rows,
    totalRows,
    page,
    pageSize,
    totalPages,
  };
};

app.get(dbTableDataPaths, dbRateLimiter, async (req, res) => {
  const dbId = req.params.dbId ?? "";
  const tableName = req.params.tableName ?? "";
  let connectionString = await resolveDbConnection(dbId);
  if (!connectionString) {
    res.status(404).json({ error: "No connection configured for the requested database" });
    return;
  }

  const page = Math.max(1, parseInt(req.query.page as string) || 1);
  const pageSize = Math.min(100, Math.max(1, parseInt(req.query.pageSize as string) || 50));

  try {
    const pool = getPool(connectionString);
    const result = await queryTableData(pool, dbId, tableName, page, pageSize);
    if (!result) {
      res.status(404).json({ error: "Table not found" });
      return;
    }
    res.json(result);
  } catch (error) {
    if (dynamicPgConnections.has(dbId)) {
      console.warn("Connection failed for cached db:", dbId, "— retrying with fresh resolution");
      const oldConn = dynamicPgConnections.get(dbId)!;
      dynamicPgConnections.delete(dbId);
      const oldPool = pgPools.get(oldConn);
      if (oldPool) {
        pgPools.delete(oldConn);
        oldPool.end().catch(() => {});
      }
      connectionString = await resolvePgBranchConnection(dbId);
      if (connectionString) {
        try {
          const pool = getPool(connectionString);
          const result = await queryTableData(pool, dbId, tableName, page, pageSize);
          if (!result) {
            res.status(404).json({ error: "Table not found" });
            return;
          }
          res.json(result);
          return;
        } catch (retryError) {
          console.error("Retry also failed for db:", dbId, retryError instanceof Error ? retryError.message : retryError);
          res.status(500).json({
            error: retryError instanceof Error ? retryError.message : "Failed to query table",
          });
          return;
        }
      }
    }
    console.error("Failed to query table for db:", dbId, error instanceof Error ? error.message : error);
    res.status(500).json({
      error: error instanceof Error ? error.message : "Failed to query table",
    });
  }
});

const dbUpdatePaths = ["/db/:dbId/update-cell", "/visualization-shop/api/db/:dbId/update-cell"];

app.patch(dbUpdatePaths, dbRateLimiter, async (req, res) => {
  const dbId = req.params.dbId ?? "";
  const { tableName, column, value, rowId } = req.body as {
    tableName?: string;
    column?: string;
    value?: unknown;
    rowId?: number;
  };
  if (!tableName || !column || value === undefined || rowId === undefined) {
    res.status(400).json({ error: "Missing tableName, column, value, or rowId" });
    return;
  }

  const connectionString = await resolveDbConnection(dbId);
  if (!connectionString) {
    res.status(404).json({ error: "No connection configured for the requested database" });
    return;
  }

  try {
    const pool = getPool(connectionString);
    // Validate table and column exist, and use the DB-returned names to avoid SQL injection
    const colCheck = await pool.query(
      `SELECT table_name, column_name FROM information_schema.columns
       WHERE table_schema = 'public' AND table_name = $1 AND column_name = $2`,
      [tableName, column],
    );
    if (colCheck.rows.length === 0) {
      res.status(404).json({ error: "Table or column not found" });
      return;
    }
    const safeTable = (colCheck.rows[0].table_name as string).replace(/"/g, '""');
    const safeColumn = (colCheck.rows[0].column_name as string).replace(/"/g, '""');
    await pool.query(
      `UPDATE "${safeTable}" SET "${safeColumn}" = $1 WHERE id = $2`,
      [value, rowId],
    );
    res.json({ success: true });
  } catch (error) {
    console.error("Failed to update cell:", error instanceof Error ? error.message : error);
    res.status(500).json({ error: error instanceof Error ? error.message : "Update failed" });
  }
});

app.listen(port, () => {
  console.log(`Shop visualization backend listening on port ${port}`);
});
