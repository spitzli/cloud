use std::{
    collections::{BTreeMap, BTreeSet},
    path::{Path, PathBuf},
    sync::Arc,
    time::Duration,
};

use k8s_openapi::api::{
    apps::v1::Deployment,
    core::v1::{ConfigMap, Pod, Service},
};
use kube::{
    Api, Client, Config,
    api::{ListParams, PostParams},
    config::{KubeConfigOptions, Kubeconfig},
};
use provider::{Call, Error, Provider};
use serde::Deserialize;
use serde_json::json;
use wire::private::{
    Allocation, AllocationState, Capabilities, ConfigStatus, FixtureConfig, Observation,
    ResourceRef,
};

mod logs;
mod routes;
mod service;

const PROJECT: &str = "spitzli.cloud/project";
const APP: &str = "spitzli.cloud/app";
const INSTANCE: &str = "spitzli.cloud/provider";
const GENERATION: &str = "spitzli.cloud/generation";
const OPERATION: &str = "spitzli.cloud/operation";
const DELETED: &str = "spitzli.cloud/deleted";
const CONTAINER: &str = "app";

#[derive(Clone, Deserialize)]
#[serde(deny_unknown_fields)]
struct Settings {
    instance: String,
    kubeconfig: PathBuf,
    context: String,
    image_repository: String,
    projects: BTreeMap<String, String>,
    domain_routes: Option<routes::Settings>,
}

#[derive(Clone)]
pub struct Kubernetes {
    client: Client,
    log_client: Client,
    log_lanes: Arc<tokio::sync::Semaphore>,
    mutations: Arc<[tokio::sync::Mutex<()>; 64]>,
    settings: Settings,
}

struct Target<'a> {
    project: &'a str,
    resource: &'a str,
    namespace: &'a str,
    name: String,
    labels: BTreeMap<String, String>,
    deployments: Api<Deployment>,
    pods: Api<Pod>,
    services: Api<Service>,
}

impl Kubernetes {
    pub async fn open(path: &Path) -> anyhow::Result<Self> {
        let settings: Settings = yaml_serde::from_slice(&std::fs::read(path)?)?;
        anyhow::ensure!(
            dns_label(&settings.instance)
                && !settings.context.is_empty()
                && provider::validate_image(&format!(
                    "{}@sha256:{}",
                    settings.image_repository,
                    "0".repeat(64)
                ))
                && !settings.projects.is_empty(),
            "invalid Kubernetes provider settings",
        );
        if let Some(routes) = &settings.domain_routes {
            routes.validate(&settings.projects)?;
        }
        let mut namespaces = BTreeSet::new();
        for (project, namespace) in &settings.projects {
            anyhow::ensure!(
                wire::id::parse(project).is_some()
                    && dns_label(namespace)
                    && namespace != "default"
                    && !namespace.starts_with("kube-")
                    && namespaces.insert(namespace),
                "project namespaces must be valid and distinct",
            );
        }
        let base = path.parent().unwrap_or_else(|| Path::new("."));
        let kubeconfig = Kubeconfig::read_from(base.join(&settings.kubeconfig))?;
        let mut config = Config::from_custom_kubeconfig(
            kubeconfig,
            &KubeConfigOptions {
                context: Some(settings.context.clone()),
                ..KubeConfigOptions::default()
            },
        )
        .await?;
        anyhow::ensure!(
            config.cluster_url.scheme_str() == Some("https") && !config.accept_invalid_certs,
            "Kubernetes API requires verified TLS"
        );
        config.connect_timeout = Some(Duration::from_secs(2));
        config.write_timeout = Some(Duration::from_secs(4));
        config.read_timeout = Some(Duration::from_secs(4));
        let client = Client::try_from(config.clone())?;
        // Idle log streams are bounded by the outer provider RPC deadline.
        config.read_timeout = None;
        Ok(Self {
            client,
            log_client: Client::try_from(config)?,
            log_lanes: Arc::new(tokio::sync::Semaphore::new(8)),
            mutations: Arc::new(std::array::from_fn(|_| tokio::sync::Mutex::new(()))),
            settings,
        })
    }

