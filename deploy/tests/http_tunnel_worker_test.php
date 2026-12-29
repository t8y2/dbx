<?php
declare(strict_types=1);

define('DBX_TUNNEL_FUNCTIONS_ONLY', true);
require dirname(__DIR__) . DIRECTORY_SEPARATOR . 'dbx_tunnel.php';

assert_same('fastcgi', select_worker_start_method(true, false), 'PHP-FPM can keep the request worker alive');
assert_same('popen', select_worker_start_method(false, true), 'PHP CLI can be spawned when PHP-FPM is unavailable');
assert_same(null, select_worker_start_method(false, false), 'CGI/FastCGI without process spawning cannot run the tunnel worker');
assert_same(10000, worker_poll_timeout_us(0), 'active polling starts at 10ms');
assert_same(10000, worker_poll_timeout_us(99), 'active polling lasts for 100 idle polls');
assert_same(50000, worker_poll_timeout_us(100), 'brief inactivity backs off to 50ms');
assert_same(50000, worker_poll_timeout_us(119), 'warm polling lasts for 20 idle polls');
assert_same(200000, worker_poll_timeout_us(120), 'idle polling returns to 200ms');
assert_same(0, next_worker_idle_poll_count(120, true), 'activity resets the idle counter');
assert_same(10000, worker_poll_timeout_us(next_worker_idle_poll_count(120, true)), 'activity resets polling to 10ms');
assert_same(120, next_worker_idle_poll_count(120, false), 'the idle counter remains capped');
assert_same(
    true,
    str_ends_with(worker_spawn_command('/usr/bin/php', '/srv/dbx_tunnel.php', '/tmp/s1', '127.0.0.1', 1433, 10, 'Linux'), ' > /dev/null 2>&1 &'),
    'Unix worker spawn backgrounds with /dev/null'
);
assert_same(
    true,
    str_starts_with(worker_spawn_command('C:\\php\\php.exe', 'C:\\srv\\dbx_tunnel.php', 'C:\\tmp\\s1', '127.0.0.1', 1433, 10, 'Windows'), 'start "" /B ')
        && str_ends_with(worker_spawn_command('C:\\php\\php.exe', 'C:\\srv\\dbx_tunnel.php', 'C:\\tmp\\s1', '127.0.0.1', 1433, 10, 'Windows'), ' > NUL 2>&1'),
    'Windows worker spawn uses start /B and NUL'
);

$baseDir = sys_get_temp_dir() . DIRECTORY_SEPARATOR . 'dbx-tunnel-test-' . bin2hex(random_bytes(6));
$sessionDir = $baseDir . DIRECTORY_SEPARATOR . 'session123';
$worker = null;
$pipes = [];
$server = null;
$socket = null;

