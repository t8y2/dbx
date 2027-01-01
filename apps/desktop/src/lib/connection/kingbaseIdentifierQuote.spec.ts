import { expect, it } from "vitest";
import { kingbaseIdentifierQuoteStyle, withKingbaseIdentifierQuoteStyle } from "./kingbaseIdentifierQuote";

it("updates the Kingbase quote preference without decoding other parameters", () => {
  const before = "?note=a%26b;dbxIdentifierQuote=double;sslmode=prefer;DBXIDENTIFIERQUOTE=backtick";
  expect(kingbaseIdentifierQuoteStyle(before)).toBe("double");
  const after = withKingbaseIdentifierQuoteStyle(before, "backtick");
  expect(after).toBe("?note=a%26b;sslmode=prefer;dbxIdentifierQuote=backtick");
  expect(kingbaseIdentifierQuoteStyle(after)).toBe("backtick");
  expect(withKingbaseIdentifierQuoteStyle(after, "auto")).toBe("?note=a%26b;sslmode=prefer");
  expect(kingbaseIdentifierQuoteStyle("dbxIdentifierQuote=other")).toBe("auto");
  expect(withKingbaseIdentifierQuoteStyle(undefined, "double")).toBe("dbxIdentifierQuote=double");
});
