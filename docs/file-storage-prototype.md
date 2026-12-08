# Core file storage prototype

The `file-prototype` Cargo feature builds an isolated Core adapter. The
Console continues to use Spitzli IAM and a Core file API at cutover. The
prototype has a Core authorization port, opaque file IDs, and explicit
direct-transfer capability. It registers no runtime routes or worker
schedules. The planned customer path is Core directly to the assigned Storage
Box over SFTP or to a separately provisioned primary S3 bucket. Keep each
Storage Box area's data on its assigned box. Infrastructure recovery buckets
have their own scope.

## Local qualification

Run `bash tools/test-file-storage.sh`. The script uses disposable OpenSSH and
MinIO containers with dynamically assigned loopback ports and synthetic data.
It removes the containers and temporary keys when it exits. The crate-only
command `cargo test --locked -p server --features file-prototype --lib storage::files::tests`
runs the tests that require no service. The fixture script also runs the
two service tests. The MinIO fixture tests S3 requests and CORS headers.
The OpenSSH fixture tests server-side isolation with two distinct account
keys, a foreign absolute symlink, and a mismatched pinned host key.

The candidate uses one operator per area, four concurrent backend calls or
streams per operator, a 64 MiB limit per file, 256 KiB proxy input chunks,
and bounded calls and transfers. Upload reservations and receipts are kept in
memory and capped at 1,024 records per area, with eight unfinished uploads
per principal. Reaped receipts expire after ten minutes. Committed file
records occupy slots for the full lifetime of the prototype instance.
Proxy-upload failures keep the
key invisible and leave it eligible for the worker. Core logs a request ID
with workspace, area, principal when authenticated, action and outcome.
No paths, payloads, signed URLs or backend errors are included in those
events. The storage API returns Core types and failure codes.

## Infrastructure contract for cutover

Core can register existing placements through `server register-file-area`.
Registration persists the workspace, backend reference, root, credential
reference and quota within one transaction. Current workspace Owners can
read the summary with the authenticated account API. Raw placements and
credential references stay in the operator path. The displayed `registered`
status confirms the metadata; provisioning and durable file transfers are
still cutover requirements.

Named `file_storage.backends` entries in [cloud.example.yml](../cloud.example.yml)
hold protocol and endpoint details. The OpenDAL fixture uses the same
registry to resolve the area root and credentials. SFTP selects the
configured server and technical account. S3 selects the configured endpoint,
bucket, region and registered prefix. Credential files must be owned by the
runtime user and private. Set `direct_transfer_ingress_drain_seconds` only
for an S3 endpoint qualified for the direct transfer protocol.

- **Authoritative placement.** Persist the immutable workspace, area ID,
  backend instance, assigned root or prefix, credential reference, quota
  and enabled capabilities. Resolve that placement server-side. Provision
  with a worker-only identity. Make retries reconcile the same account,
  key scope and root. Restore Core placement, quota and audit state with their
  credential references. Verify that restored bindings read the same files on
  the assigned box.
- **SFTP.** Use a technical account per area and independently verify the
  actual server-side jail. Check traversal, absolute and relative symlinks,
  two different area keys and credentials, failed login, rotation, and
  the writable path on the real port. Use strict OpenSSH verification
  with a read-only, provisioned known-hosts file and independently
  authenticated fingerprints. Pin the SSH binary and service configuration.
  Disable ambient agents and configuration, restrict identity and host-key
  sources, and verify these settings at startup.
  Configure and measure account and box connection budgets across Core
  replicas and the worker, including idle pooled sessions. Verify quota
  enforcement and burst behavior on the assigned box. A Core prefix
  alone is insufficient to qualify a shared SFTP account.
- **S3.** Use a private primary bucket and credentials scoped to a single
  area prefix. Qualify path-style S3, signed PUT length, required headers
  and atomic `If-None-Match: *` under replay and concurrent PUT. Keep direct
  PUT disabled on endpoints that cannot guarantee this immutable write.
  Verify
  HEAD, read-after-write, forbidden prefix, GET response overrides,
  expiration, and absence/error semantics with the actual scoped key.
  The endpoint must enforce a maximum ingress time for requests admitted
  before expiry. Add that time, clock skew and propagation margin to the
  cleanup drain. Monitor clock skew against the endpoint and stop signing
  outside the proven bound. Include a bounded completion window after PUT
  expiry and independently reconcile abandoned keys after the drain. Qualify
  version-aware purging or an equivalent lifecycle for both proxied and direct
  uploads, including abandoned objects and incomplete multipart uploads. Keep
  those bytes accounted for until removal is verified. A delete marker alone
  leaves old bytes in versioned buckets. Qualify this on an isolated Backblaze
  B2 primary bucket before admitting customer uploads.
  Its published PutObject contract leaves conditional create unconfirmed.
  Record the actual provider region and enforce the approved endpoint at deployment.
  [B2 Put Object](https://www.backblaze.com/apidocs/s3-put-object) ·
  [B2 lifecycle settings](https://www.backblaze.com/apidocs/s3-put-lifecycle-configuration)
- **Browser transfer.** Allow the exact Console origins and required
  methods and headers on the primary bucket. This prototype sends
  `If-None-Match`, `Content-Type`, `Cache-Control` and
  `Content-Disposition` on PUT. A browser supplies the signed
  `Content-Length` from the exact-size File or Blob. Qualify browser
  preflight and cross-origin GET and PUT on the intended origins, without
  cookies. Treat signed URLs as bearer credentials for up to 60 seconds
  after issue, including after a grant is revoked. Admitted proxy transfers
  can finish within their 90-second deadline. Avoid
  query-string logging, tracing, caching and referrer propagation.
- **Core lifecycle.** Use the existing actor and live workspace/area
  authorization at admission. Persist metadata, reservations, request
  audit and idempotency receipts in the Core store. Serialize quota
  reservations and terminal state transitions across replicas. Bind
  completion to the owner, area, placement and issued opaque key, and
  compare provider metadata to the reservation. Preserve exact replay
  and conflict semantics. Use a durable worker to retry cleanup after
  expiry and drain. Retain reserved bytes until deletion is verified,
  reconcile late writes and crashes, and rehearse restart and retry
  behavior. Add a committed-file delete lifecycle covering previously
  issued PUT/GET URLs and quota before enabling file removal.
- **Acceptance.** Use separate synthetic areas on the intended providers.
  Record authorization, denial, abuse limits, quota, corrupted or wrongly
  associated completion, browser CORS, interrupted writes, cleanup and
  the correlation of metadata decisions with audit entries. Test restore
  and rollback before opening a customer route. Core owns the customer audit
  and determines upload completion.

Keep this work in Core and the existing worker. Consider a separate file
service when measurements show resource contention or when a required
credential or process boundary cannot be maintained in that deployment.
