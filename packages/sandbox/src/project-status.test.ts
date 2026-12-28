import assert from "node:assert/strict";
import { expect, test } from "bun:test";
import { Code, createClient, createRouterTransport } from "@connectrpc/connect";
import * as docker from "@spitzli/docker";
import { DomainRoutes } from "@spitzli/kubernetes";
import { ProjectStatus } from "@spitzli/project-status";
import { projectStatus } from "./project-status.js";

function fixture(scenario: string) {
  return createClient(ProjectStatus,createRouterTransport(router=>router.service(ProjectStatus,projectStatus(scenario))));
}

test("Project Status accepts only canonical Core project IDs and keeps full precision", async () => {
  const client = fixture("populated");
  expect(ProjectStatus.typeName).toBe("example.projectstatus.v1.ProjectStatus");
  for (const value of ["9007199254740993","9223372036854775807"])
    expect((await client.getStatus({project:{value}})).status).toBe("ready");
  expect((await fixture("empty").getStatus({project:{value:"42"}})).status).toBe("");
  for (const value of ["","0","01","-1","9223372036854775808"])
    await assert.rejects(client.getStatus({project:{value}}),{code:Code.InvalidArgument});
  await assert.rejects(client.getStatus({}),{code:Code.InvalidArgument});
});

test("Docker exports only its two registered services, Kubernetes includes routes", () => {
  expect(docker.Container.typeName).toBe("spitzli.provider.hosting.v1.Container");
  expect(docker.WorkloadLogs.typeName).toBe("spitzli.provider.hosting.v1.WorkloadLogs");
  expect(Object.hasOwn(docker,"DomainRoutes")).toBeFalse();
  expect(DomainRoutes.typeName).toBe("spitzli.provider.hosting.v1.DomainRoutes");
});

test("the project host checks the nested project value without losing a digit",async()=>{
  const {createSandbox}=await import("./index.js");
  const id="9007199254740993";
  const {context}=createSandbox({plugins:["project-status"],scope:{kind:"project",id}});
  const client=context.client(ProjectStatus);
  expect((await client.getStatus({project:{value:id}})).status).toBe("ready");
  await assert.rejects(client.getStatus({project:{value:"9007199254740992"}}),{code:Code.PermissionDenied});
});
