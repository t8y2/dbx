use super::*;

pub(super) struct Fixture {
    pub(super) state: Arc<AppState>,
    pub(super) directory: tempfile::TempDir,
    pub(super) runtime: Arc<AgentRuntimeClient>,
    pub(super) client: Arc<PooledAgentClient>,
    pub(super) pool_key: String,
}

impl Fixture {
    pub(super) async fn new() -> Self {
        Self::with_mode("normal").await
    }

    pub(super) async fn with_mode(mode: &str) -> Self {
        let directory = tempfile::tempdir().unwrap();
        let script = directory.path().join("ordinary.py");
        std::fs::write(&script, r#"import json,sys,threading,time,pathlib
mode=sys.argv[2]; cancelled=threading.Event(); output=threading.Lock()
print(json.dumps({'ready':True}),flush=True)
def handle(req):
    with open(sys.argv[1],'a') as log: log.write(json.dumps(req)+'\n')
    method=req['method']
    if method=='handshake': result={'protocolVersion':2,'agentProtocolVersion':2,'capabilities':['multi_session','pl_routine_inspect_v1','pl_routine_execute_v2']}
    elif method=='pl_routine_inspect': result={'schema':'S','state':'available','candidates':[]}
    elif method=='pl_routine_execute':
        if mode in ('cancelled','late'): cancelled.wait(5)
        if mode=='held':
            while not pathlib.Path(sys.argv[1]+'.finish').exists(): time.sleep(.01)
        result={'executionOutcome':'cancelled' if mode=='cancelled' else 'succeeded','executionStopped':True,'resourcesReleased':True,'businessError':None,'outParams':[{'name':'O','mode':'OUT','type':'CLOB','state':'value','resultRef':{'generation':'g','resultId':'r','encoding':'utf16','length':4}}],'resultData':[{'generation':'g','resultId':'r','encoding':'utf16','length':4,'data':'A\U0001f600B'}],'output':'done','outputComplete':True}
        if mode=='lookup_disconnect': result={'executionOutcome':'not_started','executionError':'Connection lost during lookup','connectionSafety':'unverified'}
        if mode=='resources': result.update(connectionSafety='unverified',resourcesReleased=False)
    elif method=='pl_routine_cancel':
        cancelled.set()
        if mode=='late':
            while not pathlib.Path(sys.argv[1]+'.ack').exists(): time.sleep(.01)
        result={'routineExecutionId':req['params']['routineExecutionId'],'requested':True}
    elif method=='execute_query': result={'columns':['N'],'column_types':['NUMBER'],'column_sortables':[],'rows':[[1]],'affected_rows':0,'execution_time_ms':1,'truncated':False}
    else: result={}
    with output: print(json.dumps({'jsonrpc':'2.0','id':req['id'],'result':result}),flush=True)
for line in sys.stdin:
    threading.Thread(target=handle,args=(json.loads(line),),daemon=True).start()
"#).unwrap();
        let runtime = AgentRuntimeClient::spawn(
            AgentLaunchSpec::new(if cfg!(windows) { "python" } else { "python3" }).with_args([
                script.to_string_lossy().to_string(),
                directory.path().join("calls.jsonl").to_string_lossy().to_string(),
                mode.into(),
            ]),
            "test",
        )
        .await
        .unwrap();
        runtime.increment_session_count();
        let storage = crate::persistence::test_storage::open(&directory.path().join("storage.db")).await.unwrap();
        let state = Arc::new(AppState::new_with_plugin_and_agent_dir_and_app_version(
            storage,
            directory.path().join("plugins"),
            directory.path().join("agents"),
            "test",
        ));
        let config = serde_json::from_value(json!({"id":"conn","name":"ordinary","db_type":"oracle","host":"127.0.0.1","port":1521,"username":"fixture","password":"","database":"APP"})).unwrap();
        state.configs.write().await.insert("conn".into(), config);
        let pool_key = state.session_pool_key_for_test("conn", Some("APP"), "ordinary-tab").await;
        state
            .update_connection_pools(|connections| {
                connections.insert(
                    pool_key.clone(),
                    PoolKind::agent(AgentDriverClient::shared_session(runtime.clone(), "ordinary-original".into())),
                );
            })
            .await;
        let Some(PoolKind::Agent(client)) = state.pool_handle(&pool_key).await else { panic!("agent pool") };
        Self { state, directory, runtime, client, pool_key }
    }

    pub(super) fn request(&self, id: &str) -> PlRoutineRequest {
        PlRoutineRequest {
            connection_id: "conn".into(),
            database: "APP".into(),
            client_session_id: "ordinary-tab".into(),
            target: json!({"schema":"S","objectType":"PROCEDURE","objectName":"P","params":[],"targetSignature":{}}),
            execution_id: Some(id.into()),
            txn_session_id: None,
            production_confirmed: false,
        }
    }

    pub(super) fn configure_managed_agent(&self) {
        let drivers = self.state.agent_manager.driver_dir("oracle");
        std::fs::create_dir_all(drivers).unwrap();
        let script = self.directory.path().join("ordinary.py");
        let log = self.directory.path().join("calls.jsonl");
        std::fs::write(
            self.state.agent_manager.driver_launch_config_path("oracle"),
            json!({
                "command": if cfg!(windows) { "python" } else { "python3" },
                "args": [script.to_string_lossy(), log.to_string_lossy(), "normal"],
            })
            .to_string(),
        )
        .unwrap();
    }

    pub(super) fn calls(&self) -> Vec<Value> {
        std::fs::read_to_string(self.directory.path().join("calls.jsonl"))
            .unwrap()
            .lines()
            .map(|line| serde_json::from_str(line).unwrap())
            .collect()
    }

    pub(super) async fn manual_request(&self, id: &str) -> PlRoutineRequest {
        let guard = self.state.workload_session_pool_cleanup_guard("conn", Some("APP"), "ordinary-tab").await.unwrap();
        self.state.transaction_sessions.write().await.insert(
            "stop-tx".into(),
            crate::connection::TransactionSession {
                mysql_data_charset: None,
                workspace_client_session_id: Some("ordinary-tab".into()),
                sqlserver: None,
                connection: Arc::new(tokio::sync::Mutex::new(TxnConnection::Agent {
                    backup_snapshot: false,
                    client: self.client.clone(),
                    client_session_id: "ordinary-tab".into(),
                    database: Some("APP".into()),
                    cleanup_guard: guard,
                })),
                pool_key: self.pool_key.clone(),
                last_activity: Instant::now(),
                keep_alive: Default::default(),
                idle_timeout: Duration::from_secs(120),
                busy: false,
                snapshot_rotation_safe: true,
                connection_id: "conn".into(),
                database: "APP".into(),
                schema: Some("S".into()),
            },
        );
        let mut request = self.request(id);
        request.txn_session_id = Some("stop-tx".into());
        request
    }

    pub(super) async fn wait_call(&self, method: &str) {
        tokio::time::timeout(Duration::from_secs(3), async {
            while self.calls().iter().all(|call| call["method"] != method) {
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        })
        .await
        .unwrap();
    }
}
