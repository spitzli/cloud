# Enterprise-Prüfung · Spitzli Cloud

**Freigabe** NO-GO für einen öffentlichen Betrieb mit fremdem Code und zahlenden
Mandanten. Die geprüften lokalen Entwicklungs- und Integrationsprofile liefern eine
brauchbare Grundlage für einen isolierten Pilotbetrieb.

**Prüfstand** `feat/refactor`, HEAD `6bf4ce73` einschließlich des lokalen
Arbeitsstands am 8. Dezember 2026. Geprüft wurden Rust-Core, IAM und Persistenz,
REST, gRPC, WebSocket, MCP, Console, Git- und Build-Flows, SDK, Provider,
Erweiterungen, Migrations- und Releasepfad. Die Betriebsprüfung lief separat. Der
angenommene Einsatz ist ein EU-gehosteter Control Plane für mehrere Organisationen,
mehrere Replikate und asynchrone Provider-Aufträge. Die Lastmessung nutzt
eine synthetische Baseline mit Debug- und Release-Binary. Ziel-SLO, veröffentlichte Kapazität und
Produktions-DR-Zeit brauchen eigene Messnachweise.

## Nachprüfung

- Befund 1 ist geschlossen. `serde_json` steht auf `1.0.157`. Beide
  JSON-Advisories sind im erneuten `cargo audit` entfallen. Der Scan meldet
  weiterhin drei Krypto-Advisories und einen Wartungshinweis.
- Befund 2 ist geschlossen. Die Runtime-Pools verlangen genau eine der
  vier Runtime-Rollen. `just test-api` prüft die Ablehnung eines API-Logins
  mit direkter Builder-Mitgliedschaft und eines Worker-Logins mit
  Builder-Mitgliedschaft über eine Gruppe.
- Der Provisionierungs-Worker aus Befund 9 läuft separat. SIGTERM,
  Lease-Recovery und der Betrieb mit dem lokalen Kubernetes-Provider sind
  geprüft. Der Lifecycle von API, Builder und Reporter sowie der
  Schemawechsel beim Rollout bleiben offen.

## Freigabestatus

| Bereich | Einstufung | Evidenz oder offene Grenze |
|---|---|---|
| Rust und Kernverträge | PASS lokal | `just check` mit Build, Clippy, Tests, Vertrags- und SDK-Prüfung |
| API, Extension, Docker, Kubernetes und Cache | PASS lokal | Isolierte Integrationstests einschließlich Fehlerfällen |
| Mandantentrennung und IAM-Lifecycle | GAP | Exklusive Runtime-Rollen, RLS und aktuelle Grants getestet. Delegierte Scopes und Sperrpfade brauchen eigene Freigabetests. |
| Supply Chain und Releases | GAP | RustSec-Funde, JavaScript-Entwicklungsabhängigkeiten und Projektregeln für Lizenzen und CI offen |
| Build-Isolation und Staging | GAP für öffentliches Hosting | Lokales Profil und isolierter Staging-Pfad sind getrennte Betriebsprofile. Gehostete Mandantengrenze braucht durchgehende Qualifikation. |
| HA, Lifecycle und Auditbetrieb | GAP | Replikatsübergreifende WebSocket-Einlösung, Drain, Schemafenster und lückenlose Korrelation offen |
| Performance | PASS für die gemessene Baseline | Produktionskapazität, gemischte Last und Replikat-Failover bleiben offen. |
| Externe Compliance und Betriebszusagen | UNKNOWN | Der technische Testlauf liefert Evidenz für einzelne Kontrollen. Vertrags-, Compliance- und SLA-Freigaben sind eigene Entscheidungen. |

## Zuerst schließen

### 1. P0 · JSON-Abhängigkeit aktualisieren

