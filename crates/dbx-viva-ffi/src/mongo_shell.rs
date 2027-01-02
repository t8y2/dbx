//! Commands of the MongoDB shell in the editor: where they are in a text, what to ask before
//! they run, what they return, and what completes them. dbx-core decides what a command
//! means; the web client's own code, in js/mongo-shell.ts, finds the commands in a text.

use std::collections::HashMap;
use std::sync::{Mutex, PoisonError};
use std::time::{Duration, Instant};

use dbx_core::connection::AppState;
use dbx_core::db::QueryResult;
use dbx_core::models::connection::ConnectionConfig;
use dbx_core::mongo_ops;
use dbx_core::mongo_shell::{self, MongoCommand};
use dbx_core::production_safety::{is_production_database, mongo_pipeline_targets_production_database};
use dbx_core::query::connection_readonly_name;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

use crate::mongo_documents::Source;
use crate::mongo_script;
use crate::query::{QueryRequest, QueryRun, ResultSort, StatementRun};
use crate::safety::Questions;
use crate::session::{Session, Target};
use crate::statements::StatementRange;

/// The most rows of a command that has no pages.
const MOST_ROWS: usize = 100_000;

/// A command of a text, or why it is none.
#[derive(Deserialize)]
struct Written {
    text: String,
    error: Option<String>,
}

#[derive(Deserialize)]
#[serde(untagged)]
enum Read {
    Commands { commands: Vec<Written> },
    Script {},
}

struct Command {
    text: String,
    parsed: Result<MongoCommand, String>,
}

/// The commands of a text. Those of a script are the ones it calls when it runs, which it
/// does without a server: it never sees a result.
fn commands(text: &str) -> Result<(Vec<Command>, bool), String> {
    let (written, script) = match mongo_script::call("commands", &json!({ "text": text }))? {
        Read::Commands { commands } => (commands, false),
        Read::Script {} => {
            let calls: Vec<String> = mongo_script::call_alone("record", &json!({ "text": text }))?;
            (calls.into_iter().map(|text| Written { text, error: None }).collect(), true)
        }
    };
    if written.is_empty() {
        return Err("Enter a MongoDB command".into());
    }
    let parse = |Written { text, error }| {
        let parsed = error.map_or_else(|| mongo_shell::parse(&text), Err);
        Command { text, parsed }
    };
    Ok((written.into_iter().map(parse).collect(), script))
}

/// Places in a text that are counted in UTF-16 units and in order, in bytes.
pub(crate) fn byte_places(text: &str, places: impl Iterator<Item = usize>) -> Vec<usize> {
    let mut places = places.peekable();
    let mut bytes = Vec::new();
    let mut units = 0;
    for (at, letter) in text.char_indices().chain([(text.len(), '\0')]) {
        while places.next_if(|&place| place <= units).is_some() {
            bytes.push(at);
        }
        units += letter.len_utf16();
    }
    bytes
}

/// Where the commands of a text are.
pub(crate) fn ranges(text: &str) -> Result<Vec<StatementRange>, String> {
    let found: Vec<(usize, usize)> = mongo_script::call("ranges", &json!({ "text": text }))?;
    let bytes = byte_places(text, found.iter().flat_map(|&(from, to)| [from, to]));
    let range = |ends: &[usize]| {
        let (start, end) = (ends[0], ends[1]);
        let rest = &text[end..];
        let after = rest.trim_start();
        let delimited = if after.starts_with(';') { end + rest.len() - after.len() + 1 } else { end };
        StatementRange { start, end, delimited }
    };
    Ok(bytes.chunks_exact(2).map(range).collect())
}

/// The name of a command that changes the schema, as the web client has it.
fn schema_change(command: &MongoCommand) -> Option<&'static str> {
    match command {
        MongoCommand::InDatabase { command, .. } => schema_change(command),
        MongoCommand::CreateIndex { .. } => Some("createIndex"),
        MongoCommand::DropIndexes { single: true, .. } => Some("dropIndex"),
        MongoCommand::DropIndexes { .. } => Some("dropIndexes"),
        MongoCommand::DropCollection { .. } => Some("dropCollection"),
        MongoCommand::CreateUser { .. } => Some("createUser"),
        _ => None,
    }
}

