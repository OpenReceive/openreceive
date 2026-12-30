using System.Data;
using System.Data.Common;
using System.Diagnostics.CodeAnalysis;
using Microsoft.Data.Sqlite;
using OpenReceive.Storage;

namespace OpenReceive.Tests;

/// <summary>
/// A database that says it is MySQL and whose session is gone by the time its lock is
/// released: <c>GET_LOCK</c> is granted, the transaction runs (on an in-memory SQLite
/// connection, which only has to begin, commit and roll back), and <c>RELEASE_LOCK</c> fails
/// as a dropped connection does.
/// </summary>
public sealed class MySqlSessionThatIsGoneAtRelease : IOpenReceiveDatabase
{
    public List<string> Statements { get; } = new();

    public SqlDialect Dialect => SqlDialect.MySql;

    public async Task<DbConnection> OpenConnectionAsync(CancellationToken cancellationToken = default)
    {
        var inner = new SqliteConnection("Data Source=:memory:");
        await inner.OpenAsync(cancellationToken);
        return new Connection(inner, Statements);
    }

    private sealed class Connection(SqliteConnection inner, List<string> statements) : DbConnection
    {
        [AllowNull]
        public override string ConnectionString { get => inner.ConnectionString; set => inner.ConnectionString = value; }
        public override string Database => inner.Database;
        public override string DataSource => inner.DataSource;
        public override string ServerVersion => inner.ServerVersion;
        public override ConnectionState State => inner.State;
        public override void ChangeDatabase(string databaseName) => inner.ChangeDatabase(databaseName);
        public override void Close() => inner.Close();
        public override void Open() => inner.Open();
        protected override DbTransaction BeginDbTransaction(IsolationLevel isolationLevel) => inner.BeginTransaction(isolationLevel);
        protected override DbCommand CreateDbCommand() => new Command(inner.CreateCommand(), this, statements);

        protected override void Dispose(bool disposing)
        {
            if (disposing) inner.Dispose();
            base.Dispose(disposing);
        }
    }

    private sealed class Command(SqliteCommand inner, DbConnection owner, List<string> statements) : DbCommand
    {
        [AllowNull]
        public override string CommandText { get => inner.CommandText; set => inner.CommandText = value; }
        public override int CommandTimeout { get => inner.CommandTimeout; set => inner.CommandTimeout = value; }
        public override CommandType CommandType { get => inner.CommandType; set => inner.CommandType = value; }
        public override bool DesignTimeVisible { get => inner.DesignTimeVisible; set => inner.DesignTimeVisible = value; }
        public override UpdateRowSource UpdatedRowSource { get => inner.UpdatedRowSource; set => inner.UpdatedRowSource = value; }
        protected override DbConnection? DbConnection { get => owner; set { } }
        protected override DbParameterCollection DbParameterCollection => inner.Parameters;
        protected override DbTransaction? DbTransaction { get => inner.Transaction; set => inner.Transaction = (SqliteTransaction?)value; }
        public override void Cancel() => inner.Cancel();
        public override int ExecuteNonQuery() => inner.ExecuteNonQuery();
        public override object? ExecuteScalar() => inner.ExecuteScalar();
        public override void Prepare() => inner.Prepare();
        protected override DbParameter CreateDbParameter() => inner.CreateParameter();

        protected override DbDataReader ExecuteDbDataReader(CommandBehavior behavior)
        {
            lock (statements) statements.Add(inner.CommandText);
            if (inner.CommandText.Contains("RELEASE_LOCK", StringComparison.Ordinal)) throw new InvalidOperationException("MySQL server has gone away");
            if (inner.CommandText.Contains("GET_LOCK", StringComparison.Ordinal)) inner.CommandText = "SELECT 1 AS acquired";
            return inner.ExecuteReader(behavior);
        }

        protected override void Dispose(bool disposing)
        {
            if (disposing) inner.Dispose();
            base.Dispose(disposing);
        }
    }
}