    async fn target<'a>(
        &'a self,
        project: &'a str,
        resource: &'a str,
    ) -> Result<Target<'a>, Error> {
        let namespace = self
            .settings
            .projects
            .get(project)
            .ok_or(Error::Unavailable)?;
        wire::id::parse(resource).ok_or(Error::Invalid)?;
        verify_project(&Api::namespaced(self.client.clone(), namespace), project).await?;
        Ok(Target {
            project,
            resource,
            namespace,
            name: format!("spitzli-{resource}"),
            labels: BTreeMap::from([
                (PROJECT.into(), project.into()),
                (APP.into(), resource.into()),
                (INSTANCE.into(), self.settings.instance.clone()),
            ]),
            deployments: Api::namespaced(self.client.clone(), namespace),
            pods: Api::namespaced(self.client.clone(), namespace),
            services: Api::namespaced(self.client.clone(), namespace),
        })
    }

    async fn apply(&self, input: Allocation, delete: bool) -> Result<Observation, Error> {
        if input.generation == 0
            || wire::id::parse(&input.operation).is_none()
            || !provider::validate_image(&input.image)
            || (!delete
                && input.image.split_once('@').map(|(repo, _)| repo)
                    != Some(&self.settings.image_repository))
            || !(1..=provider::MAX_REPLICAS).contains(&input.replicas)
            || input
                .http
                .as_ref()
                .is_some_and(|http| !provider::validate_http(http.port, &http.readiness_path))
        {
            return Err(Error::Invalid);
        }
        let id = wire::id::parse(&input.resource).ok_or(Error::Invalid)?;
        // One provider process owns the configured namespaces. Serialize Service and Deployment changes for each app.
        let _mutation = self.mutations[(id % 64) as usize].lock().await;
        let target = self.target(&input.project, &input.resource).await?;
        let current = target.get().await?;
        if let Some(deployment) = &current {
            let generation = generation(deployment)?;
            let existing_operation = operation(deployment)?;
            let deleted = is_deleted(deployment)?;
            if generation > input.generation {
                return target.observation(deployment, true).await;
            }
            if generation == input.generation {
                let spec = deployment.spec.as_ref().ok_or(Error::Unavailable)?;
                let matching_container = spec
                    .template
                    .spec
                    .as_ref()
                    .and_then(|pod| {
                        pod.containers
                            .iter()
                            .find(|container| container.name == CONTAINER)
                    })
                    .and_then(|container| container.image.as_deref())
                    == Some(&input.image);
                if existing_operation != input.operation
                    || deleted != delete
                    || !matching_container
                    || service::deployed_http(deployment)? != input.http
                    || spec.replicas != Some(desired_replicas(&input, delete)?)
                {
                    return Err(Error::Invalid);
                }
                if !delete && input.http.is_some() {
                    target.provision_service().await?;
                }
                return target.observation(deployment, true).await;
            }
            if !delete && input.http.is_none() && service::deployed_http(deployment)?.is_some() {
                return Err(Error::Invalid);
            }
            if deleted {
                return Err(Error::Invalid);
            }
        }

        let desired = target.deployment(&input, delete, current.as_ref())?;
        // The Service selects only HTTP-ready Pods, and its target is a stable named port.
        // Perform its side effect before recording the new Deployment generation.
        let created_service = if delete {
            if let Some(service) = target.service().await? {
                target.remove_service(service).await?;
            }
            None
        } else if input.http.is_some() {
            target.provision_service().await?
        } else {
            None
        };
        // resourceVersion on replace fences overlapping claims. A create conflict is reconciled by Observe.
        let saved = if current.is_some() {
            target
                .deployments
                .replace(&target.name, &PostParams::default(), &desired)
                .await
        } else {
            target
                .deployments
                .create(&PostParams::default(), &desired)
                .await
        };
        let saved = match saved {
            Ok(saved) => saved,
            Err(error) => {
                let code = status_code(&error);
                tracing::warn!(
                    project = target.project,
                    app = target.resource,
                    operation = input.operation,
                    generation = input.generation,
                    code,
                    "Kubernetes rejected or could not persist the Deployment"
                );
                if matches!(code, Some(400 | 422)) {
                    let previous_http = current
                        .as_ref()
                        .map(service::deployed_http)
                        .transpose()?
                        .flatten();
                    if let Some(service) = created_service {
                        target.remove_service(service).await?;
                    } else if !delete
                        && input.http.is_some()
                        && previous_http.is_none()
                        && let Some(service) = target.service().await?
                    {
                        target.remove_service(service).await?;
                    }
                    if delete && previous_http.is_some() {
                        target.provision_service().await?;
                    }
                    return Err(Error::Invalid);
                }
                return Err(Error::Unavailable);
            }
        };
        tracing::info!(
            project = target.project,
            app = target.resource,
            operation = input.operation,
            generation = input.generation,
            delete,
            "Kubernetes deployment intent persisted"
        );
        target.observation(&saved, true).await
    }
}

