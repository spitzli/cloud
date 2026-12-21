//! One installation's staff policy. The caller pins the issuer and staff organization,
//! verifies MFA and serializes changes against the stored revision. Never send the
//! persisted document to clients: only `snapshot` is a public projection.
use std::collections::{BTreeMap, BTreeSet};

use axum::http::StatusCode;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use subtle::{ConditionallySelectable, ConstantTimeEq};

type Result<T> = std::result::Result<T, StatusCode>;
type Grants = BTreeSet<String>;

const BAD: StatusCode = StatusCode::BAD_REQUEST;
const DENIED: StatusCode = StatusCode::FORBIDDEN;
const CONFLICT: StatusCode = StatusCode::CONFLICT;
const MISSING: StatusCode = StatusCode::NOT_FOUND;
const INVITE_TTL: i64 = 7 * 86400;
const SERVICE_TTL: i64 = 90 * 86400;
const SERVICE_PREFIX: &str = "opsa_";
const SERVICE_SCOPES: &[&str] = &[
    "operator.offerings.read",
    "operator.instances.read",
    "operator.billing.read",
];
const MAX_TIMESTAMP: i64 = 253_402_300_799; // 9999-12-31 UTC
const MAX_MEMBERS: usize = 1024;
const MAX_DEFINITIONS: usize = 128;
const MAX_AUDIT: usize = 200;
const OWNER: &str = "owner";
const CONSOLE: &str = "operator.console.read";
const MANAGE: &str = "operator.iam.manage";
const READ: &str = "operator.iam.read";
const REVEAL: &str = "operator.instances.reveal";
const VIEWER: &str = "operator.viewer.access";

// Each permission is opt-in. Even a future entry in this catalog grants no
// implicit permissions to existing delegated roles.
const CATALOG: &[&str] = &[
    CONSOLE,
    "operator.config.read",
    "operator.config.write",
    "operator.customers.read",
    "operator.customers.write",
    "operator.customers.invite",
    "operator.identity.read",
    "operator.identity.write",
    "operator.billing.read",
    "operator.billing.write",
    "operator.billing.policy",
    "operator.stripe.read",
    "operator.stripe.write",
    "operator.stripe.credentials",
    "operator.infrastructure.read",
    "operator.infrastructure.write",
    "operator.infrastructure.credentials",
    "operator.plugins.read",
    "operator.plugins.write",
    "operator.offerings.read",
    "operator.offerings.write",
    "operator.instances.read",
    "operator.instances.write",
    VIEWER,
    REVEAL,
    "operator.updates.manage",
    READ,
    MANAGE,
    "operator.audit.read",
];

const BUILTINS: &[(&str, &str, &[&str])] = &[
    (OWNER, "Owner", CATALOG),
    (
        "admin",
        "Administrator",
        &[
            CONSOLE,
            "operator.config.read",
            "operator.config.write",
            "operator.customers.read",
            "operator.customers.write",
            "operator.customers.invite",
            "operator.identity.read",
            "operator.billing.read",
            "operator.billing.write",
            "operator.stripe.read",
            "operator.infrastructure.read",
            "operator.infrastructure.write",
            "operator.plugins.read",
            "operator.plugins.write",
            "operator.offerings.read",
            "operator.offerings.write",
            "operator.instances.read",
            "operator.instances.write",
            READ,
            "operator.audit.read",
        ],
    ),
    (
        "support",
        "Support",
        &[
            CONSOLE,
            "operator.customers.read",
            "operator.offerings.read",
            "operator.instances.read",
        ],
    ),
    (
        "finance",
        "Finance",
        &[
            CONSOLE,
            "operator.billing.read",
            "operator.billing.write",
            "operator.stripe.read",
        ],
    ),
    (
        "infrastructure",
        "Infrastructure",
        &[
            CONSOLE,
            "operator.infrastructure.read",
            "operator.infrastructure.write",
            "operator.offerings.read",
            "operator.instances.read",
            "operator.instances.write",
        ],
    ),
    (
        "auditor",
        "Auditor",
        &[CONSOLE, READ, "operator.audit.read"],
    ),
];

fn builtin(id: &str) -> Option<&'static [&'static str]> {
    BUILTINS.iter().find(|r| r.0 == id).map(|r| r.2)
}

#[derive(Serialize, Clone, Default)]
pub(super) struct State {
    members: BTreeMap<String, Member>,
    groups: BTreeMap<String, Group>,
    roles: BTreeMap<String, Role>,
    invitations: BTreeMap<String, Invitation>,
    services: BTreeMap<String, ServiceAccount>,
    audit: Vec<Event>,
}

#[derive(Serialize, Deserialize, Clone)]
#[serde(deny_unknown_fields)]
struct Member {
    email: Option<String>,
    role: String,
    groups: BTreeSet<String>,
    expires_at: Option<i64>,
    suspended: bool,
    // A retry can acknowledge the same acceptance without reapplying a role.
    receipt: Option<[u8; 32]>,
}

#[derive(Serialize, Deserialize, Clone)]
#[serde(deny_unknown_fields)]
struct Group {
    name: String,
    role: String,
}

#[derive(Serialize, Deserialize, Clone)]
#[serde(deny_unknown_fields)]
struct Role {
    name: String,
    permissions: Grants,
    deny: Grants,
}

#[derive(Serialize, Deserialize, Clone)]
#[serde(deny_unknown_fields)]
struct Invitation {
    email: String,
    role: String,
    created_by: String,
    expires_at: i64,
    member_until: Option<i64>,
    token_hash: [u8; 32],
    // Pin built-in permissions too, in case the catalog changes before acceptance.
    granted: Grants,
    denied: Grants,
}

#[derive(Serialize, Deserialize, Clone)]
#[serde(deny_unknown_fields)]
struct ServiceAccount {
    name: String,
    permissions: Grants,
    issued_at: i64,
    expires_at: i64,
    token_hash: [u8; 32],
}

