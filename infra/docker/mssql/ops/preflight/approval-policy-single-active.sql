-- Rows this returns would make Sprint15_ApprovalPolicy_SplitSingleActiveIndex fail (ADR-0021): two active
-- tenant-wide policies for one document type. What the result means and how to repair it:
-- artifacts/migrations/20260811_sprint15_approvalpolicy_split_singleactive_index.PREFLIGHT.sql
SET NOCOUNT ON;
IF OBJECT_ID(N'dbo.ApprovalPolicies') IS NOT NULL
    SELECT p.TenantId, p.DocumentType, COUNT(*) AS ActiveVersionCount
    FROM dbo.ApprovalPolicies AS p
    WHERE p.IsActive = 1 AND p.ProjectId IS NULL
    GROUP BY p.TenantId, p.DocumentType
    HAVING COUNT(*) > 1;