impl Target<'_> {
    async fn get(&self) -> Result<Option<Deployment>, Error> {
        let deployment = self
            .deployments
            .get_opt(&self.name)
            .await
            .map_err(unavailable)?;
        if let Some(object) = &deployment {
            let owned = object.metadata.labels.as_ref().is_some_and(|labels| {
                self.labels
                    .iter()
                    .all(|(key, value)| labels.get(key) == Some(value))
            });
            let selector = object
                .spec
                .as_ref()
                .and_then(|spec| spec.selector.match_labels.as_ref());
            if !owned
                || selector != Some(&self.labels)
                || object.metadata.deletion_timestamp.is_some()
                || object.metadata.resource_version.is_none()
                || object.metadata.uid.is_none()
                || object
                    .metadata
                    .owner_references
                    .as_ref()
                    .is_some_and(|owners| !owners.is_empty())
            {
                tracing::warn!(
                    project = self.project,
                    app = self.resource,
                    "Kubernetes Deployment ownership mismatch"
                );
                return Err(Error::Unavailable);
            }
        }
        Ok(deployment)
    }

    fn selector(&self) -> String {
        self.labels
            .iter()
            .map(|(key, value)| format!("{key}={value}"))
            .collect::<Vec<_>>()
            .join(",")
    }

    async fn observation(
        &self,
        deployment: &Deployment,
        verify_service: bool,
    ) -> Result<Observation, Error> {
        let deleted = is_deleted(deployment)?;
        let replicas = deployment
            .spec
            .as_ref()
            .and_then(|spec| spec.replicas)
            .ok_or(Error::Unavailable)?;
        if deleted != (replicas == 0) {
            return Err(Error::Unavailable);
        }
        let observed = deployment.status.as_ref().is_some_and(|status| {
            deployment.metadata.generation.is_some()
                && status.observed_generation == deployment.metadata.generation
        });
        let deadline_exceeded = observed
            && !deleted
            && deployment
                .status
                .as_ref()
                .and_then(|status| status.conditions.as_ref())
                .is_some_and(|conditions| {
                    conditions.iter().any(|condition| {
                        condition.type_ == "Progressing"
                            && condition.reason.as_deref() == Some("ProgressDeadlineExceeded")
                    })
                });

        if deadline_exceeded {
            tracing::warn!(
                project = self.project,
                app = self.resource,
                operation = operation(deployment)?,
                generation = generation(deployment)?,
                "Kubernetes rollout exceeded its progress deadline"
            );
        }
        let state = match (observed, deleted, &deployment.status) {
            _ if deadline_exceeded => AllocationState::Rejected,
            (true, true, _)
                if self
                    .pods
                    .list(&ListParams::default().labels(&self.selector()).limit(1))
                    .await
                    .map_err(unavailable)?
                    .items
                    .is_empty() =>
            {
                AllocationState::Deleted
            }
            (true, false, Some(status))
                if status.updated_replicas == Some(replicas)
                    && status.available_replicas == Some(replicas)
                    && status.replicas == Some(replicas) =>
            {
                AllocationState::Ready
            }
            _ => AllocationState::Progressing,
        };
        if verify_service && matches!(state, AllocationState::Ready | AllocationState::Deleted) {
            let has_http = service::deployed_http(deployment)?.is_some();
            if has_http && self.service().await?.is_some() == deleted {
                return Err(Error::Unavailable);
            }
        }
        Ok(Observation {
            state: state.into(),
            generation: generation(deployment)?,
            external_ref: Some(format!(
                "kubernetes:{}/{}@{}",
                self.namespace,
                self.name,
                deployment
                    .metadata
                    .uid
                    .as_deref()
                    .ok_or(Error::Unavailable)?
            )),
            operation: Some(operation(deployment)?.into()),
        })
    }

    fn deployment(
        &self,
        input: &Allocation,
        delete: bool,
        current: Option<&Deployment>,
    ) -> Result<Deployment, Error> {
        let mut template_labels = self.labels.clone();
        template_labels.insert(GENERATION.into(), input.generation.to_string());
        let mut desired: Deployment = serde_json::from_value(json!({
            "apiVersion": "apps/v1",
            "kind": "Deployment",
            "metadata": { "name": self.name, "namespace": self.namespace },
            "spec": {
                "replicas": desired_replicas(input, delete)?,
                "selector": {"matchLabels": self.labels},
                "strategy": {"type": "Recreate"},
                "revisionHistoryLimit": 0,
                "template": {
                    "metadata": {"labels": template_labels},
                    "spec": {
                        "automountServiceAccountToken": false,
                        "enableServiceLinks": false,
                        "securityContext": {
                            "runAsNonRoot": true, "runAsUser": 65532, "runAsGroup": 65532,
                            "seccompProfile": {"type": "RuntimeDefault"}
                        },
                        "containers": [{
                            "name": CONTAINER,
                            "image": input.image,
                            "imagePullPolicy": "IfNotPresent",
                            "securityContext": {
                                "allowPrivilegeEscalation": false,
                                "readOnlyRootFilesystem": true,
                                "capabilities": {"drop": ["ALL"]}
                            },
                            "resources": {
                                "requests": {"cpu":"50m","memory":"32Mi"},
                                "limits": {"cpu":"500m","memory":"256Mi"}
                            }
                        }]
                    }
                }
            }
        }))
        .map_err(|_| Error::Unavailable)?;
        if let Some(http) = &input.http {
            use k8s_openapi::api::core::v1::{ContainerPort, HTTPGetAction, Probe};
            use k8s_openapi::apimachinery::pkg::util::intstr::IntOrString;
            let template = &mut desired.spec.as_mut().ok_or(Error::Unavailable)?.template;
            template
                .metadata
                .get_or_insert_default()
                .labels
                .get_or_insert_default()
                .insert(service::HTTP.into(), "true".into());
            let container = &mut template.spec.as_mut().ok_or(Error::Unavailable)?.containers[0];
            let port = i32::try_from(http.port).map_err(|_| Error::Invalid)?;
            container.ports = Some(vec![ContainerPort {
                name: Some(service::PORT_NAME.into()),
                container_port: port,
                ..ContainerPort::default()
            }]);
            container.readiness_probe = Some(Probe {
                http_get: Some(HTTPGetAction {
                    path: Some(http.readiness_path.clone()),
                    port: IntOrString::Int(port),
                    ..HTTPGetAction::default()
                }),
                period_seconds: Some(2),
                timeout_seconds: Some(1),
                ..Probe::default()
            });
        }
        if let Some(current) = current {
            desired.metadata = current.metadata.clone();
        }
        desired
            .metadata
            .labels
            .get_or_insert_default()
            .extend(self.labels.clone());
        desired
            .metadata
            .annotations
            .get_or_insert_default()
            .extend([
                (GENERATION.into(), input.generation.to_string()),
                (OPERATION.into(), input.operation.clone()),
                (DELETED.into(), delete.to_string()),
            ]);
        if let Some(http) = &input.http {
            desired
                .metadata
                .annotations
                .get_or_insert_default()
                .extend([
                    (service::HTTP_PORT.into(), http.port.to_string()),
                    (service::READINESS_PATH.into(), http.readiness_path.clone()),
                ]);
        }
        // shortcut: retain a zero-replica Deployment as the generation fence until an external journal can take over.
        Ok(desired)
    }
}

