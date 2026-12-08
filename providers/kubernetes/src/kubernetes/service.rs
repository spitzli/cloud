use k8s_openapi::api::core::v1::Service;
use k8s_openapi::apimachinery::pkg::util::intstr::IntOrString;
use kube::api::{DeleteParams, Preconditions};

use super::*;

pub(super) const HTTP: &str = "spitzli.cloud/private-http";
pub(super) const HTTP_PORT: &str = "spitzli.cloud/http-port";
pub(super) const READINESS_PATH: &str = "spitzli.cloud/readiness-path";
pub(super) const PORT_NAME: &str = "http";
const SERVICE_PORT: i32 = 80;

impl Target<'_> {
    fn service_selector(&self) -> BTreeMap<String, String> {
        let mut labels = self.labels.clone();
        labels.insert(HTTP.into(), "true".into());
        labels
    }

    pub(super) async fn service(&self) -> Result<Option<Service>, Error> {
        let Some(service) = self
            .services
            .get_opt(&self.name)
            .await
            .map_err(unavailable)?
        else {
            return Ok(None);
        };
        let spec = service.spec.as_ref().ok_or(Error::Unavailable)?;
        let ports = spec.ports.as_deref().ok_or(Error::Unavailable)?;
        let owned = service.metadata.labels.as_ref() == Some(&self.labels);
        if !owned
            || service.metadata.deletion_timestamp.is_some()
            || service.metadata.uid.is_none()
            || service.metadata.resource_version.is_none()
            || service
                .metadata
                .finalizers
                .as_ref()
                .is_some_and(|finalizers| !finalizers.is_empty())
            || service
                .metadata
                .owner_references
                .as_ref()
                .is_some_and(|owners| !owners.is_empty())
            || spec.type_.as_deref() != Some("ClusterIP")
            || spec
                .cluster_ip
                .as_ref()
                .is_none_or(|ip| ip.is_empty() || ip == "None")
            || spec
                .external_ips
                .as_ref()
                .is_some_and(|ips| !ips.is_empty())
            || spec.external_name.is_some()
            || spec.publish_not_ready_addresses == Some(true)
            || spec.selector.as_ref() != Some(&self.service_selector())
            || !matches!(ports, [port] if port.port == SERVICE_PORT
                && port.protocol.as_deref() == Some("TCP") && port.node_port.is_none()
                && port.target_port.as_ref() == Some(&IntOrString::String(PORT_NAME.into())))
        {
            tracing::warn!(
                project = self.project,
                app = self.resource,
                "Kubernetes Service ownership or scope mismatch"
            );
            return Err(Error::Unavailable);
        }
        Ok(Some(service))
    }

    pub(super) async fn provision_service(&self) -> Result<Option<Service>, Error> {
        if self.service().await?.is_some() {
            return Ok(None);
        }
        let service = serde_json::from_value(json!({
            "apiVersion": "v1",
            "kind": "Service",
            "metadata": {"name": self.name, "namespace": self.namespace, "labels": self.labels},
            "spec": {
                "type": "ClusterIP",
                "selector": self.service_selector(),
                "ports": [{"name": PORT_NAME, "port": SERVICE_PORT, "targetPort": PORT_NAME, "protocol": "TCP"}]
            }
        })).map_err(|_| Error::Unavailable)?;
        let created = self
            .services
            .create(&PostParams::default(), &service)
            .await
            .map_err(unavailable)?;
        Ok(Some(created))
    }

    pub(super) async fn remove_service(&self, service: Service) -> Result<(), Error> {
        let uid = service.metadata.uid.ok_or(Error::Unavailable)?;
        let resource_version = service
            .metadata
            .resource_version
            .ok_or(Error::Unavailable)?;
        match self
            .services
            .delete(
                &self.name,
                &DeleteParams {
                    preconditions: Some(Preconditions {
                        uid: Some(uid),
                        resource_version: Some(resource_version),
                    }),
                    ..DeleteParams::default()
                },
            )
            .await
        {
            Ok(_) => Ok(()),
            Err(error) if status_code(&error) == Some(404) => Ok(()),
            Err(error) => Err(unavailable(error)),
        }
    }
}

pub(super) fn deployed_http(
    deployment: &Deployment,
) -> Result<Option<wire::private::AppHttp>, Error> {
    let template = &deployment.spec.as_ref().ok_or(Error::Unavailable)?.template;
    let labels = template
        .metadata
        .as_ref()
        .and_then(|metadata| metadata.labels.as_ref())
        .ok_or(Error::Unavailable)?;
    let container = template
        .spec
        .as_ref()
        .and_then(|spec| {
            spec.containers
                .iter()
                .find(|container| container.name == CONTAINER)
        })
        .ok_or(Error::Unavailable)?;
    let stored_port = annotation(deployment, HTTP_PORT);
    let stored_path = annotation(deployment, READINESS_PATH);
    let Some(enabled) = labels.get(HTTP) else {
        if stored_port.is_some()
            || stored_path.is_some()
            || container.readiness_probe.is_some()
            || container.ports.is_some()
        {
            return Err(Error::Unavailable);
        }
        return Ok(None);
    };
    let probe = container
        .readiness_probe
        .as_ref()
        .and_then(|probe| probe.http_get.as_ref())
        .ok_or(Error::Unavailable)?;
    let IntOrString::Int(port) = probe.port else {
        return Err(Error::Unavailable);
    };
    if enabled != "true"
        || probe.host.is_some()
        || probe
            .scheme
            .as_deref()
            .is_some_and(|scheme| scheme != "HTTP")
        || probe
            .http_headers
            .as_ref()
            .is_some_and(|headers| !headers.is_empty())
        || !matches!(container.ports.as_deref(), Some([expected]) if
            expected.name.as_deref() == Some(PORT_NAME) && expected.container_port == port
            && expected.host_port.is_none() && expected.host_ip.is_none())
    {
        return Err(Error::Unavailable);
    }
    let readiness_path = probe.path.clone().ok_or(Error::Unavailable)?;
    let port = u32::try_from(port).map_err(|_| Error::Unavailable)?;
    if stored_port.and_then(|value| value.parse::<u32>().ok()) != Some(port)
        || stored_path != Some(readiness_path.as_str())
        || !provider::validate_http(port, &readiness_path)
    {
        return Err(Error::Unavailable);
    }
    Ok(Some(wire::private::AppHttp {
        port,
        readiness_path,
    }))
}