impl ServiceAccount {
    fn valid(&self) -> bool {
        self.issued_at >= 0
            && self.expires_at <= MAX_TIMESTAMP
            && self.expires_at > self.issued_at
            && self.expires_at - self.issued_at <= SERVICE_TTL
            && !self.permissions.is_empty()
            && self
                .permissions
                .iter()
                .all(|scope| SERVICE_SCOPES.contains(&scope.as_str()))
    }

    fn issue(
        name: String,
        permissions: Grants,
        now: i64,
        expires_at: i64,
    ) -> Result<(String, Self)> {
        let (token, token_hash) = issue(SERVICE_PREFIX)?;
        let service = Self {
            name,
            permissions,
            issued_at: now,
            expires_at,
            token_hash,
        };
        if !service.valid() {
            return Err(BAD);
        }
        Ok((token, service))
    }
}

#[derive(Serialize, Deserialize, Clone)]
#[serde(deny_unknown_fields)]
struct Event {
    actor: String,
    action: String,
    target: String,
    at: i64,
}

#[derive(Deserialize)]
#[serde(
    tag = "action",
    rename_all = "camelCase",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
enum Command {
    Service {
        id: String,
        name: String,
        permissions: Vec<String>,
        expires_at: i64,
    },
    RotateService {
        id: String,
        expires_at: i64,
    },
    RemoveService {
        id: String,
    },
    Invite {
        email: String,
        role: String,
        expires_at: Option<i64>,
    },
    RevokeInvite {
        id: String,
    },
    Resend {
        id: String,
    },
    Member {
        subject: String,
        role: String,
        groups: Vec<String>,
        expires_at: Option<i64>,
    },
    Suspend {
        subject: String,
    },
    Reactivate {
        subject: String,
    },
    Remove {
        subject: String,
    },
    Role {
        id: String,
        name: String,
        permissions: Vec<String>,
        deny: Option<Vec<String>>,
    },
    Group {
        id: String,
        name: String,
        role: String,
    },
    RemoveRole {
        id: String,
    },
    RemoveGroup {
        id: String,
    },
}

fn validate_definition(id: &str, name: &str) -> Result<()> {
    let edge = |b: u8| b.is_ascii_lowercase() || b.is_ascii_digit();
    if !(1..=64).contains(&id.len())
        || !edge(id.as_bytes()[0])
        || !edge(id.as_bytes()[id.len() - 1])
        || !id
            .bytes()
            .all(|c| edge(c) || matches!(c, b'.' | b'-' | b'_'))
        || !(1..=80).contains(&name.chars().count())
        || name.trim() != name
        || name.chars().any(char::is_control)
    {
        return Err(BAD);
    }
    Ok(())
}

fn email(value: &str) -> Result<String> {
    let address = value.parse::<lettre::Address>().map_err(|_| BAD)?;
    if value.len() > 200
        || !value.bytes().all(|b| b.is_ascii_graphic())
        || !address.domain().contains('.')
        || address.user().len() > 64
    {
        return Err(BAD);
    }
    Ok(value.to_ascii_lowercase())
}

fn unique(items: Vec<String>) -> Result<BTreeSet<String>> {
    let count = items.len();
    let result: BTreeSet<_> = items.into_iter().collect();
    if count != result.len() {
        return Err(BAD);
    }
    Ok(result)
}

fn issue(prefix: &str) -> Result<(String, [u8; 32])> {
    let mut bytes = [0; 32];
    getrandom::fill(&mut bytes).map_err(|_| StatusCode::SERVICE_UNAVAILABLE)?;
    let token = format!("{prefix}{}", hex::encode(bytes));
    let digest = Sha256::digest(token.as_bytes()).into();
    Ok((token, digest))
}

fn valid_subject(subject: &str) -> bool {
    (1..=256).contains(&subject.len()) && subject.bytes().all(|c| c.is_ascii_graphic())
}

impl Role {
    fn valid(&self) -> bool {
        self.permissions.contains(CONSOLE)
            && !self.permissions.contains(MANAGE)
            && !self.permissions.contains(REVEAL)
            && !self.permissions.contains("operator.identity.write")
            && self.permissions.is_disjoint(&self.deny)
            && ![READ, MANAGE, CONSOLE]
                .iter()
                .any(|p| self.deny.contains(*p))
            && self
                .permissions
                .union(&self.deny)
                .all(|s| CATALOG.contains(&s.as_str()))
    }
}

// Treat the document as untrusted even after a successful database read.
// In particular an invalid group must not silently drop a deny.
impl<'de> Deserialize<'de> for State {
    fn deserialize<D: serde::Deserializer<'de>>(
        deserializer: D,
    ) -> std::result::Result<Self, D::Error> {
        #[derive(Deserialize)]
        #[serde(deny_unknown_fields)]
        struct Document {
            members: BTreeMap<String, Member>,
            groups: BTreeMap<String, Group>,
            roles: BTreeMap<String, Role>,
            invitations: BTreeMap<String, Invitation>,
            #[serde(default)]
            services: BTreeMap<String, ServiceAccount>,
            audit: Vec<Event>,
        }
        let Document {
            members,
            groups,
            roles,
            invitations,
            services,
            audit,
        } = Document::deserialize(deserializer)?;
        let state = Self {
            members,
            groups,
            roles,
            invitations,
            services,
            audit,
        };
        state
            .validate()
            .map_err(|_| serde::de::Error::custom("invalid operator IAM state"))?;
        Ok(state)
    }
}

