using System.Data.Common;
using CMPlus.Application.Features.Wbs.Queries.GetWbsTree;
using CMPlus.Domain.Entities;
using CMPlus.Infrastructure.Persistence;
using CMPlus.Infrastructure.Persistence.Configurations;
using Microsoft.Data.Sqlite;
using Microsoft.EntityFrameworkCore;
using Microsoft.EntityFrameworkCore.Diagnostics;

namespace CMPlus.Integration.Tests.Persistence;

/// <summary>
/// S4-BE-01 early sanity check at the DoD's volume (5,000 nodes, 10,000 activities): the read issues a
/// constant number of queries, never one per node - see <see cref="WbsTreeReader"/>'s remarks - and
/// <see cref="WbsTreeBuilder"/> nests all of it. It is NOT a proof of the P95 &lt; 100 ms DoD: index usage
/// is S4-DB-01's job against a real MSSQL container, and the measurement is S4-QA-01's
/// (<c>tests/perf/wbs-tree.k6.js</c>).
///
/// <para>It counts the queries instead of timing them. On the InMemory provider this test used before,
/// the reader's one aggregate is itself a nested loop over activities and nodes, so it took about as long
/// as a query per node would, and passed or failed with the speed of the CI runner.</para>
/// </summary>
public class WbsTreeReaderPerformanceTests
{
    /// <summary>Creates only the two tables the reader uses, with the production configurations. The
    /// whole schema has column types Sqlite cannot parse - same split as
    /// <c>BaselineActivationOrderingSqliteTests</c>.</summary>
    private sealed class WbsSchemaOnlyDbContext(DbContextOptions<WbsSchemaOnlyDbContext> options) : DbContext(options)
    {
        protected override void OnModelCreating(ModelBuilder modelBuilder)
        {
            base.OnModelCreating(modelBuilder);
            modelBuilder.ApplyConfiguration(new WBSNodeConfiguration());
            modelBuilder.ApplyConfiguration(new ActivityConfiguration());
        }
    }

    private sealed class QueryCounter : DbCommandInterceptor
    {
        public int Count { get; private set; }

        public override InterceptionResult<DbDataReader> ReaderExecuting(
            DbCommand command, CommandEventData eventData, InterceptionResult<DbDataReader> result)
        {
            Count++;
            return result;
        }

        public override ValueTask<InterceptionResult<DbDataReader>> ReaderExecutingAsync(
            DbCommand command, CommandEventData eventData, InterceptionResult<DbDataReader> result,
            CancellationToken cancellationToken = default)
        {
            Count++;
            return ValueTask.FromResult(result);
        }
    }

    private static CmPlusDbContext CreateContext(
        SqliteConnection connection, FakeTenantProvider tenantProvider, params IInterceptor[] interceptors)
    {
        var options = new DbContextOptionsBuilder<CmPlusDbContext>()
            .UseSqlite(connection)
            .AddInterceptors(interceptors)
            .Options;

        return new CmPlusDbContext(options, tenantProvider);
    }

    [Fact]
    public async Task GetNodesWithActivityCountsAsync_Issues_Two_Queries_At_5000_Nodes_10000_Activities()
    {
        var tenantId = Guid.NewGuid();
        var projectId = Guid.NewGuid();
        var tenantProvider = new FakeTenantProvider(tenantId);

        using var connection = new SqliteConnection("DataSource=:memory:");
        await connection.OpenAsync();
        var schemaOptions = new DbContextOptionsBuilder<WbsSchemaOnlyDbContext>().UseSqlite(connection).Options;
        await using (var schemaContext = new WbsSchemaOnlyDbContext(schemaOptions))
        {
            await schemaContext.Database.EnsureCreatedAsync();
        }

        // EF stores a decimal as text in Sqlite, and CK_WBSNodes_WeightPercentage compares it with numbers.
        await using (var command = connection.CreateCommand())
        {
            command.CommandText = "PRAGMA ignore_check_constraints = ON;";
            await command.ExecuteNonQueryAsync();
        }

        // Shape: 1 root + 50 branch nodes under it + 5,000 leaf nodes (100 per branch) = 5,051 WBS
        // nodes total - at least the docs/10 "5,000 node" DoD volume, and a genuine two-level tree
        // (not a single flat level), so WbsTreeBuilder's recursion-free nesting is actually exercised
        // across more than one depth. Exactly 2 activities per leaf = 10,000 activities total,
        // matching the "10,000 activity" half of the combined DoD volume.
        const int branchCount = 50;
        const int leavesPerBranch = 100;
        var wbsNodes = new List<WBSNode>();
        var activities = new List<Activity>();

        var root = new WBSNode(tenantId, projectId, "0", "Project Root", 100m);
        wbsNodes.Add(root);

        for (var b = 0; b < branchCount; b++)
        {
            var branch = new WBSNode(tenantId, projectId, $"{b:D2}", $"Branch {b}", 100m / branchCount, root.Id);
            wbsNodes.Add(branch);

            for (var l = 0; l < leavesPerBranch; l++)
            {
                var leaf = new WBSNode(tenantId, projectId, $"{b:D2}.{l:D3}", $"Leaf {b}-{l}", 100m / leavesPerBranch, branch.Id);
                wbsNodes.Add(leaf);

                activities.Add(new Activity(
                    tenantId, leaf.Id, $"A-{b:D2}-{l:D3}-1", "Activity 1",
                    DateTimeOffset.UtcNow, DateTimeOffset.UtcNow.AddDays(5), 5, 10_000m));
                activities.Add(new Activity(
                    tenantId, leaf.Id, $"A-{b:D2}-{l:D3}-2", "Activity 2",
                    DateTimeOffset.UtcNow, DateTimeOffset.UtcNow.AddDays(5), 5, 15_000m));
            }
        }

        var expectedNodeCount = 1 + branchCount + (branchCount * leavesPerBranch);
        var expectedLeafCount = branchCount * leavesPerBranch;
        Assert.Equal(5_051, expectedNodeCount);
        Assert.Equal(wbsNodes.Count, expectedNodeCount);
        Assert.Equal(10_000, activities.Count);

        using (var seedContext = CreateContext(connection, tenantProvider))
        {
            seedContext.ChangeTracker.AutoDetectChangesEnabled = false;
            seedContext.WBSNodes.AddRange(wbsNodes);
            seedContext.Activities.AddRange(activities);
            await seedContext.SaveChangesAsync();
        }

        var queries = new QueryCounter();
        using var readContext = CreateContext(connection, tenantProvider, queries);
        var reader = new WbsTreeReader(readContext);

        var flatNodes = await reader.GetNodesWithActivityCountsAsync(projectId, CancellationToken.None);
        var tree = WbsTreeBuilder.Build(projectId, flatNodes);

        // The nodes, and one aggregate of all their activities. A query per node would be 5,052.
        Assert.Equal(2, queries.Count);
        Assert.Equal(expectedNodeCount, flatNodes.Count);
        Assert.Equal(expectedLeafCount, flatNodes.Count(n => n.ActivityCount == 2)); // every leaf carries exactly 2 activities
        var rootDto = Assert.Single(tree.RootNodes);
        Assert.Equal(branchCount, rootDto.Children.Count);
        Assert.Equal(leavesPerBranch, rootDto.Children[0].Children.Count);
        Assert.Contains(rootDto.Children.SelectMany(b => b.Children), leaf => leaf.ActivityCount == 2);
    }
}
