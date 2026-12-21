mod devkit;
use prost::Message as _;
use prost_types::{FileDescriptorSet, field_descriptor_proto::Type};
use serde::Deserialize;
use std::{
    collections::{BTreeMap, BTreeSet},
    fmt::Write,
    fs,
    path::PathBuf,
};

#[derive(Deserialize)]
struct Catalog {
    methods: Vec<Binding>,
    watch: Watch,
}

#[derive(Deserialize)]
struct Binding {
    method: String,
    description: String,
    key: bool,
}

#[derive(Deserialize)]
struct Watch {
    method: String,
}

fn snake(name: &str) -> String {
    let mut result = String::new();
    for (index, char) in name.chars().enumerate() {
        if index != 0 && char.is_ascii_uppercase() {
            result.push('_');
        }
        result.push(char.to_ascii_lowercase());
    }
    result
}

fn main() -> Result<(), Box<dyn std::error::Error>> {
    let output = PathBuf::from(std::env::var("OUT_DIR")?).join("plugin-kit.tar.gz");
    println!("cargo:rerun-if-changed=devkit.rs");
    devkit::build(&output)?;
    let catalog_path = "contracts/bindings.json";
    let cli_path = "contracts/cli.json";
    for path in [catalog_path, cli_path] {
        println!("cargo:rerun-if-changed={path}");
    }
    let catalog: Catalog = serde_json::from_slice(&fs::read(catalog_path)?)?;
    let mut bindings: BTreeMap<_, _> = catalog
        .methods
        .into_iter()
        .map(|binding| (binding.method, (binding.description, binding.key)))
        .collect();
    bindings.insert(
        catalog.watch.method,
        ("Follow an operation event stream.".into(), false),
    );
    let mut cli: BTreeMap<String, [String; 2]> = serde_json::from_slice(&fs::read(cli_path)?)?;
    let descriptors = FileDescriptorSet::decode(spitzli_cloud_sdk::DESCRIPTOR)?;
    let file = descriptors
        .file
        .iter()
        .find(|f| f.package() == "spitzli.cloud.v1")
        .ok_or("missing Cloud descriptor")?;
    let mut output = String::new();
    let mut groups = BTreeMap::<String, Vec<(String, String, String, String)>>::new();
    let mut paths = BTreeSet::new();
    for service in &file.service {
        for method in &service.method {
            let name = method.name();
            let id = format!("{}.{name}", service.name());
            let [group, verb] = cli
                .remove(&id)
                .ok_or_else(|| format!("missing CLI command for {id}"))?;
            if !paths.insert((group.clone(), verb.clone())) {
                return Err(format!("duplicate CLI command {group} {verb}").into());
            }
            if method.client_streaming() || (method.server_streaming() && name != "WatchEvents") {
                return Err(format!("unsupported CLI stream {id}").into());
            }
            let (description, key) = bindings
                .remove(&id)
                .ok_or_else(|| format!("missing binding for {id}"))?;
            let input = method.input_type().rsplit('.').next().unwrap();
            let request = file
                .message_type
                .iter()
                .find(|message| message.name() == input)
                .ok_or_else(|| format!("missing input message {input}"))?;
            writeln!(output, "#[derive(clap::Args)]\nstruct {name}Args {{")?;
            let mut fields = Vec::new();
            for field in &request.field {
                let field_name = field.name();
                if field_name == "project" && field.type_name() == ".spitzli.cloud.v1.ProjectId" {
                    fields.push("        project: Some(ctx.project.clone()),".into());
                    continue;
                }
                let (ty, expression, attrs) = match field.r#type() {
                    Type::Message => {
                        let ty = field.type_name().rsplit('.').next().unwrap();
                        match ty {
                            "AppHttp" => (
                                "Option<String>".into(),
                                format!(
                                    "self.{field_name}.map(|input| serde_json::from_str(&input)).transpose()?"
                                ),
                                "long, value_name = \"JSON\"".to_owned(),
                            ),
                            "AppId" | "BuildId" | "OperationId" => (
                                "String".to_owned(),
                                format!("Some(v1::{ty} {{ value: self.{field_name} }})"),
                                "long, value_parser = resource_id".to_owned(),
                            ),
                            _ => return Err(format!("unsupported CLI message {ty}").into()),
                        }
                    }
                    Type::String | Type::Uint32 => {
                        let ty = if field.r#type() == Type::String {
                            "String"
                        } else {
                            "u32"
                        };
                        let optional = field.proto3_optional();
                        let attrs = if field_name == "after" && !optional {
                            "long, default_value_t = 0"
                        } else {
                            "long"
                        };
                        (
                            if optional {
                                format!("Option<{ty}>")
                            } else {
                                ty.to_owned()
                            },
                            format!("self.{field_name}"),
                            attrs.to_owned(),
                        )
                    }
                    _ => return Err(format!("unsupported CLI field type {}", field_name).into()),
                };
                writeln!(output, "    #[arg({attrs})]\n    {field_name}: {ty},")?;
                fields.push(format!("        {field_name}: {expression},"));
            }
            if key {
                writeln!(output, "    #[arg(long)]\n    idempotency_key: String,")?;
            }
            writeln!(output, "}}\nimpl {name}Args {{")?;
            let body = fields.join("\n");
            let client = snake(service.name());
            let rpc = snake(name);
            if name == "WatchEvents" {
                writeln!(
                    output,
                    "    async fn run(self, ctx: &Context) -> anyhow::Result<()> {{\n        let input = v1::{input} {{\n{body}\n        }};\n        ctx.watch(input).await\n    }}"
                )?;
            } else {
                let key_arg = if key {
                    "Some(self.idempotency_key.as_str())"
                } else {
                    "None"
                };
                let response = method.output_type().rsplit('.').next().unwrap();
                writeln!(
                    output,
                    "    async fn call(self, ctx: &Context) -> anyhow::Result<v1::{response}> {{\n        let input = v1::{input} {{\n{body}\n        }};\n        let request = ctx.client.request(input, ctx.request_timeout(), {key_arg})?;\n        Ok(ctx.unary(ctx.client.{client}().{rpc}(request)).await?.into_inner())\n    }}"
                )?;
                writeln!(
                    output,
                    "    async fn run(self, ctx: &Context) -> anyhow::Result<()> {{\n        ctx.print(&self.call(ctx).await?)\n    }}"
                )?;
            }
            writeln!(output, "}}")?;
            groups
                .entry(group)
                .or_default()
                .push((verb, name.to_owned(), description, id));
        }
    }
    if !cli.is_empty() || !bindings.is_empty() {
        return Err("unused CLI command mapping or RPC binding".into());
    }
    writeln!(output, "#[derive(clap::Subcommand)]\nenum CloudCommands {{")?;
    for group in groups.keys() {
        let variant = group_variant(group)?;
        writeln!(
            output,
            "    #[command(subcommand)]\n    {variant}({variant}Commands),"
        )?;
    }
    writeln!(
        output,
        "}}\nimpl CloudCommands {{\n    async fn run(self, ctx: &Context) -> anyhow::Result<()> {{\n        match self {{"
    )?;
    for group in groups.keys() {
        let variant = group_variant(group)?;
        writeln!(
            output,
            "            Self::{variant}(command) => command.run(ctx).await,"
        )?;
    }
    writeln!(output, "        }}\n    }}\n}}")?;
    for (group, commands) in groups {
        let variant = group_variant(&group)?;
        writeln!(
            output,
            "#[derive(clap::Subcommand)]\nenum {variant}Commands {{"
        )?;
        for (verb, name, description, _) in &commands {
            writeln!(
                output,
                "    #[command(name = {verb:?}, about = {description:?})]\n    {name}({name}Args),"
            )?;
        }
        writeln!(
            output,
            "}}\nimpl {variant}Commands {{\n    async fn run(self, ctx: &Context) -> anyhow::Result<()> {{\n        match self {{"
        )?;
        for (_, name, _, _) in &commands {
            writeln!(
                output,
                "            Self::{name}(command) => command.run(ctx).await,"
            )?;
        }
        writeln!(output, "        }}\n    }}\n}}")?;
    }
    fs::write(
        PathBuf::from(std::env::var("OUT_DIR")?).join("commands.rs"),
        output,
    )?;
    Ok(())
}

fn group_variant(group: &str) -> Result<&'static str, Box<dyn std::error::Error>> {
    match group {
        "apps" => Ok("Apps"),
        "builds" => Ok("Builds"),
        "operations" => Ok("Operations"),
        _ => Err(format!("unknown CLI command group {group}").into()),
    }
}
