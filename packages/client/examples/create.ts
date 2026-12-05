import { client, projectId, type ProjectId, type Transport } from '@spitzli/cloud-client';

export async function provision(transport: Transport, project: ProjectId, idempotencyKey: string, signal?: AbortSignal) {
  const cloud = client(transport);
  const receipt = await cloud.apps.create({
    project,
    name: 'hello-cloud',
    image: 'registry.example/hello@sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
  }, { idempotencyKey, signal });
  if (!receipt.app || !receipt.operation) throw new Error('Incomplete operation receipt');
  await cloud.operations.wait(project, receipt.operation, { signal });
  return cloud.apps.get(project, receipt.app, { signal });
}

export const exampleProject = projectId('123456789012345678');
