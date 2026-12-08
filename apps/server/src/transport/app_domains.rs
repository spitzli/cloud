use std::{
    collections::HashSet,
    net::SocketAddr,
    sync::{Arc, Mutex},
};

use axum::{
    Json, Router,
    extract::{DefaultBodyLimit, Path, State},
    http::{HeaderMap, StatusCode, header},
    response::IntoResponse,
    routing::{get, post},
};
use serde::Serialize;
use wire::cloud::{AppId, FailureCode, ProjectId};

use crate::{
    application::domain_proof::DomainProof,
    domain::{App, Error, Project, Result},
    identity::Identity,
    storage::postgres::{
        PostgresStore,
        app_domains::{AppDomain, DomainClaim},
    },
};

use super::accounts::request_id;

const DOMAINS_PATH: &str = "/v1/projects/{project}/apps/{app}/domains";
const DOMAIN_PATH: &str = "/v1/projects/{project}/apps/{app}/domains/{domain}";
const VERIFY_PATH: &str = "/v1/projects/{project}/apps/{app}/domains/{domain}/verify";

#[derive(Clone)]
pub struct AppDomains {
    allow_site: bool,
    proof: DomainProof,
    active_projects: Arc<Mutex<HashSet<i64>>>,
}

struct ProjectProbe<'a> {
    projects: &'a Mutex<HashSet<i64>>,
    project: i64,
}

impl Drop for ProjectProbe<'_> {
    fn drop(&mut self) {
        if let Ok(mut projects) = self.projects.lock() {
            projects.remove(&self.project);
        }
    }
}

impl AppDomains {
    pub fn new(allow_site: bool, dns_resolver: SocketAddr) -> anyhow::Result<Self> {
        Ok(Self {
            allow_site,
            proof: DomainProof::new(dns_resolver)?,
            active_projects: Arc::new(Mutex::new(HashSet::new())),
        })
    }

    fn project_probe(&self, project: Project) -> Result<ProjectProbe<'_>> {
        let mut projects = self
            .active_projects
            .lock()
            .map_err(|_| FailureCode::Unavailable)?;
        if !projects.insert(project.0) {
            return Err(FailureCode::Busy.into());
        }
        Ok(ProjectProbe {
            projects: &self.active_projects,
            project: project.0,
        })
    }
}

type StateValues = (Arc<PostgresStore>, Identity, AppDomains);

pub fn router(store: Arc<PostgresStore>, identity: Identity, config: AppDomains) -> Router {
    Router::new()
        .route(DOMAINS_PATH, get(list).post(claim))
        .route(DOMAIN_PATH, axum::routing::delete(remove))
        .route(VERIFY_PATH, post(verify))
        .layer(DefaultBodyLimit::max(1024))
        .with_state((store, identity, config))
}

#[derive(Serialize)]
struct DomainList {
    items: Vec<AppDomain>,
}

fn target(project: String, app: String) -> Result<(Project, App)> {
    Ok((
        Project::parse(Some(ProjectId { value: project }))?,
        App::parse(Some(AppId { value: app }))?,
    ))
}

fn domain_id(raw: &str) -> Result<i64> {
    wire::id::parse(raw).ok_or_else(|| Error::invalid("domain"))
}

async fn list(
    State((store, identity, _)): State<StateValues>,
    Path((project, app)): Path<(String, String)>,
    headers: HeaderMap,
) -> Result<impl IntoResponse> {
    let actor = identity.header(&headers, false).await?;
    let (project, app) = target(project, app)?;
    let items = store.list_app_domains(&actor, project, app).await?;
    Ok((
        [(header::CACHE_CONTROL, "no-store")],
        Json(DomainList { items }),
    ))
}

async fn claim(
    State((store, identity, config)): State<StateValues>,
    Path((project, app)): Path<(String, String)>,
    headers: HeaderMap,
    Json(claim): Json<DomainClaim>,
) -> Result<impl IntoResponse> {
    let actor = identity.header(&headers, false).await?;
    let target = target(project, app)?;
    let request_id = request_id()?;
    let domain = store
        .claim_app_domain(&actor, target, claim, config.allow_site, &request_id)
        .await?;
    tracing::info!(%request_id, project = target.0.0, app = target.1.0, "domain claim accepted");
    Ok((
        [
            (header::CACHE_CONTROL, "no-store".to_owned()),
            (header::HeaderName::from_static("x-request-id"), request_id),
        ],
        Json(domain),
    ))
}

