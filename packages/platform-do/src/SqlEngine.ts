import { Context, Effect, Layer, Predicate, Schema } from "effect";

import { DoLogError } from "./codec.ts";

export const SqlValueSchema = Schema.Union([
	Schema.String,
	Schema.Finite,
	Schema.Uint8Array,
	Schema.Null,
]);

export type SqlValue = typeof SqlValueSchema.Type;

export const SqlRowSchema = Schema.Record(Schema.String, SqlValueSchema);

export type SqlRow = typeof SqlRowSchema.Type;

export interface SqlStatement {
	readonly query: string;
	readonly params?: ReadonlyArray<SqlValue>;
}

export interface DoSqlCursorLike {
	readonly toArray: () => ReadonlyArray<SqlRow>;
}

export interface DoSqlStorageLike {
	readonly exec: (
		query: string,
		...bindings: ReadonlyArray<SqlValue>
	) => DoSqlCursorLike;
}

export interface DoTransactionSyncLike {
	readonly transactionSync: <A>(closure: () => A) => A;
}

const errorMessage = (cause: Error | string): string =>
	Predicate.isError(cause) ? cause.message : cause;

const sqlFailure = (operation: string, cause: Error | string): DoLogError =>
	new DoLogError({
		message: `${operation}: ${errorMessage(cause)}`,
		cause,
	});

const coerceError = (
	cause: Error | string | number | boolean | null
): Error | string => (Predicate.isError(cause) ? cause : String(cause));

const executeStatements = (
	sql: DoSqlStorageLike,
	statements: ReadonlyArray<SqlStatement>
) => {
	for (const statement of statements) {
		const params = statement.params ?? [];
		sql.exec(statement.query, ...params).toArray();
	}
};

export class SqlEngine extends Context.Service<
	SqlEngine,
	{
		readonly exec: (
			query: string,
			params?: ReadonlyArray<SqlValue>
		) => Effect.Effect<ReadonlyArray<SqlRow>, DoLogError>;
		readonly batch: (
			statements: ReadonlyArray<SqlStatement>
		) => Effect.Effect<void, DoLogError>;
	}
>()("@supervillain/platform-do/SqlEngine") {
	static readonly fromDoStorage = (
		sql: DoSqlStorageLike,
		tx?: DoTransactionSyncLike
	): SqlEngine["Service"] =>
		SqlEngine.of({
			exec: (query, params) =>
				Effect.try({
					try: () => {
						const bindings = params ?? [];

						return sql.exec(query, ...bindings).toArray();
					},
					catch: (cause) =>
						sqlFailure(
							"sql.exec",
							Predicate.isError(cause) ? cause : coerceError(String(cause))
						),
				}).pipe(Effect.withSpan("SqlEngine.exec")),
			batch: (statements) =>
				Effect.try({
					try: () => {
						if (tx === undefined) {
							executeStatements(sql, statements);
						} else {
							tx.transactionSync(() => {
								executeStatements(sql, statements);
							});
						}
					},
					catch: (cause) =>
						sqlFailure(
							"sql.batch",
							Predicate.isError(cause) ? cause : coerceError(String(cause))
						),
				}).pipe(Effect.withSpan("SqlEngine.batch")),
		});

	static readonly make = (sql: DoSqlStorageLike, tx?: DoTransactionSyncLike) =>
		Effect.succeed(SqlEngine.fromDoStorage(sql, tx)).pipe(
			Effect.withSpan("SqlEngine.make")
		);

	static readonly layer = (
		sql: DoSqlStorageLike,
		tx?: DoTransactionSyncLike
	): Layer.Layer<SqlEngine> => Layer.effect(SqlEngine, SqlEngine.make(sql, tx));
}