/// What to ask before a text runs. The web client asks about read-only and production
/// connections alone; a command that changes all documents, or drops them, is asked about
/// here as well, as SQL that deletes is.
pub(crate) fn questions(
    connection: &ConnectionConfig,
    database: &str,
    text: &str,
    again: bool,
    confirms: bool,
    blocks: bool,
) -> Questions {
    // What cannot be read does not run either, and says so then.
    let Ok((commands, script)) = commands(text) else { return Questions::default() };
    let mut questions = Questions::default();
    let mut database = database.to_string();
    // What a script calls when it runs may be other than what it called now.
    questions.read_only = script;
    questions.production = script && is_production_database(connection, &database);
    for command in commands.iter().filter_map(|command| command.parsed.as_ref().ok()) {
        if let MongoCommand::Use { database: next } = command {
            database.clone_from(next);
            continue;
        }
        let (target, command) = match command {
            MongoCommand::InDatabase { database, command } => (database, &**command),
            command => (&database, command),
        };
        if !command.is_mutating() {
            continue;
        }
        questions.read_only = true;
        questions.production |= match command {
            MongoCommand::Aggregate { pipeline, .. } => {
                mongo_pipeline_targets_production_database(connection, target, pipeline)
            }
            _ => is_production_database(connection, target),
        };
        questions.dangerous |= again || command.is_dangerous() || command.has_effectively_unbounded_filter();
        if let Some(name) = schema_change(command).filter(|name| blocks && !questions.blocked.iter().any(|b| b == name))
        {
            questions.blocked.push(name.into());
        }
    }
    questions.dangerous &= confirms;
    questions
}

/// What a command of the shell adds to a statement.
#[derive(Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct MongoRun {
    /// The rows; see `Cell` in js/mongo-cells.ts.
    cells: Vec<Value>,
    /// The database it ran on, which the ones before it may have changed.
    database: String,
    /// The collection the command is about, which names its result.
    collection: Option<String>,
    /// The documents, when they can be changed where they are shown.
    documents: Option<Documents>,
    /// How many documents there are on all pages, and whether they were counted.
    total: Option<u64>,
    exact: bool,
}

