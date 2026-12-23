const decimal = { type: 'string', pattern: '^[1-9][0-9]{0,18}$' };
export const pageSize = {
  name: 'pageSize', in: 'query', required: false,
  schema: { type: 'integer', minimum: 1, maximum: 50, default: 50 },
  description: 'Maximum number of items to return.',
};
export const delegationPaths = {
  '/v1/account/mcp-delegations': {
    get: {
      operationId: 'listMcpDelegations',
      summary: 'List account MCP delegations in ascending ID order',
      parameters: [
        { name: 'after', in: 'query', schema: decimal, description: 'Exclusive cursor from X-Next-Cursor.' },
        pageSize,
      ],
      responses: {
        200: {
          description: 'Delegations visible to the signed-in account.',
          headers: {
            'X-Next-Cursor': { schema: decimal, description: 'Last returned ID. Present only when more delegations exist.' },
          },
          content: { 'application/json': { schema: {
            type: 'array', items: {
              type: 'object',
              required: ['id', 'clientId', 'projectIds', 'expiresAt', 'revoked', 'active'],
              properties: {
                id: decimal, clientId: { type: 'string' }, projectIds: { type: 'array', items: decimal },
                expiresAt: { type: 'integer', format: 'int64', description: 'Unix time in seconds.' },
                revoked: { type: 'boolean' }, active: { type: 'boolean' },
              },
            },
          } } },
        },
        400: { description: 'Invalid cursor or page size.' },
        401: { description: 'Account authentication required.' },
        403: { description: 'Account access denied.' },
      },
    },
  },
};