Core verwendet `serde_json 1.0.154` beim Verarbeiten von REST- und
WebSocket-Eingaben. RustSec meldet zwei Fehler für diese Version. Der
Stackoverflow-Hinweis betrifft die Verarbeitung von `Value`. Beim zweiten Hinweis
hängt die Erreichbarkeit von der konkreten `RawValue`-Deserialisierung ab. Der
Dry Run löst `1.0.157` ohne weiteren Lockfile-Wechsel auf. Abnahme besteht aus
Upgrade, erneutem Dependency-Audit und den bestehenden Protokoll- und
Integrationstests. Ein Prozessabbruch am JSON-Eingang wäre ein
Verfügbarkeitsproblem. [REST-Parser](../apps/server/src/transport/http.rs#L107) ·
[WebSocket-Parser](../apps/server/src/transport/socket.rs#L188) ·
[RUSTSEC-2026-0650](https://rustsec.org/advisories/RUSTSEC-2026-0650.html) ·
[RUSTSEC-2026-0649](https://rustsec.org/advisories/RUSTSEC-2026-0649.html)

### 2. P0 · Runtime-Rollen für PostgreSQL eindeutig zuweisen

Das Standardsetup trennt API, Provisionierungs-Worker, Builder und Reporter.
Die Startup-Prüfung von API und Provisionierungs-Worker lässt jedoch eine
zusätzliche `spitzli_builder`-Mitgliedschaft durch. Der Builder hat
projektübergreifende Leserechte für Build-Zeilen und Schreibrechte an der Queue.
Die Abnahme verlangt genau eine der Runtime-Rollen pro Login, einschließlich
indirekter Mitgliedschaften. Falsche Kombinationen müssen beim Start
abgewiesen werden. Eine fehlkonfigurierte Rolle erweitert sonst PostgreSQL-Rechte
über die vorgesehene Dienstgrenze hinaus.
[Startup-Prüfung](../apps/server/src/storage/postgres/mod.rs#L87) ·
[Builder-Rechte](../apps/server/migrations/0013_app_builds.sql#L49)

### 3. P0 für delegierte Zugänge · Scope und Sperrpfad vereinheitlichen

MCP schneidet Tokengrants mit den aktuellen Cloud-Grants. Bei normalen
API-Tokens übernimmt der Verifier die Scopes derzeit nur im MCP-Modus.
Ein besser berechtigter Principal kann dadurch einen eng delegierten
API-Token über REST, gRPC oder WebSocket mit seinem vollen Core-Grant verwenden,
falls ein solcher delegierter Profiltyp zugelassen wird. Ergänzend braucht
Offboarding einen gemeinsamen Sperrpfad für Identität oder Principal, weil
Projektentzug unabhängige Extension- und Log-Grants lassen kann. Die Abnahme
fordert ein Read-only-Credential für einen Deployer auf allen Transporten
sowie Tests für Sperre, Replay und offene Streams über zwei Replikate.
[Verifier](../apps/server/src/identity.rs#L159) ·
[Identity-Zuordnung](../apps/server/src/storage/postgres/mod.rs#L173) ·
[IAM-Entscheidung](../docs/adr/0001-identity-and-cloud-authorization.md)

### 4. P0 für fremde Builds · Gehostete Ausführung qualifizieren

Der lokale `git-builder` verwendet den Host-Docker-Socket und ist für
vertrauenswürdige Entwicklungs-Builds gedacht. Das gehostete Profil braucht
einen separaten, nachweislich isolierten Buildpfad für fremden Code. Der
Staging-Test auf `build01` ist dafür ein Ausgangspunkt. Die Abnahme deckt
restriktiven Netzwerkzugriff, getrennte Credentials, Speicher- und
CPU-Grenzen, Vernichtung des Gasts und den Registry-Zugriff über Projektgrenzen
ab. Der Host-Socket verleiht dem aufrufenden Prozess erhebliche Rechte.
Für Kunden-Workloads braucht auch der RKE2-Namespace einen separat
qualifizierten Egress- und Ressourcenrahmen. Der aktuelle Provider setzt
restriktive Pod-Sicherheitsoptionen sowie CPU- und RAM-Limits. Prüfe zusätzlich
wirksame NetworkPolicies, Quotas, Ephemeral-Storage-Limits und den Zugriff auf
interne Dienste.
[Lokaler Builder](../providers/buildkit/src/main.rs#L86) ·
[Betriebsprofil](../docs/operations.md#local-builds-from-git) ·
[Seccomp-Grenze](https://kernel.org/doc/html/latest/userspace-api/seccomp_filter.html)

### 5. P0 vor CI-Aktivierung · Fremde PRs von vertrauten Runnern trennen

`spitzli/cloud` ist öffentlich. Der Workflow ist für Pull Requests definiert,
wählt `self-hosted, linux, eu` und führt den geprüften Checkout aus. Die
Repository-Datei belegt den Auswahlpfad. Die tatsächliche Runner-Gruppe und
Ephemerität werden betrieblich qualifiziert. Vor Freigabe müssen fremde PRs
ausschließlich auf kurzlebige, abgeschottete Runner ohne Produktionszugriff
kommen. Vertrauenswürdige Release-Jobs bekommen eine separate Ausführung
mit geprüfter Provenienz. Auf gemeinsam genutzten persistenten Runnern
kann ein fremder Workflow das nächste vertrauenswürdige Build beeinflussen.
[Workflow](../.github/workflows/quality.yml#L3) ·
[GitHub Runner-Sicherheit](https://docs.github.com/en/actions/reference/security/secure-use#hardening-for-self-hosted-runners)

## Vor einer breiten Freigabe nachziehen

### 6. P1 · DB-Budgets und Contention

Core begrenzt Pool-Wartezeit und den Verbindungsaufbau. Der Anwendungscode
erzwingt keine Statement-, Lock- oder Idle-in-Transaction-Frist am
Datenbankserver. Zwei Pfade halten die Projektzeile für Mutationen und
Idempotenz. Die Abnahme prüft per Rolle wirksame Fristen sowie kontrollierte
Reaktion auf Lock-Contention und Pool-Sättigung. IAM-Entscheidungen lesen aus
der autoritativen Datenbank. Die Diagnose muss Pool-Wartezeit, SQL-Lock
und Provider-Latenz unterscheiden. So bleibt ein blockierter Mandant als
konkreter Zustand messbar.
[Pool](../apps/server/src/storage/postgres/mod.rs#L63) ·
[Projekt-Lock](../apps/server/src/storage/postgres/mod.rs#L329)

### 7. P0 vor HA · WebSocket auf mehreren Replikaten und Lastgrenzen

Ticket-Ausgabe und Einlösung gehen über zwei Requests. Der Ticket-Store lebt
pro Core-Prozess. Ohne qualifizierte Affinität kann ein frisches Ticket auf
einer zweiten Replik abgelehnt werden. Core begrenzt Tickets und Verbindungen
prozessweit. Vor öffentlichem Betrieb braucht es zusätzliche Budgets je
Principal und Projekt, damit eine Identität die gemeinsame Kapazität
nicht verbraucht. gRPC limitiert im Server aktuell pro Verbindung. Die
Abnahme misst WebSocket-Reconnect, Replay, Zweit-Replica, globale und
mandantenbezogene Admission unter Last.
[Tickets und globale WS-Limits](../apps/server/src/transport/socket.rs#L34) ·
[gRPC-Konfiguration](../apps/server/src/main.rs#L404)

### 8. P1 · Stream-Latenz und DB-Last gezielt messen

Eine aktive Operation-Watch fragt beim derzeitigen Intervall ungefähr fünfmal
pro Sekunde nach Ereignissen, sobald kein Sendewartezustand bremst. Bei
1.000 aktiven Watches wären das als Modell etwa 5.000 Abfragen pro Sekunde
zuzüglich Autorisierung und übriger API-Last. Das ist eine Abschätzung aus dem
Code. Qualifiziere gemischte API-, Discovery- und Stream-Last und miss
DB-Abfragen, Cursor-Replay und Rechteentzug separat. Erst dann eine Wake-up-
oder adaptive Polling-Strategie wählen und die Zugriffsprüfung erhalten.
[Watch-Implementierung](../apps/server/src/application/api.rs#L147)

### 9. P0 vor Rollouts · SIGTERM, Job-Drain, Health und Rolling Migration

Core startet den Provisionierungs-Worker als Task. Die Listener und Jobs
konkurrieren derzeit mit `ctrl_c`, und `/healthz` prüft PostgreSQL. Die
Freigabe verlangt Signalbehandlung für normale Deploys, Stop der Jobannahme,
begrenztes Drain und beobachtete Lease-Recovery. Prüfe unabhängig davon
Worker-Fortschritt und Queue-Alter. Die Migration läuft derzeit über alle
ausstehenden Versionen in einer Transaktion und der Runtime-Check erwartet
eine genaue Ledger-Länge. Ein älterer Core kann nach Schemawechsel beim
Neustart scheitern. Mehrere Admin-Befehle rufen über `open_admin` außerdem
den Migration Runner auf. Definiere ein getestetes N-1-Fenster oder einen
ausdrücklich geplanten Wartungsablauf samt Wiederherstellung.
[Worker und Health](../apps/server/src/main.rs#L327) ·
[Listener](../apps/server/src/main.rs#L404) ·
[Migrationen](../apps/server/src/storage/postgres/migrations.rs#L123)

### 10. P1 · Audit, Logs und Beweiskette vervollständigen

Die Anwendungsfälle schreiben akzeptierte Mutationen mit Audit und Outbox
in die PostgreSQL-Transaktion. Spezialpfade wie Extension-Aufrufe und
Workload-Logs haben bereits Request-IDs. Bei normalen App-Mutationen und
einigen Jobs fehlen durchgehende Request-Korrelation und Policy-Revision.
Die Abnahme verfolgt eine angenommene und eine verweigerte Aktion sowie
einen Provider-Retry über Authorizer, Audit, Queue und Provider. Für Audit,
Outbox und Build-Logs sind Aufbewahrung, Export und begrenzte Bereinigung
separate Funktionen. Kunden-Workload-Logs behalten ihren eigenen Grant.
[Annahme und Audit](../apps/server/src/storage/postgres/mod.rs#L431) ·
[Workload-Log-Autorisierung](../apps/server/src/storage/postgres/workload_logs.rs) ·
[M5-Nachweise](../docs/acceptance.md)

### 11. P1 · Eingangsbudgets für Webhooks und Identitätsanbieter

Ein öffentlicher konfigurierter Build-Webhook liest seinen Body mit eigenem
Timeout vor der HMAC-Prüfung. Das belegt denselben HTTP-Permit-Pool wie REST,
MCP und die Ticket-Ausgabe. Reserviere getrennte Budgets für Vorabprüfung und
authentifizierte Anwendungsfälle. Bei einer kalten Schlüssel-Cache-Phase
wartet die Verifikation auf einen gemeinsamen Refresh-Lock. Bei erneuten
Fehlern darf es keine serielle Kette neuer Discovery-Aufrufe pro Wartendem
geben. Prüfe Lastbegrenzung unter langsamem Body, kaltem Cache und IdP-Ausfall.
Dragonfly-Schreibrechte für JWKS gehören ausschließlich zum vertrauenswürdigen
Verifier-Betrieb und werden separat überprüft.
[Webhook-Admission](../apps/server/src/transport/build_hooks.rs#L50) ·
[HTTP-Permit-Pool](../apps/server/src/main.rs#L424) ·
[JWKS-Refresh](../apps/server/src/identity.rs#L196) ·
[Cache-Key und Validierung](../apps/server/src/cache/dragonfly.rs#L85)

### 12. P1 · Faire Worker und Rollout-Verfügbarkeit bemessen

Der Builder begrenzt aktive Builds auf eine App und acht pro Projekt.
Die Auswahl ist eine gemeinsame FIFO-Queue, und der einzelne Worker kann
einen langen Build über Projektgrenzen hinweg vorziehen. Der
Provisionierungs-Worker verarbeitet ebenfalls einen Job pro Schleife. Teste
eine lang laufende Provider-Anfrage neben unabhängigen Projekten und definiere
faire Ausführung mit begrenzter Parallelität. Der Kubernetes-Provider nutzt
`Recreate` für Updates. Wenn ein Produkt unterbrechungsarme Updates zusagt,
qualifiziere die passende Strategie separat, einschließlich fehlgeschlagener
Readiness und Rückrollpfad.
[Build-Limits](../apps/server/src/storage/postgres/app_builds.rs#L281) ·
[Build-Claim](../apps/server/src/storage/postgres/app_builds.rs#L513) ·
[Provisionierungs-Worker](../apps/server/src/application/worker/mod.rs#L174) ·
[Kubernetes-Strategie](../providers/kubernetes/src/kubernetes.rs#L428)

## Guide-Abgleich

| Thema aus dem Guide | Empfehlung |
|---|---|
| Rust- und Release-Hygiene | Gepinnte Toolchain, `--locked`, `unsafe_code = "forbid"`, Clippy, Typ- und Vertragstests als konkrete Gates verwenden. Rustls verwendet hier AWS-LC mit nativer Build-Kette. Die native Abhängigkeit inventarisieren und im attestierten Build prüfen. |
| Audit und Queues | Dauerhafte Audit- und Outbox-Einträge gemeinsam mit der Operation committen. Batching und Verlust gelten für entbehrliche Telemetrie. |
| Proxy, SSRF, interne Transporte | Forwarded-Header nur vom konfigurierten Edge akzeptieren. Nutzer-URLs an die geprüfte Adresse binden und jeden erlaubten Redirect erneut prüfen. Subprozesse brauchen eigene Egress-Regeln. Protobuf-Verträge bleiben die Service-Schnittstelle. |
| Header, Idles und Shutdown | Header-Einlesen, Idle-Keepalive, Operation und Shutdown separat budgetieren. Request-Timeouts und Queue-Überlast liefern die für ihre Phase dokumentierten Statuswerte. |
| PostgreSQL und Dragonfly | Schema-Historie, Rollen und Restore qualifizieren. Dragonfly liegt in der Verifier-Trust-Boundary. Autorisierte Writes und Live-IAM leben in PostgreSQL. |
| Performance-Tuning | Allocator, Fat LTO, Thread-per-Core, Read-Pools und CPU-Targets mit Daten aus repräsentativen Workloads auswählen. Verbindlich ist eine auf den Zielknoten verifizierte CPU-Baseline. |

## Tool- und Testnachweise

| Prüfung | Beobachtung |
|---|---|
| `just check` | Erfolgreich. `cargo clippy --locked --workspace --all-targets -- -D warnings`, Rust-Workspace-Tests, Minimalprofil, Typprüfung, Lint, Vertrags- und Dokumentationsprüfungen liefen durch. |
| `just test-api` | Erfolgreich. Native und Remote-Provider, REST/gRPC/WS/MCP, zweiter Mandant, Wiederanlauf, Rechteentzug, Fixture-Disaster-Recovery und zehn Datenbank-Integrationstests. |
| `just test-extension` | Erfolgreich. Installation, Upgrade, Drain, Rollback und private Routen über die vier Oberflächen. |
| `just test-dragonfly`, `just test-docker`, `just test-kubernetes` | Erfolgreich im lokalen Sandbox-Profil. Der Kubernetes-Lauf umfasst private Git-Quellen, signierte Webhooks und Workload-Logs. |
| `just test-zitadel` | Erfolgreich. Echte OIDC-Tokens, Mandantengrenze, falsche Audience, Scope-Schnittmenge und Browser-PKCE im lokalen Testprofil. |
| `cargo llvm-cov --locked -p iam --summary-only` | 91,38 % Zeilenabdeckung bei 116 erfassten Zeilen und zwei Unit-Tests. Dieser Wert gilt für das IAM-Crate. Mandanten- und Protokollnachweise stammen aus den Integrationstests. |
| `cargo audit`, `cargo deny`, `bun audit` | Findings vorhanden. Die Zuordnung und nächste Aktion stehen unten. |
| Gitleaks 8.30.1 | Zwei Treffer im aktuellen getrackten und nicht ignorierten Quellbaum. Beide sind aus den konkreten OpenAPI- und AsyncAPI-Artefakten erneut berechnete SHA-256-Digests. Der HEAD-Historienlauf über 435 Commits lieferte 112 Kandidaten. Beide Läufe waren auf Dateien bis 8 MB begrenzt. |

### Supply Chain und Historie

- RustSec meldet fünf Advisories. Die beiden `serde_json`-Advisories sind
  Befund 1. `rsa 0.9.10`, `crypto-bigint 0.5.5` und
  `curve25519-dalek 4.1.3` sind über den installierten
  `jsonwebtoken`-Zweig oder dessen Crypto-Abhängigkeiten im Graph.
  Die Relevanz muss nach benutztem Algorithmus und konkreter Operation
  geprüft werden. Der Audit meldet zusätzlich einen Wartungshinweis.
  [RSA](https://rustsec.org/advisories/RUSTSEC-2023-0071.html) ·
  [Crypto-Bigint](https://rustsec.org/advisories/RUSTSEC-2026-0387.html) ·
  [Curve25519](https://rustsec.org/advisories/RUSTSEC-2026-0620.html)
- `bun audit` meldet zwei moderate `minimatch`-Advisories. `bun why`
  zeigte den Pfad über das ESLint-Entwicklungswerkzeug. Prüfe den gepatchten
  Auflösungsstand, bevor dieser Pfad vertrauenswürdige Release-Jobs ausführt.
  [DoS-Advisory](https://github.com/advisories/GHSA-g3hv-75wg-m249) ·
  [Escaping-Advisory](https://github.com/advisories/GHSA-c859-jr93-m5j4)
- `cargo deny` fiel auf die Default-Konfiguration zurück. Die daraus
  resultierenden Lizenzablehnungen sind ohne eine Projektrichtlinie wenig
  aussagekräftig. Stelle ein bestätigtes Lizenzprofil und einen expliziten
  Advisory-Gate her. Qualifiziere SBOM, attestierten Build, reproduzierbare
  Eingaben und Action-Pins vor Release.
- Historische Gitleaks-Triage nach Form und Pfad. Von 112 Kandidaten sind
  77 hexadezimale Digests oder Revisionen, 23 liegen in Tests oder Fixtures,
  12 brauchen eine manuelle Prüfung durch den Besitzer der Altkomponenten.
  Das ist eine Vortriage. Den zusätzlichen Lauf über sämtliche lokalen Refs
  habe ich nach mehrminütiger Laufzeit zugunsten des abgeschlossenen
  HEAD-Historienlaufs beendet. Es wurden ausschließlich Typen und Pfade
  ausgewertet. Falls der Besitzer einen früher verwendeten Zugang bestätigt,
  wird er über den zugehörigen Dienst widerrufen oder rotiert.

## PostgreSQL-Baseline

Lokaler Ryzen 7 9800X3D, PostgreSQL 18.6, nativer Fixture-Provider. Drei
Runden pro Konfiguration, abwechselnde Reihenfolge, je 128 Create-Aufrufe
mit Nebenläufigkeit 24 in einem Projekt. Die Werte sind Mediane der drei
Runden. Der separate Recovery-Fall brachte acht angenommene Operationen
auf acht verschiedene Allocations und behielt die IDs beim Replay.

| Debug-Messwert | 1 Core-Prozess | 2 Core-Prozesse |
|---|---:|---:|
| HTTP-Annahme p95 | 406,42 ms | 607,36 ms |
| HTTP-Annahme p99 | 417,51 ms | 675,76 ms |
| Queue p95 | 1.534 ms | 1.108 ms |
| Abschluss p95 | 1.546 ms | 1.143 ms |
| Abschlüsse pro Sekunde | 36,09 | 35,95 |
| PostgreSQL-Lock-Warteereignisse über 5 ms pro Runde | 1.061 | 2.213 |

Der zweite Prozess verkürzt die Queue-Tail-Latenz in diesem Lauf. Die HTTP-Annahme
wird langsamer, und der Durchsatz bleibt in ähnlicher Größenordnung. Die
gemeinsame ID-Clock und die Projekt-Sperren sind konkrete Untersuchungsziele.
Der Benchmark ordnet den gemessenen Lock-Ereignissen noch keine eindeutige
Ursache zu. Vor Allocator- oder Runtime-Tuning zuerst produzierbare Traces
für Pool-Wartezeit, Projekt-Lock, ID-Clock und Providerzeit erfassen. Danach
Mehrmandanten-Last mit API-Reads, Watches, langsamen Jobs, warmem und kaltem
JWKS sowie kontrolliertem Überlastverhalten messen.
[Benchmark](../tools/postgres-bench.ts) ·
[Gemeinsame ID-Clock](../apps/server/src/storage/postgres/snowflake.rs#L9)

### Release-Binary

`cargo build --locked --release -p server` war erfolgreich. Der gleiche
Benchmark startete die Release-Binary über eine temporäre Kopie des
Sandbox-Harness. Die Änderung an der Kopie betraf den Pfad zur Binary und
die Profilbezeichnung in der Ausgabe. Beide Recovery-Läufe waren grün.
Die Binary-Größen auf diesem Host waren rund 483 MB für Debug und 45 MB
für Release.

| Release-Messwert | 1 Core-Prozess | 2 Core-Prozesse |
|---|---:|---:|
| HTTP-Annahme p95 | 370,70 ms | 578,46 ms |
| HTTP-Annahme p99 | 375,84 ms | 598,04 ms |
| Queue p95 | 1.486 ms | 877 ms |
| Abschluss p95 | 1.502 ms | 903 ms |
| Abschlüsse pro Sekunde | 38,15 | 38,81 |
| PostgreSQL-Lock-Warteereignisse über 5 ms pro Runde | 1.093 | 2.267 |

Der Befund bleibt im Release-Profil sichtbar. Die zweite Replik verbessert
die Queue-Zeit und erhöht die p95-Annahmelatenz. Der Durchsatz liegt in
derselben Größenordnung. Die Tests messen einen Hot-Project-Fall.

## Reihenfolge für die nächste Abnahme

1. **Release-Baseline absichern.** JSON-Abhängigkeit aktualisieren, erneut
   scannen und die vier API-Oberflächen qualifizieren. Runner-Trust, Actions
   und die Projektregeln für Adversaries, Lizenzen und Provenienz gemeinsam
   prüfen. Historische Secret-Kandidaten vom Komponentenbesitzer bestätigen.
2. **Identität und Mandantengrenze qualifizieren.** Runtime-Rollen exklusiv
   prüfen, delegierte Scopes und Sperrpfade einführen und über alle
   Transportmodi sowie zwei Replikate prüfen. Build- und Workload-Isolation
   bleiben getrennte Tests.
3. **Betriebsverhalten absichern.** DB-Zeitbudgets, per-Tenant-Admission,
   JWKS-Ausfall, graceful drain, Worker-Fortschritt und Audit-Korrelation
   mit wiederholbaren Szenarien belegen. Schemawechsel und Rückroll
   explizit testen.
4. **Enterprise-Lastprofil messen.** Erst den Peak pro Produkt und die
   erwarteten SLOs festlegen, dann konkurrierende Mandanten, Streams,
   Verifier-Fallback, Provider-Ausfälle und Replikatausfall messen. Den
   Betriebs- und Wiederherstellungstest unter der Zielkonfiguration
   dokumentieren.

## Betrieb und Infra-Handoff

Die Infra hat separat den live belegten Staging-Stand geprüft und dedizierte
Staging-Härtungen umgesetzt. Älterer Produktions-Core und Registry waren
bei der Prüfung erreichbar. Die neue Core-Version wurde in Staging getestet.
[Spitzli Cloud Infra Greenfield Plan](t3-thread://v1/430ac0d9-08ef-4ef3-ab4a-503eeba38e0d)

| Staging-Maßnahme | Evidenz | Offener Freigabenachweis |
|---|---|---|
| HTTPS, Edge und Registry | Forwarding-Header werden entfernt. 128 Verbindungen pro Listener, 5 s Idle-Keepalive. Signierter Ping 204, unsignierter JSON-Request 401, öffentlicher Healthpfad 404. Private Registry lehnt anonyme Reads und öffentliche Writes ab. | Header-Lesefrist, Backpressure, Ausfall und End-to-End-TLS für jede Produktionsroute qualifizieren. |
| PostgreSQL und Runtime-Zugänge | Rekursive Rollenprüfung für fünf dedizierte Logins. Frische Verbindungen bestätigen 5 s Statement-, 2 s Lock- und 15 s Idle-in-Transaction-Timeout. Provider- und GitHub-Lesetoken wurden erneuert. | Startup-Ausschluss im Code, automatische Rotation, Replikat-Failover und Alarmierung. |
| Build- und Workload-Isolation | KVM-Fixture auf `build01` erfolgreich. Host und Management waren aus dem Testgast nicht erreichbar. Smoke-Namespace-Policy blockierte Zugriff aus anderem Pod. Provider darf nur im Smoke-Namespace deployen. | Allgemeiner öffentlicher HTTP/S-Egress des Build-Gasts, vollständige Kunden-Workload-Isolation und Sandbox-Runtime im Zielcluster. |
| Lifecycle | Isolierter SIGTERM-Test trennte einen bereits angenommenen Request. Tickets sind lokal zur Replik. | Begrenzter Drain mit laufenden Requests und Workern. Gemeinsame atomare Ticket-Einlösung oder geprüfte Affinität. |
| Backup und Restore | Logischer Restore der Staging-Core-Daten in wegwerfbarem PostgreSQL 18.6. Schemarevision 16 und Zeilenzahlen zu App, Operationen, Builds und Reports stimmten. | Schlüssel, Rollen, Offsite-Backup und Dienstwiederanlauf mit RPO/RTO als zusammengehörigen Drill prüfen. |
| CI und Betriebsbeobachtung | Produktionsnahe PR-Ausführung bleibt unqualifiziert. GitHub meldete den Workflow als manuell deaktiviert, ein passender Online-Runner wurde nicht gesehen. | Ephemere isolierte Runner, signierte und nachvollziehbare Staging-Binary, Alert-Delivery bei Queue, Token-Ablauf, TLS und Backups. |

Infra-Änderungen und Nachweise stehen in
[Core Staging](../../infra/docs/core-staging.md). Die Staging-Budgets sind
betriebliche Nachweise. Der Core-Startup- und Lifecycle-Befund bleibt bis
zu den Code- und Rollout-Tests offen.

Die Infra hat den Guide separat gegengeprüft. Ihr Edge verwirft eingehende
Forwarding-Header für diesen öffentlichen Webhook. Die wirksamen
PostgreSQL-Budgets wurden für das Staging-Profil gewählt und liegen unter
den Beispielwerten des Guides. Allocator, LTO und Thread-per-Core bleiben
Messkandidaten.

## Prüfgrenze

Die statischen Reviews wurden parallel mit GPT-6.2 Astra, Claude Opus 5.5,
Claude Fable und einmal Gemini 4 Neon Low geführt. Der Quellabgleich ging
in IAM und Persistenz, Console und Ingress, Provider und Git, Queue und
Releasepfad in die Tiefe. Die Laufzeittests liefen mit lokalen Fixtures oder
im abgegrenzten Staging. Unabhängiger Penetrationstest, verbindliche
Unternehmens-SLOs und produktive Lastmessung bleiben offene Nachweise.
