use std::{
    fs,
    io::{BufRead, BufReader, Read, Write},
    path::{Path, PathBuf},
    process::{Child, ChildStdin, Command, Stdio},
    sync::{
        atomic::{AtomicU64, Ordering},
        mpsc::{self, Receiver, RecvTimeoutError},
        Arc, Mutex,
    },
    thread,
    time::{Duration, Instant},
};

use serde_json::{json, Value};

const RESPONSE_TIMEOUT: Duration = Duration::from_secs(5);
/// The first `render.frame` in a process pays GPU device creation plus
/// compositor pipeline compilation. On a CI runner with a shared or
/// software adapter and many test processes in flight, that cold start is
/// seconds, not milliseconds — it is slow, not hung.
const GPU_RESPONSE_TIMEOUT: Duration = Duration::from_secs(120);
const NO_RESPONSE_TIMEOUT: Duration = Duration::from_millis(200);
const EXIT_TIMEOUT: Duration = Duration::from_secs(5);
const DIAGNOSTIC_LIMIT: usize = 16 * 1024;

/// A real `rimecut-cli` child with independently drained stdout and stderr.
/// The stdout reader delivers one line at a time and all reads from it are
/// deadline-bounded, so a hung exchange cannot hang a test. Stderr is
/// continuously drained and retained (within a fixed bound) for diagnostics.
struct ServeProcess {
    child: Option<Child>,
    stdin: Option<ChildStdin>,
    stdout: Receiver<Result<String, String>>,
    stdout_done: Option<Receiver<()>>,
    stderr: Arc<Mutex<Vec<u8>>>,
    stderr_done: Option<Receiver<()>>,
    stdout_thread: Option<thread::JoinHandle<()>>,
    stderr_thread: Option<thread::JoinHandle<()>>,
}

impl ServeProcess {
    fn spawn() -> Self {
        Self::spawn_with_args(&["serve"])
    }

    fn spawn_with_args(args: &[&str]) -> Self {
        let mut child = Command::new(env!("CARGO_BIN_EXE_rimecut-cli"))
            .args(args)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .expect("spawn rimecut-cli from CARGO_BIN_EXE_rimecut-cli");

        let stdin = child.stdin.take().expect("CLI stdin is piped");
        let child_stdout = child.stdout.take().expect("CLI stdout is piped");
        let child_stderr = child.stderr.take().expect("CLI stderr is piped");
        let (stdout_sender, stdout) = mpsc::channel();
        let (stdout_done_sender, stdout_done) = mpsc::channel();
        let (stderr_done_sender, stderr_done) = mpsc::channel();
        let stderr = Arc::new(Mutex::new(Vec::new()));

        let stdout_thread = thread::spawn(move || {
            for line in BufReader::new(child_stdout).lines() {
                let line = line.map_err(|error| format!("read CLI stdout: {error}"));
                if stdout_sender.send(line).is_err() {
                    break;
                }
            }
            let _ = stdout_done_sender.send(());
        });

        let stderr_for_thread = Arc::clone(&stderr);
        let stderr_thread = thread::spawn(move || {
            let mut reader = BufReader::new(child_stderr);
            let mut buffer = [0_u8; 1024];
            loop {
                match reader.read(&mut buffer) {
                    Ok(0) => break,
                    Ok(count) => append_diagnostics(&stderr_for_thread, &buffer[..count]),
                    Err(error) => {
                        append_diagnostics(
                            &stderr_for_thread,
                            format!("\n[stderr read error: {error}]\n").as_bytes(),
                        );
                        break;
                    }
                }
            }
            let _ = stderr_done_sender.send(());
        });

        Self {
            child: Some(child),
            stdin: Some(stdin),
            stdout,
            stdout_done: Some(stdout_done),
            stderr,
            stderr_done: Some(stderr_done),
            stdout_thread: Some(stdout_thread),
            stderr_thread: Some(stderr_thread),
        }
    }

    fn send_raw(&mut self, bytes: &[u8]) {
        let stdin = self
            .stdin
            .as_mut()
            .expect("stdin remains available until EOF is requested");
        let result = stdin.write_all(bytes).and_then(|_| stdin.flush());
        if let Err(error) = result {
            panic!(
                "write request to serve stdin: {error}\nstderr:\n{}",
                self.diagnostics()
            );
        }
    }

    fn send_json(&mut self, request: &Value) {
        let mut encoded = serde_json::to_vec(request).expect("request serialises");
        encoded.push(b'\n');
        self.send_raw(&encoded);
    }

    fn expect_response(&self, expected_id: &Value) -> Value {
        self.expect_response_within(expected_id, RESPONSE_TIMEOUT)
    }

    /// A protocol exchange answers from memory, so 5s means "hung". The
    /// first `render.frame` of a process also creates the GPU device and
    /// compiles the compositor's pipelines, which legitimately takes
    /// seconds on a shared/software adapter, so GPU exchanges get their
    /// own deadline instead of weakening hang detection everywhere.
    fn expect_response_within(&self, expected_id: &Value, timeout: Duration) -> Value {
        let line = match self.stdout.recv_timeout(timeout) {
            Ok(Ok(line)) => line,
            Ok(Err(error)) => self.fail(format!("stdout reader failed: {error}")),
            Err(RecvTimeoutError::Timeout) => self.fail(format!(
                "timed out after {timeout:?} waiting for response id {expected_id}"
            )),
            Err(RecvTimeoutError::Disconnected) => self.fail(format!(
                "serve stdout closed before response id {expected_id}"
            )),
        };
        let response: Value = serde_json::from_str(&line).unwrap_or_else(|error| {
            self.fail(format!(
                "stdout emitted non-protocol JSON while waiting for id {expected_id}: {error}; line={} ",
                brief(&line)
            ))
        });
        let object = response.as_object().unwrap_or_else(|| {
            self.fail(format!(
                "stdout emitted JSON that was not a protocol object: {}",
                brief(&line)
            ))
        });
        assert_eq!(
            object.get("id"),
            Some(expected_id),
            "response id must echo the expected request id; response={response}\nstderr:\n{}",
            self.diagnostics()
        );
        response
    }

    fn expect_no_response(&self) {
        match self.stdout.recv_timeout(NO_RESPONSE_TIMEOUT) {
            Err(RecvTimeoutError::Timeout) => {}
            Ok(Ok(line)) => self.fail(format!(
                "unexpected stdout response for an empty input line: {}",
                brief(&line)
            )),
            Ok(Err(error)) => self.fail(format!("stdout reader failed: {error}")),
            Err(RecvTimeoutError::Disconnected) => {
                self.fail("serve stdout closed while it should still accept requests")
            }
        }
    }

    fn close_stdin(&mut self) {
        self.stdin.take();
    }

    fn wait_for_success(&mut self) {
        let output = self.wait_for_success_collect_stdout();
        for line in output {
            let response: Value = serde_json::from_str(&line).unwrap_or_else(|error| {
                self.fail(format!(
                    "unexpected non-JSON stdout after all expected responses: {error}; line={}",
                    brief(&line)
                ))
            });
            let id = response.get("id").unwrap_or_else(|| {
                self.fail(format!(
                    "unexpected JSON stdout without a protocol request id: {}",
                    brief(&line)
                ))
            });
            self.fail(format!(
                "unexpected extra protocol response for request id {id}"
            ));
        }
    }

    fn wait_for_success_collect_stdout(&mut self) -> Vec<String> {
        let status = self.wait_for_exit();
        if let Err(error) = self.join_readers_after_exit() {
            self.fail(error);
        }
        if !status.success() {
            self.fail(format!("CLI exited unsuccessfully: {status}"));
        }

        let mut output = Vec::new();
        while let Ok(event) = self.stdout.try_recv() {
            match event {
                Ok(line) => output.push(line),
                Err(error) => self.fail(format!("stdout reader failed: {error}")),
            }
        }
        output
    }

    fn wait_for_exit(&mut self) -> std::process::ExitStatus {
        let deadline = Instant::now() + EXIT_TIMEOUT;
        loop {
            match self
                .child
                .as_mut()
                .expect("child remains owned until cleanup")
                .try_wait()
            {
                Ok(Some(status)) => return status,
                Ok(None) if Instant::now() < deadline => thread::sleep(Duration::from_millis(10)),
                Ok(None) => self.fail(format!(
                    "CLI did not exit within {EXIT_TIMEOUT:?} after stdin EOF"
                )),
                Err(error) => self.fail(format!("query CLI exit status: {error}")),
            }
        }
    }

    fn join_readers_after_exit(&mut self) -> Result<(), String> {
        join_finished_reader(&mut self.stdout_done, &mut self.stdout_thread, "stdout")?;
        join_finished_reader(&mut self.stderr_done, &mut self.stderr_thread, "stderr")
    }

    fn diagnostics(&self) -> String {
        let stderr = self.stderr.lock().expect("stderr buffer lock");
        if stderr.is_empty() {
            "<no stderr output>".to_owned()
        } else {
            String::from_utf8_lossy(&stderr).into_owned()
        }
    }

    fn fail(&self, message: impl std::fmt::Display) -> ! {
        panic!(
            "{message}\nstderr (last {DIAGNOSTIC_LIMIT} bytes):\n{}",
            self.diagnostics()
        )
    }
}

impl Drop for ServeProcess {
    fn drop(&mut self) {
        self.stdin.take();
        if let Some(child) = self.child.take() {
            terminate_and_reap_or_defer(child);
        }
        // Do not join a reader while unwinding: a broken child or inherited
        // pipe can otherwise turn an assertion failure into a hung test.
    }
}

fn join_finished_reader(
    done: &mut Option<Receiver<()>>,
    handle: &mut Option<thread::JoinHandle<()>>,
    name: &str,
) -> Result<(), String> {
    let receiver = done
        .take()
        .ok_or_else(|| format!("{name} reader completion was already consumed"))?;
    match receiver.recv_timeout(EXIT_TIMEOUT) {
        Ok(()) => {}
        Err(RecvTimeoutError::Timeout) => {
            return Err(format!(
                "{name} reader did not finish within {EXIT_TIMEOUT:?}"
            ));
        }
        Err(RecvTimeoutError::Disconnected) => {
            return Err(format!(
                "{name} reader disconnected before reporting completion"
            ));
        }
    }
    if let Some(thread) = handle.take() {
        thread
            .join()
            .map_err(|_| format!("{name} reader thread panicked"))?;
    }
    Ok(())
}

fn terminate_and_reap_or_defer(mut child: Child) {
    if child.try_wait().ok().flatten().is_some() {
        return;
    }
    let _ = child.kill();
    let deadline = Instant::now() + EXIT_TIMEOUT;
    loop {
        match child.try_wait() {
            Ok(Some(_)) => return,
            Ok(None) if Instant::now() < deadline => thread::sleep(Duration::from_millis(10)),
            Ok(None) | Err(_) => {
                // Do not let a cleanup failure hang the test. The reaper owns
                // the handle and will wait until the OS reports termination.
                thread::spawn(move || {
                    let _ = child.wait();
                });
                return;
            }
        }
    }
}

fn append_diagnostics(target: &Arc<Mutex<Vec<u8>>>, chunk: &[u8]) {
    let mut diagnostics = target.lock().expect("stderr buffer lock");
    diagnostics.extend_from_slice(chunk);
    if diagnostics.len() > DIAGNOSTIC_LIMIT {
        let excess = diagnostics.len() - DIAGNOSTIC_LIMIT;
        diagnostics.drain(..excess);
    }
}

fn brief(value: &str) -> String {
    const LIMIT: usize = 2048;
    if value.len() <= LIMIT {
        return value.to_owned();
    }

    let end = value
        .char_indices()
        .take_while(|(index, _)| *index <= LIMIT)
        .map(|(index, _)| index)
        .last()
        .expect("non-empty string has a character boundary");
    format!("{}… ({} bytes total)", &value[..end], value.len())
}

fn assert_error(response: &Value, code: &str) {
    assert_eq!(
        response.pointer("/error/code").and_then(Value::as_str),
        Some(code),
        "expected error code {code}; response={response}"
    );
}

static NEXT_SCRATCH_FILE: AtomicU64 = AtomicU64::new(0);

struct ScratchFile {
    path: PathBuf,
}

impl ScratchFile {
    fn new(extension: &str) -> Self {
        let sequence = NEXT_SCRATCH_FILE.fetch_add(1, Ordering::Relaxed);
        let filename = format!(
            "rimecut-cli-serve-process-{}-{sequence}.{extension}",
            std::process::id()
        );
        Self {
            path: std::env::temp_dir().join(filename),
        }
    }

    fn as_path(&self) -> &Path {
        &self.path
    }
}

impl Drop for ScratchFile {
    fn drop(&mut self) {
        let _ = fs::remove_file(&self.path);
    }
}

#[test]
fn serve_process_handles_ndjson_lifecycle_errors_and_eof() {
    let mut process = ServeProcess::spawn();

    // Blank lines do not consume a request index or produce protocol output.
    process.send_raw(b"\n \t\n");
    process.expect_no_response();

    // The malformed request that follows is consequently request #1. The
    // other two requests are deliberately coalesced in the same write.
    process.send_raw(
        b"{not-json}\n{\"id\":\"methods\",\"method\":\"cli.methods\"}\n{\"id\":\"missing\",\"method\":\"project.info\"}\n",
    );

    let malformed = process.expect_response(&json!(1));
    assert_error(&malformed, "invalid-request");
    let methods = process.expect_response(&json!("methods"));
    assert!(
        methods
            .pointer("/result/methods")
            .and_then(Value::as_array)
            .is_some(),
        "cli.methods returns the method table: {methods}"
    );
    let missing_session = process.expect_response(&json!("missing"));
    assert_error(&missing_session, "no-session");

    let open = json!({ "id": "open", "method": "session.open", "params": {} });
    let open_encoded = serde_json::to_string(&open).expect("open request serialises");
    let split = open_encoded.len() / 2;
    process.send_raw(open_encoded[..split].as_bytes());
    process.send_raw(
        format!(
            "{}\n{{\"id\":\"unknown\",\"method\":\"does.not.exist\"}}\n{{\"id\":\"repeat-open\",\"method\":\"session.open\",\"params\":{{}}}}\n",
            &open_encoded[split..]
        )
        .as_bytes(),
    );

    let opened = process.expect_response(&json!("open"));
    assert_eq!(
        opened.pointer("/session/projectId"),
        Some(&json!("prj-cli-serve"))
    );
    assert!(
        opened.get("protocolVersion").is_some(),
        "open response: {opened}"
    );
    let unknown = process.expect_response(&json!("unknown"));
    assert_error(&unknown, "invalid-request");
    let repeat_open = process.expect_response(&json!("repeat-open"));
    assert_error(&repeat_open, "session-already-open");

    process.send_raw(
        b"{\"id\":\"close\",\"method\":\"session.close\"}\n{\"id\":\"after-close\",\"method\":\"timeline.get\"}\n{\"id\":\"reopen\",\"method\":\"session.open\",\"params\":{}}\n",
    );
    let closed = process.expect_response(&json!("close"));
    assert_eq!(closed.pointer("/closed"), Some(&json!(true)));
    let after_close = process.expect_response(&json!("after-close"));
    assert_error(&after_close, "no-session");
    let reopened = process.expect_response(&json!("reopen"));
    assert!(
        reopened.get("session").is_some(),
        "reopen response: {reopened}"
    );

    process.close_stdin();
    process.wait_for_success();
}

#[test]
fn serve_process_replays_pinned_parity_fixture_and_saves_canonical_document() {
    let fixture: Value = serde_json::from_str(include_str!(concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/../../../packages/api/__tests__/fixtures/cli-serve-parity.golden.json"
    )))
    .expect("committed CLI serve parity fixture parses");
    let script = fixture["serveScript"]
        .as_array()
        .expect("fixture serveScript");
    let commands = fixture["commands"].as_array().expect("fixture commands");
    let output = ScratchFile::new("json");
    let output_path = output
        .as_path()
        .to_str()
        .expect("temporary output path is UTF-8")
        .to_owned();
    let mut process = ServeProcess::spawn();

    process.send_json(&json!({
        "id": "fixture-open",
        "method": "session.open",
        "params": { "document": fixture["document"].clone() },
    }));
    let opened = process.expect_response(&json!("fixture-open"));
    assert_eq!(opened.pointer("/session/revision"), Some(&json!(0)));

    let mut command_index = 0;
    let mut expected_revision = 0_u64;
    for (script_index, step) in script.iter().enumerate() {
        let method = step["method"].as_str().expect("fixture step method");
        let id = format!("fixture-{script_index}");
        process.send_json(&json!({
            "id": id.clone(),
            "method": method,
            "params": step["params"].clone(),
        }));
        let response = process.expect_response(&json!(id));
        assert!(
            response.get("error").is_none(),
            "fixture step {script_index} ({method}) returned an error: {response}"
        );
        let result = response
            .get("result")
            .expect("successful response has result");

        if method == "project.checkpoint" {
            assert_eq!(
                result.get("revision").and_then(Value::as_u64),
                Some(expected_revision),
                "checkpoint must not advance revision: {response}"
            );
        } else {
            let command = commands
                .get(command_index)
                .expect("each mutating script step has a pinned command");
            let expected_before = command["expectedRevision"]
                .as_u64()
                .expect("pinned expected revision");
            assert_eq!(
                expected_before, expected_revision,
                "fixture command {command_index} revision ordering"
            );
            expected_revision += 1;
            assert_eq!(
                result.get("revision").and_then(Value::as_u64),
                Some(expected_revision),
                "fixture step {script_index} ({method}) revision: {response}"
            );
            command_index += 1;
        }
    }
    assert_eq!(
        command_index,
        commands.len(),
        "all fixture commands replayed"
    );

    process.send_json(&json!({
        "id": "fixture-save",
        "method": "project.save",
        "params": { "path": output_path },
    }));
    let saved = process.expect_response(&json!("fixture-save"));
    assert_eq!(
        saved.pointer("/result/revision").and_then(Value::as_u64),
        Some(expected_revision),
        "save reports the replayed revision: {saved}"
    );

    let saved_document: Value = serde_json::from_str(
        &fs::read_to_string(output.as_path())
            .expect("serve project.save created its output document"),
    )
    .expect("saved project document parses");
    let expected = &fixture["expected"];
    assert_eq!(
        saved_document
            .pointer("/revision/counter")
            .and_then(Value::as_u64),
        Some(expected_revision),
        "saved document revision counter"
    );
    assert_eq!(
        saved_document
            .pointer("/revision/hash")
            .and_then(Value::as_str),
        expected["revisionHashes"]
            .as_array()
            .and_then(|hashes| hashes.last())
            .and_then(Value::as_str),
        "saved document exposes the final pinned revision hash"
    );
    assert_eq!(
        rimecut_headless::canonical_json_string(&saved_document),
        expected["finalDocumentCanonical"]
            .as_str()
            .expect("pinned final canonical document"),
        "saved final document must equal the fixed parity oracle"
    );

    process.close_stdin();
    process.wait_for_success();
}

