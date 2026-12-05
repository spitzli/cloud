use std::fmt;
use wire::cloud as w;

#[derive(Debug)]
pub struct Error {
    pub code: w::FailureCode,
    pub field: Option<&'static str>,
}

impl Error {
    pub fn invalid(field: &'static str) -> Self {
        Self {
            code: w::FailureCode::InvalidInput,
            field: Some(field),
        }
    }

    pub fn wire(&self) -> w::Failure {
        w::Failure {
            code: self.code.into(),
            field: self.field.map(str::to_owned),
        }
    }
}

impl fmt::Display for Error {
    fn fmt(&self, out: &mut fmt::Formatter<'_>) -> fmt::Result {
        out.write_str(self.code.as_str_name())
    }
}

impl std::error::Error for Error {}

impl From<w::FailureCode> for Error {
    fn from(code: w::FailureCode) -> Self {
        Self { code, field: None }
    }
}

impl From<tokio_postgres::Error> for Error {
    fn from(error: tokio_postgres::Error) -> Self {
        tracing::warn!(
            sqlstate = error.code().map(tokio_postgres::error::SqlState::code),
            "database request failed"
        );
        w::FailureCode::Unavailable.into()
    }
}

impl From<deadpool_postgres::PoolError> for Error {
    fn from(_: deadpool_postgres::PoolError) -> Self {
        w::FailureCode::Unavailable.into()
    }
}

pub type Result<T> = std::result::Result<T, Error>;

macro_rules! id {
    ($domain:ident, $wire:ident, $field:literal) => {
        #[derive(Debug, Clone, Copy, PartialEq, Eq)]
        pub struct $domain(pub(crate) i64);

        impl $domain {
            pub fn parse(raw: Option<w::$wire>) -> Result<Self> {
                raw.and_then(|id| wire::id::parse(&id.value))
                    .map(Self)
                    .ok_or_else(|| Error::invalid($field))
            }

            pub fn wire(&self) -> w::$wire {
                w::$wire {
                    value: self.0.to_string(),
                }
            }
        }
    };
}

id!(Project, ProjectId, "project");
id!(App, AppId, "app");
id!(Operation, OperationId, "operation");

#[derive(serde::Serialize)]
pub struct Spec {
    pub image: String,
    pub replicas: i32,
}

impl Spec {
    pub fn parse(image: String, replicas: u32) -> Result<Self> {
        if !provider::validate_image(&image) {
            return Err(Error::invalid("image"));
        }
        let replicas = i32::try_from(replicas)
            .ok()
            .filter(|value| (1..=10).contains(value))
            .ok_or_else(|| Error::invalid("replicas"))?;
        Ok(Self { image, replicas })
    }
}

#[derive(serde::Serialize)]
pub enum Change {
    Create { name: String, spec: Spec },
    Update { app: i64, expected: i64, spec: Spec },
    Delete { app: i64, expected: i64 },
}

impl Change {
    pub fn create(name: String, image: String, replicas: Option<u32>) -> Result<Self> {
        if !(1..=63).contains(&name.len())
            || !name
                .as_bytes()
                .first()
                .is_some_and(u8::is_ascii_alphanumeric)
            || !name
                .as_bytes()
                .last()
                .is_some_and(u8::is_ascii_alphanumeric)
            || !name
                .bytes()
                .all(|byte| matches!(byte, b'a'..=b'z' | b'0'..=b'9' | b'-'))
        {
            return Err(Error::invalid("name"));
        }
        Ok(Self::Create {
            name,
            spec: Spec::parse(image, replicas.unwrap_or(1))?,
        })
    }

    pub fn update(app: App, generation: u32, image: String, replicas: u32) -> Result<Self> {
        Ok(Self::Update {
            app: app.0,
            expected: expected(generation)?,
            spec: Spec::parse(image, replicas)?,
        })
    }

    pub fn delete(app: App, generation: u32) -> Result<Self> {
        Ok(Self::Delete {
            app: app.0,
            expected: expected(generation)?,
        })
    }

    pub fn action(&self) -> &'static str {
        match self {
            Self::Create { .. } => "apps.create",
            Self::Update { .. } => "apps.update",
            Self::Delete { .. } => "apps.delete",
        }
    }
}

fn expected(value: u32) -> Result<i64> {
    if value == 0 {
        return Err(Error::invalid("expectedGeneration"));
    }
    Ok(value.into())
}

pub struct Key<'a>(&'a str);

impl<'a> Key<'a> {
    pub fn parse(raw: Option<&'a str>) -> Result<Self> {
        raw.filter(|key| {
            (1..=128).contains(&key.len()) && key.bytes().all(|byte| byte.is_ascii_graphic())
        })
        .map(Self)
        .ok_or_else(|| Error::invalid("idempotencyKey"))
    }

    pub fn value(&self) -> &str {
        self.0
    }
}

pub fn receipt(app: i64, operation: i64) -> w::OperationReceipt {
    w::OperationReceipt {
        app: Some(App(app).wire()),
        operation: Some(Operation(operation).wire()),
    }
}

pub fn terminal(state: i32) -> bool {
    matches!(
        w::OperationState::try_from(state),
        Ok(w::OperationState::Succeeded
            | w::OperationState::Failed
            | w::OperationState::OutcomeUnknown)
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn checks_input_and_canonicalizes_the_create_default() {
        let image = format!("registry.example/app@sha256:{}", "a".repeat(64));
        let omitted = Change::create("demo".into(), image.clone(), None).unwrap();
        let explicit = Change::create("demo".into(), image.clone(), Some(1)).unwrap();
        assert_eq!(
            serde_json::to_vec(&omitted).unwrap(),
            serde_json::to_vec(&explicit).unwrap()
        );
        assert_eq!(
            Change::create("demo".into(), image, Some(0))
                .err()
                .unwrap()
                .field,
            Some("replicas")
        );
        assert!(
            Project::parse(Some(w::ProjectId {
                value: "invalid".into()
            }))
            .is_err()
        );
    }
}
