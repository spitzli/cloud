use std::{collections::HashMap, env, fs, time::Duration};

use opentelemetry::{
    KeyValue,
    propagation::TextMapPropagator as _,
    trace::{TraceContextExt as _, TracerProvider as _},
};
use opentelemetry_otlp::{WithExportConfig as _, WithHttpConfig as _};
use opentelemetry_sdk::{
    Resource,
    propagation::TraceContextPropagator,
    runtime,
    trace::{SdkTracerProvider, span_processor_with_async_runtime::BatchSpanProcessor},
};
use tracing::Span;
use tracing_opentelemetry::OpenTelemetrySpanExt as _;
use tracing_subscriber::{
    Layer as _, filter::Targets, layer::SubscriberExt as _, util::SubscriberInitExt as _,
};

pub fn initialize() -> anyhow::Result<Option<SdkTracerProvider>> {
    let log_targets = env::var("RUST_LOG")
        .ok()
        .and_then(|value| value.parse::<Targets>().ok())
        .unwrap_or_else(|| Targets::new().with_default(tracing::Level::INFO));
    let provider = env::var_os("CLOUD_OTLP_ENDPOINT")
        .map(|endpoint| exporter(&endpoint.to_string_lossy()))
        .transpose()?;
    let spans = provider.as_ref().map(|provider| {
        tracing_opentelemetry::layer()
            .with_tracer(provider.tracer("spitzli-core"))
            .with_filter(Targets::new().with_target("spitzli.telemetry", tracing::Level::INFO))
    });
    tracing_subscriber::registry()
        .with(
            tracing_subscriber::fmt::layer()
                .with_writer(std::io::stderr)
                .with_filter(log_targets),
        )
        .with(spans)
        .try_init()?;
    Ok(provider)
}

fn exporter(endpoint: &str) -> anyhow::Result<SdkTracerProvider> {
    let url = url::Url::parse(endpoint)?;
    anyhow::ensure!(
        url.scheme() == "https"
            && url.host_str().is_some()
            && url.username().is_empty()
            && url.password().is_none()
            && url.query().is_none()
            && url.fragment().is_none()
            && url.path() == "/v1/traces",
        "CLOUD_OTLP_ENDPOINT must be an HTTPS trace endpoint"
    );
    let ca = reqwest::Certificate::from_pem(&fs::read(env::var("CLOUD_OTLP_CA_FILE")?)?)?;
    let identity = reqwest::Identity::from_pem(&fs::read(env::var("CLOUD_OTLP_IDENTITY_FILE")?)?)?;
    let client = reqwest::Client::builder()
        .tls_certs_only([ca])
        .identity(identity)
        .redirect(reqwest::redirect::Policy::none())
        .no_proxy()
        .timeout(Duration::from_secs(5))
        .build()?;
    let exporter = opentelemetry_otlp::SpanExporter::builder()
        .with_http()
        .with_protocol(opentelemetry_otlp::Protocol::HttpBinary)
        .with_endpoint(url.as_str())
        .with_http_client(client)
        .build()?;
    Ok(SdkTracerProvider::builder()
        .with_span_processor(BatchSpanProcessor::builder(exporter, runtime::Tokio).build())
        .with_resource(
            Resource::builder_empty()
                .with_service_name("spitzli-core")
                .with_attribute(KeyValue::new(
                    "deployment.environment.name",
                    env::var("CLOUD_TELEMETRY_ENVIRONMENT").unwrap_or_else(|_| "local".into()),
                ))
                .build(),
        )
        .build())
}

pub(crate) fn traceparent(span: &Span) -> Option<String> {
    let context = span.context();
    let span = context.span();
    let context = span.span_context();
    context.is_valid().then(|| {
        format!(
            "00-{}-{}-{:02x}",
            context.trace_id(),
            context.span_id(),
            u8::from(context.is_sampled())
        )
    })
}

pub(crate) fn trace_id(span: &Span) -> Option<String> {
    let context = span.context();
    let span = context.span();
    let context = span.span_context();
    context.is_valid().then(|| context.trace_id().to_string())
}

pub(crate) fn link_parent(span: &Span, traceparent: Option<&str>) {
    if let Some(value) = traceparent.filter(|value| value.len() == 55) {
        let carrier = HashMap::from([("traceparent".to_owned(), value.to_owned())]);
        let parent = TraceContextPropagator::new().extract(&carrier);
        if parent.span().span_context().is_valid() {
            let _ = span.set_parent(parent);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_queued_child_keeps_the_trace_and_gets_a_new_span() {
        let provider = SdkTracerProvider::builder().build();
        let subscriber = tracing_subscriber::registry()
            .with(tracing_opentelemetry::layer().with_tracer(provider.tracer("test")));
        tracing::subscriber::with_default(subscriber, || {
            let parent = tracing::info_span!("enqueue");
            let persisted = traceparent(&parent).unwrap();
            let child = tracing::info_span!("claim");
            link_parent(&child, Some(&persisted));
            assert_eq!(trace_id(&child), trace_id(&parent));
            assert_ne!(traceparent(&child), Some(persisted));
        });
    }
}