#[test]
fn serve_process_cached_edit_ack_preserves_current_document_and_history() {
    let fixture: Value = serde_json::from_str(include_str!(concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/../../../packages/api/__tests__/fixtures/cli-serve-parity.golden.json"
    )))
    .expect("fixture parses");
    let mut command_a = fixture["commands"][0].clone();
    command_a["commandId"] = json!("replay-a");
    let mut command_b = fixture["commands"][1].clone();
    command_b["commandId"] = json!("replay-b");
    let output = ScratchFile::new("json");
    let mut process = ServeProcess::spawn();
    process.send_json(&json!({
        "id": "open", "method": "session.open",
        "params": { "document": fixture["document"] },
    }));
    process.expect_response(&json!("open"));

    process.send_json(&json!({
        "id": "a", "method": "edit.execute", "params": { "command": command_a.clone() },
    }));
    let applied_a = process.expect_response(&json!("a"));
    assert_eq!(applied_a.pointer("/result/revision"), Some(&json!(1)));
    process.send_json(&json!({
        "id": "b", "method": "edit.execute", "params": { "command": command_b },
    }));
    let applied_b = process.expect_response(&json!("b"));
    assert_eq!(applied_b.pointer("/result/revision"), Some(&json!(2)));
    process.send_json(&json!({
        "id": "save-b", "method": "project.save", "params": { "path": output.as_path() },
    }));
    let saved_b = process.expect_response(&json!("save-b"));
    assert_eq!(saved_b.pointer("/result/revision"), Some(&json!(2)));
    let document_b: Value =
        serde_json::from_str(&fs::read_to_string(output.as_path()).expect("save B document"))
            .expect("B document parses");

    process.send_json(&json!({
        "id": "replay-a", "method": "edit.execute", "params": { "command": command_a },
    }));
    let replayed_a = process.expect_response(&json!("replay-a"));
    assert_eq!(
        replayed_a["result"], applied_a["result"],
        "retry returns the original ack"
    );
    process.send_json(&json!({ "id": "info", "method": "project.info" }));
    assert_eq!(
        process
            .expect_response(&json!("info"))
            .pointer("/result/revision"),
        Some(&json!(2)),
        "cached ack must not move the current mirror back to A"
    );
    process.send_json(&json!({
        "id": "save-replay", "method": "project.save", "params": { "path": output.as_path() },
    }));
    assert_eq!(
        process
            .expect_response(&json!("save-replay"))
            .pointer("/result/revision"),
        Some(&json!(2))
    );
    let document_after_replay: Value =
        serde_json::from_str(&fs::read_to_string(output.as_path()).expect("save after replay"))
            .expect("saved replay document parses");
    assert_eq!(
        document_after_replay, document_b,
        "B and its revision hash survive replay A"
    );

    process.send_json(&json!({ "id": "log", "method": "project.log" }));
    let log = process.expect_response(&json!("log"));
    let entries = log["result"]["entries"]
        .as_array()
        .expect("history entries");
    assert_eq!(
        entries.len(),
        2,
        "cached ack must not append a history entry: {log}"
    );
    assert_eq!(entries[0]["commandId"], json!("replay-b"));
    assert_eq!(entries[1]["commandId"], json!("replay-a"));
    process.send_json(&json!({
        "id": "diff", "method": "project.diff", "params": { "fromRevision": 2 },
    }));
    let diff = process.expect_response(&json!("diff"));
    assert_eq!(
        diff.pointer("/result/ops"),
        Some(&json!([])),
        "history snapshot equals current B: {diff}"
    );
    process.close_stdin();
    process.wait_for_success();
}

#[test]
fn serve_process_restores_executor_and_completes_group_undo_redo() {
    let fixture: Value = serde_json::from_str(include_str!(concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/../../../packages/api/__tests__/fixtures/cli-serve-parity.golden.json"
    )))
    .expect("fixture parses");
    let command = fixture["commands"][0].clone();
    let mut process = ServeProcess::spawn();
    process.send_json(&json!({ "id": 1, "method": "session.open", "params": { "document": fixture["document"] } }));
    process.expect_response(&json!(1));
    process.send_json(
        &json!({ "id": 2, "method": "project.checkpoint", "params": { "label": "base" } }),
    );
    process.expect_response(&json!(2));
    process.send_json(
        &json!({ "id": 3, "method": "edit.begin-group", "params": { "label": "gesture" } }),
    );
    process.expect_response(&json!(3));
    process.send_json(
        &json!({ "id": 4, "method": "edit.execute", "params": { "command": command.clone() } }),
    );
    let applied = process.expect_response(&json!(4));
    assert_eq!(applied.pointer("/result/status"), Some(&json!("applied")));
    process.send_json(&json!({ "id": 5, "method": "edit.end-group", "params": {} }));
    process.expect_response(&json!(5));
    for (id, method, revision) in [(6, "edit.undo", 2), (7, "edit.redo", 3)] {
        process.send_json(&json!({ "id": id, "method": method, "params": {} }));
        let response = process.expect_response(&json!(id));
        assert_eq!(response.pointer("/result/status"), Some(&json!("applied")));
        assert_eq!(response.pointer("/result/revision"), Some(&json!(revision)));
        process.send_json(&json!({
            "id": format!("diff-{id}"), "method": "project.diff",
            "params": { "fromRevision": revision },
        }));
        let diff = process.expect_response(&json!(format!("diff-{id}")));
        assert_eq!(
            diff.pointer("/result/ops"),
            Some(&json!([])),
            "{method} history snapshot: {diff}"
        );
    }
    process.send_json(&json!({ "id": "history", "method": "project.log" }));
    let history = process.expect_response(&json!("history"));
    let entries = history["result"]["entries"]
        .as_array()
        .expect("history entries");
    assert_eq!(
        entries.len(),
        3,
        "execute, undo and redo are each recorded once"
    );
    assert_eq!(entries[0]["kind"], json!("edit.redo"));
    assert_eq!(entries[1]["kind"], json!("edit.undo"));
    process.send_json(
        &json!({ "id": 8, "method": "project.restore", "params": { "checkpointId": "base" } }),
    );
    let restored = process.expect_response(&json!(8));
    assert_eq!(restored.pointer("/result/revision"), Some(&json!(0)));
    assert_eq!(
        restored.pointer("/result/document"),
        Some(&fixture["document"])
    );
    process.send_json(&json!({ "id": "restored-info", "method": "project.info" }));
    assert_eq!(
        process
            .expect_response(&json!("restored-info"))
            .pointer("/result/revision"),
        Some(&json!(0))
    );
    process.send_json(&json!({ "id": "restored-checkpoint", "method": "project.checkpoint" }));
    let checkpoint = process.expect_response(&json!("restored-checkpoint"));
    assert_eq!(
        checkpoint.pointer("/result/checkpointId"),
        Some(&json!("cp-0"))
    );
    assert_eq!(checkpoint.pointer("/result/revision"), Some(&json!(0)));
    process.send_json(&json!({ "id": "restored-undo", "method": "edit.undo" }));
    assert_error(
        &process.expect_response(&json!("restored-undo")),
        "project-error",
    );
    process
        .send_json(&json!({ "id": 9, "method": "edit.execute", "params": { "command": command } }));
    assert_eq!(
        process.expect_response(&json!(9)).pointer("/result/status"),
        Some(&json!("applied"))
    );
    process.close_stdin();
    process.wait_for_success();
}

#[test]
fn methods_one_shot_exits_successfully_with_json() {
    let mut process = ServeProcess::spawn_with_args(&["methods"]);
    process.close_stdin();
    let stdout = process.wait_for_success_collect_stdout().join("\n");
    let methods: Value = serde_json::from_str(&stdout).unwrap_or_else(|error| {
        panic!(
            "methods stdout must be JSON: {error}\nstdout:\n{}\nstderr:\n{}",
            brief(&stdout),
            process.diagnostics()
        )
    });
    assert!(methods.get("version").and_then(Value::as_str).is_some());
    assert!(
        methods["methods"]
            .as_array()
            .is_some_and(|entries| entries.iter().any(|entry| entry["name"] == "methods")),
        "methods output must include its own one-shot method entry: {methods}"
    );
}

#[test]
fn serve_process_inserts_full_media_and_restores_atomic_settings_with_history() {
    let fixture: Value = serde_json::from_str(include_str!(concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/../../../packages/api/__tests__/fixtures/cli-serve-parity.golden.json"
    )))
    .expect("fixture");
    let mut seed = fixture["document"].clone();
    seed["scenes"][0]["payload"]["tracks"]["overlay"] = json!([]);
    seed["timeline"]["frameRateNumerator"] = json!(60);
    seed["renderSettings"] =
        json!({"width":1920,"height":1080,"background":{"type":"color","color":"#123456"}});
    let projection = json!({"id":"inserted","type":"video","name":"Imported","mediaId":"source","startTime":120000,"duration":120000,"trimStart":0,"trimEnd":0,"sourceDuration":120000,"params":{"opacity":1,"transform.positionX":17}});
    let mut data = projection.clone();
    data["effects"] = json!([{"id":"fx","type":"brightness","enabled":true,"params":{"amount":0.3},"opaque":{"keep":[1,2]}}]);
    data["vendor"] = json!({"label":"中文文字"});
    let command = json!({"kind":"timeline.insert","commandId":"full-insert","expectedRevision":0,"sceneId":"scene-1","payload":{"payloadVersion":1,"element":projection,"elementData":data,"placement":{"mode":"auto","newTrackId":"new"},"mediaMetadata":{"width":320,"height":180,"fps":29.97002997}}});
    let output = ScratchFile::new("json");
    let mut process = ServeProcess::spawn();
    process.send_json(&json!({"id":"open","method":"session.open","params":{"document":seed}}));
    process.expect_response(&json!("open"));
    let mut inserted = Value::Null;
    for (id, method, revision) in [
        ("insert", "edit.execute", 1),
        ("undo", "edit.undo", 2),
        ("redo", "edit.redo", 3),
    ] {
        let params = if method == "edit.execute" {
            json!({"command":command})
        } else {
            json!({})
        };
        process.send_json(&json!({"id":id,"method":method,"params":params}));
        let ack = process.expect_response(&json!(id));
        assert_eq!(
            ack.pointer("/result/status"),
            Some(&json!("applied")),
            "{ack}"
        );
        assert_eq!(ack.pointer("/result/revision"), Some(&json!(revision)));
        let save_id = format!("save-{id}");
        process.send_json(
            &json!({"id":save_id,"method":"project.save","params":{"path":output.as_path()}}),
        );
        process.expect_response(&json!(save_id));
        let mut saved: Value =
            serde_json::from_str(&fs::read_to_string(output.as_path()).expect("saved output"))
                .expect("saved JSON");
        saved.as_object_mut().expect("document").remove("revision");
        if id == "undo" {
            let mut expected = seed.clone();
            expected.as_object_mut().expect("seed").remove("revision");
            assert_eq!(saved, expected);
        } else if id == "insert" {
            let mut expected = data.clone();
            expected["startTime"] = json!(0);
            assert_eq!(
                saved["scenes"][0]["payload"]["tracks"]["main"]["elements"],
                json!([expected])
            );
            assert_eq!(
                saved["renderSettings"],
                json!({"width":320,"height":180,"background":{"type":"color","color":"#123456"},"originalCanvasSize":{"width":320,"height":180}})
            );
            assert_eq!(saved["timeline"]["frameRateNumerator"], json!(30000));
            assert_eq!(saved["timeline"]["frameRateDenominator"], json!(1001));
            inserted = saved;
        } else {
            assert_eq!(saved, inserted);
        }
    }
    let mut rejected = command.clone();
    rejected["commandId"] = json!("rejected");
    rejected["expectedRevision"] = json!(3);
    rejected["payload"]["placement"] = json!({"mode":"explicit","trackId":"missing"});
    process
        .send_json(&json!({"id":"reject","method":"edit.execute","params":{"command":rejected}}));
    assert_error(&process.expect_response(&json!("reject")), "project-error");
    process.send_json(&json!({"id":"info","method":"project.info"}));
    assert_eq!(
        process
            .expect_response(&json!("info"))
            .pointer("/result/revision"),
        Some(&json!(3))
    );
    process.close_stdin();
    process.wait_for_success();
}

#[test]
fn serve_process_replaces_params_and_respects_explicit_unrecorded_edits() {
    let fixture: Value = serde_json::from_str(include_str!(concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/../../../packages/api/__tests__/fixtures/cli-serve-parity.golden.json"
    )))
    .expect("fixture");
    let mut seed = fixture["document"].clone();
    let element = json!({"id":"title","type":"text","name":"Title","startTime":0,"duration":120000,"trimStart":0,"trimEnd":0,"params":{"content":"Before","opacity":1,"remove":true},"vendor":{"opaque":[1,2]}});
    seed["scenes"][0]["payload"]["tracks"]["overlay"] =
        json!([{"id":"text","type":"text","name":"Text","elements":[element]}]);
    let mut process = ServeProcess::spawn();
    let output = ScratchFile::new("json");
    process.send_json(&json!({"id":"open","method":"session.open","params":{"document":seed}}));
    process.expect_response(&json!("open"));
    let edit = |id: &str, revision, record| json!({"kind":"timeline.set-params","commandId":id,"expectedRevision":revision,"sceneId":"scene-1","recordHistory":record,"payload":{"payloadVersion":1,"elementId":"title","sourceTrackId":"text","mode":"replace","params":{"content":"中文文字","opacity":0.4}}});
    process.send_json(
        &json!({"id":"params","method":"edit.execute","params":{"command":edit("replace",0,true)}}),
    );
    assert_eq!(
        process
            .expect_response(&json!("params"))
            .pointer("/result/status"),
        Some(&json!("applied"))
    );
    process.send_json(
        &json!({"id":"save","method":"project.save","params":{"path":output.as_path()}}),
    );
    process.expect_response(&json!("save"));
    let saved: Value =
        serde_json::from_str(&fs::read_to_string(output.as_path()).expect("saved params"))
            .expect("document");
    let mut expected = element.clone();
    expected["params"] = json!({"content":"中文文字","opacity":0.4});
    assert_eq!(
        saved["scenes"][0]["payload"]["tracks"]["overlay"][0]["elements"][0],
        expected
    );
    process.send_json(&json!({"id":"undo","method":"edit.undo"}));
    assert_eq!(
        process
            .expect_response(&json!("undo"))
            .pointer("/result/revision"),
        Some(&json!(2))
    );
    process.send_json(&json!({"id":"unrecorded","method":"edit.execute","params":{"command":edit("no-history",2,false)}}));
    assert_eq!(
        process
            .expect_response(&json!("unrecorded"))
            .pointer("/result/revision"),
        Some(&json!(3))
    );
    for (id, method) in [("nothing-redo", "edit.redo"), ("nothing-undo", "edit.undo")] {
        process.send_json(&json!({"id":id,"method":method}));
        assert_error(&process.expect_response(&json!(id)), "project-error");
    }
    process.close_stdin();
    process.wait_for_success();
}

#[test]
fn serve_process_preserves_empty_track_defaults_and_track_state_history() {
    let fixture: Value = serde_json::from_str(include_str!(concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/../../../packages/api/__tests__/fixtures/cli-serve-parity.golden.json"
    )))
    .expect("fixture");
    let mut seed = fixture["document"].clone();
    seed["scenes"][0]["payload"]["tracks"]["overlay"] = json!([]);
    let mut process = ServeProcess::spawn();
    let output = ScratchFile::new("json");
    process.send_json(&json!({"id":"open","method":"session.open","params":{"document":seed}}));
    process.expect_response(&json!("open"));
    let add = json!({"kind":"timeline.add-track","commandId":"add-empty","sceneId":"scene-1","expectedRevision":0,"payload":{"payloadVersion":1,"trackId":"empty-text","type":"text","placement":"default"}});
    process.send_json(&json!({"id":"add","method":"edit.execute","params":{"command":add}}));
    assert_eq!(
        process
            .expect_response(&json!("add"))
            .pointer("/result/revision"),
        Some(&json!(1))
    );
    let set = json!({"kind":"timeline.set-track-state","commandId":"hide","sceneId":"scene-1","expectedRevision":1,"payload":{"payloadVersion":1,"trackId":"empty-text","hidden":true}});
    for (id, method, revision) in [
        ("state", "edit.execute", 2),
        ("undo", "edit.undo", 3),
        ("redo", "edit.redo", 4),
    ] {
        let params = if method == "edit.execute" {
            json!({"command":set})
        } else {
            json!({})
        };
        process.send_json(&json!({"id":id,"method":method,"params":params}));
        assert_eq!(
            process
                .expect_response(&json!(id))
                .pointer("/result/revision"),
            Some(&json!(revision))
        );
        let save = format!("save-{id}");
        process.send_json(
            &json!({"id":save,"method":"project.save","params":{"path":output.as_path()}}),
        );
        process.expect_response(&json!(save));
        let saved: Value =
            serde_json::from_str(&fs::read_to_string(output.as_path()).expect("saved track"))
                .expect("document");
        assert_eq!(
            saved["scenes"][0]["payload"]["tracks"]["overlay"],
            json!([{"id":"empty-text","type":"text","name":"Text track","elements":[],"hidden":id!="undo"}])
        );
    }
    let bad = json!({"kind":"timeline.set-track-state","commandId":"bad-muted","sceneId":"scene-1","expectedRevision":4,"payload":{"payloadVersion":1,"trackId":"empty-text","muted":true,"hidden":false}});
    process.send_json(&json!({"id":"bad","method":"edit.execute","params":{"command":bad}}));
    assert_error(&process.expect_response(&json!("bad")), "project-error");
    process.send_json(&json!({"id":"info","method":"project.info"}));
    assert_eq!(
        process
            .expect_response(&json!("info"))
            .pointer("/result/revision"),
        Some(&json!(4))
    );
    process.close_stdin();
    process.wait_for_success();
}