try {
    if (!mkdir($sessionDir, 0700, true) && !is_dir($sessionDir)) {
        throw new RuntimeException('Failed to create test session directory');
    }
    touch($sessionDir . DIRECTORY_SEPARATOR . 'in.queue');
    touch($sessionDir . DIRECTORY_SEPARATOR . 'out.queue');

    // Verify queued output is drained before 410/502 termination status is reported.
    $drainDir = $baseDir . DIRECTORY_SEPARATOR . 'drain-before-close';
    if (!mkdir($drainDir, 0700, true) && !is_dir($drainDir)) {
        throw new RuntimeException('Failed to create drain test directory');
    }
    touch($drainDir . DIRECTORY_SEPARATOR . 'out.queue');
    append_chunk($drainDir, 'out', 'FINAL_TDS_ERROR');
    write_error($drainDir, 'Failed to write target database socket');
    mark_closed($drainDir);
    assert_same(['status' => 200, 'body' => 'FINAL_TDS_ERROR'], read_next_session_event($drainDir), 'final queued bytes are delivered before error/closed');
    assert_same(['status' => 502, 'body' => 'Failed to write target database socket'], read_next_session_event($drainDir), 'worker error is surfaced once queue is empty');
    unlink($drainDir . DIRECTORY_SEPARATOR . 'error.txt');
    assert_same(['status' => 410, 'body' => 'Tunnel session closed'], read_next_session_event($drainDir), 'closed session returns 410 once queue is empty');

    $server = stream_socket_server('tcp://127.0.0.1:0', $errno, $errstr);
    if ($server === false) {
        throw new RuntimeException('Failed to start echo target: ' . $errstr);
    }
    $address = stream_socket_get_name($server, false);
    $port = (int) substr((string) strrchr($address, ':'), 1);

    if (PHP_OS_FAMILY !== 'Windows') {
        assert_http_open_waits_for_target($baseDir, $server, $port);
    }

    $script = dirname(__DIR__) . DIRECTORY_SEPARATOR . 'dbx_tunnel.php';
    $command = escapeshellarg(PHP_BINARY)
        . ' ' . escapeshellarg($script)
        . ' --dbx-worker ' . escapeshellarg($sessionDir)
        . ' 127.0.0.1 ' . escapeshellarg((string) $port)
        . ' 5';
    $worker = proc_open($command, [
        0 => ['pipe', 'r'],
        1 => ['pipe', 'w'],
        2 => ['pipe', 'w'],
    ], $pipes);
    if (!is_resource($worker)) {
        throw new RuntimeException('Failed to start tunnel worker');
    }
    fclose($pipes[0]);
    stream_set_blocking($pipes[1], false);
    stream_set_blocking($pipes[2], false);

    $socket = @stream_socket_accept($server, 5);
    if ($socket === false) {
        throw new RuntimeException('Tunnel worker did not connect to echo target');
    }
    stream_set_blocking($socket, false);

    $roundTrips = 100;
    $startedAt = microtime(true);
    for ($index = 0; $index < $roundTrips; $index++) {
        $payload = pack('N', $index) . hash('sha256', (string) $index, true);
        append_chunk($sessionDir, 'in', $payload);

        $forwarded = read_exact_with_timeout($socket, strlen($payload), 2.0);
        assert_same($payload, $forwarded, 'TCP target receives ordered payload ' . $index);
        write_all($socket, $forwarded);

        $reply = drain_exact_with_timeout($sessionDir, 'out', strlen($payload), 2.0);
        assert_same($payload, $reply, 'tunnel returns ordered payload ' . $index);
    }
    $elapsed = microtime(true) - $startedAt;
    if ($elapsed >= 10.0) {
        throw new RuntimeException(sprintf(
            'Sequential tunnel round trips took %.3fs; the old fixed wait pattern takes about 20s',
            $elapsed
        ));
    }

    touch($sessionDir . DIRECTORY_SEPARATOR . 'close');
    wait_for_path($sessionDir . DIRECTORY_SEPARATOR . 'closed', 3.0);

    printf("ok - %d sequential round trips in %.3fs; ordered payloads and clean shutdown verified\n", $roundTrips, $elapsed);
} finally {
    if (is_resource($socket)) {
        fclose($socket);
    }
    if (is_resource($server)) {
        fclose($server);
    }
    if (is_resource($worker)) {
        foreach ([1, 2] as $pipeIndex) {
            if (isset($pipes[$pipeIndex]) && is_resource($pipes[$pipeIndex])) {
                fclose($pipes[$pipeIndex]);
            }
        }
        $status = proc_get_status($worker);
        if ($status['running']) {
            proc_terminate($worker);
        }
        proc_close($worker);
    }
    if (is_dir($baseDir)) {
        remove_dir($baseDir);
    }
}

