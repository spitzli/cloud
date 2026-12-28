//! Emit the same input schemas that the runtime validates at dispatch time.
fn main() -> anyhow::Result<()> {
    use spitzli_postgres::plugin_runtime::{is_write, schemas};
    let actions: std::collections::BTreeMap<_, _> = schemas()
        .into_iter()
        .map(|(name, schema)| {
            let item = serde_json::json!({"write":is_write(&name),"input":schema});
            (name, item)
        })
        .collect();
    println!(
        "{}",
        serde_json::to_string_pretty(&serde_json::json!({"version":1,"actions":actions}))?
    );
    Ok(())
}