impl State {
    fn validate(&self) -> Result<()> {
        if self.members.len() + self.invitations.len() > MAX_MEMBERS
            || self.services.len() > MAX_DEFINITIONS
            || self.groups.len() > MAX_DEFINITIONS
            || self.roles.len() > MAX_DEFINITIONS
            || self.audit.len() > MAX_AUDIT
            || !self
                .members
                .values()
                .any(|m| m.role == OWNER && !m.suspended)
        {
            return Err(BAD);
        }
        for (id, role) in &self.roles {
            validate_definition(id, &role.name)?;
            if builtin(id).is_some() || !role.valid() {
                return Err(BAD);
            }
        }
        let known = |role: &str| builtin(role).is_some() || self.roles.contains_key(role);
        for (id, group) in &self.groups {
            validate_definition(id, &group.name)?;
            if !known(&group.role) || group.role == OWNER {
                return Err(BAD);
            }
        }
        let mut addresses = BTreeSet::new();
        for (sub, m) in &self.members {
            if !valid_subject(sub)
                || !known(&m.role)
                || (m.role == OWNER && m.expires_at.is_some())
                || m.expires_at
                    .is_some_and(|t| !(1..=MAX_TIMESTAMP).contains(&t))
                || !m.groups.iter().all(|id| self.groups.contains_key(id))
            {
                return Err(BAD);
            }
            if let Some(address) = &m.email
                && (email(address)? != *address || !addresses.insert(address))
            {
                return Err(BAD);
            }
        }
        let mut tokens = BTreeSet::new();
        for (id, service) in &self.services {
            validate_definition(id, &service.name)?;
            if !service.valid() || !tokens.insert(&service.token_hash) {
                return Err(BAD);
            }
        }
        for (id, i) in &self.invitations {
            if !id
                .parse::<i64>()
                .is_ok_and(|value| value > 0 && value.to_string() == *id)
                || !known(&i.role)
                || email(&i.email)? != i.email
                || !addresses.insert(&i.email)
                || !tokens.insert(&i.token_hash)
                || !(1..=MAX_TIMESTAMP).contains(&i.expires_at)
                || i.member_until
                    .is_some_and(|t| t < i.expires_at || t > MAX_TIMESTAMP || i.role == OWNER)
                || !self
                    .members
                    .get(&i.created_by)
                    .is_some_and(|m| m.role == OWNER && !m.suspended)
            {
                return Err(BAD);
            }
        }
        Ok(())
    }

    pub(super) fn bootstrap(subjects: &[String]) -> Self {
        let mut state = Self::default();
        for subject in subjects {
            state.members.insert(
                subject.clone(),
                Member {
                    role: OWNER.into(),
                    email: None,
                    groups: BTreeSet::new(),
                    expires_at: None,
                    suspended: false,
                    receipt: None,
                },
            );
        }
        state
    }

    fn active(&self, sub: &str, now: i64) -> Option<&Member> {
        self.members
            .get(sub)
            .filter(|m| !m.suspended && m.expires_at.is_none_or(|t| t > now))
    }

    fn role(&self, id: &str) -> Option<(Grants, Grants)> {
        if let Some(grants) = builtin(id) {
            return Some((
                grants.iter().map(|s| s.to_string()).collect(),
                Grants::new(),
            ));
        }
        let role = self.roles.get(id)?;
        if !role.valid() {
            return None;
        }
        Some((role.permissions.clone(), role.deny.clone()))
    }

    fn effective(&self, subject: &str, now: i64) -> Option<(Grants, Grants)> {
        let member = self.active(subject, now)?;
        let (mut allow, mut deny) = self.role(&member.role)?;
        for group_id in &member.groups {
            let group = self.groups.get(group_id)?;
            if group.role == OWNER {
                return None;
            }
            let (grants, denies) = self.role(&group.role)?;
            allow.extend(grants);
            deny.extend(denies);
        }
        // Viewer sessions can outlive a policy lookup. Do not start a session
        // through a temporary or inherited grant.
        if member.expires_at.is_some() || (member.role != OWNER && !member.groups.is_empty()) {
            allow.remove(VIEWER);
        }
        allow.retain(|p| !deny.contains(p));
        Some((allow, deny))
    }

    /// Machine callers use their own narrowly scoped grants, never a staff role.
    pub(super) fn service(&self, token: &str, now: i64) -> Option<(String, Grants)> {
        let body = token.strip_prefix(SERVICE_PREFIX)?;
        if body.len() != 64 || !body.bytes().all(|b| b.is_ascii_hexdigit()) {
            return None;
        }
        let digest: [u8; 32] = Sha256::digest(token.as_bytes()).into();
        // Compare every digest and select the index without an early exit.
        let mut index = u64::MAX;
        for (position, account) in self.services.values().enumerate() {
            index.conditional_assign(&(position as u64), account.token_hash.ct_eq(&digest));
        }
        if index == u64::MAX {
            return None;
        }
        let (id, account) = self.services.iter().nth(index as usize)?;
        if now < account.issued_at || now >= account.expires_at || !account.valid() {
            return None;
        }
        Some((id.clone(), account.permissions.clone()))
    }

    pub(super) fn permissions(&self, sub: &str, now: i64) -> Grants {
        self.effective(sub, now).unwrap_or_default().0
    }

    /// Only members who still have a viewer grant may keep existing support sessions.
    pub(super) fn subjects(&self, now: i64) -> Vec<String> {
        self.members
            .keys()
            .filter(|s| self.permissions(s, now).contains(VIEWER))
            .cloned()
            .collect()
    }

    fn owner(&self, sub: &str, now: i64) -> bool {
        self.active(sub, now).is_some_and(|m| m.role == OWNER)
            && self.permissions(sub, now).contains(MANAGE)
    }

    fn invitation_valid(&self, invite: &Invitation, now: i64) -> bool {
        invite.expires_at > now
            && self.owner(&invite.created_by, now)
            && self
                .role(&invite.role)
                .is_some_and(|(allow, deny)| allow == invite.granted && deny == invite.denied)
    }

