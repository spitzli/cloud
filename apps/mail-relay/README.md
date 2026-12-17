# Platform mail delivery

The Core `mail-serve` process exposes an installation-local HTTP API on a
loopback listener and processes its PostgreSQL mail queue. Deploy it with a
login role that inherits `spitzli_mail` and a private secret directory. Set
`CLOUD_MAIL_DSN` and optionally `CLOUD_MAIL_LISTEN`. The installation's
revisioned `smtp` profile is imported from setup YAML or edited in the
operator wizard. The `mail_runtime` block authorizes SMTP destinations and
credential names. Run schema migration before starting the process.

The queue key file contains 32 bytes encoded as hex. The outbound SMTP
credential file contains a JSON object with `username` and `password`. Each
caller gets its own private token file. Approve a plugin caller with a pinned
manifest that declares `mail.mode` (`core` or `smtp`) and `mail.required`.
Grant plugins explicit recipient domains and a rate limit. Configure a separate
caller identity for each SMTP-only service.

`POST /internal/v1/mail/{caller}/messages` accepts a bearer token and a JSON
object with `idempotency_key`, `to`, `subject`, `text`, and optional `html`.
A `202` acknowledges durable admission. Poll the returned ID using
`GET /internal/v1/mail/{caller}/messages/{id}`. The sender comes from the
installation profile. `accepted` means the next SMTP hop accepted the
message. Core records SMTP uncertainty and keeps retries bounded. Secret
values and message contents stay out of request and activity logs. Completed
jobs erase their encrypted payload. Drain pending jobs before replacing the
queue encryption key.

For SMTP-only callers run `bun apps/mail-relay/server.ts CONFIG.json` on a
private listener with TLS. Set `host`, `port`, `tls.certificateFile`,
`tls.keyFile`, `apiOrigin`, `caller`, `sender`, `username`, `passwordFile`, and
`apiTokenFile`. The SMTP credential authorizes the client's own relay account.
Use a distinct Core API credential on the relay. The application receives
its relay settings from deployment configuration. Point the native Zitadel
SMTP configuration or `SPITZLI_AUTH_SMTP_URL_FILE` to that relay. Restrict its
network access to the intended consumers and keep the Core API private.

`just demo-ui` includes the operator email panel and local Mailpit.
`just demo-console` wires the isolated Zitadel to the Core mail API through
an authenticated SMTP endpoint with STARTTLS. Demo SMTP traffic ends at
Mailpit. These commands create disposable configuration and secrets.