async fn verify(
    State((store, identity, config)): State<StateValues>,
    Path((project, app, id)): Path<(String, String, String)>,
    headers: HeaderMap,
) -> Result<impl IntoResponse> {
    let actor = identity.header(&headers, false).await?;
    let target = target(project, app)?;
    let id = domain_id(&id)?;
    let request_id = request_id()?;
    let domain = store
        .app_domain_for_verification(&actor, target, id)
        .await?;
    let domain = if let Some(challenge) = &domain.challenge {
        let _project_probe = config.project_probe(target.0)?;
        let matched = config
            .proof
            .matches(&challenge.name, &challenge.value)
            .await?;
        let verified = store
            .record_app_domain_verification(&actor, target, id, matched, &request_id)
            .await?;
        tracing::info!(%request_id, project = target.0.0, app = target.1.0, domain = id, matched, "domain ownership checked");
        verified
    } else {
        domain
    };
    Ok((
        [
            (header::CACHE_CONTROL, "no-store".to_owned()),
            (header::HeaderName::from_static("x-request-id"), request_id),
        ],
        Json(domain),
    ))
}

async fn remove(
    State((store, identity, _)): State<StateValues>,
    Path((project, app, id)): Path<(String, String, String)>,
    headers: HeaderMap,
) -> Result<impl IntoResponse> {
    let actor = identity.header(&headers, false).await?;
    let target = target(project, app)?;
    let id = domain_id(&id)?;
    let request_id = request_id()?;
    store
        .remove_app_domain(&actor, target, id, &request_id)
        .await?;
    tracing::info!(%request_id, project = target.0.0, app = target.1.0, domain = id, "domain removal accepted");
    Ok((
        StatusCode::NO_CONTENT,
        [
            (header::CACHE_CONTROL, "no-store".to_owned()),
            (header::HeaderName::from_static("x-request-id"), request_id),
        ],
    ))
}

#[cfg(test)]
mod tests {
    use crate::{
        application::domain_proof::contains_proof, storage::postgres::app_domains::DomainChallenge,
    };
    use hickory_resolver::proto::{
        op::Message,
        rr::{Name, RData, Record, RecordType, rdata::TXT},
    };
    use std::time::Duration;
    use tokio::net::UdpSocket;

    use super::*;

    #[tokio::test]
    async fn concurrent_probes_do_not_block_other_projects() {
        let resolver = AppDomains::new(false, "127.0.0.1:53".parse().unwrap()).unwrap();
        let first = resolver.project_probe(Project(1)).unwrap();
        assert!(resolver.project_probe(Project(1)).is_err());
        assert!(resolver.project_probe(Project(2)).is_ok());
        drop(first);
        assert!(resolver.project_probe(Project(1)).is_ok());
    }

    #[test]
    fn proof_matches_one_complete_txt_record_for_the_exact_owner() {
        let name = Name::from_ascii("_spitzli-verify.customer.test.").unwrap();
        let other = Name::from_ascii("_spitzli-verify.unrelated.test.").unwrap();
        let value = "spitzli-verification=verify-me";
        let record = |name, values| Record::from_rdata(name, 60, RData::TXT(TXT::new(values)));
        assert!(contains_proof(
            &[record(
                name.clone(),
                vec!["spitzli-verification=".into(), "verify-me".into()]
            )],
            &name,
            value,
        ));
        assert!(!contains_proof(
            &[
                record(other, vec![value.into()]),
                record(name.clone(), vec![format!("prefix:{value}")]),
                record(name.clone(), vec!["spitzli-verification=".into()]),
                record(name.clone(), vec!["verify-me".into()]),
            ],
            &name,
            value,
        ));
    }

    #[tokio::test]
    async fn resolver_checks_fresh_txt_on_the_configured_local_port() {
        let socket = UdpSocket::bind("127.0.0.1:0").await.unwrap();
        let resolver = AppDomains::new(false, socket.local_addr().unwrap()).unwrap();
        let challenge = DomainChallenge::test_fixture(
            "_spitzli-verify.customer.test",
            "spitzli-verification=right",
        );
        let responder = async {
            let mut buffer = [0; 512];
            for value in ["spitzli-verification=wrong", &challenge.value] {
                let (length, remote) = socket.recv_from(&mut buffer).await.unwrap();
                let request = Message::from_vec(&buffer[..length]).unwrap();
                let query = &request.queries[0];
                assert_eq!(
                    query.name(),
                    &Name::from_ascii("_spitzli-verify.customer.test.").unwrap()
                );
                assert_eq!(query.query_type(), RecordType::TXT);
                let owner = query.name().clone();
                let mut answer = request.into_response();
                answer.add_answer(Record::from_rdata(
                    owner,
                    60,
                    RData::TXT(TXT::new(vec![value.into()])),
                ));
                socket
                    .send_to(&answer.to_vec().unwrap(), remote)
                    .await
                    .unwrap();
            }
        };
        let probes = async {
            assert!(
                !resolver
                    .proof
                    .matches(&challenge.name, &challenge.value)
                    .await
                    .unwrap()
            );
            assert!(
                resolver
                    .proof
                    .matches(&challenge.name, &challenge.value)
                    .await
                    .unwrap()
            );
        };
        tokio::time::timeout(Duration::from_secs(5), async {
            tokio::join!(responder, probes);
        })
        .await
        .unwrap();
    }
}
