use std::{
    collections::BTreeMap,
    time::{SystemTime, UNIX_EPOCH},
};

use k8s_openapi::api::{core::v1::ConfigMap, networking::v1::Ingress};
use kube::{
    Api,
    api::{DeleteParams, PostParams, Preconditions},
};
use provider::Error;
use serde::Deserialize;
use serde_json::json;
use wire::private::{DomainRoute, DomainRouteObservation, DomainRouteState};

use super::{Kubernetes, Target, dns_label, unavailable};

const ASSIGNMENT: &str = "spitzli.cloud/domain-assignment";
const HOST: &str = "spitzli.cloud/domain-host";
const ENTRYPOINTS: &str = "traefik.ingress.kubernetes.io/router.entrypoints";
const INERT_CLASS: &str = "spitzli-unpublished";

#[derive(Clone, Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Settings {
    ingress_class: String,
    entrypoint: String,
    observer_namespace: String,
    tls_secrets: BTreeMap<String, String>,
}

impl Settings {
    pub(super) fn validate(&self, projects: &BTreeMap<String, String>) -> anyhow::Result<()> {
        anyhow::ensure!(
            dns_label(&self.ingress_class)
                && self.ingress_class != INERT_CLASS
                && dns_label(&self.entrypoint)
                && dns_label(&self.observer_namespace)
                && !projects.values().any(|ns| ns == &self.observer_namespace)
                && !self.tls_secrets.is_empty()
                && self
                    .tls_secrets
                    .iter()
                    .all(|(host, secret)| dns_host(host) && dns_label(secret)),
            "invalid domain routes settings"
        );
        Ok(())
    }

    fn tls_secret(&self, input: &DomainRoute) -> Option<&str> {
        self.tls_secrets
            .get(&input.hostname)
            .or_else(|| {
                if input.custom {
                    return None;
                }
                input
                    .hostname
                    .split_once('.')
                    .and_then(|(_, zone)| self.tls_secrets.get(zone))
            })
            .map(String::as_str)
    }
}

fn dns_host(host: &str) -> bool {
    host.len() <= 253 && host.contains('.') && host.split('.').all(dns_label)
}

fn valid(input: &DomainRoute) -> bool {
    wire::id::parse(&input.assignment).is_some()
        && input.request_id.len() == 32
        && input.request_id.bytes().all(|b| b.is_ascii_hexdigit())
        && input.expected_generation > 0
        && dns_host(&input.hostname)
        && (if input.custom {
            !["spitzli.cloud", "spitzli.space", "spitzli.site"]
                .iter()
                .any(|zone| {
                    input.hostname == *zone
                        || input
                            .hostname
                            .strip_suffix(zone)
                            .is_some_and(|label| label.ends_with('.'))
                })
        } else {
            input
                .hostname
                .split_once('.')
                .is_some_and(|(_, zone)| matches!(zone, "spitzli.space" | "spitzli.site"))
        })
}

fn status(state: DomainRouteState) -> DomainRouteObservation {
    DomainRouteObservation {
        state: state.into(),
    }
}

struct Binding<'a> {
    input: &'a DomainRoute,
    target: Target<'a>,
    settings: &'a Settings,
    name: String,
    labels: BTreeMap<String, String>,
    ingresses: Api<Ingress>,
    fences: Api<ConfigMap>,
    observations: Api<ConfigMap>,
}

