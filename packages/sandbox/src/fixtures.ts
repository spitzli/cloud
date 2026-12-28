import { Code, ConnectError, type ServiceImpl } from "@connectrpc/connect";
import type { Accounting } from "@spitzli/accounting";
import type { Backups } from "@spitzli/backup";
import type { Builds } from "@spitzli/build";
import type { Certificates } from "@spitzli/certificate";
import type { ContainerRegistry } from "@spitzli/container-registry";
import type { SourceControl } from "@spitzli/github-repository";
import { DeliveryState, type MailDelivery } from "@spitzli/mail";
import type { Networks } from "@spitzli/network";
import type { Notifications } from "@spitzli/notification";
import type { Observability } from "@spitzli/observability";
import type { PubSub } from "@spitzli/pubsub";
import type { DomainRegistrar } from "@spitzli/registrar";
import type { SecretBindings } from "@spitzli/secrets";
import type { Streams } from "@spitzli/stream";
import type { Support } from "@spitzli/support";
import type { Tax } from "@spitzli/tax";

// These reads describe an existing synthetic resource. No mutation, signing,
// verification, real credential, invoice or external delivery is simulated.
export function fixtures(scenario: string): Record<string, object> {
  const empty = scenario === "empty";
  const observedRegion = "eu-central";
  const now = BigInt(Math.floor(Date.now() / 1000));
  const time = (offset: bigint) => ({ seconds: now + offset, nanos: 0 });
  const imageDigest = "sha256:" + "ab".repeat(32);
  const artifact = () => ({ areaId: "demo", objectId: "bundle", sha256: new Uint8Array(32).fill(0xab), sizeBytes: 4096n });
  const commit = { repositoryBindingId: "demo", objectId: "cd".repeat(20) };

  function found(id: string) {
    if (empty || id !== "demo") throw new ConnectError("Fixture not found", Code.NotFound);
    return id;
  }
  function getOperation({ operationId }: { operationId: string }) {
    return { operationId: found(operationId), phase: 3 as const, resourceId: "demo", revision: 1n };
  }

  return {
    SourceControl: {
      getOperation,
      resolve({ repositoryBindingId, gitRef }) {
        found(repositoryBindingId);
        if (!["main", "refs/heads/main", commit.objectId].includes(gitRef))
          throw new ConnectError("Unknown ref", Code.NotFound);
        return commit;
      },
      getExport({ resourceId }) {
        found(resourceId);
        return { commit, source: artifact() };
      },
    } satisfies Partial<ServiceImpl<typeof SourceControl>>,
    MailDelivery: {
      getOperation,
      getDelivery: ({ resourceId }) => ({
        messageId: found(resourceId), state: DeliveryState.DELIVERED, observedAt: time(-60n),
      }),
    } satisfies Partial<ServiceImpl<typeof MailDelivery>>,
    Notifications: {
      getOperation,
      getDelivery: ({ resourceId }) => ({
        notificationId: found(resourceId), acceptedAt: time(-90n), deliveredAt: time(-60n),
      }),
    } satisfies Partial<ServiceImpl<typeof Notifications>>,
    Networks: {
      getOperation,
      get: ({ resourceId }) => ({
        networkId: found(resourceId), revision: 1n, cidr: "10.0.0.0/24", observedRegion, attachmentCount: 2,
      }),
    } satisfies Partial<ServiceImpl<typeof Networks>>,
    Backups: {
      getOperation,
      get: ({ resourceId }) => ({
        snapshotId: found(resourceId), sourceBindingId: "demo", observedRegion, capturedAt: time(-3600n),
        verifiedAt: time(-3500n), retainUntil: time(604800n), sizeBytes: 1048576n, sha256: artifact().sha256,
      }),
    } satisfies Partial<ServiceImpl<typeof Backups>>,
    Builds: {
      getOperation,
      get: ({ resourceId }) => ({
        buildId: found(resourceId), revision: 1n, phase: 3, observedRegion, imageDigest,
        provenance: artifact(), logsBindingId: "demo",
      }),
    } satisfies Partial<ServiceImpl<typeof Builds>>,
    ContainerRegistry: {
      getOperation,
      resolve({ repositoryBindingId, reference }) {
        found(repositoryBindingId);
        if (reference.value !== (reference.case === "tag" ? "latest" : imageDigest))
          throw new ConnectError("Unknown image", Code.NotFound);
        return { repositoryBindingId, digest: imageDigest, sizeBytes: 10485760n, platforms: ["linux/amd64", "linux/arm64"], observedRegions: [observedRegion] };
      },
    } satisfies Partial<ServiceImpl<typeof ContainerRegistry>>,
    Accounting: {
      getOperation,
      get: ({ resourceId }) => ({
        postingId: found(resourceId), revision: 1n, sourceDocumentId: "demo", bookedAt: time(-600n),
        outstanding: { currency: "EUR", minorUnits: 1200n },
      }),
    } satisfies Partial<ServiceImpl<typeof Accounting>>,
    Certificates: {
      getOperation,
      get: ({ resourceId }) => ({
        certificateId: found(resourceId), revision: 1n, serialNumber: "01", asciiNames: ["demo.example.test"],
        validFrom: time(-86400n), validUntil: time(7776000n), destination: { slot: "tls", bindingId: "demo" },
      }),
    } satisfies Partial<ServiceImpl<typeof Certificates>>,
    DomainRegistrar: {
      getOperation,
      get: ({ resourceId }) => ({
        registrationId: found(resourceId), asciiDomain: "demo.example.test", revision: 1n,
        nameservers: ["ns1.example.test", "ns2.example.test"], expiresAt: time(31536000n), autoRenew: true,
      }),
      quote({ asciiDomain, years }) {
        if (!asciiDomain.endsWith(".example.test") || years < 1 || years > 10)
          throw new ConnectError("Expected *.example.test and 1 to 10 years", Code.InvalidArgument);
        return { quoteId: "demo", available: empty || asciiDomain !== "demo.example.test",
          total: { currency: "EUR", minorUnits: 1200n * BigInt(years) }, expiresAt: time(900n) };
      },
    } satisfies Partial<ServiceImpl<typeof DomainRegistrar>>,
    SecretBindings: {
      getOperation,
      describe: ({ resourceId }) => ({
        binding: { slot: "tls", bindingId: found(resourceId) }, revision: 1n, rotatedAt: time(-3600n), expiresAt: time(7776000n),
      }),
    } satisfies Partial<ServiceImpl<typeof SecretBindings>>,
    Support: {
      getOperation,
      listCases: ({ page }) => ({ items: empty || page?.cursor ? [] : [
        { caseId: "demo", subject: "Example support request", updatedAt: time(-60n) },
      ] }),
    } satisfies Partial<ServiceImpl<typeof Support>>,
    Observability: {
      queryMetrics({ resourceId, queryProfileId, start, end, stepSeconds, page }) {
        if (empty || page?.cursor) return { series: [] };
        found(resourceId);
        if (queryProfileId !== "cpu" || !start || !end || !stepSeconds || end.seconds < start.seconds)
          throw new ConnectError("Expected cpu and a time window with a positive step", Code.InvalidArgument);
        const step = BigInt(stepSeconds);
        const points = [];
        for (let seconds = start.seconds; seconds <= end.seconds && points.length < 60; seconds += step)
          points.push({ time: { seconds }, value: 10 + points.length % 8 });
        return { series: [{ metric: "cpu", unit: "%", points }] };
      },
      lookupTrace({ resourceId, traceId }) {
        found(resourceId);
        if (traceId.length !== 16 || !traceId.every(b => b === 1)) throw new ConnectError("Unknown trace", Code.NotFound);
        return { traceId, startedAt: time(-60n), durationMicros: 4000n, spanCount: 3 };
      },
    } satisfies Partial<ServiceImpl<typeof Observability>>,
    Streams: {
      read({ target, offset, maxBytes }) {
        if (target?.topicBindingId !== "demo" || target.partition !== 0) throw new ConnectError("Unknown partition", Code.NotFound);
        const value = new TextEncoder().encode("Example event");
        const items = empty || offset !== 0n || (maxBytes && maxBytes < value.length) ? [] : [{ value, contentType: "text/plain" }];
        return { offsets: { first: offset, next: offset + BigInt(items.length) }, items, highWatermark: empty ? 0n : 1n };
      },
    } satisfies Partial<ServiceImpl<typeof Streams>>,
    PubSub: { getOperation } satisfies Partial<ServiceImpl<typeof PubSub>>,
    Tax: { getOperation } satisfies Partial<ServiceImpl<typeof Tax>>,
  };
}
