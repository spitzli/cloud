//! Records name reservations and DNS ownership proofs. Public routing still requires an
//! edge reconciler to re-check ownership at activation and confirm route retirement
//! before an existing verified hostname can transfer to another app.

use deadpool_postgres::Transaction;
use serde::{Deserialize, Serialize};
use tokio_postgres::{Row, error::SqlState};
use wire::cloud::FailureCode;

use super::{PostgresStore, snowflake};
use crate::{
    domain::{App, Error, Project, Result},
    identity::Actor,
};

const VERIFY_PREFIX: &str = "_spitzli-verify.";
const MAX_DOMAINS_PER_APP: i64 = 16;
const RESERVED_MANAGED_SLUGS: &[&str] = &[
    "admin", "api", "auth", "console", "docs", "login", "mail", "mcp", "registry", "status",
    "support", "www",
];

#[derive(Clone, Copy, Default, Deserialize)]
#[serde(rename_all = "snake_case")]
pub(crate) enum ManagedZone {
    #[default]
    Space,
    Site,
}

#[derive(Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case", deny_unknown_fields)]
pub(crate) enum DomainClaim {
    Managed {
        slug: Option<String>,
        #[serde(default)]
        zone: ManagedZone,
    },
    Custom {
        hostname: String,
    },
}

#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "snake_case")]
enum DomainKind {
    Managed,
    Custom,
}

#[derive(Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "snake_case")]
enum DomainStatus {
    AwaitingDns,
    ChallengeExpired,
    RoutingPending,
    Active,
    Pausing,
    Paused,
    Removing,
}

#[derive(Debug, Serialize)]
pub(crate) struct DomainChallenge {
    pub(crate) name: String,
    #[serde(rename = "type")]
    record_type: &'static str,
    pub(crate) value: String,
}

#[cfg(test)]
impl DomainChallenge {
    pub(crate) fn test_fixture(name: &str, value: &str) -> Self {
        Self {
            name: name.into(),
            record_type: "TXT",
            value: value.into(),
        }
    }
}

#[derive(Debug, Serialize)]
pub(crate) struct AppDomain {
    id: String,
    hostname: String,
    kind: DomainKind,
    status: DomainStatus,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) challenge: Option<DomainChallenge>,
}

fn dns_label(label: &str) -> bool {
    (1..=63).contains(&label.len())
        && label
            .as_bytes()
            .first()
            .is_some_and(u8::is_ascii_alphanumeric)
        && label
            .as_bytes()
            .last()
            .is_some_and(u8::is_ascii_alphanumeric)
        && label
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || byte == b'-')
}

fn custom_hostname(input: &str) -> Result<String> {
    let hostname = input
        .strip_suffix('.')
        .unwrap_or(input)
        .to_ascii_lowercase();
    let Some((_, top_level)) = hostname.rsplit_once('.') else {
        return Err(Error::invalid("hostname"));
    };
    if hostname.len() + VERIFY_PREFIX.len() > 253
        || !hostname.split('.').all(dns_label)
        || !top_level.bytes().any(|byte| byte.is_ascii_alphabetic())
        || matches!(top_level, "local" | "localhost" | "invalid" | "onion")
        || ["spitzli.space", "spitzli.site", "spitzli.cloud"]
            .iter()
            .any(|zone| {
                hostname == *zone
                    || hostname
                        .strip_suffix(zone)
                        .is_some_and(|s| s.ends_with('.'))
            })
    {
        return Err(Error::invalid("hostname"));
    }
    Ok(hostname)
}

impl DomainClaim {
    fn target(&self, app_name: &str, allow_site: bool) -> Result<(String, &'static str)> {
        match self {
            Self::Custom { hostname } => Ok((custom_hostname(hostname)?, "custom")),
            Self::Managed { slug, zone } => {
                let slug = slug.as_deref().unwrap_or(app_name).to_ascii_lowercase();
                if !dns_label(&slug) || RESERVED_MANAGED_SLUGS.contains(&slug.as_str()) {
                    return Err(Error::invalid("slug"));
                }
                let zone = match zone {
                    ManagedZone::Space => "spitzli.space",
                    ManagedZone::Site if allow_site => "spitzli.site",
                    ManagedZone::Site => return Err(FailureCode::OfferingUnavailable.into()),
                };
                Ok((format!("{slug}.{zone}"), "managed"))
            }
        }
    }
}

