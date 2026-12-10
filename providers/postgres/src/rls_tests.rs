use super::*;

#[tokio::test]
#[ignore = "requires the disposable PostgreSQL sandbox"]
async fn runtime_pools_reject_direct_and_inherited_builder_membership() -> anyhow::Result<()> {
    let api_dsn = std::env::var("CLOUD_MIXED_API_DSN")?;
    let worker_dsn = std::env::var("CLOUD_MIXED_WORKER_DSN")?;
    for (dsn, role) in [(&api_dsn, "spitzli_api"), (&worker_dsn, "spitzli_worker")] {
        let error = runtime_pool(dsn, role).await.unwrap_err();
        assert!(
            error
                .to_string()
                .contains(&format!("requires a restricted {role} database login"))
        );
    }
    Ok(())
}
