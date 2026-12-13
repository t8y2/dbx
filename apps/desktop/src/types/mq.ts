// Message queue admin types, matching dbx-core/src/mq/types.rs

import type { KafkaTlsConfig } from "@/lib/connection/kafkaTlsOptions";

export type MqSystemKind = "pulsar" | "kafka" | "rocketmq" | "rabbitmq";

export interface MqCapabilities {
  supportsListTopics?: boolean;
  supportsCreateTopic?: boolean;
  supportsDeleteTopic?: boolean;
  supportsTopicStats?: boolean;
  supportsBrokerAdmin?: boolean;
  supportsProducerListing?: boolean;
  supportsTenants: boolean;
  supportsNamespaces: boolean;
  supportsPartitionedTopics: boolean;
  supportsSubscriptions: boolean;
  supportsCreateSubscription: boolean;
  supportsResetCursor: boolean;
  supportsSkipMessages: boolean;
  supportsClearBacklog: boolean;
  supportsPeekMessages: boolean;
  supportsExpireMessages: boolean;
  supportsRateLimits: boolean;
  supportsBacklogQuota: boolean;
  supportsRetention: boolean;
  supportsPermissions: boolean;
  supportsGeoReplication: boolean;
  supportsTokenManagement: boolean;
  supportsRawAdminApi: boolean;
  supportsSendMessage?: boolean;
  supportsMessageQuery?: boolean;
  supportsDlq?: boolean;
  supportsMessageTrace?: boolean;
  supportsExchanges?: boolean;
  supportsClientConnections?: boolean;
  /** RabbitMQ: user & virtual-host permission management. */
  supportsUserPermissions?: boolean;
  /** RabbitMQ: virtual-host policy management. */
  supportsPolicies?: boolean;
  /** RabbitMQ: cluster overview & node monitoring via the management API. */
  supportsClusterMonitoring?: boolean;
}

export interface MqClusterInfo {
  systemKind: MqSystemKind;
  serverVersion?: string;
  resolvedProfile: string;
  versionDetection: string;
  capabilities: MqCapabilities;
  extra?: unknown;
}

export interface MqAuth {
  kind: "none" | "token" | "basic" | "apiKey" | "oauth2";
  token?: string;
  username?: string;
  password?: string;
  header?: string;
  value?: string;
  issuerUrl?: string;
  clientId?: string;
  clientSecret?: string;
  audience?: string;
  scope?: string;
}

export interface MqAdminConfig {
  systemKind: MqSystemKind;
  adminUrl: string;
  auth?: MqAuth;
  tlsSkipVerify?: boolean;
  tls?: KafkaTlsConfig;
  pinnedVersion?: string;
  tokenSigning?: MqTokenSigningConfig;
  extra?: unknown;
}

export type MqTokenSigningAlgorithm = "hs256" | "rs256";

export interface MqTokenSigningConfig {
  algorithm: MqTokenSigningAlgorithm;
  key: string;
}

export interface MqTokenIssueRequest {
  subject: string;
  expiresInSeconds?: number;
  scope?: PolicyScope;
  actions: AuthAction[];
  note?: string;
}

export interface MqTokenRecord {
  id: string;
  connectionId: string;
  subject: string;
  algorithm: MqTokenSigningAlgorithm;
  tokenFingerprint: string;
  scope?: PolicyScope;
  actions: AuthAction[];
  expiresAt?: string;
  createdAt: string;
  note: string;
}

export interface MqIssuedToken {
  token: string;
  record: MqTokenRecord;
}

// Tenant
export interface TenantInfo {
  name: string;
  adminRoles: string[];
  allowedClusters: string[];
}

export interface TenantConfig {
  adminRoles: string[];
  allowedClusters: string[];
}

// Namespace
export interface NamespaceRef {
  tenant: string;
  namespace: string;
}

export interface NamespaceInfo {
  tenant: string;
  namespace: string;
  adminRoles: string[];
}

export interface NamespaceConfig {
  clusters?: string[];
  bundles?: number;
}

// Topic
export interface TopicRef {
  tenant: string;
  namespace: string;
  topic: string;
  persistent: boolean;
  partitioned?: boolean;
  /** RocketMQ create hint: NORMAL / DELAY / FIFO / TRANSACTION */
  messageType?: string;
  brokerName?: string;
  readQueueNums?: number;
  writeQueueNums?: number;
  perm?: number;
}