#[test]
fn serve_process_edits_bookmarks_with_rational_snap_collision_and_history() {
    let fixture: Value = serde_json::from_str(include_str!(concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/../../../packages/api/__tests__/fixtures/cli-serve-parity.golden.json"
    )))
    .expect("fixture");
    let mut seed = fixture["document"].clone();
    seed["timeline"]["frameRateNumerator"] = json!(30000);
    seed["timeline"]["frameRateDenominator"] = json!(1001);
    let mut process = ServeProcess::spawn();
    let output = ScratchFile::new("json");
    process.send_json(&json!({"id":"open","method":"session.open","params":{"document":seed}}));
    process.expect_response(&json!("open"));
    let steps = [
        (
            json!({"action":"toggle","time":2002,"snapToFrame":true}),
            json!([{"time":4004}]),
        ),
        (
            json!({"action":"update","time":4004,"updates":{"note":"中文备注","color":"#ff0000","duration":8008}}),
            json!([{"time":4004,"note":"中文备注","color":"#ff0000","duration":8008}]),
        ),
        (
            json!({"action":"toggle","time":8008}),
            json!([{"time":4004,"note":"中文备注","color":"#ff0000","duration":8008},{"time":8008}]),
        ),
        (
            json!({"action":"move","time":4004,"toTime":8008}),
            json!([{"time":8008,"note":"中文备注","color":"#ff0000","duration":8008},{"time":8008}]),
        ),
        (
            json!({"action":"update","time":8008,"updates":{"note":null}}),
            json!([{"time":8008,"color":"#ff0000","duration":8008},{"time":8008}]),
        ),
        (json!({"action":"remove","time":8008}), json!([])),
    ];
    for (index, (mut payload, expected)) in steps.into_iter().enumerate() {
        payload["payloadVersion"] = json!(1);
        let id = format!("bookmark-{index}");
        let command = json!({"kind":"timeline.edit-bookmark","commandId":id,"sceneId":"scene-1","expectedRevision":index,"payload":payload});
        process.send_json(&json!({"id":id,"method":"edit.execute","params":{"command":command}}));
        assert_eq!(
            process
                .expect_response(&json!(id))
                .pointer("/result/revision"),
            Some(&json!(index + 1))
        );
        let save = format!("save-{index}");
        process.send_json(
            &json!({"id":save,"method":"project.save","params":{"path":output.as_path()}}),
        );
        process.expect_response(&json!(save));
        let saved: Value =
            serde_json::from_str(&fs::read_to_string(output.as_path()).expect("saved bookmarks"))
                .expect("JSON");
        assert_eq!(saved["scenes"][0]["payload"]["bookmarks"], expected);
    }
    process.send_json(&json!({"id":"undo","method":"edit.undo"}));
    assert_eq!(
        process
            .expect_response(&json!("undo"))
            .pointer("/result/revision"),
        Some(&json!(7))
    );
    process.send_json(
        &json!({"id":"save-undo","method":"project.save","params":{"path":output.as_path()}}),
    );
    process.expect_response(&json!("save-undo"));
    let saved: Value =
        serde_json::from_str(&fs::read_to_string(output.as_path()).expect("saved undo"))
            .expect("JSON");
    assert_eq!(
        saved["scenes"][0]["payload"]["bookmarks"],
        json!([{"time":8008,"color":"#ff0000","duration":8008},{"time":8008}])
    );
    process.send_json(&json!({"id":"redo","method":"edit.redo"}));
    assert_eq!(
        process
            .expect_response(&json!("redo"))
            .pointer("/result/revision"),
        Some(&json!(8))
    );
    process.close_stdin();
    process.wait_for_success();
}

#[test]
fn serve_process_extracts_and_recovers_source_audio_atomically_with_element_state_history() {
    let fixture: Value = serde_json::from_str(include_str!(concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/../../../packages/api/__tests__/fixtures/cli-serve-parity.golden.json"
    )))
    .expect("fixture");
    let video = json!({"id":"source","type":"video","name":"Source","mediaId":"media","startTime":120000,"duration":120000,"trimStart":60000,"trimEnd":60000,"sourceDuration":360000,"retime":{"rate":2,"maintainPitch":false},"params":{"opacity":0.5,"volume":-6,"muted":true},"isSourceAudioEnabled":true,"hidden":false,"vendor":{"keep":true},"animations":{"volume":{"keys":[{"id":"volume-a","time":0,"value":-12,"segmentToNext":"linear","tangentMode":"auto"},{"id":"volume-b","time":120000,"value":-6,"segmentToNext":"linear","tangentMode":"auto"}]},"opacity":{"keys":[{"id":"opacity-key","time":0,"value":0.5,"segmentToNext":"linear","tangentMode":"auto"}]}}});
    let mut seed = fixture["document"].clone();
    seed["scenes"][0]["payload"]["tracks"]["overlay"] = json!([]);
    seed["scenes"][0]["payload"]["tracks"]["main"]["elements"] = json!([video]);
    let mut process = ServeProcess::spawn();
    let output = ScratchFile::new("json");
    process.send_json(&json!({"id":"open","method":"session.open","params":{"document":seed}}));
    process.expect_response(&json!("open"));
    let toggle = |id: &str, revision, audio: &str, track: &str, available| json!({"kind":"timeline.toggle-source-audio","commandId":id,"sceneId":"scene-1","expectedRevision":revision,"payload":{"payloadVersion":1,"elementId":"source","sourceTrackId":"main","audioElementId":audio,"newTrackId":track,"mediaAvailable":available,"mediaHasAudio":available}});
    let mut extracted = Value::Null;
    for (id, method, revision) in [
        ("extract", "edit.execute", 1),
        ("undo", "edit.undo", 2),
        ("redo", "edit.redo", 3),
    ] {
        let params = if method == "edit.execute" {
            json!({"command":toggle("extract",0,"audio","audio-track",true)})
        } else {
            json!({})
        };
        process.send_json(&json!({"id":id,"method":method,"params":params}));
        let result = process.expect_response(&json!(id));
        assert_eq!(
            result.pointer("/result/revision"),
            Some(&json!(revision)),
            "{result}"
        );
        let save = format!("save-{id}");
        process.send_json(
            &json!({"id":save,"method":"project.save","params":{"path":output.as_path()}}),
        );
        process.expect_response(&json!(save));
        let saved: Value =
            serde_json::from_str(&fs::read_to_string(output.as_path()).expect("saved audio"))
                .expect("JSON");
        let scene = &saved["scenes"][0]["payload"];
        if id == "undo" {
            assert_eq!(scene, &seed["scenes"][0]["payload"]);
        } else if id == "redo" {
            assert_eq!(scene, &extracted);
        } else {
            let audio = &scene["tracks"]["audio"][0]["elements"][0];
            assert_eq!(audio["id"], "audio");
            for key in [
                "mediaId",
                "name",
                "startTime",
                "duration",
                "trimStart",
                "trimEnd",
                "sourceDuration",
                "retime",
            ] {
                assert_eq!(audio[key], video[key], "{key}");
            }
            assert_eq!(audio["type"], "audio");
            assert_eq!(audio["sourceType"], "upload");
            assert_eq!(audio["params"], json!({"volume":-6,"muted":true}));
            assert_eq!(audio["animations"].as_object().unwrap().len(), 1);
            let keys = audio["animations"]["volume"]["keys"].as_array().unwrap();
            assert_eq!(keys.len(), 2);
            assert_ne!(
                keys[0]["id"],
                video["animations"]["volume"]["keys"][0]["id"]
            );
            assert_eq!(keys[0]["value"], -12);
            assert_eq!(
                scene["tracks"]["main"]["elements"][0]["isSourceAudioEnabled"],
                false
            );
            assert_eq!(
                scene["tracks"]["main"]["elements"][0]["vendor"],
                video["vendor"]
            );
            extracted = scene.clone();
        }
    }
    process.send_json(&json!({"id":"recover","method":"edit.execute","params":{"command":toggle("recover",3,"unused","unused-track",false)}}));
    assert_eq!(
        process
            .expect_response(&json!("recover"))
            .pointer("/result/revision"),
        Some(&json!(4))
    );
    let state = json!({"kind":"timeline.set-element-state","commandId":"hide","sceneId":"scene-1","expectedRevision":4,"payload":{"payloadVersion":1,"elementId":"source","sourceTrackId":"main","hidden":true}});
    process.send_json(&json!({"id":"hide","method":"edit.execute","params":{"command":state}}));
    assert_eq!(
        process
            .expect_response(&json!("hide"))
            .pointer("/result/revision"),
        Some(&json!(5))
    );
    process.send_json(
        &json!({"id":"save-final","method":"project.save","params":{"path":output.as_path()}}),
    );
    process.expect_response(&json!("save-final"));
    let saved: Value =
        serde_json::from_str(&fs::read_to_string(output.as_path()).expect("saved recovery"))
            .expect("JSON");
    let scene = &saved["scenes"][0]["payload"];
    assert_eq!(scene["tracks"]["audio"], extracted["tracks"]["audio"]);
    assert_eq!(
        scene["tracks"]["main"]["elements"][0]["isSourceAudioEnabled"],
        true
    );
    assert_eq!(scene["tracks"]["main"]["elements"][0]["hidden"], true);
    process.close_stdin();
    process.wait_for_success();
}

#[test]
fn serve_process_edits_complete_clip_effects_without_losing_metadata_order_or_animation() {
    let fixture: Value = serde_json::from_str(include_str!(concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/../../../packages/api/__tests__/fixtures/cli-serve-parity.golden.json"
    )))
    .expect("fixture");
    let animation = json!({"effects.fx-a.params.amount":{"keys":[{"id":"fx-key","time":0,"value":0.2,"segmentToNext":"linear","tangentMode":"auto"}]}});
    let video = json!({"id":"clip","type":"video","name":"Source","mediaId":"media","startTime":0,"duration":120000,"trimStart":0,"trimEnd":0,"params":{"opacity":0.8},"effects":[],"animations":animation,"vendor":{"keep":true}});
    let mut seed = fixture["document"].clone();
    seed["scenes"][0]["payload"]["tracks"]["overlay"] = json!([]);
    seed["scenes"][0]["payload"]["tracks"]["main"]["elements"] = json!([video]);
    let mut process = ServeProcess::spawn();
    let output = ScratchFile::new("json");
    process.send_json(&json!({"id":"open","method":"session.open","params":{"document":seed}}));
    process.expect_response(&json!("open"));
    let a = json!({"id":"fx-a","type":"effect-brightness","params":{"amount":0.2,"keep":true},"enabled":true,"vendor":{"opaque":[1,2]}});
    let b = json!({"id":"fx-b","type":"effect-brightness","params":{"amount":0.1},"enabled":true});
    let mut changed = a.clone();
    changed["params"]["amount"] = json!(0.4);
    let mut disabled = changed.clone();
    disabled["enabled"] = json!(false);
    let mut preview = disabled.clone();
    preview["params"]["amount"] = json!(0.6);
    let steps = [
        (json!({"action":"add","effect":a}), json!([a])),
        (json!({"action":"add","effect":b}), json!([a, b])),
        (
            json!({"action":"params","effectId":"fx-a","params":{"amount":0.4}}),
            json!([changed, b]),
        ),
        (
            json!({"action":"set-enabled","effectId":"fx-a","enabled":false}),
            json!([disabled, b]),
        ),
        (
            json!({"action":"reorder","fromIndex":0,"toIndex":1}),
            json!([b, disabled]),
        ),
        (
            json!({"action":"replace-list","effects":[b,preview]}),
            json!([b, preview]),
        ),
        (json!({"action":"remove","effectId":"fx-a"}), json!([b])),
    ];
    for (index, (mut payload, expected)) in steps.into_iter().enumerate() {
        payload["payloadVersion"] = json!(1);
        payload["elementId"] = json!("clip");
        payload["sourceTrackId"] = json!("main");
        let id = format!("effect-{index}");
        process.send_json(&json!({"id":id,"method":"edit.execute","params":{"command":{"kind":"timeline.edit-effect","commandId":id,"sceneId":"scene-1","expectedRevision":index,"payload":payload}}}));
        let result = process.expect_response(&json!(id));
        assert_eq!(
            result.pointer("/result/revision"),
            Some(&json!(index + 1)),
            "{result}"
        );
        let save = format!("save-effect-{index}");
        process.send_json(
            &json!({"id":save,"method":"project.save","params":{"path":output.as_path()}}),
        );
        process.expect_response(&json!(save));
        let saved: Value =
            serde_json::from_str(&fs::read_to_string(output.as_path()).expect("saved effects"))
                .expect("JSON");
        let clip = &saved["scenes"][0]["payload"]["tracks"]["main"]["elements"][0];
        assert_eq!(clip["effects"], expected);
        assert_eq!(clip["animations"], animation);
        assert_eq!(clip["vendor"], video["vendor"]);
        assert_eq!(clip["params"], video["params"]);
    }
    for (id, method, revision, expected) in [
        ("undo", "edit.undo", 8, json!([b, preview])),
        ("redo", "edit.redo", 9, json!([b])),
    ] {
        process.send_json(&json!({"id":id,"method":method}));
        assert_eq!(
            process
                .expect_response(&json!(id))
                .pointer("/result/revision"),
            Some(&json!(revision))
        );
        let save = format!("save-{id}");
        process.send_json(
            &json!({"id":save,"method":"project.save","params":{"path":output.as_path()}}),
        );
        process.expect_response(&json!(save));
        let saved: Value = serde_json::from_str(
            &fs::read_to_string(output.as_path()).expect("saved effect history"),
        )
        .expect("JSON");
        assert_eq!(
            saved["scenes"][0]["payload"]["tracks"]["main"]["elements"][0]["effects"],
            expected
        );
    }
    process.close_stdin();
    process.wait_for_success();
}

