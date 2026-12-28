export type Plan = {
  snapshot: number | undefined;
  days: number | undefined;
  capacity: number | undefined;
  mirror: boolean;
};

// Inputs use whole GiB. Keep products well within the exact integer range.
export const maxGiB = 1_000_000_000;
export const maxDays = 3650;

export function estimate({ snapshot, days, capacity, mirror }: Plan) {
  if (!snapshot || !Number.isInteger(snapshot) || snapshot < 1 || snapshot > maxGiB ||
      !capacity || !Number.isInteger(capacity) || capacity < 1 || capacity > maxGiB ||
      !days || !Number.isInteger(days) || days < 1 || days > maxDays) return null;

  const perDay = snapshot * (mirror ? 2 : 1);
  const required = perDay * days;
  return { required, remaining: capacity - required, fits: Math.floor(capacity / perDay) };
}
