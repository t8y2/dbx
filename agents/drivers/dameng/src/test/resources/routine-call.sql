CREATE PROCEDURE DBX_DM_12147(P_STEP IN INT, // 输入增量，注释中的逗号和括号不属于声明 ,)
  P_TOTAL IN OUT DECIMAL(9,2), P_TEXT OUT VARCHAR(100), P_INPUT OUT DECIMAL(9,2))
AS
BEGIN
  P_INPUT := P_TOTAL;
  P_TOTAL := P_TOTAL + P_STEP;
  P_TEXT := q'[it's ok]';
END;
/
DECLARE
  dbx_output_2 DECIMAL(9,2) := 7.25;
  dbx_output_3 VARCHAR(100);
  dbx_output_4 DECIMAL(9,2);
BEGIN
  "DBX_DM_12147"(5, dbx_output_2, dbx_output_3, dbx_output_4);
  SELECT dbx_output_2 AS "P_TOTAL", dbx_output_3 AS "P_TEXT", dbx_output_4 AS "P_INPUT" FROM DUAL;
END;