impl AppDomain {
    fn from_row(row: &Row) -> Result<Self> {
        let id = row.try_get::<_, i64>("id")?.to_string();
        let hostname: String = row.try_get("hostname")?;
        let kind = match row.try_get::<_, &str>("kind")? {
            "managed" => DomainKind::Managed,
            "custom" => DomainKind::Custom,
            _ => return Err(FailureCode::Unavailable.into()),
        };
        let verified: bool = row.try_get("verified")?;
        let (status, challenge) = if verified {
            let state = match row.try_get::<_, &str>("route_state")? {
                "pending" | "preparing" => DomainStatus::RoutingPending,
                "active" => DomainStatus::Active,
                "pausing" => DomainStatus::Pausing,
                "paused" => DomainStatus::Paused,
                "retiring" => DomainStatus::Removing,
                _ => return Err(FailureCode::Unavailable.into()),
            };
            (state, None)
        } else if row.try_get("expired")? {
            (DomainStatus::ChallengeExpired, None)
        } else {
            (
                DomainStatus::AwaitingDns,
                Some(DomainChallenge {
                    name: format!("{VERIFY_PREFIX}{hostname}"),
                    record_type: "TXT",
                    value: row.try_get("challenge")?,
                }),
            )
        };
        Ok(Self {
            id,
            hostname,
            kind,
            status,
            challenge,
        })
    }
}

#[derive(Clone, Copy)]
enum Access {
    Read,
    Write,
}

impl PostgresStore {
    async fn domain_app_access(
        &self,
        tx: &Transaction<'_>,
        actor: &Actor,
        project: Project,
        app: App,
        access: Access,
    ) -> Result<(i64, String)> {
        let (action, lock) = match access {
            Access::Read => ("apps.read", "SELECT id FROM projects WHERE id=$1 FOR SHARE"),
            Access::Write => (
                "apps.update",
                "SELECT id FROM projects WHERE id=$1 FOR UPDATE",
            ),
        };
        let principal = Self::bind_actor(tx, actor, action, Some(&project))
            .await?
            .ok_or(FailureCode::Forbidden)?;
        tx.query_opt(lock, &[&project.0])
            .await?
            .ok_or(FailureCode::Forbidden)?;
        self.authorize(tx, principal, &project, action).await?;
        let name = tx
            .query_opt(
                "SELECT a.name FROM apps a WHERE a.project=$1 AND a.id=$2 AND a.state<>3
             AND NOT EXISTS (SELECT 1 FROM operations o WHERE o.project=a.project AND o.app=a.id
                AND o.generation=a.generation AND o.action='apps.delete' AND o.state IN (1,2,5))",
                &[&project.0, &app.0],
            )
            .await?
            .ok_or(FailureCode::NotFound)?
            .try_get(0)?;
        Ok((principal, name))
    }

    pub(crate) async fn list_app_domains(
        &self,
        actor: &Actor,
        project: Project,
        app: App,
    ) -> Result<Vec<AppDomain>> {
        let mut connection = self.pool.get().await?;
        let tx = connection.transaction().await?;
        self.domain_app_access(&tx, actor, project, app, Access::Read)
            .await?;
        tx.query(
            "SELECT id,hostname,kind,challenge,verified,route_state,false AS expired FROM app_domains
             WHERE project=$1 AND app=$2 AND (verified OR challenge_expires_at>clock_timestamp()) ORDER BY id",
            &[&project.0, &app.0],
        )
        .await?
        .iter()
        .map(AppDomain::from_row)
        .collect()
    }

