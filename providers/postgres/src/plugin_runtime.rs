//! Runtime on an installation's provisioned private PostgreSQL schema.
//! The caller authorizes every action against the pinned project before entry.
use super::plugin_database::{admin_url, read_secret};
use anyhow::ensure;
use deadpool_postgres::Pool;
use hmac::{Hmac, Mac};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::{
    collections::BTreeMap,
    path::Path,
    sync::LazyLock,
    time::{SystemTime, UNIX_EPOCH},
};
use tokio_postgres::Transaction;

#[derive(Clone)]
pub struct Runtime {
    pool: Pool,
    installation: String,
}

#[derive(Debug, PartialEq, Eq)]
pub enum Error {
    Invalid,
    Forbidden,
    Missing,
    Conflict,
    Quota,
    Unavailable,
}
impl Error {
    pub fn status_code(&self) -> u16 {
        match self {
            Self::Invalid => 422,
            Self::Forbidden => 403,
            Self::Missing => 404,
            Self::Conflict => 409,
            Self::Quota => 429,
            Self::Unavailable => 503,
        }
    }
}
impl std::fmt::Display for Error {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "plugin runtime error {}", self.status_code())
    }
}
impl std::error::Error for Error {}
impl From<tokio_postgres::Error> for Error {
    fn from(e: tokio_postgres::Error) -> Self {
        tracing::warn!(
            sqlstate = e.code().map(|c| c.code()),
            "plugin runtime database operation failed"
        );
        Self::Unavailable
    }
}
type Result<T> = std::result::Result<T, Error>;
const BODY_LIMIT: usize = 65_536;
const KEY: &str = "^[a-zA-Z0-9._-]{1,128}$";
pub fn is_write(action: &str) -> bool {
    matches!(
        action,
        "data.put"
            | "data.archive"
            | "jobs.enqueue"
            | "jobs.cancel"
            | "jobs.retry"
            | "jobs.schedule"
            | "jobs.unschedule"
            | "jobs.tick"
    )
}
pub fn schemas() -> BTreeMap<String, Value> {
    let id = json!({"type":"string","pattern":KEY});
    let job = json!({"type":"string","pattern":"^[a-zA-Z0-9.:_-]{1,128}$"});
    let after = json!({"type":"string","maxLength":128,"pattern":"^[^\\x00]+$"});
    let kind = json!({"type":"string","pattern":"^[a-z][a-z0-9._-]{0,62}$"});
    let revision = json!({"type":"integer","minimum":0,"maximum":9007199254740991u64});
    let epoch = json!({"type":"integer","minimum":0,"maximum":253402300799u64});
    let payload = json!({"type":"object"});
    [
        ("data.get",json!({"key":id})),
        ("data.put",json!({"key":id,"value":payload,"expected_revision":revision})),
        ("data.archive",json!({"key":id,"expected_revision":revision})),
        ("data.list",json!({"after":after})),("data.export",json!({"after":after})),
        ("jobs.enqueue",json!({"id":id,"kind":kind,"payload":payload,"due_at":epoch})),
        ("jobs.status",json!({"id":job})),("jobs.list",json!({"after":after})),
        ("jobs.dead_letters",json!({"after":after})),
        ("jobs.cancel",json!({"id":job})),("jobs.retry",json!({"id":job})),
        ("jobs.schedule",json!({"id":id,"kind":kind,"payload":payload,"first_at":epoch,"cron":{"type":"string","minLength":1,"maxLength":128},
            "interval_seconds":{"type":"integer","anyOf":[{"const":0},{"minimum":60,"maximum":31536000}]}, "expected_revision":revision})),
        ("jobs.unschedule",json!({"id":id,"expected_revision":revision})),
        ("jobs.schedules",json!({"after":after})),
        ("jobs.tick",json!({})),("runtime.diagnostics",json!({})),
    ].into_iter().map(|(name,mut properties)|{
        if is_write(name){properties["operation_id"]=job.clone()}
        let fields=properties.as_object().unwrap().keys().filter(|k|!matches!(k.as_str(),"after"|"due_at"|"cron")).collect::<Vec<_>>();
        (name.into(),json!({"type":"object","properties":properties,"required":fields,"additionalProperties":false}))
    }).collect()
}
static VALIDATORS: LazyLock<BTreeMap<String, jsonschema::Validator>> = LazyLock::new(|| {
    schemas()
        .into_iter()
        .map(|(name, schema)| {
            (
                name,
                jsonschema::validator_for(&schema).expect("static runtime schema"),
            )
        })
        .collect()
});