#[test]
fn serve_process_edits_complete_masks_with_animated_geometry_and_history() {
    fn save(process: &mut ServeProcess, output: &ScratchFile, id: &str) -> Value {
        process.send_json(
            &json!({"id":id,"method":"project.save","params":{"path":output.as_path()}}),
        );
        process.expect_response(&json!(id));
        serde_json::from_str(&fs::read_to_string(output.as_path()).expect("saved project"))
            .expect("JSON")
    }
    fn assert_scene(actual: &Value, expected: &Value) {
        let mut actual = actual.clone();
        if let Some(points) = expected
            .pointer("/tracks/main/elements/0/masks/0/params/path")
            .and_then(Value::as_array)
        {
            let observed = actual
                .pointer("/tracks/main/elements/0/masks/0/params/path")
                .and_then(Value::as_array)
                .expect("array path");
            assert_eq!(observed.len(), points.len());
            for (observed, point) in observed.iter().zip(points) {
                assert_eq!(
                    observed.as_object().unwrap().len(),
                    point.as_object().unwrap().len()
                );
                for (key, value) in point.as_object().unwrap() {
                    if let Some(number) = value.as_f64() {
                        assert!(
                            (observed[key].as_f64().expect("coordinate") - number).abs() < 1e-9,
                            "point {} {key}",
                            point["id"]
                        );
                    } else {
                        assert_eq!(observed[key], *value);
                    }
                }
            }
            actual["tracks"]["main"]["elements"][0]["masks"][0]["params"]["path"] =
                Value::Array(points.clone());
        }
        assert_eq!(&actual, expected);
    }
    let fixture: Value = serde_json::from_str(include_str!(concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/../../../packages/api/__tests__/fixtures/cli-serve-parity.golden.json"
    )))
    .expect("fixture");
    let p = |id: &str, x: f64, y: f64, ix: f64, iy: f64, ox: f64, oy: f64| json!({"id":id,"x":x,"y":y,"inX":ix,"inY":iy,"outX":ox,"outY":oy,"vendor":{"point":id}});
    let points = json!([
        p("a", -0.4, 0.0, 0.0, 0.0, 0.2, 0.4),
        p("b", 0.4, 0.0, -0.2, 0.4, 0.0, 0.0),
        p("c", 0.0, -0.4, 0.0, 0.0, 0.0, 0.0)
    ]);
    let mask = json!({"id":"m","type":"freeform","params":{"path":points,"closed":true,"centerX":0.0,"centerY":0.0,"rotation":0.0,"scale":1.0,"feather":10,"inverted":false,"vendor":{"opaque":[1,true,null]}},"vendor":{"mask":true}});
    let keys = json!([{"id":"left","time":0,"value":0.0,"segmentToNext":"linear","tangentMode":"flat","vendor":{"key":"left"}},{"id":"right","time":100,"value":0.2,"segmentToNext":"linear","tangentMode":"flat","vendor":{"key":"right"}}]);
    let video = json!({"id":"clip","type":"video","name":"Mask source","mediaId":"media","startTime":0,"duration":120000,"trimStart":0,"trimEnd":0,"params":{"opacity":0.8},"masks":[mask],"animations":{"masks.m.params.centerX":{"keys":keys,"vendor":{"channel":true}},"opacity":{"keys":[{"id":"opacity","time":0,"value":0.8}],"vendor":"keep"},"masks.m.params.vendor":{"opaque":"retain"}},"vendor":{"element":true}});
    let mut seed = fixture["document"].clone();
    seed["scenes"][0]["payload"]["tracks"]["main"]["elements"] = json!([video]);
    let graphic = json!({"id":"graphic","type":"graphic","name":"Adjacent graphic","definitionId":"shape:rectangle","startTime":0,"duration":120000,"trimStart":0,"trimEnd":0,"params":{"opacity":0.7},"masks":[],"vendor":{"collateral":[true,{"opaque":[1,2]}]}});
    let audio = json!({"id":"audio","type":"audio","name":"Unsupported mask target","startTime":0,"duration":120000,"trimStart":0,"trimEnd":0,"sourceType":"upload","mediaId":"audio-media","params":{"volume":-6.0},"vendor":{"audio":true}});
    seed["scenes"][0]["payload"]["tracks"]["overlay"] = json!([{"id":"graphics","name":"Adjacent graphics","type":"graphic","hidden":false,"elements":[graphic],"vendor":{"track":true}}]);
    seed["scenes"][0]["payload"]["tracks"]["audio"] = json!([{"id":"audio-track","name":"Audio","type":"audio","muted":false,"elements":[audio],"vendor":{"track":true}}]);
    let bounds = json!({"cx":100.0,"cy":100.0,"width":200.0,"height":100.0,"rotation":37.0});
    let mut expected = seed["scenes"][0]["payload"].clone();
    let mut before_remove = Value::Null;
    let mut process = ServeProcess::spawn();
    let output = ScratchFile::new("json");
    process.send_json(&json!({"id":"open","method":"session.open","params":{"document":seed}}));
    let open_reply = process.expect_response(&json!("open"));
    assert!(
        open_reply.get("session").is_some(),
        "mask session.open failed: {open_reply}"
    );
    let mut actions = vec![
        json!({"action":"set-inverted","maskId":"m","inverted":true}),
        json!({"action":"params","maskId":"m","params":{"centerX":0.4,"label":"changed"},"localTime":50,"keyframeIds":{"centerX":"mid"}}),
        json!({"action":"delete-points","maskId":"m","pointIds":["c"]}),
        json!({"action":"insert-point","maskId":"m","pointId":"inserted","segmentIndex":0,"canvasPoint":{"x":160.0,"y":130.0},"bounds":bounds,"localTime":75}),
        json!({"action":"append-point","maskId":"m","pointId":"appended","canvasPoint":{"x":250.0,"y":150.0},"bounds":bounds,"localTime":75}),
        json!({"action":"replace-list","masks":[{"id":"m","type":"plugin:mask","params":{"nested":{"opaque":[1,true,null]}},"vendor":{"keep":true}}]}),
        json!({"action":"remove","maskId":"m"}),
    ];
    for (index, payload) in actions.iter_mut().enumerate() {
        payload["payloadVersion"] = json!(1);
        payload["elementId"] = json!("clip");
        payload["sourceTrackId"] = json!("main");
        let id = format!("mask-{index}");
        process.send_json(&json!({"id":id,"method":"edit.execute","params":{"command":{"kind":"timeline.edit-mask","commandId":id,"sceneId":"scene-1","expectedRevision":index,"payload":payload}}}));
        let reply = process.expect_response(&json!(id));
        assert_eq!(
            reply.pointer("/result/revision"),
            Some(&json!(index + 1)),
            "mask action {index} failed: {reply}"
        );
        let save_request_id = format!("save-{id}");
        process.send_json(&json!({"id":save_request_id,"method":"project.save","params":{"path":output.as_path()}}));
        process.expect_response(&json!(save_request_id));
        let saved: Value =
            serde_json::from_str(&fs::read_to_string(output.as_path()).expect("saved mask"))
                .expect("JSON");
        let element = &saved["scenes"][0]["payload"]["tracks"]["main"]["elements"][0];
        assert_eq!(element["vendor"], video["vendor"]);
        assert_eq!(
            element["animations"]["opacity"],
            video["animations"]["opacity"]
        );
        if index == 1 {
            assert_eq!(element["masks"][0]["params"]["centerX"], 0.0);
            assert!(element["animations"]["masks.m.params.centerX"]["keys"]
                .as_array()
                .unwrap()
                .iter()
                .any(|key| key["id"] == "mid" && key["time"] == 50));
        }
        if index == 3 {
            let path = element["masks"][0]["params"]["path"]
                .as_array()
                .expect("array path");
            assert_eq!(path[1]["id"], "inserted");
            assert!(path[1]["x"].as_f64().unwrap().abs() < 1e-9);
        }
        if index == 5 {
            assert_eq!(element["masks"][0]["vendor"], json!({"keep":true}));
        }
        {
            let target = &mut expected["tracks"]["main"]["elements"][0];
            match index {
                0 => target["masks"][0]["params"]["inverted"] = json!(true),
                1 => {
                    target["masks"][0]["params"]["label"] = json!("changed");
                    target["animations"]["masks.m.params.centerX"]["keys"] = json!([
                        {"id":"left","time":0,"value":0.0,"segmentToNext":"linear","tangentMode":"flat","vendor":{"key":"left"}},
                        {"id":"mid","time":50,"value":0.4,"segmentToNext":"linear","tangentMode":"flat"},
                        {"id":"right","time":100,"value":0.2,"segmentToNext":"linear","tangentMode":"flat","vendor":{"key":"right"}}
                    ]);
                }
                2 => { target["masks"][0]["params"]["path"] = json!([p("a",-0.4,0.0,0.0,0.0,0.2,0.4),p("b",0.4,0.0,-0.2,0.4,0.0,0.0)]); target["masks"][0]["params"]["closed"] = json!(false); }
                3 => target["masks"][0]["params"]["path"] = json!([p("a",-0.4,0.0,0.0,0.0,0.1,0.2),{"id":"inserted","x":0.0,"y":0.3,"inX":-0.15,"inY":0.0,"outX":0.15,"outY":0.0},p("b",0.4,0.0,-0.1,0.2,0.0,0.0)]),
                4 => target["masks"][0]["params"]["path"].as_array_mut().unwrap().push(json!({"id":"appended","x":0.45,"y":0.5,"inX":0.0,"inY":0.0,"outX":0.0,"outY":0.0})),
                5 => target["masks"] = json!([{"id":"m","type":"plugin:mask","params":{"nested":{"opaque":[1,true,null]}},"vendor":{"keep":true}}]),
                6 => { target["masks"] = json!([]); target["animations"].as_object_mut().unwrap().remove("masks.m.params.centerX"); }
                _ => panic!("unexpected fixed mask step"),
            }
        }
        if index == 5 {
            before_remove = expected.clone();
        }
        assert_scene(&saved["scenes"][0]["payload"], &expected);
        if index == 3 {
            let bad = json!({"payloadVersion":1,"elementId":"clip","sourceTrackId":"main","action":"insert-point","maskId":"m","pointId":"bad","segmentIndex":99,"canvasPoint":{"x":0.0,"y":0.0},"bounds":bounds,"localTime":75});
            let unsupported = json!({"payloadVersion":1,"elementId":"audio","sourceTrackId":"audio-track","action":"replace-list","masks":[]});
            for (id, payload) in [
                ("bad-live-mask-segment", bad),
                ("unsupported-audio-mask", unsupported),
            ] {
                process.send_json(&json!({"id":id,"method":"edit.execute","params":{"command":{"kind":"timeline.edit-mask","commandId":id,"sceneId":"scene-1","expectedRevision":4,"payload":payload}}}));
                assert_error(&process.expect_response(&json!(id)), "project-error");
            }
            let batch = json!({"kind":"timeline.batch","commandId":"late-mask-batch","sceneId":"scene-1","expectedRevision":4,"payload":{"payloadVersion":1,"operations":[
                {"kind":"timeline.edit-mask","payload":{"payloadVersion":1,"elementId":"clip","sourceTrackId":"main","action":"set-inverted","maskId":"m","inverted":false}},
                {"kind":"timeline.edit-mask","payload":{"payloadVersion":1,"elementId":"clip","sourceTrackId":"main","action":"remove","maskId":"absent"}}
            ]}});
            process.send_json(
                &json!({"id":"late-mask-batch","method":"edit.execute","params":{"command":batch}}),
            );
            assert_error(
                &process.expect_response(&json!("late-mask-batch")),
                "project-error",
            );
            assert_scene(
                &save(&mut process, &output, "save-mask-failures")["scenes"][0]["payload"],
                &expected,
            );
        }
    }
    process.send_json(&json!({"id":"undo","method":"edit.undo"}));
    assert_eq!(
        process
            .expect_response(&json!("undo"))
            .pointer("/result/revision"),
        Some(&json!(8))
    );
    assert_scene(
        &save(&mut process, &output, "save-mask-undo")["scenes"][0]["payload"],
        &before_remove,
    );
    process.send_json(&json!({"id":"redo","method":"edit.redo"}));
    assert_eq!(
        process
            .expect_response(&json!("redo"))
            .pointer("/result/revision"),
        Some(&json!(9))
    );
    assert_scene(
        &save(&mut process, &output, "save-mask-redo")["scenes"][0]["payload"],
        &expected,
    );
    for (id, payload) in [
        (
            "bad-segment",
            json!({"action":"insert-point","maskId":"m","pointId":"bad","segmentIndex":99,"canvasPoint":{"x":0.0,"y":0.0},"bounds":bounds,"localTime":75}),
        ),
        ("wrong-source", json!({"action":"replace-list","masks":[]})),
    ] {
        let mut payload = payload;
        payload["payloadVersion"] = json!(1);
        payload["elementId"] = json!("clip");
        payload["sourceTrackId"] = json!(if id == "wrong-source" {
            "missing"
        } else {
            "main"
        });
        process.send_json(&json!({"id":id,"method":"edit.execute","params":{"command":{"kind":"timeline.edit-mask","commandId":id,"sceneId":"scene-1","expectedRevision":9,"payload":payload}}}));
        assert_error(&process.expect_response(&json!(id)), "project-error");
    }
    process.send_json(&json!({"id":"info","method":"project.info"}));
    assert_eq!(
        process
            .expect_response(&json!("info"))
            .pointer("/result/revision"),
        Some(&json!(9))
    );
    let persisted = save(&mut process, &output, "save-mask-final");
    assert_scene(&persisted["scenes"][0]["payload"], &expected);
    process.close_stdin();
    process.wait_for_success();
    let mut reopened = ServeProcess::spawn();
    reopened.send_json(
        &json!({"id":"reopen-mask","method":"session.open","params":{"document":persisted}}),
    );
    reopened.expect_response(&json!("reopen-mask"));
    assert_scene(
        &save(&mut reopened, &output, "save-reopened-mask")["scenes"][0]["payload"],
        &expected,
    );
    reopened.close_stdin();
    reopened.wait_for_success();
}