    pub(super) fn snapshot(&self, now: i64) -> Value {
        let members: Vec<_> = self
            .members
            .iter()
            .map(|(sub, m)| {
                let (grants, denies) = self.effective(sub, now).unwrap_or_default();
                json!({
                    "subject": sub, "email": m.email, "role": m.role, "groups": m.groups,
                    "expiresAt": m.expires_at, "suspended": m.suspended,
                    "permissions": grants, "deny": denies
                })
            })
            .collect();
        let groups: Vec<_> = self
            .groups
            .iter()
            .map(|(id, g)| json!({"id":id,"name":g.name,"role":g.role}))
            .collect();
        let roles: Vec<_> = BUILTINS
            .iter()
            .map(|(id, name, grants)| {
                json!({
                    "id":id,"name":name,"permissions":grants,"deny":[],"builtin":true
                })
            })
            .chain(self.roles.iter().map(|(id, r)| {
                json!({
                    "id":id,"name":r.name,"permissions":r.permissions,"deny":r.deny,"builtin":false
                })
            }))
            .collect();
        let invitations: Vec<_> = self
            .invitations
            .iter()
            .filter(|(_, invite)| self.invitation_valid(invite, now))
            .map(|(id, invite)| {
                json!({
                    "id": id, "email": invite.email, "role": invite.role,
                    "expiresAt": invite.expires_at, "memberExpiresAt": invite.member_until
                })
            })
            .collect();
        let services: Vec<_> = self
            .services
            .iter()
            .map(|(id, account)| {
                json!({
                    "id": id, "name": account.name,
                    "permissions": account.permissions, "expiresAt": account.expires_at
                })
            })
            .collect();
        json!({
            "members": members, "groups": groups, "roles": roles, "services": services,
            "invitations": invitations, "audit": self.audit, "permissions": CATALOG
        })
    }

    fn log(&mut self, actor: &str, action: &str, target: &str, now: i64) {
        self.audit.insert(
            0,
            Event {
                actor: actor.into(),
                action: action.into(),
                target: target.into(),
                at: now,
            },
        );
        self.audit.truncate(MAX_AUDIT);
    }

    pub(super) fn mutate(&mut self, actor: &str, command: Value, now: i64) -> Result<Value> {
        if !self.owner(actor, now) {
            return Err(DENIED);
        }
        let action = command
            .get("action")
            .and_then(Value::as_str)
            .ok_or(BAD)?
            .to_owned();
        let command = serde_json::from_value(command).map_err(|_| BAD)?;
        let mut output = json!({});
        let target = match command {
            Command::Service {
                id,
                name,
                permissions,
                expires_at,
            } => {
                validate_definition(&id, &name)?;
                if self.services.contains_key(&id) || self.services.len() >= MAX_DEFINITIONS {
                    return Err(CONFLICT);
                }
                let (token, account) =
                    ServiceAccount::issue(name, unique(permissions)?, now, expires_at)?;
                self.services.insert(id.clone(), account);
                output = json!({"token":token});
                id
            }
            Command::RotateService { id, expires_at } => {
                let prior = self.services.get_mut(&id).ok_or(MISSING)?;
                let (token, updated) = ServiceAccount::issue(
                    prior.name.clone(),
                    prior.permissions.clone(),
                    now,
                    expires_at,
                )?;
                *prior = updated;
                output = json!({"token":token});
                id
            }
            Command::RemoveService { id } => {
                self.services.remove(&id).ok_or(MISSING)?;
                id
            }
            Command::Invite {
                email: address,
                role,
                expires_at,
            } => {
                let address = email(&address)?;
                let (granted, denied) = self.role(&role).ok_or(BAD)?;
                if expires_at.is_some_and(|t| t <= now || t > MAX_TIMESTAMP || role == OWNER) {
                    return Err(BAD);
                }
                let pending = self.invitations.values().filter(|i| i.expires_at > now);
                if self.members.len() + pending.clone().count() >= MAX_MEMBERS
                    || pending.clone().any(|i| i.email == address)
                    || self
                        .members
                        .values()
                        .any(|m| m.email.as_deref() == Some(&address))
                {
                    return Err(CONFLICT);
                }
                let (token, token_hash) = issue("")?;
                let id = (getrandom::u64().map_err(|_| StatusCode::SERVICE_UNAVAILABLE)? >> 1)
                    .to_string();
                if id == "0" || self.invitations.contains_key(&id) {
                    return Err(CONFLICT);
                }
                let deadline = now.saturating_add(INVITE_TTL);
                self.invitations.insert(
                    id.clone(),
                    Invitation {
                        email: address,
                        role,
                        created_by: actor.into(),
                        expires_at: deadline.min(expires_at.unwrap_or(deadline)),
                        member_until: expires_at,
                        token_hash,
                        granted,
                        denied,
                    },
                );
                output = json!({"token":token});
                id
            }
            Command::RevokeInvite { id } => {
                self.invitations.remove(&id).ok_or(MISSING)?;
                id
            }
            Command::Resend { id } => {
                let prior = self.invitations.get(&id).ok_or(MISSING)?;
                if !self.invitation_valid(prior, now) {
                    return Err(CONFLICT);
                }
                let (token, token_hash) = issue("")?;
                let invite = self.invitations.get_mut(&id).ok_or(MISSING)?;
                let deadline = now.saturating_add(INVITE_TTL);
                invite.expires_at = deadline.min(invite.member_until.unwrap_or(deadline));
                invite.token_hash = token_hash;
                invite.created_by = actor.into();
                output = json!({"token":token});
                id
            }
            Command::Member {
                subject,
                role,
                groups,
                expires_at,
            } => {
                if self.role(&role).is_none()
                    || expires_at.is_some_and(|t| t <= now || t > MAX_TIMESTAMP || role == OWNER)
                {
                    return Err(BAD);
                }
                let groups = unique(groups)?;
                if !groups.iter().all(|id| self.groups.contains_key(id)) {
                    return Err(BAD);
                }
                if role != OWNER {
                    self.require_other_owner(&subject)?;
                }
                let member = self.members.get_mut(&subject).ok_or(MISSING)?;
                member.role = role;
                member.groups = groups;
                member.expires_at = expires_at;
                if member.role != OWNER {
                    self.invitations.retain(|_, i| i.created_by != subject);
                }
                subject
            }
            Command::Suspend { subject } | Command::Reactivate { subject } => {
                let suspend = action == "suspend";
                if suspend {
                    self.require_other_owner(&subject)?;
                }
                let member = self.members.get_mut(&subject).ok_or(MISSING)?;
                if suspend == member.suspended {
                    return Err(CONFLICT);
                }
                member.suspended = suspend;
                if suspend {
                    // Restoring access must not resurrect old invitations.
                    self.invitations.retain(|_, i| i.created_by != subject);
                    member.receipt = None;
                }
                subject
            }
            Command::Remove { subject } => {
                self.require_other_owner(&subject)?;
                self.members.remove(&subject).ok_or(MISSING)?;
                self.invitations.retain(|_, i| i.created_by != subject);
                subject
            }
            Command::Role {
                id,
                name,
                permissions,
                deny,
            } => {
                validate_definition(&id, &name)?;
                if builtin(&id).is_some()
                    || (!self.roles.contains_key(&id) && self.roles.len() >= MAX_DEFINITIONS)
                {
                    return Err(CONFLICT);
                }
                let mut permissions = unique(permissions)?;
                permissions.insert(CONSOLE.into());
                let role = Role {
                    name,
                    permissions,
                    // Older clients that omit the optional field cannot erase a denial.
                    deny: match deny {
                        Some(entries) => unique(entries)?,
                        None => self
                            .roles
                            .get(&id)
                            .map(|r| r.deny.clone())
                            .unwrap_or_default(),
                    },
                };
                if !role.valid() {
                    return Err(BAD);
                }
                self.roles.insert(id.clone(), role);
                self.invitations.retain(|_, i| i.role != id);
                id
            }
            Command::Group { id, name, role } => {
                validate_definition(&id, &name)?;
                if role == OWNER || self.role(&role).is_none() {
                    return Err(BAD);
                }
                if !self.groups.contains_key(&id) && self.groups.len() >= MAX_DEFINITIONS {
                    return Err(CONFLICT);
                }
                self.groups.insert(id.clone(), Group { name, role });
                id
            }
            Command::RemoveGroup { id } => {
                self.groups.remove(&id).ok_or(MISSING)?;
                for member in self.members.values_mut() {
                    member.groups.remove(&id);
                }
                id
            }
            Command::RemoveRole { id } => {
                if self.groups.values().any(|g| g.role == id)
                    || self.members.values().any(|m| m.role == id)
                {
                    return Err(CONFLICT);
                }
                self.roles.remove(&id).ok_or(MISSING)?;
                self.invitations.retain(|_, i| i.role != id);
                id
            }
        };
        self.invitations.retain(|_, i| i.expires_at > now);
        self.log(actor, &action, &target, now);
        Ok(output)
    }

