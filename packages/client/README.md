# Spitzli Cloud TypeScript SDK

Use `@spitzli/cloud` for Connect in browsers and fetch-capable runtimes.
Use `@spitzli/cloud/node` for native gRPC on Node.js.
The package includes the generated service descriptors and TypeScript types.

See the [SDK guide](https://docs.spitzli.cloud/developers/sdks).

## Cursor pagination

Pass a cursor string or an options object to `iam.listGroups`,
`iam.listPolicyProjects`, `storage.listAreas` and `storage.list`.
The optional `pageSize` is an integer from 1 through 50 and defaults to 50.
Keep IDs as strings. Each page starts strictly after the previous cursor.

```ts
let after: string | undefined;
do {
  const page = await iam.listPolicyProjects({ after, pageSize: 10 }, signal);
  for (const project of page.items) console.log(project.id);
  after = page.nextCursor;
} while (after !== undefined);
```

The same bounds apply to IAM RPCs for projects, groups and service-account
apps. The main Apps API keeps its own default of 16 and maximum of 20.

For REST lists of workspaces, projects, members, workspace roles, organizations,
organization invitations, transfers, instances, instance audit events, IAM
groups, workload apps, file areas and files, send `?pageSize=10` and pass
`nextCursor` as `after` on the next request. Workspace roles paginate the
custom roles only. The predefined roles and permissions remain available on
every page. `GET /v1/account/mcp-delegations` keeps its JSON array and returns
the next cursor in the `X-Next-Cursor` response header when more entries exist.
