use std::{sync::Arc, time::Duration};

use serde::{Serialize, de::DeserializeOwned};
use serde_json::Value;
use wire::{Method, cloud as w};

use crate::{
    domain::{self, App, Change, Error, Key, Operation, Project, Result},
    identity::Actor,
    storage::ControlStore,
};

#[derive(Clone)]
pub struct Api(Arc<dyn ControlStore>);

impl Api {
    pub fn new(store: Arc<dyn ControlStore>) -> Self {
        Self(store)
    }

    pub async fn discover(&self, actor: &Actor, action: &str) -> Result<bool> {
        self.0.discover(actor, action).await
    }

    pub async fn create(
        &self,
        actor: &Actor,
        key: Option<&str>,
        input: w::CreateAppRequest,
    ) -> Result<w::OperationReceipt> {
        self.0
            .accept(
                actor,
                Project::parse(input.project)?,
                Key::parse(key)?,
                Change::create(input.name, input.image, input.replicas)?,
            )
            .await
    }

    pub async fn update(
        &self,
        actor: &Actor,
        key: Option<&str>,
        input: w::UpdateAppRequest,
    ) -> Result<w::OperationReceipt> {
        self.0
            .accept(
                actor,
                Project::parse(input.project)?,
                Key::parse(key)?,
                Change::update(
                    App::parse(input.app)?,
                    input.expected_generation,
                    input.image,
                    input.replicas,
                )?,
            )
            .await
    }

    pub async fn delete(
        &self,
        actor: &Actor,
        key: Option<&str>,
        input: w::DeleteAppRequest,
    ) -> Result<w::OperationReceipt> {
        self.0
            .accept(
                actor,
                Project::parse(input.project)?,
                Key::parse(key)?,
                Change::delete(App::parse(input.app)?, input.expected_generation)?,
            )
            .await
    }

    pub async fn get(&self, actor: &Actor, input: w::GetAppRequest) -> Result<w::App> {
        self.0
            .app(
                actor,
                Project::parse(input.project)?,
                App::parse(input.app)?,
            )
            .await
    }

    pub async fn operation(
        &self,
        actor: &Actor,
        input: w::GetOperationRequest,
    ) -> Result<w::Operation> {
        self.0
            .operation(
                actor,
                Project::parse(input.project)?,
                Operation::parse(input.operation)?,
            )
            .await
    }

    pub async fn events(&self, actor: &Actor, input: w::ListEventsRequest) -> Result<w::EventPage> {
        self.0
            .events(
                actor,
                Project::parse(input.project)?,
                Operation::parse(input.operation)?,
                input.after,
            )
            .await
    }

    pub fn watch(
        &self,
        actor: Actor,
        mut input: w::ListEventsRequest,
    ) -> impl futures_util::Stream<Item = Result<w::OperationEvent>> + Send + 'static {
        let api = self.clone();
        async_stream::try_stream! {
            loop {
                let page = api.events(&actor, input.clone()).await?;
                for event in page.events { yield event; }
                if page.terminal { break; }
                input.after = page.cursor;
                tokio::time::sleep(Duration::from_millis(200)).await;
            }
        }
    }

    pub async fn json(
        &self,
        actor: &Actor,
        method: Method,
        key: Option<&str>,
        payload: Value,
    ) -> Result<Value> {
        match method {
            Method::CreateApp => encode(self.create(actor, key, decode(payload)?).await?),
            Method::GetApp => encode(self.get(actor, decode(payload)?).await?),
            Method::UpdateApp => encode(self.update(actor, key, decode(payload)?).await?),
            Method::DeleteApp => encode(self.delete(actor, key, decode(payload)?).await?),
            Method::GetOperation => encode(self.operation(actor, decode(payload)?).await?),
            Method::ListEvents => encode(self.events(actor, decode(payload)?).await?),
        }
    }
}

pub fn decode<T: DeserializeOwned>(input: Value) -> Result<T> {
    serde_json::from_value(input).map_err(|_| Error::invalid("input"))
}

pub fn encode(input: impl Serialize) -> Result<Value> {
    serde_json::to_value(input).map_err(|_| domain::Error::from(w::FailureCode::Unavailable))
}
