#!/usr/bin/env python3
"""Real Spark/Paimon smoke test using production Rust save plans.

cargo run -p dbx-sql-data --example spark_partition_smoke > /tmp/plans.json
spark-submit --jars /path/to/paimon-spark-3.5_2.12-2.1.0.jar \
  scripts/verify-spark-paimon-partitions.py /tmp/plans.json

Uses a fresh temporary warehouse, never an existing catalog or table.
"""
import json
import sys
import tempfile
from pathlib import Path

from pyspark.sql import SparkSession

with tempfile.TemporaryDirectory(prefix="dbx-paimon-smoke-") as warehouse:
    spark = (
        SparkSession.builder.master("local[2]")
        .appName("dbx-partition-regression")
        .config("spark.ui.enabled", "false")
        .config("spark.sql.extensions", "org.apache.paimon.spark.extensions.PaimonSparkSessionExtensions")
        .config("spark.sql.catalog.paimon", "org.apache.paimon.spark.SparkCatalog")
        .config("spark.sql.catalog.paimon.warehouse", Path(warehouse).as_uri())
        .config("spark.sql.session.timeZone", "UTC")
        .getOrCreate()
    )
    spark.sparkContext.setLogLevel("WARN")
    try:
        spark.sql("USE paimon.default")
        for case in json.loads(Path(sys.argv[1]).read_text()):
            mode = case["mode"]
            table = f"dbx_partition_{mode}"
            kind = "INT" if mode == "year" else "DATE"
            spark.sql(f"CREATE TABLE {table} (id BIGINT, created DATE, p {kind} COMMENT 'dbx:time-partition:{mode}:created') USING paimon PARTITIONED BY (p) TBLPROPERTIES ('primary-key'='id,p', 'bucket'='1')")
            insert = case["insert"]
            guard = insert["keylessGuards"][0]
            assert spark.sql(guard["sql"]).first()[0] == 0
            for sql in insert["statements"]:
                spark.sql(sql).collect()
            row = spark.sql(f"SELECT id, created, p FROM {table}").first()
            assert str(row.p) == str(case["partition"]), row
            # The same plan with no loaded grid rows must now fail its preflight.
            assert spark.sql(guard["sql"]).first()[0] > guard["maxMatchedRows"]
            for sql in case["update"]["statements"]:
                spark.sql(sql).collect()
            rows = spark.sql(f"SELECT id, created, p FROM {table}").collect()
            assert len(rows) == 1 and str(rows[0].created) == case["same"]
            assert str(rows[0].p) == str(case["partition"])
            for sql in case["update"]["rollbackStatements"]:
                spark.sql(sql).collect()
            for sql in insert["rollbackStatements"]:
                spark.sql(sql).collect()
            assert spark.sql(f"SELECT COUNT(*) FROM {table}").first()[0] == 0
            print(f"PASS {mode}: insert, duplicate preflight, same-partition update, rollback", flush=True)
        print(f"PASS Spark {spark.version}: all partition smoke checks", flush=True)
    finally:
        spark.stop()
