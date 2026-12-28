//! Create an independent provider from the CLI kit and keep its descriptor pinned.
use sha2::{Digest, Sha256};
use std::{fs, io::Write as _, path::Path, process::Command};

const NAMESPACE: &str = "example.projectnotice.v1";
const SLUG: &str = "project_notice";
const TITLE: &str = "Project notice";

const FILES: &[&str] = &[
    "Cargo.toml",
    "Cargo.lock",
    "provider/Cargo.toml",
    "provider/build.rs",
    "provider/src/main.rs",
    "rust-toolchain.toml",
    "proto/example/projectnotice/v1/project_notice.proto",
    "manifest.yml",
    "buf.yaml",
    "buf.lock",
    ".gitignore",
    "README.md",
    "NOTICE",
    "LICENSE",
    ".github/workflows/ci.yml",
    ".github/workflows/release.yml",
    ".github/versions.py",
    ".github/release.mjs",
];

pub fn create(
    root: &Path,
    template: Option<&Path>,
    destination: &Path,
    name: &str,
    namespace: &str,
    version: &str,
) -> anyhow::Result<()> {
    let plugin = Plugin::new(name, namespace, version).map_err(anyhow::Error::msg)?;
    let temp = tempfile::Builder::new()
        .prefix(".spitzli-")
        .tempdir_in(destination.parent().unwrap())?;
    plugin.write(root, template, temp.path())?;
    descriptor(root, temp.path(), false)?;
    fs::create_dir(destination)?;
    // Move only files created in this private staging directory.
    for entry in fs::read_dir(temp.path())? {
        let entry = entry?;
        fs::rename(entry.path(), destination.join(entry.file_name()))?;
    }
    Ok(())
}

struct Plugin {
    title: String,
    namespace: String,
    slug: String,
    version: String,
}

impl Plugin {
    fn new(name: &str, namespace: &str, version: &str) -> Result<Self, String> {
        validate_namespace(namespace)?;
        let title = name.trim();
        if !(1..=80).contains(&title.len())
            || !title.starts_with(|c: char| c.is_ascii_alphabetic())
            || !title
                .chars()
                .all(|c| c.is_ascii_alphanumeric() || c == ' ' || c == '-')
        {
            return Err(
                "--name must start with a letter and use up to 80 letters, digits, spaces or hyphens"
                    .into(),
            );
        }
        let mut slug = String::new();
        for c in title.chars() {
            if c.is_ascii_alphanumeric() {
                slug.push(c.to_ascii_lowercase());
            } else if !slug.ends_with('_') {
                slug.push('_');
            }
        }
        let slug = slug.trim_end_matches('_').to_owned();
        if !identifier(&slug) {
            return Err("--name must produce an identifier of at most 64 characters".into());
        }
        let semver = version.split('.').collect::<Vec<_>>();
        if semver.len() != 3
            || !semver.iter().all(|part| {
                !part.is_empty()
                    && part.len() <= 9
                    && part.bytes().all(|b| b.is_ascii_digit())
                    && (part.len() == 1 || !part.starts_with('0'))
            })
        {
            return Err("--version must be MAJOR.MINOR.PATCH, for example 0.1.0".into());
        }
        Ok(Self {
            title: title.into(),
            namespace: namespace.into(),
            slug,
            version: version.into(),
        })
    }

    fn render(&self, text: &str) -> String {
        let tokens = [
            (NAMESPACE.to_owned(), self.namespace.clone()),
            (
                NAMESPACE.replace('.', "/"),
                self.namespace.replace('.', "/"),
            ),
            (
                NAMESPACE.replace('.', "_"),
                self.namespace.replace('.', "_"),
            ),
            (TITLE.to_owned(), self.title.clone()),
            (SLUG.to_owned(), self.slug.clone()),
            (SLUG.replace('_', "-"), self.slug.replace('_', "-")),
        ];
        replace_once(text, &tokens)
    }