impl Provider for Kubernetes {
    fn inspect(&self) -> Call<'_, Capabilities> {
        Box::pin(async {
            Ok(Capabilities {
                contract: provider::PROJECT_SCOPED_CONTRACT.into(),
                max_replicas: provider::MAX_REPLICAS,
                private_http: true,
                domain_routes: self.settings.domain_routes.is_some(),
            })
        })
    }

    fn validate(&self, config: FixtureConfig) -> Call<'_, ConfigStatus> {
        Box::pin(async move {
            Ok(ConfigStatus {
                valid: config.instance == self.settings.instance,
            })
        })
    }

    fn ensure(&self, input: Allocation) -> Call<'_, Observation> {
        Box::pin(self.apply(input, false))
    }

    fn observe(&self, input: ResourceRef) -> Call<'_, Observation> {
        Box::pin(async move {
            let target = self.target(&input.project, &input.resource).await?;
            match target.get().await? {
                Some(deployment) => {
                    let verify = generation(&deployment)? >= input.expected_generation.unwrap_or(0);
                    target.observation(&deployment, verify).await
                }
                None => Ok(Observation {
                    state: AllocationState::Absent.into(),
                    generation: 0,
                    external_ref: None,
                    operation: None,
                }),
            }
        })
    }

    fn delete(&self, input: Allocation) -> Call<'_, Observation> {
        Box::pin(self.apply(input, true))
    }

    fn logs(&self, input: wire::private::RuntimeLogRequest) -> Call<'_, provider::LogStream> {
        Box::pin(self.runtime_logs(input))
    }

    fn domain_route(
        &self,
        input: wire::private::DomainRoute,
    ) -> Call<'_, wire::private::DomainRouteObservation> {
        Box::pin(async move { self.reconcile_route(input).await })
    }
}

