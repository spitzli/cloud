use deadpool_postgres::Pool;
#[cfg(test)]
use spitzli_storage::app_builds::BuildQueue as _;
use tokio_postgres::GenericClient;

struct Migration {
    version: i32,
    name: &'static str,
    sql: &'static str,
}

const MIGRATIONS: &[Migration] = &[
    Migration {
        version: 3,
        name: "snowflake",
        sql: include_str!("../migrations/0003_snowflake.sql"),
    },
    Migration {
        version: 4,
        name: "provider_reconciliation",
        sql: include_str!("../migrations/0004_provider_reconciliation.sql"),
    },
    Migration {
        version: 5,
        name: "identity_link_audit",
        sql: include_str!("../migrations/0005_identity_link_audit.sql"),
    },
    Migration {
        version: 6,
        name: "tenant_rls",
        sql: include_str!("../migrations/0006_tenant_rls.sql"),
    },
    Migration {
        version: 7,
        name: "read_extensions",
        sql: include_str!("../migrations/0007_read_extensions.sql"),
    },
    Migration {
        version: 8,
        name: "extension_discovery",
        sql: include_str!("../migrations/0008_extension_discovery.sql"),
    },
    Migration {
        version: 9,
        name: "extension_lifecycle",
        sql: include_str!("../migrations/0009_extension_lifecycle.sql"),
    },
    Migration {
        version: 10,
        name: "extension_revision_retirement",
        sql: include_str!("../migrations/0010_extension_revision_retirement.sql"),
    },
    Migration {
        version: 11,
        name: "workload_logs",
        sql: include_str!("../migrations/0011_workload_logs.sql"),
    },
    Migration {
        version: 12,
        name: "private_app_http",
        sql: include_str!("../migrations/0012_private_app_http.sql"),
    },
    Migration {
        version: 13,
        name: "app_builds",
        sql: include_str!("../migrations/0013_app_builds.sql"),
    },
    Migration {
        version: 14,
        name: "build_webhooks_and_logs",
        sql: include_str!("../migrations/0014_build_webhooks_and_logs.sql"),
    },
    Migration {
        version: 15,
        name: "forge_webhook_integrations",
        sql: include_str!("../migrations/0015_forge_webhook_integrations.sql"),
    },
    Migration {
        version: 16,
        name: "github_build_reports",
        sql: include_str!("../migrations/0016_github_build_reports.sql"),
    },
    Migration {
        version: 17,
        name: "github_console_connections",
        sql: include_str!("../migrations/0017_github_console_connections.sql"),
    },
    Migration {
        version: 18,
        name: "personal_workspaces",
        sql: include_str!("../migrations/0018_personal_workspaces.sql"),
    },
    Migration {
        version: 19,
        name: "mcp_delegations",
        sql: include_str!("../migrations/0019_mcp_delegations.sql"),
    },
    Migration {
        version: 20,
        name: "project_display",
        sql: include_str!("../migrations/0020_project_display.sql"),
    },
    Migration {
        version: 21,
        name: "workspace_memberships",
        sql: include_str!("../migrations/0021_workspace_memberships.sql"),
    },
    Migration {
        version: 22,
        name: "workspace_roles",
        sql: include_str!("../migrations/0022_workspace_roles.sql"),
    },
    Migration {
        version: 23,
        name: "workspace_owners",
        sql: include_str!("../migrations/0023_workspace_owners.sql"),
    },
    Migration {
        version: 24,
        name: "socket_admission",
        sql: include_str!("../migrations/0024_socket_admission.sql"),
    },
    Migration {
        version: 25,
        name: "reconciliation_audit",
        sql: include_str!("../migrations/0025_reconciliation_audit.sql"),
    },
    Migration {
        version: 26,
        name: "app_domains",
        sql: include_str!("../migrations/0026_app_domains.sql"),
    },
    Migration {
        version: 27,
        name: "workload_identity",
        sql: include_str!("../migrations/0027_workload_identity.sql"),
    },
    Migration {
        version: 28,
        name: "file_areas",
        sql: include_str!("../migrations/0028_file_areas.sql"),
    },
    Migration {
        version: 29,
        name: "queue_metrics",
        sql: include_str!("../migrations/0029_queue_metrics.sql"),
    },
    Migration {
        version: 30,
        name: "workload_exchange",
        sql: include_str!("../migrations/0030_workload_exchange.sql"),
    },
    Migration {
        version: 31,
        name: "deploy_permission",
        sql: include_str!("../migrations/0031_deploy_permission.sql"),
    },
    Migration {
        version: 32,
        name: "domain_routing",
        sql: include_str!("../migrations/0032_domain_routing.sql"),
    },
    Migration {
        version: 33,
        name: "installation_config",
        sql: include_str!("../migrations/0033_installation_config.sql"),
    },
    Migration {
        version: 34,
        name: "extension_configuration",
        sql: include_str!("../migrations/0034_extension_configuration.sql"),
    },
    Migration {
        version: 35,
        name: "staff_configuration_actor",
        sql: include_str!("../migrations/0035_staff_configuration_actor.sql"),
    },
    Migration {
        version: 36,
        name: "account_organizations",
        sql: include_str!("../migrations/0036_account_organizations.sql"),
    },
    Migration {
        version: 37,
        name: "project_iam",
        sql: include_str!("../migrations/0037_project_iam.sql"),
    },
    Migration {
        version: 38,
        name: "resource_transfers",
        sql: include_str!("../migrations/0038_resource_transfers.sql"),
    },
    Migration {
        version: 39,
        name: "identity_settings_audit",
        sql: include_str!("../migrations/0039_identity_settings_audit.sql"),
    },
    Migration {
        version: 40,
        name: "identity_organization_links",
        sql: include_str!("../migrations/0040_identity_organization_links.sql"),
    },
    Migration {
        version: 41,
        name: "plugin_event_outbox",
        sql: include_str!("../migrations/0041_plugin_event_outbox.sql"),
    },
    Migration {
        version: 42,
        name: "plugin_queue_messages",
        sql: include_str!("../migrations/0042_plugin_queue_messages.sql"),
    },
    Migration {
        version: 43,
        name: "plugin_event_deliveries",
        sql: include_str!("../migrations/0043_plugin_event_deliveries.sql"),
    },
    Migration {
        version: 44,
        name: "deploy_trace_context",
        sql: include_str!("../migrations/0044_deploy_trace_context.sql"),
    },
    Migration {
        version: 45,
        name: "file_objects",
        sql: include_str!("../migrations/0045_file_objects.sql"),
    },
    Migration {
        version: 46,
        name: "identity_organization_scope",
        sql: include_str!("../migrations/0046_identity_organization_scope.sql"),
    },
    Migration {
        version: 47,
        name: "organization_onboarding",
        sql: include_str!("../migrations/0047_organization_onboarding.sql"),
    },
    Migration {
        version: 48,
        name: "iam_catalog",
        sql: concat!(
            "SELECT pg_catalog.set_config('cloud.iam_catalog_seed', $catalog$",
            include_str!("../../../crates/iam/catalog/v1.json"),
            "$catalog$, true);\n",
            include_str!("../migrations/0048_iam_catalog.sql"),
        ),
    },
    Migration {
        version: 49,
        name: "iam_policies",
        sql: include_str!("../migrations/0049_iam_policies.sql"),
    },
    Migration {
        version: 50,
        name: "iam_discovery",
        sql: include_str!("../migrations/0050_iam_discovery.sql"),
    },
    Migration {
        version: 51,
        name: "iam_groups",
        sql: include_str!("../migrations/0051_iam_groups.sql"),
    },
    Migration {
        version: 52,
        name: "iam_tags",
        sql: include_str!("../migrations/0052_iam_tags.sql"),
    },
    Migration {
        version: 53,
        name: "iam_custom_roles",
        sql: include_str!("../migrations/0053_iam_custom_roles.sql"),
    },
    Migration {
        version: 54,
        name: "service_account_impersonation",
        sql: include_str!("../migrations/0054_service_account_impersonation.sql"),
    },
    Migration {
        version: 55,
        name: "project_policy_delegation",
        sql: include_str!("../migrations/0055_project_policy_delegation.sql"),
    },
    Migration {
        version: 56,
        name: "additional_iam_denies",
        sql: include_str!("../migrations/0056_additional_iam_denies.sql"),
    },
    Migration {
        version: 57,
        name: "plugin_iam_permissions",
        sql: include_str!("../migrations/0057_plugin_iam_permissions.sql"),
    },
    Migration {
        version: 58,
        name: "mail_delivery",
        sql: include_str!("../migrations/0058_mail_delivery.sql"),
    },
    Migration {
        version: 59,
        name: "operator_organization_archive",
        sql: include_str!("../migrations/0059_operator_organization_archive.sql"),
    },
    Migration {
        version: 60,
        name: "saas_provisioning",
        sql: include_str!("../migrations/0060_saas_provisioning.sql"),
    },
    Migration {
        version: 61,
        name: "saas_plans",
        sql: include_str!("../migrations/0061_saas_plans.sql"),
    },
    Migration {
        version: 62,
        name: "offerings_instances",
        sql: include_str!("../migrations/0062_offerings_instances.sql"),
    },
    Migration {
        version: 63,
        name: "instance_jobs_worker",
        sql: include_str!("../migrations/0063_instance_jobs_worker.sql"),
    },
    Migration {
        version: 64,
        name: "instance_job_artifact",
        sql: include_str!("../migrations/0064_instance_job_artifact.sql"),
    },
    Migration {
        version: 65,
        name: "instance_views",
        sql: include_str!("../migrations/0065_instance_views.sql"),
    },
    Migration {
        version: 66,
        name: "instance_viewer",
        sql: include_str!("../migrations/0066_instance_viewer.sql"),
    },
    Migration {
        version: 67,
        name: "customer_invitations",
        sql: include_str!("../migrations/0067_customer_invitations.sql"),
    },
    Migration {
        version: 68,
        name: "instance_viewer_clock",
        sql: include_str!("../migrations/0068_instance_viewer_clock.sql"),
    },
    Migration {
        version: 69,
        name: "instance_delete_grace",
        sql: include_str!("../migrations/0069_instance_delete_grace.sql"),
    },
    Migration {
        version: 70,
        name: "instance_slug_prefixes_and_resume",
        sql: include_str!("../migrations/0070_instance_slug_prefixes_and_resume.sql"),
    },
    Migration {
        version: 71,
        name: "offering_field_labels",
        sql: include_str!("../migrations/0071_offering_field_labels.sql"),
    },
    Migration {
        version: 72,
        name: "instance_offering_name",
        sql: include_str!("../migrations/0072_instance_offering_name.sql"),
    },
    Migration {
        version: 73,
        name: "edit_offering",
        sql: include_str!("../migrations/0073_edit_offering.sql"),
    },
    Migration {
        version: 74,
        name: "billing_policy",
        sql: include_str!("../migrations/0074_billing_policy.sql"),
    },
    Migration {
        version: 75,
        name: "plugin_control",
        sql: include_str!("../migrations/0075_plugin_control.sql"),
    },
    Migration {
        version: 76,
        name: "operator_iam",
        sql: include_str!("../migrations/0076_operator_iam.sql"),
    },
    Migration {
        version: 77,
        name: "workspace_identity",
        sql: include_str!("../migrations/0077_workspace_identity.sql"),
    },
    Migration {
        version: 78,
        name: "organization_offboarding",
        sql: include_str!("../migrations/0078_organization_offboarding.sql"),
    },
    Migration {
        version: 79,
        name: "queue_observability",
        sql: include_str!("../migrations/0079_queue_observability.sql"),
    },
    Migration {
        version: 80,
        name: "id_reservations",
        sql: include_str!("../migrations/0080_id_reservations.sql"),
    },
    Migration {
        version: 81,
        name: "provisioning_ownership",
        sql: include_str!("../migrations/0081_provisioning_ownership.sql"),
    },
    Migration {
        version: 82,
        name: "maylily_windows",
        sql: include_str!("../migrations/0082_maylily_windows.sql"),
    },
    Migration {
        version: 83,
        name: "queue_time",
        sql: include_str!("../migrations/0083_queue_time.sql"),
    },
    Migration {
        version: 84,
        name: "workspace_parent",
        sql: include_str!("../migrations/0084_workspace_parent.sql"),
    },
];