fn check(project: i64, request: &str) -> Result<()> {
    if project <= 0 || !(1..=128).contains(&request.len()) || request.chars().any(char::is_control)
    {
        return Err(Error::Invalid);
    }
    Ok(())
}
fn bytes(value: &Value) -> Result<Vec<u8>> {
    let mut value = value.clone();
    value.sort_all_objects();
    let encoded = serde_json::to_vec(&value).map_err(|_| Error::Invalid)?;
    if encoded.len() > BODY_LIMIT {
        return Err(Error::Invalid);
    }
    Ok(encoded)
}
async fn begin(tx: &Transaction<'_>, project: i64) -> Result<()> {
    // Serialize CAS, receipts and project quotas without blocking a neighbor.
    tx.batch_execute("SET LOCAL synchronous_commit=on; SET LOCAL lock_timeout='3s'; SET LOCAL statement_timeout='5s'").await?;
    tx.query_one(
        "SELECT pg_advisory_xact_lock(hashtextextended(current_user,$1))",
        &[&project],
    )
    .await?;
    Ok(())
}
impl Runtime {
    pub async fn open(installation: &str, runtime_dsn_file: &Path) -> anyhow::Result<Self> {
        let secret = read_secret(runtime_dsn_file)?;
        let url = admin_url(&secret)?;
        let pool = super::open_pool(url.as_str())?;
        let db = pool
            .get()
            .await
            .map_err(|_| anyhow::anyhow!("could not open private plugin runtime"))?;
        let admitted: bool = db
            .query_one(
                "SELECT installation=$1 AND runtime_role=session_user AND current_user=session_user
             AND NOT has_table_privilege('spitzli_runtime_identity','UPDATE')
             AND NOT has_schema_privilege('spitzli_plugin_admin','USAGE')
             AND NOT 'public'::name=ANY(current_schemas(false))
             FROM spitzli_runtime_identity WHERE singleton",
                &[&installation],
            )
            .await?
            .try_get(0)?;
        ensure!(admitted, "wrong runtime installation or role");
        Ok(Self {
            pool,
            installation: installation.into(),
        })
    }

