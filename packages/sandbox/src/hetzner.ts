import { create } from "@bufbuild/protobuf";
import { Code, ConnectError, type ServiceImpl } from "@connectrpc/connect";
import {
  FirewallObservationSchema, PowerAction, ProfileSchema, SnapshotSchema, VmObservationSchema,
  VmState, VolumeSchema, type FirewallObservation, type Snapshot, type VirtualMachines,
  type VmObservation, type Volume,
} from "@spitzli/hetzner";

type Machine = {
  vm: VmObservation;
  diskGb: number;
  snapshots: Map<string, Snapshot>;
  volumes: Map<string, Volume>;
  firewall?: FirewallObservation;
};

function fail(code: Code, message: string): never {
  throw new ConnectError(message, code);
}

function cidr(value: string) {
  const match = /^([a-fA-F0-9:.]+)\/([0-9]{1,3})$/.exec(value);
  if (!match) return false;
  const ip = match[1]!;
  const prefix = Number(match[2]);
  if (ip.includes(":")) {
    if (prefix > 128) return false;
    try {
      return !!new URL("http://[" + ip + "]").hostname;
    } catch { return false; }
  }
  const octets = ip.split(".");
  return prefix <= 32 && octets.length === 4 && octets.every(n => /^(0|[1-9][0-9]{0,2})$/.test(n) && Number(n) <= 255);
}