#[derive(Serialize)]
struct Documents {
    /// Where they are, which getSiblingDB() may have changed for the one command.
    database: String,
    collection: String,
    documents: Vec<Value>,
    typed: Option<Vec<Value>>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct FindPage {
    skip: u64,
    limit: i64,
    logical_skip: u64,
    logical_limit: Option<u64>,
    /// The page has all that the command asks for, so nothing needs to be counted.
    whole: bool,
}

impl FindPage {
    fn total(&self, found: u64) -> u64 {
        let found = found.saturating_sub(self.logical_skip);
        self.logical_limit.map_or(found, |limit| found.min(limit))
    }
}

fn find_page(text: &str, skip: u64, limit: i64, offset: usize, size: usize) -> Result<FindPage, String> {
    let request = json!({ "text": text, "skip": skip, "limit": limit, "offset": offset, "size": size });
    mongo_script::call("findPage", &request)
}

/// What a command returned: documents, which the script makes rows of, or a result.
enum Answer {
    Documents { documents: Vec<Value>, typed: Option<Vec<Value>>, more: bool, total: Option<(u64, bool)> },
    Values { field: String, values: Vec<Value> },
    Result(Box<QueryResult>),
}

async fn answer(
    state: &AppState,
    id: &str,
    database: &str,
    command: &MongoCommand,
    page: Option<&FindPage>,
    limit: usize,
) -> Result<Answer, String> {
    macro_rules! documents {
        ($call:expr) => {{
            let found = $call.await?;
            Answer::Documents {
                more: found.total > found.documents.len() as u64,
                documents: found.documents,
                typed: found.extended_documents,
                total: None,
            }
        }};
    }
    Ok(match command {
        MongoCommand::Find { collection, filter, projection, sort, collation, .. } => {
            let page = page.ok_or("The query cannot be read")?;
            if page.limit == 0 {
                let total = Some((page.logical_limit.unwrap_or_default(), true));
                return Ok(Answer::Documents { documents: Vec::new(), typed: None, more: false, total });
            }
            let found = dbx_core::document_ops::find_documents_core_with_total(
                state,
                id,
                database,
                collection,
                page.skip,
                page.limit,
                Some(filter),
                projection.as_deref(),
                sort.as_deref(),
                collation.as_deref(),
                None,
                false,
                !page.whole,
            )
            .await?;
            let count = found.documents.len() as u64;
            if count == 0 {
                mongo_ops::ensure_collection_exists_for_query(state, id, database, collection).await?;
            }
            let before = page.skip - page.logical_skip;
            let (total, exact) =
                if page.whole { (count, true) } else { (page.total(found.total), found.total_is_exact) };
            let total = if exact { total } else { total.max(before + count) };
            let more = if exact {
                before + count < total
            } else {
                count >= page.limit as u64 && page.logical_limit.is_none_or(|limit| before + count < limit)
            };
            Answer::Documents {
                documents: found.documents,
                typed: found.extended_documents,
                more,
                total: Some((total, exact)),
            }
        }
        MongoCommand::FindExplain { collection, filter, projection, sort, collation, skip, limit, verbosity } => {
            let plan = mongo_ops::mongo_explain_find_core(
                state,
                id,
                database,
                collection,
                *skip,
                *limit,
                Some(filter),
                projection.as_deref(),
                sort.as_deref(),
                collation.as_deref(),
                verbosity,
            )
            .await?;
            Answer::Documents { documents: vec![plan], typed: None, more: false, total: None }
        }
        MongoCommand::FindOne { collection, filter, projection, options } => {
            let (projection, options) = (projection.as_deref(), options.as_deref());
            documents!(mongo_ops::mongo_find_one_core(
                state,
                id,
                database,
                collection,
                Some(filter),
                projection,
                options
            ))
        }
        MongoCommand::Aggregate { collection, pipeline, options } => {
            documents!(mongo_ops::mongo_aggregate_documents_core(
                state,
                id,
                database,
                collection,
                pipeline,
                Some(limit),
                options.as_deref()
            ))
        }
        MongoCommand::RunCommand { command_json } => {
            documents!(mongo_ops::mongo_run_command_core(state, id, database, command_json))
        }
        MongoCommand::FindOneAndUpdate { collection, filter, update, options } => {
            let options = options.as_deref();
            documents!(mongo_ops::mongo_find_one_and_update_core(
                state, id, database, collection, filter, update, options
            ))
        }
        MongoCommand::FindOneAndReplace { collection, filter, replacement, options } => {
            let options = options.as_deref();
            documents!(mongo_ops::mongo_find_one_and_replace_core(
                state,
                id,
                database,
                collection,
                filter,
                replacement,
                options
            ))
        }
        MongoCommand::FindOneAndDelete { collection, filter, options } => {
            let options = options.as_deref();
            documents!(mongo_ops::mongo_find_one_and_delete_core(state, id, database, collection, filter, options))
        }
        MongoCommand::Distinct { collection, field, filter } => {
            let found =
                mongo_ops::mongo_distinct_core(state, id, database, collection, field, filter.as_deref()).await?;
            Answer::Values { field: field.clone(), values: found.documents }
        }
        command => {
            let result = mongo_ops::execute_mongo_command_core(state, id, database, command, MOST_ROWS).await?;
            Answer::Result(Box::new(result))
        }
    })
}

/// The collection whose documents a command shows whole, so that they can be changed.
fn shows_documents(command: &MongoCommand) -> Option<&str> {
    match command {
        MongoCommand::Find { collection, projection: None, .. }
        | MongoCommand::FindOne { collection, projection: None, .. } => Some(collection),
        _ => None,
    }
}

#[derive(Deserialize)]
struct Grid {
    columns: Vec<String>,
    types: Vec<String>,
    rows: Vec<Value>,
}

/// Part of the documents that the find() of a text finds.
pub(crate) async fn read_found(
    state: &AppState,
    id: &str,
    database: &str,
    text: &str,
    offset: usize,
    size: usize,
) -> Result<Source, String> {
    let (database, command) = match mongo_shell::parse(text)? {
        MongoCommand::InDatabase { database, command } => (database, *command),
        command => (database.to_string(), command),
    };
    let MongoCommand::Find { skip, limit, .. } = &command else {
        return Err("Only the documents of a find() are read again".into());
    };
    let page = find_page(text, *skip, *limit, offset, size)?;
    match answer(state, id, &database, &command, Some(&page), size).await? {
        Answer::Documents { documents, typed, .. } => Ok(Source::new(documents, typed)),
        _ => Ok(Source::new(Vec::new(), None)),
    }
}

impl Session {
    /// Run the commands of a text one after the other. One that fails does not keep the
    /// next from running, as in the web client.
    pub(crate) fn mongo_query(&self, request: QueryRequest) -> Result<QueryRun, String> {
        let QueryRequest { target, sql, page_size, offset, sort, .. } = request;
        let (mut commands, _) = commands(&sql)?;
        let alone = commands.len() == 1;
        if let (Some(sort), [command]) = (sort, commands.as_mut_slice()) {
            let ResultSort { columns, column, direction, .. } = sort;
            let column = columns.get(column).ok_or("There is no such column")?;
            let request = json!({ "text": command.text, "column": column, "direction": direction });
            command.text = mongo_script::call("sorted", &request)?;
            command.parsed = mongo_shell::parse(&command.text);
        }
        let mut database = target.database.clone();
        let mut statements = Vec::with_capacity(commands.len());
        for Command { text, parsed } in commands {
            let started = Instant::now();
            let ran_on = database.clone();
            let writes = parsed.as_ref().is_ok_and(MongoCommand::is_mutating);
            if writes && offset > 0 {
                return Err("This command changes data. It does not run again for another page.".into());
            }
            if let Ok(MongoCommand::Use { database: next }) = &parsed {
                database.clone_from(next);
            }
            let ran = parsed.and_then(|command| {
                self.run_mongo(
                    &target.connection_id,
                    &ran_on,
                    command,
                    &text,
                    page_size.unwrap_or(MOST_ROWS),
                    offset,
                    alone,
                )
            });
            let mut statement = StatementRun {
                sql: if alone { sql.clone() } else { text.clone() },
                executed_sql: text,
                count_sql: None,
                writes,
                query: None,
                error: None,
                error_stage: None,
                mongo: Some(MongoRun { database: ran_on, ..MongoRun::default() }),
                elastic: None,
                graph: None,
            };
            match ran {
                Ok((mut result, mongo)) => {
                    result.execution_time_ms = started.elapsed().as_millis() as _;
                    // The command is its own count; see `mongo_count_found`.
                    statement.count_sql = mongo.total.map(|_| statement.sql.clone());
                    let ran_on = statement.mongo.take().unwrap_or_default().database;
                    statement.mongo = Some(MongoRun { database: ran_on, ..mongo });
                    statement.query = Some(result);
                }
                Err(error) => statement.error = Some(error),
            }
            if writes {
                self.mongo_names.forget();
            }
            statements.push(statement);
        }
        let database = (database != target.database).then_some(database);
        Ok(QueryRun { statements, database, ..Default::default() })
    }