#[test]
fn serve_process_opens_raw_gauge_projects_and_preserves_canonical_edits() {
    fn rpc(process: &mut ServeProcess, id: &str, method: &str, params: Value) -> Value {
        process.send_json(&json!({"id":id,"method":method,"params":params}));
        let reply = process.expect_response(&json!(id));
        assert!(reply.get("error").is_none(), "{method} failed: {reply}");
        reply
    }
    fn save(process: &mut ServeProcess, file: &ScratchFile, id: &str, revision: u64) -> Value {
        let reply = rpc(process, id, "project.save", json!({"path":file.as_path()}));
        assert_eq!(
            reply["result"]["revision"],
            json!(revision),
            "save reply: {reply}"
        );
        serde_json::from_str(&fs::read_to_string(file.as_path()).expect("saved raw project"))
            .expect("saved raw project JSON")
    }
    fn assert_document(actual: &Value, expected: &Value, revision: u64, edited_scene: usize) {
        assert_eq!(
            actual["revision"]["counter"],
            json!(revision),
            "document: {actual}"
        );
        let mut actual = actual.clone();
        let mut expected = expected.clone();
        actual.as_object_mut().unwrap().remove("revision");
        expected.as_object_mut().unwrap().remove("revision");
        // These are the only engine-owned fields outside the intended raw edit.
        actual["scenes"][edited_scene]
            .as_object_mut()
            .unwrap()
            .remove("payloadHash");
        expected["scenes"][edited_scene]
            .as_object_mut()
            .unwrap()
            .remove("payloadHash");
        assert_eq!(actual, expected, "complete raw document and wrapper oracle");
    }
    fn info(scene_id: &str, name: &str, revision: u64, scene_count: usize) -> Value {
        json!({"projectId":"prj-parity","schemaVersion":2,"revision":revision,
            "sceneId":scene_id,"sceneName":name,"sceneCount":scene_count})
    }
    fn timeline(scene_id: &str) -> Value {
        json!({"sceneId":scene_id,"bookmarkCount":1,"tracks":[
            {"id":"gauges","type":"graphic","name":"Gauges","hidden":false,"elements":[
                {"id":"speed","type":"gauge","name":"Speed","startTimeTicks":30000,"durationTicks":60000}]},
            {"id":"main","type":"video","name":"Main","hidden":false,"elements":[
                {"id":"clip","type":"video","name":"Mask source","startTimeTicks":0,"durationTicks":120000}]},
            {"id":"sound","type":"audio","name":"Sound","hidden":false,"elements":[
                {"id":"audio","type":"audio","name":"Audio","startTimeTicks":0,"durationTicks":120000}]}
        ]})
    }
    fn query(process: &mut ServeProcess, scene_id: &str, name: &str, revision: u64) {
        let reply = rpc(process, "raw-info", "project.info", json!({}));
        assert_eq!(
            reply["result"],
            info(scene_id, name, revision, 2),
            "info: {reply}"
        );
        let reply = rpc(process, "raw-query", "timeline.get", json!({}));
        assert_eq!(
            reply["result"],
            timeline(scene_id),
            "ordered raw timeline: {reply}"
        );
    }
    fn inspect(file: &ScratchFile) -> Value {
        let path = file.as_path().to_str().expect("UTF-8 project path");
        let mut process = ServeProcess::spawn_with_args(&["inspect", "--project", path]);
        process.close_stdin();
        let stdout = process.wait_for_success_collect_stdout().join("\n");
        serde_json::from_str(&stdout).unwrap_or_else(|error| {
            panic!(
                "inspect JSON: {error}; stdout={stdout}; stderr={}",
                process.diagnostics()
            )
        })
    }
    fn mask_command(id: &str, revision: u64, action: Value) -> Value {
        let mut payload = json!({"payloadVersion":1,"elementId":"clip","sourceTrackId":"main"});
        payload
            .as_object_mut()
            .unwrap()
            .extend(action.as_object().unwrap().clone());
        json!({"kind":"timeline.edit-mask","commandId":id,"sceneId":"wrapped-ref",
            "expectedRevision":revision,"payload":payload})
    }
    fn apply(process: &mut ServeProcess, id: &str, command: &Value, revision: u64) -> Value {
        let reply = rpc(process, id, "edit.execute", json!({"command":command}));
        assert_eq!(reply["result"]["status"], "applied", "edit ack: {reply}");
        assert_eq!(
            reply["result"]["revision"],
            json!(revision),
            "edit ack: {reply}"
        );
        reply
    }
    fn history(process: &mut ServeProcess, ids: &[&str]) {
        let reply = rpc(process, "raw-log", "project.log", json!({}));
        let entries = reply["result"]["entries"]
            .as_array()
            .unwrap_or_else(|| panic!("history shape: {reply}"));
        assert_eq!(entries.len(), ids.len(), "history: {reply}");
        for (entry, id) in entries.iter().zip(ids) {
            assert_eq!(entry["commandId"], *id, "history: {reply}");
        }
    }

    let fixture: Value = serde_json::from_str(include_str!(concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/../../../packages/api/__tests__/fixtures/cli-serve-parity.golden.json"
    )))
    .expect("existing typed-readable project fixture");
    let gauge = json!({"id":"speed","type":"gauge","name":"Speed","gaugeId":"gauge-speed",
        "sourceElementId":"clip","mediaId":"telemetry","bindings":{"value":"speed"},
        "props":{"dp":1,"displayUnit":"km/h"},"unitSystem":"metric","hidden":false,
        "startTime":30000,"duration":60000,"trimStart":0,"trimEnd":0,
        "params":{"opacity":1.0,"transform.scaleX":1.0,"transform.scaleY":1.0,"blendMode":"normal"},
        "effects":[{"id":"gauge-fx","type":"plugin:gauge","params":{"amount":0.2},"enabled":true,"vendor":[null,true]}],
        "animations":{"opacity":{"keys":[{"id":"gauge-key","time":0,"value":1.0,"vendor":{"key":true}}],"vendor":{"channel":true}}},
        "vendor":{"gauge":[null,{"future":true}],"opaque":"中文"}});
    let mask = json!({"id":"m","type":"freeform","params":{"closed":true,
        "centerX":0.0,"centerY":0.0,"rotation":0.0,"scale":1.0,"feather":10,"inverted":false,
        "path":[{"id":"a","x":-0.5,"y":0.0,"inX":0.0,"inY":0.0,"outX":0.25,"outY":0.5,"vendor":{"point":"a"}},
            {"id":"b","x":0.5,"y":0.0,"inX":-0.25,"inY":0.5,"outX":0.0,"outY":0.0,"vendor":{"point":"b"}}],
        "vendor":{"params":[1,true,null]}},"vendor":{"mask":{"retain":true}}});
    let video = json!({"id":"clip","type":"video","name":"Mask source","mediaId":"media",
        "startTime":0,"duration":120000,"trimStart":0,"trimEnd":0,"sourceDuration":120000,
        "params":{"opacity":0.8},"masks":[mask],"effects":[
            {"id":"fx","type":"plugin:effect","params":{"amount":0.3},"enabled":true,"vendor":{"effect":true}}],
        "animations":{"masks.m.params.centerX":{"keys":[
            {"id":"left","time":0,"value":0.0,"segmentToNext":"linear","vendor":{"key":"left"}},
            {"id":"right","time":100,"value":0.2,"vendor":{"key":"right"}}],
            "extrapolation":{"before":"hold","after":"hold"},"vendor":{"channel":true}},
            "opacity":{"keys":[{"id":"opacity","time":0,"value":0.8}],"vendor":"keep"},
            "plugin:opaque":{"future":[null,true]}},"vendor":{"element":[1,{"opaque":true}]}});
    let audio = json!({"id":"audio","type":"audio","name":"Audio","sourceType":"upload",
        "mediaId":"audio-media","startTime":0,"duration":120000,"trimStart":0,"trimEnd":0,
        "params":{"volume":-6.0},"vendor":{"audio":true}});
    let mut scene = fixture["document"]["scenes"][0]["payload"].clone();
    scene["id"] = json!("wrapped-ref");
    scene["name"] = json!("Raw gauge current");
    scene["isMain"] = json!(false);
    scene["bookmarks"] = json!([{"time":30000,"note":"raw marker","vendor":{"bookmark":true}}]);
    scene["vendor"] = json!({"scene":[1,null,{"future":true}]});
    scene["tracks"]["vendor"] = json!({"container":"keep"});
    scene["tracks"]["main"]["elements"] = json!([video]);
    scene["tracks"]["main"]["vendor"] = json!({"main":"keep"});
    scene["tracks"]["overlay"] = json!([{"id":"gauges","type":"graphic","name":"Gauges",
        "hidden":false,"elements":[gauge],"vendor":{"track":"gauge"}}]);
    scene["tracks"]["audio"] = json!([{"id":"sound","type":"audio","name":"Sound",
        "muted":false,"elements":[audio],"vendor":{"track":"audio"}}]);
    let mut bare = scene.clone();
    bare["id"] = json!("bare-ref");
    bare["name"] = json!("Bare main");
    bare["isMain"] = json!(true);
    let mut seed = fixture["document"].clone();
    seed["metadata"]["host"]["platform"] = json!("windows");
    seed["metadata"]["host"]["appVersion"] = json!("0.1.0");
    seed["currentSceneId"] = json!("wrapped-ref");
    let reference = &fixture["document"]["scenes"][0];
    let mut bare_ref = reference.clone();
    bare_ref["sceneId"] = json!("bare-ref");
    bare_ref["payload"] = bare;
    let mut wrapped_ref = reference.clone();
    wrapped_ref["sceneId"] = json!("wrapped-ref");
    wrapped_ref["payload"] = json!({"scenePayload":scene,"schemaVersion":1,
        "vendor":{"wrapper":[null,true,{"retain":"all"}]}});
    seed["scenes"] = json!([bare_ref, wrapped_ref]);
    for scene in seed["scenes"].as_array_mut().unwrap() {
        scene["payloadHash"] = json!("0".repeat(64));
        scene["payload"]["payloadHash"] = json!("0".repeat(64));
    }
    let output = ScratchFile::new("json");
    let png = ScratchFile::new("png");
    let mut process = ServeProcess::spawn();
    let opened = rpc(
        &mut process,
        "raw-open",
        "session.open",
        json!({"document":seed}),
    );
    assert_eq!(
        opened,
        json!({"id":"raw-open","protocolVersion":"1.2.0",
        "session":info("wrapped-ref","Raw gauge current",0,2)}),
        "open: {opened}"
    );
    query(&mut process, "wrapped-ref", "Raw gauge current", 0);
    let a = mask_command(
        "raw-mask-a",
        0,
        json!({"action":"params","maskId":"m","params":{"feather":12},"localTime":0}),
    );
    let ack_a = apply(&mut process, "raw-a", &a, 1);
    let mut after_a = seed.clone();
    after_a["scenes"][1]["payload"]["scenePayload"]["tracks"]["main"]["elements"][0]["masks"][0]
        ["params"]["feather"] = json!(12);
    let first_save = save(&mut process, &output, "raw-save-a", 1);
    assert_document(&first_save, &after_a, 1, 1);
    history(&mut process, &["raw-mask-a"]);
    for (id, method, revision, expected) in [
        ("raw-undo", "edit.undo", 2, &seed),
        ("raw-redo", "edit.redo", 3, &after_a),
    ] {
        let reply = rpc(&mut process, id, method, json!({}));
        assert_eq!(reply["result"]["status"], "applied", "{method}: {reply}");
        assert_eq!(
            reply["result"]["revision"],
            json!(revision),
            "{method}: {reply}"
        );
        assert_document(
            &save(&mut process, &output, "raw-save-history", revision),
            expected,
            revision,
            1,
        );
    }
    let b = mask_command(
        "raw-mask-b",
        3,
        json!({"action":"set-inverted","maskId":"m","inverted":true}),
    );
    apply(&mut process, "raw-b", &b, 4);
    let mut after_b = after_a.clone();
    after_b["scenes"][1]["payload"]["scenePayload"]["tracks"]["main"]["elements"][0]["masks"][0]
        ["params"]["inverted"] = json!(true);
    let live = save(&mut process, &output, "raw-live", 4);
    assert_document(&live, &after_b, 4, 1);
    let before_replay_log = rpc(&mut process, "before-replay-log", "project.log", json!({}));
    let replay = apply(&mut process, "raw-cached-a", &a, 1);
    assert_eq!(
        replay["result"], ack_a["result"],
        "cached original acknowledgement: {replay}"
    );
    query(&mut process, "wrapped-ref", "Raw gauge current", 4);
    assert_eq!(
        save(&mut process, &output, "raw-after-replay", 4),
        live,
        "cached ack must not downgrade the live document or hashes"
    );
    let after_replay_log = rpc(&mut process, "after-replay-log", "project.log", json!({}));
    assert_eq!(
        after_replay_log["result"], before_replay_log["result"],
        "cached ack history"
    );

    let mut wrong_source = mask_command(
        "raw-wrong-source",
        4,
        json!({"action":"replace-list","masks":[]}),
    );
    wrong_source["payload"]["sourceTrackId"] = json!("gauges");
    let mut unsupported = mask_command(
        "raw-unsupported",
        4,
        json!({"action":"replace-list","masks":[]}),
    );
    unsupported["payload"]["elementId"] = json!("audio");
    unsupported["payload"]["sourceTrackId"] = json!("sound");
    let late_batch = json!({"kind":"timeline.batch","commandId":"raw-late-batch","sceneId":"wrapped-ref",
    "expectedRevision":4,"payload":{"payloadVersion":1,"operations":[
        {"kind":"timeline.edit-mask","payload":{"payloadVersion":1,"elementId":"clip","sourceTrackId":"main","action":"set-inverted","maskId":"m","inverted":false}},
        {"kind":"timeline.edit-mask","payload":{"payloadVersion":1,"elementId":"clip","sourceTrackId":"main","action":"remove","maskId":"absent"}}
    ]}});
    for (id, command) in [
        ("raw-wrong-source", wrong_source),
        ("raw-unsupported", unsupported),
        ("raw-late-batch", late_batch),
    ] {
        process.send_json(&json!({"id":id,"method":"edit.execute","params":{"command":command}}));
        assert_error(&process.expect_response(&json!(id)), "project-error");
        assert_eq!(
            save(&mut process, &output, "raw-save-failure", 4),
            live,
            "atomic rejection {id}"
        );
    }
    let log_after_failures = rpc(&mut process, "raw-failure-log", "project.log", json!({}));
    assert_eq!(
        log_after_failures["result"], before_replay_log["result"],
        "failures must not enter history"
    );
    process.send_json(&json!({"id":"raw-render","method":"render.frame",
        "params":{"time":0.0,"output":png.as_path(),"width":16,"height":16}}));
    let render = process.expect_response(&json!("raw-render"));
    assert_error(&render, "unsupported-operation");
    let message = render["error"]["message"]
        .as_str()
        .unwrap_or_else(|| panic!("render error shape: {render}"));
    assert!(
        message.contains("native render.frame")
            && message.contains("TScene-compatible")
            && message.contains("gauge"),
        "must report typed evaluator limitation, not GPU availability: {render}"
    );
    assert!(
        !png.as_path().exists(),
        "unsupported evaluator must not produce a partial image"
    );
    assert_eq!(
        save(&mut process, &output, "raw-after-render", 4),
        live,
        "render rejection is read-only"
    );
    query(&mut process, "wrapped-ref", "Raw gauge current", 4);
    let checkpoint = rpc(
        &mut process,
        "raw-checkpoint",
        "project.checkpoint",
        json!({"label":"raw-current"}),
    );
    assert_eq!(
        checkpoint["result"]["revision"], 4,
        "checkpoint: {checkpoint}"
    );
    let c = mask_command(
        "raw-mask-c",
        4,
        json!({"action":"set-inverted","maskId":"m","inverted":false}),
    );
    apply(&mut process, "raw-c", &c, 5);
    let restored = rpc(
        &mut process,
        "raw-restore",
        "project.restore",
        json!({"checkpointId":"raw-current"}),
    );
    assert_eq!(restored["result"]["revision"], 4, "restore: {restored}");
    assert_eq!(
        restored["result"]["document"], live,
        "restore complete raw checkpoint"
    );
    assert_eq!(save(&mut process, &output, "raw-save-restored", 4), live);
    let d = mask_command(
        "raw-mask-d",
        4,
        json!({"action":"params","maskId":"m","params":{"feather":18},"localTime":0}),
    );
    apply(&mut process, "raw-d", &d, 5);
    let mut expected = after_b;
    expected["scenes"][1]["payload"]["scenePayload"]["tracks"]["main"]["elements"][0]["masks"][0]
        ["params"]["feather"] = json!(18);
    let persisted = save(&mut process, &output, "raw-save-final", 5);
    assert_document(&persisted, &expected, 5, 1);
    rpc(&mut process, "raw-close", "session.close", json!({}));
    process.close_stdin();
    process.wait_for_success();

    let mut reopened = ServeProcess::spawn();
    let opened = rpc(
        &mut reopened,
        "raw-file-open",
        "session.open",
        json!({"path":output.as_path()}),
    );
    assert_eq!(
        opened["session"],
        info("wrapped-ref", "Raw gauge current", 5, 2),
        "file open: {opened}"
    );
    query(&mut reopened, "wrapped-ref", "Raw gauge current", 5);
    assert_eq!(save(&mut reopened, &output, "raw-file-save", 5), persisted);
    let e = mask_command(
        "raw-reopened-edit",
        5,
        json!({"action":"set-inverted","maskId":"m","inverted":false}),
    );
    apply(&mut reopened, "raw-file-edit", &e, 6);
    expected["scenes"][1]["payload"]["scenePayload"]["tracks"]["main"]["elements"][0]["masks"][0]
        ["params"]["inverted"] = json!(false);
    let durable = save(&mut reopened, &output, "raw-file-edited-save", 6);
    assert_document(&durable, &expected, 6, 1);
    reopened.close_stdin();
    reopened.wait_for_success();
    let path = output.as_path().to_str().expect("UTF-8 preload path");
    let mut preloaded = ServeProcess::spawn_with_args(&["serve", "--project", path]);
    query(&mut preloaded, "wrapped-ref", "Raw gauge current", 6);
    assert_eq!(
        save(&mut preloaded, &output, "raw-preloaded-save", 6),
        durable
    );
    preloaded.close_stdin();
    preloaded.wait_for_success();
    let report = inspect(&output);
    assert_eq!(
        report,
        json!({"projectId":"prj-parity","schemaVersion":2,"revision":6,
        "sceneId":"wrapped-ref","sceneName":"Raw gauge current","durationTicks":120000,"durationSeconds":1.0,
        "render":{"width":1920,"height":1080},"media":[],"bookmarks":1,"tracks":[
            {"id":"gauges","type":"graphic","name":"Gauges","layer":"overlay","hidden":false,"elements":[
                {"id":"speed","type":"gauge","name":"Speed","mediaId":null,"startTimeTicks":30000,"durationTicks":60000,"startTimeSeconds":0.25,"durationSeconds":0.5}]},
            {"id":"main","type":"video","name":"Main","layer":"main","hidden":false,"elements":[
                {"id":"clip","type":"video","name":"Mask source","mediaId":"media","startTimeTicks":0,"durationTicks":120000,"startTimeSeconds":0.0,"durationSeconds":1.0}]},
            {"id":"sound","type":"audio","name":"Sound","layer":"audio","hidden":false,"elements":[
                {"id":"audio","type":"audio","name":"Audio","mediaId":"audio-media","startTimeTicks":0,"durationTicks":120000,"startTimeSeconds":0.0,"durationSeconds":1.0}]}
        ]}),
        "complete inspect report includes gauge in stable order: {report}"
    );

    // One fixture exercises current-ID precedence and both main/first fallbacks.
    let selection_file = ScratchFile::new("json");
    for (mode, selected_id, selected_name) in [
        ("current-bare", "bare-ref", "Bare main"),
        ("wrapped-main", "wrapped-ref", "Raw gauge current"),
        ("bare-main", "bare-ref", "Bare main"),
        ("first", "bare-ref", "Bare main"),
    ] {
        let mut candidate = seed.clone();
        candidate.as_object_mut().unwrap().remove("currentSceneId");
        candidate["scenes"][0]["payload"]["isMain"] = json!(mode == "bare-main");
        candidate["scenes"][1]["payload"]["scenePayload"]["isMain"] = json!(mode != "first");
        if mode == "current-bare" {
            candidate["currentSceneId"] = json!("bare-ref");
        }
        if mode == "bare-main" {
            candidate["scenes"][1]["payload"]["scenePayload"]["isMain"] = json!(false);
        }
        if mode == "first" {
            candidate["currentSceneId"] = json!("missing-ref");
        }
        let mut selected = ServeProcess::spawn();
        let opened = rpc(
            &mut selected,
            mode,
            "session.open",
            json!({"document":candidate}),
        );
        assert_eq!(
            opened["session"],
            info(selected_id, selected_name, 0, 2),
            "selection {mode}: {opened}"
        );
        query(&mut selected, selected_id, selected_name, 0);
        assert_eq!(
            save(&mut selected, &selection_file, "selection-save", 0),
            candidate,
            "opening/querying must not normalize raw payloads for {mode}"
        );
        selected.close_stdin();
        selected.wait_for_success();
        let report = inspect(&selection_file);
        assert_eq!(
            report["sceneId"], selected_id,
            "inspect selection {mode}: {report}"
        );
        assert_eq!(
            report["sceneName"], selected_name,
            "inspect selection {mode}: {report}"
        );
        assert_eq!(
            report["tracks"][0]["elements"][0]["type"], "gauge",
            "inspect gauge {mode}: {report}"
        );
    }

    // Opening a typed-readable document must not hide a post-commit typed gate.
    let mut typed_seed = fixture["document"].clone();
    typed_seed["scenes"][0]["payload"]["tracks"]["overlay"] = json!([
        {"id":"gauges","type":"graphic","name":"Gauges","hidden":false,"elements":[]}]);
    let projection = json!({"id":"speed","type":"gauge","name":"Speed","startTime":30000,
        "duration":60000,"trimStart":0,"trimEnd":0,"params":gauge["params"]});
    let insert = json!({"kind":"timeline.insert","commandId":"raw-insert-gauge","sceneId":"scene-1","expectedRevision":0,
        "payload":{"payloadVersion":1,"element":projection,"elementData":gauge,
            "placement":{"mode":"explicit","trackId":"gauges"}}});
    let mut inserted_expected = typed_seed.clone();
    inserted_expected["scenes"][0]["payload"]["tracks"]["overlay"][0]["elements"] = json!([gauge]);
    // The inserted gauge ends at 90_000 ticks (0.75s); insertion also
    // repairs the seed's stale one-second canonical timeline duration.
    inserted_expected["timeline"]["durationMicroseconds"] = json!(750_000);
    let mut inserting = ServeProcess::spawn();
    let opened = rpc(
        &mut inserting,
        "typed-open",
        "session.open",
        json!({"document":typed_seed}),
    );
    assert!(
        opened.get("session").is_some(),
        "typed-readable open: {opened}"
    );
    let inserted_ack = apply(&mut inserting, "raw-insert", &insert, 1);
    assert_document(
        &save(&mut inserting, &output, "raw-insert-save", 1),
        &inserted_expected,
        1,
        0,
    );
    history(&mut inserting, &["raw-insert-gauge"]);
    let reply = rpc(
        &mut inserting,
        "raw-insert-query",
        "timeline.get",
        json!({}),
    );
    assert_eq!(
        reply["result"]["tracks"][0]["elements"],
        timeline("scene-1")["tracks"][0]["elements"],
        "inserted gauge is queryable after successful acknowledgement: {reply}"
    );
    let replay = apply(&mut inserting, "raw-insert-retry", &insert, 1);
    assert_eq!(replay["result"], inserted_ack["result"]);
    history(&mut inserting, &["raw-insert-gauge"]);
    for (id, method, revision, expected) in [
        ("insert-undo", "edit.undo", 2, &typed_seed),
        ("insert-redo", "edit.redo", 3, &inserted_expected),
    ] {
        let reply = rpc(&mut inserting, id, method, json!({}));
        assert_eq!(
            reply["result"]["status"], "applied",
            "insert history: {reply}"
        );
        assert_eq!(
            reply["result"]["revision"],
            json!(revision),
            "insert history: {reply}"
        );
        assert_document(
            &save(&mut inserting, &output, "insert-history-save", revision),
            expected,
            revision,
            0,
        );
    }
    let reply = rpc(
        &mut inserting,
        "insert-history-log",
        "project.log",
        json!({}),
    );
    let entries = reply["result"]["entries"]
        .as_array()
        .unwrap_or_else(|| panic!("insert history: {reply}"));
    assert_eq!(
        entries.len(),
        3,
        "insert plus undo/redo each recorded: {reply}"
    );
    assert_eq!(entries[0]["kind"], "edit.redo", "insert history: {reply}");
    assert_eq!(entries[1]["kind"], "edit.undo", "insert history: {reply}");
    assert_eq!(
        entries[2]["commandId"], "raw-insert-gauge",
        "insert history: {reply}"
    );
    inserting.close_stdin();
    inserting.wait_for_success();
}

