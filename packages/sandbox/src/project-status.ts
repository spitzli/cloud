import { Code, ConnectError, type ServiceImpl } from "@connectrpc/connect";
import type { ProjectStatus } from "@spitzli/project-status";

// The host checks the active project grant. Match wire::id::parse without
// coercing any project ID to a JavaScript number.
export function projectStatus(scenario: string): ServiceImpl<typeof ProjectStatus> {
  return {
    getStatus({project}) {
      const id = project?.value;
      if (!id || !/^[1-9][0-9]{0,18}$/.test(id) || BigInt(id) > 9223372036854775807n)
        throw new ConnectError("Invalid project ID.", Code.InvalidArgument);
      return { status: scenario === "empty" ? "" : "ready" };
    },
  };
}