    pub(crate) async fn claim_app_domain(
        &self,
        actor: &Actor,
        target: (Project, App),
        claim: DomainClaim,
        allow_site: bool,
        request_id: &str,
    ) -> Result<AppDomain> {
        let (project, app) = target;
        let mut connection = self.pool.get().await?;
        let tx = connection.transaction().await?;
        let (principal, name) = self
            .domain_app_access(&tx, actor, project, app, Access::Write)
            .await?;
        let (hostname, kind) = claim.target(&name, allow_site)?;
        if let Some(row) = tx.query_opt(
            "SELECT id,hostname,kind,challenge,verified,route_state,challenge_expires_at<=clock_timestamp() AS expired
             FROM app_domains WHERE project=$1 AND app=$2 AND hostname=$3",
            &[&project.0, &app.0, &hostname],
        ).await? {
            let existing = AppDomain::from_row(&row)?;
            if existing.status != DomainStatus::ChallengeExpired {
                return Ok(existing);
            }
            tx.execute(
                "DELETE FROM app_domains WHERE project=$1 AND app=$2 AND hostname=$3 AND NOT verified",
                &[&project.0, &app.0, &hostname],
            ).await?;
        }
        let total: i64 = tx
            .query_one(
                "SELECT count(*) FROM app_domains WHERE project=$1 AND app=$2
                 AND (verified OR challenge_expires_at>clock_timestamp())",
                &[&project.0, &app.0],
            )
            .await?
            .try_get(0)?;
        if total >= MAX_DOMAINS_PER_APP {
            return Err(FailureCode::QuotaExhausted.into());
        }
        let challenge = if kind == "custom" {
            let mut secret = [0u8; 32];
            getrandom::fill(&mut secret).map_err(|_| FailureCode::Unavailable)?;
            Some(format!("spitzli-verification={}", hex::encode(secret)))
        } else {
            None
        };
        let id = snowflake::next(&tx).await?;
        let row = tx
            .query_opt(
                "INSERT INTO app_domains (id,project,app,hostname,kind,challenge,verified,challenge_expires_at)
                 VALUES ($1,$2,$3,$4,$5,$6,$6::text IS NULL,
                    CASE WHEN $6::text IS NOT NULL THEN clock_timestamp()+interval '30 minutes' END)
                 ON CONFLICT DO NOTHING
                 RETURNING id,hostname,kind,challenge,verified,route_state,false AS expired",
                &[&id, &project.0, &app.0, &hostname, &kind, &challenge],
            )
            .await?
            .ok_or(FailureCode::Busy)?;
        // Keep cleanup bounded and skip rows locked by concurrent maintenance.
        tx.execute(
            "DELETE FROM app_domains WHERE id IN (
                SELECT id FROM app_domains WHERE project=$1 AND app=$2 AND NOT verified
                    AND challenge_expires_at<=statement_timestamp()
                ORDER BY challenge_expires_at,id LIMIT $3 FOR UPDATE SKIP LOCKED
             )",
            &[&project.0, &app.0, &MAX_DOMAINS_PER_APP],
        )
        .await?;
        audit(
            &tx,
            principal,
            project,
            id,
            "apps.domains.claimed",
            request_id,
        )
        .await?;
        tx.commit().await?;
        AppDomain::from_row(&row)
    }

    pub(crate) async fn app_domain_for_verification(
        &self,
        actor: &Actor,
        target: (Project, App),
        id: i64,
    ) -> Result<AppDomain> {
        let (project, app) = target;
        let mut connection = self.pool.get().await?;
        let tx = connection.transaction().await?;
        self.domain_app_access(&tx, actor, project, app, Access::Write)
            .await?;
        domain_for_verification(&tx, target, id).await
    }

    pub(crate) async fn record_app_domain_verification(
        &self,
        actor: &Actor,
        target: (Project, App),
        id: i64,
        matched: bool,
        request_id: &str,
    ) -> Result<AppDomain> {
        let (project, app) = target;
        let mut connection = self.pool.get().await?;
        let tx = connection.transaction().await?;
        let (principal, _) = self
            .domain_app_access(&tx, actor, project, app, Access::Write)
            .await?;
        let mut domain = domain_for_verification(&tx, target, id).await?;
        if matched && domain.challenge.is_some() {
            let result = tx
                .execute(
                    "UPDATE app_domains SET verified=true WHERE project=$1 AND app=$2 AND id=$3
                 AND challenge_expires_at>clock_timestamp()",
                    &[&project.0, &app.0, &id],
                )
                .await;
            let updated = match result {
                Ok(updated) => updated,
                Err(error)
                    if error.code() == Some(&SqlState::UNIQUE_VIOLATION)
                        && error.as_db_error().and_then(|db| db.constraint())
                            == Some("app_domains_verified_hostname") =>
                {
                    return Err(FailureCode::Busy.into());
                }
                Err(error) => return Err(error.into()),
            };
            domain.status = if updated == 1 {
                audit(
                    &tx,
                    principal,
                    project,
                    id,
                    "apps.domains.verified",
                    request_id,
                )
                .await?;
                DomainStatus::RoutingPending
            } else {
                DomainStatus::ChallengeExpired
            };
            domain.challenge = None;
        }
        tx.commit().await?;
        Ok(domain)
    }

    pub(crate) async fn remove_app_domain(
        &self,
        actor: &Actor,
        target: (Project, App),
        id: i64,
        request_id: &str,
    ) -> Result<()> {
        let (project, app) = target;
        let mut connection = self.pool.get().await?;
        let tx = connection.transaction().await?;
        let (principal, _) = self
            .domain_app_access(&tx, actor, project, app, Access::Write)
            .await?;
        let params: &[&(dyn tokio_postgres::types::ToSql + Sync)] = &[&project.0, &app.0, &id];
        let existing = tx.query_opt(
            "SELECT route_state FROM app_domains WHERE project=$1 AND app=$2 AND id=$3 FOR UPDATE",
            params,
        ).await?;
        if let Some(row) = existing {
            let state: &str = row.try_get(0)?;
            let action = match state {
                "pending" | "paused" => {
                    tx.execute(
                        "DELETE FROM app_domains WHERE project=$1 AND app=$2 AND id=$3",
                        params,
                    )
                    .await?;
                    Some("apps.domains.removed")
                }
                "preparing" | "active" | "pausing" => {
                    tx.execute(
                        "UPDATE app_domains SET route_state='retiring',route_due=clock_timestamp()
                         WHERE project=$1 AND app=$2 AND id=$3",
                        params,
                    )
                    .await?;
                    Some("apps.domains.retiring")
                }
                _ => None,
            };
            if let Some(action) = action {
                audit(&tx, principal, project, id, action, request_id).await?;
            }
        }
        tx.commit().await?;
        Ok(())
    }
}