export type RocketMqTopicMessageType = "NORMAL" | "DELAY" | "FIFO" | "TRANSACTION" | "UNSPECIFIED" | "RETRY" | "DLQ" | "SYSTEM";

export interface TopicInfo {
  name: string;
  shortName: string;
  partitioned: boolean;
  partitions?: number;
  persistent: boolean;
  internal?: boolean;
  messageType?: RocketMqTopicMessageType | string;
  /** RabbitMQ: owning virtual host, present when listing across all vhosts. */
  namespace?: string;
  /** RabbitMQ total queue messages, including ready and unacknowledged messages. */
  messageCount?: number;
  /** RabbitMQ messages ready for delivery. */
  messagesReady?: number;
  /** RabbitMQ messages delivered but not yet acknowledged. */
  messagesUnacked?: number;
  /** RabbitMQ queue: auto-delete flag. */
  autoDelete?: boolean;
  /** RabbitMQ queue: exclusive flag. */
  exclusive?: boolean;
  /** RabbitMQ queue: state (running / idle / flow / blocked ...). */
  state?: string;
  /** RabbitMQ queue: type (classic / quorum / stream), from the management API `type` field or x-queue-type. */
  queueType?: string;
  /** RabbitMQ queue: x-arguments preserving the original JSON value types. */
  arguments?: Record<string, unknown>;
  /** RabbitMQ queue: consumer count. */
  consumerCount?: number;
  /** RabbitMQ queue: publish rate (msg/s) when the management API sampled message_stats. */
  publishRate?: number;
  /** RabbitMQ queue: deliver/get rate (msg/s). */
  deliverRate?: number;
  /** RabbitMQ queue: ack rate (msg/s). */
  ackRate?: number;
}

export interface ListTopicsOpts {
  includeNonPersistent?: boolean;
}

export type MqListSort = "name" | "messagesReady";

export interface MqListPageRequest {
  /** One-based page number. */
  page: number;
  pageSize: number;
  search?: string;
  sort?: MqListSort;
  sortDescending?: boolean;
}

export interface MqListPage<T> {
  items: T[];
  page: number;
  pageSize: number;
  /** Number of items matching the current search across all pages. */
  totalCount: number;
  hasMore: boolean;
}

export interface TopicStats {
  msgRateIn: number;
  msgRateOut: number;
  msgThroughputIn: number;
  msgThroughputOut: number;
  storageSize: number;
  backlogSize: number;
  msgInCounter: number;
  msgOutCounter: number;
  subscriptionCount: number;
  producerCount: number;
  /** RabbitMQ: true when the management API exposed no message_stats sample, so msgRateIn/Out must be rendered as "no data" rather than a real rate of 0. */
  ratesUnavailable?: boolean;
  raw?: unknown;
}

// Subscription
export interface SubscriptionInfo {
  name: string;
  subType: string;
  msgBacklog: number;
  msgRateOut: number;
  msgThroughputOut: number;
  consumers: ConsumerInfo[];
  /** RocketMQ subscribed topics (cluster-wide listing). */
  topics?: string[];
  /** Online clients for RocketMQ groups or Kafka topic subscriptions; absent when unavailable. */
  onlineMembers?: number;
  /** RocketMQ consumer group delivery type: NORMAL / FIFO / SYSTEM. */
  consumerGroupType?: string;
  /** RocketMQ consumer group message model: CLUSTERING / BROADCASTING. */
  messageModel?: string;
  /** When true, backlog probe failed — do not render msgBacklog as healthy zero. */
  backlogUnavailable?: boolean;
}

export interface KafkaConsumerGroupPartitionLag {
  topic: string;
  partition: number;
  leaderHost?: string | null;
  consumerHost?: string | null;
  currentOffset?: number;
  endOffset?: number;
  lag?: number;
}

export interface KafkaConsumerGroupSummary {
  groupId: string;
  state: string;
  simpleGroup: boolean;
  memberCount?: number;
  topics: string[];
  totalLag?: number;
  lagAvailable: boolean;
  partitions: KafkaConsumerGroupPartitionLag[];
  error?: string;
}

export interface KafkaConsumerGroupSnapshot {
  groups: KafkaConsumerGroupSummary[];
}