impl Migration {
    async fn checksum(&self, db: &impl GenericClient) -> anyhow::Result<String> {
        Ok(db
            .query_one(
                "SELECT encode(sha256(convert_to($1,'UTF8')),'hex')",
                &[&self.sql],
            )
            .await?
            .try_get(0)?)
    }

    fn check(&self, row: &tokio_postgres::Row, checksum: &str) -> anyhow::Result<()> {
        let version: i32 = row.try_get("version")?;
        let name: &str = row.try_get("name")?;
        let recorded: &str = row.try_get("checksum")?;
        anyhow::ensure!(
            version == self.version,
            "unexpected Cloud migration {version}; expected {}",
            self.version
        );
        anyhow::ensure!(
            name == self.name && recorded == checksum,
            "Cloud migration {version} has changed since it was applied"
        );
        Ok(())
    }
}

pub(super) async fn verify(db: &impl GenericClient) -> anyhow::Result<()> {
    let rows = db
        .query(
            "SELECT version,name,checksum FROM cloud_schema ORDER BY version",
            &[],
        )
        .await?;
    anyhow::ensure!(
        rows.len() == MIGRATIONS.len(),
        "Cloud schema version does not match this binary; check the migration ledger"
    );
    for (migration, row) in MIGRATIONS.iter().zip(&rows) {
        migration.check(row, &migration.checksum(db).await?)?;
    }
    Ok(())
}

