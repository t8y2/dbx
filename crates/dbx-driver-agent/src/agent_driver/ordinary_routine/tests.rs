use super::*;

struct Fixture {
    directory: tempfile::TempDir,
    runtime: Arc<AgentRuntimeClient>,
}

impl Fixture {
    async fn new(mode: &str) -> Self {
        let (directory, launch) = Self::launch(mode);
        let runtime = AgentRuntimeClient::spawn(launch, "test").await.unwrap();
        Self { directory, runtime }
    }

    fn launch(mode: &str) -> (tempfile::TempDir, AgentLaunchSpec) {
        let directory = tempfile::tempdir().unwrap();
        let script = directory.path().join("ordinary.py");
        std::fs::write(&script,r#"import json,pathlib,sys,threading,time
root=pathlib.Path(sys.argv[1]); mode=sys.argv[2]; output=threading.Lock(); cancelled=threading.Event(); session_cancelled=threading.Event()
def reply(req,result=None,error=None):
    value={'jsonrpc':'2.0','id':req['id']}
    if error is None: value['result']=result
    else: value['error']={'code':-1,'message':error}
    with output: print(json.dumps(value),flush=True)
def handle(req):
    method=req['method']
    if method=='handshake':
        capabilities=[]
        if mode!='no_multi_session': capabilities.append('multi_session')
        if mode!='execution_only': capabilities.append('pl_routine_inspect_v1')
        if mode=='legacy': capabilities.append('pl_routine_execute_v1')
        if mode not in ('inspection_only','legacy'): capabilities.append('pl_routine_execute_v2')
        reply(req,{'protocolVersion':1 if mode=='protocol_v1' else 2,'agentProtocolVersion':2,'capabilities':capabilities}); return
    if method=='pl_routine_cancel':
        if (root/'started').read_text() != req['params']['routineExecutionId']:
            reply(req,error='cancel was not addressed to the original execution'); return
        (root/'cancel').write_text('received'); cancelled.set()
        if mode in ('gate','late'):
            while not (root/'ack').exists(): time.sleep(.01)
        reply(req,{'routineExecutionId':req['params']['routineExecutionId'],'requested':True},'explicit rejection' if mode=='reject' else None); (root/'ack_done').write_text('done'); return
    if method=='execute_query':
        (root/'query_started').write_text(req['params']['agentSessionId'])
        session_cancelled.wait(10)
        reply(req,{'success':False}); return
    if method=='cancel_session':
        (root/'session_cancel').write_text(req['params']['agentSessionId'])
        session_cancelled.set()
        while not (root/'session_ack').exists(): time.sleep(.01)
        reply(req,{'requested':True}); return
    if method=='pl_routine_execute':
        (root/'started').write_text(req['params']['routineExecutionId'])
        if mode!='shared_blocked': cancelled.wait(10)
        if mode in ('unresponsive','shared_blocked'):
            while not (root/'finish').exists(): time.sleep(.01)
        reply(req,{'executionOutcome':'succeeded','resourcesReleased':True,'executionStopped':True,'outputComplete':True})
        (root/'original_done').write_text('done'); return
    reply(req,{})
print(json.dumps({'ready':True}),flush=True)
for line in sys.stdin:
    req=json.loads(line)
    if req['method']=='handshake':
        handle(req)
        if mode=='blocked':
            while not (root/'read').exists(): time.sleep(.01)
    else:
        threading.Thread(target=handle,args=(req,),daemon=True).start()
        if mode=='shared_blocked' and req['method']=='execute_query':
            while not (root/'read').exists(): time.sleep(.01)
"#).unwrap();
        let launch = AgentLaunchSpec::new(if cfg!(windows) { "python" } else { "python3" }).with_args([
            script.to_string_lossy().to_string(),
            directory.path().to_string_lossy().to_string(),
            mode.into(),
        ]);
        (directory, launch)
    }
    fn client(&self) -> AgentDriverClient {
        AgentDriverClient::shared_session(self.runtime.clone(), "original-session".into())
    }
    async fn wait(&self, name: &str) {
        tokio::time::timeout(Duration::from_secs(3), async {
            while !self.directory.path().join(name).metadata().is_ok_and(|file| file.len() > 0) {
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        })
        .await
        .unwrap();
    }
    fn signal(&self, name: &str) {
        std::fs::write(self.directory.path().join(name), "ready").unwrap();
    }
}

async fn ordinary_call(
    client: &mut AgentDriverClient,
    token: CancellationToken,
    target: Value,
) -> Result<Value, AgentCallError> {
    let (dispatched, _receiver) = tokio::sync::oneshot::channel();
    client.execute_ordinary_routine(target, token, dispatched).await
}

#[tokio::test]
async fn dedicated_agent_advertises_ordinary_routines_without_executing_them() {
    for (mode, expected) in [
        ("full", true),
        ("protocol_v1", false),
        ("no_multi_session", false),
        ("inspection_only", false),
        ("execution_only", false),
    ] {
        let (directory, launch) = Fixture::launch(mode);
        let mut client = AgentDriverClient::spawn(launch).await.unwrap();
        assert!(!client.advertises_ordinary_routines());
        client.try_optional_handshake("test").await.unwrap();
        assert_eq!(client.advertises_ordinary_routines(), expected, "{mode}");
        if expected {
            assert!(!client.supports_ordinary_routines());
            let error = ordinary_call(&mut client, CancellationToken::new(), serde_json::json!({})).await.unwrap_err();
            assert_eq!(error.operation_outcome(), AgentOperationOutcome::NotStarted);
            assert!(!directory.path().join("started").exists());
        }
        client.kill();
    }
}

#[tokio::test]
async fn inspection_only_agent_rejects_execution_before_dispatch() {
    for mode in ["inspection_only", "legacy"] {
        let fixture = Fixture::new(mode).await;
        let mut client = fixture.client();
        assert!(client.supports_capability(AgentCapability::PlRoutineInspectV1));
        let error = ordinary_call(&mut client, CancellationToken::new(), serde_json::json!({})).await.unwrap_err();
        assert_eq!(error.operation_outcome(), AgentOperationOutcome::NotStarted);
        assert!(!fixture.directory.path().join("started").exists());
        fixture.runtime.kill();
    }
}

#[tokio::test]
async fn ordinary_result_waits_until_session_cancel_handler_exits() {
    let fixture = Fixture::new("gate").await;
    let token = CancellationToken::new();
    let cancel = token.clone();
    let mut client = fixture.client();
    let pending = tokio::spawn(async move { ordinary_call(&mut client, cancel, serde_json::json!({})).await });
    fixture.wait("started").await;
    token.cancel();
    fixture.wait("original_done").await;
    assert!(!pending.is_finished());
    fixture.signal("ack");
    assert_eq!(pending.await.unwrap().unwrap()["executionOutcome"], "succeeded");
    fixture.runtime.kill();
}

#[tokio::test]
async fn cancel_before_agent_write_sends_neither_original_nor_cancel_frame() {
    let fixture = Fixture::new("gate").await;
    let token = CancellationToken::new();
    token.cancel();
    let error = ordinary_call(&mut fixture.client(), token, serde_json::json!({})).await.unwrap_err();
    assert_eq!(error.operation_outcome(), AgentOperationOutcome::NotStarted);
    assert!(!fixture.directory.path().join("started").exists());
    assert!(!fixture.directory.path().join("cancel").exists());
    fixture.runtime.kill();
}

#[tokio::test]
async fn cancellation_ack_alone_does_not_complete_original_call() {
    let fixture = Fixture::new("unresponsive").await;
    let token = CancellationToken::new();
    let cancel = token.clone();
    let mut client = fixture.client();
    let pending = tokio::spawn(async move { ordinary_call(&mut client, cancel, serde_json::json!({})).await });
    fixture.wait("started").await;
    token.cancel();
    fixture.wait("ack_done").await;
    assert!(!pending.is_finished());
    fixture.signal("finish");
    assert_eq!(pending.await.unwrap().unwrap()["executionOutcome"], "succeeded");
    fixture.runtime.kill();
}

#[tokio::test]
async fn a_blocked_routine_write_does_not_drop_another_sessions_cancel_frame() {
    let fixture = Fixture::new("shared_blocked").await;
    let query_token = CancellationToken::new();
    let query = {
        let runtime = fixture.runtime.clone();
        let token = query_token.clone();
        tokio::spawn(async move {
            runtime
                .call_typed::<Value>(
                    AgentMethod::ExecuteQuery.as_str(),
                    serde_json::json!({"agentSessionId":"other-session"}),
                    None,
                    Some(token),
                )
                .await
        })
    };
    fixture.wait("query_started").await;
    let routine = {
        let mut client = fixture.client();
        tokio::spawn(async move {
            let target = serde_json::json!({"params":{"large": "x".repeat(2 * 1024 * 1024)}});
            ordinary_call(&mut client, CancellationToken::new(), target).await
        })
    };
    let blocked = tokio::time::timeout(Duration::from_secs(3), async {
        loop {
            if fixture.runtime.stdin.try_lock().is_err() {
                break;
            }
            tokio::task::yield_now().await;
        }
    })
    .await;
    let previous_id = fixture.runtime.next_id.load(Ordering::Acquire);
    query_token.cancel();
    let queued = tokio::time::timeout(Duration::from_secs(2), async {
        loop {
            if query.is_finished() {
                return false;
            }
            if fixture.runtime.next_id.load(Ordering::Acquire) > previous_id {
                return true;
            }
            tokio::task::yield_now().await;
        }
    })
    .await;
    fixture.signal("read");
    fixture.signal("finish");
    assert!(blocked.is_ok());
    assert!(queued.unwrap(), "the other session returned before submitting cancellation");
    fixture.wait("session_cancel").await;
    assert_eq!(std::fs::read_to_string(fixture.directory.path().join("session_cancel")).unwrap(), "other-session");
    assert!(!query.is_finished());
    fixture.signal("session_ack");
    assert!(matches!(query.await.unwrap(), Err(AgentCallError::Canceled { .. })));
    assert_eq!(routine.await.unwrap().unwrap()["executionOutcome"], "succeeded");
    assert!(!fixture.directory.path().join("cancel").exists());
    fixture.runtime.kill();
}

#[tokio::test]
async fn ordinary_query_canceled_while_queued_sends_neither_query_nor_session_cancel() {
    let fixture = Fixture::new("gate").await;
    let held = fixture.runtime.stdin.lock().await;
    let token = CancellationToken::new();
    let query = fixture.runtime.call_typed::<Value>(
        AgentMethod::ExecuteQuery.as_str(),
        serde_json::json!({"agentSessionId":"other-session"}),
        None,
        Some(token.clone()),
    );
    tokio::pin!(query);
    tokio::select! {
        result = &mut query => panic!("query completed with its writer still held: {result:?}"),
        _ = async {
            while fixture.runtime.pending.lock().unwrap().is_empty() {
                tokio::task::yield_now().await;
            }
        } => token.cancel(),
    }
    let result = tokio::time::timeout(Duration::from_secs(2), query).await;
    drop(held);
    assert!(matches!(
        result.unwrap(),
        Err(AgentCallError::Canceled { operation_outcome: AgentOperationOutcome::NotStarted, .. })
    ));
    fixture
        .runtime
        .call_typed::<Value>("probe", serde_json::json!({}), Some(Duration::from_secs(2)), None)
        .await
        .unwrap();
    assert!(!fixture.directory.path().join("query_started").exists());
    assert!(!fixture.directory.path().join("session_cancel").exists());
    fixture.runtime.kill();
}