impl Kubernetes {
    pub(super) async fn reconcile_route(
        &self,
        input: DomainRoute,
    ) -> Result<DomainRouteObservation, Error> {
        let settings = self
            .settings
            .domain_routes
            .as_ref()
            .ok_or(Error::Unavailable)?;
        if !valid(&input) {
            return Err(Error::Invalid);
        }
        tracing::debug!(request_id=%input.request_id, assignment=%input.assignment, withdraw=input.withdraw, "reconciling Kubernetes domain");
        let app = wire::id::parse(&input.resource).ok_or(Error::Invalid)?;
        let _mutation = self.mutations[(app % 64) as usize].lock().await;
        let target = self.target(&input.project, &input.resource).await?;
        let mut labels = target.labels.clone();
        labels.insert(ASSIGNMENT.into(), input.assignment.clone());
        let binding = Binding {
            input: &input,
            settings,
            name: format!("spitzli-route-{}", input.assignment),
            labels,
            ingresses: Api::namespaced(self.client.clone(), target.namespace),
            fences: Api::namespaced(self.client.clone(), target.namespace),
            observations: Api::namespaced(self.client.clone(), &settings.observer_namespace),
            target,
        };
        if input.withdraw {
            binding.withdraw().await
        } else {
            binding.publish().await
        }
    }
}