    /// Only call after authorizing this exact installation, project and method.
    pub async fn dispatch(
        &self,
        project: i64,
        request_id: &str,
        action: &str,
        input: Value,
    ) -> Result<Value> {
        check(project, request_id)?;
        let validator = VALIDATORS.get(action).ok_or(Error::Missing)?;
        let encoded = bytes(&input)?;
        // JSON Schema also classifies 1.0 as an integer. Avoid falling back to
        // revision zero or immediate delivery for a non-integer wire value.
        for key in [
            "expected_revision",
            "due_at",
            "first_at",
            "interval_seconds",
        ] {
            if input.get(key).is_some_and(|v| v.as_i64().is_none()) {
                return Err(Error::Invalid);
            }
        }
        if !validator.is_valid(&input) {
            return Err(Error::Invalid);
        }
        let mut db = self.pool.get().await.map_err(|_| Error::Unavailable)?;
        let tx = db.transaction().await?;
        let reply = if is_write(action) {
            begin(&tx, project).await?;
            let operation = input["operation_id"].as_str().ok_or(Error::Invalid)?;
            let digest = Sha256::digest(encoded).to_vec();
            if let Some(prior) = tx
                .query_opt(
                    "SELECT action=$3 AND digest=$4,result FROM spitzli_runtime_receipts
                    WHERE project=$1 AND operation_id=$2",
                    &[&project, &operation, &action, &digest],
                )
                .await?
            {
                if !prior.get::<_, bool>(0) {
                    return Err(Error::Conflict);
                }
                return prior.try_get(1).map_err(Error::from);
            }
            let result = mutate(&tx, project, request_id, action, &input).await?;
            tx.execute("INSERT INTO spitzli_runtime_receipts(project,operation_id,action,request_id,digest,result)
                     VALUES ($1,$2,$3,$4,$5,$6)",&[&project,&operation,&action,&request_id,&digest,&result]).await?;
            result
        } else {
            inspect(&tx, project, action, &input).await?
        };
        tx.commit().await?;
        tracing::info!(
            installation = self.installation,
            project,
            request_id,
            action,
            "plugin runtime operation committed"
        );
        Ok(reply)
    }

    /// Called by the host after rechecking the installation's scheduling grant.
    /// No public credential is minted or cached by this routine.
    pub async fn tick(&self, project: i64) -> Result<Value> {
        check(project, "scheduler")?;
        let mut db = self.pool.get().await.map_err(|_| Error::Unavailable)?;
        let tx = db.transaction().await?;
        begin(&tx, project).await?;
        let result = materialize(&tx, project).await?;
        tx.commit().await?;
        Ok(result)
    }

    /// Private ingress for endpoints explicitly mapped by the host. Sign the
    /// timestamp, installation, project, endpoint and raw body with LF separators.
    pub async fn accept_webhook(
        &self,
        project: i64,
        request_id: &str,
        endpoint: &str,
        secret: &[u8],
        signature: &str,
        body: &[u8],
    ) -> Result<Value> {
        check(project, request_id)?;
        if body.len() > BODY_LIMIT
            || !(1..=63).contains(&endpoint.len())
            || !endpoint
                .bytes()
                .all(|c| c.is_ascii_alphanumeric() || matches!(c, b'-' | b'_' | b'.'))
        {
            return Err(Error::Invalid);
        }
        let now = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map_err(|_| Error::Unavailable)?
            .as_secs();
        if signature.len() > 96 || !(32..=4096).contains(&secret.len()) {
            return Err(Error::Forbidden);
        }
        let (timestamp, hex) = signature
            .strip_prefix("t=")
            .and_then(|v| v.split_once(",v1="))
            .ok_or(Error::Forbidden)?;
        let t = timestamp.parse::<u64>().map_err(|_| Error::Forbidden)?;
        if now.abs_diff(t) > 300 || t.to_string() != timestamp || hex.len() != 64 {
            return Err(Error::Forbidden);
        }
        let mut mac = Hmac::<Sha256>::new_from_slice(secret).map_err(|_| Error::Forbidden)?;
        mac.update(
            format!(
                "{timestamp}\n{}\n{project}\n{endpoint}\n",
                self.installation
            )
            .as_bytes(),
        );
        mac.update(body);
        mac.verify_slice(&hex::decode(hex).map_err(|_| Error::Forbidden)?)
            .map_err(|_| Error::Forbidden)?;
        #[derive(serde::Deserialize)]
        #[serde(deny_unknown_fields)]
        struct Webhook {
            id: String,
            payload: serde_json::Map<String, Value>,
        }
        let hook: Webhook = serde_json::from_slice(body).map_err(|_| Error::Invalid)?;
        if !(1..=128).contains(&hook.id.len()) || hook.id.chars().any(char::is_control) {
            return Err(Error::Invalid);
        }
        let digest = Sha256::digest(body).to_vec();
        let id = format!(
            "hook:{}",
            hex::encode(Sha256::digest(format!("{endpoint}\n{}", hook.id)))
        );
        let mut db = self.pool.get().await.map_err(|_| Error::Unavailable)?;
        let tx = db.transaction().await?;
        begin(&tx, project).await?;
        if let Some(row) = tx
            .query_opt(
                "SELECT digest=$4 FROM spitzli_runtime_webhooks
                WHERE project=$1 AND endpoint=$2 AND event_id=$3",
                &[&project, &endpoint, &hook.id, &digest],
            )
            .await?
        {
            if !row.get::<_, bool>(0) {
                return Err(Error::Conflict);
            }
            return Ok(json!({"id":id,"duplicate":true}));
        }
        let payload = bytes(&Value::Object(hook.payload))?;
        enqueue(
            &tx,
            project,
            NewJob {
                id: &id,
                kind: &format!("webhook.{endpoint}"),
                request: request_id,
                payload: &payload,
                due: None,
                original: None,
            },
        )
        .await?;
        tx.execute(
            "INSERT INTO spitzli_runtime_webhooks(project,endpoint,event_id,digest,job_id)
                  VALUES ($1,$2,$3,$4,$5)",
            &[&project, &endpoint, &hook.id, &digest, &id],
        )
        .await?;
        tx.commit().await?;
        tracing::info!(
            installation = self.installation,
            project,
            request_id,
            endpoint,
            job_id = id,
            "plugin webhook accepted"
        );
        Ok(json!({"id":id,"duplicate":false}))
    }
}

async fn inspect(tx: &Transaction<'_>, project: i64, action: &str, input: &Value) -> Result<Value> {
    let cursor = input["after"].as_str().unwrap_or("");
    let rows=match action{
        "data.get"=>{
            let key=input["key"].as_str().ok_or(Error::Invalid)?;
            return tx.query_opt("SELECT jsonb_build_object('key',key,'revision',revision,'value',document,
              'archived',document IS NULL) FROM spitzli_runtime_records WHERE project=$1 AND key=$2",
              &[&project,&key]).await?.ok_or(Error::Missing)?.try_get(0).map_err(Error::from)
        }
        "data.list"|"data.export"=>tx.query("SELECT key,jsonb_build_object('key',key,'revision',revision,'archived',document IS NULL)
                 || CASE WHEN $3 THEN jsonb_build_object('value',document) ELSE '{}'::jsonb END
             FROM spitzli_runtime_records WHERE project=$1 AND key>$2 ORDER BY key LIMIT 33",
             &[&project,&cursor,&(action=="data.export")]).await?,
        "jobs.schedules"=>tx.query("SELECT id,jsonb_build_object('id',id,'kind',kind,'revision',revision,
                'next_run',next_run,'interval_seconds',interval_seconds,'cron',cron,'active',next_run IS NOT NULL)
             FROM spitzli_runtime_schedules WHERE project=$1 AND id>$2 ORDER BY id LIMIT 33",&[&project,&cursor]).await?,
        "jobs.status"|"jobs.list"|"jobs.dead_letters"=>{
            let id=input["id"].as_str();
            let rows=tx.query("SELECT job_id,jsonb_build_object(
                    'id',job_id,'kind',kind,'request_id',request_id,'attempt',attempt,
                    'original_id',coalesce(original_id,job_id),'retried_as',retried_as,
                    'retryable',dead_payload IS NOT NULL AND retried_as IS NULL AND failed_at>now()-interval '7 days',
                    'due_at',extract(epoch FROM due_at)::bigint,
                    'state',CASE WHEN cancelled THEN 'cancelled' WHEN leased AND due_at>now() THEN 'leased' ELSE state END)
                FROM spitzli_plugin_jobs WHERE project=$1 AND job_id COLLATE \"C\">$2
                 AND ($3::text IS NULL OR job_id=$3)
                 AND (NOT $4 OR state='failed' AND NOT cancelled AND retried_as IS NULL)
                 ORDER BY job_id COLLATE \"C\" LIMIT 33",
                 &[&project,&cursor,&id,&(action=="jobs.dead_letters")]).await?;
            if id.is_some(){return rows.first().ok_or(Error::Missing)?.try_get(1).map_err(Error::from)}
            rows
        },
        "runtime.diagnostics"=>return tx.query_one("SELECT jsonb_build_object(
                'pending',count(*) FILTER(WHERE state='pending' AND NOT (leased AND due_at>now())),
                'leased',count(*) FILTER(WHERE leased AND due_at>now()),
                'failed',count(*) FILTER(WHERE state='failed' AND NOT cancelled AND retried_as IS NULL),
                'cancelled',count(*) FILTER(WHERE cancelled),
                'completed',count(*) FILTER(WHERE state='completed'),
                'schedules',(SELECT count(*) FROM spitzli_runtime_schedules WHERE project=$1 AND next_run IS NOT NULL),
                'records',(SELECT count(*) FROM spitzli_runtime_records WHERE project=$1 AND document IS NOT NULL),
                'webhooks',(SELECT count(*) FROM spitzli_runtime_webhooks WHERE project=$1))
            FROM spitzli_plugin_jobs WHERE project=$1",&[&project]).await?.try_get(0).map_err(Error::from),
        _=>return Err(Error::Missing)
    };
    let mut total = 0;
    let mut items = Vec::new();
    let mut next = None;
    for row in rows {
        let value: Value = row.try_get(1)?;
        total += value.to_string().len();
        if items.len() == 32 || total > 120 * 1024 {
            next = items
                .last()
                .and_then(|v: &Value| v.get("key").or_else(|| v.get("id")))
                .cloned();
            break;
        }
        items.push(value);
    }
    Ok(json!({"items":items,"next":next}))
}

