# Spitzli Cloud Infrastrukturplan

Produktionsziel für fünf vorhandene Server. Ein Core-Server betreibt die Management-Dienste, drei Customer-Server bilden ein eigenes hochverfügbares RKE2-Cluster und ein Build-Server liefert Container-Images. Die erste Inbetriebnahme erfolgt auf diesen fünf Servern. Die öffentliche Freigabe folgt nach der Abnahme mit synthetischen Projekten auf der Zielumgebung. [Rebuild-Plan, gehostetes Profil](SPITZLI_CLOUD_REBUILD_PLAN_V2.md#9-hosted-deployment-and-product-boundaries)

## 1. Server und Dienste

| Server | Dienste auf dem Host | Dienste im Cluster |
|---|---|---|
| Core | Tailscale, Warpgate, OpenSSH, TLS-Reverse-Proxy, Spitzli Core mit Worker, Kubernetes-Provider, PostgreSQL | Eigenständiges Single-Node-RKE2 mit Rancher Manager, Zitadel und Login-UI. |
| Customer 1, 2 und 3 | OpenSSH im privaten Netz. Alle drei betreiben RKE2 im Server-Modus mit Control Plane und eingebettetem etcd. | Cilium, Traefik, Rancher-Agents, Monitoring und Kunden-Workloads. CloudNativePG kommt mit dem Managed-PostgreSQL-Angebot dazu. |
| Build | OpenSSH im privaten Netz, Build-Runner und isolierte Build-Ausführung. | Eigenständiger Linux-Host außerhalb der RKE2-Cluster. |

Der Core-Server bleibt die gemeinsame Ausfalldomäne für neue Aufträge, Login und Rancher. Die drei Customer-Nodes bilden ein einziges Cluster. Bei Ausfall eines Nodes behalten die anderen beiden das etcd-Quorum. Sie müssen außerdem genügend RAM, CPU und Speicher-I/O für die verbleibenden Workloads haben. Der Build-Server ist ein separater Ausfallpunkt für neue Builds. [RKE2 HA](https://docs.rke2.io/install/ha)

Die **6 vCPU, 24 GB RAM und 300 GB NVMe je Node** aus dem Rebuild-Plan dienen als Startwerte für die Kapazitätsplanung. Vor der Freigabe die tatsächlichen Ressourcen, physischen Failure Domains und verfügbaren Datenvolumes erfassen. Auf den Customer-Nodes Systemressourcen für etcd, kubelet und Ingress reservieren und die zulässige Last anhand eines Tests mit zwei verbleibenden Nodes bestimmen.

## 2. Netzwerk, DNS und TLS

Die folgenden Namen sind Platzhalter für die tatsächliche Domain. Pod- und Service-Netze je Cluster sowie Host-Netze und Tailnet vor der Installation auf Überschneidungen prüfen. Cilium und der RKE2-Node-Verkehr nutzen das private Providernetz. Der öffentliche App-Ingress und der private Kubernetes-Endpunkt sind vom Core-Host unabhängig.

| Verbindung | Ziel | Zugriff |
|---|---|---|
| API-Clients und Console | `api.<domain>:443` am Core-Proxy | Öffentlich. HTTPS für REST und MCP, HTTP/2 für natives gRPC und WSS für die Browser-API. |
| Login und OIDC-Discovery | `auth.<domain>:443` am Core-Proxy | Öffentlich für die Login- und OIDC-Endpunkte. Den endgültigen Issuer vor der Registrierung der Clients festlegen. |
| Kundenverkehr | `*.apps.<domain>:443` am öffentlichen Customer-Load-Balancer | Öffentlich. Der Load-Balancer nutzt Traefik auf den Customer-Nodes. Port 80 bei Bedarf für Redirects oder die gewählte ACME-Methode öffnen. |
| Rancher-UI und Agents | `rancher.<domain>:443` am Core-Proxy | Privat für Customer-Agents und Operatoren. Operatoren erreichen den Namen über Tailscale. Die Agents erreichen ihn aus dem privaten Providernetz. |
| Host-Administration | Core per Tailscale, Warpgate-SSH standardmäßig auf `2222` | Warpgate verbindet sich per SSH mit den privaten IPs von Customer und Build. Dort ist TCP 22 für die private Core-IP freigegeben. |
| Spitzli-Provider | `kube.customer.<interne-domain>:6443` | Privater L4-Endpunkt zum Customer-Cluster. Der API-Hostname gehört in die TLS-SANs der drei RKE2-Server. |
| RKE2-Registrierung | Derselbe private L4-Endpunkt auf `9345` | Für Cluster-Nodes und den vorgesehenen Bootstrap-Pfad. |
| etcd, kubelet und Cilium | Private Adressen der Customer-Nodes | Nur die für die gewählte RKE2- und Cilium-Konfiguration benötigten Verbindungen zwischen den Nodes erlauben. |
| PostgreSQL auf Core | Loopback für Core und eine ausgewählte private Adresse für Zitadel | Host-Firewall und `pg_hba.conf` auf die tatsächliche Quelladresse des Zitadel-Verkehrs begrenzen. Zitadel verbindet sich per TLS mit Zertifikatsprüfung. |
| Registry und Backupziel | Private oder zugriffsbeschränkte Endpunkte | Registry-Schreibzugriff für Build, Lesezugriff für den Laufzeitpfad. Separate Zugangsdaten je Backup-Quelle. |

Der Core-Hostproxy übernimmt die externen TLS-Listener. Die Management-Dienste im Single-Node-Cluster erhalten private Upstreams mit getrennten Routen für Rancher, Zitadel API und Zitadel Login-UI. Rancher-Agent-WebSockets, HTTP/2 zum Zitadel-Upstream und die korrekte Weitergabe von Host und Scheme im Proxy prüfen. Am Core die HTTP- und gRPC-Listener auf Loopback belassen. Wenn die Console integriert wird, ihren Einstieg und die WebSocket-Ticketrouten am selben Origin bereitstellen. API und MCP erhalten getrennte OIDC-Audiences. [Zitadel-Reverse-Proxy](https://zitadel.com/docs/self-hosting/manage/reverseproxy/reverse_proxy) · [Core-Listener und Audiences](operations.md)

Den privaten L4-Endpunkt und den öffentlichen App-Load-Balancer möglichst als Dienste des Providers mit Health Checks betreiben. Bei einem selbst betriebenen Endpunkt muss dessen IP-Failover vom Providernetz unterstützt werden. Die drei öffentlichen Node-IP-Adressen allein belegen keinen automatischen Failover. MetalLB erst nach Klärung von Layer-2-Erreichbarkeit, BGP oder gerouteten VIPs auswählen. Vor der öffentlichen Freigabe automatische Zertifikatserneuerung und Verhalten beim Ausfall eines Ingress-Nodes messen. [RKE2 Cluster Load Balancer](https://docs.rke2.io/networking/cluster-loadbalancer)

## 3. Adminzugriff und Notzugang

- Tailscale und Warpgate starten als Host-Dienste auf Core. TCP 22 ist auf den öffentlichen Interfaces aller fünf Server geschlossen. Der direkte Core-SSH-Zugang über das Tailnet ist auf Operatoren beschränkt. Reguläre Sitzungen zu Customer und Build laufen über Warpgate, mit individuellen Konten und Sitzungsprotokollen.
- Warpgate verwendet im Regelbetrieb Zitadel. Bei Ausfall von Warpgate oder Zitadel bleibt direkter Core-SSH-Zugang per Tailscale mit eigenem SSH-Schlüssel verfügbar. Für einen Core- oder Tailnet-Ausfall steht die Provider-Konsole der Hosts mit getrennt verwahrten Wiederherstellungszugängen bereit. Notzugänge beim initialen Aufbau prüfen, bevor die Firewallregeln für öffentliches SSH greifen.
- Für das Customer-Cluster ein natives, direktes RKE2-Admin-Kubeconfig und einen Zugriffspfad abseits von Rancher vorhalten. Das Kubeconfig außerhalb von Core geschützt ablegen. Fällt Core vollständig aus, kann ein Operator über die Provider-Konsole auf einem Customer-Node arbeiten.
- Warpgate-Sitzungsaufzeichnungen, Operatorenzugänge und Service-Credentials getrennt verwalten. Kundenzugriffe auf Cloud-Ressourcen bleiben Aufgabe von Spitzli IAM. [Tailscale SSH](https://tailscale.com/docs/features/tailscale-ssh) · [Warpgate SSH-Ziele](https://warpgate.null.page/targets/ssh/) · [RKE2-Kubeconfig](https://docs.rke2.io/cluster_access)

## 4. Rancher, RKE2 und direkte Deployments

**Rancher Manager läuft ausschließlich im Management-Cluster auf Core.** Das Customer-Cluster wird als separates RKE2-Cluster aufgebaut und in Rancher registriert. Rancher dient Operatoren zur Übersicht, Clusterverwaltung und für die von der registrierten Installationsart unterstützten Funktionen. Für RKE2 und Add-ons gilt ein definierter Upgrade-Pfad, auch wenn Rancher vorübergehend ausfällt. Rancher-Agents initiieren ihre Verbindung zu Rancher. [Rancher, bestehende Cluster registrieren](https://ranchermanager.docs.rancher.com/how-to-guides/new-user-guides/kubernetes-clusters-in-rancher-setup/register-existing-clusters)

**Der Spitzli-Provider deployt direkt über die private Customer-Kube-API.** Core übergibt den Auftrag an den Provider über die interne Provider-Schnittstelle. Der Provider nutzt den privaten API-Endpunkt mit Cluster-CA und eigener rotierbarer Dienstidentität. Für vordefinierte Projekt-Namespaces erhält er per RoleBinding die Rechte für die tatsächlich verwalteten Ressourcen. Clusterweite Ressourcen, Namespaces, RBAC und Admission-Regeln verwaltet die Infrastruktur-Identität. Der Provider muss den externen Effekt anhand stabiler Spitzli-Ressourcen-IDs und Generationen beobachten und nach einer verlorenen Antwort abgleichen können. Ein erneuter Auftrag mit demselben Idempotency-Key ergibt genau eine Allokation. [Provider-Vertrag und Recovery](SPITZLI_CLOUD_REBUILD_PLAN_V2.md#8-persistence-identity-and-reliable-resource-operations)

Für den gehosteten Betrieb bleibt der Customer-Ingress bei einem Ausfall von Rancher verfügbar. Der Provider muss auch dann einen Auftrag ausführen können, solange Core und die Customer-Kube-API laufen. Bei einem Ausfall des gesamten Core laufen bereits gestartete Apps weiter, sofern Ingress, Registry für nötige Image-Pulls und alle Laufzeitabhängigkeiten verfügbar sind. Kunden-Apps mit Zitadel-Login erben dessen Ausfall.

Auf dem Customer-Cluster eine einheitliche RKE2-Version, Cilium mit NetworkPolicies und Traefik auf mehreren Nodes betreiben. Das erste angebotene Profil beschränkt sich auf stateless Apps mit Replikas über mehrere Hosts, Readiness-Probes und getesteten Ressourcenlimits. Das gehostete Cluster erhält Namespaces je Projekt, Quotas, restriktive Pod-Sicherheit, explizite Ingress- und Egress-Regeln sowie ServiceAccounts pro Workload. Kundencode mit gegenseitig unvertrauenswürdigen Mandanten braucht eine nachgewiesene Sandbox oder separate Workload-Hosts. Drei gemeinsam genutzte Nodes und Namespace-Regeln allein sind für diese Freigabe zu wenig. [Kubernetes-Mandantentrennung](https://kubernetes.io/docs/concepts/security/multi-tenancy/)

### Optionale Batch-Zulassung mit Kueue

**Status — Evaluierung, Einführung zurückgestellt.** Kueue kommt als optionales
Add-on für native Batch-Jobs im Customer-Cluster infrage. Der erste Kandidat ist
ein zeitlich begrenzter Kubernetes-Job mit messbarer Konkurrenz um Kapazität.
Der Build-Host führt seine Builds außerhalb des Clusters aus. RPO-kritische
Backups und Recovery bleiben unabhängig von Kundenwarteschlangen.

Ein späterer Test vergleicht zwei konkurrierende Mandanten und eine
Plattformaufgabe auf gleicher, begrenzter Kapazität mit und ohne Kueue.
Infra verwaltet Namespace-Opt-in, Queue-Zuordnung und Budgets. Vor einer
Freigabe sind RKE2/Cilium-Kompatibilität, verfügbare Kapazität bei Node-Ausfall,
Admission-Regeln, Controller-Ausfall und Rückrollpfad zu prüfen.
[Kueue-Evaluierung und Abnahme](adr/0002-kueue-batch-admission.md)

## 5. PostgreSQL und Storage

| Standort | Entscheidung | Wiederherstellung und Verfügbarkeit |
|---|---|---|
| Core | **Host-PostgreSQL** mit getrennten Datenbanken und Rollen für Spitzli und Zitadel. Die Spitzli-Installation nutzt getrennte Rollen für Migration, API und Worker. Warpgate startet mit lokalem SQLite. Dragonfly kann OIDC-Schlüsselsätze cachen. | Core und Zitadel haben auf dieser Hardware eine Datenbankinstanz. Base-Backups und WAL-Archivierung ermöglichen Point-in-Time-Recovery. Warpgate-Daten und Zitadel-Masterkey werden separat gesichert. |
| Customer-Cluster | **Ein CloudNativePG-Operator**, sobald Managed PostgreSQL bereitgestellt wird. Pro HA-Datenbankcluster drei Instanzen mit erzwungener Verteilung auf die drei Customer-Nodes. Jede Instanz erhält ihr eigenes lokales NVMe-Volume. Anwendungen verwenden den privaten `<cluster>-rw`-Service. | PostgreSQL selbst repliziert. Backup und WAL-Archiv liegen außerhalb des Clusters. Vor Freigabe Primary-Ausfall, Restore auf eine leere Instanz und tatsächlichen Datenverlust messen. Bei asynchroner Replikation kann beim Failover jüngster bestätigter Schreibstand fehlen. |
| Build | Build-Cache lokal, dauerhafte Images in einer unabhängigen OCI-Registry. | Ein verlorener Cache ist wiederaufbaubar. Bereits freigegebene Digests müssen auch bei Ausfall von Build abrufbar bleiben. |

CloudNativePG läuft bei diesem Zuschnitt ausschließlich im Customer-Cluster und erst mit dem Managed-DB-Produkt. Die Core-Daten und Zitadel bleiben auf Core. Für Managed DBs und fremde App-Images auf denselben drei Nodes ist ein überprüftes Isolationsmodell Voraussetzung. Falls dafür die Hardware nicht reicht, DB-Angebot auf getrennte Nodes legen oder zurückstellen. Longhorn kann später eine eigene StorageClass für zustandsbehaftete Kunden-Apps liefern. Für die HA-DBs ist die Startentscheidung lokale Volumes mit PostgreSQL-Replikation und dem Barman Cloud Plugin für externe Backups. [Core-Migrationen und Rollen](operations.md#core-database-roles-and-migrations) · [CloudNativePG-Architektur](https://cloudnative-pg.io/documentation/current/architecture/) · [Barman Cloud Plugin](https://cloudnative-pg.io/plugin-barman-cloud/docs/concepts/)

## 6. Build und Releases

1. Der Build-Runner erhält einen Job für einen exakten Git-Commit. Pro Job entstehen ein kurzlebiger Workspace und eigene, begrenzte Zugänge. Fremde Builds brauchen isolierte Ausführung, zum Beispiel pro Job eine VM oder eine geprüfte Sandbox. Der Build-Host besitzt keinen Customer-Cluster-Adminzugang.
2. Der Builder veröffentlicht das Image in einer dauerhaften Registry und liefert dessen Digest zurück. Registry und Backupziel außerhalb der fünf Server betreiben, mit vereinbartem EU-Standort und dokumentierten Retention-Regeln. App-Deployments referenzieren freigegebene Repositorys und Digests. Kunden-Workloads erhalten keine Push-Zugangsdaten.
3. Die Infra-Konfiguration versioniert Host-Baseline, Firewalls, RKE2- und Rancher-Werte, Helm-/Kubernetes-Manifeste sowie Backup- und Alarmregeln. Für die Hosts bietet sich Ansible an. RKE2 und Add-ons auf geprüfte Versionen pinnen. Geheimnisse bleiben im Secret Store oder in geschützten Credential-Dateien.
4. Plattform-Releases bestehen aus versionierten Artefakten und dem zugehörigen Vertrag. Schema mit der Admin-Identität vor dem Start der API migrieren. Nach der Migration App- und DB-Rollback getrennt behandeln. Ein älteres Binary nur gegen ein kompatibles Schema starten. Customer-Nodes nacheinander warten und nach jedem Node Quorum, Ingress und App-Kapazität prüfen. [Core-Migrationsablauf](operations.md#core-database-roles-and-migrations)

## 7. Backup, Wiederanlauf und Monitoring

| Bestand | Extern sichern | Wiederherstellung nachweisen |
|---|---|---|
| Core-DB und Zitadel | Physische PostgreSQL-Backups und fortlaufendes WAL. Zitadel-Masterkey und Konfiguration separat. | Auf frischem Host wiederherstellen und unter demselben Issuer mit bestehenden Principals, Grants und Aufträgen prüfen. Core-Schreibzugriffe erst nach Abgleich der Provider-Generationen und Snowflake-Allocator-Grenze freigeben. |
| Beide RKE2-Cluster | Etcd-Snapshots je Cluster in separaten Backup-Pfaden. Passenden Server-Token geschützt separat vorhalten. | Das Management- und das Customer-Cluster separat aus einem Snapshot rekonstruieren. Volumedaten aus ihren jeweils eigenen Backups wiederherstellen. |
| Rancher und Warpgate | Rancher-Backup für den Manager samt benötigter Wiederherstellungskonfiguration. Warpgate-Konfiguration, persistente Daten, Schlüssel und Aufzeichnungen nach Retention. | Rancher startet mit der kompatiblen Version und Agents verbinden sich. Warpgate erreicht seine definierten Ziele und die Notzugänge funktionieren. |
| Managed-PostgreSQL und App-Daten | Pro Datenbank WAL und Base-Backups. Persistente App-Volumes separat, sobald angeboten. | Datenbank an einem gewählten Zeitpunkt in ein neues Ziel zurückspielen und Verbindung, Datenstand und Zeit messen. |
| Registry und Infrastruktur | Reproduzierbare Basis-Images, geschützte freigegebene Digests und versionierte Konfiguration. | Neuer Node kann ein bestehendes Release per Digest abrufen und ausführen. |

Vorgeschlagener Start für Backup-Retention sind 14 tägliche Wiederherstellungspunkte, tägliche Etcd-Snapshots plus Snapshot vor jedem Cluster-Upgrade und fortlaufende WAL-Archivierung. Die tatsächlichen RPO/RTO nach Wiederherstellung messen und vor Kundenzusagen freigeben. Alarme für fehlgeschlagene oder zu alte Backups, Plattenkapazität, Zertifikatsablauf und Zeitabweichung gehen an einen vom Core unabhängigen Empfänger. [RKE2 Backup und Restore](https://docs.rke2.io/datastore/backup_restore) · [Rancher-Backups](https://ranchermanager.docs.rancher.com/how-to-guides/new-user-guides/backup-restore-and-disaster-recovery/back-up-rancher) · [Snowflake-Wiederanlauf](architecture.md#resource-identifiers)

Monitoring über Prometheus-kompatible Metriken und zentrale Logs. Von außerhalb den Core-API-Einstieg, den OIDC-Issuer und mindestens einen Customer-App-Endpunkt prüfen. Im Betrieb alarmieren auf etcd-Quorum, Ingress-Fehler, DB-Verbindungen und Replikationsverzug, Queue-Alter, abgelaufene Leases, fehlerhafte Provider-Reconciliation, Registry-Erreichbarkeit und hängende Build-Jobs. Request-IDs und Auftrags-IDs gehören in strukturierte Logs. Metriken verwenden Labels mit begrenzter Kardinalität.

## 8. Inbetriebnahme und Freigabe

| Reihenfolge | Umsetzung auf der Zielumgebung | Abnahme |
|---|---|---|
| 1. Inventar und Zugriff | Fünf Hosts zuordnen. OS, private IPs, Datenträger, Standorte, laufende Dienste, Provider-Konsole und vorhandene Deployments erfassen. Tailscale und Warpgate auf Core einrichten. | Operator erreicht alle Hosts. Notzugang über Provider-Konsole funktioniert. Öffentliches SSH ist geschlossen. |
| 2. Core und Management | Lokales PostgreSQL, Single-Node-RKE2, Rancher und Zitadel betreiben. API-Proxy, DNS/TLS und Backups anschließen. Core mit festem Issuer und getrennten Rollen starten. | Login, Rollen und Backups funktionieren. REST, natives gRPC, WSS mit Reconnect sowie MCP passieren den tatsächlichen Proxy. |
| 3. Customer-Cluster | Drei RKE2-Server, privater API-/Registrierungsendpunkt, Cilium, Traefik, öffentlicher App-LB, Agent-Registrierung und Tenant-Baseline einrichten. | Die private API steht bei Ausfall eines Nodes weiter zur Verfügung. Test-App und App-Ingress bleiben unter der vorgesehenen Last erreichbar. Direkter Adminpfad funktioniert bei abgeschaltetem Rancher. |
| 4. Build und Provider | Isolierten Builder, Registry und den vorhandenen Provider über den privaten Kubernetes-Endpunkt verbinden. Version und Capability des deployten Provider-Artefakts protokollieren. | Ein Git-Commit ergibt ein Image per Digest. Spitzli erstellt, beobachtet, aktualisiert und löscht einen echten Test-Workload. Wiederholte Anfragen und verlorene Antworten erzeugen keine zweite Allokation. Der Ablauf funktioniert bei abgeschaltetem Rancher. |
| 5. Restore und Freigabe | Mit synthetischen Projekten Node-Ausfall, Proxy- und Worker-Neustart, Tenant-Isolation, Build-/Registry-Ausfall sowie Core- und Customer-Restore durchspielen. Danach öffentliche Produkte einzeln freigeben. | Tests und Wiederanlaufzeiten protokollieren. Managed DB erst nach separater Isolations- und Failover-Abnahme. |

## 9. Werte für die Umsetzung

| Vor dem jeweiligen Schritt zu bestätigen | Benötigte Information |
|---|---|
| Inventar und Hostzugriff | Provider, Region, Core-SSH-Alias, private und öffentliche IPs, Provider-Konsole und vorhandene Workloads. |
| Netzwerk und DNS | Privates Routing zwischen Core und Customer, LB-/VIP-Funktionen des Providers, konkrete Hostnamen und DNS-Zone, Zertifikats- und DNS-Verantwortung. |
| Storage und Kapazität | Reale Datenträger und Failure Domains, EU-Registry und externes S3-Ziel, erwartete Last, verfügbarer Speicher und Backup-Aufbewahrung. |
| Provider und Produktfreigabe | Version und Contract des angebundenen Providers, benötigte Kubernetes-Verben, erster erlaubter Workload-Typ, Isolationsmodell für fremde Images, angestrebtes RPO/RTO und Zuständigkeit für Alarme. |
