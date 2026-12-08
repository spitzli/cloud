use std::sync::Arc;

use prost_reflect::{FieldDescriptor, Kind, MessageDescriptor};
use rmcp::model::{JsonObject, Tool, ToolAnnotations};
use serde_json::{Value, json};

pub(super) fn mcp_tool(
    name: &str,
    rpc: &str,
    input: MessageDescriptor,
    output: MessageDescriptor,
) -> anyhow::Result<Tool> {
    let field = input
        .get_field_by_name("project")
        .ok_or_else(|| anyhow::anyhow!("extension project input is missing"))?;
    let project = field.json_name();
    let input = object(json!({
        "type": "object", "required": [project], "additionalProperties": false,
        "properties": { (project): {
            "type": "object", "required": ["value"], "additionalProperties": false,
            "properties": { "value": { "type": "string", "pattern": "^[1-9][0-9]{0,18}$" } }
        } }
    }))?;
    let failure = output
        .parent_pool()
        .get_message_by_name("spitzli.cloud.v1.Failure")
        .ok_or_else(|| anyhow::anyhow!("Core Failure descriptor is missing"))?;
    let mut pending = Vec::new();
    let success = message_ref(output, &mut pending);
    let failure = message_ref(failure, &mut pending);
    let definitions = message_definitions(pending)?;
    let output = json!({
        "type":"object", "$defs":definitions,
        "anyOf":[success, {"required":["error"], "additionalProperties":false, "properties":{"error":failure}}]
    });
    jsonschema::validator_for(&output)
        .map_err(|_| anyhow::anyhow!("invalid extension MCP output schema"))?;
    let mut annotations = ToolAnnotations::new();
    annotations.read_only_hint = Some(true);
    Ok(Tool::new(
        name.to_owned(),
        format!("Read project data with {rpc}"),
        input,
    )
    .with_raw_output_schema(Arc::new(object(output)?))
    .with_annotations(annotations))
}

fn object(value: Value) -> anyhow::Result<JsonObject> {
    match value {
        Value::Object(object) => Ok(object),
        _ => anyhow::bail!("expected a tool schema object"),
    }
}

fn message_ref(message: MessageDescriptor, pending: &mut Vec<MessageDescriptor>) -> Value {
    let name = message.full_name().replace('~', "~0").replace('/', "~1");
    pending.push(message);
    json!({"$ref":format!("#/$defs/{name}")})
}

pub(super) fn configuration(message: MessageDescriptor) -> anyhow::Result<Value> {
    let mut pending = Vec::new();
    let root = message_ref(message, &mut pending);
    let definitions = message_definitions(pending)?;
    let output = json!({ "$defs":definitions, "allOf":[root] });
    jsonschema::validator_for(&output)
        .map_err(|_| anyhow::anyhow!("invalid extension configuration schema"))?;
    Ok(output)
}

fn message_definitions(mut pending: Vec<MessageDescriptor>) -> anyhow::Result<JsonObject> {
    let mut definitions = JsonObject::new();
    while let Some(message) = pending.pop() {
        let name = message.full_name().to_owned();
        if definitions.contains_key(&name) {
            continue;
        }
        let properties: JsonObject = message
            .fields()
            .map(|field| {
                Ok((
                    field.json_name().to_owned(),
                    field_schema(&field, &mut pending)?,
                ))
            })
            .collect::<anyhow::Result<_>>()?;
        definitions.insert(
            name,
            json!({
                "type":"object", "additionalProperties":false, "properties":properties,
            }),
        );
    }
    Ok(definitions)
}

fn field_schema(
    field: &FieldDescriptor,
    pending: &mut Vec<MessageDescriptor>,
) -> anyhow::Result<Value> {
    let kind = field.kind();
    if field.is_map() {
        let Kind::Message(entry) = kind else {
            anyhow::bail!("invalid Protobuf map entry");
        };
        let value = entry
            .get_field_by_name("value")
            .ok_or_else(|| anyhow::anyhow!("invalid Protobuf map value"))?;
        return Ok(json!({"type":"object", "additionalProperties":field_schema(&value, pending)?}));
    }
    let value = match kind {
        Kind::Message(message) => message_ref(message, pending),
        Kind::Enum(variants) => {
            json!({"anyOf":[{"type":"integer"},{"enum":variants.values().map(|variant| variant.name().to_owned()).collect::<Vec<_>>()}]})
        }
        Kind::Bool => json!({"type":"boolean"}),
        Kind::String
        | Kind::Int64
        | Kind::Uint64
        | Kind::Sint64
        | Kind::Fixed64
        | Kind::Sfixed64 => json!({"type":"string"}),
        Kind::Int32 | Kind::Uint32 | Kind::Sint32 | Kind::Fixed32 | Kind::Sfixed32 => {
            json!({"type":"integer"})
        }
        Kind::Float | Kind::Double => {
            json!({"anyOf":[{"type":"number"},{"enum":["NaN","Infinity","-Infinity"]}]})
        }
        Kind::Bytes => anyhow::bail!("extension fields must use typed values"),
    };
    Ok(if field.is_list() {
        json!({"type":"array","items":value})
    } else {
        value
    })
}