export interface RocketMqConsumerGroupConfig {
  groupName: string;
  consumeEnable: boolean;
  consumeFromMinEnable?: boolean;
  consumeBroadcastEnable: boolean;
  consumeMessageOrderly?: boolean;
  retryQueueNums: number;
  retryMaxTimes?: number;
  brokerId: number;
  whichBrokerWhenConsumeSlowly?: number;
}

export interface ConsumerInfo {
  consumerName: string;
  msgRateOut: number;
  msgThroughputOut: number;
  availablePermits: number;
  address: string;
  clientVersion: string;
}

export interface ProducerInfo {
  producerId: number;
  producerName: string;
  msgRateIn: number;
  msgThroughputIn: number;
  address: string;
  clientVersion: string;
}

export type ResetPosition = { kind: "earliest" } | { kind: "latest" } | { kind: "timestamp"; timestampMs: number } | { kind: "partitionOffset"; partition: number; offset: number } | { kind: "messageId"; ledgerId: number; entryId: number };

export type SkipCount = { kind: "all" } | { kind: "count"; count: number };

/** Per-queue consume progress (RocketMQ Dashboard consume-detail / Kafka lag rows). */
export interface PartitionBacklog {
  partition: number;
  /** Consumer committed offset (`consumerOffset`). */
  currentOffset: number;
  /** Broker max offset (`brokerOffset`). */
  endOffset: number;
  lag: number;
  brokerName?: string;
  /** Last consume message store timestamp (ms). `0` means unavailable. */
  lastTimestamp?: number;
  consumerClient?: string;
}

export interface BacklogStats {
  msgBacklog: number;
  backlogSize: number;
  /** Optional queue-level progress; omitted or empty when adapter only exposes totals. */
  partitions?: PartitionBacklog[];
}

export interface KafkaBrokerConfig {
  configs: Record<string, { value: string | null; source: string; isSensitive: boolean; isReadOnly: boolean; isDefault: boolean }>;
  configSupported?: boolean;
  unsupportedReason?: string;
}

export interface ClusterInfo {
  clusterId?: string;
  brokerCount: number;
  controllerId?: number;
  controllerHost?: string;
  brokers: BrokerNode[];
  raw?: Record<string, unknown>;
}

export interface BrokerNode {
  id: number;
  host: string;
  port: number;
  rack?: string;
  brokerName?: string;
  role?: string;
}

export interface PeekedMessage {
  position: number;
  messageId?: string;
  key?: string;
  publishTime?: string;
  eventTime?: string;
  exchange?: string;
  redelivered?: boolean;
  properties: Record<string, string>;
  headers: Record<string, string>;
  payloadBase64: string;
  payloadText?: string;
}

export interface PeekMessagesResult {
  messages: PeekedMessage[];
  /** True when the broker could not finish the requested snapshot before its limit. */
  incomplete: boolean;
  /** Number of broker records scanned to produce this result, when reported by the adapter. */
  scannedCount?: number;
}

export interface PeekMessagesOptions {
  /** Kafka only. Omitted starts at earliest unless a legacy caller supplies offset. */
  startPosition?: "latest" | "earliest" | "offset" | "timestamp";
  /** Epoch milliseconds; Kafka resolves the first record batch at or after this time per partition. */
  timestamp?: number;
  /** Epoch milliseconds; optional inclusive upper bound for a timestamp read. */
  endTimestamp?: number;
  /** 仅 timestamp 窗口模式生效：newest 让 agent 从截止时间一侧倒序回扫读取。 */
  sortOrder?: string;
  /** Kafka only. Case-insensitive substring filter applied server-side across key, payload, and headers. */
  keyword?: string;
  partition?: number;
  offset?: number;
}

export type KafkaScanMode = "last" | "timeWindow" | "offsetRange" | "earliest";
export type KafkaScanSortOrder = "newest" | "oldest";

export interface KafkaScanFilter {
  key?: string;
  keyRegex?: string;
  keyword?: string;
  ignoreCase?: boolean;
  expr?: string;
}

export interface KafkaScanRequest {
  topic: string;
  mode?: KafkaScanMode;
  partitions?: number[];
  keyPartition?: boolean;
  lastPerPartition?: number;
  sinceMs?: number;
  untilMs?: number;
  offsetFrom?: number;
  offsetTo?: number;
  sortOrder?: KafkaScanSortOrder;
  maxResultMessages?: number;
  timeoutMs?: number;
  noCache?: boolean;
  clientScanId?: string;
  filter?: KafkaScanFilter;
}

