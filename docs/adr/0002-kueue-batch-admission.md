# ADR 0002 · Optional Kueue admission for Kubernetes batch jobs

**Status — Proposed, evaluation only.** Assessment dated 2026-12-08.

Defer production adoption. Revisit when Spitzli has a Kubernetes-native batch
workload and evidence that contention, per-tenant admission or queue visibility
requires more than native Jobs and ResourceQuota. A future non-production test
should compare both approaches on the same constrained capacity.

## Fit and compatibility

The [Kubernetes provider](../../providers/kubernetes/src/kubernetes.rs) manages
Deployments and Services today. The [build queue](../../apps/server/src/storage/postgres/app_builds.rs)
remains durable in PostgreSQL. Spitzli's hosted build target runs isolated KVM
guests on `build01` outside both clusters. A Kubernetes Job that calls this
builder would reserve resources for the caller Pod while the build consumes
capacity on the separate host. [Infra build design](https://github.com/spitzli/infra/blob/23b5906/docs/builds.md)

| Candidate | Recommendation |
|---|---|
| Customer batch and serverless jobs | Compare finite Kubernetes-native `batch/v1.Job` execution and admission when multiple workspaces compete for capacity. Request-driven services stay on the serving path. |
| Builds and CI | A native BuildKit Job is the preferred first candidate if the isolated Kubernetes build backend is qualified. Preview tests and image scans can use the same evaluation once their load competes for build capacity. |
| Scheduled jobs | Evaluate generated Jobs from a platform-owned CronJob with the LocalQueue label in `jobTemplate.metadata`. Verify `Forbid` and `Replace` against queued runs. `startingDeadlineSeconds` limits late Job creation, so a separate cutoff is needed for stale runs already queued. |
| Database operations | Keep recovery, RPO-critical backups and DB control loops independent of customer queue capacity. Optional restore verification in a disposable environment and bulk maintenance are later candidates with their own platform capacity. |
| Long-running apps and databases | Use their normal Kubernetes scheduling and controllers. |
| GPU and multi-cluster batch | Separate evaluations. For GPUs, test flavor matching and topology on real node pools. For MultiKueue, validate residency, artifact and secret access, remote permissions and cleanup, partition recovery and duplicate execution risks. |

[Kueue Job integration](https://kueue.sigs.k8s.io/v0.21/docs/tasks/run/jobs/) ·
[Kueue CronJob integration](https://kueue.sigs.k8s.io/v0.21/docs/tasks/run/run_cronjobs/) ·
[Kubernetes CronJob semantics](https://kubernetes.io/docs/concepts/workloads/controllers/cron-jobs/) ·
[MultiKueue](https://kueue.sigs.k8s.io/v0.21/docs/concepts/multikueue/)

### Kubernetes build backend follow-up

Evaluate a second build backend with one native `batch/v1.Job` per build
attempt. Run BuildKit inside a VM-isolated Pod on dedicated build nodes. Kata
Containers is a candidate subject to hardware and runtime qualification. Keep
the current KVM path available while testing isolation, cancellation, recovery,
resource limits and artifact integrity. Core owns the durable queue, and a
trusted publisher outside the sandbox pushes the OCI artifact. Qualify native
Jobs with fixed budgets first. If workspace contention warrants it, use this
same build path to test Kueue admission.

The checked release is Kueue `v0.21.0`, marked latest upstream on the assessment
date. Upstream tests Kubernetes 1.35 and newer and publishes manifests and a Helm
chart (Helm 3.14+). Native Job integration is stable. MultiKueue and usage-based
admission fairness are beta. The Infra playbooks pin RKE2
`v1.36.7+rke2r1` for customer and management clusters. The recorded Minikube
sandbox used Kubernetes `v1.35.1`. Both versions meet the documented upstream
range. Installation and behavior on the target RKE2/Cilium stack still need
qualification. K3s is outside this evaluation. Scope any eventual installation
to the workload cluster running the candidate Jobs. The management cluster
stays outside that scope.
[Release and CRD changes](https://github.com/kubernetes-sigs/kueue/releases/tag/v0.21.0) ·
[Install matrix](https://kueue.sigs.k8s.io/v0.21/docs/getting-started/installation/) ·
[Workload integrations](https://kueue.sigs.k8s.io/v0.21/docs/overview/) ·
[RKE2 pin](https://github.com/spitzli/infra/blob/23b5906/ansible/playbooks/workload-rke2.yml#L9) ·
[Minikube evidence](../acceptance.md)

The live cluster inventory and offline Helm render are recorded in the sibling
Infra repository at `infra/docs/adr/0002-kueue-batch-admission.md`. The render
confirmed that the proposed opt-in namespace selector scopes both Job webhooks.
A disposable RKE2 run is the compatibility and failure-recovery gate.

## Queue policy and safety

- Start with one LocalQueue per project batch namespace, mapped to a
  ClusterQueue per test tenant. A tenant can span project namespaces. Set
  nominal CPU and memory budgets per tenant, with no Cohort borrowing or
  tenant preemption in the baseline. Use a separate platform queue with an
  explicit capacity budget for optional operations. Keep Namespace
  ResourceQuota and LimitRange for object and resource guardrails.
- Cohorts let ClusterQueues lend or borrow unused quota. Kueue Fair Sharing
  governs ordering and eligible preemption across queues in a Cohort. The
  separate beta `UsageBasedAdmissionFairSharing` mode orders admissions using
  historical LocalQueue usage within a ClusterQueue. A shared tier queue
  provides no automatic per-tenant fairness, and a tenant's history is split
  across its LocalQueues. If hard caps strand meaningful capacity, compare
  bounded borrowing or explicit usage-based admission as separate experiments.
  Compare `BestEffortFIFO` allowing smaller jobs to pass with `StrictFIFO`
  blocking behind a large job. Give every queued job a maximum wait and test
  progress for both large and small jobs. [ClusterQueue](https://kueue.sigs.k8s.io/v0.21/docs/concepts/cluster_queue/) ·
  [Cohort Fair Sharing](https://kueue.sigs.k8s.io/v0.21/docs/concepts/fair_sharing/) ·
  [Admission Fair Sharing](https://kueue.sigs.k8s.io/v0.21/docs/concepts/admission_fair_sharing/)
- Infra owns opt-in namespace selection, queues, quotas and admission policy.
  The provider sets the queue label and approved priority, Pod resources and
  placement fields from trusted workspace and project bindings. Customer
  inputs cannot override those fields. RBAC and admission validation deny
  queue edits, privileged queue or priority selection, direct creation that
  bypasses managed Jobs, and manual unsuspension by untrusted identities.
  Enforce workload sandboxing, Pod Security, default-deny network rules,
  scoped service accounts and storage isolation independently of Kueue.
  [Namespace opt-in](https://kueue.sigs.k8s.io/v0.21/docs/tasks/manage/enforce_job_management/opt_in_namespace_management/)
- Match ResourceFlavors and quotas to allocatable CPU and memory, taints and
  node selectors. Reserve space for the system and serving workloads, and
  qualify capacity after a node loss. Kubernetes schedules the Pods after
  admission. Bound admitted-but-unschedulable time and test quota return.
  AdmissionChecks can gate admission after reservation. Consider a
  ProvisioningRequest check only after verifying a supported cluster autoscaler
  and provisioning class. The initial evaluation assumes fixed node capacity.
  [ResourceFlavor](https://kueue.sigs.k8s.io/v0.21/docs/concepts/resource_flavor/) ·
  [AdmissionChecks](https://kueue.sigs.k8s.io/v0.21/docs/concepts/admission_check/) ·
  [ProvisioningRequest](https://kueue.sigs.k8s.io/docs/concepts/admission_check/provisioning_request/)

## Core and provider boundary

Core owns the stable job ID, accepted intent, IAM/Cedar, entitlements, usage,
customer status and cancellation. The PostgreSQL queue coordinates reliable
dispatch. A Kubernetes execution provider can add a typed `batch/v1.Job` path
under `providers/kubernetes` when needed. It can select Kueue via trusted
metadata and observe a typed `v1beta2` Workload for admission and eviction.
Let the Kubernetes and Kueue controllers reconcile their respective objects.
Add a shared execution capability only once it represents a concrete contract
with a consumer.

- Persist the attempt and derive the native Job name before submission. After
  an ambiguous API result, read it back and verify namespace, owner, attempt
  and Job UID before claiming it. Re-list and reconcile after restart or watch
  interruption. Distinguish provider unavailability and an unknown outcome
  from a confirmed failed attempt.
- Map pending quota or checks to queued, a positive admission condition to
  admitted, and observed Pod execution to running. Prefer Job terminal
  conditions for completion and failure. Eviction or preemption may return
  work to waiting with bounded retry and an explicit reason. Derive timeouts
  separately for waiting, startup and execution. Record billable execution
  from the chosen usage meter, deduplicated by attempt and execution identity.
- Persist cancel intent authoritatively and fence late retries or terminal
  reports. Use the Job UID for destructive reconciliation, and confirm Pod
  termination and quota release for queued and running cancellation. Keep
  job inputs and publish side effects idempotent since Pod-level retries can
  execute code again even when provider submission is deduplicated.
- Correlate request, workspace, project, job, attempt, Kubernetes namespace,
  native UID and admission transition in structured logs. Keep ownership and
  cancel decisions in Core audit evidence. Expose sanitized customer status.
  Workload logs remain independently authorized.

## Evidence required before adoption

Use the same runtime isolation, CPU and memory budgets and arrival patterns in
the plain Job/ResourceQuota and Kueue runs. Start with tenant A saturating its
capacity, tenant B submitting while A is saturated, and a platform workload
that must continue. Include a large job behind many small jobs. Plain Jobs
give the baseline for hard namespace limits and ordinary Pod scheduling.
Consider Volcano only if a concrete gang-scheduling or placement requirement
remains unmet after testing the native path and Kueue.

1. **Correctness.** Unit-test queue binding and state/error mapping. Integrate
   admission denial for unauthorized queue and priority, missing label and
   unsuspend bypass, and cross-tenant reads or cancels. In an end-to-end run
   exercise quota pressure, expiry, queued and running cancel, retries, lost
   submission responses, Pod eviction and restart of Core and the controller.
   If preemption or borrowing is proposed, test quota reclaim and repeated
   retries separately. Require no ownership violations, duplicate Job
   submissions for an attempt, duplicate usage charges or stranded quota.
2. **Benefit.** Measure per-tenant queue wait p95 and oldest age, admitted to
   Pod-start delay, throughput, utilization versus reserved resources,
   cancel and recovery times, retry/eviction rates and platform workload
   progress. Agree thresholds for the candidate product before testing.
   Adopt only if the baseline misses a stated requirement and Kueue meets it
   with acceptable operational overhead. [Kueue Prometheus metrics](https://kueue.sigs.k8s.io/v0.21/docs/reference/metrics/)
3. **Operation.** Reproduce on a disposable RKE2 environment. For a qualified
   deployment, pin and reconcile CRDs and controller first, wait for
   webhook readiness, then reconcile queues and opt-in namespaces before
   submissions. Qualify this ordering with the workload Fleet bundle. Monitor
   controller readiness, webhook errors, queue age and
   stuck admission or quota. Exercise upgrade, credential/certificate
   rotation and webhook unavailability scoped to batch. For rollback, stop new
   submissions, hold new admissions, then drain or explicitly cancel and
   reconcile outstanding Jobs while the controller can clear finalizers.
   Remove admission policy and CRDs only after cleanup.
   Validate CRD storage-version compatibility separately from Helm rollback.
   Upgrades from installations storing `v1beta1` require migration before
   applying the `v0.21` CRDs. A downgrade below `v0.21` with built-in certificate
   management also needs the documented visibility APIService transition.
   [ClusterQueue stop policy](https://kueue.sigs.k8s.io/v0.21/docs/concepts/cluster_queue/#stoppolicy) ·
   [Install, downgrade and removal](https://kueue.sigs.k8s.io/v0.21/docs/getting-started/installation/) ·
   [Release upgrade requirements](https://github.com/kubernetes-sigs/kueue/releases/tag/v0.21.0)

Open inputs are the first batch product, its wait and runtime targets, tenant
and platform budgets on surviving nodes, the runtime isolation profile and
who owns alerts and upgrades. A local PoC can establish behavior. Production
compatibility and a capacity benefit remain unmeasured.
