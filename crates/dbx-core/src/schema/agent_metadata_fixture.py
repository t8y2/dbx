#!/usr/bin/env python3
import json
import pathlib
import re
import sys
import threading

root = next(parent for parent in pathlib.Path(__file__).parents if parent.name == 'agents')
sessions = {}
output_lock = threading.Lock()
session_locks = {}
cancelled = {}


def respond(request, result=None, error=None):
    response = {'jsonrpc': '2.0', 'id': request['id']}
    response.update({'error': error} if error else {'result': result})
    with output_lock:
        print(json.dumps(response), flush=True)


def rpc_error(category):
    return {'code': -1, 'message': 'fixture ' + category, 'data': {
        'category': category, 'retryable': category == 'connection',
        'sessionDisposition': {'transport': 'replace_runtime', 'sql': 'keep', 'capacity': 'keep'}.get(category, 'quarantine'),
        'stage': 'execute'}}


def handle(request):
    method = request['method']
    params = request.get('params', {})
    session = params.get('agentSessionId')
    result = {}
    error = None
    if method == 'handshake':
        result = {'protocolVersion': 2, 'agentProtocolVersion': 2, 'capabilities': ['multi_session']}
    elif method in ('open_session', 'connect'):
        capacity = root / 'capacity'
        if capacity.exists() and len(sessions) >= int(capacity.read_text()):
            respond(request, error=rpc_error('capacity'))
            return
        sessions[session] = params
        session_locks[session] = threading.Lock()
        cancelled[session] = threading.Event()
        connect_info = root / 'connect-info.json'
        if connect_info.exists():
            result = json.loads(connect_info.read_text())
    elif method == 'close_session':
        if session in cancelled:
            cancelled[session].set()
        sessions.pop(session, None)
    elif method == 'connection_info' and (root / 'connection-info-error').exists():
        error = rpc_error((root / 'connection-info-error').read_text())
    elif method == 'connection_info' and (root / 'connection-info.json').exists():
        result = json.loads((root / 'connection-info.json').read_text())
        result['databaseInfo']['currentDatabase'] = sessions[session]['database']
    elif method == 'list_databases':
        failure = root / 'list-error'
        if failure.exists():
            category = failure.read_text()
            error = rpc_error(category)
        else:
            result = [{'name': sessions[session].get('sessionRole', 'workload')}]
    elif method == 'list_schemas':
        result = ['Sales', 'sales', 'empty', 'blank', 'plain']
        if params.get('show_system_schemas'):
            result.append('sys_catalog')
    elif method == 'list_objects':
        failure = root / 'objects-error'
        if failure.exists():
            error = rpc_error(failure.read_text())
        elif (root / 'sundb-export').exists():
            types = params.get('object_types') or params.get('objectTypes') or []
            result = [{'name': 'EVENT_SEQ', 'schema': 'APP', 'object_type': 'SEQUENCE'}] if types == ['SEQUENCE'] else []
        elif (root / 'objects.json').exists():
            result = json.loads((root / 'objects.json').read_text())
        else:
            types = [t.upper() for t in (params.get('object_types') or params.get('objectTypes') or [])]
            if 'TABLE' in types:
                if (root / 'paged-tables').exists():
                    objects = [{'name': 'ORD_%02d' % i, 'schema': params['schema'], 'object_type': 'TABLE'} for i in range(40)]
                else:
                    objects = [{'name': 'ORDERS', 'schema': params['schema'], 'object_type': 'TABLE'}]
            else:
                objects = [{'name': 'Ix%d' % i, 'schema': params['schema'], 'object_type': 'INDEX',
                            'parent_schema': ' Other Owner ', 'parent_name': ' T(a) '} for i in range(5)]
            if params.get('filter'):
                objects = [obj for obj in objects if params['filter'].lower() in obj['name'].lower()]
            start = params.get('offset') or 0
            result = objects[start:][:params.get('limit') or len(objects)]
    elif method == 'list_tables':
        # Mimics an agent that ignores the hierarchy scope (parent_name unknown):
        # a scoped request still gets an unrelated root row back.
        parent = params.get('parent_name')
        if (root / 'sundb-export').exists():
            result = [{'name': 'EVENTS', 'table_type': 'TABLE'}]
        elif parent and not (root / 'ignores-scope').exists():
            result = [{'name': 'child_%d' % i, 'table_type': 'TABLE', 'parent_name': parent} for i in range(3)]
        elif parent:
            result = [{'name': 'root_table', 'table_type': 'STABLE'},
                      {'name': 'child_0', 'table_type': 'TABLE', 'parent_name': parent},
                      {'name': 'other_child', 'table_type': 'TABLE', 'parent_name': 'other'}]
        else:
            result = [{'name': 'root_table', 'table_type': 'STABLE'}]
    elif method == 'get_object_source':
        if (root / 'sundb-export').exists():
            result = {'name': params['name'], 'object_type': 'SEQUENCE', 'schema': 'APP',
                      'source': 'CREATE SEQUENCE "APP"."EVENT_SEQ" START WITH 10;'}
        elif (root / 'object-source.json').exists():
            result = json.loads((root / 'object-source.json').read_text())
        else:
            result = {'name': params['name'], 'object_type': 'VIEW', 'source': 'SELECT 1 AS id;'}
    elif method == 'get_table_comment':
        failure = root / 'comment-error'
        error = rpc_error(failure.read_text()) if failure.exists() else None
        result = None if failure.exists() else "View's comment"
    elif method == 'get_columns':
        result = [{'name': 'id', 'data_type': 'integer', 'is_nullable': True, 'is_primary_key': False,
                   'comment': "Column's comment"}, {'name': 'plain', 'data_type': 'integer', 'is_nullable': True,
                                                    'is_primary_key': False}]
    elif method in ('list_indexes', 'list_foreign_keys'):
        result = []
    elif method in ('execute_query', 'get_table_ddl'):
        with session_locks[session]:
            if method == 'get_table_ddl':
                if (root / 'sundb-export').exists():
                    result = 'CREATE TABLE "APP"."EVENTS" (ID NUMBER DEFAULT APP.EVENT_SEQ.NEXTVAL NOT NULL);'
                elif (root / 'table-ddl').exists():
                    result = (root / 'table-ddl').read_text()
                else:
                    result = 'CREATE TABLE APP.EVENTS (ID INTEGER);'
            else:
                control = root / 'statistics'
                mode = control.read_text() if control.exists() else 'success'
                while mode == 'block' and not (root / 'release-statistics').exists():
                    if cancelled[session].wait(0.01):
                        respond(request, error=rpc_error('canceled'))
                        return
                if mode == 'retry':
                    failed = root / 'failed-session'
                    if not failed.exists():
                        failed.write_text(session)
                    mode = 'connection' if failed.read_text() == session else 'success'
                if '_namespace' in params['sql'] and (root / 'schema-comments').exists():
                    catalog = (root / 'schema-comments').read_text()
                    if catalog == 'pg' and 'sys_catalog.sys_namespace' in params['sql']:
                        # KingbaseES V9 in PG mode can expose an empty sys catalog join.
                        result = {'columns': ['nspname', 'description'], 'rows': [],
                                  'affected_rows': 0, 'execution_time_ms': 0}
                    elif catalog + '_catalog.' + catalog + '_namespace' not in params['sql']:
                        error = rpc_error('sql')
                    else:
                        result = {'columns': ['nspname', 'description'],
                                  'rows': [['outside', 'hidden'], ['sales', None], ['blank', '  '],
                                           ['Sales', '销售数据'], ['empty', '']],
                                  'affected_rows': 0, 'execution_time_ms': 0}
                elif (root / 'dameng-partitions').exists():
                    mode = (root / 'dameng-partitions').read_text()
                    sql = params['sql']
                    limit, offset = map(int, re.search(r'LIMIT (\d+) OFFSET (\d+)', sql).groups())
                    if mode == 'fallback' and 'FROM ALL_' in sql:
                        error = rpc_error('sql')
                        error['message'] = '无效的表或视图名[ALL_PART_TABLES]'
                    elif mode == 'lost' and '_TAB_PARTITIONS' in sql and offset:
                        error = rpc_error('connection')
                    elif mode == 'stalled' and '_TAB_PARTITIONS' in sql:
                        result = {'rows': [], 'truncated': True, 'affected_rows': 0, 'execution_time_ms': 0}
                    elif mode == 'timeout' and '_SUBPART_KEY_COLUMNS' in sql:
                        error = rpc_error('timeout')
                    else:
                        if '_TAB_SUBPARTITIONS' in sql:
                            rows = [[None, 'P1', 'SP%d' % i, i] for i in range(1, 5002)]
                        elif '_TAB_PARTITIONS' in sql:
                            rows = [[None, 'P%d' % i, i, None] for i in range(1, 2002)]
                        elif '_PART_TABLES' in sql:
                            rows = [['RANGE', 'HASH']]
                        else:
                            rows = [['ID']]
                        page = rows[offset:offset + limit]
                        # Simulate a shorter Agent response on the first page.
                        truncated = offset == 0 and len(page) > 1000
                        result = {'rows': page[:1000] if truncated else page, 'truncated': truncated,
                                  'affected_rows': 0, 'execution_time_ms': 0}
                elif 'ALL_TAB_COMMENTS' in params['sql'] and (root / 'comments.json').exists():
                    result = {'columns': ['TABLE_NAME', 'COMMENTS'], 'rows': json.loads((root / 'comments.json').read_text()),
                              'affected_rows': 0, 'execution_time_ms': 0}
                elif mode in ('sql', 'timeout', 'connection'):
                    error = rpc_error(mode)
                elif mode == 'fallback' and ('TABLE_USED_PAGES' in params['sql'] or 'DBA_OB_TABLET_REPLICAS' in params['sql']):
                    error = rpc_error('sql')
                elif 'FROM ALL_OBJECTS' in params.get('sql', ''):
                    sql = params['sql']
                    if (root / 'paged-tables').exists():
                        all_rows = [['ORD_%02d' % i, 'TABLE', 'HR', 'Customer orders %02d' % i, None, None] for i in range(40)]
                    else:
                        all_rows = [['ORDERS', 'TABLE', 'HR', 'Customer orders table', None, None]]
                    if 'DBX_RN >' in sql:
                        m_rn = re.search(r'DBX_RN > (\d+)', sql)
                        m_row = re.search(r'ROWNUM <= (\d+)', sql)
                        start = int(m_rn.group(1)) if m_rn else 0
                        end = int(m_row.group(1)) if m_row else len(all_rows)
                        rows = all_rows[start:end]
                    else:
                        rows = all_rows
                    result = {'columns': ['OBJECT_NAME', 'OBJECT_TYPE', 'OWNER', 'COMMENTS', 'PARENT_SCHEMA', 'PARENT_NAME'],
                              'rows': rows,
                              'affected_rows': 0, 'execution_time_ms': 0}
                elif 'ALL_TAB_COMMENTS' in params.get('sql', ''):
                    if (root / 'paged-tables').exists():
                        rows = [['ORD_%02d' % i, 'Customer orders %02d' % i] for i in range(40)]
                    else:
                        rows = [['ORDERS', 'Customer orders table']]
                    result = {'columns': ['TABLE_NAME', 'COMMENTS'],
                              'rows': rows,
                              'affected_rows': 0, 'execution_time_ms': 0}
                elif (root / 'statistics-rows.json').exists():
                    result = {'columns': ['relname', 'nspname', 'estimated_rows', 'total_bytes'],
                              'rows': json.loads((root / 'statistics-rows.json').read_text()),
                              'affected_rows': 0, 'execution_time_ms': 0}
                else:
                    result = {'columns': ['TABLE_NAME', 'OWNER', 'NUM_ROWS', 'TOTAL_BYTES'],
                              'rows': [] if mode == 'empty' else [['EVENTS', 'APP', 12, None if mode == 'fallback' else 4096]],
                              'affected_rows': 0, 'execution_time_ms': 0}
    respond(request, result, error)


print(json.dumps({'ready': True}), flush=True)
for line in sys.stdin:
    request = json.loads(line)
    with (root / 'requests.jsonl').open('a') as requests:
        requests.write(json.dumps(request) + '\n')
    threading.Thread(target=handle, args=(request,), daemon=True).start()