pub(super) async fn run(pool: &Pool) -> anyhow::Result<()> {
    run_plan(pool, MIGRATIONS).await
}

async fn run_plan(pool: &Pool, plan: &[Migration]) -> anyhow::Result<()> {
    use anyhow::Context as _;

    let mut connection = pool.get().await?;
    let tx = connection.transaction().await?;
    tx.batch_execute(
        "SELECT pg_advisory_xact_lock(3940505263);
         SET LOCAL statement_timeout = 0;
         DO $$ BEGIN
             IF to_regnamespace('spitzli_plugin_admin') IS NOT NULL THEN
                 RAISE EXCEPTION 'Core migrations require a database separate from plugins';
             END IF;
         END $$;
         CREATE TABLE IF NOT EXISTS cloud_schema (
            version integer PRIMARY KEY,
            name text NOT NULL,
            checksum text NOT NULL,
            applied_at timestamptz
         );",
    )
    .await?;

    let metadata_columns: i64 = tx
        .query_one(
            "SELECT count(*) FROM pg_attribute WHERE attrelid='cloud_schema'::regclass
         AND attname IN ('name','checksum','applied_at') AND NOT attisdropped",
            &[],
        )
        .await?
        .try_get(0)?;
    let legacy = match metadata_columns {
        0 => true,
        3 => false,
        _ => anyhow::bail!("incomplete Cloud migration ledger"),
    };
    if legacy {
        tx.batch_execute(
            "ALTER TABLE cloud_schema ADD COLUMN name text,
             ADD COLUMN checksum text, ADD COLUMN applied_at timestamptz;",
        )
        .await?;
    }

    let applied = tx
        .query(
            "SELECT version,name,checksum FROM cloud_schema ORDER BY version",
            &[],
        )
        .await?;
    anyhow::ensure!(
        applied.len() <= plan.len(),
        "Cloud database is newer than this binary"
    );
    for (index, migration) in plan.iter().enumerate() {
        let checksum = migration.checksum(&*tx).await?;
        if let Some(row) = applied.get(index) {
            let version: i32 = row.try_get("version")?;
            anyhow::ensure!(
                version == migration.version,
                "unexpected Cloud migration {version}; expected {}",
                migration.version
            );
            if legacy {
                anyhow::ensure!(
                    version <= 4,
                    "Cloud migration {version} is missing its ledger metadata"
                );
                tx.execute(
                    "UPDATE cloud_schema SET name=$2,checksum=$3 WHERE version=$1",
                    &[&version, &migration.name, &checksum],
                )
                .await?;
            } else {
                migration.check(row, &checksum)?;
            }
        } else {
            tx.batch_execute(migration.sql).await.with_context(|| {
                format!(
                    "apply Cloud migration {} ({})",
                    migration.version, migration.name
                )
            })?;
            tx.execute(
                "INSERT INTO cloud_schema (version,name,checksum,applied_at) VALUES ($1,$2,$3,clock_timestamp())",
                &[&migration.version, &migration.name, &checksum],
            ).await?;
        }
    }

    if legacy {
        tx.batch_execute(
            "ALTER TABLE cloud_schema ALTER COLUMN name SET NOT NULL,
             ALTER COLUMN checksum SET NOT NULL;",
        )
        .await?;
    }
    tx.commit().await?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    #[ignore = "requires the disposable PostgreSQL sandbox"]
    async fn upgrades_populated_offerings_from_0070_to_0071() -> anyhow::Result<()> {
        let pool = open_pool(&std::env::var("CLOUD_OFFERING_MIGRATIONS_DSN")?)?;
        let through = |version| &MIGRATIONS[..MIGRATIONS.partition_point(|m| m.version <= version)];
        run_plan(&pool, through(70)).await?;
        let db = pool.get().await?;
        db.batch_execute(
            r#"INSERT INTO organizations (id) VALUES (10);
               INSERT INTO cloud_organizations (id,slug,name) VALUES (11,'team','Team');
               INSERT INTO workspace_ownership (workspace,name,organization) VALUES (10,'Team',11);
               INSERT INTO projects (id,organization,quota) VALUES (12,10,1);
               INSERT INTO saas_plan_versions (pin,specification,artifact)
                 SELECT repeat('a',64),jsonb_build_object('sha256',encode(sha256(data),'hex')),data
                 FROM (VALUES ('fixture'::bytea)) AS artifact(data);
               INSERT INTO offerings (id,slug,name,visibility,request_id)
                 VALUES (13,'portal','Portal','catalog',md5('create'));
               INSERT INTO offering_revisions (offering,revision,schema_version,spec,plan,request_id)
                 SELECT 13,1,1,jsonb_build_object(
                   'schema',1,'deploy',jsonb_build_object('engine','compose','plan',pin),
                   'target','{"runner":"demo","vm_profile":"small","address_domain":"apps.example.test"}'::jsonb,
                   'fields','[{"id":"region","type":"text","edit":["org_admin"],"target":"env.REGION"}]'::jsonb,
                   'generated','[{"id":"password","kind":"password(18)","deliver":"plain -> env.PASSWORD"}]'::jsonb
                 ),pin,md5('revision') FROM saas_plan_versions;
               INSERT INTO instances (id,organization,project,offering,revision,slug,state,address)
                 VALUES (14,11,12,13,1,'demo','ready','demo.apps.example.test');
               INSERT INTO instance_values (instance,field,value,revision) VALUES (14,'region','"eu"',1);"#,
        ).await?;

        let snapshot = "SELECT jsonb_build_array(r.spec,customer_offering_spec(r.spec),i,v)::text
            FROM instances i JOIN offering_revisions r ON (r.offering,r.revision)=(i.offering,i.revision)
            JOIN instance_values v ON v.instance=i.id WHERE i.id=14";
        let before: String = db.query_one(snapshot, &[]).await?.try_get(0)?;
        run_plan(&pool, through(71)).await?;
        assert_eq!(
            db.query_one(snapshot, &[]).await?.try_get::<_, String>(0)?,
            before
        );
        let projection = db
            .query_one(
                r#"SELECT customer_offering_spec(
                   jsonb_set(jsonb_set(spec,'{fields,0,label}','"Region"'),
                     '{generated,0,label}','"Start password"')),
                 (SELECT max(version) FROM cloud_schema),
                 instance_slug_reserved_prefix('spitzli-demo')
               FROM offering_revisions WHERE offering=13 AND revision=1"#,
                &[],
            )
            .await?;
        let visible: serde_json::Value = projection.try_get(0)?;
        assert_eq!(visible["fields"][0]["label"], "Region");
        assert_eq!(visible["generated"][0]["label"], "Start password");
        assert!(visible["fields"][0].get("target").is_none());
        assert!(visible["generated"][0].get("deliver").is_none());
        assert_eq!(projection.try_get::<_, i32>(1)?, 71);
        assert!(projection.try_get::<_, bool>(2)?);
        // A pre-0073 receipt with an unrelated lower-ID instance. Only the
        // initial job sharing the organization creation request owns setup.
        run_plan(&pool, through(72)).await?;
        db.batch_execute(
            r#"INSERT INTO principals(id,kind) VALUES (17,'user');
               INSERT INTO organization_onboardings VALUES
                   (17,'upgrade-receipt-01',sha256('input'::bytea),11,10,12);
               INSERT INTO organization_audit(organization,actor,action,request_id)
                   VALUES (11,17,'organization.created',md5('onboard'));
               INSERT INTO offerings(id,slug,name,visibility,saas_mode,request_id)
                   VALUES (18,'original','Original','catalog',true,md5('original'));
               INSERT INTO offering_revisions(offering,revision,schema_version,spec,plan,request_id)
                   SELECT 18,1,1,spec,plan,md5('initial') FROM offering_revisions WHERE offering=13;
               INSERT INTO instances(id,organization,project,offering,revision,slug,state,address)
                   VALUES (19,11,12,18,1,'extra','ready','extra.apps.example.test'),
                          (20,11,12,18,1,'team','provisioning','team.apps.example.test');
               INSERT INTO instance_jobs(instance,kind,generation,requested_by,request_id)
                   VALUES (19,'apply',1,17,md5('extra')),(20,'apply',1,17,md5('onboard'));"#,
        )
        .await?;
        run(&pool).await?;
        assert_eq!(
            db.query_one(snapshot, &[]).await?.try_get::<_, String>(0)?,
            before
        );
        let owner = db
            .query_one(
                "SELECT setup_instance FROM organization_onboardings WHERE organization=11",
                &[],
            )
            .await?;
        assert_eq!(owner.try_get::<_, i64>(0)?, 20);
        check_offering_edits(&pool).await?;
        assert_eq!(
            db.query_one(snapshot, &[]).await?.try_get::<_, String>(0)?,
            before
        );
        Ok(())
    }

    // Exercise 0073 on the populated upgrade fixture, including an existing
    // instance whose revision, values and lifecycle must remain unchanged.
    async fn check_offering_edits(pool: &Pool) -> anyhow::Result<()> {
        let db = pool.get().await?;
        db.batch_execute(
            r#"SET cloud.config_staff_issuer='https://staff.example';
               SET cloud.config_staff_subject='alice';
               INSERT INTO saas_plan_versions (pin,specification,artifact)
                   SELECT repeat('b',64),specification,artifact FROM saas_plan_versions;
               INSERT INTO offerings (id,slug,name,visibility,request_id)
                   VALUES (15,'other','Other','catalog',md5('other'));
               INSERT INTO offering_revisions (offering,revision,schema_version,spec,plan,request_id)
                   SELECT 15,1,1,spec||'{"tools":[{"id":"database-viewer"}]}'::jsonb,plan,md5('viewer')
                   FROM offering_revisions WHERE offering=13 AND revision=1;
               SELECT operator_activate_offering_revision(15,1,md5('viewer'),true);
               INSERT INTO instances (id,organization,project,offering,revision,slug,state,address)
                   VALUES (16,11,12,15,1,'pinned','ready','pinned.apps.example.test');
               INSERT INTO offering_revisions (offering,revision,schema_version,spec,plan,request_id)
                   SELECT 15,2,1,spec,plan,md5('clean') FROM offering_revisions WHERE offering=13 AND revision=1;
               SELECT operator_activate_offering_revision(15,2,md5('clean'),true);
               SELECT operator_activate_offering_revision(13,1,md5('activate'),true);"#,
        ).await?;
        let enable =
            "SELECT operator_edit_offering(13,$1,'New','operator_invite',true,$2,md5('edit'))";
        let attempt = async |version: i32, keyring: bool| -> anyhow::Result<i32> {
            Ok(db
                .query_one(enable, &[&version, &keyring])
                .await?
                .try_get(0)?)
        };
        assert_eq!(attempt(1, true).await?, -4); // activation invalidated the form
        assert_eq!(attempt(2, false).await?, -2);
        assert_eq!(attempt(2, true).await?, -6);
        db.batch_execute("UPDATE saas_control SET managed=true,active=repeat('b',64)")
            .await?;
        assert_eq!(attempt(2, true).await?, -1);
        db.batch_execute("UPDATE saas_control SET active=repeat('a',64)")
            .await?;
        let pinned = db
            .query_one(
                "SELECT operator_edit_offering(15,3,NULL,NULL,true,true,md5('blocked'))",
                &[],
            )
            .await?;
        assert_eq!(pinned.try_get::<_, i32>(0)?, -3);
        assert_eq!(attempt(2, true).await?, 3);
        assert_eq!(attempt(2, true).await?, -4);
        let audit: serde_json::Value = db.query_one(
            "SELECT changes FROM offering_events WHERE action='edit' AND offering=13 AND revision=1
             AND staff_issuer='https://staff.example' AND staff_subject='alice' AND request_id=md5('edit')",
            &[]).await?.try_get(0)?;
        assert_eq!(
            audit,
            serde_json::json!({
                "name":{"old":"Portal","new":"New"},
                "visibility":{"old":"catalog","new":"operator_invite"},
                "saasMode":{"old":false,"new":true}
            })
        );
        let refused = db
            .query_one(
                "SELECT operator_edit_offering(13,3,NULL,NULL,false,false,md5('blocked'))",
                &[],
            )
            .await?;
        assert_eq!(refused.try_get::<_, i32>(0)?, -5);
        db.batch_execute("UPDATE saas_control SET active=NULL")
            .await?;
        let disabled: i32 = db
            .query_one(
                "SELECT operator_edit_offering(13,3,NULL,NULL,false,false,md5('disable'))",
                &[],
            )
            .await?
            .try_get(0)?;
        assert_eq!(disabled, 4);
        let row = db
            .query_one(
                "SELECT name,visibility,slug,saas_mode FROM offerings WHERE id=13",
                &[],
            )
            .await?;
        assert_eq!(row.get::<_, String>(0), "New");
        assert_eq!(row.get::<_, String>(1), "operator_invite");
        assert_eq!(row.get::<_, String>(2), "portal");
        assert!(!row.get::<_, bool>(3));
        Ok(())
    }

    #[tokio::test]
    #[ignore = "requires the disposable PostgreSQL sandbox"]
    async fn iam_catalog_matches_release_and_constrains_db_role_writes() -> anyhow::Result<()> {
        use super::super::workspace_roles::verify_iam_catalog;
        use tokio_postgres::error::SqlState;

        let pool = open_pool(&std::env::var("CLOUD_ADMIN_DSN")?)?;
        let mut connection = pool.get().await?;
        let mut tx = connection.transaction().await?;
        verify_iam_catalog(&*tx).await?;

        let restricted = tx.transaction().await?;
        restricted
            .batch_execute("SET LOCAL ROLE spitzli_api")
            .await?;
        verify_iam_catalog(&*restricted).await?;
        let change = restricted
            .execute(
                "UPDATE public.iam_roles SET title='New title' WHERE id='viewer'",
                &[],
            )
            .await
            .unwrap_err();
        assert_eq!(change.code(), Some(&SqlState::INSUFFICIENT_PRIVILEGE));
        restricted.rollback().await?;

        let workspace = crate::snowflake::Ids::new(&std::env::var("CLOUD_ADMIN_DSN")?)?
            .next()
            .await?;
        tx.execute("INSERT INTO workspaces (id) VALUES ($1)", &[&workspace])
            .await?;
        let insert = "INSERT INTO public.workspace_roles (workspace,id,name,permissions)
                      VALUES ($1,1,'Catalog fixture',$2)";
        for denied in [
            vec![],
            vec!["apps.logs.read"],
            vec!["example.plugin.v1.invoke"],
            vec!["apps.read", "apps.read"],
        ] {
            let attempt = tx.transaction().await?;
            let denied = attempt
                .execute(insert, &[&workspace, &denied])
                .await
                .unwrap_err();
            assert_eq!(denied.code(), Some(&SqlState::CHECK_VIOLATION));
            attempt.rollback().await?;
        }
        tx.execute(insert, &[&workspace, &vec!["apps.deploy"]])
            .await?;
        tx.execute(
            "UPDATE public.iam_roles SET title='New title' WHERE id='viewer'",
            &[],
        )
        .await?;
        assert!(verify_iam_catalog(&*tx).await.is_err());
        tx.rollback().await?;
        Ok(())
    }

    #[tokio::test]
    #[ignore = "requires the disposable PostgreSQL sandbox"]
    async fn upgrades_personal_workspace_authority_to_owner_membership() -> anyhow::Result<()> {
        use crate::{
            domain::{Change, Key, Project},
            identity::Actor,
            storage::ControlStore,
        };
        let pool = open_pool(&std::env::var("CLOUD_OWNER_MIGRATIONS_DSN")?)?;
        let legacy = MIGRATIONS.partition_point(|migration| migration.version < 23);
        run_plan(&pool, &MIGRATIONS[..legacy]).await?;
        let mut connection = pool.get().await?;
        let tx = connection.transaction().await?;
        tx.batch_execute(
            "SELECT set_config('cloud.issuer','https://owners.example',true),
                    set_config('cloud.subject','founder',true);
             SELECT * FROM ensure_personal_workspace(2001,2002,2003,'00000000000000000000000000000001');
             INSERT INTO project_roles (project,principal,role) VALUES (2003,2001,'viewer');",
        )
        .await?;
        tx.commit().await?;
        run(&pool).await?;
        let member = connection.query_one("SELECT role,email FROM workspace_memberships WHERE workspace=2002 AND principal=2001", &[]).await?;
        assert_eq!(member.try_get::<_, String>(0)?, "owner");
        assert!(member.try_get::<_, Option<String>>(1)?.is_none());
        let role = connection
            .query_one(
                "SELECT role FROM project_roles WHERE project=2003 AND principal=2001",
                &[],
            )
            .await?;
        assert_eq!(role.try_get::<_, String>(0)?, "viewer");
        let api = super::super::PostgresStore::open(
            &std::env::var("CLOUD_OWNER_MIGRATIONS_API_DSN")?,
            Some("owner-migration-fixture".into()),
        )
        .await?;
        let actor = Actor {
            issuer: "https://owners.example".into(),
            subject: "founder".into(),
            expiry: u64::MAX,
            scopes: None,
            mcp_token_hash: None,
        };
        let change = Change::create(
            "migrated-owner".into(),
            format!("registry.example/app@sha256:{}", "a".repeat(64)),
            None,
            None,
        )?;
        api.accept(
            &actor,
            Project(2003),
            Key::parse(Some("migrated-owner"))?,
            change,
        )
        .await?;
        Ok(())
    }
    use crate::open_pool;

    #[tokio::test]
    #[ignore = "requires the disposable PostgreSQL sandbox"]
    async fn upgrades_extension_bindings_and_preserves_grants_and_audit() -> anyhow::Result<()> {
        let pool = open_pool(&std::env::var("CLOUD_EXTENSION_MIGRATIONS_DSN")?)?;
        let legacy = MIGRATIONS.partition_point(|migration| migration.version <= 8);
        run_plan(&pool, &MIGRATIONS[..legacy]).await?;
        let db = pool.get().await?;
        db.batch_execute(
            "INSERT INTO organizations VALUES (11);
             INSERT INTO projects (id, organization, quota) VALUES (12,11,1);
             INSERT INTO principals VALUES (13,'service');
             INSERT INTO read_extensions VALUES ('example.v1.status.read',repeat('a',64),'http://127.0.0.1:50071',true);
             INSERT INTO project_action_grants VALUES (12,13,'example.v1.status.read');
             INSERT INTO extension_audit (event,action) VALUES ('installed','example.v1.status.read');",
        ).await?;
        run(&pool).await?;
        let provider = db
            .query_one(
                "SELECT instance,endpoint,state FROM extension_providers",
                &[],
            )
            .await?;
        assert_eq!(provider.get::<_, &str>(0), "default");
        assert_eq!(provider.get::<_, &str>(1), "http://127.0.0.1:50071");
        assert_eq!(provider.get::<_, &str>(2), "active");
        let revision = db
            .query_one(
                "SELECT manifest_sha256,approved FROM extension_revisions",
                &[],
            )
            .await?;
        assert_eq!(revision.get::<_, &str>(0), "a".repeat(64));
        assert!(revision.get::<_, bool>(1));
        let grant = db
            .query_one(
                "SELECT project,principal,action FROM project_action_grants",
                &[],
            )
            .await?;
        assert_eq!(grant.get::<_, i64>(0), 12);
        assert_eq!(grant.get::<_, i64>(1), 13);
        assert_eq!(grant.get::<_, &str>(2), "example.v1.status.read");
        let audit = db
            .query_one("SELECT event FROM extension_audit", &[])
            .await?;
        assert_eq!(audit.get::<_, &str>(0), "installed");
        Ok(())
    }

    #[tokio::test]
    #[ignore = "requires the disposable PostgreSQL sandbox"]
    async fn upgrades_legacy_github_builds_without_changing_their_delivery_identity()
    -> anyhow::Result<()> {
        use crate::{PostgresBuildQueue, domain::Project, storage::builds::BuildConfig};
        let legacy_fingerprint = "9bda993909779d2a95576c30432826a77145f217a0d33d63da34feeb4fa0d6eb";
        let sources = serde_json::from_value::<BuildConfig>(serde_json::json!({
            "builder": "/synthetic/builder",
            "projects": { "12": {
                "remote": { "url": "https://git.example.test/team/app.git", "username": "reader",
                    "token_file": "/synthetic/token" },
                "allowed_ref": "refs/heads/main", "publish_repository": "localhost:7001/fixture",
                "deploy_repository": "localhost:5000/fixture", "provider_instance": "local-kubernetes",
                "github_webhook": { "app": "14", "repository_id": 38191, "secret_file": "/synthetic/hook" },
            }}
        }))?.validate()?;
        assert_eq!(
            sources
                .source(Project(12))
                .unwrap()
                .fingerprint(Some("github")),
            Some(legacy_fingerprint)
        );
        let pool = open_pool(&std::env::var("CLOUD_FORGE_MIGRATIONS_DSN")?)?;
        let legacy = MIGRATIONS.partition_point(|migration| migration.version <= 14);
        run_plan(&pool, &MIGRATIONS[..legacy]).await?;
        let db = pool.get().await?;
        db.batch_execute(
            "INSERT INTO organizations VALUES (11);
             INSERT INTO projects (id,organization,quota) VALUES (12,11,2);
             INSERT INTO principals VALUES (13,'service');
             INSERT INTO apps (project,id,name,image,replicas,generation,state,provider) VALUES
                (12,14,'hook-app','localhost:5000/fixture@sha256:' || repeat('a',64),1,1,2,'local-kubernetes'),
                (12,15,'manual-app','localhost:5000/fixture@sha256:' || repeat('a',64),1,1,2,'local-kubernetes');
             INSERT INTO app_builds (project,id,app,actor,key,expected_generation,commit_hash,source_sha256,github_delivery,github_payload_sha256) VALUES
                (12,16,14,13,'github:01234567-89ab-cdef-0123-456789abcdef',1,repeat('b',40),'9bda993909779d2a95576c30432826a77145f217a0d33d63da34feeb4fa0d6eb','01234567-89ab-cdef-0123-456789abcdef',repeat('d',64)),
                (12,17,15,13,'manual',1,repeat('b',40),repeat('e',64),NULL,NULL);",
        ).await?;

        run(&pool).await?;
        let deliveries = db.query(
            "SELECT key, source_sha256, webhook_integration, webhook_delivery, webhook_payload_sha256, state
             FROM app_builds WHERE project=12 ORDER BY id", &[],
        ).await?;
        let old = &deliveries[0];
        assert_eq!(
            old.get::<_, &str>("key"),
            "github:01234567-89ab-cdef-0123-456789abcdef"
        );
        assert_eq!(old.get::<_, &str>("source_sha256"), legacy_fingerprint);
        assert_eq!(old.get::<_, &str>("webhook_integration"), "github");
        assert_eq!(
            old.get::<_, &str>("webhook_delivery"),
            "01234567-89ab-cdef-0123-456789abcdef"
        );
        assert_eq!(old.get::<_, &str>("webhook_payload_sha256"), "d".repeat(64));
        assert_eq!(old.get::<_, i32>("state"), 1);
        assert!(
            deliveries[1]
                .get::<_, Option<&str>>("webhook_integration")
                .is_none()
        );
        assert_eq!(
            deliveries[1].get::<_, &str>("source_sha256"),
            "e".repeat(64)
        );
        let invalid = db
            .execute(
                "UPDATE app_builds SET webhook_delivery='incomplete' WHERE project=12 AND id=17",
                &[],
            )
            .await
            .unwrap_err();
        assert_eq!(
            invalid.code(),
            Some(&tokio_postgres::error::SqlState::CHECK_VIOLATION)
        );

        let queue = PostgresBuildQueue::open(&std::env::var("CLOUD_FORGE_BUILDER_DSN")?).await?;
        let claimed = queue.claim_build(&[12]).await?.unwrap();
        assert_eq!(claimed.id.0, 16);
        assert_eq!(claimed.webhook_integration.as_deref(), Some("github"));
        assert_eq!(claimed.fingerprint, legacy_fingerprint);
        Ok(())
    }

    #[test]
    fn embedded_plan_matches_the_numbered_files() {
        let mut files: Vec<_> =
            std::fs::read_dir(concat!(env!("CARGO_MANIFEST_DIR"), "/migrations"))
                .unwrap()
                .map(|file| file.unwrap().file_name().into_string().unwrap())
                .filter(|file| file.ends_with(".sql"))
                .collect();
        files.sort();
        let plan: Vec<_> = MIGRATIONS
            .iter()
            .map(|migration| format!("{:04}_{}.sql", migration.version, migration.name))
            .collect();
        assert_eq!(files, plan);
        assert!(
            MIGRATIONS
                .windows(2)
                .all(|pair| pair[0].version < pair[1].version)
        );
    }

    #[tokio::test]
    #[ignore = "requires the disposable PostgreSQL sandbox"]
    async fn upgrades_existing_snowflakes_and_rejects_migration_drift() -> anyhow::Result<()> {
        let pool = open_pool(&std::env::var("CLOUD_MIGRATIONS_DSN")?)?;
        let db = pool.get().await?;
        db.batch_execute(MIGRATIONS[0].sql).await?;
        db.batch_execute(
            "CREATE TABLE cloud_schema (version integer PRIMARY KEY);
             INSERT INTO cloud_schema VALUES (3);
             INSERT INTO organizations (id) VALUES (42);
             ALTER TABLE operations ADD COLUMN provider_started boolean NOT NULL DEFAULT false;",
        )
        .await?;
        let failed = run(&pool).await.unwrap_err();
        assert!(failed.to_string().contains("apply Cloud migration 4"));
        assert_eq!(
            db.query_one("SELECT version FROM cloud_schema", &[])
                .await?
                .get::<_, i32>(0),
            3
        );
        assert!(
            db.query_one("SELECT checksum FROM cloud_schema", &[])
                .await
                .is_err()
        );
        db.batch_execute("ALTER TABLE operations DROP COLUMN provider_started")
            .await?;

        let before_invitations = MIGRATIONS.partition_point(|migration| migration.version < 67);
        run_plan(&pool, &MIGRATIONS[..before_invitations]).await?;
        db.batch_execute(
            "INSERT INTO cloud_organizations(id,slug,name) VALUES (101,'one','One'),(102,'two','Two');
             INSERT INTO identity_organization_links(organization,provider_instance,issuer,revision,
                 provisioning_key,external_id,external_name,state,request_id)
             SELECT id,'example',CASE id WHEN 101 THEN 'https://ID.example' ELSE 'https://id.example' END,
                 1,md5(slug),'shared',name,'linked',md5(slug) FROM cloud_organizations WHERE id IN (101,102);",
        ).await?;
        let failed = run(&pool).await.unwrap_err();
        let collision = failed
            .downcast_ref::<tokio_postgres::Error>()
            .unwrap()
            .as_db_error()
            .unwrap();
        assert!(collision.message().contains("Noncanonical identity issuer"));
        assert!(
            collision
                .hint()
                .unwrap()
                .contains("resolve duplicate links")
        );
        assert!(db.query_one(
            "SELECT (SELECT max(version) FROM cloud_schema)=66
                AND to_regprocedure('public.customer_issuer(text)') IS NULL
                AND (SELECT issuer FROM identity_organization_links WHERE organization=101)='https://ID.example'",
            &[],
        ).await?.get::<_,bool>(0));
        db.batch_execute("DELETE FROM identity_organization_links WHERE organization=102;
             UPDATE identity_organization_links SET issuer='https://id.example' WHERE organization=101")
            .await?;
        tokio::try_join!(run(&pool), run(&pool))?;
        assert_eq!(
            db.query_one(
                "SELECT issuer FROM identity_organization_links WHERE organization=101",
                &[]
            )
            .await?
            .get::<_, &str>(0),
            "https://id.example"
        );
        let history = db.query(
            "SELECT version,name,checksum,applied_at IS NOT NULL FROM cloud_schema ORDER BY version", &[],
        ).await?;
        assert_eq!(history.len(), MIGRATIONS.len());
        assert_eq!(history[0].get::<_, i32>(0), 3);
        assert_eq!(history[0].get::<_, &str>(1), "snowflake");
        assert_eq!(history[0].get::<_, &str>(2).len(), 64);
        assert!(!history[0].get::<_, bool>(3));
        assert_eq!(history[1].get::<_, i32>(0), 4);
        assert!(history[1].get::<_, bool>(3));
        assert_eq!(history[2].get::<_, i32>(0), 5);
        assert!(history[2].get::<_, bool>(3));
        assert_eq!(
            db.query_one("SELECT id FROM workspaces", &[])
                .await?
                .get::<_, i64>(0),
            42
        );

        db.execute(
            "UPDATE cloud_schema SET checksum='changed' WHERE version=3",
            &[],
        )
        .await?;
        assert!(
            verify(&**db)
                .await
                .unwrap_err()
                .to_string()
                .contains("has changed")
        );
        assert!(
            run(&pool)
                .await
                .unwrap_err()
                .to_string()
                .contains("has changed")
        );
        Ok(())
    }
}