#[test]
fn serve_process_edits_complete_transitions_with_targeting_and_history() {
    fn rpc(process: &mut ServeProcess, id: &str, method: &str, params: Value) -> Value {
        process.send_json(&json!({"id":id,"method":method,"params":params}));
        let reply = process.expect_response(&json!(id));
        assert!(
            reply.get("error").is_none(),
            "{method}: {reply}; stderr={}",
            process.diagnostics()
        );
        reply
    }
    fn save(process: &mut ServeProcess, file: &ScratchFile, revision: u64) -> Value {
        let reply = rpc(
            process,
            "transition-save",
            "project.save",
            json!({"path":file.as_path()}),
        );
        assert_eq!(
            reply["result"]["revision"],
            json!(revision),
            "save: {reply}"
        );
        serde_json::from_str(&fs::read_to_string(file.as_path()).expect("saved project"))
            .expect("saved JSON")
    }
    fn assert_document(actual: &Value, expected: &Value, revision: u64) {
        assert_eq!(
            actual["revision"]["counter"],
            json!(revision),
            "document: {actual}"
        );
        let mut actual = actual.clone();
        let mut expected = expected.clone();
        for value in [&mut actual, &mut expected] {
            value.as_object_mut().expect("document").remove("revision");
            value["scenes"][0]
                .as_object_mut()
                .expect("scene")
                .remove("payloadHash");
        }
        assert_eq!(actual, expected, "complete raw transition document oracle");
    }
    fn command(id: &str, revision: u64, fields: Value) -> Value {
        let mut payload = json!({"payloadVersion":1});
        payload
            .as_object_mut()
            .expect("payload")
            .extend(fields.as_object().expect("fields").clone());
        json!({"kind":"timeline.edit-transition","commandId":id,"expectedRevision":revision,"sceneId":"transition-scene","payload":payload})
    }
    fn exact(id: &str) -> Value {
        json!({"mode":"exact","sourceTrackId":"main","transitionId":id})
    }
    fn transition(id: &str, a: &str, b: &str, kind: &str, duration: i64, params: Value) -> Value {
        json!({"id":id,"elementAId":a,"elementBId":b,"type":kind,"duration":duration,"params":params,"enabled":true})
    }
    fn clip(id: &str, kind: &str, start: i64, duration: i64) -> Value {
        json!({"id":id,"type":kind,"name":id,"mediaId":"media","startTime":start,"duration":duration,
            "sourceDuration":120000,"trimStart":0,"trimEnd":0,"params":{"opaque":[null,true]},
            "animations":{"opacity":{"keys":[{"id":"k","time":0,"value":1}]}},"vendor":{"element":id}})
    }
    let fixture: Value = serde_json::from_str(include_str!(concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/../../../packages/api/__tests__/fixtures/cli-serve-parity.golden.json"
    )))
    .expect("project fixture");
    let mut payload = fixture["document"]["scenes"][0]["payload"].clone();
    payload["id"] = json!("transition-scene");
    payload["name"] = json!("Raw transitions");
    payload["isMain"] = json!(true);
    payload["vendor"] = json!({"scene":[true,null]});
    payload["tracks"]["vendor"] = json!({"container":"retain"});
    payload["tracks"]["main"]["elements"] = json!([
        clip("c", "video", 48000, 24000),
        clip("a", "video", 0, 900),
        clip("b", "image", 24000, 24000)
    ]);
    let mut old = transition(
        "prefix-first",
        "a",
        "b",
        "CrossDissolve",
        18000,
        json!({"legacy":{"keep":true}}),
    );
    old["enabled"] = json!(false);
    old["vendor"] = json!({"transition":[null,{"keep":true}]});
    payload["tracks"]["main"]["transitions"] = json!([
        old.clone(),
        transition("prefix", "b", "c", "fade", 18000, json!({}))
    ]);
    payload["tracks"]["main"]["vendor"] = json!({"track":"main"});
    payload["tracks"]["overlay"] = json!([
        {"id":"gauges","type":"graphic","name":"Gauges","elements":[{"id":"g","type":"gauge","name":"Gauge","startTime":0,"duration":72000,"params":{"opaque":[null,true]},"vendor":{"gauge":{"future":true}}}]},
        {"id":"overlay-video","type":"video","name":"Overlay","elements":[clip("oa","video",0,900),clip("ob","image",24000,24000)],
            "transitions":[transition("prefix-first","oa","ob","CrossDissolve",18000,json!({"overlay":"keep"}))]}
    ]);
    payload["tracks"]["audio"] = json!([]);
    let mut seed = fixture["document"].clone();
    seed["currentSceneId"] = json!("transition-scene");
    let mut reference = fixture["document"]["scenes"][0].clone();
    reference["sceneId"] = json!("transition-scene");
    reference["payload"] =
        json!({"scenePayload":payload,"schemaVersion":1,"vendor":{"wrapper":[null,true]}});
    seed["scenes"] = json!([reference]);
    let output = ScratchFile::new("json");
    let mut process = ServeProcess::spawn();
    let opened = rpc(
        &mut process,
        "transition-open",
        "session.open",
        json!({"document":seed}),
    );
    assert_eq!(
        opened["session"]["sceneId"], "transition-scene",
        "open: {opened}"
    );
    assert_eq!(opened["session"]["revision"], 0, "open: {opened}");
    let query = rpc(&mut process, "transition-query", "timeline.get", json!({}));
    assert_eq!(
        query["result"]["sceneId"], "transition-scene",
        "query: {query}"
    );
    assert_eq!(
        query["result"]["tracks"][0]["elements"][0]["type"], "gauge",
        "raw query: {query}"
    );
    assert_document(&save(&mut process, &output, 0), &seed, 0);
    let mut expected = seed.clone();
    let mut revision = 0;
    let steps = [
        (
            "transition-add",
            json!({"action":"add","sourceTrackId":"main","elementAId":"a","elementBId":"c","transitionId":"stable-added","type":"wipe","params":{"nested":[null,{"opaque":true}]},"duration":36000}),
        ),
        (
            "transition-apply",
            json!({"action":"apply","transitionId":"unused-host-id","type":"iris","params":{"default":{"new":true}},"duration":99999,"selection":[{"trackId":"main","elementId":"c"}],"playheadTime":0,"existingPolicy":"change-type"}),
        ),
        (
            "transition-type",
            json!({"action":"change-type","target":{"mode":"first-match","query":"DISSOLVE"},"type":"slide","params":{"reset":[1,null]}}),
        ),
        (
            "transition-properties",
            json!({"action":"set-duration","target":exact("prefix-first"),"duration":2400000.6,"policy":"properties"}),
        ),
        (
            "transition-drag",
            json!({"action":"set-duration","target":exact("prefix-first"),"duration":999999.5,"policy":"drag"}),
        ),
        (
            "transition-direct",
            json!({"action":"set-duration","target":exact("prefix-first"),"duration":1,"policy":"direct"}),
        ),
        (
            "transition-params",
            json!({"action":"set-params","target":exact("prefix-first"),"params":{"replacement":{"nested":[true,null,0.125]}}}),
        ),
        (
            "transition-remove",
            json!({"action":"remove","target":{"mode":"first-match","query":"prefix"}}),
        ),
    ];
    let mut before_remove = Value::Null;
    for (id, fields) in steps {
        let reply = rpc(
            &mut process,
            id,
            "edit.execute",
            json!({"command":command(id,revision,fields)}),
        );
        revision += 1;
        assert_eq!(reply["result"]["status"], "applied", "edit: {reply}");
        assert_eq!(
            reply["result"]["revision"],
            json!(revision),
            "edit: {reply}"
        );
        let transitions =
            &mut expected["scenes"][0]["payload"]["scenePayload"]["tracks"]["main"]["transitions"];
        match id {
            "transition-add" => transitions
                .as_array_mut()
                .expect("transitions")
                .push(transition(
                    "stable-added",
                    "a",
                    "c",
                    "wipe",
                    36000,
                    json!({"nested":[null,{"opaque":true}]}),
                )),
            "transition-apply" => {
                transitions[1]["type"] = json!("iris");
                transitions[1]["params"] = json!({"default":{"new":true}});
            }
            "transition-type" => {
                transitions[0]["type"] = json!("slide");
                transitions[0]["params"] = json!({"reset":[1,null]});
            }
            "transition-properties" => transitions[0]["duration"] = json!(2400001),
            "transition-drag" => transitions[0]["duration"] = json!(12000),
            "transition-direct" => transitions[0]["duration"] = json!(1),
            "transition-params" => {
                transitions[0]["params"] = json!({"replacement":{"nested":[true,null,0.125]}})
            }
            "transition-remove" => {
                transitions.as_array_mut().expect("transitions").remove(0);
            }
            _ => unreachable!(),
        }
        let saved = save(&mut process, &output, revision);
        assert_document(&saved, &expected, revision);
        if id == "transition-params" {
            before_remove = expected.clone();
        }
    }
    let live = save(&mut process, &output, revision);
    let history = rpc(
        &mut process,
        "transition-log-before",
        "project.log",
        json!({}),
    );
    assert_eq!(
        history["result"]["entries"]
            .as_array()
            .expect("history")
            .len(),
        8,
        "history: {history}"
    );
    let missing = command(
        "transition-missing",
        revision,
        json!({"action":"remove","target":{"mode":"first-match","query":"absent"}}),
    );
    let unchanged = command(
        "transition-unchanged",
        revision,
        json!({"action":"change-type","target":exact("prefix"),"type":"iris","params":{}}),
    );
    let direct_fraction = command(
        "transition-fraction",
        revision,
        json!({"action":"set-duration","target":exact("prefix"),"duration":1.2,"policy":"direct"}),
    );
    let late_batch = json!({"kind":"timeline.batch","commandId":"transition-late-batch","expectedRevision":revision,"sceneId":"transition-scene","payload":{"payloadVersion":1,"operations":[
        {"kind":"timeline.edit-transition","payload":{"payloadVersion":1,"action":"set-params","target":exact("prefix"),"params":{"must":"rollback"}}},
        {"kind":"timeline.edit-transition","payload":missing["payload"].clone()}
    ]}});
    for (id, command) in [
        ("transition-missing", missing),
        ("transition-unchanged", unchanged),
        ("transition-fraction", direct_fraction),
        ("transition-late-batch", late_batch),
    ] {
        process.send_json(&json!({"id":id,"method":"edit.execute","params":{"command":command}}));
        let reply = process.expect_response(&json!(id));
        assert!(
            reply.get("error").is_some(),
            "negative edit unexpectedly accepted: {reply}; stderr={}",
            process.diagnostics()
        );
        assert_eq!(
            save(&mut process, &output, revision),
            live,
            "failed edit {id} changed document; reply={reply}"
        );
    }
    let after_failures = rpc(
        &mut process,
        "transition-log-after",
        "project.log",
        json!({}),
    );
    assert_eq!(
        after_failures["result"], history["result"],
        "negative history: {after_failures}"
    );
    for (id, method, expected_state) in [
        ("transition-undo", "edit.undo", &before_remove),
        ("transition-redo", "edit.redo", &expected),
    ] {
        let reply = rpc(&mut process, id, method, json!({}));
        revision += 1;
        assert_eq!(reply["result"]["status"], "applied", "history: {reply}");
        assert_eq!(
            reply["result"]["revision"],
            json!(revision),
            "history: {reply}"
        );
        assert_document(
            &save(&mut process, &output, revision),
            expected_state,
            revision,
        );
    }
    let saved = save(&mut process, &output, revision);
    process.close_stdin();
    process.wait_for_success();
    let mut fresh = ServeProcess::spawn();
    let reply = rpc(
        &mut fresh,
        "transition-reopen",
        "session.open",
        json!({"document":saved}),
    );
    assert_eq!(
        reply["session"]["revision"],
        json!(revision),
        "fresh process open: {reply}"
    );
    let info = rpc(&mut fresh, "transition-info", "project.info", json!({}));
    assert_eq!(
        info["result"]["revision"],
        json!(revision),
        "fresh info: {info}"
    );
    assert_eq!(
        save(&mut fresh, &output, revision),
        saved,
        "fresh process raw reopen"
    );
    fresh.close_stdin();
    fresh.wait_for_success();
}

#[test]
fn serve_process_edits_semantic_animation_and_retime_with_history() {
    let fixture: Value = serde_json::from_str(include_str!(concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/../../../packages/api/__tests__/fixtures/cli-serve-parity.golden.json"
    )))
    .expect("CLI fixture parses");
    let mut document = fixture["document"].clone();
    document["scenes"][0]["payload"]["tracks"]["main"]["elements"] = json!([{
        "id":"clip","type":"video","name":"Clip","startTime":0,"duration":120000,
        "trimStart":0,"trimEnd":0,"sourceDuration":2400000,
        "params":{"gain":0.2},"animations":{}
    }]);
    let mut process = ServeProcess::spawn();
    process.send_json(&json!({"id":"open","method":"session.open","params":{"document":document}}));
    process.expect_response(&json!("open"));
    let animation = json!({"kind":"timeline.edit-animation","commandId":"cli-animation","expectedRevision":0,"sceneId":"scene-1","payload":{
        "payloadVersion":1,"sourceTrackId":"main","elementId":"clip","action":"upsert",
        "propertyPath":"gain","descriptor":{"version":1,"target":{"kind":"element-param","elementType":"video","paramKey":"gain"},"codec":"scalar-number-v1","value":{"type":"number","defaultValue":0.2,"min":0,"max":1,"step":0.01}},
        "time":60000,"value":0.75,"keyframeId":"cli-gain"
    }});
    process.send_json(
        &json!({"id":"animation","method":"edit.execute","params":{"command":animation}}),
    );
    let applied_animation = process.expect_response(&json!("animation"));
    assert_eq!(
        applied_animation.pointer("/result/revision"),
        Some(&json!(1))
    );
    let retime = json!({"kind":"timeline.edit-retime","commandId":"cli-retime","expectedRevision":1,"sceneId":"scene-1","payload":{
        "payloadVersion":1,"sourceTrackId":"main","elementId":"clip","action":"set-constant","rate":2,"maintainPitch":true
    }});
    process.send_json(&json!({"id":"retime","method":"edit.execute","params":{"command":retime}}));
    let applied_retime = process.expect_response(&json!("retime"));
    assert_eq!(applied_retime.pointer("/result/revision"), Some(&json!(2)));
    assert!(applied_retime.get("error").is_none(), "{applied_retime}");
    let output = ScratchFile::new("json");
    process.send_json(
        &json!({"id":"save","method":"project.save","params":{"path":output.as_path()}}),
    );
    let saved_ack = process.expect_response(&json!("save"));
    assert_eq!(saved_ack.pointer("/result/revision"), Some(&json!(2)));
    let saved: Value = serde_json::from_str(
        &fs::read_to_string(output.as_path()).expect("saved semantic document"),
    )
    .expect("saved JSON");
    assert_eq!(
        saved.pointer("/scenes/0/payload/tracks/main/elements/0/animations/gain/keys/0/id"),
        Some(&json!("cli-gain"))
    );
    assert_eq!(
        saved.pointer("/scenes/0/payload/tracks/main/elements/0/retime/rate"),
        Some(&json!(2.0))
    );
    assert_eq!(
        saved.pointer("/scenes/0/payload/tracks/main/elements/0/duration"),
        Some(&json!(1200000))
    );
    assert_eq!(
        saved.pointer("/timeline/durationMicroseconds"),
        Some(&json!(10000000))
    );
    process.send_json(&json!({"id":"undo","method":"edit.undo"}));
    assert_eq!(
        process
            .expect_response(&json!("undo"))
            .pointer("/result/revision"),
        Some(&json!(3))
    );
    let unchanged = json!({"kind":"timeline.edit-animation","commandId":"cli-noop","expectedRevision":3,"sceneId":"scene-1","payload":{
        "payloadVersion":1,"sourceTrackId":"main","elementId":"clip","action":"property-value",
        "propertyPath":"gain","descriptor":{"version":1,"target":{"kind":"element-param","elementType":"video","paramKey":"gain"},"codec":"scalar-number-v1","value":{"type":"number","defaultValue":0.2,"min":0,"max":1,"step":0.01}},
        "capturedTime":-1,"value":0.2,"keyframeId":"unused"
    }});
    process.send_json(&json!({"id":"noop","method":"edit.execute","params":{"command":unchanged}}));
    let noop_ack = process.expect_response(&json!("noop"));
    assert_eq!(
        noop_ack.pointer("/result/status"),
        Some(&json!("unchanged")),
        "{noop_ack}"
    );
    assert_eq!(noop_ack.pointer("/result/revision"), Some(&json!(3)));
    process.send_json(&json!({"id":"redo","method":"edit.redo"}));
    assert_eq!(
        process
            .expect_response(&json!("redo"))
            .pointer("/result/revision"),
        Some(&json!(4))
    );
    process.send_json(
        &json!({"id":"save-redone","method":"project.save","params":{"path":output.as_path()}}),
    );
    assert_eq!(
        process
            .expect_response(&json!("save-redone"))
            .pointer("/result/revision"),
        Some(&json!(4))
    );
    let redone: Value =
        serde_json::from_str(&fs::read_to_string(output.as_path()).expect("redone document"))
            .expect("redone JSON");
    assert_eq!(redone["scenes"], saved["scenes"]);
    assert_eq!(redone["timeline"], saved["timeline"]);
    process.close_stdin();
    process.wait_for_success();
}

#[test]
fn serve_process_edits_complete_movements_with_history() {
    fn rpc(process: &mut ServeProcess, id: &str, method: &str, params: Value) -> Value {
        process.send_json(&json!({"id":id,"method":method,"params":params}));
        process.expect_response(&json!(id))
    }
    fn save(process: &mut ServeProcess, output: &ScratchFile) -> Value {
        let reply = rpc(
            process,
            "movement-save",
            "project.save",
            json!({"path":output.as_path()}),
        );
        assert!(reply.get("error").is_none(), "save: {reply}");
        serde_json::from_str(
            &fs::read_to_string(output.as_path()).expect("saved movement document"),
        )
        .expect("saved JSON")
    }
    fn equal(actual: &Value, expected: &Value, context: &str) {
        assert_eq!(
            rimecut_timeline::payload::canonical_json_string(actual),
            rimecut_timeline::payload::canonical_json_string(expected),
            "{context}"
        );
    }
    fn without_revision(mut value: Value) -> Value {
        value.as_object_mut().expect("document").remove("revision");
        value
    }
    let fixture: Value = serde_json::from_str(include_str!(concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/../../../packages/api/__tests__/fixtures/timeline-movement-semantic-matrix.json"
    )))
    .expect("movement fixture");
    let mut actions = std::collections::BTreeSet::new();
    for (index, case) in fixture["cases"]
        .as_array()
        .expect("cases")
        .iter()
        .enumerate()
    {
        let mut process = ServeProcess::spawn();
        let output = ScratchFile::new("json");
        let opened = rpc(
            &mut process,
            "movement-open",
            "session.open",
            json!({"document":case["inputDocument"]}),
        );
        assert!(
            opened.get("error").is_none(),
            "open {}: {opened}",
            case["name"]
        );
        let before = save(&mut process, &output);
        let revision = before["revision"]["counter"].as_u64().expect("revision");
        let command = json!({"kind":"timeline.edit-movement","commandId":format!("movement-{index}"),
            "expectedRevision":revision,"sceneId":"scene-main","payload":case["payload"]});
        let reply = rpc(
            &mut process,
            "movement-edit",
            "edit.execute",
            json!({"command":command}),
        );
        let applied = save(&mut process, &output);
        if case["status"] == "failed" {
            assert_eq!(
                reply["error"]["code"], "project-error",
                "{}: {reply}",
                case["name"]
            );
            assert!(
                reply["error"]["message"]
                    .as_str()
                    .is_some_and(|message| message.contains("ProjectCommandRejected")),
                "{}: {reply}",
                case["name"]
            );
            equal(
                &applied,
                &before,
                "domain rejection preserves complete document",
            );
        } else {
            assert!(
                reply.get("error").is_none(),
                "edit {}: {reply}",
                case["name"]
            );
            assert_eq!(
                reply["result"]["status"], "applied",
                "{}: {reply}",
                case["name"]
            );
            actions.insert(case["payload"]["action"].as_str().unwrap().to_owned());
            equal(
                &applied["scenes"][0]["payload"],
                &case["expectedScene"],
                "independent complete raw scene",
            );
            equal(
                &applied["timeline"],
                &case["expectedTimeline"],
                "canonical project duration",
            );
            assert_eq!(applied["revision"]["counter"], json!(revision + 1));
            let replay = rpc(
                &mut process,
                "movement-replay",
                "edit.execute",
                json!({"command":command}),
            );
            assert_eq!(replay["result"]["status"], "applied", "replay: {replay}");
            equal(
                &save(&mut process, &output),
                &applied,
                "cached replay keeps live document",
            );
            let undo = rpc(&mut process, "movement-undo", "edit.undo", json!({}));
            assert_eq!(undo["result"]["status"], "applied", "undo: {undo}");
            let undone = save(&mut process, &output);
            assert_eq!(undone["revision"]["counter"], json!(revision + 2));
            equal(
                &without_revision(undone),
                &without_revision(before.clone()),
                "complete undo",
            );
            if index == 0 {
                let noop = json!({"kind":"timeline.edit-movement","commandId":"movement-unchanged",
                    "expectedRevision":revision + 2,"sceneId":"scene-main","payload":{
                        "payloadVersion":1,"sourceTrackId":"source-main","elementId":"source-video",
                        "action":"update-range","movementId":"movement-a",
                        "duration":before["scenes"][0]["payload"]["tracks"]["main"]["elements"][0]["movements"][0]["duration"]}});
                let reply = rpc(
                    &mut process,
                    "movement-noop",
                    "edit.execute",
                    json!({"command":noop}),
                );
                assert_eq!(reply["result"]["status"], "unchanged", "no-op: {reply}");
                assert_eq!(
                    save(&mut process, &output)["revision"]["counter"],
                    json!(revision + 2)
                );
            }
            let redo = rpc(&mut process, "movement-redo", "edit.redo", json!({}));
            assert_eq!(redo["result"]["status"], "applied", "redo: {redo}");
            let redone = save(&mut process, &output);
            assert_eq!(redone["revision"]["counter"], json!(revision + 3));
            equal(
                &without_revision(redone),
                &without_revision(applied),
                "complete redo",
            );
        }
        let saved = save(&mut process, &output);
        process.close_stdin();
        process.wait_for_success();
        let mut reopened = ServeProcess::spawn();
        let reply = rpc(
            &mut reopened,
            "movement-reopen",
            "session.open",
            json!({"document":saved}),
        );
        assert!(reply.get("error").is_none(), "reopen: {reply}");
        equal(
            &save(&mut reopened, &output),
            &saved,
            "fresh process durable reopen",
        );
        reopened.close_stdin();
        reopened.wait_for_success();
    }
    assert_eq!(
        actions.len(),
        6,
        "all six movement actions use actual CLI transport"
    );
    let mut process = ServeProcess::spawn();
    let output = ScratchFile::new("json");
    let opened = rpc(
        &mut process,
        "movement-open",
        "session.open",
        json!({"document":fixture["seed"]}),
    );
    assert!(opened.get("error").is_none(), "late batch seed: {opened}");
    let before = save(&mut process, &output);
    let revision = before["revision"]["counter"].clone();
    let batch = json!({"kind":"timeline.batch","commandId":"movement-late-failure","expectedRevision":revision,
    "sceneId":"scene-main","payload":{"payloadVersion":1,"operations":[
        {"kind":"timeline.edit-movement","payload":{"payloadVersion":1,"sourceTrackId":"source-main",
            "elementId":"source-video","action":"update-range","movementId":"movement-a","duration":36000.25}},
        {"kind":"timeline.edit-movement","payload":{"payloadVersion":1,"sourceTrackId":"source-main",
            "elementId":"source-video","action":"remove","movementId":"missing-range"}}
    ]}});
    let reply = rpc(
        &mut process,
        "movement-batch",
        "edit.execute",
        json!({"command":batch}),
    );
    assert_eq!(
        reply["error"]["code"], "project-error",
        "late batch: {reply}"
    );
    assert!(
        reply["error"]["message"]
            .as_str()
            .is_some_and(|message| message.contains("ProjectCommandRejected")),
        "late batch: {reply}"
    );
    equal(
        &save(&mut process, &output),
        &before,
        "late operation failure is atomic",
    );
    process.close_stdin();
    process.wait_for_success();
}