    #[allow(clippy::too_many_arguments)]
    fn run_mongo(
        &self,
        id: &str,
        database: &str,
        command: MongoCommand,
        text: &str,
        size: usize,
        offset: usize,
        alone: bool,
    ) -> Result<(QueryResult, MongoRun), String> {
        let (database, command) = match command {
            MongoCommand::InDatabase { database, command } => (database, *command),
            command => (database.to_string(), command),
        };
        let page = match &command {
            MongoCommand::Find { skip, limit, .. } => Some(find_page(text, *skip, *limit, offset, size)?),
            _ => None,
        };
        let collection = shows_documents(&command).filter(|_| alone).map(str::to_string);
        let about =
            serde_json::to_value(&command).ok().and_then(|value| value["collection"].as_str().map(str::to_string));
        let (id, place) = (id.to_string(), database.clone());
        let answer = self.run(move |state| async move {
            if command.is_mutating()
                && let Some(name) = connection_readonly_name(&state, &id).await
            {
                return Err(format!("Read-only mode: connection '{name}' has read-only protection enabled."));
            }
            answer(&state, &id, &database, &command, page.as_ref(), size).await
        })?;
        let (request, more, total) = match &answer {
            Answer::Result(_) => (Value::Null, false, None),
            Answer::Documents { documents, typed, more, total } => {
                (json!({ "documents": documents, "typed": typed }), *more, *total)
            }
            Answer::Values { field, values } => (json!({ "documents": values, "field": field }), false, None),
        };
        let (documents, typed) = match answer {
            Answer::Result(result) => return Ok((*result, MongoRun { collection: about, ..MongoRun::default() })),
            Answer::Documents { documents, typed, .. } => (documents, typed),
            Answer::Values { values, .. } => (values, None),
        };
        let grid: Grid = mongo_script::call("result", &request)?;
        let result = QueryResult {
            affected_rows: total.map_or(documents.len() as u64, |(total, _)| total),
            truncated: more && total.is_none(), // otherwise there are pages
            has_more: more,
            column_types: grid.types,
            columns: grid.columns,
            ..mongo_ops::mongo_show_collections_query_result(Vec::new(), 1)
        };
        let named = result.columns.iter().any(|column| column == "_id");
        let mongo = MongoRun {
            collection: about,
            cells: grid.rows,
            documents: collection.filter(|_| named).map(|collection| Documents {
                database: place,
                collection,
                documents,
                typed,
            }),
            total: total.map(|(total, _)| total),
            exact: total.is_some_and(|(_, exact)| exact),
            ..MongoRun::default()
        };
        Ok((result, mongo))
    }

