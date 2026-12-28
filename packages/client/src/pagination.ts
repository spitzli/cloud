export type PageOptions = { after?: string; pageSize?: number };

export function pageQuery(input: string | PageOptions | undefined, validate: (id: string) => string) {
  const { after, pageSize } = typeof input === 'string' ? { after: input } : input ?? {};
  const params = new URLSearchParams();
  if (after !== undefined) params.set('after', validate(after));
  if (pageSize !== undefined) {
    if (!Number.isInteger(pageSize) || pageSize < 1 || pageSize > 50) {
      throw new RangeError('pageSize must be an integer from 1 to 50');
    }
    params.set('pageSize', String(pageSize));
  }
  const query = params.toString();
  return query ? `?${query}` : '';
}