#[test]
fn serve_process_executes_atomic_project_transactions_and_document_history() {
    fn rpc(process: &mut ServeProcess, id: &str, method: &str, params: Value) -> Value {
        process.send_json(&json!({"id":id,"method":method,"params":params}));
        process.expect_response(&json!(id))
    }
    fn save(process: &mut ServeProcess, output: &ScratchFile) -> Value {
        let reply = rpc(
            process,
            "transaction-save",
            "project.save",
            json!({"path":output.as_path()}),
        );
        assert!(reply.get("error").is_none(), "save: {reply}");
        serde_json::from_str(&fs::read_to_string(output.as_path()).expect("saved document"))
            .expect("JSON")
    }
    fn without_revision(mut value: Value) -> Value {
        value.as_object_mut().unwrap().remove("revision");
        value
    }
    fn equal(actual: &Value, expected: &Value, context: &str) {
        assert_eq!(
            rimecut_timeline::payload::canonical_json_string(actual),
            rimecut_timeline::payload::canonical_json_string(expected),
            "{context}"
        );
    }
    let fixture: Value = serde_json::from_str(include_str!(concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/../../../packages/api/__tests__/fixtures/project-transaction-matrix.json"
    )))
    .expect("independent transaction fixture");
    let cases = fixture["cases"].as_array().expect("cases");
    assert_eq!(cases.len(), 24, "complete independent transaction matrix");
    for (index, case) in cases.iter().enumerate() {
        let mut process = ServeProcess::spawn();
        let output = ScratchFile::new("json");
        let opened = rpc(
            &mut process,
            "transaction-open",
            "session.open",
            json!({"document":case["inputDocument"]}),
        );
        assert!(
            opened.get("error").is_none(),
            "{} open: {opened}",
            case["name"]
        );
        let before = save(&mut process, &output);
        let revision = before["revision"]["counter"].as_u64().unwrap();
        let command = json!({"kind":"project.transaction","commandId":format!("process-transaction-{index}"),
            "expectedRevision":revision,"payload":case["payload"]});
        let reply = rpc(
            &mut process,
            "transaction-apply",
            "project.apply",
            json!({"command":command}),
        );
        let applied = save(&mut process, &output);
        if case["status"] == "failed" {
            assert_eq!(
                reply["error"]["code"], "project-error",
                "{}: {reply}",
                case["name"]
            );
            equal(
                &applied,
                &before,
                "late or structural rejection preserves full document",
            );
        } else {
            assert!(reply.get("error").is_none(), "{}: {reply}", case["name"]);
            assert_eq!(
                reply["result"]["status"], case["status"],
                "{}: {reply}",
                case["name"]
            );
            equal(
                &without_revision(applied.clone()),
                &without_revision(case["expectedDocument"].clone()),
                "independent full document oracle",
            );
            equal(
                &reply["result"]["document"],
                &applied,
                "canonical result equals live saved document",
            );
            let replay = rpc(
                &mut process,
                "transaction-replay",
                "project.apply",
                json!({"command":command}),
            );
            equal(
                &replay["result"],
                &reply["result"],
                "cached canonical acknowledgment",
            );
            equal(
                &save(&mut process, &output),
                &applied,
                "replay does not mutate document",
            );
            if case["status"] == "applied" && case["payload"]["history"] == "record" {
                let undo = rpc(&mut process, "transaction-undo", "edit.undo", json!({}));
                assert_eq!(undo["result"]["status"], "applied", "undo: {undo}");
                let undone = save(&mut process, &output);
                equal(
                    &without_revision(undone),
                    &without_revision(before.clone()),
                    "complete document history undo",
                );
                let redo = rpc(&mut process, "transaction-redo", "edit.redo", json!({}));
                assert_eq!(redo["result"]["status"], "applied", "redo: {redo}");
                equal(
                    &without_revision(save(&mut process, &output)),
                    &without_revision(applied.clone()),
                    "complete document history redo",
                );
                let advanced = save(&mut process, &output);
                let log_before = rpc(
                    &mut process,
                    "transaction-log-before",
                    "project.log",
                    json!({}),
                );
                let cached = rpc(
                    &mut process,
                    "transaction-cached-after-history",
                    "project.apply",
                    json!({"command":command}),
                );
                equal(
                    &cached["result"],
                    &reply["result"],
                    "cached acknowledgment remains original",
                );
                equal(
                    &save(&mut process, &output),
                    &advanced,
                    "cached older result never rewinds live mirror",
                );
                let log_after = rpc(
                    &mut process,
                    "transaction-log-after",
                    "project.log",
                    json!({}),
                );
                equal(
                    &log_after["result"],
                    &log_before["result"],
                    "cached result never duplicates audit history",
                );
            }
        }
        let saved = save(&mut process, &output);
        process.close_stdin();
        process.wait_for_success();
        let mut fresh = ServeProcess::spawn();
        let reopened = rpc(
            &mut fresh,
            "transaction-reopen",
            "session.open",
            json!({"document":saved}),
        );
        assert!(reopened.get("error").is_none(), "reopen: {reopened}");
        equal(
            &save(&mut fresh, &output),
            &saved,
            "fresh process durable reopen",
        );
        let empty = rpc(&mut fresh, "transaction-fresh-undo", "edit.undo", json!({}));
        assert!(
            empty.get("error").is_some(),
            "new Session must not restore prior business history: {empty}"
        );
        fresh.close_stdin();
        fresh.wait_for_success();
    }
}

#[test]
fn serve_process_duplicates_complete_raw_elements_with_atomic_history() {
    fn rpc(process: &mut ServeProcess, id: &str, method: &str, params: Value) -> Value {
        process.send_json(&json!({"id":id,"method":method,"params":params}));
        process.expect_response(&json!(id))
    }
    fn saved(process: &mut ServeProcess, output: &ScratchFile) -> Value {
        let response = rpc(
            process,
            "duplicate-save",
            "project.save",
            json!({"path":output.as_path()}),
        );
        assert!(response.get("error").is_none(), "save: {response}");
        serde_json::from_str(
            &fs::read_to_string(output.as_path()).expect("saved duplicate document"),
        )
        .expect("saved JSON")
    }
    fn content(mut document: Value) -> Value {
        document
            .as_object_mut()
            .expect("document")
            .remove("revision");
        document
    }
    let fixture: Value = serde_json::from_str(include_str!(concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/../../../packages/api/__tests__/fixtures/duplicate-elements-matrix.json"
    )))
    .expect("independent duplicate fixture");
    let cases = fixture["cases"].as_array().expect("cases");
    assert!(
        cases.len() >= 10,
        "complete positive and negative duplicate matrix"
    );
    for (index, case) in cases.iter().enumerate() {
        let mut process = ServeProcess::spawn();
        let output = ScratchFile::new("json");
        let open = rpc(
            &mut process,
            "duplicate-open",
            "session.open",
            json!({"document":case["inputDocument"]}),
        );
        assert!(open.get("error").is_none(), "{} open: {open}", case["name"]);
        let before = saved(&mut process, &output);
        let revision = before["revision"]["counter"].as_u64().expect("revision");
        let scene_id = case
            .get("sceneId")
            .and_then(Value::as_str)
            .or_else(|| before["currentSceneId"].as_str())
            .expect("explicit scene");
        let command = json!({"kind":"timeline.duplicate","commandId":format!("process-duplicate-{index}"),"sceneId":scene_id,"expectedRevision":revision,"payload":case["payload"]});
        let response = rpc(
            &mut process,
            "duplicate-execute",
            "edit.execute",
            json!({"command":command}),
        );
        let applied = saved(&mut process, &output);
        if case["status"] == "failed" {
            let expected_code = if case["parserAccepts"] == false {
                "invalid-request"
            } else {
                "project-error"
            };
            assert_eq!(
                response["error"]["code"], expected_code,
                "{}: {response}",
                case["name"]
            );
            assert_eq!(applied, before, "{}: rejection is atomic", case["name"]);
            let undo = rpc(&mut process, "duplicate-no-history", "edit.undo", json!({}));
            assert!(
                undo.get("error").is_some(),
                "failed duplicate must not record history: {undo}"
            );
        } else {
            assert!(
                response.get("error").is_none(),
                "{}: {response}",
                case["name"]
            );
            assert_eq!(response["result"]["status"], "applied", "{}", case["name"]);
            assert_eq!(
                content(applied.clone()),
                content(case["expectedDocument"].clone()),
                "{}: full fixed document oracle",
                case["name"]
            );
            assert_eq!(applied["revision"]["counter"], json!(revision + 1));
            let replay = rpc(
                &mut process,
                "duplicate-replay",
                "edit.execute",
                json!({"command":command}),
            );
            assert_eq!(
                replay["result"], response["result"],
                "cached duplicate acknowledgment"
            );
            assert_eq!(
                saved(&mut process, &output),
                applied,
                "replay never duplicates again"
            );
            let undo = rpc(&mut process, "duplicate-undo", "edit.undo", json!({}));
            assert_eq!(undo["result"]["status"], "applied", "undo: {undo}");
            let undone = saved(&mut process, &output);
            assert_eq!(
                content(undone.clone()),
                content(before.clone()),
                "complete duplicate undo"
            );
            assert_eq!(undone["revision"]["counter"], json!(revision + 2));
            let redo = rpc(&mut process, "duplicate-redo", "edit.redo", json!({}));
            assert_eq!(redo["result"]["status"], "applied", "redo: {redo}");
            let redone = saved(&mut process, &output);
            assert_eq!(
                content(redone.clone()),
                content(applied.clone()),
                "complete duplicate redo with stable IDs"
            );
            assert_eq!(redone["revision"]["counter"], json!(revision + 3));
            let cached = rpc(
                &mut process,
                "duplicate-replay-after-history",
                "edit.execute",
                json!({"command":command}),
            );
            assert_eq!(cached["result"], response["result"]);
            assert_eq!(
                saved(&mut process, &output),
                redone,
                "cached result cannot rewind current document"
            );
        }
        let final_document = saved(&mut process, &output);
        process.close_stdin();
        process.wait_for_success();
        let mut fresh = ServeProcess::spawn();
        let reopened = rpc(
            &mut fresh,
            "duplicate-reopen",
            "session.open",
            json!({"document":final_document}),
        );
        assert!(reopened.get("error").is_none(), "reopen: {reopened}");
        assert_eq!(
            saved(&mut fresh, &output),
            final_document,
            "fresh process preserves complete copied document"
        );
        let empty = rpc(
            &mut fresh,
            "duplicate-new-session-undo",
            "edit.undo",
            json!({}),
        );
        assert!(
            empty.get("error").is_some(),
            "new Session cannot restore old history: {empty}"
        );
        fresh.close_stdin();
        fresh.wait_for_success();
    }
}

#[test]
fn serve_process_pastes_complete_raw_elements_with_atomic_history() {
    fn rpc(process: &mut ServeProcess, id: &str, method: &str, params: Value) -> Value {
        process.send_json(&json!({"id":id,"method":method,"params":params}));
        process.expect_response(&json!(id))
    }
    fn saved(process: &mut ServeProcess, output: &ScratchFile) -> Value {
        let response = rpc(
            process,
            "paste-save",
            "project.save",
            json!({"path":output.as_path()}),
        );
        assert!(response.get("error").is_none(), "save: {response}");
        serde_json::from_str(&fs::read_to_string(output.as_path()).expect("saved paste document"))
            .expect("saved JSON")
    }
    fn content(mut document: Value) -> Value {
        document
            .as_object_mut()
            .expect("document")
            .remove("revision");
        document
    }
    let fixture: Value = serde_json::from_str(include_str!(concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/../../../packages/api/__tests__/fixtures/paste-elements-matrix.json"
    )))
    .expect("independent paste fixture");
    let cases = fixture["cases"].as_array().expect("cases");
    assert!(
        cases.len() >= 10,
        "complete positive and negative paste matrix"
    );
    for (index, case) in cases.iter().enumerate() {
        let mut process = ServeProcess::spawn();
        let output = ScratchFile::new("json");
        let open = rpc(
            &mut process,
            "paste-open",
            "session.open",
            json!({"document":case["inputDocument"]}),
        );
        assert!(open.get("error").is_none(), "{} open: {open}", case["name"]);
        let before = saved(&mut process, &output);
        let revision = before["revision"]["counter"].as_u64().expect("revision");
        let scene_id = case
            .get("sceneId")
            .and_then(Value::as_str)
            .or_else(|| before["currentSceneId"].as_str())
            .expect("explicit scene");
        let command = json!({"kind":"timeline.paste","commandId":format!("process-paste-{index}"),"sceneId":scene_id,"expectedRevision":revision,"payload":case["payload"]});
        let response = rpc(
            &mut process,
            "paste-execute",
            "edit.execute",
            json!({"command":command}),
        );
        let applied = saved(&mut process, &output);
        if case["status"] == "failed" {
            let expected_code = if case["parserAccepts"] == false {
                "invalid-request"
            } else {
                "project-error"
            };
            assert_eq!(
                response["error"]["code"], expected_code,
                "{}: {response}",
                case["name"]
            );
            assert_eq!(applied, before, "{}: rejection is atomic", case["name"]);
            let undo = rpc(&mut process, "paste-no-history", "edit.undo", json!({}));
            assert!(
                undo.get("error").is_some(),
                "failed paste must not record history: {undo}"
            );
        } else {
            assert!(
                response.get("error").is_none(),
                "{}: {response}",
                case["name"]
            );
            assert_eq!(response["result"]["status"], "applied", "{}", case["name"]);
            assert_eq!(
                content(applied.clone()),
                content(case["expectedDocument"].clone()),
                "{}: full fixed document oracle",
                case["name"]
            );
            assert_eq!(applied["revision"]["counter"], json!(revision + 1));
            let replay = rpc(
                &mut process,
                "paste-replay",
                "edit.execute",
                json!({"command":command}),
            );
            assert_eq!(
                replay["result"], response["result"],
                "cached paste acknowledgment"
            );
            assert_eq!(
                saved(&mut process, &output),
                applied,
                "replay never pastes again"
            );
            let undo = rpc(&mut process, "paste-undo", "edit.undo", json!({}));
            assert_eq!(undo["result"]["status"], "applied", "undo: {undo}");
            let undone = saved(&mut process, &output);
            assert_eq!(
                content(undone.clone()),
                content(before.clone()),
                "complete paste undo"
            );
            assert_eq!(undone["revision"]["counter"], json!(revision + 2));
            let redo = rpc(&mut process, "paste-redo", "edit.redo", json!({}));
            assert_eq!(redo["result"]["status"], "applied", "redo: {redo}");
            let redone = saved(&mut process, &output);
            assert_eq!(
                content(redone.clone()),
                content(applied.clone()),
                "complete paste redo with stable IDs"
            );
            assert_eq!(redone["revision"]["counter"], json!(revision + 3));
            let cached = rpc(
                &mut process,
                "paste-replay-after-history",
                "edit.execute",
                json!({"command":command}),
            );
            assert_eq!(cached["result"], response["result"]);
            assert_eq!(
                saved(&mut process, &output),
                redone,
                "cached result cannot rewind current document"
            );
        }
        let final_document = saved(&mut process, &output);
        process.close_stdin();
        process.wait_for_success();
        let mut fresh = ServeProcess::spawn();
        let reopened = rpc(
            &mut fresh,
            "paste-reopen",
            "session.open",
            json!({"document":final_document}),
        );
        assert!(reopened.get("error").is_none(), "reopen: {reopened}");
        assert_eq!(
            saved(&mut fresh, &output),
            final_document,
            "fresh process preserves complete copied document"
        );
        let empty = rpc(&mut fresh, "paste-new-session-undo", "edit.undo", json!({}));
        assert!(
            empty.get("error").is_some(),
            "new Session cannot restore old history: {empty}"
        );
        fresh.close_stdin();
        fresh.wait_for_success();
    }
}