    /// How many documents the find() of a text finds.
    pub(crate) fn mongo_count_found(&self, target: Target, text: &str) -> Result<u64, String> {
        let (commands, _) = commands(text)?;
        let [Command { text, parsed }] =
            <[Command; 1]>::try_from(commands).map_err(|_| "Only one command is counted")?;
        let (database, command) = match parsed? {
            MongoCommand::InDatabase { database, command } => (database, *command),
            command => (target.database, command),
        };
        let MongoCommand::Find { collection, filter, skip, limit, .. } = command else {
            return Err("Only the documents of a find() are counted".into());
        };
        let page = find_page(&text, skip, limit, 0, 1)?;
        let found = self.run(move |state| async move {
            let id = &target.connection_id;
            mongo_ops::mongo_count_documents_core(&state, id, &database, &collection, Some(&filter), Some("accurate"))
                .await
        })?;
        Ok(page.total(found))
    }

    /// What can be typed at a place in a text; see `offer` in js/mongo-shell.ts.
    pub(crate) fn suggest_mongo(&self, request: Suggest) -> Result<Value, String> {
        let Suggest { target, mut place } = request;
        let Some(wants) = mongo_script::call::<Option<Wants>>("wants", &place)? else { return Ok(Value::Null) };
        let database = wants.database.clone().unwrap_or_else(|| target.database.clone());
        let mut known = serde_json::Map::new();
        // Without a server there is still the language to complete, as in the web client.
        let mut learn = |kind: &'static str, wanted: bool, collection: &str| {
            if wanted && let Ok(names) = self.mongo_names(&target.connection_id, &database, kind, collection) {
                known.insert(kind.into(), names);
            }
        };
        learn("databases", wants.databases, "");
        if !database.is_empty() {
            learn("collections", wants.collections, "");
            if let Some(collection) = &wants.collection {
                learn("fields", wants.fields, collection);
                learn("indexes", wants.indexes, collection);
            }
        }
        place["known"] = known.into();
        mongo_script::call("offer", &place)
    }