export interface KafkaHeaderEntry {
  key: string;
  value: string;
  isBinary: boolean;
}

export interface KafkaScannedMessage {
  partition: number;
  offset: number;
  timestamp: number;
  key?: string;
  keyIsBinary: boolean;
  headers: Record<string, string>;
  headerEntries: KafkaHeaderEntry[];
  payloadBase64: string;
  payloadText?: string;
  size: number;
  valueTruncated: boolean;
}

export interface KafkaScanPartitionRange {
  partition: number;
  fromOffset: number;
  toOffset: number;
}

export interface KafkaScanCacheSummary {
  enabled: boolean;
  eligible: boolean;
  reason: string;
  hitMessages: number;
  fetchedMessages: number;
  evicted: number;
  totalEntries: number;
  totalBytes: number;
  physicalBytes: number;
  maxEntries: number;
  maxBytes: number;
}

export interface KafkaScanResult {
  scanId: string;
  topic: string;
  totalScanned: number;
  matched: number;
  matchedRaw?: number;
  truncated: boolean;
  cancelled: boolean;
  warnings: string[];
  elapsedMs: number;
  messages: KafkaScannedMessage[];
  partitionRanges: KafkaScanPartitionRange[];
  skippedNonUtf8Key: number;
  keyPartition?: number;
  keyPartitionCount?: number;
  servedFromCache: boolean;
  cacheSummary?: KafkaScanCacheSummary;
}

export interface KafkaKeyPartitionResult {
  topic: string;
  key: string;
  partition: number;
  partitionCount: number;
  algorithm: string;
}

export interface KafkaCacheConfig {
  enabled: boolean;
  maxEntries: number;
  maxBytes: number;
}

export interface KafkaCacheStats {
  enabled: boolean;
  totalEntries: number;
  totalBytes: number;
  physicalBytes: number;
  maxEntries: number;
  maxBytes: number;
  totalHits: number;
  totalFetches: number;
  totalEvicted: number;
  topicCount: number;
  corruptFiles: number;
}

export interface KafkaCacheClearResult {
  freedBytes: number;
  physicalBytesBefore: number;
  physicalBytesAfter: number;
  removedCorruptFiles: number;
}

// Policy scope
export type PolicyScope = { level: "namespace"; tenant: string; namespace: string } | { level: "topic"; tenant: string; namespace: string; topic: string; persistent: boolean };

export interface PublishRate {
  publishThrottlingRateInMsg: number;
  publishThrottlingRateInByte: number;
}

export interface DispatchRate {
  dispatchThrottlingRateInMsg: number;
  dispatchThrottlingRateInByte: number;
  ratePeriodInSecond: number;
}

export interface SubscribeRate {
  subscribeThrottlingRatePerConsumer: number;
  ratePeriodInSecond: number;
}

export interface BacklogQuota {
  limitSize: number;
  limitTime: number;
  policy: string;
  quotaType: string;
}

export interface RetentionPolicy {
  retentionTimeInMinutes: number;
  retentionSizeInMb: number;
  /** Kafka 专用：仅当用户改过保留时间才下发，避免未修改字段被覆盖。 */
  writeRetentionTime?: boolean;
  /** Kafka 专用：仅当用户改过保留大小才下发。 */
  writeRetentionSize?: boolean;
}

export type AuthAction = "produce" | "consume" | "functions" | "sources" | "sinks" | "packages";

export type PermissionMap = Record<string, AuthAction[]>;

// Exchange / Binding (RabbitMQ)
export type MqExchangeType = "direct" | "fanout" | "topic" | "headers";

export interface MqExchangeInfo {
  name: string;
  type: MqExchangeType | string;
  durable: boolean;
  autoDelete: boolean;
  internal: boolean;
  /** RabbitMQ: owning virtual host, present when listing across all vhosts. */
  namespace?: string;
}

export interface MqExchangeCreateRequest {
  name: string;
  type: MqExchangeType | string;
  durable?: boolean;
  autoDelete?: boolean;
}

export type MqBindingDestinationType = "queue" | "exchange";

