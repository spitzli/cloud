import { expect, test } from "bun:test";
import { Code, ConnectError, createClient, createRouterTransport } from "@connectrpc/connect";
import { SourceControl } from "@spitzli/github-repository";
import { Networks } from "@spitzli/network";
import { Backups } from "@spitzli/backup";
import { MailDelivery, DeliveryState } from "@spitzli/mail";
import { Support } from "@spitzli/support";
import { Observability } from "@spitzli/observability";
import { Streams } from "@spitzli/stream";
import { fixtures } from "./fixtures.js";

function clients(scenario: string) {
  const handlers = fixtures(scenario);
  const transport = createRouterTransport(router => {
    for (const service of [SourceControl, Networks, Backups, MailDelivery, Support, Observability, Streams])
      router.service(service, handlers[service.name]!);
  });
  return {
    git: createClient(SourceControl, transport),
    mail: createClient(MailDelivery, transport),
    networks: createClient(Networks, transport),
    backups: createClient(Backups, transport),
    support: createClient(Support, transport),
    metrics: createClient(Observability, transport),
    streams: createClient(Streams, transport),
  };
}

async function rejects(call: Promise<unknown>, code: Code) {
  const error: unknown = await call.catch((e: unknown) => e);
  expect(error).toBeInstanceOf(ConnectError);
  expect((error as ConnectError).code).toBe(code);
}

test("demo operations and reads agree, unknown resources are missing and mutations stay unimplemented", async () => {
  const { git, mail, networks, backups } = clients("populated");
  const lookup = { resourceId: "demo" };
  const operation = { operationId: "demo" };
  const commit = await git.resolve({ repositoryBindingId: "demo", gitRef: "main" });
  expect((await git.getExport(lookup)).commit).toEqual(commit);
  expect((await mail.getDelivery(lookup)).state).toBe(DeliveryState.DELIVERED);
  expect((await networks.get(lookup)).networkId).toBe((await networks.getOperation(operation)).resourceId);
  expect((await backups.get(lookup)).snapshotId).toBe((await backups.getOperation(operation)).resourceId);
  await rejects(mail.getOperation({ operationId: "other" }), Code.NotFound);
  await rejects(git.resolve({ repositoryBindingId: "demo", gitRef: "other" }), Code.NotFound);
  await rejects(mail.send({}), Code.Unimplemented);
  await rejects(backups.restore({}), Code.Unimplemented);
  await rejects(networks.ensure({}), Code.Unimplemented);
});

test("bounded timeline, trace, streams and empty scenario return Connect payloads", async () => {
  const { metrics, streams, support } = clients("populated");
  const target = { topicBindingId: "demo" };
  expect((await streams.read({ target })).offsets?.next).toBe(1n);
  expect((await streams.read({ target, maxBytes: 2 })).items).toHaveLength(0);
  expect((await streams.read({ target, offset: 1n })).items).toHaveLength(0);
  expect((await support.listCases({})).items).toHaveLength(1);
  const traceId = new Uint8Array(16).fill(1);
  expect((await metrics.lookupTrace({ traceId, resourceId: "demo" })).traceId).toEqual(traceId);
  const query = { resourceId: "demo", queryProfileId: "cpu", start: { seconds: 1n }, end: { seconds: 100000n }, stepSeconds: 1 };
  expect((await metrics.queryMetrics(query)).series[0]?.points).toHaveLength(60);
  await rejects(metrics.queryMetrics({ ...query, stepSeconds: 0 }), Code.InvalidArgument);
  const empty = clients("empty");
  expect((await empty.streams.read({ target })).items).toHaveLength(0);
  expect((await empty.support.listCases({})).items).toHaveLength(0);
  await rejects(empty.mail.getDelivery({ resourceId: "demo" }), Code.NotFound);
  await rejects(empty.git.getOperation({ operationId: "demo" }), Code.NotFound);
});
