pub(super) use spitzli_storage::identity_organizations::*;

use super::installation_config::InstallationConfig;
use crate::identity::IdentityBinding;

#[async_trait::async_trait]
impl IdentityOrganizationStore for InstallationConfig {
    async fn begin_customer_invitation(
        &self,
        invite: &CustomerInvite<'_>,
    ) -> anyhow::Result<CustomerInviteRecord> {
        let row = self
            .pool
            .get()
            .await?
            .query_one(
                "SELECT * FROM public.operator_begin_customer_invitation($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)",
                &[
                    &invite.key,
                    &invite.name,
                    &invite.slug,
                    &invite.email,
                    &invite.given_name,
                    &invite.family_name,
                    &invite.instance,
                    &invite.issuer,
                    &invite.request_id,
                    &invite.actor.issuer(),
                    &invite.actor.subject(),
                ],
            )
            .await?;
        Ok(CustomerInviteRecord {
            status: row.try_get(0)?,
            id: row.try_get(1)?,
            external_id: row.try_get(2)?,
            subject: row.try_get(3)?,
        })
    }

    async fn finish_customer_invitation(
        &self,
        invite: &CustomerInvite<'_>,
        outcome: Result<(&str, &str), &str>,
    ) -> anyhow::Result<String> {
        let (external_id, subject, failure) = match outcome {
            Ok((external_id, subject)) => (Some(external_id), Some(subject), None),
            Err(failure) => (None, None, Some(failure)),
        };
        Ok(self
            .pool
            .get()
            .await?
            .query_one(
                "SELECT public.operator_finish_customer_invitation($1,$2,$3,$4,$5,$6,$7)",
                &[
                    &invite.key,
                    &external_id,
                    &subject,
                    &invite.request_id,
                    &invite.actor.issuer(),
                    &invite.actor.subject(),
                    &failure,
                ],
            )
            .await?
            .try_get(0)?)
    }

    async fn expire_customer_invitations(&self, request_id: &str) -> anyhow::Result<i64> {
        Ok(self
            .pool
            .get()
            .await?
            .query_one(
                "SELECT public.expire_customer_invitations($1)",
                &[&request_id],
            )
            .await?
            .try_get(0)?)
    }

    async fn customer_invitations(
        &self,
        before: Option<i64>,
        request_id: &str,
    ) -> anyhow::Result<serde_json::Value> {
        Ok(self
            .pool
            .get()
            .await?
            .query_one(
                "SELECT public.operator_list_customer_invitations($1,$2)",
                &[&before, &request_id],
            )
            .await?
            .try_get(0)?)
    }

    async fn customer_invitation(&self, id: i64) -> anyhow::Result<Option<StoredInvitation>> {
        let row = self
            .pool
            .get()
            .await?
            .query_opt(
                "SELECT * FROM public.operator_read_customer_invitation($1)",
                &[&id],
            )
            .await?;
        row.map(|row| {
            Ok(StoredInvitation {
                key: row.try_get(0)?,
                name: row.try_get(1)?,
                slug: row.try_get(2)?,
                email: row.try_get(3)?,
                given_name: row.try_get(4)?,
                family_name: row.try_get(5)?,
                state: row.try_get(6)?,
            })
        })
        .transpose()
    }

    async fn revoke_customer_invitation(
        &self,
        id: i64,
        request_id: &str,
        actor: &IdentityBinding<'_>,
        instance: &str,
        issuer: &str,
        deliberate: bool,
    ) -> anyhow::Result<RevokedInvitation> {
        let row = self
            .pool
            .get()
            .await?
            .query_one(
                "SELECT * FROM public.operator_revoke_customer_invitation($1,$2,$3,$4,$5,$6,$7)",
                &[
                    &id,
                    &request_id,
                    &actor.issuer(),
                    &actor.subject(),
                    &instance,
                    &issuer,
                    &deliberate,
                ],
            )
            .await?;
        Ok(RevokedInvitation {
            status: row.try_get(0)?,
            cleanup: row.try_get(2)?,
            blocker: row.try_get(4)?,
        })
    }

    async fn reconcile_customer_invitation(
        &self,
        id: i64,
        request_id: &str,
        actor: &IdentityBinding<'_>,
        instance: &str,
        issuer: &str,
    ) -> anyhow::Result<bool> {
        Ok(self
            .pool
            .get()
            .await?
            .query_one(
                "SELECT public.operator_reconcile_customer_invitation($1,$2,$3,$4,$5,$6)",
                &[
                    &id,
                    &request_id,
                    &actor.issuer(),
                    &actor.subject(),
                    &instance,
                    &issuer,
                ],
            )
            .await?
            .try_get(0)?)
    }