struct NewJob<'a> {
    id: &'a str,
    kind: &'a str,
    payload: &'a [u8],
    request: &'a str,
    due: Option<i64>,
    original: Option<&'a str>,
}
async fn enqueue(tx: &Transaction<'_>, project: i64, job: NewJob<'_>) -> Result<()> {
    let limit: bool = tx
        .query_one(
            "SELECT count(*)<10000 AND coalesce(sum(octet_length(payload)),0)+$2<=67108864
            FROM spitzli_plugin_jobs WHERE project=$1 AND state='pending'",
            &[&project, &(job.payload.len() as i64)],
        )
        .await?
        .try_get(0)?;
    if !limit {
        return Err(Error::Quota);
    }
    // Same durable table and wire bytes as provider::jobs::enqueue, within the
    // transaction that owns our receipt, schedule, dead letter or webhook.
    let inserted=tx.execute("INSERT INTO spitzli_plugin_jobs(project,job_id,kind,request_id,payload,digest,due_at,original_id)
                 VALUES ($1,$2,$3,$4,$5,sha256($5),coalesce(to_timestamp($6::bigint),clock_timestamp()),$7)
                 ON CONFLICT DO NOTHING",&[&project,&job.id,&job.kind,&job.request,&job.payload,&job.due,&job.original]).await?;
    if inserted == 0 {
        return Err(Error::Conflict);
    }
    Ok(())
}
async fn mutate(
    tx: &Transaction<'_>,
    project: i64,
    request: &str,
    action: &str,
    input: &Value,
) -> Result<Value> {
    let id = input["id"].as_str().unwrap_or("");
    let revision = input["expected_revision"].as_i64().unwrap_or(0);
    let kind = input["kind"].as_str().unwrap_or("");
    match action {
        "data.put" | "data.archive" => {
            let key = input["key"].as_str().ok_or(Error::Invalid)?;
            let document = input.get("value");
            let changed = if revision == 0 && document.is_some() {
                tx.execute("INSERT INTO spitzli_runtime_records(project,key,revision,document) VALUES ($1,$2,1,$3)
                    ON CONFLICT DO NOTHING",&[&project,&key,&document]).await?
            } else {
                tx.execute("UPDATE spitzli_runtime_records SET revision=revision+1,document=$3::jsonb,written_at=clock_timestamp()
                    WHERE project=$1 AND key=$2 AND revision=$4 AND (document IS NOT NULL OR $3::jsonb IS NOT NULL)",
                    &[&project,&key,&document,&revision]).await?
            };
            if changed == 0 {
                return Err(Error::Conflict);
            }
            if !tx.query_one("SELECT count(*)<=10000 AND coalesce(sum(octet_length(document::text)),0)<=33554432
                            FROM spitzli_runtime_records WHERE project=$1",&[&project]).await?.try_get::<_,bool>(0)?{
                return Err(Error::Quota)
            }
            Ok(json!({"key":key,"revision":revision+1,"archived":document.is_none()}))
        }
        "jobs.enqueue" => {
            if kind.starts_with("webhook.") {
                return Err(Error::Invalid);
            }
            let payload = bytes(&input["payload"])?;
            enqueue(
                tx,
                project,
                NewJob {
                    id,
                    kind,
                    payload: &payload,
                    request,
                    due: input["due_at"].as_i64(),
                    original: None,
                },
            )
            .await?;
            Ok(json!({"id":id}))
        }
        "jobs.cancel" => {
            let n=tx.execute("UPDATE spitzli_plugin_jobs SET cancelled=true,state='failed',payload=NULL,leased=false
                      WHERE project=$1 AND job_id=$2 AND state='pending' AND (NOT leased OR due_at<=clock_timestamp())",
                      &[&project,&id]).await?;
            if n == 0 {
                return Err(Error::Conflict);
            }
            Ok(json!({"id":id,"cancelled":true}))
        }
        "jobs.retry" => {
            let row=tx.query_opt("SELECT kind,dead_payload,coalesce(original_id,job_id) FROM spitzli_plugin_jobs
                  WHERE project=$1 AND job_id=$2 AND state='failed' AND NOT cancelled AND retried_as IS NULL
                    AND dead_payload IS NOT NULL AND failed_at>clock_timestamp()-interval '7 days' FOR UPDATE",
                  &[&project,&id]).await?.ok_or(Error::Conflict)?;
            let new_id = format!("retry:{}", hex::encode(Sha256::digest(id.as_bytes())));
            let original: &str = row.try_get(2)?;
            enqueue(
                tx,
                project,
                NewJob {
                    id: &new_id,
                    kind: row.try_get(0)?,
                    payload: row.try_get(1)?,
                    request,
                    due: None,
                    original: Some(original),
                },
            )
            .await?;
            tx.execute("UPDATE spitzli_plugin_jobs SET retried_as=$3,dead_payload=NULL WHERE project=$1 AND job_id=$2",
                     &[&project,&id,&new_id]).await?;
            Ok(json!({"id":new_id,"original_id":original}))
        }
        "jobs.schedule" => {
            if kind.starts_with("webhook.") {
                return Err(Error::Invalid);
            }
            let payload = bytes(&input["payload"])?;
            let first = input["first_at"].as_i64().ok_or(Error::Invalid)?;
            let interval = input["interval_seconds"].as_i64().ok_or(Error::Invalid)? as i32;
            let cron = input["cron"].as_str();
            let first = match cron {
                Some(pattern) if interval == 0 => cron_next(pattern, first, true)?,
                Some(_) => return Err(Error::Invalid),
                None => first,
            };
            let changed = if revision == 0 {
                tx.execute("INSERT INTO spitzli_runtime_schedules(project,id,kind,payload,next_run,interval_seconds,request_id,revision,cron)
                   VALUES($1,$2,$3,$4,$5,$6,$7,1,$8) ON CONFLICT DO NOTHING",&[&project,&id,&kind,&payload,&first,&interval,&request,&cron]).await?
            } else {
                tx.execute("UPDATE spitzli_runtime_schedules SET kind=$3,payload=$4,next_run=$5,interval_seconds=$6,request_id=$7,cron=$9,revision=revision+1
                    WHERE project=$1 AND id=$2 AND revision=$8",&[&project,&id,&kind,&payload,&first,&interval,&request,&revision,&cron]).await?
            };
            if changed == 0 {
                return Err(Error::Conflict);
            }
            if tx
                .query_one(
                    "SELECT count(*) FROM spitzli_runtime_schedules WHERE project=$1",
                    &[&project],
                )
                .await?
                .try_get::<_, i64>(0)?
                > 1024
            {
                return Err(Error::Quota);
            }
            Ok(json!({"id":id,"revision":revision+1}))
        }
        "jobs.unschedule" => {
            if tx.execute("UPDATE spitzli_runtime_schedules SET next_run=NULL,payload=NULL,revision=revision+1
              WHERE project=$1 AND id=$2 AND revision=$3 AND next_run IS NOT NULL",&[&project,&id,&revision]).await?==0{return Err(Error::Conflict)}
            Ok(json!({"id":id,"revision":revision+1}))
        }
        "jobs.tick" => materialize(tx, project).await,
        _ => Err(Error::Missing),
    }
}
/// Standard five-field UTC cron. Seconds and local time zones are excluded.
fn cron_next(pattern: &str, at: i64, inclusive: bool) -> Result<i64> {
    if pattern.len() > 128 || !pattern.is_ascii() || pattern.split_ascii_whitespace().count() != 5 {
        return Err(Error::Invalid);
    }
    let expression = pattern
        .parse::<croner::Cron>()
        .map_err(|_| Error::Invalid)?;
    let start = chrono::DateTime::from_timestamp(at, 0).ok_or(Error::Invalid)?;
    expression
        .find_next_occurrence(&start, inclusive)
        .map(|d| d.timestamp())
        .map_err(|_| Error::Invalid)
}

async fn materialize(tx: &Transaction<'_>, project: i64) -> Result<Value> {
    let purged=tx.execute("UPDATE spitzli_plugin_jobs SET dead_payload=NULL WHERE project=$1 AND job_id IN (
         SELECT job_id FROM spitzli_plugin_jobs WHERE project=$1 AND dead_payload IS NOT NULL
         AND failed_at<=clock_timestamp()-interval '7 days' ORDER BY failed_at LIMIT 32 FOR UPDATE SKIP LOCKED)",&[&project]).await?;
    let now = tx
        .query_one(
            "SELECT floor(extract(epoch from clock_timestamp()))::bigint",
            &[],
        )
        .await?
        .try_get::<_, i64>(0)?;
    let rows=tx.query("SELECT id,kind,payload,next_run,interval_seconds,request_id,revision,cron FROM spitzli_runtime_schedules
          WHERE project=$1 AND next_run<=$2 ORDER BY next_run,id LIMIT 32 FOR UPDATE SKIP LOCKED",&[&project,&now]).await?;
    let mut created = Vec::new();
    for row in rows {
        let id: &str = row.try_get(0)?;
        let due: i64 = row.try_get(3)?;
        let interval = i64::from(row.try_get::<_, i32>(4)?);
        let revision: i64 = row.try_get(6)?;
        let job = format!(
            "scheduled:{}",
            hex::encode(Sha256::digest(format!("{id}:{revision}:{due}")))
        );
        let result = enqueue(
            tx,
            project,
            NewJob {
                id: &job,
                kind: row.try_get(1)?,
                payload: row.try_get(2)?,
                request: row.try_get(5)?,
                due: None,
                original: None,
            },
        )
        .await;
        if result == Err(Error::Quota) {
            break;
        }
        result?;
        // Coalesce missed periods after downtime, preserving the original cadence.
        let next = match row.try_get::<_, Option<&str>>(7)? {
            Some(cron) => cron_next(cron, now, false).ok(),
            None => (interval > 0).then(|| due + ((now - due) / interval + 1) * interval),
        };
        tx.execute("UPDATE spitzli_runtime_schedules SET next_run=$3,payload=CASE WHEN $3::bigint IS NULL THEN NULL ELSE payload END
                    WHERE project=$1 AND id=$2",&[&project,&id,&next]).await?;
        created.push(job);
    }
    Ok(json!({"created":created,"expired_payloads":purged}))
}

#[cfg(test)]
mod tests;