// One factory per sandbox. Prices, addresses and IDs are synthetic. Store only
// the observation and simulated resources, never the incoming SSH material.
export function hetzner(scenario: string): ServiceImpl<typeof VirtualMachines> {
  const reachable = scenario !== "unavailable";
  const features = ["power", "resize", "protection", "backups", "snapshots", "volumes", "firewall", "metrics", "catalog"];
  const profiles = [
    create(ProfileSchema, { name: "small", serverType: "cx23", location: "fsn1", image: "ubuntu-24.04", cores: 2, memoryGb: 4, diskGb: 40, monthlyPriceEur: "4.00" }),
    create(ProfileSchema, { name: "medium", serverType: "cx33", location: "fsn1", image: "ubuntu-24.04", cores: 4, memoryGb: 8, diskGb: 80, monthlyPriceEur: "8.00" }),
    create(ProfileSchema, { name: "arm", serverType: "cax11", location: "hel1", image: "ubuntu-24.04", cores: 2, memoryGb: 4, diskGb: 40, monthlyPriceEur: "5.00" }),
  ];
  const defaultProfile = profiles[0]!.name;
  const machines = new Map<string, Machine>();
  let serial = 0;
  const nextId = () => String(++serial);

  function available() {
    if (!reachable) fail(Code.Unavailable, "Hetzner is unavailable.");
  }
  function lookup(id: string) {
    available();
    if (!/^[a-z0-9][a-z0-9-]{14,42}[a-z0-9]$/.test(id)) fail(Code.InvalidArgument, "Invalid installation ID.");
    return machines.get(id);
  }
  function machine(id: string) {
    return lookup(id) ?? fail(Code.NotFound, "No server for this installation.");
  }
  function profile(name: string) {
    return profiles.find(p => p.name === name) ?? fail(Code.InvalidArgument, "Unknown server profile.");
  }
  function ensure(id: string, name: string) {
    const existing = lookup(id);
    if (existing) return existing.vm;
    const selected = profile(name || defaultProfile);
    const externalId = nextId();
    const vm = create(VmObservationSchema, {
      state: scenario === "provisioning" ? VmState.PROVISIONING : VmState.RUNNING,
      externalId, profile: selected.name, location: selected.location,
      publicIpv4: "192.0.2." + (1 + serial % 254), publicIpv6: "2001:db8::" + serial.toString(16),
    });
    machines.set(id, { vm, diskGb: selected.diskGb, snapshots: new Map(), volumes: new Map() });
    return vm;
  }
  function snapshot(m: Machine, kind: string, description: string) {
    const snapshotId = nextId();
    const item = create(SnapshotSchema, { snapshotId, kind, description, createdAt: new Date().toISOString(), sizeGb: m.diskGb });
    m.snapshots.set(snapshotId, item);
    return item;
  }

  if (reachable && scenario !== "empty") ensure("9007199254740993", defaultProfile);

  return {
    inspect() { return { provider: "hetzner", reachable, features }; },
    listProfiles() {
      available();
      return { profiles, defaultProfile };
    },
    observe({ installationId }) {
      return lookup(installationId)?.vm ?? { state: VmState.ABSENT };
    },
    ensure({ installationId, profile }) {
      return ensure(installationId, profile);
    },
    delete({ installationId }) {
      if (lookup(installationId)?.vm.deleteProtected) fail(Code.FailedPrecondition, "Delete protection is enabled.");
      machines.delete(installationId);
      return { state: VmState.ABSENT };
    },
    power({ installationId, action }) {
      const { vm } = machine(installationId);
      if (vm.state === VmState.PROVISIONING) fail(Code.FailedPrecondition, "Server is provisioning.");
      switch (action) {
        case PowerAction.STOP:
        case PowerAction.SHUTDOWN:
          vm.state = VmState.STOPPED;
          break;
        case PowerAction.REBOOT:
        case PowerAction.RESET:
          if (vm.state !== VmState.RUNNING) fail(Code.FailedPrecondition, "Start the server first.");
          break;
        case PowerAction.START:
          vm.state = VmState.RUNNING;
          break;
        default: fail(Code.InvalidArgument, "Unknown power action.");
      }
      return vm;
    },
    resize({ installationId, profile: target, upgradeDisk }) {
      const m = machine(installationId);
      const selected = profile(target);
      if (m.vm.state !== VmState.STOPPED || m.vm.location !== selected.location || m.diskGb > selected.diskGb)
        fail(Code.FailedPrecondition, "Resize requires a stopped server, the same location and enough disk space.");
      m.vm.profile = selected.name;
      if (upgradeDisk) m.diskGb = selected.diskGb;
      return m.vm;
    },
    setProtection({ installationId, delete: protect, rebuild }) {
      const { vm } = machine(installationId);
      if (protect !== rebuild) fail(Code.InvalidArgument, "Delete and rebuild protection must match.");
      vm.deleteProtected = protect;
      return vm;
    },
    setBackups({ installationId, enabled }) {
      const m = machine(installationId);
      if (enabled && !m.vm.backupsEnabled) snapshot(m, "backup", "Automatic backup");
      if (!enabled) for (const [id, item] of m.snapshots) if (item.kind === "backup") m.snapshots.delete(id);
      m.vm.backupsEnabled = enabled;
      return m.vm;
    },
    createSnapshot({ installationId, description }) {
      const m = machine(installationId);
      if (Array.from(description).length > 64 || /\p{Cc}/u.test(description)) fail(Code.InvalidArgument, "Invalid description.");
      return snapshot(m, "snapshot", description);
    },
    listSnapshots({ installationId }) {
      return { snapshots: Array.from(machine(installationId).snapshots.values()) };
    },
    deleteSnapshot({ installationId, snapshotId }) {
      const { snapshots } = machine(installationId);
      if (!snapshots.delete(snapshotId)) fail(Code.NotFound, "Snapshot not found.");
      return { snapshots: Array.from(snapshots.values()) };
    },
    restoreSnapshot({ installationId, snapshotId }) {
      const { snapshots, vm } = machine(installationId);
      if (!snapshots.has(snapshotId)) fail(Code.NotFound, "Snapshot not found.");
      if (vm.deleteProtected) fail(Code.FailedPrecondition, "Rebuild protection is enabled.");
      vm.state = VmState.RUNNING;
      return vm;
    },
    ensureVolume({ installationId, name, sizeGb }) {
      const { volumes } = machine(installationId);
      if (!/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(name) || sizeGb < 10 || sizeGb > 10240) fail(Code.InvalidArgument, "Invalid volume name or size.");
      const existing = volumes.get(name);
      if (existing) {
        existing.sizeGb = Math.max(sizeGb, existing.sizeGb);
        return existing;
      }
      const externalId = nextId();
      const item = create(VolumeSchema, { name, sizeGb, externalId, device: "/dev/disk/by-id/scsi-0HC_Volume_" + externalId });
      volumes.set(name, item);
      return item;
    },
    listVolumes({ installationId }) {
      return { volumes: Array.from(machine(installationId).volumes.values()) };
    },
    deleteVolume({ installationId, name }) {
      const { volumes } = machine(installationId);
      volumes.delete(name);
      return { volumes: Array.from(volumes.values()) };
    },
    setFirewall({ installationId, rules }) {
      const m = machine(installationId);
      if (rules.length > 50) fail(Code.InvalidArgument, "At most 50 firewall rules.");
      for (const rule of rules) {
        const [start, end = start] = rule.port.split("-").map(Number);
        const port = /^\d{1,5}(-\d{1,5})?$/.test(rule.port) && start! > 0 && end! >= start! && end! <= 65535;
        if (!["in", "out"].includes(rule.direction) || !["tcp", "udp", "icmp"].includes(rule.protocol) ||
          (rule.protocol === "icmp" ? !!rule.port : !port) || !rule.addresses.length || rule.addresses.length > 100 || !rule.addresses.every(cidr))
          fail(Code.InvalidArgument, "Invalid firewall rule.");
      }
      const externalId = rules.length ? m.firewall?.externalId || nextId() : "";
      m.firewall = create(FirewallObservationSchema, { externalId, rules });
      return m.firewall;
    },
    readMetrics({ installationId, kind, windowSeconds }) {
      const { vm } = machine(installationId);
      if (!["cpu", "disk", "network"].includes(kind) || windowSeconds < 60 || windowSeconds > 30 * 86400)
        fail(Code.InvalidArgument, "Invalid metric or time window.");
      const now = Math.floor(Date.now() / 1000);
      const step = Math.ceil(windowSeconds / 60);
      const timestamps = Array.from({ length: Math.floor(windowSeconds / step) + 1 }, (_, i) => now - i * step).reverse();
      const values = timestamps.map((_, i) => vm.state === VmState.RUNNING ? 25 + i * 7 % 35 : 0);
      return { series: [{ name: kind, timestamps, values }] };
    },
  };
}