    async fn claim_customer_cleanup(
        &self,
        id: i64,
        request_id: &str,
        instance: &str,
        issuer: &str,
        actor: Option<&IdentityBinding<'_>>,
    ) -> anyhow::Result<Option<CleanupLease>> {
        // A standalone statement commits before dispatch. Anchor the DB's
        // remaining time before the query, conservatively charging the entire
        // round trip (including lock waits) without relying on clock sync.
        let client = self.pool.get().await?;
        let started = std::time::Instant::now();
        client
            .query_opt(
                "SELECT operation_key,confirmed,expected_external,
                    floor(extract(epoch FROM lease_expires_at-clock_timestamp())*1000)::bigint
                 FROM public.operator_claim_customer_cleanup($1,$2,$3,$4,$5,$6)",
                &[
                    &id,
                    &request_id,
                    &instance,
                    &issuer,
                    &actor.map(|a| a.issuer()),
                    &actor.map(|a| a.subject()),
                ],
            )
            .await?
            .map(|row| {
                let remaining: i64 = row.try_get(3)?;
                Ok(CleanupLease {
                    expires_at: started + std::time::Duration::from_millis(remaining.max(0) as u64),
                    expected_external: row.try_get(2)?,
                    key: row.try_get(0)?,
                    confirmed: row.try_get(1)?,
                })
            })
            .transpose()
    }

    async fn customer_invitation_removed(
        &self,
        id: i64,
        outcome: Result<(&str, bool), &str>,
        request_id: &str,
        actor: Option<&IdentityBinding<'_>>,
        instance: &str,
        issuer: &str,
    ) -> anyhow::Result<bool> {
        let (external_id, removed, failure) = match outcome {
            Ok((external_id, removed)) => (Some(external_id), removed, None),
            Err(failure) => (None, false, Some(failure)),
        };
        Ok(self
            .pool
            .get()
            .await?
            .query_one(
                "SELECT public.operator_customer_invitation_removed($1,$2,$3,$4,$5,$6,$7,$8,$9)",
                &[
                    &id,
                    &external_id,
                    &removed,
                    &failure,
                    &request_id,
                    &actor.map(|actor| actor.issuer()),
                    &actor.map(|actor| actor.subject()),
                    &instance,
                    &issuer,
                ],
            )
            .await?
            .try_get(0)?)
    }

    async fn customer_invitation_cleanups(
        &self,
        instance: &str,
        issuer: &str,
    ) -> anyhow::Result<Vec<i64>> {
        self.pool
            .get()
            .await?
            .query(
                "SELECT invitation_id FROM public.operator_customer_invitation_cleanups($1,$2)",
                &[&instance, &issuer],
            )
            .await?
            .iter()
            .map(|row| Ok(row.try_get(0)?))
            .collect()
    }

    async fn audit_identity_account(
        &self,
        audit: &AccountAudit<'_>,
    ) -> anyhow::Result<AccountAuditResult> {
        let client = self.pool.get().await?;
        let started = std::time::Instant::now();
        let row = client
            .query_one(
                "SELECT blocker,expected_external,
                    floor(extract(epoch FROM lease_expires_at-clock_timestamp())*1000)::bigint
                 FROM public.operator_audit_identity_account($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)",
                &[
                    &audit.request_id,
                    &audit.instance,
                    &audit.issuer,
                    &audit.actor.issuer(),
                    &audit.actor.subject(),
                    &audit.operation,
                    &audit.key,
                    &audit.outcome,
                    &audit.external_id,
                    &audit.allow_verified_accounts,
                    &audit.result_code,
                ],
            )
            .await?;
        if let Some(reason) = row.try_get(0)? {
            return Ok(AccountAuditResult::Blocked(reason));
        }
        if let Some(remaining) = row.try_get::<_, Option<i64>>(2)? {
            return Ok(AccountAuditResult::Claimed(CleanupLease {
                expires_at: started + std::time::Duration::from_millis(remaining.max(0) as u64),
                expected_external: row.try_get(1)?,
                key: audit.key.to_owned(),
                confirmed: audit.allow_verified_accounts,
            }));
        }
        Ok(AccountAuditResult::Recorded)
    }

    async fn identity_organization_binding(
        &self,
        organization: i64,
    ) -> anyhow::Result<Option<OrganizationBinding>> {
        let row = self
            .pool
            .get()
            .await?
            .query_opt(
                "SELECT revision,state,provider_instance,issuer,external_id,external_name
                 FROM public.read_identity_organization_binding($1)",
                &[&organization],
            )
            .await?;
        row.map(|row| {
            Ok(OrganizationBinding {
                revision: row.try_get("revision")?,
                state: row.try_get("state")?,
                provider_instance: row.try_get("provider_instance")?,
                issuer: row.try_get("issuer")?,
                external_id: row.try_get("external_id")?,
                external_name: row.try_get("external_name")?,
            })
        })
        .transpose()
    }