    fn mongo_names(&self, id: &str, database: &str, kind: &'static str, collection: &str) -> Result<Value, String> {
        let key = [id, database, kind, collection].map(str::to_string);
        if let Some(names) = self.mongo_names.get(&key) {
            return Ok(names);
        }
        let names = if kind == "fields" {
            let target = Target { connection_id: id.into(), database: database.into(), schema: None };
            let fields = self.mongo_fields(target, collection.into())?;
            fields.into_iter().map(|field| json!({ "name": field.name, "type": field.data_type })).collect()
        } else {
            let [id, database, _, collection] = key.clone();
            self.run(move |state| async move {
                Ok(match kind {
                    "databases" => json!(mongo_ops::mongo_list_databases_core(&state, &id).await?),
                    "collections" => {
                        let found = mongo_ops::mongo_list_collections_core(&state, &id, &database).await?;
                        let mut names: Vec<_> = found.into_iter().map(|collection| collection.name).collect();
                        names.sort_by(|a, b| crate::tree::natural_order(a, b));
                        json!(names)
                    }
                    _ => {
                        json!(mongo_ops::mongo_list_index_specs_core(&state, &id, &database, &collection).await?)
                    }
                })
            })?
        };
        self.mongo_names.keep(key, &names);
        Ok(names)
    }
}

#[derive(Deserialize)]
pub(crate) struct Suggest {
    #[serde(flatten)]
    pub(crate) target: Target,
    /// The text and the cursor in it, for the script.
    pub(crate) place: Value,
}

/// What has to be known to complete at a place.
#[derive(Deserialize)]
struct Wants {
    database: Option<String>,
    collection: Option<String>,
    databases: bool,
    collections: bool,
    fields: bool,
    indexes: bool,
}

type NamesKey = [String; 4];

/// What was read for completion a moment ago, so that it is not read for every key.
#[derive(Default)]
pub(crate) struct Names(Mutex<HashMap<NamesKey, (Instant, Value)>>);

impl Names {
    const FRESH: Duration = Duration::from_secs(60);

    pub(crate) fn get(&self, key: &NamesKey) -> Option<Value> {
        let names = self.0.lock().unwrap_or_else(PoisonError::into_inner);
        names.get(key).filter(|(since, _)| since.elapsed() < Self::FRESH).map(|(_, names)| names.clone())
    }

    pub(crate) fn keep(&self, key: NamesKey, value: &Value) {
        let mut names = self.0.lock().unwrap_or_else(PoisonError::into_inner);
        names.retain(|_, (since, _)| since.elapsed() < Self::FRESH);
        names.insert(key, (Instant::now(), value.clone()));
    }