async fn verify_project(markers: &Api<ConfigMap>, project: &str) -> Result<(), Error> {
    let marker = markers.get("spitzli-project").await.map_err(|error| {
        tracing::warn!(
            project,
            code = status_code(&error),
            "Kubernetes project marker unavailable"
        );
        Error::Unavailable
    })?;
    if marker.immutable != Some(true)
        || marker
            .data
            .as_ref()
            .and_then(|data| data.get("project"))
            .map(String::as_str)
            != Some(project)
    {
        tracing::warn!(project, "Kubernetes project marker mismatch");
        return Err(Error::Unavailable);
    }
    Ok(())
}

fn dns_label(value: &str) -> bool {
    (1..=63).contains(&value.len())
        && value
            .bytes()
            .all(|byte| matches!(byte, b'a'..=b'z' | b'0'..=b'9' | b'-'))
        && !value.starts_with('-')
        && !value.ends_with('-')
}

fn annotation<'a>(deployment: &'a Deployment, key: &str) -> Option<&'a str> {
    deployment
        .metadata
        .annotations
        .as_ref()?
        .get(key)
        .map(String::as_str)
}

fn generation(deployment: &Deployment) -> Result<u32, Error> {
    annotation(deployment, GENERATION)
        .and_then(|value| value.parse::<u32>().ok())
        .filter(|value| *value > 0)
        .ok_or(Error::Unavailable)
}

fn operation(deployment: &Deployment) -> Result<&str, Error> {
    annotation(deployment, OPERATION)
        .filter(|value| wire::id::parse(value).is_some())
        .ok_or(Error::Unavailable)
}

fn is_deleted(deployment: &Deployment) -> Result<bool, Error> {
    annotation(deployment, DELETED)
        .and_then(|value| value.parse().ok())
        .ok_or(Error::Unavailable)
}

fn desired_replicas(input: &Allocation, delete: bool) -> Result<i32, Error> {
    if delete {
        Ok(0)
    } else {
        i32::try_from(input.replicas).map_err(|_| Error::Invalid)
    }
}

fn unavailable(error: kube::Error) -> Error {
    // Kubernetes error messages can include workload input.
    tracing::debug!(
        code = status_code(&error),
        "Kubernetes API request unavailable"
    );
    Error::Unavailable
}

fn status_code(error: &kube::Error) -> Option<u16> {
    match error {
        kube::Error::Api(status) => Some(status.code),
        _ => None,
    }
}