    fn write(
        &self,
        root: &Path,
        template: Option<&Path>,
        destination: &Path,
    ) -> anyhow::Result<()> {
        for &path in FILES {
            let source = if let Some(template) = template {
                template.join(path)
            } else if matches!(
                path,
                ".github/workflows/release.yml" | ".github/versions.py" | ".github/release.mjs"
            ) {
                root.join("tools/plugin-release")
                    .join(Path::new(path).file_name().unwrap())
            } else {
                root.join("tools/extension-template").join(path)
            };
            let mut contents = self.render(&fs::read_to_string(&source)?);
            let path = if path.ends_with(".proto") && !path.starts_with("proto/spitzli/cloud/") {
                format!(
                    "proto/{}/{}.proto",
                    self.namespace.replace('.', "/"),
                    self.slug
                )
            } else {
                self.render(path)
            };
            if path == "Cargo.toml" {
                contents = contents.replacen(
                    "version = \"0.1.0\"",
                    &format!("version = \"{}\"", self.version),
                    1,
                );
            } else if path == "Cargo.lock" {
                let name = self.render("project-notice-provider");
                let prefix = format!("name = \"{name}\"\nversion = ");
                contents = contents.replace(
                    &format!("{prefix}\"0.1.0\""),
                    &format!("{prefix}\"{}\"", self.version),
                );
            }
            if path == "manifest.yml" {
                contents = contents
                    .lines()
                    .map(|line| {
                        if line.starts_with("version:") {
                            format!("version: {}", self.version)
                        } else {
                            line.to_owned()
                        }
                    })
                    .collect::<Vec<_>>()
                    .join("\n")
                    + "\n";
            }
            let target = destination.join(&path);
            if let Some(parent) = target.parent() {
                fs::create_dir_all(parent)?;
            }
            fs::OpenOptions::new()
                .write(true)
                .create_new(true)
                .open(target)?
                .write_all(contents.as_bytes())?;
        }
        Ok(())
    }
}

/// Replaces template tokens in one pass, so replacement text is never rewritten again.
fn replace_once(text: &str, tokens: &[(String, String)]) -> String {
    let mut output = String::with_capacity(text.len());
    let mut rest = text;
    'scan: while let Some(c) = rest.chars().next() {
        for (from, to) in tokens {
            if let Some(after) = rest.strip_prefix(from.as_str()) {
                output.push_str(to);
                rest = after;
                continue 'scan;
            }
        }
        output.push(c);
        rest = &rest[c.len_utf8()..];
    }
    output
}

/// The same namespace rules Spitzli Cloud applies in `server validate-extension`.
fn validate_namespace(namespace: &str) -> Result<(), String> {
    let (package, version) = namespace.rsplit_once('.').unwrap_or_default();
    let reserved = ["spitzli.cloud", "spitzli.provider"]
        .iter()
        .any(|reserved| package == *reserved || package.starts_with(&format!("{reserved}.")));
    let versioned = version.strip_prefix('v').is_some_and(|digits| {
        digits.starts_with(|c: char| ('1'..='9').contains(&c))
            && digits.len() <= 9
            && digits.bytes().all(|b| b.is_ascii_digit())
    });
    if namespace.len() > 100
        || package.is_empty()
        || !package.split('.').all(identifier)
        || reserved
        || !versioned
    {
        return Err(
            "--namespace must be a versioned Protobuf package outside spitzli.cloud and spitzli.provider, for example acme.invoices.v1"
                .into(),
        );
    }
    Ok(())
}

fn identifier(value: &str) -> bool {
    (1..=64).contains(&value.len())
        && value.as_bytes()[0].is_ascii_lowercase()
        && value
            .bytes()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'_')
}