    /// Forget all of it: a command may have made or dropped something.
    pub(crate) fn forget(&self) {
        self.0.lock().unwrap_or_else(PoisonError::into_inner).clear();
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn connection() -> ConnectionConfig {
        serde_json::from_value(json!({"id": "m", "name": "m", "db_type": "mongodb", "host": "h", "port": 1, "username": "", "password": "", "production_databases": ["live"]})).unwrap()
    }

    fn ask(text: &str) -> (bool, bool, bool, Vec<String>) {
        let q = questions(&connection(), "shop", text, false, true, true);
        (q.read_only, q.production, q.dangerous, q.blocked)
    }

    #[test]
    fn commands_are_found_where_they_are() {
        let text = "// é\nuse shop ;\ndb.a.find({n: \"é;\"})\n  .limit(5)\ndb.b.count()";
        let found: Vec<_> =
            ranges(text).unwrap().iter().map(|r| (&text[r.start..r.end], &text[r.end..r.delimited])).collect();
        assert_eq!(found, [("use shop", " ;"), ("db.a.find({n: \"é;\"})\n  .limit(5)", ""), ("db.b.count()", "")]);
    }

    #[test]
    fn only_what_changes_data_is_asked_about() {
        assert_eq!(ask("db.a.find({}); show dbs"), (false, false, false, vec![]));
        assert_eq!(ask("db.a.deleteOne({_id: 1})"), (true, false, false, vec![]));
        assert_eq!(ask("db.a.deleteMany({})"), (true, false, true, vec![]));
        assert_eq!(ask("db.a.updateMany({}, {$set: {n: 1}})"), (true, false, true, vec![]));
        assert_eq!(ask("db.a.drop()"), (true, false, true, vec!["dropCollection".into()]));
        assert_eq!(ask("use live\ndb.a.insertOne({})"), (true, true, false, vec![]));
        assert_eq!(ask("db.getSiblingDB('live').a.insertOne({})"), (true, true, false, vec![]));
        assert_eq!(ask("db.a.aggregate([{$out: {db: 'live', coll: 'a'}}])"), (true, true, true, vec![]));
        assert_eq!(ask("for (const n of [1]) db.a.deleteMany({})"), (true, false, true, vec![]));
        assert_eq!(ask("db.a.nothing()"), (false, false, false, vec![]));
    }

    #[test]
    fn a_script_is_what_it_calls() {
        let read = |text: &str| -> Result<Vec<String>, String> {
            Ok(commands(text)?.0.into_iter().map(|command| command.text).collect())
        };
        let two = "for (let i = 0; i < 2; i++) db.a.insertOne({i})";
        assert_eq!(
            read(two).unwrap(),
            [r#"db.getCollection("a").insertOne({"i": 0})"#, r#"db.getCollection("a").insertOne({"i": 1})"#]
        );
        assert!(read("const d = db.a.findOne()").unwrap_err().contains("cannot read query results"));
        assert!(read("for (;;) {}").is_err());
        // What a script does to the engine is gone with it.
        read("globalThis.mongo = null; db.a.find({})").unwrap();
        assert_eq!(read("db.a.find({})").unwrap(), ["db.a.find({})"]);
    }

    #[test]
    fn a_page_stays_in_what_the_command_asks_for() {
        let page = |offset| find_page("db.a.find({}).skip(2).limit(5)", 2, 5, offset, 3).unwrap();
        let first = page(0);
        assert_eq!((first.skip, first.limit, first.whole, first.total(100), first.total(4)), (2, 3, false, 5, 2));
        assert_eq!((page(3).skip, page(3).limit), (5, 2));
        assert!(find_page("db.a.find({}).limit(5)", 0, 5, 0, 100).unwrap().whole);
        // dbx-core gives a find() without a limit one of 100.
        assert_eq!(find_page("db.getSiblingDB('x').a.find({})", 0, 100, 100, 100).unwrap().total(24_000), 24_000);
    }

    #[test]
    fn what_is_wrong_is_told_where_it_is() {
        let find = |text: &str, cursor: i32| -> Vec<Value> {
            mongo_script::call("problems", &json!({ "text": text, "cursor": cursor })).unwrap()
        };
        assert_eq!(find("db.a.find()\n// note\nshow collections", -1), Vec::<Value>::new());
        let text = "db.a.find()\ndb.a.nope({x: 1})\ndb.a.deleteMany({})";
        let found = find(text, -1);
        let places: Vec<_> = found
            .iter()
            .map(|p| &text[p["from"].as_u64().unwrap() as usize..p["to"].as_u64().unwrap() as usize])
            .collect();
        assert_eq!(places, ["db.a.nope", "db.a.deleteMany"]);
        assert_eq!((&found[0]["error"], &found[1]["error"]), (&json!(true), &json!(false)));
        assert_eq!(find("db.a.find({x: ", 5), Vec::<Value>::new()); // it is still being typed
        assert_eq!(find("db.a.find({x: ", -1).len(), 1);
    }
}