    fn require_other_owner(&self, subject: &str) -> Result<()> {
        if self
            .members
            .iter()
            .any(|(s, m)| s != subject && m.role == OWNER && !m.suspended && m.expires_at.is_none())
        {
            Ok(())
        } else {
            Err(CONFLICT)
        }
    }

    // The verified email comes from the authenticated identity provider, not the command body.
    pub(super) fn accept(
        &mut self,
        sub: &str,
        verified_email: &str,
        token: &str,
        now: i64,
    ) -> Result<bool> {
        if token.len() != 64 || !token.bytes().all(|c| c.is_ascii_hexdigit()) || !valid_subject(sub)
        {
            return Err(DENIED);
        }
        let verified = email(verified_email).map_err(|_| DENIED)?;
        let hash: [u8; 32] = Sha256::digest(token.as_bytes()).into();
        if let Some(existing) = self.members.get(sub) {
            if existing.email.as_deref() == Some(&verified)
                && self.active(sub, now).is_some()
                && existing.receipt.is_some_and(|h| bool::from(h.ct_eq(&hash)))
            {
                return Ok(false);
            }
            return Err(DENIED);
        }
        let (id, invitation) = self
            .invitations
            .iter()
            .find(|(_, i)| bool::from(i.token_hash.ct_eq(&hash)))
            .ok_or(DENIED)?;
        if invitation.email != verified || !self.invitation_valid(invitation, now) {
            return Err(DENIED);
        }
        let id = id.clone();
        let invitation = self.invitations.remove(&id).ok_or(DENIED)?;
        self.members.insert(
            sub.into(),
            Member {
                email: Some(verified),
                role: invitation.role,
                groups: BTreeSet::new(),
                expires_at: invitation.member_until,
                suspended: false,
                receipt: Some(hash),
            },
        );
        self.log(sub, "accept", &id, now);
        Ok(true)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const STAFF: &str = "9007199254740993";
    const MAIL: &str = "operator@example.invalid";
    const NOW: i64 = 1_800_000_000;

    fn start() -> State {
        State::bootstrap(&[STAFF.into()])
    }

    fn invite(state: &mut State, role: &str) -> String {
        let issued = state
            .mutate(
                STAFF,
                json!({"action":"invite","email":MAIL,"role":role}),
                NOW,
            )
            .unwrap();
        issued["token"].as_str().unwrap().to_string()
    }

    #[test]
    fn catalog_is_closed_and_management_is_reserved_to_direct_owners() {
        let mut state = start();
        let permissions = state.permissions(STAFF, NOW);
        assert_eq!(permissions.len(), CATALOG.len());
        assert!(state.permissions("project.owner", NOW).is_empty());
        for (id, _, grants) in BUILTINS {
            assert!(grants.iter().all(|p| permissions.contains(*p)));
            assert_eq!(grants.contains(&MANAGE), *id == OWNER);
            assert_eq!(grants.contains(&REVEAL), *id == OWNER);
        }
        for grant in [
            "project.admin",
            "*",
            MANAGE,
            REVEAL,
            "operator.identity.write",
        ] {
            assert_eq!(
                state.mutate(
                    STAFF,
                    json!({"action":"role","id":"ops","name":"Ops","permissions":[grant]}),
                    NOW
                ),
                Err(BAD)
            );
        }
        assert_eq!(
            state.mutate(
                STAFF,
                json!({"action":"group","id":"all","name":"All","role":OWNER}),
                NOW
            ),
            Err(BAD)
        );
        assert_eq!(
            state.mutate(
                STAFF,
                json!({"action":"role","id":"owner","name":"Owner","permissions":[]}),
                NOW
            ),
            Err(CONFLICT)
        );
        assert_eq!(
            state.mutate(
                STAFF,
                json!({"action":"invite","email":MAIL,"role":"operator"}),
                NOW
            ),
            Err(BAD)
        );
        assert_eq!(
            state.mutate(
                STAFF,
                json!({"action":"invite","email":MAIL,"role":"support","unexpected":"owner"}),
                NOW
            ),
            Err(BAD)
        );
        assert!(state.audit.is_empty());
    }

    #[test]
    fn invitations_are_single_use_confidential_and_bound_to_the_accepting_subject() {
        let mut state = start();
        let token = invite(&mut state, "admin");
        let stored = serde_json::to_string(&state).unwrap();
        assert!(!stored.contains(&token));
        let snapshot = state.snapshot(NOW).to_string();
        for marker in [&token[..], "token_hash", "receipt"] {
            assert!(!snapshot.contains(marker));
        }
        let mut state: State = serde_json::from_str(&stored).unwrap();
        assert!(state.permissions("guest", NOW).is_empty());
        assert_eq!(
            state.accept("guest", "other@example.invalid", &token, NOW),
            Err(DENIED)
        );
        assert_eq!(state.accept(STAFF, MAIL, &token, NOW), Err(DENIED));
        assert!(state.accept("guest", MAIL, &token, NOW).unwrap());
        let replay = state.snapshot(NOW);
        assert!(!state.accept("guest", MAIL, &token, NOW).unwrap());
        assert_eq!(replay, state.snapshot(NOW));
        assert_eq!(state.accept("other", MAIL, &token, NOW), Err(DENIED));
        assert!(state.invitations.is_empty());
        assert!(!state.permissions("guest", NOW).contains(MANAGE));
        assert_eq!(
            state.mutate(
                "guest",
                json!({"action":"member","subject":"guest","role":OWNER,"groups":[]}),
                NOW
            ),
            Err(DENIED)
        );
        state
            .mutate(
                STAFF,
                json!({"action":"member","subject":"guest","role":"support","groups":[]}),
                NOW,
            )
            .unwrap();
        state.accept("guest", MAIL, &token, NOW).unwrap();
        assert!(
            !state
                .permissions("guest", NOW)
                .contains("operator.config.write")
        );
        state
            .mutate(STAFF, json!({"action":"remove","subject":"guest"}), NOW)
            .unwrap();
        assert!(state.permissions("guest", NOW).is_empty());
        assert_eq!(state.accept("guest", MAIL, &token, NOW), Err(DENIED));
        assert!(state.audit.iter().all(|e| e.target != MAIL));
    }

    #[test]
    fn resend_replaces_the_token_and_revocation_and_expiry_are_final() {
        let mut state = start();
        let token = invite(&mut state, "finance");
        assert_eq!(
            state.mutate(
                STAFF,
                json!({"action":"invite","email":MAIL.to_uppercase(),"role":"finance"}),
                NOW
            ),
            Err(CONFLICT)
        );
        let id = state.snapshot(NOW)["invitations"][0]["id"].clone();
        let resend = state
            .mutate(STAFF, json!({"action":"resend","id":id}), NOW + 1)
            .unwrap();
        let replacement = resend["token"].as_str().unwrap();
        assert_ne!(replacement, token);
        assert_eq!(state.accept("guest", MAIL, &token, NOW + 1), Err(DENIED));
        state
            .mutate(STAFF, json!({"action":"revokeInvite","id":id}), NOW + 2)
            .unwrap();
        assert_eq!(
            state.accept("guest", MAIL, replacement, NOW + 3),
            Err(DENIED)
        );
        let fresh = invite(&mut state, "support");
        assert_eq!(
            state.accept("guest", MAIL, &fresh, NOW + INVITE_TTL),
            Err(DENIED)
        );
        assert_eq!(state.snapshot(NOW + INVITE_TTL)["invitations"], json!([]));
    }

    #[test]
    fn owner_recovery_and_revocations_are_not_affected_by_pending_invitations() {
        let mut state = start();
        let token = invite(&mut state, OWNER);
        for action in [
            json!({"action":"member","subject":STAFF,"role":"finance","groups":[]}),
            json!({"action":"remove","subject":STAFF}),
        ] {
            assert_eq!(state.mutate(STAFF, action, NOW), Err(CONFLICT));
        }
        state.accept("second", MAIL, &token, NOW).unwrap();
        let pending = state
            .mutate(
                STAFF,
                json!({"action":"invite","email":"new@example.invalid","role":"support"}),
                NOW,
            )
            .unwrap();
        state
            .mutate("second", json!({"action":"remove","subject":STAFF}), NOW)
            .unwrap();
        assert_eq!(
            state.accept(
                "third",
                "new@example.invalid",
                pending["token"].as_str().unwrap(),
                NOW
            ),
            Err(DENIED)
        );
        assert_eq!(
            state.mutate("second", json!({"action":"remove","subject":"second"}), NOW),
            Err(CONFLICT)
        );
    }

    #[test]
    fn group_denies_override_direct_and_inherited_grants_until_removed() {
        let mut state = start();
        let role = json!({"action":"role","id":"no-pay","name":"No billing writes","permissions":["operator.instances.read"],"deny":["operator.billing.write"]});
        state.mutate(STAFF, role.clone(), NOW).unwrap();
        let token = invite(&mut state, "no-pay");
        state.mutate(STAFF, role, NOW).unwrap();
        assert_eq!(state.accept("guest", MAIL, &token, NOW), Err(DENIED));
        let token = invite(&mut state, "finance");
        state.accept("guest", MAIL, &token, NOW).unwrap();
        state
            .mutate(
                STAFF,
                json!({"action":"group","id":"restricted","name":"Restricted","role":"no-pay"}),
                NOW,
            )
            .unwrap();
        state.mutate(STAFF,json!({"action":"member","subject":"guest","role":"finance","groups":["restricted"],"expiresAt":NOW+100}),NOW).unwrap();
        let grants = state.permissions("guest", NOW);
        assert!(grants.contains("operator.instances.read"));
        assert!(!grants.contains("operator.billing.write"));
        assert!(state.permissions("guest", NOW + 100).is_empty());
        assert_eq!(
            state.mutate(STAFF, json!({"action":"removeRole","id":"no-pay"}), NOW),
            Err(CONFLICT)
        );
        state
            .mutate(
                STAFF,
                json!({"action":"removeGroup","id":"restricted"}),
                NOW,
            )
            .unwrap();
        assert!(
            state
                .permissions("guest", NOW)
                .contains("operator.billing.write")
        );
        state
            .mutate(STAFF, json!({"action":"removeRole","id":"no-pay"}), NOW)
            .unwrap();
        assert!(
            !state
                .permissions("guest", NOW)
                .contains("operator.instances.read")
        );
    }

    #[test]
    fn temporary_or_group_membership_never_starts_viewer_sessions() {
        let mut state = start();
        state
            .mutate(
                STAFF,
                json!({"action":"role","id":"viewer","name":"Viewer","permissions":[VIEWER]}),
                NOW,
            )
            .unwrap();
        let invitation = state
            .mutate(
                STAFF,
                json!({"action":"invite","email":MAIL,"role":"viewer","expiresAt":NOW+60}),
                NOW,
            )
            .unwrap();
        state
            .accept("guest", MAIL, invitation["token"].as_str().unwrap(), NOW)
            .unwrap();
        assert_eq!(state.subjects(NOW), [STAFF]);
        assert!(state.permissions("guest", NOW + 60).is_empty());
        state
            .mutate(
                STAFF,
                json!({"action":"member","subject":"guest","role":"viewer","groups":[]}),
                NOW,
            )
            .unwrap();
        assert_eq!(state.subjects(NOW), [STAFF, "guest"]);
        state
            .mutate(
                STAFF,
                json!({"action":"group","id":"view","name":"View","role":"viewer"}),
                NOW,
            )
            .unwrap();
        state
            .mutate(
                STAFF,
                json!({"action":"member","subject":"guest","role":"support","groups":["view"]}),
                NOW,
            )
            .unwrap();
        assert_eq!(state.subjects(NOW), [STAFF]);
    }

    #[test]
    fn suspension_is_immediate_and_reactivation_does_not_restore_pending_invites() {
        let mut state = start();
        assert_eq!(
            state.mutate(STAFF, json!({"action":"suspend","subject":STAFF}), NOW),
            Err(CONFLICT)
        );
        assert_eq!(
            state.mutate(
                STAFF,
                json!({"action":"invite","email":MAIL,"role":OWNER,"expiresAt":NOW+100}),
                NOW
            ),
            Err(BAD)
        );
        let token = invite(&mut state, OWNER);
        state.accept("second", MAIL, &token, NOW).unwrap();
        assert_eq!(state.mutate(STAFF,json!({"action":"member","subject":"second","role":OWNER,"groups":[],"expiresAt":NOW+100}),NOW),Err(BAD));
        let pending = state
            .mutate(
                "second",
                json!({"action":"invite","email":"new@example.invalid","role":"support"}),
                NOW,
            )
            .unwrap();
        state
            .mutate(STAFF, json!({"action":"suspend","subject":"second"}), NOW)
            .unwrap();
        assert_eq!(state.subjects(NOW), [STAFF]);
        assert!(state.permissions("second", NOW).is_empty());
        assert_eq!(
            state.mutate(STAFF, json!({"action":"remove","subject":STAFF}), NOW),
            Err(CONFLICT)
        );
        assert_eq!(
            state.mutate(
                "second",
                json!({"action":"reactivate","subject":"second"}),
                NOW
            ),
            Err(DENIED)
        );
        assert_eq!(state.accept("second", MAIL, &token, NOW), Err(DENIED));
        state
            .mutate(
                STAFF,
                json!({"action":"reactivate","subject":"second"}),
                NOW,
            )
            .unwrap();
        assert!(state.permissions("second", NOW).contains(MANAGE));
        assert_eq!(
            state.accept(
                "third",
                "new@example.invalid",
                pending["token"].as_str().unwrap(),
                NOW
            ),
            Err(DENIED)
        );
        let saved = serde_json::to_value(&state).unwrap();
        assert!(serde_json::from_value::<State>(saved).is_ok());
    }

    #[test]
    fn invalid_documents_cannot_grant_access_or_hide_a_deny() {
        let mut state = start();
        state.mutate(STAFF,json!({"action":"role","id":"policy","name":"Limits","permissions":[],"deny":["operator.instances.write"]}),NOW).unwrap();
        state
            .mutate(
                STAFF,
                json!({"action":"group","id":"ops","name":"Operations","role":"policy"}),
                NOW,
            )
            .unwrap();
        state
            .mutate(
                STAFF,
                json!({"action":"role","id":"policy","name":"Limits edited","permissions":[]}),
                NOW,
            )
            .unwrap();
        assert!(
            state.roles["policy"]
                .deny
                .contains("operator.instances.write")
        );
        let valid = serde_json::to_value(&state).unwrap();
        assert!(serde_json::from_value::<State>(valid.clone()).is_ok());
        for (path, value) in [
            (format!("/members/{STAFF}/suspended"), json!(true)),
            (format!("/members/{STAFF}/groups"), json!(["missing"])),
            ("/groups/ops/role".into(), json!("owner")),
            ("/roles/policy/permissions".into(), json!([CONSOLE, MANAGE])),
            (
                "/roles/policy/permissions".into(),
                json!([CONSOLE, "unknown.action"]),
            ),
            ("/roles/policy/deny".into(), json!([CONSOLE])),
            ("/members".into(), json!({})),
        ] {
            let mut corrupted = valid.clone();
            *corrupted.pointer_mut(&path).unwrap() = value;
            assert!(serde_json::from_value::<State>(corrupted).is_err());
        }
    }

    #[test]
    fn service_account_token_rotates_without_staff_grants_or_public_secrets() {
        let mut state = start();
        let create = json!({"action":"service","id":"report","name":"Report","permissions":SERVICE_SCOPES,"expiresAt":NOW+SERVICE_TTL});
        assert_eq!(state.mutate("unknown", create.clone(), NOW), Err(DENIED));
        let issued = state.mutate(STAFF, create.clone(), NOW).unwrap();
        assert_eq!(state.mutate(STAFF, create, NOW), Err(CONFLICT));
        let token = issued["token"].as_str().unwrap();
        assert_eq!(token.len(), SERVICE_PREFIX.len() + 64);
        assert!(token.starts_with(SERVICE_PREFIX));
        let expected = (
            String::from("report"),
            SERVICE_SCOPES
                .iter()
                .map(|s| s.to_string())
                .collect::<Grants>(),
        );
        assert_eq!(state.service(token, NOW), Some(expected.clone()));
        assert!(state.service(token, NOW - 1).is_none());
        assert!(state.service(token, NOW + SERVICE_TTL).is_none());
        assert!(state.service(&token[SERVICE_PREFIX.len()..], NOW).is_none());
        assert!(state.permissions("report", NOW).is_empty());
        assert_eq!(state.subjects(NOW), [STAFF]);
        let snapshot = state.snapshot(NOW);
        assert_eq!(snapshot["services"][0]["id"], "report");
        assert!(!snapshot.to_string().contains("token_hash"));
        let stored = serde_json::to_string(&state).unwrap();
        assert!(!stored.contains(token));
        let mut restored: State = serde_json::from_str(&stored).unwrap();
        assert_eq!(restored.service(token, NOW), Some(expected.clone()));
        let rotated = restored
            .mutate(
                STAFF,
                json!({"action":"rotateService","id":"report","expiresAt":NOW+60}),
                NOW + 1,
            )
            .unwrap();
        let next = rotated["token"].as_str().unwrap();
        assert!(restored.service(token, NOW + 1).is_none());
        assert_eq!(restored.service(next, NOW + 1), Some(expected));
        restored
            .mutate(
                STAFF,
                json!({"action":"removeService","id":"report"}),
                NOW + 2,
            )
            .unwrap();
        assert!(restored.service(next, NOW + 2).is_none());
        assert!(
            restored.snapshot(NOW + 2)["services"]
                .as_array()
                .unwrap()
                .is_empty()
        );
        assert_eq!(
            restored
                .audit
                .iter()
                .map(|e| e.action.as_str())
                .collect::<Vec<_>>(),
            ["removeService", "rotateService", "service"]
        );
    }

    #[test]
    fn service_scope_and_maximum_lifetime_are_validated_on_issue_rotation_and_load() {
        let mut legacy = serde_json::to_value(start()).unwrap();
        legacy.as_object_mut().unwrap().remove("services");
        let mut state: State = serde_json::from_value(legacy).unwrap();
        for grants in [
            json!([]),
            json!([MANAGE]),
            json!([REVEAL]),
            json!([VIEWER]),
            json!([CONSOLE]),
            json!(["operator.billing.write"]),
            json!(["operator.billing.read", "operator.billing.read"]),
        ] {
            let cmd = json!({"action":"service","id":"test","name":"Test","permissions":grants,"expiresAt":NOW+3600});
            assert_eq!(state.mutate(STAFF, cmd, NOW), Err(BAD));
        }
        let create = json!({"action":"service","id":"test","name":"Test","permissions":["operator.instances.read"],"expiresAt":NOW+3600});
        for deadline in [NOW, NOW - 1, NOW + SERVICE_TTL + 1, i64::MAX] {
            let mut cmd = create.clone();
            cmd["expiresAt"] = json!(deadline);
            assert_eq!(state.mutate(STAFF, cmd, NOW), Err(BAD));
        }
        let issue = state.mutate(STAFF, create, NOW).unwrap();
        assert_eq!(
            state.mutate(
                STAFF,
                json!({"action":"rotateService","id":"test","expiresAt":NOW+SERVICE_TTL+1}),
                NOW
            ),
            Err(BAD)
        );
        assert!(
            state
                .service(issue["token"].as_str().unwrap(), NOW)
                .is_some()
        );
        let serialized = serde_json::to_value(&state).unwrap();
        for (key, value) in [
            ("expires_at", json!(NOW + SERVICE_TTL + 1)),
            ("permissions", json!([VIEWER])),
            ("role", json!("owner")),
        ] {
            let mut corrupted = serialized.clone();
            corrupted["services"]["test"][key] = value;
            assert!(serde_json::from_value::<State>(corrupted).is_err());
        }
    }
}
