export interface PackageBodyMismatch {
  missingInSpec: string[];
  missingInBody: string[];
}

/** 去掉注释和字符串字面量，避免把说明文字里的关键字当成声明。 */
function stripNoise(source: string): string {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, " ")
    .replace(/--[^\n]*/g, " ")
    .replace(/'(?:[^']|'')*'/g, "''");
}

function tokenize(text: string): string[] {
  return [...text.matchAll(/[A-Za-z_][A-Za-z0-9_$#]*|;/g)].map((match) => match[0].toUpperCase());
}

/**
 * 收集包声明/包体里“包级”的 PROCEDURE / FUNCTION 名字。
 * 用一个小状态机区分包级声明与子程序内部的局部声明：
 * 包声明里的成员以分号结束；包体里的成员进入 IS/AS 之后一直属于该子程序，
 * 直到它的 BEGIN...END 结束。重载按名字合并，仅用于提示。
 */
export function extractPackageMemberNames(source: string): Set<string> {
  const tokens = tokenize(stripNoise(source));
  const names = new Set<string>();
  let depth = 0;
  let insideSubprogram = false;
  let insideDeclaration = false;
  let sawBegin = false;
  for (let i = 0; i < tokens.length; i += 1) {
    const word = tokens[i];
    if (word === "PROCEDURE" || word === "FUNCTION") {
      const previous = tokens[i - 1];
      const name = tokens[i + 1];
      const isObjectMethod = previous === "MEMBER" || previous === "STATIC" || previous === "CONSTRUCTOR";
      if (!insideSubprogram && depth === 0 && !isObjectMethod && name) {
        names.add(name);
        insideSubprogram = true;
        insideDeclaration = false;
        sawBegin = false;
      }
    } else if (word === "IS" || word === "AS") {
      if (insideSubprogram) insideDeclaration = true;
    } else if (word === "BEGIN") {
      depth += 1;
      if (insideSubprogram) sawBegin = true;
    } else if (word === "END") {
      const next = tokens[i + 1];
      if (next === "IF" || next === "LOOP" || next === "CASE") continue;
      depth = Math.max(0, depth - 1);
      if (insideSubprogram && sawBegin && depth === 0) {
        insideSubprogram = false;
        insideDeclaration = false;
        sawBegin = false;
      }
    } else if (word === ";" && insideSubprogram && !insideDeclaration && !sawBegin && depth === 0) {
      insideSubprogram = false;
    }
  }
  return names;
}

/** 比较包声明与包体：包体多出的子程序调用方看不到，声明有但包体缺的可能编译失败。 */
export function diffPackageBody(specSource: string, bodySource: string): PackageBodyMismatch {
  const spec = extractPackageMemberNames(specSource);
  const body = extractPackageMemberNames(bodySource);
  return {
    missingInSpec: [...body].filter((name) => !spec.has(name)).sort(),
    missingInBody: [...spec].filter((name) => !body.has(name)).sort(),
  };
}