async fn domain_for_verification(
    tx: &Transaction<'_>,
    (project, app): (Project, App),
    id: i64,
) -> Result<AppDomain> {
    let row = tx.query_opt(
            "SELECT id,hostname,kind,challenge,verified,route_state,challenge_expires_at<=clock_timestamp() AS expired
             FROM app_domains WHERE project=$1 AND app=$2 AND id=$3",
        &[&project.0, &app.0, &id],
    ).await?.ok_or(FailureCode::NotFound)?;
    let domain = AppDomain::from_row(&row)?;
    if domain.kind != DomainKind::Custom {
        return Err(Error::invalid("domain"));
    }
    Ok(domain)
}

async fn audit(
    tx: &Transaction<'_>,
    principal: i64,
    project: Project,
    id: i64,
    action: &str,
    request_id: &str,
) -> Result<()> {
    tx.execute(
        "INSERT INTO audit (project,actor,action,request_id,app_domain) VALUES ($1,$2,$3,$4,$5)",
        &[&project.0, &principal, &action, &request_id, &id],
    )
    .await?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn custom_names_are_canonical_and_reserve_platform_names() {
        assert_eq!(
            custom_hostname("My.App.Example.Test.").unwrap(),
            "my.app.example.test"
        );
        for invalid in [
            "https://foo.test",
            "foo.test:443",
            "127.0.0.1",
            "*.foo.test",
            "a..test",
            "foo.test..",
            "foo.test/path",
            "_foo.test",
            "foo.localhost",
            "bad-.test",
            "SPITZLI.SPACE",
            "x.spitzli.site.",
            "x.spitzli.cloud",
            "café.test",
        ] {
            assert!(custom_hostname(invalid).is_err(), "{invalid}");
        }
        let overlong = format!(
            "{}.{}.{}.test",
            "a".repeat(63),
            "b".repeat(63),
            "c".repeat(63)
        );
        assert!(custom_hostname(&format!("{}.{}", "d".repeat(60), overlong)).is_err());
    }

    #[test]
    fn managed_domains_default_to_space_and_require_opt_in_for_site() {
        let claim: DomainClaim = serde_json::from_str(r#"{"kind":"managed"}"#).unwrap();
        assert_eq!(
            claim.target("my-app", false).unwrap(),
            ("my-app.spitzli.space".into(), "managed")
        );
        let alternative: DomainClaim =
            serde_json::from_str(r#"{"kind":"managed","slug":"My-Other","zone":"site"}"#).unwrap();
        assert_eq!(
            alternative.target("my-app", false).unwrap_err().code,
            FailureCode::OfferingUnavailable
        );
        assert_eq!(
            alternative.target("my-app", true).unwrap(),
            ("my-other.spitzli.site".into(), "managed")
        );
        let platform: DomainClaim =
            serde_json::from_str(r#"{"kind":"managed","slug":"WWW","zone":"site"}"#).unwrap();
        assert_eq!(
            platform.target("my-app", true).unwrap_err().field,
            Some("slug")
        );
        assert_eq!(claim.target("api", true).unwrap_err().field, Some("slug"));
    }

    #[tokio::test]
    #[ignore = "requires a disposable PostgreSQL sandbox"]
    async fn concurrent_claims_are_scoped_fenced_and_released_after_app_deletion()
    -> anyhow::Result<()> {
        let admin = PostgresStore::open_admin(&std::env::var("CLOUD_ADMIN_DSN")?).await?;
        let api = PostgresStore::open(&std::env::var("CLOUD_DSN")?, None).await?;
        let actor = |subject: &str| Actor {
            issuer: "https://domains.example.test".into(),
            subject: subject.into(),
            expiry: u64::MAX,
            scopes: None,
            mcp_token_hash: None,
        };
        let owners = [actor("domain-owner-one"), actor("domain-owner-two")];
        let mut connection = admin.pool.get().await?;
        let tx = connection.transaction().await?;
        let [first_app, second_app] = snowflake::reserve(&tx).await?;
        tx.commit().await?;
        let targets = [
            (
                Project(
                    admin
                        .bootstrap_project(&owners[0].issuer, &owners[0].subject, 1)
                        .await?,
                ),
                App(first_app),
            ),
            (
                Project(
                    admin
                        .bootstrap_project(&owners[1].issuer, &owners[1].subject, 1)
                        .await?,
                ),
                App(second_app),
            ),
        ];
        for (project, app) in targets {
            connection
                .execute(
                    "INSERT INTO apps (project,id,name,image,replicas,generation,state,provider)
                 VALUES ($1,$2,'test-app','fixture',1,1,2,'domains-fixture')",
                    &[&project.0, &app.0],
                )
                .await?;
        }
        let hostname = format!("domains-{first_app}.example.test");
        let claim = || DomainClaim::Custom {
            hostname: format!("{}.", hostname.to_ascii_uppercase()),
        };
        let request_id = "00000000000000000000000000000000";
        assert_eq!(
            api.claim_app_domain(&owners[0], targets[1], claim(), false, request_id)
                .await
                .unwrap_err()
                .code,
            FailureCode::Forbidden,
        );
        let (first, second) = tokio::join!(
            api.claim_app_domain(&owners[0], targets[0], claim(), false, request_id),
            api.claim_app_domain(&owners[1], targets[1], claim(), false, request_id),
        );
        let pending = [first?, second?];
        let ids = [pending[0].id.parse()?, pending[1].id.parse()?];
        let challenges = [
            pending[0].challenge.as_ref().unwrap(),
            pending[1].challenge.as_ref().unwrap(),
        ];
        assert_ne!(ids[0], ids[1]);
        assert_ne!(challenges[0].value, challenges[1].value);
        for domain in &pending {
            assert_eq!(domain.hostname, hostname);
            assert_eq!(domain.status, DomainStatus::AwaitingDns);
        }
        let verify = |index: usize, id, matched| {
            api.record_app_domain_verification(
                &owners[index],
                targets[index],
                id,
                matched,
                request_id,
            )
        };
        assert_eq!(
            verify(0, ids[0], false).await?.status,
            DomainStatus::AwaitingDns
        );
        let (first, second) = tokio::join!(verify(0, ids[0], true), verify(1, ids[1], true));
        let winner = match (first, second) {
            (Ok(domain), Err(error)) if error.code == FailureCode::Busy => {
                assert_eq!(domain.status, DomainStatus::RoutingPending);
                0
            }
            (Err(error), Ok(domain)) if error.code == FailureCode::Busy => {
                assert_eq!(domain.status, DomainStatus::RoutingPending);
                1
            }
            _ => anyhow::bail!("exactly one proof may verify a normalized hostname"),
        };
        let loser = 1 - winner;
        let first_id = ids[winner];
        let loser_domains = api
            .list_app_domains(&owners[loser], targets[loser].0, targets[loser].1)
            .await?;
        assert_eq!(loser_domains.len(), 1);
        assert_eq!(loser_domains[0].id, pending[loser].id);
        assert_eq!(loser_domains[0].status, DomainStatus::AwaitingDns);
        assert_eq!(
            api.app_domain_for_verification(&owners[loser], targets[loser], first_id)
                .await
                .unwrap_err()
                .code,
            FailureCode::NotFound,
        );
        let repeat = api
            .claim_app_domain(&owners[winner], targets[winner], claim(), false, request_id)
            .await?;
        assert_eq!(repeat.id, pending[winner].id);
        assert!(repeat.challenge.is_none());
        api.remove_app_domain(&owners[winner], targets[winner], first_id, request_id)
            .await?;
        let reclaimed = verify(loser, ids[loser], true).await?;
        assert_eq!(reclaimed.id, pending[loser].id);
        assert_eq!(reclaimed.status, DomainStatus::RoutingPending);
        api.remove_app_domain(&owners[loser], targets[loser], first_id, request_id)
            .await?;
        assert_eq!(
            verify(loser, first_id, true).await.unwrap_err().code,
            FailureCode::NotFound,
        );
        let managed = || DomainClaim::Managed {
            slug: Some(format!("managed-{first_app}")),
            zone: ManagedZone::Space,
        };
        let managed_winner = api
            .claim_app_domain(
                &owners[winner],
                targets[winner],
                managed(),
                false,
                request_id,
            )
            .await?;
        assert_eq!(managed_winner.status, DomainStatus::RoutingPending);
        assert_eq!(
            api.claim_app_domain(&owners[loser], targets[loser], managed(), false, request_id)
                .await
                .unwrap_err()
                .code,
            FailureCode::Busy,
        );
        let expiring_claim = || DomainClaim::Custom {
            hostname: format!("expiry-{first_app}.example.test"),
        };
        let expiring = api
            .claim_app_domain(
                &owners[winner],
                targets[winner],
                expiring_claim(),
                false,
                request_id,
            )
            .await?;
        let expired_id: i64 = expiring.id.parse()?;
        connection.execute(
            "UPDATE app_domains SET challenge_expires_at=clock_timestamp()-interval '1 second' WHERE id=$1",
            &[&expired_id],
        ).await?;
        assert_eq!(
            api.record_app_domain_verification(
                &owners[winner],
                targets[winner],
                expired_id,
                true,
                request_id
            )
            .await?
            .status,
            DomainStatus::ChallengeExpired,
        );
        let competing = api
            .claim_app_domain(
                &owners[loser],
                targets[loser],
                expiring_claim(),
                false,
                request_id,
            )
            .await?;
        let renewed = api
            .claim_app_domain(
                &owners[winner],
                targets[winner],
                expiring_claim(),
                false,
                request_id,
            )
            .await?;
        assert_ne!(renewed.id, expiring.id);
        assert_ne!(renewed.id, competing.id);
        assert_ne!(
            renewed.challenge.unwrap().value,
            expiring.challenge.unwrap().value
        );
        assert_eq!(
            verify(winner, expired_id, true).await.unwrap_err().code,
            FailureCode::NotFound
        );
        let (project, app) = targets[loser];
        let reclaimed_id: i64 = reclaimed.id.parse()?;
        let tx = connection.transaction().await?;
        let operation = snowflake::next(&tx).await?;
        tx.execute(
            "INSERT INTO operations (project,id,app,actor,action,generation,state)
             SELECT $1,$2,$3,principal,'apps.delete',2,3 FROM identities WHERE issuer=$4 AND subject=$5",
            &[&project.0, &operation, &app.0, &owners[loser].issuer, &owners[loser].subject],
        ).await?;
        tx.execute(
            "UPDATE apps SET generation=2,state=3 WHERE project=$1 AND id=$2",
            &[&project.0, &app.0],
        )
        .await?;
        let receipt = tx.query_one(
            "SELECT count(*) FROM audit WHERE app_domain=$1 AND operation=$2 AND action='apps.domains.released'",
            &[&reclaimed_id, &operation],
        ).await?.get::<_, i64>(0);
        assert_eq!(receipt, 1);
        tx.commit().await?;
        let released = api
            .claim_app_domain(&owners[winner], targets[winner], claim(), false, request_id)
            .await?;
        assert_eq!(released.hostname, hostname);

        let unrelated = |label: &str| DomainClaim::Custom {
            hostname: format!("{label}-{first_app}.example.test"),
        };
        let to_sweep = api
            .claim_app_domain(
                &owners[winner],
                targets[winner],
                unrelated("sweep"),
                false,
                request_id,
            )
            .await?;
        let sweep_id: i64 = to_sweep.id.parse()?;
        connection.execute(
            "UPDATE app_domains SET challenge_expires_at=statement_timestamp()-interval '1 second' WHERE id=$1",
            &[&sweep_id],
        ).await?;
        let tx = connection.transaction().await?;
        tx.query_one(
            "SELECT id FROM app_domains WHERE id=$1 FOR UPDATE",
            &[&sweep_id],
        )
        .await?;
        let _unblocked = tokio::time::timeout(
            std::time::Duration::from_secs(2),
            api.claim_app_domain(
                &owners[winner],
                targets[winner],
                unrelated("unblocked"),
                false,
                request_id,
            ),
        )
        .await??;
        tx.commit().await?;
        assert_eq!(
            api.app_domain_for_verification(&owners[winner], targets[winner], sweep_id)
                .await?
                .status,
            DomainStatus::ChallengeExpired,
        );
        api.claim_app_domain(
            &owners[winner],
            targets[winner],
            unrelated("different"),
            false,
            request_id,
        )
        .await?;
        assert_eq!(
            api.app_domain_for_verification(&owners[winner], targets[winner], sweep_id)
                .await
                .unwrap_err()
                .code,
            FailureCode::NotFound,
        );
        assert_eq!(
            connection.query_one("SELECT count(*) FROM audit WHERE app_domain=$1 AND action='apps.domains.claimed'", &[&sweep_id])
                .await?.get::<_, i64>(0),
            1,
        );
        Ok(())
    }
}