impl Binding<'_> {
    fn owned(&self, meta: &kube::api::ObjectMeta) -> bool {
        meta.labels.as_ref() == Some(&self.labels)
            && meta.annotations.as_ref().and_then(|items| items.get(HOST))
                == Some(&self.input.hostname)
            && meta.owner_references.as_ref().is_none_or(Vec::is_empty)
            && meta.finalizers.as_ref().is_none_or(Vec::is_empty)
    }

    async fn publish(&self) -> Result<DomainRouteObservation, Error> {
        let pending = status(DomainRouteState::Pending);
        let Some(secret) = self.settings.tls_secret(self.input) else {
            return Ok(status(DomainRouteState::TlsPending));
        };
        let generation = self
            .target
            .get()
            .await?
            .filter(|deployment| deployment.metadata.deletion_timestamp.is_none())
            .map(|deployment| super::generation(&deployment))
            .transpose()?;
        if generation != Some(self.input.expected_generation)
            || self.target.service().await?.is_none()
        {
            return Ok(pending);
        }
        // Fetch the ingress before checking the fence. Publishing only uses
        // this object's resourceVersion. A missing ingress is created inert.
        let current = self
            .ingresses
            .get_opt(&self.name)
            .await
            .map_err(unavailable)?;
        if self.fence().await?.is_some() {
            return Err(Error::Invalid);
        }
        let Some(current) = current else {
            self.ingresses
                .create(&PostParams::default(), &self.ingress(None, None)?)
                .await
                .map_err(unavailable)?;
            return Ok(pending);
        };
        if !self.owned(&current.metadata) || current.metadata.deletion_timestamp.is_some() {
            return Err(Error::Unavailable);
        }
        let uid = current.metadata.uid.as_deref().ok_or(Error::Unavailable)?;
        let version = current
            .metadata
            .resource_version
            .as_deref()
            .ok_or(Error::Unavailable)?;
        let mut desired = self.ingress(Some(secret), Some(version))?;
        if let (Some(annotations), Some(current_annotations)) = (
            &mut desired.metadata.annotations,
            &current.metadata.annotations,
        ) {
            for (key, value) in current_annotations {
                if key != HOST && !key.starts_with("traefik.ingress.kubernetes.io/") {
                    annotations.insert(key.clone(), value.clone());
                }
            }
        }
        if current.spec.as_ref() != desired.spec.as_ref()
            || current.metadata.annotations != desired.metadata.annotations
        {
            self.ingresses
                .replace(&self.name, &PostParams::default(), &desired)
                .await
                .map_err(unavailable)?;
            return Ok(pending);
        }
        if self.observed("active", uid, Some(version)).await? {
            Ok(status(DomainRouteState::Active))
        } else {
            Ok(pending)
        }
    }

    async fn withdraw(&self) -> Result<DomainRouteObservation, Error> {
        let pending = status(DomainRouteState::Pending);
        let fence = match self.fence().await? {
            Some(fence) => fence,
            None => {
                let new = ConfigMap {
                    metadata: kube::api::ObjectMeta {
                        name: Some(self.name.clone()),
                        labels: Some(self.labels.clone()),
                        annotations: Some(BTreeMap::from([(
                            HOST.into(),
                            self.input.hostname.clone(),
                        )])),
                        ..Default::default()
                    },
                    immutable: Some(true),
                    ..Default::default()
                };
                self.fences
                    .create(&PostParams::default(), &new)
                    .await
                    .map_err(unavailable)?
            }
        };
        if let Some(current) = self
            .ingresses
            .get_opt(&self.name)
            .await
            .map_err(unavailable)?
        {
            if !self.owned(&current.metadata) {
                return Err(Error::Unavailable);
            }
            if current.metadata.deletion_timestamp.is_none() {
                let uid = current.metadata.uid.ok_or(Error::Unavailable)?;
                let delete = DeleteParams {
                    preconditions: Some(Preconditions {
                        uid: Some(uid),
                        resource_version: None,
                    }),
                    ..Default::default()
                };
                self.ingresses
                    .delete(&self.name, &delete)
                    .await
                    .map_err(unavailable)?;
            }
            return Ok(pending);
        }
        let uid = fence.metadata.uid.as_deref().ok_or(Error::Unavailable)?;
        if self.observed("retired", uid, None).await? {
            Ok(status(DomainRouteState::Retired))
        } else {
            Ok(pending)
        }
    }

    async fn fence(&self) -> Result<Option<ConfigMap>, Error> {
        let fence = self.fences.get_opt(&self.name).await.map_err(unavailable)?;
        if fence.as_ref().is_some_and(|value| {
            !self.owned(&value.metadata)
                || value.immutable != Some(true)
                || value.metadata.deletion_timestamp.is_some()
        }) {
            return Err(Error::Unavailable);
        }
        Ok(fence)
    }

    async fn observed(&self, state: &str, uid: &str, version: Option<&str>) -> Result<bool, Error> {
        let receipt = self
            .observations
            .get_opt(&self.name)
            .await
            .map_err(unavailable)?;
        let data = receipt
            .filter(|receipt| receipt.metadata.deletion_timestamp.is_none())
            .and_then(|receipt| receipt.data);
        Ok(data.is_some_and(|data| {
            let field = |key| data.get(key).map(String::as_str);
            let fresh = || {
                let observed = field("observedAt").and_then(|value| value.parse::<u64>().ok());
                observed
                    .zip(SystemTime::now().duration_since(UNIX_EPOCH).ok())
                    .is_some_and(|(observed, now)| {
                        observed <= now.as_secs() && now.as_secs() - observed <= 90
                    })
            };
            field("state") == Some(state)
                && field("assignment") == Some(self.input.assignment.as_str())
                && field("hostname") == Some(self.input.hostname.as_str())
                && field("namespace") == Some(self.target.namespace)
                && field("uid") == Some(uid)
                && field("resourceVersion") == version
                && (state != "active" || fresh())
        }))
    }

    fn ingress(&self, secret: Option<&str>, version: Option<&str>) -> Result<Ingress, Error> {
        let mut annotations = BTreeMap::from([(HOST, self.input.hostname.as_str())]);
        let (class, host, tls) = if let Some(secret) = secret {
            annotations.insert(ENTRYPOINTS, &self.settings.entrypoint);
            (
                self.settings.ingress_class.as_str(),
                self.input.hostname.clone(),
                vec![json!({"hosts":[self.input.hostname], "secretName":secret})],
            )
        } else {
            (INERT_CLASS, format!("{}.invalid", self.name), Vec::new())
        };
        serde_json::from_value(json!({
            "apiVersion":"networking.k8s.io/v1","kind":"Ingress",
            "metadata":{
                "name":self.name, "labels":self.labels, "annotations":annotations,
                "resourceVersion":version,
            },
            "spec":{
                "ingressClassName":class, "tls":tls,
                "rules":[{"host":host,"http":{"paths":[{"path":"/","pathType":"Prefix",
                    "backend":{"service":{"name":self.target.name,"port":{"number":80}}}}]}}],
            },
        }))
        .map_err(|_| Error::Unavailable)
    }
}
