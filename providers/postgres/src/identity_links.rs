use crate::identity::IdentityBinding;

use super::PostgresStore;

impl PostgresStore {
    /// Explicit operator action. The existing principal retains all grants and resource ownership.
    pub async fn link_identity(
        &self,
        source: IdentityBinding<'_>,
        target: IdentityBinding<'_>,
    ) -> anyhow::Result<i64> {
        anyhow::ensure!(
            source.issuer() != target.issuer(),
            "identity portability requires a different target issuer"
        );

        let mut connection = self.pool.get().await?;
        let tx = connection.transaction().await?;
        super::lock_identity_writes(&tx).await?;
        let principal: i64 = tx
            .query_opt(
                "SELECT principal FROM identities WHERE issuer=$1 AND subject=$2 FOR KEY SHARE",
                &[&source.issuer(), &source.subject()],
            )
            .await?
            .ok_or_else(|| anyhow::anyhow!("source identity is not bound to a Cloud principal"))?
            .try_get(0)?;

        let inserted = tx
            .execute(
                "INSERT INTO identities (issuer,subject,principal) VALUES ($1,$2,$3)
                 ON CONFLICT (issuer,subject) DO NOTHING",
                &[&target.issuer(), &target.subject(), &principal],
            )
            .await?;
        if inserted == 0 {
            let existing: i64 = tx
                .query_one(
                    "SELECT principal FROM identities WHERE issuer=$1 AND subject=$2 FOR KEY SHARE",
                    &[&target.issuer(), &target.subject()],
                )
                .await?
                .try_get(0)?;
            anyhow::ensure!(
                existing == principal,
                "target identity belongs to another Cloud principal"
            );
        } else {
            tx.execute(
                "INSERT INTO identity_link_audit
                    (principal,source_issuer,source_subject,target_issuer,target_subject)
                 VALUES ($1,$2,$3,$4,$5)",
                &[
                    &principal,
                    &source.issuer(),
                    &source.subject(),
                    &target.issuer(),
                    &target.subject(),
                ],
            )
            .await?;
        }
        tx.commit().await?;
        Ok(principal)
    }
}