    async fn begin_identity_organization_binding(
        &self,
        write: &BindingWrite<'_>,
        intent: BindingIntent<'_>,
        new_key: &str,
    ) -> anyhow::Result<BindingDecision<PendingOrganization>> {
        let (operation, external_id) = match intent {
            BindingIntent::Link(id) => ("link", Some(id)),
            BindingIntent::Provision => ("provision", None),
            BindingIntent::Reconcile => ("reconcile", None),
        };
        let row = self
            .pool
            .get()
            .await?
            .query_one(
                "SELECT status,provisioning_key,proposed_name,operation,target_id
             FROM public.begin_scoped_identity_organization_binding($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)",
                &[
                    &write.organization,
                    &write.revision,
                    &write.instance,
                    &write.issuer,
                    &operation,
                    &external_id,
                    &new_key,
                    &write.request_id,
                    &write.actor.issuer(),
                    &write.actor.subject(),
                    &write.allowed_ids,
                    &write.allow_provisioning,
                ],
            )
            .await?;
        Ok(match row.try_get::<_, &str>("status")? {
            "missing" => BindingDecision::Missing,
            "stale" => BindingDecision::Stale,
            "conflict" => BindingDecision::Conflict,
            "denied" => BindingDecision::Denied,
            "managed" => BindingDecision::Managed,
            "pending" => BindingDecision::Accepted(match row.try_get::<_, &str>("operation")? {
                "link" => PendingOrganization::Link {
                    external_id: row.try_get("target_id")?,
                },
                "provision" => PendingOrganization::Provision {
                    key: row.try_get("provisioning_key")?,
                    name: row.try_get("proposed_name")?,
                },
                _ => anyhow::bail!("invalid identity organization binding operation"),
            }),
            _ => anyhow::bail!("invalid identity organization binding status"),
        })
    }

    async fn finish_identity_organization_binding(
        &self,
        organization: i64,
        request_id: &str,
        result: BindingResult<'_>,
    ) -> anyhow::Result<BindingDecision<()>> {
        let (outcome, external_id, name) = match result {
            BindingResult::Applied { external_id, name } => {
                ("applied", Some(external_id), Some(name))
            }
            BindingResult::Rejected => ("rejected", None, None),
            BindingResult::Unknown => ("unknown", None, None),
        };
        let row = self
            .pool
            .get()
            .await?
            .query_one(
                "SELECT public.finish_identity_organization_binding($1,$2,$3,$4,$5)",
                &[&organization, &request_id, &outcome, &external_id, &name],
            )
            .await?;
        Ok(match row.try_get::<_, &str>(0)? {
            "missing" => BindingDecision::Missing,
            "stale" => BindingDecision::Stale,
            "conflict" => BindingDecision::Conflict,
            "applied" | "rejected" | "unknown" => BindingDecision::Accepted(()),
            _ => anyhow::bail!("invalid identity organization binding result"),
        })
    }

    async fn detach_identity_organization_binding(
        &self,
        write: &BindingWrite<'_>,
    ) -> anyhow::Result<BindingDecision<()>> {
        let row = self
            .pool
            .get()
            .await?
            .query_one(
                "SELECT public.detach_identity_organization_binding($1,$2,$3,$4,$5,$6,$7)",
                &[
                    &write.organization,
                    &write.revision,
                    &write.instance,
                    &write.issuer,
                    &write.request_id,
                    &write.actor.issuer(),
                    &write.actor.subject(),
                ],
            )
            .await?;
        Ok(match row.try_get::<_, &str>(0)? {
            "missing" => BindingDecision::Missing,
            "stale" => BindingDecision::Stale,
            "conflict" => BindingDecision::Conflict,
            "detached" => BindingDecision::Accepted(()),
            _ => anyhow::bail!("invalid identity organization detach result"),
        })
    }

    async fn archive_onboarded_organization(
        &self,
        archive: &OrganizationArchive<'_>,
    ) -> anyhow::Result<BindingDecision<Option<String>>> {
        let row = self
            .pool
            .get()
            .await?
            .query_one(
                "SELECT status,external_id FROM public.operator_archive_onboarded_organization($1,$2,$3,$4,$5,$6,$7)",
                &[
                    &archive.organization,
                    &archive.request_id,
                    &archive.actor.issuer(),
                    &archive.actor.subject(),
                    &archive.instance,
                    &archive.issuer,
                    &archive.expected_external_id,
                ],
            )
            .await;
        // Instances not yet deleted block archiving (migration 0062).
        let row = match row {
            Err(error) if error.code() == Some(&tokio_postgres::error::SqlState::OBJECT_IN_USE) => {
                return Ok(BindingDecision::Conflict);
            }
            row => row?,
        };
        Ok(match row.try_get::<_, &str>(0)? {
            "missing" => BindingDecision::Missing,
            "busy" | "conflict" => BindingDecision::Conflict,
            "mismatch" => BindingDecision::Stale,
            "archived" => BindingDecision::Accepted(row.try_get(1)?),
            _ => anyhow::bail!("invalid onboarded organization archive result"),
        })
    }
}