/// Builds `descriptor.bin` (the plugin file only, without imports) and pins its SHA-256.
pub fn descriptor(root: &Path, dir: &Path, check: bool) -> anyhow::Result<String> {
    let manifest_path = dir.join("manifest.yml");
    let manifest = fs::read_to_string(&manifest_path)?;
    anyhow::ensure!(
        manifest
            .lines()
            .filter(|l| l.starts_with("descriptor_sha256:"))
            .count()
            == 1,
        "Expected one descriptor_sha256 in manifest.yml"
    );
    let namespace = manifest
        .lines()
        .find_map(|line| line.strip_prefix("namespace:"))
        .map(str::trim)
        .ok_or_else(|| anyhow::anyhow!("manifest.yml has no namespace"))?;
    validate_namespace(namespace).map_err(anyhow::Error::msg)?;
    let source = dir.join("proto").join(namespace.replace('.', "/"));
    let mut protos = fs::read_dir(&source)?
        .filter_map(|entry| entry.ok().map(|entry| entry.path()))
        .filter(|path| {
            path.extension()
                .is_some_and(|extension| extension == "proto")
        })
        .collect::<Vec<_>>();
    let proto = match protos.len() {
        1 => protos.remove(0),
        _ => anyhow::bail!("expected one .proto file in {}", source.display()),
    };
    let relative = proto.strip_prefix(dir)?;
    let buf = std::env::var_os("BUF").unwrap_or_else(|| "buf".into());
    let output = Command::new(buf)
        .env("PATH", super::kit::path(root)?)
        .current_dir(dir)
        .args([
            "build",
            "--as-file-descriptor-set",
            "--exclude-imports",
            "--exclude-source-info",
        ])
        .arg("--path")
        .arg(relative)
        .arg("-o")
        .arg("-")
        .output()?;
    anyhow::ensure!(
        output.status.success() && !output.stdout.is_empty(),
        "Buf build failed for {}: {}",
        proto.display(),
        String::from_utf8_lossy(&output.stderr)
    );
    let bytes = output.stdout;
    let sha = format!("{:x}", Sha256::digest(&bytes));
    let pinned = manifest
        .lines()
        .map(|line| {
            if line.starts_with("descriptor_sha256:") {
                format!("descriptor_sha256: {sha}")
            } else {
                line.to_owned()
            }
        })
        .collect::<Vec<_>>()
        .join("\n")
        + "\n";
    let descriptor_path = dir.join("descriptor.bin");
    if check {
        if fs::read(&descriptor_path).ok().as_deref() != Some(bytes.as_slice())
            || pinned != manifest
        {
            anyhow::bail!("descriptor.bin or manifest.yml is stale. Run spitzli plugin descriptor");
        }
    } else {
        for (path, data) in [
            (&descriptor_path, bytes.as_slice()),
            (&manifest_path, pinned.as_bytes()),
        ] {
            let mut out = tempfile::NamedTempFile::new_in(dir)?;
            out.write_all(data)?;
            out.persist(path)?;
        }
    }
    Ok(sha)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn validates_inputs_like_spitzli_cloud() {
        for valid in ["acme.invoices.v1", "a.v2", "acme.team_tools.v10"] {
            assert!(validate_namespace(valid).is_ok(), "{valid}");
        }
        for invalid in [
            "",
            "v1",
            "acme",
            "acme.v0",
            "acme.V1",
            "Acme.tools.v1",
            "acme..v1",
            "acme.tools.v01",
            "spitzli.cloud.v1",
            "spitzli.cloud.extra.v1",
            "spitzli.provider.v1",
            "acme.1tools.v1",
        ] {
            assert!(validate_namespace(invalid).is_err(), "{invalid}");
        }
        assert_eq!(
            Plugin::new("Invoice Status 2", "acme.invoices.v1", "1.2.3")
                .unwrap()
                .slug,
            "invoice_status_2"
        );
        assert_eq!(
            Plugin::new("  Team - tools ", "acme.invoices.v1", "0.1.0")
                .unwrap()
                .slug,
            "team_tools"
        );
        for name in ["", "1st", "Notes: v2", "a#b", "Ünicode", &"x".repeat(81)] {
            assert!(
                Plugin::new(name, "acme.invoices.v1", "0.1.0").is_err(),
                "{name}"
            );
        }
        for version in ["1", "1.0", "01.0.0", "1.0.0-beta", "v1.0.0"] {
            assert!(
                Plugin::new("Notes", "acme.invoices.v1", version).is_err(),
                "{version}"
            );
        }
    }

    #[test]
    fn replaces_tokens_once() {
        let plugin =
            Plugin::new("Project notice extra", "acme.project_notice.v1", "0.1.0").unwrap();
        assert_eq!(
            plugin.render(&format!("{NAMESPACE} {TITLE} {SLUG}")),
            "acme.project_notice.v1 Project notice extra project_notice_extra"
        );
    }
}