function assert_http_open_waits_for_target(string $baseDir, $target, int $targetPort): void
{
    $portProbe = stream_socket_server('tcp://127.0.0.1:0', $errno, $errstr);
    if ($portProbe === false) {
        throw new RuntimeException('Failed to reserve local HTTP test port: ' . $errstr);
    }
    $address = stream_socket_get_name($portProbe, false);
    fclose($portProbe);

    $stateDir = $baseDir . DIRECTORY_SEPARATOR . 'http';
    $httpLog = $baseDir . DIRECTORY_SEPARATOR . 'php-http.log';
    $token = bin2hex(random_bytes(16));
    $http = proc_open(
        [PHP_BINARY, '-S', $address, '-t', dirname(__DIR__)],
        [1 => ['file', $httpLog, 'a'], 2 => ['file', $httpLog, 'a']],
        $pipes,
        null,
        [
            'DBX_TUNNEL_TOKEN' => $token,
            'DBX_TUNNEL_DIR' => $stateDir,
        ]
    );
    if (!is_resource($http)) {
        throw new RuntimeException('Failed to start PHP HTTP tunnel test server');
    }

    try {
        $deadline = microtime(true) + 3;
        do {
            $socket = @stream_socket_client('tcp://' . $address, $errno, $errstr, 0.1);
            if ($socket !== false) {
                fclose($socket);
                break;
            }
            if (microtime(true) >= $deadline) {
                throw new RuntimeException('PHP HTTP tunnel test server did not start: ' . $errstr);
            }
            usleep(10000);
        } while (true);

        // Reserve a separate TCP port without listening.
        $closedTarget = stream_socket_server('tcp://127.0.0.1:0', $errno, $errstr, STREAM_SERVER_BIND);
        if ($closedTarget === false) {
            throw new RuntimeException('Failed to reserve closed target port: ' . $errstr);
        }
        try {
            $closedAddress = stream_socket_get_name($closedTarget, false);
            $closedPort = (int) substr((string) strrchr($closedAddress, ':'), 1);
            $context = stream_context_create(['http' => [
                'method' => 'POST',
                'header' => "X-DBX-Tunnel-Token: $token\r\n",
                'ignore_errors' => true,
                'timeout' => 4,
            ]]);
            $script = 'http://' . $address . '/dbx_tunnel.php?';
            $open = 'dbx_action=open&dbx_target_host=127.0.0.1&dbx_connect_timeout=1&dbx_target_port=';
            $body = file_get_contents($script . $open . $closedPort . '&dbx_session=closed123', false, $context);
            assert_same(true, str_contains($http_response_header[0] ?? '', ' 502 '), 'open reports a refused target');
            assert_same(true, str_contains((string) $body, 'Failed to connect target database'), 'open retains the target error');

            $body = file_get_contents($script . $open . $targetPort . '&dbx_session=ready123', false, $context);
            assert_same(true, str_contains($http_response_header[0] ?? '', ' 200 '), 'open succeeds for a reachable target');
            assert_same('{"ok":true}', $body, 'open preserves the success response');
            $peer = stream_socket_accept($target, 1);
            assert_same(true, is_resource($peer), 'worker connects to the target');
            fclose($peer);
            file_get_contents($script . 'dbx_action=close&dbx_session=ready123', false, $context);
            wait_for_path($stateDir . '/ready123/closed', 2);

            $body = file_get_contents($script . $open . $targetPort . '&dbx_session=halfclose123', false, $context);
            assert_same('{"ok":true}', $body, 'half-close session opens');
            $peer = stream_socket_accept($target, 1);
            assert_same(true, is_resource($peer), 'half-close worker connects to the target');
            stream_set_timeout($peer, 2);
            $write = stream_context_create(['http' => [
                'method' => 'POST',
                'header' => "X-DBX-Tunnel-Token: $token\r\nContent-Type: application/octet-stream\r\n",
                'content' => 'TDS-PRELOGIN',
                'timeout' => 4,
            ]]);
            $body = file_get_contents($script . 'dbx_action=write&dbx_session=halfclose123', false, $write);
            assert_same('{"ok":true}', $body, 'last write is queued');
            $read = $script . 'dbx_action=read&dbx_session=halfclose123';
            file_get_contents($read . '&dbx_wait_ms=0&dbx_write_eof=1', false, $context);
            assert_same(true, str_contains($http_response_header[0] ?? '', ' 204 '), 'empty poll keeps the read side open');
            assert_same(true, in_array('X-DBX-Tunnel-Write-EOF: 1', $http_response_header, true), 'worker supports write EOF');
            assert_same('TDS-PRELOGIN', stream_get_contents($peer), 'target receives the entire request before FIN');
            assert_same(true, feof($peer), 'target receives FIN without a full close');
            write_all($peer, 'TDS-');
            assert_same('TDS-', file_get_contents($read, false, $context), 'target can reply after FIN');
            file_get_contents($read . '&dbx_wait_ms=50', false, $context);
            assert_same(true, str_contains($http_response_header[0] ?? '', ' 204 '), 'reply can pause between chunks');
            write_all($peer, 'ACK');
            fclose($peer);
            wait_for_path($stateDir . '/halfclose123/closed', 2);
            assert_same('ACK', file_get_contents($read, false, $context), 'final bytes precede target EOF');
            file_get_contents($read, false, $context);
            assert_same(true, str_contains($http_response_header[0] ?? '', ' 410 '), 'read closes after final bytes');
            file_get_contents($script . 'dbx_action=close&dbx_session=halfclose123', false, $context);
        } finally {
            fclose($closedTarget);
        }
    } finally {
        proc_terminate($http);
        proc_close($http);
        foreach (glob($stateDir . '/*', GLOB_ONLYDIR) ?: [] as $dir) {
            remove_dir($dir);
        }
        @rmdir($stateDir);
    }
}

function read_exact_with_timeout($socket, int $length, float $timeoutSeconds): string
{
    $data = '';
    $deadline = microtime(true) + $timeoutSeconds;
    while (strlen($data) < $length) {
        $chunk = fread($socket, $length - strlen($data));
        if ($chunk === false) {
            throw new RuntimeException('Failed to read echo target socket');
        }
        if ($chunk !== '') {
            $data .= $chunk;
            continue;
        }
        if (microtime(true) >= $deadline) {
            throw new RuntimeException('Timed out reading echo target socket');
        }
        usleep(1000);
    }
    return $data;
}

function drain_exact_with_timeout(string $dir, string $name, int $length, float $timeoutSeconds): string
{
    $data = '';
    $deadline = microtime(true) + $timeoutSeconds;
    while (strlen($data) < $length) {
        $data .= drain_chunks($dir, $name);
        if (strlen($data) >= $length) {
            break;
        }
        if (microtime(true) >= $deadline) {
            throw new RuntimeException('Timed out draining tunnel queue');
        }
        usleep(1000);
    }
    return $data;
}

function wait_for_path(string $path, float $timeoutSeconds): void
{
    $deadline = microtime(true) + $timeoutSeconds;
    while (!is_file($path)) {
        if (microtime(true) >= $deadline) {
            throw new RuntimeException('Timed out waiting for ' . $path);
        }
        usleep(10000);
    }
}

function assert_same($expected, $actual, string $message): void
{
    if ($expected !== $actual) {
        throw new RuntimeException($message);
    }
}