#[test]
fn serve_process_executes_atomic_media_transactions_and_history() {
    fn rpc(process: &mut ServeProcess, id: &str, method: &str, params: Value) -> Value {
        process.send_json(&json!({"id":id,"method":method,"params":params}));
        process.expect_response(&json!(id))
    }
    fn save(process: &mut ServeProcess, output: &ScratchFile) -> Value {
        let reply = rpc(
            process,
            "media-transaction-save",
            "project.save",
            json!({"path":output.as_path()}),
        );
        assert!(reply.get("error").is_none(), "save: {reply}");
        serde_json::from_str(&fs::read_to_string(output.as_path()).expect("saved document"))
            .expect("JSON")
    }
    fn without_revision(mut value: Value) -> Value {
        value.as_object_mut().unwrap().remove("revision");
        value
    }
    fn equal(actual: &Value, expected: &Value, context: &str) {
        assert_eq!(
            rimecut_timeline::payload::canonical_json_string(actual),
            rimecut_timeline::payload::canonical_json_string(expected),
            "{context}"
        );
    }
    let fixture: Value = serde_json::from_str(include_str!(concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/../../../packages/api/__tests__/fixtures/media-transaction-matrix.json"
    )))
    .expect("independent transaction fixture");
    let cases = fixture["cases"].as_array().expect("cases");
    assert_eq!(cases.len(), 11, "complete independent transaction matrix");
    for (index, case) in cases.iter().enumerate() {
        let mut process = ServeProcess::spawn();
        let output = ScratchFile::new("json");
        let opened = rpc(
            &mut process,
            "media-transaction-open",
            "session.open",
            json!({"document":case["inputDocument"]}),
        );
        assert!(
            opened.get("error").is_none(),
            "{} open: {opened}",
            case["name"]
        );
        let before = save(&mut process, &output);
        let revision = before["revision"]["counter"].as_u64().unwrap();
        let command = json!({"kind":"project.transaction","commandId":format!("process-media-transaction-{index}"),
            "expectedRevision":revision,"payload":case["payload"]});
        let reply = rpc(
            &mut process,
            "media-transaction-apply",
            "project.apply",
            json!({"command":command}),
        );
        let applied = save(&mut process, &output);
        if case["status"] == "failed" {
            assert_eq!(
                reply["error"]["code"], "project-error",
                "{}: {reply}",
                case["name"]
            );
            equal(
                &applied,
                &before,
                "late or structural rejection preserves full document",
            );
        } else {
            assert!(reply.get("error").is_none(), "{}: {reply}", case["name"]);
            assert_eq!(
                reply["result"]["status"], case["status"],
                "{}: {reply}",
                case["name"]
            );
            equal(
                &without_revision(applied.clone()),
                &without_revision(case["expectedDocument"].clone()),
                "independent full document oracle",
            );
            equal(
                &reply["result"]["document"],
                &applied,
                "canonical result equals live saved document",
            );
            let replay = rpc(
                &mut process,
                "media-transaction-replay",
                "project.apply",
                json!({"command":command}),
            );
            equal(
                &replay["result"],
                &reply["result"],
                "cached canonical acknowledgment",
            );
            equal(
                &save(&mut process, &output),
                &applied,
                "replay does not mutate document",
            );
            if case["status"] == "applied" && case["payload"]["history"] == "record" {
                let undo = rpc(
                    &mut process,
                    "media-transaction-undo",
                    "edit.undo",
                    json!({}),
                );
                assert_eq!(undo["result"]["status"], "applied", "undo: {undo}");
                let undone = save(&mut process, &output);
                equal(
                    &without_revision(undone),
                    &without_revision(before.clone()),
                    "complete document history undo",
                );
                let redo = rpc(
                    &mut process,
                    "media-transaction-redo",
                    "edit.redo",
                    json!({}),
                );
                assert_eq!(redo["result"]["status"], "applied", "redo: {redo}");
                equal(
                    &without_revision(save(&mut process, &output)),
                    &without_revision(applied.clone()),
                    "complete document history redo",
                );
                let advanced = save(&mut process, &output);
                let log_before = rpc(
                    &mut process,
                    "media-transaction-log-before",
                    "project.log",
                    json!({}),
                );
                let cached = rpc(
                    &mut process,
                    "media-transaction-cached-after-history",
                    "project.apply",
                    json!({"command":command}),
                );
                equal(
                    &cached["result"],
                    &reply["result"],
                    "cached acknowledgment remains original",
                );
                equal(
                    &save(&mut process, &output),
                    &advanced,
                    "cached older result never rewinds live mirror",
                );
                let log_after = rpc(
                    &mut process,
                    "media-transaction-log-after",
                    "project.log",
                    json!({}),
                );
                equal(
                    &log_after["result"],
                    &log_before["result"],
                    "cached result never duplicates audit history",
                );
            }
        }
        let saved = save(&mut process, &output);
        process.close_stdin();
        process.wait_for_success();
        let mut fresh = ServeProcess::spawn();
        let reopened = rpc(
            &mut fresh,
            "media-transaction-reopen",
            "session.open",
            json!({"document":saved}),
        );
        assert!(reopened.get("error").is_none(), "reopen: {reopened}");
        equal(
            &save(&mut fresh, &output),
            &saved,
            "fresh process durable reopen",
        );
        let empty = rpc(
            &mut fresh,
            "media-transaction-fresh-undo",
            "edit.undo",
            json!({}),
        );
        assert!(
            empty.get("error").is_some(),
            "new Session must not restore prior business history: {empty}"
        );
        fresh.close_stdin();
        fresh.wait_for_success();
    }
}

/// Batch-2 (#16 H3): render.frame must run the canonical scene_frame
/// evaluator, so a background gradient recipe rasterizes through the
/// shared compositor rasterizer instead of a v1 gray placeholder.
///
/// Scope note: the CLI cannot rasterize *text* recipes. Text requires an
/// explicit `RasterizerFont` (fonts are never discovered from host
/// globals) and the CLI render path supplies none, so a real text element
/// fails with "text recipe requires an explicit font". This test
/// therefore asserts only what the CLI actually composites.
#[test]
fn serve_render_frame_rasterizes_gradient_background_and_reuses_session_gpu() {
    let fixture: Value = serde_json::from_str(include_str!(concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/../../../packages/api/__tests__/fixtures/cli-serve-parity.golden.json"
    )))
    .expect("fixture");
    let mut seed = fixture["document"].clone();
    seed["renderSettings"] = json!({
        "width": 64, "height": 64,
        "background": {"type": "color", "color": "linear-gradient(180deg, #101010 0%, #F0F0F0 100%)"}
    });
    let png = ScratchFile::new("png");
    let mut process = ServeProcess::spawn();
    process.send_json(&json!({"id":"open","method":"session.open","params":{"document":seed}}));
    process.expect_response(&json!("open"));
    process.send_json(&json!({"id":"render","method":"render.frame",
        "params":{"time":0.5,"output":png.as_path(),"width":64,"height":64}}));
    let render = process.expect_response_within(&json!("render"), GPU_RESPONSE_TIMEOUT);
    assert_eq!(
        render.pointer("/result/width"),
        Some(&json!(64)),
        "{render}"
    );
    assert_eq!(
        render.pointer("/result/height"),
        Some(&json!(64)),
        "{render}"
    );
    let bytes = fs::read(png.as_path()).unwrap_or_else(|_| panic!("png written: {render}"));
    let decoded = image::load_from_memory(&bytes)
        .expect("valid png")
        .to_rgba8();
    assert_eq!((decoded.width(), decoded.height()), (64, 64));

    // A 180deg gradient varies only along y: every row is one flat color,
    // rows step monotonically from the dark stop to the light stop, and no
    // row repeats. A gray placeholder, a flipped axis, or a dropped
    // gradient recipe each break one of these.
    for y in 0..decoded.height() {
        let row = *decoded.get_pixel(0, y);
        for x in 1..decoded.width() {
            assert_eq!(
                *decoded.get_pixel(x, y),
                row,
                "row {y} must be one flat color for a vertical gradient"
            );
        }
    }
    let rows: Vec<[u8; 4]> = (0..decoded.height())
        .map(|y| decoded.get_pixel(0, y).0)
        .collect();
    assert!(
        rows.windows(2).all(|pair| pair[1][0] > pair[0][0]),
        "rows must brighten monotonically from the #101010 stop to #F0F0F0"
    );
    assert!(
        rows[0][0] < 40 && rows[rows.len() - 1][0] > 210,
        "gradient must span its authored stops, got {:?}..{:?}",
        rows[0],
        rows[rows.len() - 1]
    );

    // The session owns one GPU device and one compositor for its whole
    // life, so a second frame must composite the same pixels from the
    // reused texture store and transient pool — a stale pool entry or a
    // dropped texture would change or blank the output. This exchange
    // deliberately uses the ordinary protocol deadline: a warm render
    // answers in milliseconds, so needing the GPU budget again would mean
    // the session rebuilt its device.
    let second = ScratchFile::new("png");
    process.send_json(&json!({"id":"render2","method":"render.frame",
        "params":{"time":0.5,"output":second.as_path(),"width":64,"height":64}}));
    let repeat = process.expect_response(&json!("render2"));
    assert_eq!(
        repeat.pointer("/result/width"),
        Some(&json!(64)),
        "{repeat}"
    );
    let repeat_bytes =
        fs::read(second.as_path()).unwrap_or_else(|_| panic!("second png written: {repeat}"));
    let repeat_decoded = image::load_from_memory(&repeat_bytes)
        .expect("valid png")
        .to_rgba8();
    assert_eq!(
        decoded.as_raw(),
        repeat_decoded.as_raw(),
        "a reused session compositor must render the same time identically"
    );
}

/// A template-clip's child scene renders offscreen and is published under
/// the parent's texture id. Parent and child must share one compositor:
/// the child's own textures are materialized into that compositor's named
/// store, so rendering the child on a second compositor composites against
/// an empty store and fails with `Texture '…' is not available`.
#[test]
fn serve_render_frame_composites_a_nested_template_scene() {
    let fixture: Value = serde_json::from_str(include_str!(concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/../../../packages/api/__tests__/fixtures/cli-serve-parity.golden.json"
    )))
    .expect("fixture");
    let mut seed = fixture["document"].clone();
    let mut child_tracks = seed["scenes"][0]["payload"]["tracks"].clone();
    // A graphic child needs no font, unlike a text recipe.
    child_tracks["overlay"] = json!([{
        "id": "g-1", "type": "graphic", "name": "G", "hidden": false, "muted": false,
        "elements": [{
            "id": "shape", "type": "graphic", "name": "Shape",
            "startTime": 0, "duration": 120000, "trimStart": 0, "trimEnd": 0,
            "definitionId": "rectangle",
            "params": {
                "color": "#FF0000", "opacity": 1.0,
                "transform.positionX": 0.0, "transform.positionY": 0.0,
                "transform.scaleX": 1.0, "transform.scaleY": 1.0
            }
        }]
    }]);
    seed["scenes"][0]["payload"]["tracks"]["main"] = json!({
        "id": "main", "type": "video", "name": "Main", "hidden": false, "muted": false,
        "elements": [{
            "id": "tclip", "type": "template-clip", "name": "T",
            "startTime": 0, "duration": 120000, "trimStart": 0, "trimEnd": 0,
            "params": {}, "templateId": "tpl-x",
            "templateScene": {
                "id": "child-scene", "name": "Child", "isMain": false,
                "createdAt": "2024-01-01T00:00:00.000Z",
                "updatedAt": "2024-01-01T00:00:00.000Z",
                "bookmarks": [], "tracks": child_tracks
            },
            "textOverrides": {}, "mediaOverrides": {}
        }]
    });
    seed["renderSettings"] = json!({
        "width": 64, "height": 64,
        "background": {"type": "color", "color": "#000000"}
    });
    let png = ScratchFile::new("png");
    let mut process = ServeProcess::spawn();
    process.send_json(&json!({"id":"open","method":"session.open","params":{"document":seed}}));
    let opened = process.expect_response(&json!("open"));
    assert!(
        opened.get("error").is_none(),
        "fixture must open cleanly, got {opened}"
    );
    process.send_json(&json!({"id":"render","method":"render.frame",
        "params":{"time":0.5,"output":png.as_path(),"width":64,"height":64}}));
    let render = process.expect_response_within(&json!("render"), GPU_RESPONSE_TIMEOUT);
    assert!(
        render.get("error").is_none(),
        "nested template scene must composite, got {render}"
    );
    assert_eq!(
        render.pointer("/result/width"),
        Some(&json!(64)),
        "{render}"
    );
    let bytes = fs::read(png.as_path()).unwrap_or_else(|_| panic!("png written: {render}"));
    let decoded = image::load_from_memory(&bytes)
        .expect("valid png")
        .to_rgba8();
    assert_eq!((decoded.width(), decoded.height()), (64, 64));
}

// Exercise the persisted file and executable boundaries, with real source bytes.
fn image_project(source: &Path) -> rimecut_headless::ProjectDocument {
    let fixture: Value = serde_json::from_str(include_str!(concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/../../../packages/api/__tests__/fixtures/cli-serve-parity.golden.json"
    )))
    .expect("fixture");
    let mut document = fixture["document"].clone();
    document["metadata"]["host"]["platform"] = json!("windows");
    document["metadata"]["host"]["appVersion"] = json!("0.1.0");
    document["media"] = json!([{
        "mediaId":"png-source", "descriptorVersion":1,
        "metadata":{"width":16,"height":16,"locator":"native-path:must-not-win.png"},
        "source":{"version":1,"kind":"native-path","locator":source}
    }]);
    document["renderSettings"] = json!({"width":16,"height":16,
        "background":{"type":"color","color":"#000000"}});
    document["scenes"][0]["payload"]["tracks"]["main"]["elements"] = json!([{
        "id":"png-clip","type":"image","name":"PNG",
        "mediaId":"png-source","startTime":0,"duration":120000,
        "trimStart":0,"trimEnd":0,"params":{"opacity":1.0}
    }]);
    for scene in document["scenes"].as_array_mut().unwrap() {
        scene["payloadHash"] = json!("0".repeat(64));
        scene["payload"]["payloadHash"] = json!("0".repeat(64));
    }
    document["scenes"][0]["payloadHash"] = json!("0".repeat(64));
    document["scenes"][0]["payload"]["payloadHash"] = json!("0".repeat(64));
    serde_json::from_value(document).expect("image document")
}

fn run_file_command(args: &[&str]) -> (std::process::ExitStatus, String, String) {
    let mut process = ServeProcess::spawn_with_args(args);
    process.close_stdin();
    let deadline = Instant::now() + GPU_RESPONSE_TIMEOUT;
    let status = loop {
        if let Some(status) = process
            .child
            .as_mut()
            .expect("child")
            .try_wait()
            .expect("poll")
        {
            break status;
        }
        if Instant::now() >= deadline {
            process.fail("file command timed out");
        }
        thread::sleep(Duration::from_millis(10));
    };
    process
        .join_readers_after_exit()
        .expect("drained command output");
    let stdout = process
        .stdout
        .try_iter()
        .map(|line| line.expect("stdout line"))
        .collect::<Vec<_>>()
        .join(
            "
",
        );
    (status, stdout, process.diagnostics())
}

fn assert_source_failure(args: &[&str], output: &ScratchFile, locator: &str) {
    let (status, stdout, stderr) = run_file_command(args);
    assert!(!status.success(), "unexpected success: {stdout}; {stderr}");
    assert!(
        stdout.is_empty(),
        "failure emitted success output: {stdout}"
    );
    assert!(stderr.contains("png-source"), "missing mediaId: {stderr}");
    assert!(
        stderr.contains(locator),
        "missing locator {locator}: {stderr}"
    );
    assert!(!output.as_path().exists(), "failure wrote an output file");
}

#[test]
fn rimp_file_renders_real_image_and_reports_removed_source() {
    let source = ScratchFile::new("png");
    let project = ScratchFile::new("rimp");
    let png = ScratchFile::new("png");
    image::RgbaImage::from_pixel(16, 16, image::Rgba([231, 47, 19, 255]))
        .save(source.as_path())
        .expect("source PNG");
    let document = image_project(source.as_path());
    fs::write(
        project.as_path(),
        rimecut_headless::serialize_project_file(&document, true).expect("serialize real bundle"),
    )
    .expect("write bundle");
    let project_path = project.as_path().to_str().unwrap();
    let source_path = source.as_path().to_str().unwrap();
    let (status, stdout, stderr) = run_file_command(&["inspect", "--project", project_path]);
    assert!(status.success(), "{stderr}");
    let report: Value = serde_json::from_str(&stdout).expect("inspect JSON");
    assert_eq!(report["media"][0]["status"], "resolved");
    assert_eq!(report["media"][0]["locator"], source_path);
    let (status, stdout, stderr) = run_file_command(&[
        "render",
        "--project",
        project_path,
        "--time",
        "0.5",
        "--output",
        png.as_path().to_str().unwrap(),
    ]);
    assert!(status.success(), "{stdout}; {stderr}");
    let rendered = image::open(png.as_path()).expect("rendered PNG").to_rgba8();
    assert_eq!(rendered.dimensions(), (16, 16));
    let pixel = rendered.get_pixel(8, 8).0;
    for (actual, expected) in pixel.into_iter().zip([231u8, 47, 19, 255]) {
        assert!(
            actual.abs_diff(expected) <= 2,
            "source pixel changed: {pixel:?}"
        );
    }
    // Existing bare documents still resolve historical metadata.locator sources.
    let raw = ScratchFile::new("json");
    let raw_png = ScratchFile::new("png");
    let mut legacy = serde_json::to_value(&document).expect("raw document");
    legacy["media"][0].as_object_mut().unwrap().remove("source");
    legacy["media"][0]["metadata"]["locator"] = json!(format!("native-path:{source_path}"));
    fs::write(raw.as_path(), serde_json::to_string(&legacy).unwrap()).unwrap();
    let (status, stdout, stderr) = run_file_command(&[
        "render",
        "--project",
        raw.as_path().to_str().unwrap(),
        "--time",
        "0.5",
        "--output",
        raw_png.as_path().to_str().unwrap(),
    ]);
    assert!(status.success(), "raw compatibility: {stdout}; {stderr}");
    assert_eq!(image::open(raw_png.as_path()).unwrap().to_rgba8(), rendered);
    fs::remove_file(source.as_path()).expect("remove source");
    let (status, stdout, stderr) = run_file_command(&["inspect", "--project", project_path]);
    assert!(status.success(), "offline inspect: {stderr}");
    let report: Value = serde_json::from_str(&stdout).expect("offline inspect JSON");
    assert_eq!(report["media"][0]["status"], "missing");
    assert_eq!(report["media"][0]["locator"], source_path);
    let missing = ScratchFile::new("png");
    assert_source_failure(
        &[
            "render",
            "--project",
            project_path,
            "--time",
            "0.5",
            "--output",
            missing.as_path().to_str().unwrap(),
        ],
        &missing,
        source_path,
    );
    let video = ScratchFile::new("mp4");
    assert_source_failure(
        &[
            "export",
            "--project",
            project_path,
            "--output",
            video.as_path().to_str().unwrap(),
        ],
        &video,
        source_path,
    );
}

#[test]
fn rimp_file_requires_native_source_and_never_fakes_video_rendering() {
    let source = ScratchFile::new("png");
    image::RgbaImage::from_pixel(16, 16, image::Rgba([231, 47, 19, 255]))
        .save(source.as_path())
        .expect("source PNG");
    let mut document = image_project(source.as_path());
    let project = ScratchFile::new("rimp");
    let output = ScratchFile::new("png");
    document.media[0].source.as_mut().unwrap().kind = rimecut_headless::MediaSourceKind::RemoteUrl;
    document.media[0].source.as_mut().unwrap().locator = "https://example.com/image.png".into();
    fs::write(
        project.as_path(),
        rimecut_headless::serialize_project_file(&document, true).unwrap(),
    )
    .unwrap();
    assert_source_failure(
        &[
            "render",
            "--project",
            project.as_path().to_str().unwrap(),
            "--time",
            "0.5",
            "--output",
            output.as_path().to_str().unwrap(),
        ],
        &output,
        "https://example.com/image.png",
    );
    let video = ScratchFile::new("mp4");
    assert_source_failure(
        &[
            "export",
            "--project",
            project.as_path().to_str().unwrap(),
            "--output",
            video.as_path().to_str().unwrap(),
        ],
        &video,
        "https://example.com/image.png",
    );
    document.media[0].source.as_mut().unwrap().kind = rimecut_headless::MediaSourceKind::NativePath;
    document.media[0].source.as_mut().unwrap().locator = source.as_path().to_str().unwrap().into();
    document.scenes[0].payload["tracks"]["main"]["elements"][0]["type"] = json!("video");
    fs::write(
        project.as_path(),
        rimecut_headless::serialize_project_file(&document, true).unwrap(),
    )
    .unwrap();
    let (status, stdout, stderr) = run_file_command(&[
        "render",
        "--project",
        project.as_path().to_str().unwrap(),
        "--time",
        "0.5",
        "--output",
        output.as_path().to_str().unwrap(),
    ]);
    assert!(!status.success(), "{stdout}; {stderr}");
    assert!(stdout.is_empty(), "{stdout}");
    assert!(
        stderr.contains("media-source-format-unsupported") && stderr.contains("png-source"),
        "{stderr}"
    );
    assert!(!output.as_path().exists(), "video placeholder was written");
}