export interface MqBindingInfo {
  source: string;
  destination: string;
  destinationType: MqBindingDestinationType | string;
  routingKey?: string;
  arguments?: Record<string, unknown>;
  /** RabbitMQ: owning virtual host, present when listing across all vhosts. */
  namespace?: string;
}

export interface MqBindingListFilter {
  exchange?: string;
  queue?: string;
}

// Client connections / channels (RabbitMQ)
export interface MqClientConnectionInfo {
  /** Server-side connection name (`host:port -> host:port`). */
  name: string;
  user: string;
  peerHost: string;
  peerPort: number;
  state: string;
  /** Number of channels open on this connection. */
  channels: number;
  /** Receive rate (bytes/s), when the management API reports it. */
  recvRate?: number;
  /** Send rate (bytes/s), when the management API reports it. */
  sendRate?: number;
  /** Connection establishment time (epoch milliseconds), when reported. */
  connectedAt?: number;
  /** RabbitMQ: virtual host the connection is bound to, present when listing across all vhosts. */
  namespace?: string;
}

export interface MqChannelInfo {
  /** Channel name (`<connection name> (<channel number>)`). */
  name: string;
  /** Name of the connection this channel belongs to, when reported. */
  connectionName?: string;
  state: string;
  prefetch?: number;
  messagesUnacked?: number;
  consumerCount?: number;
  /** RabbitMQ: virtual host the channel belongs to, present when listing across all vhosts. */
  namespace?: string;
}

// Users & vhost permissions (RabbitMQ)
export interface MqUserInfo {
  name: string;
  tags: string[];
}

export interface MqVhostPermission {
  user: string;
  /** RabbitMQ virtual host the permission applies to. */
  vhost: string;
  configure: string;
  write: string;
  read: string;
}

export interface MqUserPermissionListFilter {
  virtualHost?: string;
  user?: string;
  /** List across all virtual hosts (every row carries its own vhost). */
  allVhosts?: boolean;
}

export interface MqUserPermissionPatterns {
  configure?: string;
  write?: string;
  read?: string;
}

// Policies (RabbitMQ)
export interface MqPolicyInfo {
  name: string;
  /** RabbitMQ virtual host the policy lives in. */
  vhost: string;
  pattern: string;
  applyTo: string;
  priority: number;
  definition: Record<string, unknown>;
}

export interface MqPolicyListFilter {
  virtualHost?: string;
  /** List across all virtual hosts (every policy carries its own vhost). */
  allVhosts?: boolean;
}

export interface MqPolicyUpsertRequest {
  name: string;
  pattern: string;
  /** Defaults to "queues" on the server. */
  applyTo?: string;
  /** Defaults to 0 on the server. */
  priority?: number;
  definition: Record<string, unknown>;
}

// Cluster overview & nodes (RabbitMQ)
export interface MqOverviewInfo {
  messagesReady?: number;
  messagesUnacked?: number;
  publishRate?: number;
  deliverRate?: number;
  ackRate?: number;
  totalQueues?: number;
  totalExchanges?: number;
  totalConnections?: number;
  totalChannels?: number;
  totalConsumers?: number;
}

export interface MqNodeInfo {
  name: string;
  running: boolean;
  memUsed?: number;
  memLimit?: number;
  diskFree?: number;
  fdUsed?: number;
  fdTotal?: number;
  socketsUsed?: number;
  socketsTotal?: number;
  uptimeMs?: number;
}

// Raw request
export interface MqRawRequest {
  method: string;
  path: string;
  query?: Record<string, string>;
  body?: unknown;
}

export interface MqRawResponse {
  status: number;
  body: unknown;
  text?: string;
}

// Send message (produce)
export interface SendMessageRequest {
  topic: string;
  key?: string;
  payloadBase64: string;
  payloadText?: string;
  headers: Record<string, string>;
  partition?: number;
  /** RabbitMQ: AMQP BasicProperties, separate from custom headers. */
  properties?: Record<string, string>;
  /** RabbitMQ: target exchange; empty means the default exchange. */
  exchange?: string;
  /** RabbitMQ: routing key used when publishing to an exchange. */
  routingKey?: string;
  /** RabbitMQ: virtual host the exchange/queue lives in. */
  namespace?: string;
}

export interface SendMessageResponse {
  topic: string;
  /** Absent when the transport does not report the actual physical queue. */
  partition?: number | null;
  offset: number;
  timestamp?: string;
}
